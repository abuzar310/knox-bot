import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { tickets } from "@knox/db";
import { forgetAdminTicketsForTests } from "../../../../modules/community/lib/ticket-open.js";
import { clearAgentRuntimeForTests } from "../../runtime.js";
import { discordError } from "../../testing/fakes.js";
import { toolNamed, toolWorld, type ToolWorld } from "./testing/world.js";

let w: ToolWorld;
let general: string;
beforeEach(() => {
  w = toolWorld();
  forgetAdminTicketsForTests();
  general = w.channels.general.id;
});
afterEach(() => {
  clearAgentRuntimeForTests();
  vi.restoreAllMocks();
});

const DAY = 86_400_000;
const purge = (over: Record<string, unknown> = {}) => ({ channel: `<#${general}>`, count: 100, author: "", contains: "", filter: "any", keep_newest: 0, ...over });
const say = (content: string, over: Partial<Parameters<ToolWorld["message"]>[1]> = {}, channel = general) => w.message(channel, { authorId: w.members.member.id, content, ...over });
const ago = (minutes: number) => Date.now() - minutes * 60_000;

describe("purge_messages", () => {
  it("deletes exactly the messages it bound, never one that came later", async () => {
    const old = [say("a", { at: ago(5) }), say("b", { at: ago(4) }), say("c", { at: ago(3) })];
    const step = await w.prepare("purge_messages", purge({ count: 2 }), w.members.mod);
    expect(step.prepared).toMatchObject({ risk: "confirm", count: 2, effect: { destroys: true, fanout: 2 }, velocity: [{ kind: "messages", established: 2 }], irreversible: expect.any(String) });
    expect(step.prepared.summary).toBe(`delete 2 messages in <#${general}>`);
    const late = say("new", { at: Date.now() });
    const ran = await w.approve(step);
    expect(ran.line).toBe(`✅ deleted 2 messages in <#${general}>`);
    expect(await w.left(general)).toEqual([old[0], late]);
    expect(ran.undoable).toBe(false);
  });

  it("deletes fewer when some are gone or were pinned since, and refuses when none are left", async () => {
    const [a, b, c] = [say("a", { at: ago(5) }), say("b", { at: ago(4) }), say("c", { at: ago(3) })];
    const step = await w.prepare("purge_messages", purge(), w.members.mod);
    await w.client.rest.delete(`/channels/${general}/messages/${b}`);
    const ran = await w.approve(step);
    expect(ran.outcome!.data).toEqual({ deleted: 2, bound: 2 });
    expect(await w.left(general)).toEqual([]);
    expect([a, c]).toHaveLength(2);

    say("d");
    const second = await w.prepare("purge_messages", purge(), w.members.mod);
    for (const id of await w.left(general)) await w.client.rest.delete(`/channels/${general}/messages/${id}`);
    expect((await w.approve(second)).line).toContain("already gone");
  });

  it("never pins, ZARU's cards, ZARU's case and log posts, or messages over 14 days old", async () => {
    const stays = [
      say("ancient", { at: Date.now() - 15 * DAY }),
      say("pinned", { at: ago(9), pinned: true }),
      say("", { authorId: w.me.id, at: ago(8), components: [{ type: 1, components: [{ type: 2, style: 3, label: "Approve", custom_id: "zaru:plan:x" }] }] }),
      say("", { authorId: w.me.id, at: ago(7), embeds: [{ title: "Member banned", fields: [{ name: "Moderator", value: "x" }] }] }),
      say("", { authorId: w.me.id, at: ago(7), embeds: [{ title: "You were warned", footer: { text: "Case #12" } }] }),
      say("", { authorId: w.me.id, at: ago(7), embeds: [{ title: "ZARU AI did 2 things" }] }),
    ];
    say("hello", { at: ago(6) });
    // what someone else writes doesn't become a log post by its looks
    say("", { at: ago(6), embeds: [{ title: "ZARU AI did 2 things" }] });
    const step = await w.prepare("purge_messages", purge(), w.members.mod);
    expect(step.prepared.count).toBe(2);
    await w.approve(step);
    expect(await w.left(general)).toEqual(stays);
  });

  it("filters by author, words, links, invites, attachments, bots and people", async () => {
    say("plain words", { at: ago(9) });
    say("see https://example.com/x", { at: ago(8) });
    say("join discord.gg/abc", { at: ago(7), authorId: w.members.vip.id });
    say("beep", { at: ago(6), authorId: w.members.bot.id });
    say("", { at: ago(5), attachments: 2 });
    const count = async (over: Record<string, unknown>) => (await w.prepare("purge_messages", purge(over), w.members.mod)).prepared.count;
    expect(await count({ filter: "links" })).toBe(1);
    expect(await count({ filter: "invites" })).toBe(1);
    expect(await count({ filter: "attachments" })).toBe(1);
    expect(await count({ filter: "bots" })).toBe(1);
    expect(await count({ filter: "humans" })).toBe(4);
    expect(await count({ contains: "WORDS" })).toBe(1);
    expect(await count({ author: `<@${w.members.vip.id}>` })).toBe(1);
    expect(await count({ keep_newest: 2 })).toBe(3);
    expect(await w.refusalCode("purge_messages", purge({ contains: "nothing like this" }), w.members.mod)).toBe("not_found");
    expect(await w.refusalCode("purge_messages", purge({ author: `<@${w.members.admin.id}>` }), w.members.mod)).toBe("hierarchy");
  });

  it("clears one bot's messages, as /purge does", async () => {
    say("beep", { authorId: w.members.bot.id });
    say("hello");
    expect((await w.prepare("purge_messages", purge({ author: `<@${w.members.bot.id}>` }), w.members.mod)).prepared.count).toBe(1);
  });

  it("everywhere is only for scam image pings, and leaves out channels it can't or mustn't touch", async () => {
    expect(await w.refusalCode("purge_messages", purge({ channel: "everywhere" }), w.members.mod)).toBe("invalid");
    const scam = say("@everyone", { attachments: 4, mentionEveryone: true });
    const kept = [say("hi"), say("@everyone", { attachments: 4, mentionEveryone: true }, w.channels.log.id)];
    const step = await w.prepare("purge_messages", purge({ channel: "everywhere", filter: "scam_images" }), w.members.mod);
    expect(step.prepared.targets.map((t) => t.id)).toEqual([scam]);
    expect(step.prepared.warnings![0]).toContain("left out");
    await w.approve(step);
    expect(await w.left(general)).toEqual([kept[0]]);
    expect(await w.left(w.channels.log.id)).toEqual([kept[1]]);
  });

  it("refuses ZARU's log channels for everyone, and needs Manage Messages there", async () => {
    say("x", {}, w.channels.log.id);
    for (const who of [w.members.mod, w.members.owner]) expect(await w.refusalCode("purge_messages", purge({ channel: `<#${w.channels.log.id}>` }), who)).toBe("protected");
    w.home.setOverwrites(general, [{ id: w.roles.mod.id, deny: ["ManageMessages"] }]);
    expect(await w.refusalCode("purge_messages", purge(), w.members.mod)).toBe("asker_permission");
  });

  it("stops when asked, and keeps a short record without the words", async () => {
    for (let i = 0; i < 3; i++) say(`m${i}`);
    const step = await w.prepare("purge_messages", purge(), w.members.mod);
    expect(toolNamed("purge_messages").redact!(step.prepared.input)).toMatchObject({ channels: [{ channel: general, count: 3 }] });
    const stop = new AbortController();
    stop.abort();
    expect((await w.approve(step, { signal: stop.signal })).ok).toBe(false);
    expect(await w.left(general)).toHaveLength(3);
  });

  it("one message goes in a request of its own, with the audit reason too", async () => {
    const id = say("only one");
    expect(await w.run("purge_messages", purge(), w.members.mod)).toMatchObject({ ok: true, outcome: { data: { deleted: 1, bound: 1 } } });
    expect(w.rest.writes(/\/messages\//)).toMatchObject([{ method: "DELETE", route: `/channels/${general}/messages/${id}`, reason: expect.stringMatching(new RegExp(`^ZARU AI · ${w.members.mod.id} .* · purge$`)) }]);
  });

  it("says how many went when Discord refuses the rest", async () => {
    for (let i = 0; i < 130; i++) say(`m${i}`, { at: ago(200 - i) });
    const step = await w.prepare("purge_messages", purge({ count: 130 }), w.members.mod);
    const bulk = /\/bulk-delete$/;
    let sent = 0;
    w.rest.on("POST", bulk, () => {
      if (++sent > 1) throw discordError(50013, "Missing Permissions");
    });
    const ran = await w.approve(step);
    expect(ran.outcome).toMatchObject({ ok: true, data: { deleted: 100, bound: 130 } });
    expect(ran.line).toContain("30 not deleted: Discord refused the rest");
  });

  it("goes past one page of 100", async () => {
    for (let i = 0; i < 130; i++) say(`m${i}`, { at: ago(200 - i) });
    const step = await w.prepare("purge_messages", purge({ count: 120 }), w.members.mod);
    expect(step.prepared.count).toBe(120);
    const progress: string[] = [];
    const ran = await w.approve(step, { progress: (line) => progress.push(line) });
    expect(ran.outcome!.data).toEqual({ deleted: 120, bound: 120 });
    expect(await w.left(general)).toHaveLength(10);
    expect(progress).toEqual(["Deleted 100/120 messages", "Deleted 120/120 messages"]);
    const requests = w.rest.writes(/\/bulk-delete$/);
    expect(requests.map((call) => call.body.messages.length)).toEqual([100, 20]);
    for (const { reason } of requests) expect(reason).toMatch(new RegExp(`^ZARU AI · ${w.members.mod.id} .* · purge$`));
  });
});

describe("purge_messages: what it counts", () => {
  const SCAM = { attachments: 4, mentionEveryone: true };
  const everywhere = () => purge({ channel: "everywhere", filter: "scam_images" });

  it("leaves the request itself out, of what it deletes and of what it keeps", async () => {
    const askedAt = ago(1);
    const [older, newer] = [say("a", { at: ago(5) }), say("b", { at: ago(4) })];
    const request = say("zaru delete the last message", { at: askedAt, authorId: w.members.mod.id });
    const one = await w.prepare("purge_messages", purge({ count: 1 }), w.members.mod, { askedAt });
    expect(one.prepared.targets.map((t) => t.id)).toEqual([newer]);
    const keeping = await w.prepare("purge_messages", purge({ keep_newest: 1 }), w.members.mod, { askedAt });
    expect(keeping.prepared.targets.map((t) => t.id)).toEqual([older]);
    await w.approve(one);
    expect(await w.left(general)).toEqual([older, request]);
  });

  it("clears another bot's messages by author, as filter bots does, but not ZARU's or those of someone above", async () => {
    const id = say("beep", { authorId: w.members.bot.id });
    const step = await w.prepare("purge_messages", purge({ author: `<@${w.members.bot.id}>` }), w.members.mod);
    expect(step.prepared.targets.map((t) => t.id)).toEqual([id]);
    const code = (who: { id: string }) => w.refusalCode("purge_messages", purge({ author: `<@${who.id}>` }), w.members.mod);
    expect(await code(w.me)).toBe("protected");
    expect(await code(w.members.owner)).toBe("owner");
    expect(await code(w.members.admin)).toBe("hierarchy");
  });

  it("the card says when older messages were left because of their age", async () => {
    say("ancient", { at: Date.now() - 15 * DAY });
    for (let i = 0; i < 3; i++) say(`m${i}`, { at: ago(10 - i) });
    const note = "ℹ️ Discord lets bots clear only the last 14 days, so older messages stay";
    expect((await w.prepare("purge_messages", purge({ count: 50 }), w.members.mod)).prepared).toMatchObject({ count: 3, warnings: [note] });
    // all that was asked for: nothing to say
    expect((await w.prepare("purge_messages", purge({ count: 3 }), w.members.mod)).prepared.warnings).toBeUndefined();
  });

  it("the card says how far it looked when it stopped before the channel's start", async () => {
    say("needle", { at: ago(3_000) });
    for (let i = 0; i < 999; i++) say("hay", { at: ago(2_000 - i) });
    say("needle", { at: ago(5) });
    say("needle", { at: ago(4) });
    const looked = "the newest 1,000 messages";
    expect((await w.prepare("purge_messages", purge({ contains: "needle" }), w.members.mod)).prepared).toMatchObject({ count: 2, warnings: [`ℹ️ I looked through ${looked}`] });
    expect(await w.refusal("purge_messages", purge({ contains: "thread" }), w.members.mod)).toContain(looked);
    // a channel it read to the end
    say("needle", {}, w.channels.staff.id);
    expect((await w.prepare("purge_messages", purge({ channel: `<#${w.channels.staff.id}>`, contains: "needle" }), w.members.mod)).prepared.warnings).toBeUndefined();
  });

  it("says why there is nothing to delete, with how many messages it really looked at", async () => {
    const refusal = (over: Record<string, unknown> = {}) => w.refusal("purge_messages", purge(over), w.members.mod);
    const excluded = "(pinned messages, ZARU's cards and logs, and anything over 14 days old don't count)";
    expect(await refusal({ count: 20 })).toBe("There are no messages there to delete.");
    expect(await refusal({ channel: "everywhere", filter: "scam_images" })).toBe("There are no messages to delete in the channels you and ZARU can clear.");
    say("ancient", { at: Date.now() - 15 * DAY });
    expect(await refusal()).toBe("I found no messages like that to delete in the last 14 days.");
    say("pinned", { pinned: true });
    expect(await refusal()).toBe(`I found no messages like that to delete in the last 14 days ${excluded}.`);
    const quiet = `<#${w.channels.staff.id}>`;
    for (const content of ["a", "b", "c"]) say(content, {}, w.channels.staff.id);
    expect(await refusal({ channel: quiet, contains: "needle" })).toBe(`I found no messages like that to delete among the 3 messages there ${excluded}.`);
  });

  it("the step says that fewer than asked for are all there are, but not when it stopped looking for another reason", async () => {
    const author = `<@${w.members.vip.id}>`;
    for (const minutes of [5, 4]) say("a", { at: ago(minutes), authorId: w.members.vip.id });
    const summary = async (over: Record<string, unknown>) => (await w.prepare("purge_messages", purge(over), w.members.mod)).prepared.summary;
    const two = `delete 2 messages by ${author} in <#${general}>`;
    expect(await summary({ count: 5, author })).toBe(`${two} (all there are to delete; up to 5 were asked for)`);
    expect(await summary({ count: 2, author })).toBe(two);
    const ran = await w.approve(await w.prepare("purge_messages", purge({ count: 5, author }), w.members.mod));
    expect(ran.line).toBe(`✅ deleted 2 messages in <#${general}>`);
    for (const minutes of [5, 4]) say("a", { at: ago(minutes), authorId: w.members.vip.id });
    say("ancient", { at: Date.now() - 15 * DAY });
    expect(await summary({ count: 5, author })).toBe(two);
  });

  it("Stop between two channels of a sweep says how many went, and the rest stay", async () => {
    for (const at of [ago(5), ago(4)]) say("@everyone", { ...SCAM, at });
    const kept = [ago(5), ago(4)].map((at) => say("@everyone", { ...SCAM, at }, w.channels.staff.id));
    const step = await w.prepare("purge_messages", everywhere(), w.members.mod);
    const stop = new AbortController();
    const ran = await w.approve(step, { signal: stop.signal, progress: () => stop.abort() });
    expect(ran.outcome).toMatchObject({ ok: true, data: { deleted: 2, bound: 4 } });
    expect(ran.line).toContain("(2 not deleted: stopped)");
    expect(await w.left(general)).toEqual([]);
    expect(await w.left(w.channels.staff.id)).toEqual(kept);
  });

  it("a channel Discord closes halfway through a sweep doesn't hide what was deleted before it", async () => {
    say("@everyone", SCAM);
    say("@everyone", SCAM, w.channels.staff.id);
    const step = await w.prepare("purge_messages", everywhere(), w.members.mod);
    const ran = await w.approve(step, { progress: () => w.rest.fail("GET", new RegExp(`^/channels/${w.channels.staff.id}/messages$`), 50001) });
    expect(ran.outcome).toMatchObject({ ok: true, data: { deleted: 1, bound: 2 } });
    expect(ran.line).toContain("(1 not deleted: Discord refused the rest");
  });

  it("a sweep goes on without a channel that was deleted or closed to the asker since the card", async () => {
    const extra = w.home.addChannel({ name: "extra" });
    const lose: Array<(id: string) => unknown> = [(id) => w.guild.channels.cache.delete(id), (id) => w.home.setOverwrites(id, [{ id: w.roles.mod.id, deny: ["ManageMessages"] }])];
    for (const [channel, gone] of [[extra.id, lose[0]!], [w.channels.staff.id, lose[1]!]] as const) {
      say("@everyone", SCAM);
      say("@everyone", SCAM, channel);
      const step = await w.prepare("purge_messages", everywhere(), w.members.mod);
      expect(step.prepared.count).toBe(2);
      gone(channel);
      const ran = await w.approve(step);
      expect(ran.outcome).toMatchObject({ ok: true, data: { deleted: 1 } });
      expect(ran.line).toContain(`deleted 1 message in <#${general}>`);
      expect(ran.line).toContain("1 channel left out");
      expect(await w.left(general)).toEqual([]);
    }
  });

  it("one channel that is gone refuses the step with the reason", async () => {
    say("x");
    const step = await w.prepare("purge_messages", purge(), w.members.mod);
    w.guild.channels.cache.delete(general);
    expect((await w.approve(step)).line).toContain("That channel is gone.");
  });
});

describe("purge_messages: one person's messages everywhere", () => {
  const theirs = (over: Record<string, unknown> = {}) => purge({ channel: "everywhere", author: `<@${w.members.member.id}>`, ...over });
  const SEARCHED = "ℹ️ Only channels you can manage are searched.";
  type Hit = { id: string; channel: string; content?: string; author?: string; pinned?: boolean; attachments?: number; type?: number };
  let hits: Hit[];
  /** a message that stands in the channel and that Discord's search finds */
  const wrote = (channel: string, minutes: number, over: Partial<Hit> = {}): string => {
    const id = say(over.content ?? "x", { at: ago(minutes), authorId: over.author ?? w.members.member.id }, channel);
    hits.push({ id, channel, ...over });
    return id;
  };
  const pins = (ids: string[] = []) => w.rest.on("GET", /\/messages\/pins$/, () => ({ items: ids.map((id) => ({ pinned_at: new Date().toISOString(), message: { id, channel_id: general, author: { id: w.members.member.id, username: "x" }, content: "", attachments: [], embeds: [], mentions: [], type: 0, timestamp: new Date().toISOString() } })), has_more: false }));
  const searches = () => w.rest.calls.filter((call) => call.route.endsWith("/messages/search"));
  const deletes = () => w.rest.writes(/\/(?:messages\/\d+|bulk-delete)$/);

  beforeEach(() => {
    hits = [];
    pins();
    // Discord's search: newest first, 25 at a time, of the channels asked for
    w.rest.on("GET", /messages\/search$/, (call) => {
      const asked = call.query!;
      const fit = hits.filter((hit) => asked.getAll("channel_id").includes(hit.channel) && BigInt(hit.id) < BigInt(asked.get("max_id")!) && BigInt(hit.id) > BigInt(asked.get("min_id")!)).sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? 1 : -1));
      return {
        total_results: fit.length,
        messages: fit.slice(0, 25).map((hit) => [{ id: hit.id, channel_id: hit.channel, author: { id: hit.author ?? w.members.member.id, username: "x" }, content: hit.content ?? "x", attachments: Array(hit.attachments ?? 0).fill({}), embeds: [], pinned: hit.pinned ?? false, mention_everyone: false, type: hit.type ?? 0 }]),
      };
    });
  });

  it("deletes what the search finds in the channels both can clear, as one card", async () => {
    const ids = [wrote(general, 9), wrote(general, 8), wrote(w.channels.staff.id, 7)];
    const other = say("someone else", { authorId: w.members.vip.id });
    const step = await w.prepare("purge_messages", theirs(), w.members.mod);
    expect(step.prepared).toMatchObject({ risk: "confirm", count: 3, velocity: [{ kind: "messages", established: 3 }] });
    expect(step.prepared.targets.map((t) => t.id).sort()).toEqual([...ids].sort());
    expect(step.prepared.summary).toContain(`delete 3 messages by <@${w.members.member.id}> in`);
    expect(step.prepared.warnings).toContain(SEARCHED);
    const asked = searches()[0]!.query!;
    expect(asked.get("author_id")).toBe(w.members.member.id);
    expect(asked.get("include_nsfw")).toBe("true");
    const late = say("after the card");
    const ran = await w.approve(step);
    expect(ran.outcome!.summary).toBe(`deleted about 3 messages by <@${w.members.member.id}> in 2 channels`);
    expect(await w.left(general)).toEqual([other, late]);
    expect(await w.left(w.channels.staff.id)).toEqual([]);
    for (const { reason } of deletes()) expect(reason).toMatch(new RegExp(`^ZARU AI · ${w.members.mod.id} .* · purge$`));
  });

  it("asks only about channels the asker can clear, and the card reads the same when there is more elsewhere", async () => {
    const hidden = w.home.addChannel({ name: "hidden", overwrites: [{ id: w.guild.id, deny: ["ViewChannel"] }] });
    wrote(general, 5);
    const before = await w.prepare("purge_messages", theirs(), w.members.mod);
    wrote(hidden.id, 4);
    const after = await w.prepare("purge_messages", theirs(), w.members.mod);
    const asked = searches().at(-1)!.query!.getAll("channel_id");
    expect(asked).toContain(general);
    for (const id of [hidden.id, w.channels.log.id]) expect(asked).not.toContain(id);
    expect(after.prepared.warnings).toEqual(before.prepared.warnings);
    expect(after.prepared.summary).toBe(before.prepared.summary);
  });

  it("drops a hit from a channel it didn't ask about, without a word", async () => {
    const id = wrote(general, 5);
    const outside = { id: say("x", {}, w.channels.log.id), channel_id: w.channels.log.id };
    const real = { author: { id: w.members.member.id }, content: "x", attachments: [], embeds: [], pinned: false, type: 0 };
    let asked = 0;
    w.rest.on("GET", /messages\/search$/, () => ({ messages: asked++ ? [] : [[{ ...real, ...outside }], [{ ...real, id, channel_id: general }]] }));
    const { prepared } = await w.prepare("purge_messages", theirs(), w.members.mod);
    expect(prepared.targets.map((t) => t.id)).toEqual([id]);
    expect(JSON.stringify(prepared)).not.toContain(w.channels.log.id);
  });

  it("goes page by page until it has enough, keeps the newest when asked, and leaves pins and system posts", async () => {
    for (let i = 0; i < 60; i++) wrote(general, 100 - i);
    wrote(general, 2, { pinned: true });
    wrote(general, 1, { type: 3 });
    const all = await w.prepare("purge_messages", theirs(), w.members.mod);
    expect(all.prepared.count).toBe(60);
    expect(all.prepared.warnings).toContain("ℹ️ 1 pinned message stays");
    const some = await w.prepare("purge_messages", theirs({ count: 30, keep_newest: 2 }), w.members.mod);
    expect(some.prepared.count).toBe(30);
    expect(some.prepared.targets.map((t) => t.id)).not.toContain(hits[59]!.id);
    expect((await w.prepare("purge_messages", theirs({ contains: "needle" }), w.members.mod).catch((err: Error) => err.message))).toContain("I found no messages by");
  });

  it("the other filters work, but not bots or people", async () => {
    wrote(general, 5, { content: "see https://example.com/x" });
    wrote(general, 4, { attachments: 1 });
    for (const filter of ["links", "attachments"]) expect((await w.prepare("purge_messages", theirs({ filter }), w.members.mod)).prepared.count).toBe(1);
    for (const filter of ["bots", "humans"]) expect(await w.refusalCode("purge_messages", theirs({ filter }), w.members.mod)).toBe("invalid");
  });

  it("looks through the newest 100 of each channel while the search isn't ready, and says so", async () => {
    w.rest.on("GET", /messages\/search$/, () => ({ code: 110000, retry_after: 60 }));
    const ids = [wrote(general, 5), wrote(w.channels.staff.id, 4)];
    const step = await w.prepare("purge_messages", theirs(), w.members.mod);
    expect(step.prepared.targets.map((t) => t.id).sort()).toEqual(ids.sort());
    expect(step.prepared.warnings).toContain("ℹ️ Discord's search isn't ready, so I looked through the newest 100 messages of each channel");
  });

  it("the asker's own messages and those of someone who left work; someone above doesn't", async () => {
    wrote(general, 5, { author: w.members.mod.id });
    expect((await w.prepare("purge_messages", theirs({ author: "me" }), w.members.mod)).prepared.count).toBe(1);
    expect(await w.refusalCode("purge_messages", theirs({ author: `<@${w.members.admin.id}>` }), w.members.mod)).toBe("hierarchy");
    const gone = w.discord.addUser({ username: "gone" });
    wrote(general, 5, { author: gone });
    const step = await w.prepare("purge_messages", theirs({ author: `<@${gone}>` }), w.members.mod);
    expect((await w.approve(step)).ok).toBe(true);
  });

  it("checks the author again at Approve, in every channel and in one", async () => {
    for (const input of [theirs(), purge({ author: `<@${w.members.member.id}>` })]) {
      wrote(general, 5);
      const step = await w.prepare("purge_messages", input, w.members.mod);
      const roles = [...w.members.member.roles.cache.keys()];
      w.home.setRoles(w.members.member.id, [w.roles.admin.id]);
      expect((await w.approve(step)).line).toContain("at or above yours");
      w.home.setRoles(w.members.member.id, roles);
      vi.spyOn(w.guild.members, "fetch").mockRejectedValueOnce(new Error("timeout"));
      expect((await w.approve(step)).line).toContain("try again in a moment");
      expect(deletes()).toEqual([]);
      expect(await w.approve(step)).toMatchObject({ ok: true });
      w.rest.clear();
    }
  });

  it("leaves what was pinned since the card, reading each channel's pins once", async () => {
    const [kept, goes] = [wrote(general, 5), wrote(general, 4)];
    const step = await w.prepare("purge_messages", theirs(), w.members.mod);
    pins([kept]);
    w.rest.clear();
    const ran = await w.approve(step);
    expect(ran.outcome!.data).toMatchObject({ deleted: 1 });
    expect(await w.left(general)).toEqual([kept]);
    expect(w.rest.calls.filter((call) => call.route.endsWith("/messages/pins"))).toHaveLength(1);
    expect(deletes().map((call) => call.route)).toEqual([`/channels/${general}/messages/${goes}`]);
  });

  it("a message that is gone already doesn't stop the next channel, nor does one that Discord refuses", async () => {
    const extra = w.home.addChannel({ name: "extra" });
    const places = [general, w.channels.staff.id, extra.id];
    const ids = places.map((channel, i) => wrote(channel, 9 - i));
    const step = await w.prepare("purge_messages", theirs(), w.members.mod);
    const order = (step.prepared.input as { areas: Array<{ channel: string }> }).areas.map((area) => area.channel);
    const idIn = (channel: string) => ids[places.indexOf(channel)]!;
    w.rest.fail("DELETE", new RegExp(`/messages/${idIn(order[0]!)}$`), 10008);
    w.rest.fail("DELETE", new RegExp(`/messages/${idIn(order[1]!)}$`), 50013);
    const ran = await w.approve(step);
    expect(ran.outcome!.summary).toBe(`deleted about 1 message by <@${w.members.member.id}> in 1 channel; 1 channel refused; 1 already gone`);
    expect(await w.left(order[2]!)).toEqual([]);
  });

  it("stops after three channels in a row that Discord refuses", async () => {
    const channels = [general, ...Array.from({ length: 4 }, (_, i) => w.home.addChannel({ name: `extra${i}` }).id)];
    channels.forEach((channel, i) => wrote(channel, 20 - i));
    const step = await w.prepare("purge_messages", theirs(), w.members.mod);
    w.rest.fail("DELETE", /\/messages\/\d+$/, 50013);
    const ran = await w.approve(step);
    expect(ran).toMatchObject({ ok: false });
    expect(ran.outcome!.summary).toContain("3 channels refused; I stopped there");
    expect(deletes()).toHaveLength(3);
  });
});

describe("delete_message", () => {
  const link = (id: string, channel = general) => `https://discord.com/channels/${w.guild.id}/${channel}/${id}`;

  it("deletes one message after a card that links to it, with a copy in the mod log", async () => {
    const id = say("buy my @everyone coins");
    const step = await w.prepare("delete_message", { message: link(id), reason: "ad" }, w.members.mod);
    expect(step.prepared).toMatchObject({ risk: "confirm", effect: { destroys: true }, velocity: [{ kind: "messages", established: 1 }] });
    expect(step.prepared.summary).toBe(`delete a message by <@${w.members.member.id}> in <#${general}> (reason: ad)`);
    expect(step.prepared.warnings![0]).toContain(link(id));
    expect(JSON.stringify(step.prepared)).not.toContain("coins");
    const ran = await w.approve(step);
    expect(ran.ok).toBe(true);
    expect(await w.left(general)).toEqual([]);
    expect(w.rest.find("DELETE", /\/messages\/\d+$/)!.reason).toMatch(new RegExp(`^ZARU AI · ${w.members.mod.id}`));
    expect(JSON.stringify(w.discord.postsIn(w.channels.log.id))).toContain("coins");
  });

  it("names neither the member nor their words in a log that others than the readers of an admins-only ticket can open", async () => {
    const ticket = w.home.addChannel({ name: "admin-ticket", overwrites: [{ id: w.guild.id, deny: ["ViewChannel"] }, { id: w.me.id, type: "member", allow: ["ViewChannel", "ManageMessages"] }] });
    w.tables.add(tickets, { guildId: w.guild.id, channelId: ticket.id, openerId: w.members.member.id, audience: "admins" });
    const { log } = w.channels;
    const remove = async (channel: string) => {
      const step = await w.prepare("delete_message", { message: link(say("the mod was unfair", {}, channel), channel), reason: "about a mod" }, w.members.admin);
      const ran = await w.approve(step);
      return { ...step.prepared, line: ran.line, posted: JSON.stringify(w.discord.postsIn(log.id).at(-1)) };
    };
    const quiet = await remove(ticket.id);
    expect(quiet).toMatchObject({ summary: `delete a message in <#${ticket.id}>`, line: `✅ deleted a message in <#${ticket.id}>`, warnings: [expect.stringContaining("🔗"), "ℹ️ Reason: about a mod"] });
    expect(quiet.posted).toContain(`A message in <#${ticket.id}>, deleted for <@${w.members.admin.id}>; its author and text aren't shown, because this log has other readers`);
    expect(`${quiet.line} ${quiet.posted}`).not.toMatch(new RegExp(`unfair|about a mod|${w.members.member.id}`));

    // a channel that members open through a role is no ticket
    const vips = w.home.addChannel({ name: "vip", overwrites: [{ id: w.guild.id, deny: ["ViewChannel"] }, { id: w.roles.vip.id, allow: ["ViewChannel"] }, { id: w.me.id, type: "member", allow: ["ViewChannel", "ManageMessages"] }] });
    const copied = await remove(vips.id);
    expect(copied.line).toContain(`by <@${w.members.member.id}>`);
    expect(copied.posted).toContain("the mod was unfair");
    // and a log only admins read gets the copy from the ticket too
    w.home.setOverwrites(log.id, [{ id: w.guild.id, deny: ["ViewChannel"] }, { id: w.roles.mod.id, deny: ["ViewChannel"] }, { id: w.me.id, type: "member", allow: ["ViewChannel", "SendMessages", "EmbedLinks"] }]);
    expect((await remove(ticket.id)).posted).toContain("the mod was unfair");
  });

  it("never ZARU's own system posts, a log channel, or one that is gone", async () => {
    const card = say("", { authorId: w.me.id, components: [{ type: 1, components: [{ type: 2, style: 3, label: "Approve", custom_id: "zaru:plan:x" }] }] });
    expect(await w.refusalCode("delete_message", { message: link(card), reason: "" }, w.members.owner)).toBe("protected");
    const logged = say("x", {}, w.channels.log.id);
    expect(await w.refusalCode("delete_message", { message: link(logged, w.channels.log.id), reason: "" }, w.members.owner)).toBe("protected");
    const id = say("x");
    const step = await w.prepare("delete_message", { message: link(id), reason: "" }, w.members.mod);
    await w.client.rest.delete(`/channels/${general}/messages/${id}`);
    expect((await w.approve(step)).ok).toBe(false);
  });
});
