import { beforeEach, describe, expect, it, vi } from "vitest";
import type { GuildMember } from "discord.js";
import { PRIVATE_TEXT_TOOLS, lookAnswerSchema, type LookRequest } from "@knox/config";
import type { LedgerRow, TurnFacts, WebPlan } from "@knox/db";
import { aiPolicies } from "@knox/db";
import { callAs, createReadWorld, type ReadWorld } from "../tools/read/testing/fixture.js";
import type { ActionRow } from "../types.js";
import { webAccess } from "./access.js";
import { look, type LookSource } from "./look.js";

let world: ReadWorld;
let rows: LedgerRow[];
let turns: TurnFacts[];
let plans: WebPlan[];
let words: Record<string, string>;
let holds: Awaited<ReturnType<LookSource["holds"]>>;
beforeEach(() => {
  vi.stubEnv("AI_AGENT", "on");
  vi.stubEnv("ANTHROPIC_API_KEY", "test");
  world = createReadWorld();
  // an admin who has no Administrator: some channels stay closed to them
  world.home.setPerms(world.roles.admin.id, ["ManageGuild"]);
  rows = [];
  turns = [];
  plans = [];
  words = {};
  holds = [];
});

const source: LookSource = {
  rows: async (ids) => rows.filter((row) => ids.includes(row.id)),
  turns: async (ids) => turns.filter((turn) => ids.includes(turn.id)),
  plans: async (ids) => plans.filter((plan) => ids.includes(plan.id)),
  words: async (ids) => ids.flatMap((id) => words[id] ?? []),
  holds: async () => holds,
};
const add = (over: Partial<LedgerRow> = {}): LedgerRow => {
  const row: LedgerRow = {
    id: rows.length + 1, guildId: world.guild.id, channelId: world.channels.general.id, turnId: null, planId: null, step: 1, tool: "rename_channel", requesterId: world.members.mod2.id, approverId: null,
    summary: `rename <#${world.channels.general.id}> to "loud place"`, status: "done", error: null, targetIds: [world.channels.general.id], createdIds: [], progressIds: [], undoesActionId: null,
    undoState: "none", undoNote: null, undoneBy: null, undoneAt: null, undoExpiresAt: null, undoOpen: false, createdAt: new Date(), ...over,
  };
  rows.push(row);
  return row;
};
const turn = (id: string, userId: string, tools: string[] | null = []): string => {
  turns.push({ id, userId, tools, messageId: "777777777777777777", messageChannelId: world.channels.general.id });
  return id;
};
const plan = (over: Partial<WebPlan> = {}, steps: Array<{ tool?: string; summary?: string; targets?: Array<{ id: string; channelId?: string }> }> = [{}]): WebPlan => {
  const made: WebPlan = {
    id: `p${plans.length + 1}`, requesterId: world.members.mod2.id, channelId: world.channels.general.id, cardChannelId: world.channels.general.id, cardMessageId: "888888888888888888", replyVisibility: "public",
    waitingSteps: steps.map((step) => ({ tool: step.tool ?? "ban_user", prepared: { summary: step.summary ?? "ban someone", targets: step.targets ?? [] } })), ...over,
  };
  plans.push(made);
  return made;
};
async function see(member: GuildMember, over: Partial<LookRequest> = {}) {
  const access = await webAccess(world.client, world.guild.id, member.id);
  if (!access.ok) throw new Error(access.line);
  const answer = await look(world.client, access.viewer, { kind: "look", actionIds: rows.map((row) => row.id), turnIds: turns.map((t) => t.id), planIds: plans.map((p) => p.id), ids: [], ...over }, source);
  // what is stored is what the website reads back
  expect(lookAnswerSchema.parse(JSON.parse(JSON.stringify(answer)))).toEqual(answer);
  return answer;
}

describe("the rows of a look", () => {
  it("shows an admin the same steps as recent_actions does, in the same words", async () => {
    const { mod2, admin, member } = world.members;
    const { lair } = world.places;
    add();
    add({ requesterId: admin.id, turnId: turn("t1", admin.id) });
    add({ summary: `lock <#${lair.id}>`, targetIds: [lair.id] });
    add({ channelId: lair.id, summary: `warn <@${member.id}>, reason: a private thought`, targetIds: [member.id] });
    add({ tool: "my_reminders", requesterId: mod2.id, summary: "a reminder" });
    add({ status: "failed", error: "nobody else hears this", undoNote: "nor this" });
    vi.spyOn(world.store.actions, "recent").mockResolvedValue([...rows].reverse().map((row) => ({ ...row, input: null, risk: "low", resultSummary: null, undo: null, auditReason: "", snapshot: null })) as ActionRow[]);
    vi.spyOn(world.store.turns, "get").mockResolvedValue({ tainted: false } as never);
    const outcome = await callAs(world, admin, "recent_actions", { scope: "server", hours: 24, requester: "" });
    const said = (outcome.data as { actions: Array<{ id: number; did: string }> }).actions;
    const answer = await see(admin);
    expect(Object.fromEntries(said.map((row) => [row.id, row.did]))).toEqual(Object.fromEntries(Object.entries(answer.rows).map(([id, row]) => [id, row.text])));
    expect(Object.keys(answer.rows)).toEqual(["1", "2", "4", "6"]);
    expect(answer.rows[4]).toEqual({ text: `warn <@${member.id}>` });
    expect(JSON.stringify(answer)).not.toMatch(/private thought|hears this|nor this|a reminder/);
    expect(JSON.stringify(answer)).not.toContain(lair.id);
  });

  it("shows the server owner everything but what may come from someone's private notes", async () => {
    const { owner, mod2 } = world.members;
    const [secret] = [...PRIVATE_TEXT_TOOLS];
    add({ turnId: turn("t1", mod2.id, ["create_channel"]), error: 'no "loud place" here', undoNote: "changed since" });
    add({ turnId: turn("t2", mod2.id, [secret!]) });
    add({ turnId: turn("t3", mod2.id, null) });
    add({ turnId: "gone" });
    add({ tool: "my_memory", summary: "remember a note" });
    const answer = await see(owner);
    expect(Object.values(answer.rows).map((row) => row.text.includes("loud place"))).toEqual([true, false, false, false]);
    expect(answer.rows[1]).toMatchObject({ error: 'no "loud place" here', note: "changed since" });
    expect(answer.words).toEqual(["t1"]);
    expect(answer).toMatchObject({ rank: "owner", serverOwner: true });
  });

  it("lets nobody but the asker and the server owner read a request", async () => {
    const { admin, owner, mod2 } = world.members;
    turn("t1", mod2.id);
    turn("t2", admin.id, [...PRIVATE_TEXT_TOOLS]);
    expect((await see(admin)).words).toEqual(["t2"]);
    expect((await see(owner)).words).toEqual(["t1"]);
    expect((await see(admin, { turnIds: ["t1", "nosuchturn"] })).words).toEqual([]);
  });

  it("answers a number that is hidden like one that doesn't exist, and one of another server too", async () => {
    const { lair } = world.places;
    add({ summary: `lock <#${lair.id}>`, targetIds: [lair.id] });
    add({ guildId: world.away.guild.id });
    const answer = await see(world.members.admin, { actionIds: [1, 2, 3] });
    expect(answer.rows).toEqual({});
    expect(answer.names).toEqual({});
  });

  it("links to the card, else the answer, else the channel, and never into a closed one", async () => {
    const { general, vault } = world.channels;
    const { admin } = world.members;
    const at = `https://discord.com/channels/${world.guild.id}/${general.id}`;
    const card = plan({ waitingSteps: null });
    add({ planId: card.id, turnId: turn("t1", admin.id) });
    add({ turnId: "t1" });
    add();
    add({ channelId: vault.id });
    turns.push({ id: "t9", userId: admin.id, tools: [], messageId: "777777777777777777", messageChannelId: vault.id });
    add({ turnId: "t9" });
    const { rows: seen } = await see(admin);
    expect(Object.values(seen).map((row) => row.link)).toEqual([`${at}/888888888888888888`, `${at}/777777777777777777`, at, undefined, at]);
    expect(seen[4]!.in).toBeUndefined();
  });

  it("gives names for what it shows, and none for a channel that is closed or for someone who left", async () => {
    const { admin, member } = world.members;
    const { general } = world.channels;
    const { lair } = world.places;
    const role = world.roles.vip;
    add({ requesterId: admin.id, summary: `give <@&${role.id}> to <@${member.id}> and <@999999999999999998>` });
    const { names } = await see(admin, { ids: [lair.id, "999999999999999997"] });
    expect(names).toEqual({
      [general.id]: { kind: "channel", name: "general" },
      [role.id]: { kind: "role", name: "VIP" },
      [member.id]: { kind: "person", name: "Plain" },
      [admin.id]: { kind: "person", name: expect.any(String) },
    });
  });

  it("names what a request mentions, by the same rule, and only for those who may read it", async () => {
    const { admin, owner, mod2 } = world.members;
    const { lair } = world.places;
    turn("t1", mod2.id);
    turn("t2", admin.id);
    words = { t1: `look at <#${world.channels.staff.id}>`, t2: `is <#${world.channels.general.id}> or <#${lair.id}> better, <@${mod2.id}>?` };
    expect(Object.keys((await see(admin)).names).sort()).toEqual([world.channels.general.id, mod2.id].sort());
    expect(Object.keys((await see(owner)).names).sort()).toEqual([world.channels.staff.id, world.channels.general.id, lair.id, mod2.id].sort());
  });

  it("answers without the names Discord is slow with", async () => {
    add({ requesterId: world.members.admin.id, summary: "warn <@999999999999999998>" });
    const access = await webAccess(world.client, world.guild.id, world.members.admin.id);
    if (!access.ok) throw new Error(access.line);
    vi.spyOn(world.guild.members, "fetch").mockReturnValue(new Promise(() => undefined) as never);
    const answer = await look(world.client, access.viewer, { kind: "look", actionIds: [1], turnIds: [], planIds: [], ids: [] }, source);
    expect(answer.rows[1]).toMatchObject({ text: "warn <@999999999999999998>" });
    expect(answer.names["999999999999999998"]).toBeUndefined();
  });

  it("stays far below what the letter box holds with fifty long rows", async () => {
    for (let i = 0; i < 50; i++) add({ requesterId: world.members.admin.id, summary: "x".repeat(4_000), error: "y".repeat(4_000), undoNote: "z".repeat(4_000) });
    expect(JSON.stringify(await see(world.members.admin)).length).toBeLessThan(100_000);
  });
});

describe("cards, pauses and the state of the AI", () => {
  it("shows a waiting card only when its place and every one of its steps are open to the viewer", async () => {
    const { lair } = world.places;
    const { admin, owner, mod2 } = world.members;
    plan({}, [{}, {}, {}]);
    plan({ cardChannelId: lair.id });
    plan({}, [{}, { summary: `delete <#${lair.id}>` }]);
    plan({}, [{ targets: [{ id: "123456789012345678", channelId: lair.id }] }]);
    plan({}, [{ tool: "my_memory" }]);
    plan({ replyVisibility: "private" });
    plan({ waitingSteps: null });
    const { cards } = await see(admin);
    expect(cards).toEqual({ p1: { by: mod2.id, in: world.channels.general.id, steps: 3, link: `https://discord.com/channels/${world.guild.id}/${world.channels.general.id}/888888888888888888` } });
    expect(Object.keys((await see(owner)).cards)).toEqual(["p1", "p2", "p3", "p4", "p6"]);
  });

  it("names who is paused and why", async () => {
    holds = [{ userId: world.members.mod.id, reason: "11 bans in a minute", createdAt: new Date(0) }];
    const answer = await see(world.members.admin);
    expect(answer.holds).toEqual([{ userId: world.members.mod.id, reason: "11 bans in a minute", since: "1970-01-01T00:00:00.000Z" }]);
    expect(answer.names[world.members.mod.id]).toMatchObject({ kind: "person" });
  });

  it.each([
    ["on", { mode: "on", actions: true }],
    ["answers", { mode: "answers", actions: false }],
    ["staff", { mode: "staff", actions: true }],
    ["off", { mode: "off", actions: false }],
  ])("goes by the server's own mode: %s", async (mode, ai) => {
    world.db.rows.set(aiPolicies, [{ guildId: world.guild.id, policy: { mode }, version: 1, ownerId: world.guild.ownerId, ownerTold: null, updatedBy: "1", updatedAt: new Date() }]);
    expect((await see(world.members.admin)).ai).toEqual(ai);
  });

  it.each([
    ["on", true, { mode: "on", actions: true }],
    ["staff", true, { mode: "staff", actions: true }],
    ["members", true, { mode: "answers", actions: false }],
    ["on", false, { mode: "off", actions: false }],
  ])("says how the AI stands with AI_AGENT=%s and the Admin module on: %s", async (flag, module, ai) => {
    vi.stubEnv("AI_AGENT", flag);
    world.home.settings.moduleFlags.admin = module;
    expect((await see(world.members.admin)).ai).toEqual(ai);
  });
});
