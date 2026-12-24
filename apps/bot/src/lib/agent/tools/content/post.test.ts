import { MessageFlags, PollLayoutType } from "discord.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearAgentRuntimeForTests } from "../../runtime.js";
import { createdRegistry } from "../../step.js";
import { contextFor, discordError, nextId } from "../../testing/fakes.js";
import { sendMessage } from "./post.js";
import { contentWorld, perform, picture, press, refusal, step, takeBack, type ContentWorld } from "./testing/harness.js";

vi.mock("../../../../config/save-settings.js", async (original) => ({ ...(await original<object>()), persistGuildSettings: (await import("./testing/settings.js")).saveInPlace }));

let w: ContentWorld;
beforeEach(() => {
  w = contentWorld();
});
afterEach(() => {
  clearAgentRuntimeForTests();
  vi.restoreAllMocks();
});

const message = (over: object = {}) => ({ channel: "general", text: "hello there", reply_to: "", silent: false, ...over });
const embed = (over: object = {}) => ({ channel: "general", title: "Rules", text: "Be kind.", color: "", image_url: "", fields: [] as string[], ...over });
const poll = (over: object = {}) => ({ channel: "general", question: "Pizza?", answers: ["Yes", "No"], hours: 24, multi_select: false, ...over });

describe("send_message", () => {
  it("posts exactly the text, shows it on the card, and is undone by deleting it", async () => {
    const text = "Event **tonight** at 8!\n- bring snacks";
    const done = await perform(w, "send_message", w.members.mod, message({ text }));
    expect(done.prepared).toMatchObject({ risk: "low", text, effect: { grants: false, fanout: 1 }, targets: [{ kind: "message", channelId: w.channels.general.id }] });
    expect(w.discord.postsIn(w.channels.general.id)).toEqual([expect.objectContaining({ content: text })]);
    const { id } = done.outcome!.created![0]!;
    expect(done.outcome).toMatchObject({ ok: true, sensitive: false, created: [{ kind: "message" }], undo: { tool: "send_message", fidelity: "partial" } });
    expect(done.outcome!.summary).toContain(`https://discord.com/channels/${w.guild.id}/${w.channels.general.id}/${id}`);
    expect(done.row!.createdIds).toEqual([id]);

    const back = await takeBack(w, done.row!.id, w.members.mod);
    expect(back.prepared.risk).toBe("low");
    expect(back.executed.ok).toBe(true);
    expect(w.rest.find("DELETE", new RegExp(`/messages/${id}$`))).toBeDefined();
  });

  it("never pings @everyone, or a role the asker can't ping by hand", async () => {
    const closed = w.home.addRole({ name: "Closed", position: 1 });
    const open = w.home.addRole({ name: "Open", position: 1, mentionable: true });
    const text = `@everyone hi <@&${closed.id}> <@&${open.id}> <@${w.members.member.id}>`;
    const mod = await perform(w, "send_message", w.members.mod, message({ text }));
    const [sent] = w.discord.postsIn(w.channels.general.id);
    expect(sent.allowed_mentions).toMatchObject({ parse: ["users"], roles: [open.id] });
    expect(mod.outcome!.summary).toContain("won't ping @everyone");
    expect(mod.outcome!.summary).toContain(`won't ping <@&${closed.id}>`);
    // the card says so before it is approved, not only the line after it
    expect(mod.prepared.warnings).toEqual([`This pings <@&${open.id}>.`, expect.stringContaining("won't ping @everyone"), expect.stringContaining(`won't ping <@&${closed.id}>`)]);
    // an admin could ping both by hand
    const admin = await perform(w, "send_message", w.members.admin, message({ text }));
    expect(w.discord.postsIn(w.channels.general.id)[1].allowed_mentions).toMatchObject({ parse: ["users", "everyone"], roles: [closed.id, open.id] });
    expect(admin.prepared.warnings).toContain("This pings @everyone or @here.");
    // a member's link reaches Claude broken: whoever approves the post is told
    const repost = (text: string) => step(w, "send_message", w.members.mod, message({ text }));
    expect((await repost("Sign up: forms[.]example[.]org/x")).warnings).toEqual([expect.stringContaining("written broken")]);
    expect((await repost("Sign up: https://forms.example.org/x")).warnings).toEqual([]);
  });

  it("refuses scam links and blocked words", async () => {
    w.live().moderation.blockedWords = ["*badword*"];
    expect(await refusal(w, "send_message", w.members.admin, message({ text: "free nitro https://dlscord-gift.com/claim" }))).toMatch(/scam/);
    expect(await refusal(w, "send_message", w.members.admin, message({ text: "what a badword" }))).toMatch(/blocked words/);
    await expect(sendMessage.prepare(message({ text: "what a badword" }), await contextFor(w, w.members.admin))).rejects.toMatchObject({ code: "blocked_text" });
    expect(w.discord.postsIn(w.channels.general.id)).toEqual([]);
  });

  it("needs the asker to be able to post there", async () => {
    expect(await refusal(w, "send_message", w.members.mod, message({ channel: "vault" }))).toMatch(/can't find|no channel/i);
    w.home.setOverwrites(w.channels.staff.id, [{ id: w.guild.id, deny: ["ViewChannel"] }, { id: w.roles.mod.id, allow: ["ViewChannel"], deny: ["SendMessages"] }, { id: w.roles.zaru.id, allow: ["ViewChannel"] }]);
    expect(await refusal(w, "send_message", w.members.mod, message({ channel: "staff" }))).toMatch(/Send Messages/);
    expect(await refusal(w, "send_message", w.members.mod, message({ channel: w.foreign.channel.id }))).toMatch(/can't find/);
  });

  it("asks for the thread's own send permission", async () => {
    w.home.setOverwrites(w.channels.general.id, [{ id: w.guild.id, deny: ["SendMessages"], allow: ["SendMessagesInThreads"] }]);
    expect((await step(w, "send_message", w.members.mod, message({ channel: "open-thread" }))).summary).toContain(`<#${w.threads.open.id}>`);
    expect(await refusal(w, "send_message", w.members.mod, message())).toMatch(/Send Messages/);
  });

  it("a locked thread takes Manage Threads", async () => {
    Object.assign(w.threads.open, { locked: true });
    expect((await step(w, "send_message", w.members.mod, message({ channel: "open-thread" }))).risk).toBe("low");
    w.home.setPerms(w.roles.mod.id, ["SendMessagesInThreads"]);
    expect(await refusal(w, "send_message", w.members.mod, message({ channel: "open-thread" }))).toMatch(/Manage Threads/);
  });

  it("replies in the same channel only, silently when asked", async () => {
    const here = w.home.addMessage(w.channels.general.id, { authorId: w.members.member.id });
    const there = w.home.addMessage(w.channels.staff.id, { authorId: w.members.member.id });
    const link = (channelId: string, id: string, guildId = w.guild.id) => `https://discord.com/channels/${guildId}/${channelId}/${id}`;
    await perform(w, "send_message", w.members.mod, message({ reply_to: link(w.channels.general.id, here), silent: true }));
    const [sent] = w.discord.postsIn(w.channels.general.id);
    expect(sent).toMatchObject({ message_reference: { message_id: here }, flags: MessageFlags.SuppressNotifications });
    expect(sent.allowed_mentions.replied_user).toBe(false);
    // the card says which message, and the step is for that one only
    const ready = await step(w, "send_message", w.members.mod, message({ reply_to: here, silent: true }));
    expect(ready.summary).toBe(`post a message in <#${w.channels.general.id}> silently, as a reply to ${link(w.channels.general.id, here)}`);
    expect(ready.targets).toEqual([expect.objectContaining({ kind: "message", id: `post:${w.channels.general.id}:reply:${here}`, channelId: w.channels.general.id })]);
    expect(await refusal(w, "send_message", w.members.mod, message({ reply_to: link(w.channels.staff.id, there) }))).toMatch(/same channel/);
    expect(await refusal(w, "send_message", w.members.mod, message({ reply_to: link(w.foreign.channel.id, here, w.away.guild.id) }))).toMatch(/another server/);
  });

  it("sends the asker's own pictures and nobody else's", async () => {
    const mine = picture(w.members.mod);
    const sent = vi.spyOn(w.channels.general, "send").mockResolvedValue({ id: nextId() } as never);
    const attachments = [mine, picture(w.members.member, { name: "theirs.png" }), picture(w.members.mod, { name: "notes.txt", contentType: "text/plain" })];
    const done = await perform(w, "send_message", w.members.mod, message({ text: "" }), { attachments });
    expect(done.prepared.summary).toContain("with 1 image");
    expect(sent).toHaveBeenCalledWith(expect.objectContaining({ files: [{ attachment: mine.url, name: "cat.png" }] }));
    expect(sent.mock.calls[0]![0]).not.toHaveProperty("content");
    expect(await refusal(w, "send_message", w.members.mod, message({ text: " " }))).toMatch(/nothing to post/);
    expect(await refusal(w, "send_message", w.members.mod, message(), { attachments: [picture(w.members.mod, { size: 30_000_000 })] })).toMatch(/MB/);
    const three = [1, 2, 3].map((n) => picture(w.members.mod, { name: `${n}.png`, size: 9_000_000 }));
    expect(await refusal(w, "send_message", w.members.mod, message(), { attachments: three })).toMatch(/24 MB together/);
    expect((await step(w, "send_message", w.members.mod, message(), { attachments: three.slice(1) })).summary).toContain("2 images");
  });

  it("waits for a channel an earlier step of the same card makes", async () => {
    const created = createdRegistry();
    created.set("channel", "news", "pending");
    const waiting = await step(w, "send_message", w.members.mod, message({ channel: "#news" }), { created });
    expect(waiting.targets[0]!.id).toMatch(/^pending:/);
    expect(waiting.summary).toContain('"#news" (made by an earlier step)');
    expect(waiting.input).toMatchObject({ channelId: null });
    // who it pings there can't be known yet, only what this person may ping on the whole server
    const open = w.home.addRole({ name: "Open", position: 1, mentionable: true });
    const text = `@everyone <@&${w.roles.vip.id}> <@&${open.id}>`;
    const pings = async (member: typeof w.members.mod) => (await step(w, "send_message", member, message({ channel: "#news", text }), { created })).warnings;
    expect(await pings(w.members.admin)).toEqual(["This may ping @everyone or @here.", `This may ping <@&${w.roles.vip.id}>.`, `This may ping <@&${open.id}>.`]);
    expect(await pings(w.members.mod)).toEqual([`This may ping <@&${open.id}>.`]);
    // the card runs: the channel is there, and the step is compared by its real id
    const room = w.home.addChannel({ name: "news" });
    const inCard = createdRegistry();
    inCard.set("channel", "news", room.id);
    const fresh = await step(w, "send_message", w.members.mod, message({ channel: "#news" }), { created: inCard, planId: "abcdefgh" });
    expect(fresh.targets).toEqual([expect.objectContaining({ kind: "channel", id: room.id })]);
    // posting in a channel that was there all along doesn't count as acting on the channel
    expect((await step(w, "send_message", w.members.mod, message(), { created: inCard, planId: "abcdefgh" })).targets[0]!.id).toBe(`post:${w.channels.general.id}`);
  });

  it("offers no Undo in a log channel, and refuses one once the channel is a log", async () => {
    const inLog = await perform(w, "send_message", w.members.mod, message({ channel: "mod-log" }));
    expect(inLog.outcome!.undo).toBeUndefined();
    const done = await perform(w, "send_message", w.members.mod, message({ channel: "staff" }));
    w.live().logChannelId = w.channels.staff.id;
    expect(await press(w, done.row!.id, w.members.mod)).toMatchObject({ ok: false, error: expect.stringContaining("log channels") });
  });

  it("treats a thread of a log channel as part of it", async () => {
    const done = await perform(w, "send_message", w.members.mod, message({ channel: "open-thread" }));
    expect(done.outcome!.undo).toBeDefined();
    w.live().logChannelId = w.channels.general.id;
    expect(await press(w, done.row!.id, w.members.mod)).toMatchObject({ ok: false, error: expect.stringContaining("log channels") });
    expect((await perform(w, "send_message", w.members.mod, message({ channel: "open-thread" }))).outcome!.undo).toBeUndefined();
  });

  it("can be taken back once, and tried again after Discord refused", async () => {
    const done = await perform(w, "send_message", w.members.mod, message());
    let refused = true;
    w.rest.on("DELETE", /\/messages\/\d+$/, () => {
      if (refused) throw discordError(50013, "Missing Permissions", 403);
    });
    expect((await takeBack(w, done.row!.id, w.members.mod)).executed.ok).toBe(false);
    refused = false;
    expect((await takeBack(w, done.row!.id, w.members.mod)).executed.ok).toBe(true);
    expect(await w.store.actions.get(w.guild.id, done.row!.id)).toMatchObject({ undoState: "done", undoneBy: w.members.mod.id });
    expect(await press(w, done.row!.id, w.members.mod)).toMatchObject({ ok: false });
  });

  it("says so when the message is already gone", async () => {
    const done = await perform(w, "send_message", w.members.mod, message());
    w.rest.fail("GET", /\/messages\/\d+$/, 10008);
    expect(await press(w, done.row!.id, w.members.mod)).toMatchObject({ ok: false, error: expect.stringContaining("already gone") });
  });
});

describe("send_embed", () => {
  it("posts the card in the server's colour with its fields, pinging nobody", async () => {
    w.live().embedColor = "#112233";
    const done = await perform(w, "send_embed", w.members.mod, embed({ text: "@everyone read this", fields: ["When: 8 pm", "Where: https://example.com/a:b"], image_url: "https://example.com/pic.png" }));
    const [sent] = w.discord.postsIn(w.channels.general.id);
    expect(sent.embeds[0]).toMatchObject({ title: "Rules", color: 0x112233, image: { url: "https://example.com/pic.png" }, fields: [{ name: "When", value: "8 pm" }, { name: "Where", value: "https://example.com/a:b" }] });
    expect(sent.allowed_mentions).toMatchObject({ parse: ["users"], roles: [] });
    expect(done.prepared.text).toContain("When: 8 pm");
    expect((await takeBack(w, done.row!.id, w.members.mod)).executed.ok).toBe(true);
  });

  it("refuses bad colours, fields, sizes and picture links", async () => {
    expect(await refusal(w, "send_embed", w.members.mod, embed({ color: "reddish" }))).toMatch(/hex/);
    expect(await refusal(w, "send_embed", w.members.mod, embed({ fields: ["no colon"] }))).toMatch(/Name: value/);
    expect(await refusal(w, "send_embed", w.members.mod, embed({ text: "word ".repeat(800), fields: Array.from({ length: 3 }, (_, i) => `f${i}: ${"some ".repeat(200)}`) }))).toMatch(/6000/);
    for (const image_url of ["http://example.com/x.png", "file:///etc/passwd", "javascript:alert(1)", "https://user:pw@example.com/x.png"]) expect(await refusal(w, "send_embed", w.members.mod, embed({ image_url }))).toMatch(/https/);
    expect(await refusal(w, "send_embed", w.members.mod, embed({ image_url: "https://dlscord-gift.com/x.png" }))).toMatch(/scam/);
    expect(await refusal(w, "send_embed", w.members.mod, embed({ title: "", text: "" }))).toMatch(/nothing to post/);
  });

  it("uploads the asker's attached picture", async () => {
    const mine = picture(w.members.mod, { name: "banner.png" });
    const sent = vi.spyOn(w.channels.general, "send").mockResolvedValue({ id: nextId() } as never);
    await perform(w, "send_embed", w.members.mod, embed({ image_url: "banner.png" }), { attachments: [mine] });
    expect(sent.mock.calls[0]![0]).toMatchObject({ files: [{ attachment: mine.url, name: "banner.png" }] });
    expect((sent.mock.calls[0]![0] as { embeds: Array<{ data: { image: { url: string } } }> }).embeds[0]!.data.image.url).toBe("attachment://banner.png");
  });
});

describe("create_poll", () => {
  it("posts a native poll and lists its answers on the card", async () => {
    const done = await perform(w, "create_poll", w.members.mod, poll({ answers: ["Yes", "No", "Later"], hours: 48, multi_select: true }));
    expect(done.prepared).toMatchObject({ risk: "low", text: "Pizza?\n1. Yes\n2. No\n3. Later" });
    expect(w.discord.postsIn(w.channels.general.id)[0].poll).toMatchObject({ question: { text: "Pizza?" }, duration: 48, allow_multiselect: true, layout_type: PollLayoutType.Default, answers: [{ poll_media: { text: "Yes" } }, { poll_media: { text: "No" } }, { poll_media: { text: "Later" } }] });
    expect(done.outcome!.undo!.fidelity).toBe("partial");
    expect(done.prepared.summary).toMatch(/open for 48 h, several choices allowed$/);
    expect(done.outcome!.summary).toContain("(3 answers, 48 h, several choices allowed)");
    expect((await step(w, "create_poll", w.members.mod, poll())).summary).toMatch(/open for 24 h$/);
    expect((await takeBack(w, done.row!.id, w.members.mod)).executed.ok).toBe(true);
  });

  it("checks Create Polls, the answers and the text", async () => {
    expect(await refusal(w, "create_poll", w.members.mod, poll({ answers: ["Yes", "yes"] }))).toMatch(/same/);
    expect(await refusal(w, "create_poll", w.members.mod, poll({ answers: ["Yes"] }))).toMatch(/at least 2/);
    expect(await refusal(w, "create_poll", w.members.mod, poll({ hours: 769 }))).toMatch(/768/);
    expect(await refusal(w, "create_poll", w.members.mod, poll({ answers: ["Yes", "https://dlscord-gift.com"] }))).toMatch(/scam/);
    w.home.setPerms(w.guild.id, ["ViewChannel", "SendMessages", "ReadMessageHistory"]);
    expect(await refusal(w, "create_poll", w.members.mod, poll())).toMatch(/Poll/);
  });
});
