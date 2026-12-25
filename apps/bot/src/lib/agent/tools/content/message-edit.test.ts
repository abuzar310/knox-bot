import { MessageFlags, PollLayoutType, type GuildMember } from "discord.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { stickyMessages } from "@knox/db";
import { createRegistry } from "../../registry.js";
import { clearAgentRuntimeForTests, setAgentRuntime } from "../../runtime.js";
import { executeStep, prepareCall, prepareUndoStep } from "../../step.js";
import { baseFor, contextFor, discordError, nextId, type ContextOptions } from "../../testing/fakes.js";
import { CONTENT_TOOLS } from "./index.js";
import { editMessage } from "./message-edit.js";
import { contentWorld, perform, type ContentWorld } from "./testing/harness.js";

let w: ContentWorld;
beforeEach(() => {
  w = contentWorld();
});
afterEach(() => {
  clearAgentRuntimeForTests();
  vi.restoreAllMocks();
});

// ───────────────────────────────────────────────────────────── helpers

type Input = { message: string; channel: string; part: string; text: string };
const change = (over: Partial<Input> = {}): Input => ({ message: "last", channel: "", part: "text", text: "Event at 9!", ...over });
/** the request comes after everything that was posted before it */
const now = (): ContextOptions => ({ askedAt: Date.now() + 1_000 });

/** a post made through the AI for this member; its id */
async function postFor(member: GuildMember, text = "Event at 8!", channel = "general"): Promise<string> {
  return (await perform(w, "send_message", member, { channel, text, reply_to: "", silent: false })).outcome!.created![0]!.id;
}
async function embedFor(member: GuildMember, over: object = {}): Promise<string> {
  return (await perform(w, "send_embed", member, { channel: "general", title: "Rules", text: "Be kind.", color: "", image_url: "", fields: [], ...over })).outcome!.created![0]!.id;
}
const say = async (member: GuildMember, input: Input, opts: ContextOptions = {}) => prepareCall(editMessage, input, await contextFor(w, member, { ...now(), ...opts }));
async function refusal(member: GuildMember, input: Input, opts: ContextOptions = {}): Promise<string> {
  const result = await say(member, input, opts);
  if (result.ok) throw new Error(`not refused: ${result.prepared.summary}`);
  return result.error;
}
async function edit(member: GuildMember, input: Input, opts: ContextOptions = {}, meanwhile?: () => void) {
  const ctx = await contextFor(w, member, { ...now(), ...opts });
  const result = await prepareCall(editMessage, input, ctx);
  if (!result.ok) throw new Error(`refused: ${result.error}`);
  meanwhile?.();
  const done = await executeStep({ tool: editMessage, rawInput: result.rawInput, prepared: result.prepared, ctx, requesterId: member.id, queuedRisk: result.prepared.risk });
  const row = done.executed.actionId === null ? null : await w.store.actions.get(w.guild.id, done.executed.actionId);
  return { prepared: result.prepared, row, ...done };
}
async function undo(actionId: number, presser: GuildMember) {
  setAgentRuntime({ registry: createRegistry([...CONTENT_TOOLS, editMessage], { env: {} }), store: w.store });
  const action = (await w.store.actions.get(w.guild.id, actionId))!;
  const reverse = await prepareUndoStep({ action, base: await baseFor(w, presser), presserId: presser.id, signal: new AbortController().signal, store: w.store });
  if (!reverse.ok) return reverse.error;
  const done = await executeStep({ tool: reverse.tool, rawInput: null, prepared: reverse.prepared, ctx: reverse.ctx, requesterId: presser.id, queuedRisk: reverse.prepared.risk, undo: { actionId, data: null, claim: true } });
  return done.executed.line;
}
/** ordinary words of exactly this many characters */
const words = (length: number): string => "some more words ".repeat(300).slice(0, length - 1) + ".";
const live = async (id: string, channel = w.channels.general) => channel.messages.fetch({ message: id, force: true });
/** the same post, with the parts the shared fake leaves out */
async function shownWith(id: string, over: object): Promise<void> {
  const { content } = await live(id);
  const author = { id: w.me.id, username: "ZARU", discriminator: "0", avatar: null, bot: true };
  const row = { id, channel_id: w.channels.general.id, guild_id: w.guild.id, author, content, timestamp: new Date().toISOString(), edited_timestamp: null, tts: false, mention_everyone: false, mentions: [], mention_roles: [], attachments: [], embeds: [], components: [], pinned: false, type: 0, flags: 0, ...over };
  w.rest.on("GET", new RegExp(`/messages/${id}$`), () => row);
  await live(id);
}
const logged = () => w.discord.postsIn(w.channels.log.id).map((body) => body.embeds?.[0]).filter((embed) => embed?.title?.includes("post of ZARU's"));
const edits = () => w.rest.writes(/\/messages\/\d+$/).filter((c) => c.method === "PATCH");

// ───────────────────────────────────────────────────────────── the edit

describe("edit_message", () => {
  it("changes the words of the post, pings nobody, and is undone by putting them back", async () => {
    const id = await postFor(w.members.mod, "Evnt at 8!");
    const done = await edit(w.members.mod, change({ text: "Event at 8! @everyone" }));
    expect(done.prepared).toMatchObject({ risk: "low", text: "Event at 8! @everyone", targets: [{ kind: "message", id }], input: { messageId: id, part: "text" } });
    expect(done.executed).toMatchObject({ ok: true, undoable: true });
    expect((await live(id)).content).toBe("Event at 8! @everyone");
    expect(edits().map((c) => c.body.allowed_mentions)).toEqual([{ parse: [] }]);
    expect(await undo(done.row!.id, w.members.mod)).toContain("put the old text back");
    expect((await live(id)).content).toBe("Evnt at 8!");
    expect(edits().at(-1)!.body.allowed_mentions).toEqual({ parse: [] });
  });

  it("finds the post by its link, by its id with the channel, and as the newest one", async () => {
    const first = await postFor(w.members.mod, "one");
    const second = await postFor(w.members.mod, "two");
    const target = async (input: Partial<Input>) => {
      const result = await say(w.members.mod, change(input));
      return result.ok ? result.prepared.targets[0]!.id : result.error;
    };
    expect(await target({ message: `https://discord.com/channels/${w.guild.id}/${w.channels.general.id}/${first}` })).toBe(first);
    expect(await target({ message: first, channel: "general" })).toBe(first);
    expect(await target({})).toBe(second);
    expect(await target({ message: "" })).toBe(second);
  });

  it("changes one part of an embed and leaves the rest of it as it is", async () => {
    const id = await embedFor(w.members.mod, { fields: ["One: 1"], color: "#112233" });
    const before = (await live(id)).embeds[0]!.toJSON();
    await edit(w.members.mod, change({ part: "embed_text", text: "Be very kind." }));
    await edit(w.members.mod, change({ message: id, part: "embed_title", text: "The rules" }));
    expect((await live(id)).embeds[0]!.toJSON()).toEqual({ ...before, title: "The rules", description: "Be very kind." });
    // an empty text takes a title away, and nothing else
    await edit(w.members.mod, change({ message: id, part: "embed_title", text: "" }));
    expect((await live(id)).embeds[0]!.toJSON()).not.toHaveProperty("title");
    expect(await refusal(w.members.mod, change({ message: id, part: "embed_text", text: "" }))).toContain("Give the new text");
  });

  it("keeps to Discord's lengths, and to what a post may say", async () => {
    const plain = await postFor(w.members.mod);
    const id = await embedFor(w.members.mod, { text: words(4_000), fields: [`a: ${words(890)}`, `c: ${words(890)}`] });
    expect(await refusal(w.members.mod, change({ message: plain, text: words(2_001) }))).toContain("takes 2000");
    expect(await refusal(w.members.mod, change({ message: id, part: "embed_title", text: words(257) }))).toContain("takes 256");
    expect(await refusal(w.members.mod, change({ message: id, part: "embed_title", text: words(256) }))).toContain("Discord takes 6000");
    expect(await refusal(w.members.mod, change({ message: plain, text: "Event at 8!" }))).toContain("already says exactly that");
    expect(await refusal(w.members.mod, change({ message: plain, part: "embed_text" }))).toContain("has no embed");
    expect(await refusal(w.members.mod, change({ message: id }))).toContain("only an embed");
    w.settings.moderation.blockedWords = ["bananaword"];
    expect(await refusal(w.members.mod, change({ message: plain, text: "a bananaword here" }))).not.toBe("");
  });

  it("warns about copies in other servers, and about a link that nobody can open", async () => {
    const id = await postFor(w.members.mod);
    expect((await say(w.members.mod, change({ message: id }))) as object).toMatchObject({ prepared: { warnings: [] } });
    await shownWith(id, { flags: MessageFlags.Crossposted });
    const result = await say(w.members.mod, change({ message: id, text: "Sign up: forms[.]example[.]org/x" }));
    expect(result).toMatchObject({ ok: true, prepared: { warnings: [expect.stringContaining("copies"), expect.stringContaining("written broken")] } });
    // an edit that runs at once has no card, so its Done line says it
    const done = await edit(w.members.mod, change({ message: id, text: "Sign up: forms[.]example[.]org/x" }));
    expect(done.outcome!.summary).toMatch(/copies in the servers that follow the channel change too\. .*written broken/);
    expect((await edit(w.members.mod, change({ message: await postFor(w.members.mod) }))).outcome!.summary).not.toMatch(/copies|broken/);
  });

  it("keeps a picture that was uploaded with the embed inside it", async () => {
    const id = await embedFor(w.members.mod);
    const url = "https://cdn.discordapp.com/attachments/1/2/banner.png";
    const elsewhere = "https://example.org/logo.png";
    await shownWith(id, {
      embeds: [{ type: "rich", title: "Rules", description: "Be kind.", image: { url: `${url}?ex=1&is=2`, width: 10, height: 10 }, thumbnail: { url: elsewhere } }],
      attachments: [{ id: "2", filename: "banner.png", size: 5, url: `${url}?ex=3&is=4`, proxy_url: url }],
    });
    await edit(w.members.mod, change({ message: id, part: "embed_text", text: "Be very kind." }));
    expect(edits().at(-1)!.body.embeds).toMatchObject([{ description: "Be very kind.", image: { url: "attachment://banner.png" }, thumbnail: { url: elsewhere } }]);
  });
});

// ───────────────────────────────────────────────────────────── whose post it is

describe("which posts may be edited", () => {
  it("the asker's, one made for somebody of a lower rank, and every one for the owner", async () => {
    const { mod, mod2, admin, owner } = w.members;
    const [modPost, adminPost] = [await postFor(mod), await postFor(admin)];
    const may = async (member: GuildMember, message: string) => {
      const result = await say(member, change({ message }));
      return result.ok || result.error;
    };
    expect(await may(mod, modPost)).toBe(true);
    expect(await may(mod2, modPost)).toContain("your rank isn't above theirs");
    expect(await may(mod, adminPost)).toContain("your rank isn't above theirs");
    expect([await may(admin, modPost), await may(owner, adminPost), await may(owner, modPost)]).toEqual([true, true, true]);
    // the rank counts as it is now
    w.home.setRoles(mod.id, [w.roles.member.id]);
    expect(await may(mod2, modPost)).toBe(true);
    w.home.removeMember(mod.id);
    expect(await may(mod2, modPost)).toBe(true);
  });

  it("no answers, cards, polls, sticky notes, log posts, posts nobody asked for, or other people's", async () => {
    const { general, log } = w.channels;
    const said = (over: object = {}, channel = general) => w.home.addMessage(channel.id, { authorId: w.me.id, content: "a post", ...over });
    const why = (message: string, channel = "") => refusal(w.members.mod, change({ message, channel }));

    const answer = said();
    await w.store.turns.start({ id: "t1", guildId: w.guild.id, channelId: general.id, userId: w.members.mod.id, mode: "agent", entry: "zaru_word", parentTurnId: null, question: "q" });
    await w.store.turns.linkMessages("t1", w.guild.id, general.id, [answer]);
    expect(await why(answer)).toBe("That's an answer; ask me again instead.");
    expect(await why(said())).toBe("ZARU didn't post that for anyone through the AI, so the AI won't change it.");
    expect(await why(w.home.addMessage(general.id, { authorId: w.members.member.id }))).toBe("Discord only lets me edit my own messages.");
    expect(await why(said({}, log), "mod-log")).toContain("log channels");

    const sticky = await postFor(w.members.mod);
    w.db.rows.set(stickyMessages, [{ channelId: general.id, lastMessageId: sticky }]);
    expect(await why(sticky)).toContain("sticky_note");
    w.db.rows.set(stickyMessages, []);

    const buttons = await postFor(w.members.mod);
    await (await live(buttons)).edit({ components: [{ type: 1, components: [{ type: 2, style: 1, label: "Go", custom_id: "x" }] }] as never });
    await live(buttons);
    expect(await why(buttons)).toContain("cards or panels");
    const poll = await postFor(w.members.mod);
    await shownWith(poll, { poll: { question: { text: "?" }, answers: [], expiry: new Date(Date.now() + 3_600_000).toISOString(), allow_multiselect: false, layout_type: PollLayoutType.Default } });
    expect(await why(poll)).toContain("poll");
  });

  it("changes nothing while the ledger can't be read", async () => {
    const id = await postFor(w.members.mod);
    vi.spyOn(w.store.actions, "creatorOf").mockRejectedValue(new Error("down"));
    expect(await refusal(w.members.mod, change({ message: id }))).toContain("can't check who that post was made for");
    // the newest one must not become an older one because of it
    expect(await refusal(w.members.mod, change())).toContain("can't check who that post was made for");
  });

  it("asks for View, Send and Manage Messages there", async () => {
    const id = await postFor(w.members.mod);
    w.home.setPerms(w.roles.mod.id, ["KickMembers"]);
    expect(await refusal(w.members.mod, change({ message: id }))).toMatch(/Manage Messages/);
    w.home.setPerms(w.roles.mod.id, ["ManageMessages"]);
    expect((await say(w.members.mod, change({ message: id }))).ok).toBe(true);
    w.home.setOverwrites(w.channels.general.id, [{ id: w.roles.mod.id, deny: ["SendMessages"] }, { id: w.me.id, allow: ["SendMessages", "ViewChannel"] }]);
    expect(await refusal(w.members.mod, change({ message: id }))).toMatch(/Send Messages/);
  });
});

describe("the last post", () => {
  it("is the newest the asker may change, whatever ZARU said after it", async () => {
    const { mod, admin, member } = w.members;
    const { general } = w.channels;
    const mine = await postFor(mod, "mine");
    await postFor(admin, "the admin's");
    const at = Date.now();
    const answer = w.home.addMessage(general.id, { authorId: w.me.id, content: "Posted it.", at });
    await w.store.turns.start({ id: "t1", guildId: w.guild.id, channelId: general.id, userId: mod.id, mode: "agent", entry: "zaru_word", parentTurnId: null, question: "q" });
    await w.store.turns.linkMessages("t1", w.guild.id, general.id, [answer]);
    w.home.addMessage(general.id, { authorId: w.me.id, content: "", components: [{ type: 1, components: [{ type: 2, style: 1, label: "Approve", custom_id: "knox:ai:ok:x" }] }], at });
    w.home.addMessage(general.id, { authorId: w.me.id, content: "said with /say", at });
    w.home.addMessage(general.id, { authorId: member.id, content: "nice", at });
    const result = await say(mod, change());
    expect(result).toMatchObject({ ok: true, prepared: { targets: [{ id: mine }] } });
  });

  it("is one from before the request, and says so when there is none", async () => {
    expect(await refusal(w.members.mod, change())).toBe("I haven't posted anything here lately that you can change.");
    await postFor(w.members.mod);
    expect(await refusal(w.members.mod, change(), { askedAt: Date.now() - 60_000 })).toBe("I haven't posted anything here lately that you can change.");
    expect(await refusal(w.members.mod, change({ channel: "staff" }))).toBe("I haven't posted anything here lately that you can change.");
  });
});

// ───────────────────────────────────────────────────────────── the mod log and the ledger

describe("what is kept of the old text", () => {
  it("both texts go to the mod log before the edit, where its readers can open the channel", async () => {
    const id = await postFor(w.members.mod, "Event at 8!");
    const done = await edit(w.members.mod, change());
    const [note] = logged();
    expect(note.description).toContain(`<@${w.members.mod.id}>`);
    expect(note.description).toContain(id);
    expect(note.fields).toMatchObject([{ name: "Before", value: "Event at 8!" }, { name: "After", value: "Event at 9!" }]);
    const order = w.rest.writes().map((c) => c.route);
    expect(order.findIndex((route) => route === `/channels/${w.channels.log.id}/messages`)).toBeLessThan(order.findIndex((route) => route.endsWith(`/messages/${id}`)));
    // the ledger knows which post and how long the text is
    const { undo: kept, ...row } = done.row!;
    expect(JSON.stringify(row)).not.toMatch(/Event at/);
    expect(row.input).toMatchObject({ messageId: id, characters: 11 });
    expect(kept!.data).toMatchObject({ before: "Event at 8!", after: "Event at 9!" });
    expect(done.outcome).not.toHaveProperty("logLines");
  });

  it("only the lengths, when others read the log too", async () => {
    await postFor(w.members.admin, "Event at 8!", "vault");
    await edit(w.members.admin, change({ channel: "vault" }));
    const [note] = logged();
    expect(note.fields).toEqual([{ name: "Length", value: "11 characters before, 11 after; the text isn't shown, because this log has other readers" }]);
  });

  it("without a mod log it is only kept for Undo, and the asker hears so", async () => {
    w.settings.logChannelId = null;
    await postFor(w.members.mod);
    const done = await edit(w.members.mod, change());
    expect(done.outcome!.summary).toContain("there's no mod log, so the old text is only kept for Undo");
    expect(done.executed.ok).toBe(true);
  });
});

// ───────────────────────────────────────────────────────────── when it goes wrong

describe("what can go wrong", () => {
  it("newer words than the ones the step was made for stay", async () => {
    const id = await postFor(w.members.mod);
    const said = await live(id);
    const later = await edit(w.members.mod, change({ message: id }), {}, () => void said.edit("Event is cancelled, sorry"));
    expect(later.executed).toMatchObject({ ok: false, line: expect.stringContaining("the text of that post is another one now") });
    expect((await live(id)).content).toBe("Event is cancelled, sorry");
    expect(logged()).toEqual([]);
    // the same words again are no change, and another part of the post may have one
    const rules = await embedFor(w.members.mod);
    const title = await edit(w.members.mod, change({ message: rules, part: "embed_title", text: "The rules" }));
    expect(title.executed.ok).toBe(true);
    // the ledger holds neither the words nor a trace of them
    expect(title.row!.input).toEqual({ channelId: w.channels.general.id, messageId: rules, part: "embed_title", characters: 9 });
  });

  it("the note is written before the edit, so it doesn't say that it worked", async () => {
    const id = await postFor(w.members.mod);
    w.rest.on("PATCH", new RegExp(`/messages/${id}$`), () => {
      throw discordError(30046);
    });
    expect((await edit(w.members.mod, change({ message: id }))).executed.ok).toBe(false);
    expect(logged()).toMatchObject([{ title: "✏️ Changing a post of ZARU's", description: expect.stringContaining(`<@${w.members.mod.id}> asked me to change the text of`) }]);
  });

  it("Discord's own refusals are said in plain words", async () => {
    const id = await postFor(w.members.mod);
    for (const [code, line] of [[30046, "Discord limits edits of messages older than an hour; try again later"], [10008, "That message is gone"], [50083, "reopen the thread first"]] as const) {
      w.rest.on("PATCH", new RegExp(`/messages/${id}$`), () => {
        throw discordError(code);
      });
      expect((await edit(w.members.mod, change({ message: id }))).executed).toMatchObject({ ok: false, line: expect.stringContaining(line) });
    }
  });

  it("a post that is gone by the time it runs", async () => {
    const id = await postFor(w.members.mod);
    const done = await edit(w.members.mod, change({ message: id }), {}, () => {
      w.rest.fail("GET", new RegExp(`/messages/${id}$`), 10008);
      w.channels.general.messages.cache.clear();
    });
    expect(done.executed).toMatchObject({ ok: false, line: expect.stringContaining("That message is gone") });
    expect(edits()).toEqual([]);
  });

  it("Undo leaves a text alone that isn't the one it set", async () => {
    const id = await postFor(w.members.mod);
    const done = await edit(w.members.mod, change());
    await (await live(id)).edit("changed by hand");
    expect(await undo(done.row!.id, w.members.mod)).toContain("Changed since");
    expect((await live(id)).content).toBe("changed by hand");
  });

  it("Undo keeps to the same rules as the edit: no log channel, and no word that is blocked by now", async () => {
    const id = await postFor(w.members.mod, "the bananaword party");
    const done = await edit(w.members.mod, change({ text: "the party" }));
    w.settings.moderation.blockedWords = ["bananaword"];
    expect(await undo(done.row!.id, w.members.mod)).toContain("blocked words");
    w.settings.moderation.blockedWords = [];
    w.settings.logChannelId = w.channels.general.id;
    expect(await undo(done.row!.id, w.members.mod)).toContain("log channels");
    expect((await live(id)).content).toBe("the party");
    w.settings.logChannelId = w.channels.log.id;
    expect(await undo(done.row!.id, w.members.mod)).toContain("put the old text back");
  });

  it("a second edit is taken back first", async () => {
    const id = await postFor(w.members.mod, "one");
    const first = await edit(w.members.mod, change({ message: id, text: "two" }));
    const second = await edit(w.members.mod, change({ message: id, text: "three" }));
    expect(await undo(first.row!.id, w.members.mod)).toContain("Changed since");
    expect(await undo(second.row!.id, w.members.mod)).toContain("put the old text back");
    expect(await undo(first.row!.id, w.members.mod)).toContain("put the old text back");
    expect((await live(id)).content).toBe("one");
  });

  it("the channel or thread of the post is closed", async () => {
    const thread = w.threads.open;
    const id = w.home.addMessage(thread.id, { authorId: w.me.id, content: "in the thread", at: Date.now() });
    (thread as unknown as { archived: boolean }).archived = true;
    expect(await refusal(w.members.mod, change({ message: `https://discord.com/channels/${w.guild.id}/${thread.id}/${id}` }))).toContain("reopen the thread first");
    expect(await refusal(w.members.mod, change({ message: nextId(), channel: "general" }))).not.toBe("");
  });
});
