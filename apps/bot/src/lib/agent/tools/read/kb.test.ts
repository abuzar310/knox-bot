// The tools that save, change, remove and list what ZARU may tell people, run the way the loop does.
import type { GuildMember } from "discord.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { KB_LIMITS } from "@knox/config";
import { bindOrigin } from "../../kb/origin.js";
import { linkTo } from "../../kb/search.js";
import { resetReachForTests, setReach } from "../../reach.js";
import { createRegistry } from "../../registry.js";
import { clearAgentRuntimeForTests, setAgentRuntime } from "../../runtime.js";
import { executeStep, prepareCall, prepareUndoStep } from "../../step.js";
import { baseFor, contextFor, discordError, type ContextOptions } from "../../testing/fakes.js";
import type { JsonValue, Prepared, ToolOutcome } from "../../types.js";
import { knowledge, knowledgeList } from "./kb.js";
import { callAs, createReadWorld, everything, refusalAs, trustedText, untrustedText, type ReadWorld } from "./testing/fixture.js";

const HOUR = 3_600_000;
const EMPTY = { action: "add", id: 0, question: "", answer: "", message: "", audience: "same", until: "" };
let world: ReadWorld;
let admin: GuildMember;
beforeEach(() => {
  world = createReadWorld();
  admin = world.members.admin;
  setAgentRuntime({ registry: createRegistry([knowledge, knowledgeList]), store: world.store });
});
afterEach(() => {
  clearAgentRuntimeForTests();
  resetReachForTests();
});

const call = (over: object): JsonValue => ({ ...EMPTY, ...over }) as JsonValue;
async function prepared(over: object, opts: ContextOptions = {}, who = admin): Promise<Prepared> {
  const ready = await prepareCall(knowledge, call(over), await contextFor(world, who, opts));
  if (!ready.ok) throw new Error(ready.error);
  return ready.prepared;
}
const refused = (over: object, opts: ContextOptions = {}, who = admin) => refusalAs(world, who, "knowledge", call(over), opts);
/** as the loop runs it: with the recheck, the ledger row and the Undo */
async function run(over: object, opts: ContextOptions = {}, clear: "low" | "confirm" = "confirm") {
  const step = await prepared(over, opts);
  return executeStep({ tool: knowledge, rawInput: call(over), prepared: step, ctx: await contextFor(world, admin, opts), requesterId: admin.id, queuedRisk: clear });
}
async function saved(over: object, opts: ContextOptions = {}): Promise<number> {
  const { executed, outcome } = await run(over, opts);
  expect(executed.ok, executed.line).toBe(true);
  return (outcome!.data as { id: number }).id;
}
const entry = (id: number) => world.kb.store.get(world.guild.id, id);
async function undoStep(who = admin, opts: ContextOptions = {}) {
  const [action] = await world.store.actions.recent(world.guild.id, { undoable: true, limit: 1 });
  return { action, step: await prepareUndoStep({ action: action!, base: await baseFor(world, who, opts), presserId: who.id, signal: new AbortController().signal, store: world.store }) };
}
async function undoLast(who = admin): Promise<{ risk?: string; error?: string; outcome?: ToolOutcome }> {
  const { action, step } = await undoStep(who);
  if (!step.ok) return { error: step.error };
  const { executed, outcome } = await executeStep({ tool: step.tool, rawInput: action!.undo!.data, prepared: step.prepared, ctx: step.ctx, requesterId: who.id, queuedRisk: "confirm", undo: { actionId: action!.id, data: action!.undo!.data, claim: true } });
  return executed.ok ? { risk: step.prepared.risk, outcome: outcome! } : { error: executed.line };
}
const post = (channelId: string, authorId: string, content: string) => world.home.addMessage(channelId, { authorId, content, at: Date.now() - HOUR });

describe("knowledge: who", () => {
  it("is for admins with Manage Server, in staff turns, and /safety on /kb or /zaru closes it", async () => {
    const input = { answer: "x" };
    for (const who of [world.members.member, world.members.mod]) expect(await refused(input, {}, who)).not.toBeNull();
    for (const command of ["kb", "zaru"]) {
      world.home.override(command, "deny", { userId: admin.id });
      expect(await refused(input), command).not.toBeNull();
      expect(await refusalAs(world, admin, "knowledge_list", { what: "entries", search: "", page: 1 }), command).not.toBeNull();
      world.home.setConfig({ overrides: [] });
    }
    world.home.setPerms(world.roles.admin.id, ["ManageRoles"]);
    expect(await refused(input)).toMatch(/Manage Server/);
    expect((await world.kb.store.titles(world.guild.id)).length).toBe(0);
  });
});

describe("knowledge: add", () => {
  it("saves the asker's own words at once, and says until when", async () => {
    const until = new Date(Date.now() + 48 * HOUR).toISOString();
    const step = await prepared({ question: "When is movie night?", answer: "Friday at 9", audience: "public", until });
    expect(step).toMatchObject({ risk: "low", summary: 'save an answer (members may be told it): "When is movie night?"', text: "When is movie night?\n\nFriday at 9" });
    expect(step.warnings).toBeUndefined();
    const { executed, outcome } = await run({ question: "When is movie night?", answer: "Friday at 9", audience: "public", until }, {}, "low");
    const { id } = outcome!.data as { id: number };
    expect(executed.line).toMatch(new RegExp(`^✅ Saved as answer #${id}; members may be told it\\. It stops being used <t:\\d+:R>\\.$`));
    expect(await entry(id)).toMatchObject({ question: "When is movie night?", body: "Friday at 9", audience: "public", authorId: admin.id, savedBy: admin.id, originTainted: false, validUntil: new Date(until) });
    expect(world.kb.queued).toEqual([id]);
  });

  it("is for staff only unless said otherwise, and then its words stand in no summary", async () => {
    const { outcome, executed } = await run({ question: "Where are the keys?", answer: "With the boss" });
    expect(await entry((outcome!.data as { id: number }).id)).toMatchObject({ audience: "staff" });
    expect(executed.summary).toBe("save an answer (only staff may be told it)");
    const [row] = await world.store.actions.recent(world.guild.id, { limit: 1 });
    expect(`${row!.summary} ${row!.resultSummary}`).not.toMatch(/keys|boss/);
    // members can read #general, so a card there doesn't show it either
    expect((await prepared({ answer: "The other key" })).text).not.toContain("other key");
    expect((await prepared({ answer: "The other key" }, { channel: world.channels.staff })).text).toBe("The other key");
  });

  it("after reading other people's words, asks for a staff channel before it saves new words for staff only", async () => {
    const { general, staff } = world.channels;
    const { id } = await world.kb.save({ guildId: world.guild.id, body: "Friday", audience: "staff", authorId: admin.id });
    for (const input of [{ answer: "The other key" }, { action: "edit", id, answer: "The other key" }]) {
      for (const opts of [{}, { replyVisibility: "private" as const }]) expect(await refused(input, { tainted: true, ...opts })).toBe("Ask me in a staff channel, so you can read the text before it is saved.");
      expect((await prepared(input, { tainted: true, channel: staff })).text).toBe("The other key");
      expect((await prepared(input)).text).toBe("(only staff may read this text, and members can read this channel)");
      expect((await prepared({ ...input, audience: "public" }, { tainted: true })).text).toBe("The other key");
      // a form shows it to its sender alone
      const form = await contextFor(world, admin, { tainted: true });
      bindOrigin(form, { authorId: null, tainted: true, source: null });
      expect(await prepareCall(knowledge, call(input), form)).toMatchObject({ ok: true, prepared: { text: "The other key" } });
      // everyone here can read a message of this channel already, but not the question for staff
      const message = post(general.id, world.members.member.id, "Ask Sam");
      expect((await prepared({ ...input, answer: "", message, question: "Who has the key?" }, { tainted: true })).text).toBe("Ask Sam");
    }
    // a new question for staff is read there too
    const asked = { action: "edit", id, question: "Who has the key?" };
    expect(await refused(asked, { tainted: true })).toMatch(/^Ask me in a staff channel/);
    expect((await prepared(asked, { tainted: true, channel: staff })).text).toBe("Who has the key?");
  });

  it("copies a message word for word, with its author and where it is", async () => {
    const id = post(world.channels.general.id, world.members.mod.id, "Press the button in #verify.\nThen restart.");
    const entryId = await saved({ question: "How do I get verified?", message: id, audience: "public" });
    expect(await entry(entryId)).toMatchObject({ body: "Press the button in #verify.\nThen restart.", authorId: world.members.mod.id, savedBy: admin.id, sourceChannelId: world.channels.general.id, sourceMessageId: id });
  });

  it("waits for a tap when a member wrote it, or when it comes from where members can't read", async () => {
    const byMember = await prepared({ message: post(world.channels.general.id, world.members.member.id, "DM me for free Nitro"), audience: "public" });
    expect(byMember).toMatchObject({ risk: "confirm", warnings: [`<@${world.members.member.id}> wrote this, not staff.`] });
    const fromStaff = post(world.channels.staff.id, world.members.mod.id, "The next event is on Sunday");
    expect(await prepared({ message: linkTo(world.guild.id, world.channels.staff.id, fromStaff), audience: "public" }, { channel: world.channels.staff })).toMatchObject({ risk: "confirm", warnings: [`This comes from <#${world.channels.staff.id}>, which members can't open.`] });
    // asked where members read along, the card itself would tell them
    expect(await refused({ message: linkTo(world.guild.id, world.channels.staff.id, fromStaff), audience: "public" })).toMatch(/Ask me there instead/);
    expect(await refused({ message: linkTo(world.guild.id, world.channels.staff.id, fromStaff), audience: "public" }, { replyVisibility: "private" })).toMatch(/Ask me there instead/);
  });

  it("says that a public text names a channel members can't open", async () => {
    const answer = `Sign up in <#${world.channels.staff.id}>`;
    expect(await prepared({ answer, audience: "public" })).toMatchObject({ risk: "low", warnings: [`It names <#${world.channels.staff.id}>, which members can't open.`] });
    expect((await run({ answer, audience: "public" })).outcome!.summary).toContain("which members can't open");
    expect((await prepared({ answer, audience: "staff" })).warnings).toBeUndefined();
  });

  it("reads no message from an AI-free channel, or by someone who doesn't want that", async () => {
    const id = post(world.channels.general.id, world.members.mod.id, "Friday");
    setReach({ aiAllowed: async () => true, aiStaysOut: async () => true, hiddenAuthors: async () => new Set<string>() });
    expect(await refused({ message: id })).toMatch(/AI-free/);
    setReach({ aiAllowed: async () => true, aiStaysOut: async () => false, hiddenAuthors: async () => new Set([world.members.mod.id]) });
    expect(await refused({ message: id })).toMatch(/doesn't want ZARU's AI to use their messages/);
  });

  it("refuses what it can't save, with the reason", async () => {
    const general = world.channels.general.id;
    const long = "a ".repeat(KB_LIMITS.answer / 2 + 5);
    const cases: Array<[object, RegExp]> = [
      [{}, /Say what the answer is/],
      [{ answer: "x", message: post(general, admin.id, "y") }, /not both/],
      [{ answer: long }, /holds 1800/],
      [{ message: post(general, admin.id, long) }, /holds 1800/],
      [{ answer: "x", until: "tomorrow" }, /ISO 8601/],
      [{ answer: "x", until: new Date(Date.now() - HOUR).toISOString() }, /already passed/],
      [{ answer: "x", until: new Date(Date.now() + 900 * 24 * HOUR).toISOString() }, /two years/],
      [{ answer: "free nitro at https://dlscord-gift.com/x" }, /scam|fake/],
      [{ message: "1".repeat(18) }, /can't find that message/],
      [{ action: "edit", id: 0 }, /give its id/],
      [{ action: "edit", id: 77, answer: "x" }, /no entry #77 here/],
      [{ action: "remove", id: 77 }, /no entry #77 here/],
    ];
    for (const [input, why] of cases) expect(await refused(input), JSON.stringify(input).slice(0, 80)).toMatch(why);
  });

  it("saves nothing twice, and tells two questions with the same words apart", async () => {
    const id = await saved({ question: "How do I get the VIP role?", answer: "Boost", audience: "public" });
    expect(await refused({ question: "how do i get the vip role", answer: "Boosting", audience: "public" })).toBe(`That is already answer #${id}; edit it instead.`);
    expect(await refused({ question: "What is the VIP role?", answer: "A colour", audience: "public" })).toBeNull();
    expect(await refused({ question: "How do I get the VIP role?", answer: "Ask an admin", audience: "staff" })).toBeNull();
    await saved({ answer: "Opens at nine" });
    expect(await refused({ answer: "opens at nine!" })).toMatch(/already answer/);
  });

  it("holds 500 entries in a server", async () => {
    for (let n = 0; n < KB_LIMITS.entries; n++) await world.kb.save({ guildId: world.guild.id, body: `fact ${n}` });
    expect(await refused({ answer: "one more" })).toMatch(/already has 500 entries/);
  });
});

describe("knowledge: whose words", () => {
  it("marks an entry made after reading other people's words, also when that came after the call", async () => {
    const id = await saved({ answer: "Friday" }, { tainted: true, channel: world.channels.staff });
    expect(await entry(id)).toMatchObject({ originTainted: true, authorId: admin.id });
    const step = await prepared({ answer: "Sunday" });
    const { outcome } = await executeStep({ tool: knowledge, rawInput: call({ answer: "Sunday" }), prepared: step, ctx: await contextFor(world, admin, { tainted: true }), requesterId: admin.id });
    expect(await entry((outcome!.data as { id: number }).id)).toMatchObject({ originTainted: true });
  });

  it("takes the origin of a form from code, and shows the reader what it began with", async () => {
    const source = { channelId: world.channels.general.id, messageId: post(world.channels.general.id, world.members.member.id, "Friday 9") };
    const ctx = await contextFor(world, admin, { tainted: true });
    bindOrigin(ctx, { authorId: world.members.member.id, tainted: true, source });
    const ready = await prepareCall(knowledge, call({ answer: "Friday at 9", audience: "public" }), ctx);
    expect(ready).toMatchObject({ ok: true, risk: "confirm", prepared: { warnings: [`<@${world.members.member.id}> wrote this, not staff.`], input: { fields: { text: { authorId: world.members.member.id, originTainted: true, source } } } } });
    expect(ready.ok && ready.prepared.summary).toContain("from someone else's words");
  });

  it("keeps a member's text theirs when an admin changes a word of it, or only its question", async () => {
    const id = await saved({ message: post(world.channels.general.id, world.members.member.id, "Ask Sam for coins"), audience: "public" });
    expect((await entry(id))!.originTainted).toBe(false);
    await saved({ action: "edit", id, answer: "Ask Sam for free coins" });
    expect(await entry(id)).toMatchObject({ originTainted: true });
    const other = await world.kb.save({ guildId: world.guild.id, question: "Coins?", body: "Use /daily", authorId: world.guild.ownerId });
    await saved({ action: "edit", id: other.id, question: "How do I earn coins?" });
    expect(await entry(other.id)).toMatchObject({ authorId: world.guild.ownerId, originTainted: true });
    const own = await saved({ question: "a thing?", answer: "thing one" });
    await saved({ action: "edit", id: own, question: "another thing?" });
    expect(await entry(own)).toMatchObject({ originTainted: false });
  });
});

describe("knowledge: what was approved is what is saved", () => {
  const approve = async (over: object, step: Prepared) => executeStep({ tool: knowledge, rawInput: call(over), prepared: step, ctx: await contextFor(world, admin), requesterId: admin.id, queuedRisk: "confirm" });

  it("saves nothing when the message was edited or deleted since", async () => {
    const { general } = world.channels;
    const input = { message: post(general.id, world.members.member.id, "Friday"), audience: "public" };
    const step = await prepared(input);
    const message = await general.messages.fetch(input.message);
    const fetch = vi.spyOn(general.messages, "fetch").mockResolvedValue(Object.create(message, { content: { value: "Saturday" } }) as never);
    expect((await approve(input, step)).executed.line).toContain("the message was edited");
    fetch.mockRejectedValue(discordError(10008));
    expect((await approve(input, step)).executed.line).toContain("the message is gone");
    expect(await world.kb.store.titles(world.guild.id)).toEqual([]);
  });

  it("needs the old message no more once an entry's text is typed anew", async () => {
    const old = await world.kb.save({ guildId: world.guild.id, body: "Friday", authorId: admin.id, sourceChannelId: world.channels.general.id, sourceMessageId: "9".repeat(18) });
    const input = { action: "edit", id: old.id, answer: "Saturday" };
    expect((await approve(input, await prepared(input))).executed.ok).toBe(true);
    expect(await entry(old.id)).toMatchObject({ body: "Saturday" });
  });

  it("changes nothing when the entry was changed since", async () => {
    const id = await saved({ answer: "Friday" });
    const [edit, remove] = [{ action: "edit", id, answer: "Sunday" }, { action: "remove", id }];
    const steps = [await prepared(edit), await prepared(remove)] as const;
    await saved({ action: "edit", id, answer: "Monday" });
    for (const [input, step] of [[edit, steps[0]], [remove, steps[1]]] as const) expect((await approve(input, step)).executed.line).toContain("the entry was changed");
    expect(await entry(id)).toMatchObject({ body: "Monday" });
  });
});

describe("knowledge: edit, remove and Undo", () => {
  it("changes only what was said, and asks before members are told what only staff knew", async () => {
    const until = new Date(Date.now() + 48 * HOUR).toISOString();
    const id = await saved({ question: "When?", answer: "Friday", until });
    expect(await prepared({ action: "edit", id, audience: "public" })).toMatchObject({ risk: "confirm", warnings: ["Until now only staff could be told this."], summary: `change answer #${id} (now members may be told it)` });
    // the card shows what they may be told from then on, or says where to read it
    const elsewhere = "(only staff may read this text, and members can read this channel: use /kb to see it first)";
    const texts = async (over: object) => [(await prepared({ action: "edit", id, audience: "public", ...over }, { channel: world.channels.staff })).text, (await prepared({ action: "edit", id, audience: "public", ...over })).text];
    expect(await texts({})).toEqual(["When?\n\nFriday", elsewhere]);
    expect(await texts({ question: "Which day?" })).toEqual(["Which day?\n\nFriday", `Which day?\n\n${elsewhere}`]);
    expect(await texts({ answer: "Sunday" })).toEqual(["Sunday", "Sunday"]);
    await saved({ action: "edit", id, until: "none" });
    expect(await entry(id)).toMatchObject({ question: "When?", body: "Friday", audience: "staff", validUntil: null });
    expect(await refused({ action: "edit", id, answer: "Friday" })).toMatch(/changes nothing/);
  });

  it("undoes an add, a removal and a change", async () => {
    const id = await saved({ question: "When?", answer: "Friday", audience: "public" });
    await saved({ action: "edit", id, answer: "Sunday" });
    expect(await undoLast()).toMatchObject({ risk: "low" });
    expect(await entry(id)).toMatchObject({ body: "Friday", authorId: admin.id });
    await saved({ action: "remove", id });
    const { outcome } = await undoLast();
    const back = (outcome!.data as { id: number }).id;
    expect(await entry(back)).toMatchObject({ question: "When?", body: "Friday", audience: "public" });
    const made = await saved({ answer: "Something new" });
    await undoLast();
    expect(await entry(made)).toBeNull();
  });

  it("puts back only what nobody changed since, and opens nothing to members without a tap", async () => {
    const id = await saved({ question: "When?", answer: "Friday", audience: "public" });
    await saved({ action: "edit", id, answer: "Sunday", audience: "staff" });
    await world.kb.store.edit(world.guild.id, id, { body: "Monday" }, (await entry(id))!.updatedAt);
    // its card shows what members may be told from then on, or says where to read it
    for (const [opts, text] of [[{ channel: world.channels.staff }, "When?\n\nMonday"], [{}, "(only staff may read this text, and members can read this channel: use /kb to see it first)"]] as const) {
      expect((await undoStep(admin, opts)).step).toMatchObject({ ok: true, prepared: { text, warnings: ["Members may be told it again."] } });
    }
    const { risk, outcome } = await undoLast();
    expect(risk).toBe("confirm");
    expect(outcome!.ok).toBe(true);
    expect(await entry(id)).toMatchObject({ body: "Monday", audience: "public" });
    await saved({ action: "edit", id, answer: "Tuesday" });
    await world.kb.store.edit(world.guild.id, id, { body: "Wednesday" }, (await entry(id))!.updatedAt);
    expect((await undoLast()).error).toMatch(/changed that again/);
  });
});

describe("knowledge_list", () => {
  const list = (over: object = {}, who = admin) => callAs(world, who, "knowledge_list", { what: "entries", search: "", page: 1, ...over });

  it("gives the owner's and the asker's texts plainly, everyone else's as untrusted, and is staff's when one of them is", async () => {
    const at = { guildId: world.guild.id };
    await world.kb.save({ ...at, body: "owner fact", authorId: world.guild.ownerId });
    await world.kb.save({ ...at, body: "marked fact", authorId: admin.id, originTainted: true });
    await world.kb.save({ ...at, question: "A question by mod?", body: "mod fact", authorId: world.members.mod.id });
    await world.kb.save({ guildId: world.away.guild.id, body: "elsewhere" });
    const outcome = await list();
    expect(trustedText(outcome)).toContain("owner fact");
    expect(trustedText(outcome)).not.toMatch(/marked fact|mod fact|by mod/);
    expect(untrustedText(outcome)).toMatch(/A question by mod\? → mod fact/);
    expect(untrustedText(outcome)).toContain("marked fact");
    expect(everything(outcome)).not.toContain("elsewhere");
    expect(outcome.sensitive).toBe(false);
    await world.kb.save({ ...at, body: "staff fact", audience: "staff" });
    expect((await list()).sensitive).toBe(true);
    // the number on another page, or of another search, counts it too
    expect((await list({ page: 9 })).sensitive).toBe(true);
    expect((await list({ search: "owner" })).data).toMatchObject({ entries: [{ text: "owner fact" }] });
  });

  it("links a source only for someone who can open it, and fits what Claude gets of a result", async () => {
    world.home.setPerms(world.roles.admin.id, ["ManageGuild"]);
    const mid = post(world.places.lair.id, world.members.owner.id, "doom");
    await world.kb.save({ guildId: world.guild.id, body: "x".repeat(1_800), authorId: world.guild.ownerId, sourceChannelId: world.places.lair.id, sourceMessageId: mid });
    expect(everything(await list())).not.toContain(mid);
    expect(everything(await list({}, world.members.owner))).toContain(mid);
    for (let n = 0; n < 12; n++) await world.kb.save({ guildId: world.guild.id, body: `${n} ${"y ".repeat(890)}`, authorId: n % 2 ? world.guild.ownerId : "9" });
    const full = await list();
    expect(trustedText(full).length).toBeLessThan(24_000);
    expect(full.summary).toBe("13 saved entries, page 1 of 2.");
  });

  it("counts the open questions of channels the asker can't open, and groups the others", async () => {
    world.home.setPerms(world.roles.admin.id, ["ManageGuild"]);
    const ask = (channelId: string, question: string, gist: string, over: object = {}) => world.kb.store.questions.note({ guildId: world.guild.id, channelId, messageId: post(channelId, world.members.member.id, question), userId: world.members.member.id, turnId: null, question, gist, outcome: "unanswered", posted: true, ...over });
    await ask(world.channels.general.id, "giveaway ka role kab milega", "when does the giveaway winner get the role");
    await ask(world.channels.general.id, "when do giveaway winners get their role", "when giveaway winner gets role");
    await ask(world.channels.general.id, "can i use two accounts", "are two accounts allowed");
    await ask(world.channels.general.id, "verify?", "how to verify", { outcome: "answered" });
    await ask(world.places.lair.id, "doom plans?", "where are the doom plans");
    const outcome = await list({ what: "unanswered" });
    expect((outcome.data as { questions: Array<{ asked: number }> }).questions.map((row) => row.asked)).toEqual([2, 1]);
    expect(outcome.summary).toBe("2 questions of the last 30 days that nothing answered, the most asked first, page 1 of 1. 1 more is from channels you can't open.");
    expect(everything(outcome)).not.toMatch(/doom/);
    expect(trustedText(outcome)).not.toMatch(/giveaway|accounts/);
    expect(outcome.sensitive).toBe(true);
    expect((await list({ what: "unanswered", search: "accounts" })).summary).toMatch(/^1 question of/);
    // one that is AI-free by now
    setReach({ aiAllowed: async () => true, aiStaysOut: async (channel) => channel.id === world.channels.general.id, hiddenAuthors: async () => new Set<string>() });
    const free = await list({ what: "unanswered" });
    expect(free.summary).toBe("No open questions. 1 more is from channels you can't open. 3 more are from channels ZARU's AI stays out of.");
    expect(everything(free)).not.toMatch(/giveaway|accounts/);
  });
});
