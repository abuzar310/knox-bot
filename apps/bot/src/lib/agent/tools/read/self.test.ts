import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ChannelType, type GuildMember, type GuildTextBasedChannel } from "discord.js";
import { createRegistry } from "../../registry.js";
import { clearAgentRuntimeForTests, setAgentRuntime } from "../../runtime.js";
import { executeStep, prepareCall, prepareUndoStep } from "../../step.js";
import { baseFor, contextFor, type ContextOptions } from "../../testing/fakes.js";
import type { JsonValue, NewMemory, Prepared, ToolOutcome } from "../../types.js";
import { READ_TOOLS } from "./index.js";
import { MAX_FACTS, MAX_MEMORIES, MAX_REMINDERS, REMINDER_DM_CHANNEL } from "./self.js";
import { callAs, createReadWorld, everything, refusalAs, toolNamed, trustedText, untrustedText, withReminders, type ReadWorld } from "./testing/fixture.js";

let world: ReadWorld;
beforeEach(() => {
  world = createReadWorld();
});

afterEach(() => clearAgentRuntimeForTests());

const HOUR = 3_600_000;

/** the call the gate hands out, before it runs */
async function prepared(member: GuildMember, name: string, input: JsonValue, opts: ContextOptions = {}): Promise<Prepared> {
  const ready = await prepareCall(toolNamed(name), input, await contextFor(world, member, opts));
  if (!ready.ok) throw new Error(ready.error);
  return ready.prepared;
}

/** what the Undo button does: prepareUndo with the stored data, then undo */
async function undo(member: GuildMember, outcome: ToolOutcome, opts: ContextOptions = {}): Promise<ToolOutcome> {
  const tool = toolNamed(outcome.undo!.tool);
  const ctx = await contextFor(world, member, opts);
  return tool.undo!(await tool.prepareUndo!(JSON.parse(JSON.stringify(outcome.undo!.data)), ctx), ctx);
}

describe("my_reminders", () => {
  beforeEach(() => {
    world.settings.moderation.blockedWords = ["walnutty"];
  });
  const base = { action: "create", text: "feed the cat", when: "", minutes: 30, id: 0 };
  let rows: ReturnType<typeof withReminders>;
  beforeEach(() => {
    rows = withReminders(world);
  });
  const seed = (n: number, over: Partial<(typeof rows)[number]> = {}) => {
    const row = { id: 500 + n, guildId: world.guild.id, userId: world.members.member.id, channelId: world.channels.general.id, text: `r${n}`, fireAt: new Date(Date.now() + n * HOUR), ...over };
    rows.push(row);
    return row;
  };

  it("sets one for the asker in this channel, counted from when they asked", async () => {
    const askedAt = Date.now() - 60_000;
    const outcome = await callAs(world, world.members.member, "my_reminders", base, { askedAt });
    expect(rows).toEqual([{ id: expect.any(Number), guildId: world.guild.id, userId: world.members.member.id, channelId: world.channels.general.id, text: "feed the cat", fireAt: new Date(askedAt + 30 * 60_000) }]);
    expect(outcome).toMatchObject({ ok: true, data: { id: rows[0]!.id, byDirectMessage: false } });
    expect(outcome.undo).toMatchObject({ tool: "my_reminders", fidelity: "full" });
    const at = Math.floor((askedAt + 30 * 60_000) / 1000);
    expect(outcome.summary).toBe(`Reminder #${rows[0]!.id} is set for <t:${at}:F> (<t:${at}:R>), in <#${world.channels.general.id}>.`);
    const when = new Date(Date.now() + 5 * HOUR);
    await callAs(world, world.members.member, "my_reminders", { ...base, minutes: 0, when: when.toISOString() });
    expect(rows[1]!.fireAt).toEqual(when);
    await callAs(world, world.members.member, "my_reminders", { ...base, minutes: 0, when: "2027-01-02T10:00:00+05:30" });
    expect(rows[2]!.fireAt.toISOString()).toBe("2027-01-02T04:30:00.000Z");
  });

  it("shows the text on the card but keeps it out of the summary, the targets and the ledger", async () => {
    const step = await prepared(world.members.member, "my_reminders", base);
    expect(step).toMatchObject({ text: "feed the cat", risk: "low", effect: { fanout: 1 } });
    expect(step.summary).not.toContain("cat");
    expect(step.targets.map((target) => target.id)).not.toContain(world.members.member.id);
    expect(JSON.stringify(toolNamed("my_reminders").redact!(step.input as never))).not.toContain("cat");
    expect((await prepared(world.members.member, "my_reminders", { ...base, action: "list" })).effect?.fanout).toBe(0);
  });

  it.each([
    ["neither when nor minutes", { minutes: 0 }, /Say when/],
    ["both", { when: "2027-01-02T10:00:00Z" }, /not both/],
    ["no offset", { minutes: 0, when: "2027-01-02T10:00:00" }, /offset/],
    ["the past", { minutes: 0, when: "2020-01-02T10:00:00Z" }, /already passed/],
    ["too far ahead", { minutes: 0, when: "2031-01-02T10:00:00Z" }, /year ahead/],
    ["no text", { text: "  " }, /what to remind/],
    ["a text that is too long", { text: "x".repeat(501) }, /500 characters/],
    ["a blocked word", { text: "buy walnutty things" }, /blocked words/],
    ["a scam link", { text: "open https://dlscord-gift.example/free" }, /scam/],
  ])("refuses %s", async (_what, input, why) => {
    expect(await refusalAs(world, world.members.member, "my_reminders", { ...base, ...input })).toMatch(why);
    expect(rows).toEqual([]);
  });

  it("holds ten per member and server", async () => {
    for (let n = 1; n < MAX_REMINDERS; n++) seed(n);
    seed(50, { userId: world.members.vip.id });
    seed(51, { guildId: world.away.guild.id });
    await callAs(world, world.members.member, "my_reminders", base);
    expect(await refusalAs(world, world.members.member, "my_reminders", base)).toMatch(/already have 10/);
  });

  it("delivers by direct message where the asker can't write, in official channels, and when asked in private", async () => {
    const { member, vip } = world.members;
    const where = async (channel: GuildTextBasedChannel, opts: ContextOptions = {}) => {
      rows.length = 0;
      await callAs(world, member, "my_reminders", base, { channel, ...opts });
      return rows[0]!.channelId;
    };
    const { general } = world.channels;
    expect(await where(general)).toBe(general.id);
    expect(await where(general, { replyVisibility: "private" })).toBe(REMINDER_DM_CHANNEL);
    expect(await where(world.places.gossip)).toBe(REMINDER_DM_CHANNEL);
    world.home.setPerms(world.guild.id, ["ViewChannel", "SendMessages", "SendMessagesInThreads", "ReadMessageHistory"]);
    expect(await where(world.places.gossip)).toBe(world.places.gossip.id);
    const news = world.home.addChannel({ name: "news", type: ChannelType.GuildAnnouncement }) as unknown as GuildTextBasedChannel;
    expect(await where(news)).toBe(REMINDER_DM_CHANNEL);
    world.settings.features.rulesChannelId = general.id;
    expect(await where(general)).toBe(REMINDER_DM_CHANNEL);
    world.settings.features.rulesChannelId = null;
    world.home.setOverwrites(general.id, [{ id: world.roles.member.id, deny: ["SendMessages"] }]);
    expect(await where(general)).toBe(REMINDER_DM_CHANNEL);
    await callAs(world, vip, "my_reminders", base);
    expect(rows[1]!.channelId).toBe(general.id);
    vip.communicationDisabledUntilTimestamp = Date.now() + HOUR;
    expect((await callAs(world, vip, "my_reminders", base)).data).toMatchObject({ byDirectMessage: true });
    world.home.setOverwrites(general.id, [{ id: world.roles.zaru.id, deny: ["SendMessages"] }]);
    const outcome = await callAs(world, member, "my_reminders", base);
    expect(outcome.data).toMatchObject({ byDirectMessage: true });
    expect(outcome.summary).toContain("by direct message");
  });

  it("lists only the asker's own here, the texts untrusted", async () => {
    seed(2);
    seed(1);
    seed(3, { userId: world.members.vip.id, text: "vip thing" });
    seed(4, { guildId: world.away.guild.id, text: "elsewhere thing" });
    seed(5, { channelId: REMINDER_DM_CHANNEL });
    const outcome = await callAs(world, world.members.member, "my_reminders", { ...base, action: "list" });
    expect((outcome.data as { reminders: Array<{ id: number }> }).reminders.map((row) => row.id)).toEqual([501, 502, 505]);
    expect(outcome.sensitive).toBe(true);
    expect(outcome.sourceChannelIds).toEqual([world.channels.general.id]);
    expect(outcome.untrusted).toMatchObject([{ source: "memory" }]);
    expect(everything(outcome)).not.toMatch(/vip thing|elsewhere thing/);
    expect(trustedText(outcome)).not.toContain("r1");
    // an empty list tells nobody anything
    expect((await callAs(world, world.members.mod, "my_reminders", { ...base, action: "list" })).sensitive).toBe(false);
  });

  it("can't cancel or undo another member's or another server's reminder", async () => {
    const theirs = seed(1, { userId: world.members.vip.id });
    const away = seed(2, { guildId: world.away.guild.id });
    for (const row of [theirs, away]) expect(await refusalAs(world, world.members.member, "my_reminders", { ...base, action: "cancel", id: row.id })).toMatch(/no reminder/);
    // even a prepared call for someone else's id deletes nothing: the delete itself is bound to the asker and the server
    const ctx = await contextFor(world, world.members.member);
    const tool = toolNamed("my_reminders");
    for (const row of [theirs, away]) await expect(tool.execute({ input: { action: "cancel", id: row.id }, summary: "", risk: "low", targets: [], effect: {} } as never, ctx)).rejects.toThrow(/already gone/);
    const made = await callAs(world, world.members.vip, "my_reminders", base);
    await expect(undo(world.members.member, made)).rejects.toThrow(/Only the person/);
    expect(rows).toHaveLength(3);
  });

  it("undoes a create and a cancel, and says when it is too late", async () => {
    const { member } = world.members;
    const made = await callAs(world, member, "my_reminders", base);
    await undo(member, made);
    expect(rows).toEqual([]);
    await expect(undo(member, made)).rejects.toThrow(/already gone/);
    const row = seed(1, { text: "keep me" });
    const cancelled = await callAs(world, member, "my_reminders", { ...base, action: "cancel", id: row.id });
    expect(rows).toEqual([]);
    expect(cancelled.summary).not.toContain("keep me");
    await undo(member, cancelled);
    expect(rows).toMatchObject([{ text: "keep me", fireAt: row.fireAt, channelId: row.channelId, userId: member.id }]);
    const late = { ...cancelled, undo: { ...cancelled.undo!, data: { ...(cancelled.undo!.data as object), fireAt: "2020-01-01T00:00:00.000Z" } } } as ToolOutcome;
    await expect(undo(member, late)).rejects.toThrow(/has passed/);
  });
});

describe("my_memory", () => {
  const base = { action: "remember", text: "calls me Sam", id: 0 };
  const all = (userId = world.members.member.id) => world.store.memories.list(world.guild.id, "self", userId, { limit: 100 });
  const add = (over: Partial<NewMemory> = {}) =>
    world.store.memories.add({ guildId: world.guild.id, scope: "self", subjectId: world.members.member.id, text: "main game is chess", authorId: world.members.member.id, audience: "staff", originTainted: false, sourceMessageId: null, ...over });

  it("saves one note about the asker, with whether the turn had read others' words", async () => {
    const { member } = world.members;
    const outcome = await callAs(world, member, "my_memory", base);
    expect(await all()).toMatchObject([{ guildId: world.guild.id, scope: "self", subjectId: member.id, authorId: member.id, text: "calls me Sam", originTainted: false }]);
    expect(outcome.summary).not.toContain("Sam");
    await callAs(world, member, "my_memory", { ...base, text: "lives  by\nthe sea" }, { tainted: true });
    expect((await all())[0]).toMatchObject({ text: "lives by the sea", originTainted: true });
    const step = await prepared(member, "my_memory", { ...base, text: "likes tea" });
    expect(step).toMatchObject({ text: "likes tea", effect: { fanout: 1 } });
    expect(step.summary).not.toContain("tea");
    expect(step.targets.map((target) => target.id)).not.toContain(member.id);
    expect(JSON.stringify(toolNamed("my_memory").redact!(step.input as never))).not.toContain("tea");
  });

  it("holds thirty notes of 300 characters, checks the text and doesn't save one twice", async () => {
    const { member } = world.members;
    expect(await refusalAs(world, member, "my_memory", { ...base, text: "x".repeat(301) })).toMatch(/300 at most/);
    expect(await refusalAs(world, member, "my_memory", { ...base, text: " " })).toMatch(/what to remember/);
    world.settings.moderation.blockedWords = ["walnutty"];
    expect(await refusalAs(world, member, "my_memory", { ...base, text: "loves walnutty things" })).toMatch(/blocked words/);
    await callAs(world, member, "my_memory", base);
    expect(await refusalAs(world, member, "my_memory", { ...base, text: "Calls me  sam" })).toMatch(/already remember/);
    for (let n = 1; n < MAX_MEMORIES; n++) await add({ text: `note ${n}` });
    expect(await refusalAs(world, member, "my_memory", { ...base, text: "one more" })).toMatch(/already keep 30/);
    expect(await refusalAs(world, world.members.vip, "my_memory", { ...base, text: "one more" })).toBeNull();
  });

  it("lists the asker's own notes: plain when they said it themselves, untrusted when the turn was tainted", async () => {
    await add();
    await add({ text: "said in a tainted turn", originTainted: true });
    await add({ subjectId: world.members.vip.id, text: "vip note" });
    await add({ guildId: world.away.guild.id, text: "note elsewhere" });
    await add({ scope: "server", subjectId: null, text: "a server fact" });
    const outcome = await callAs(world, world.members.member, "my_memory", { ...base, action: "list" });
    expect((outcome.data as { notes: Array<{ text: string }> }).notes.map((row) => row.text)).toEqual(["main game is chess"]);
    expect(untrustedText(outcome)).toContain("said in a tainted turn");
    expect(trustedText(outcome)).not.toContain("said in a tainted turn");
    expect(everything(outcome)).not.toMatch(/vip note|elsewhere|server fact/);
    expect(outcome.sensitive).toBe(true);
    expect((await callAs(world, world.members.mod, "my_memory", { ...base, action: "list" })).sensitive).toBe(false);
  });

  it("says that notes are only one part of what is kept, when there are none and when all are forgotten", async () => {
    const { member } = world.members;
    const kept = /Levels, coins, cases and recent questions are stored too, separately: .*never that nothing is\.$/;
    expect((await callAs(world, member, "my_memory", { ...base, action: "list" })).summary).toMatch(kept);
    expect(await refusalAs(world, member, "my_memory", { ...base, action: "forget_all" })).toMatch(kept);
    await add();
    expect((await callAs(world, member, "my_memory", { ...base, action: "list" })).summary).not.toMatch(kept);
    expect((await callAs(world, member, "my_memory", { ...base, action: "forget_all" })).summary).toMatch(kept);
  });

  it("forgets by id or by words, and only the asker's own", async () => {
    const { member } = world.members;
    const mine = await add();
    await add({ text: "main language is French" });
    const others = [await add({ subjectId: world.members.vip.id }), await add({ guildId: world.away.guild.id }), await add({ scope: "server", subjectId: null })];
    for (const row of others) expect(await refusalAs(world, member, "my_memory", { ...base, action: "forget", text: "", id: row.id })).toMatch(/no note/);
    expect(await refusalAs(world, member, "my_memory", { ...base, action: "forget", text: "main" })).toMatch(/2 of your notes/);
    expect(await refusalAs(world, member, "my_memory", { ...base, action: "forget", text: "submarine" })).toMatch(/None of your notes/);
    expect(await refusalAs(world, member, "my_memory", { ...base, action: "forget", text: "" })).toMatch(/which note/);
    await callAs(world, member, "my_memory", { ...base, action: "forget", text: "the main game is chess".replace("the ", "") });
    expect((await all()).map((row) => row.id)).not.toContain(mine.id);
    expect(await all(world.members.vip.id)).toHaveLength(1);
    expect(await world.store.memories.count(world.away.guild.id, "self", member.id)).toBe(1);
    expect(await world.store.memories.count(world.guild.id, "server", null)).toBe(1);
  });

  it("forgets every note of the asker's in one step, and one Undo brings them back in their order", async () => {
    const { member, vip } = world.members;
    expect(await refusalAs(world, member, "my_memory", { ...base, action: "forget_all" })).toMatch(/no notes about you/);
    for (const text of ["one", "two", "three"]) await add({ text, originTainted: text === "two" });
    await add({ subjectId: vip.id });
    await add({ guildId: world.away.guild.id });
    const step = await prepared(member, "my_memory", { ...base, action: "forget_all", text: "" });
    expect(step).toMatchObject({ risk: "low", summary: `forget 3 notes about <@${member.id}>`, effect: { fanout: 1 } });
    const gone = await callAs(world, member, "my_memory", { ...base, action: "forget_all", text: "" });
    expect(gone.summary).toMatch(new RegExp(`^3 notes about <@${member.id}> forgotten\\. `));
    expect(await all()).toEqual([]);
    expect(await all(vip.id)).toHaveLength(1);
    expect(await world.store.memories.count(world.away.guild.id, "self", member.id)).toBe(1);

    await expect(undo(vip, gone)).rejects.toThrow(/Only the person/);
    await undo(member, gone);
    expect((await all()).sort((a, b) => a.id - b.id).map((row) => [row.text, row.originTainted])).toEqual([["one", false], ["two", true], ["three", false]]);
    // only while there is room for all of them
    const again = await callAs(world, member, "my_memory", { ...base, action: "forget_all", text: "" });
    for (let n = 0; n < MAX_MEMORIES - 2; n++) await add({ text: `newer ${n}` });
    await expect(undo(member, again)).rejects.toThrow(/already keep 30/);
  });

  it("undoing a remember forgets it, undoing a forget brings it back as it was, and only for its owner", async () => {
    const { member, vip } = world.members;
    const made = await callAs(world, member, "my_memory", base);
    await expect(undo(vip, made)).rejects.toThrow(/Only the person/);
    expect(await all()).toHaveLength(1);
    await undo(member, made);
    expect(await all()).toEqual([]);
    await expect(undo(member, made)).rejects.toThrow(/already gone/);
    const row = await add({ originTainted: true, sourceMessageId: "123456789012345678" });
    const gone = await callAs(world, member, "my_memory", { ...base, action: "forget", text: "", id: row.id });
    await undo(member, gone);
    expect(await all()).toMatchObject([{ text: row.text, originTainted: true, sourceMessageId: "123456789012345678", subjectId: member.id }]);
  });
});

describe("through core's step runner", () => {
  it("records no text in the ledger's input, and [Undo] works for the asker and nobody else", async () => {
    const rows = withReminders(world);
    setAgentRuntime({ registry: createRegistry(READ_TOOLS, { env: {} }), store: world.store });
    const { member } = world.members;
    const inputs: Array<[string, JsonValue]> = [
      ["my_reminders", { action: "create", text: "zebra crossing", when: "", minutes: 30, id: 0 }],
      ["my_memory", { action: "remember", text: "zebra fan", id: 0 }],
    ];
    const notes = () => world.store.memories.count(world.guild.id, "self", member.id);
    for (const [name, input] of inputs) {
      const ctx = await contextFor(world, member);
      const { executed } = await executeStep({ tool: toolNamed(name), rawInput: input, prepared: await prepared(member, name, input), ctx, requesterId: member.id });
      expect(executed).toMatchObject({ ok: true, undoable: true });
      const row = (await world.store.actions.get(world.guild.id, executed.actionId!))!;
      expect(JSON.stringify([row.input, row.summary, row.resultSummary, row.targetIds])).not.toMatch(new RegExp(`zebra|"${member.id}"`));
      const press = async (who: GuildMember) => prepareUndoStep({ action: row, base: await baseFor(world, who), presserId: who.id, signal: new AbortController().signal, store: world.store });
      for (const other of [world.members.vip, world.members.owner]) expect(await press(other)).toMatchObject({ ok: false });
      const step = await press(member);
      if (!step.ok) throw new Error(step.error);
      const undone = await executeStep({ tool: step.tool, rawInput: null, prepared: step.prepared, ctx: step.ctx, requesterId: member.id, undo: { actionId: row.id, data: row.undo!.data } });
      expect(undone.executed.ok).toBe(true);
    }
    expect(rows).toEqual([]);
    expect(await notes()).toBe(0);
  });

  it("counts again right before it saves, so two at once can't pass the cap", async () => {
    const rows = withReminders(world);
    const { member } = world.members;
    for (let n = 1; n < MAX_REMINDERS; n++) rows.push({ id: n, guildId: world.guild.id, userId: member.id, channelId: world.channels.general.id, text: "r", fireAt: new Date(Date.now() + n * HOUR) });
    const input = { action: "create", text: "last place", when: "", minutes: 30, id: 0 };
    const both = [await prepared(member, "my_reminders", input), await prepared(member, "my_reminders", input)];
    const ctx = await contextFor(world, member);
    const done = await Promise.all(both.map((step) => executeStep({ tool: toolNamed("my_reminders"), rawInput: input, prepared: step, ctx, requesterId: member.id })));
    expect(done.map(({ executed }) => executed.ok).sort()).toEqual([false, true]);
    expect(rows).toHaveLength(MAX_REMINDERS);
  });
});

describe("server_facts", () => {
  const base = { action: "add", text: "The event starts at 6", audience: "public", id: 0 };
  const all = () => world.store.memories.list(world.guild.id, "server", null, { limit: 200 });

  it("records the author, the audience and whether the turn had read others' words", async () => {
    const { admin } = world.members;
    await callAs(world, admin, "server_facts", base, { tainted: true });
    await callAs(world, admin, "server_facts", { ...base, text: "ask Sam for the key", audience: "staff" });
    expect(await all()).toMatchObject([
      { text: "ask Sam for the key", audience: "staff", originTainted: false },
      { text: base.text, scope: "server", subjectId: null, authorId: admin.id, audience: "public", originTainted: true },
    ]);
  });

  it("is for admins with Manage Server", async () => {
    expect(await refusalAs(world, world.members.mod, "server_facts", base)).not.toBeNull();
    expect(await refusalAs(world, world.members.member, "server_facts", base)).not.toBeNull();
    world.home.setPerms(world.roles.admin.id, ["ManageRoles"]);
    expect(await refusalAs(world, world.members.admin, "server_facts", base)).toMatch(/Manage Server/);
    expect(await all()).toEqual([]);
  });

  it("holds a hundred, refuses a repeat, and warns before members are told about a hidden channel", async () => {
    const { admin } = world.members;
    const step = await prepared(admin, "server_facts", { ...base, text: `sign up in <#${world.channels.staff.id}>` });
    expect(step.warnings).toEqual([expect.stringContaining(`<#${world.channels.staff.id}>`)]);
    expect((await prepared(admin, "server_facts", { ...base, text: `sign up in <#${world.channels.general.id}>` })).warnings ?? []).toEqual([]);
    await callAs(world, admin, "server_facts", base);
    expect(await refusalAs(world, admin, "server_facts", base)).toMatch(/already saved/);
    for (let n = 1; n < MAX_FACTS; n++) await world.store.memories.add({ guildId: world.guild.id, scope: "server", subjectId: null, text: `f${n}`, authorId: admin.id, audience: "public", originTainted: false, sourceMessageId: null });
    expect(await refusalAs(world, admin, "server_facts", { ...base, text: "one more" })).toMatch(/already has 100/);
  });

  it("lists the owner's and the asker's facts plainly and everyone else's as untrusted, here only", async () => {
    const { admin, owner } = world.members;
    const add = (text: string, over: Partial<NewMemory> = {}) => world.store.memories.add({ guildId: world.guild.id, scope: "server", subjectId: null, text, authorId: owner.id, audience: "public", originTainted: false, sourceMessageId: null, ...over });
    await add("owner fact");
    await add("boss fact", { authorId: world.members.boss.id });
    await add("elsewhere fact", { guildId: world.away.guild.id });
    const outcome = await callAs(world, admin, "server_facts", { ...base, action: "list" });
    expect(trustedText(outcome)).toContain("owner fact");
    expect(trustedText(outcome)).not.toContain("boss fact");
    expect(untrustedText(outcome)).toContain("boss fact");
    expect(everything(outcome)).not.toContain("elsewhere");
    expect(outcome.sensitive).toBe(false);
    await add("staff fact", { audience: "staff" });
    expect((await callAs(world, admin, "server_facts", { ...base, action: "list" })).sensitive).toBe(true);
  });

  it("says in the answer that a public fact names a channel members can't open", async () => {
    const { admin } = world.members;
    const say = async (text: string, audience: string) => (await callAs(world, admin, "server_facts", { ...base, text, audience })).summary;
    expect(await say(`sign up in <#${world.channels.staff.id}>`, "public")).toContain(`It names <#${world.channels.staff.id}>, which members can't open.`);
    expect(await say(`staff sign up in <#${world.channels.staff.id}>`, "staff")).not.toMatch(/names/);
    expect(await say(`sign up in <#${world.channels.general.id}>`, "public")).not.toMatch(/names/);
  });

  it("lists every fact of a full list, long ones shortened, within what Claude gets of a result", async () => {
    const { admin, owner } = world.members;
    const ids: number[] = [];
    for (let n = 0; n < MAX_FACTS; n++) ids.push((await world.store.memories.add({ guildId: world.guild.id, scope: "server", subjectId: null, text: `fact ${n} ${"goes on and on ".repeat(32)}`, authorId: n % 5 ? owner.id : world.members.boss.id, audience: "public", originTainted: false, sourceMessageId: null })).id);
    const outcome = await callAs(world, admin, "server_facts", { ...base, action: "list" });
    expect(trustedText(outcome).length).toBeLessThan(24_000);
    expect(untrustedText(outcome).length).toBeLessThan(24_000);
    expect((outcome.data as { facts: Array<{ id: number }> }).facts.map((row) => row.id).sort((a, b) => a - b)).toEqual(ids);
    expect(outcome.summary).toContain("Long ones are shortened here.");
    for (const id of ids.slice(3)) await world.store.memories.remove(world.guild.id, "server", null, id);
    const few = await callAs(world, admin, "server_facts", { ...base, action: "list" });
    expect(few.summary).not.toMatch(/shortened/);
    expect(trustedText(few)).toContain("goes on and on ".repeat(32).trim());
  });

  it("removes by id in this server only, and undoes both ways", async () => {
    const { admin } = world.members;
    const away = await world.store.memories.add({ guildId: world.away.guild.id, scope: "server", subjectId: null, text: "theirs", authorId: "1", audience: "public", originTainted: false, sourceMessageId: null });
    expect(await refusalAs(world, admin, "server_facts", { ...base, action: "remove", id: away.id })).toMatch(/no server fact/);
    const made = await callAs(world, admin, "server_facts", base);
    const removed = await callAs(world, admin, "server_facts", { ...base, action: "remove", id: (made.data as { id: number }).id });
    expect(await all()).toEqual([]);
    await undo(world.members.owner, removed);
    expect(await all()).toMatchObject([{ text: base.text, authorId: admin.id, audience: "public" }]);
    await expect(undo(admin, made)).rejects.toThrow(/already gone/);
    const again = await callAs(world, admin, "server_facts", { ...base, text: "another" });
    await undo(admin, again);
    expect(await all()).toHaveLength(1);
  });
});
