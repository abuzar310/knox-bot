// What holds for all of the AI's tools together, whichever area they come from (docs/ai-brain/wave2/design-wave2.md §5.3,
// §11): what no tool ever writes, what every write brings along, which test holds which requirement, and what a server
// without the AI loads and keeps. An area joins with its tools; one that has none yet is skipped.
import fs from "node:fs";
import path from "node:path";
import * as schema from "@knox/db";
import { ChannelType, type GuildChannel } from "discord.js";
import { and, eq, getTableColumns, getTableName, is, sql, type Column } from "drizzle-orm";
import { PgTable } from "drizzle-orm/pg-core";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  process.env.AI_SPEND_FILE = `${process.env.TMPDIR ?? process.env.TEMP ?? "/tmp"}/zaru-wave2-${process.pid}.json`;
  process.env.LOG_LEVEL = "silent";
});
vi.mock("../../config/save-settings.js", async (original) => ({ ...(await original<object>()), persistGuildSettings: (await import("./tools/content/testing/settings.js")).saveInPlace }));
vi.mock("../../modules/alerts/commands/feed.js", async (original) => ({ ...(await original<object>()), resolveSource: async (_kind: string, input: string) => ({ source: input, label: input, seen: [] }) }));
vi.mock("../assistant/image.js", async (original) => ({ ...(await original<object>()), downloadImage: async () => ({ bytes: Buffer.from("png"), type: "image/png" }) }));
// a balance is changed by one SQL statement, which the tables in memory can't run
vi.mock("../xp.js", async (original) => ({
  ...(await original<object>()),
  grantMoney: async (db: schema.KnoxDb, guildId: string, userId: string, by: number) => {
    const { memberProfiles } = await import("@knox/db");
    const bank = (await (await import("../profiles.js")).getProfile(db, guildId, userId)).bank + by;
    await db.update(memberProfiles).set({ bank }).where(and(eq(memberProfiles.guildId, guildId), eq(memberProfiles.userId, userId)));
    return bank;
  },
}));

import { resetAiMoneyForTests } from "../ai-money.js";
import { resetPrefsForTests } from "../ai-prefs.js";
import { CATALOG } from "../privacy/catalog.js";
import { setQuarantineRole } from "../role-guard.js";
import { AREAS, initAreas } from "./areas/index.js";
import { resetBatchStateForTests } from "./batch.js";
import { setKbRuntime } from "./kb/runtime.js";
import { useMemoryKb } from "./kb/testing/memory-kb.js";
import { zaruLogChannelIds } from "./policy.js";
import { createRegistry } from "./registry.js";
import { resetRestGuardForTests } from "./rest-guard.js";
import { clearAgentRuntimeForTests, setAgentRuntime } from "./runtime.js";
import { createdRegistry, executeStep, prepareCall, prepareUndoStep, recheckAndExecute } from "./step.js";
import { agentTables, createDbStore } from "./store-db.js";
import { baseFor, contextFor, createWorld, nextId, type ContextOptions } from "./testing/fakes.js";
import { addEmoji, contentWorld, picture, type ContentWorld } from "./tools/content/testing/harness.js";
import { AGENT_TOOLS } from "./tools/index.js";
import { resetTextChangesForTests } from "./tools/members/channels.js";
import { tableDb } from "./tools/members/testing/table-db.js";
import type { ActionRow, AnyAgentTool, JsonObject } from "./types.js";

const SERVER = process.env.TEST_DATABASE_URL;
if (process.env.CI && !SERVER) throw new Error("TEST_DATABASE_URL must be set in CI: without it every test here that needs Postgres is skipped");
const HOUR = 3_600_000;

const WRITES = AGENT_TOOLS.filter((tool) => tool.risk !== "read");
const toolNamed = (name: string): AnyAgentTool | undefined => AGENT_TOOLS.find((tool) => tool.name === name);
/** the area that rebuilds things: with it, what was deleted comes back from its own tables */
const RECOVERY = AREAS.find((area) => area.name === "recovery")!;
const REBUILDS = !!RECOVERY.tools?.length;

// ───────────────────────────────────────────────────────────── the server everything runs on

type Row = Record<string, any>;
type GuildTable = PgTable & { guildId: Column };
type W = ContentWorld & {
  tables: { rows(table: GuildTable): Promise<Row[]>; add<T extends GuildTable>(table: T, values: T["$inferInsert"]): Promise<unknown> };
  /** a channel nobody talks in: the AI answers there, and level-ups are posted there */
  old: { id: string };
  /** something ZARU did for someone long before */
  earlier: number;
};

/** the standard server, with a value in everything no tool may write. `db`: a real one; else the tables are held in memory */
async function world(db: schema.KnoxDb | null): Promise<W> {
  for (const reset of [resetRestGuardForTests, resetBatchStateForTests, resetTextChangesForTests, resetPrefsForTests]) reset();
  const base = contentWorld();
  const { guild, home, members, channels, rest } = base;
  const memory = tableDb();
  base.client.db = db ?? memory.db;
  const tables: W["tables"] = db
    ? { rows: (table) => db.select().from(table as PgTable).where(eq(table.guildId, guild.id)), add: async (table, values) => db.insert(table).values(values) }
    : { rows: async (table) => memory.rows(table), add: async (table, values) => memory.add(table, values as Row) };
  if (db) {
    await db.insert(schema.guilds).values({ id: guild.id, name: guild.name, ownerId: guild.ownerId });
    base.store = createDbStore(db);
  }

  // moving someone in voice, and editing an event, as Discord answers them
  rest.on("PATCH", /^\/guilds\/\d+\/members\/(\d+)$/, (call, match) => {
    const raw = Object.assign((home as any).raw.members.get(match[1]!), call.body);
    (guild.members.cache.get(match[1]!) as any)?._patch({ ...raw });
    if (["mute", "deaf", "channel_id"].some((key) => key in call.body)) sit(base, match[1]!, "channel_id" in call.body ? call.body.channel_id : guild.voiceStates.cache.get(match[1]!)!.channelId, raw);
    return raw;
  });
  rest.on("GET", /^\/guilds\/\d+\/scheduled-events$/, () => [...base.events.values()]);
  rest.on("PATCH", /^\/guilds\/\d+\/scheduled-events\/(\d+)$/, (call, match) => Object.assign(base.events.get(match[1]!)!, JSON.parse(JSON.stringify(call.body))));

  const old = home.addChannel({ name: "old" });
  const { settings } = home;
  Object.assign(settings.moderation, { antiNuke: true, antiNukeAction: "ban", antiNukeChannelLimit: 7, antiNukeRoleLimit: 8, antiNukeBanLimit: 9, antiNukeKickLimit: 10, antiNukeWebhookLimit: 6, antiNukeWhitelist: [members.vip.id], aiModeration: true });
  // each kind of log has a channel of its own, in a category more people can see
  const parentId = home.addChannel({ name: "Logs", type: ChannelType.GuildCategory, overwrites: [{ id: base.roles.vip.id, allow: ["ViewChannel"] }] }).id;
  const log = (name: string) => home.addChannel({ name, parentId, overwrites: [{ id: guild.id, deny: ["ViewChannel"] }, { id: base.roles.zaru.id, allow: ["ViewChannel"] }] }).id;
  Object.assign(settings.features, {
    aiChatChannelId: old.id, levelUpChannelId: old.id, communityEnabled: true,
    logMessageChannelId: log("log-messages"), logMemberChannelId: log("log-members"), logJoinChannelId: log("log-joins"), logServerChannelId: log("log-server"),
    logVoiceChannelId: log("log-voice"), moneyLogChannelId: log("log-money"), ticketLogChannelId: log("log-tickets"), modmailChannelId: log("modmail"),
  });
  home.override("raffle", "deny", { userId: members.mod.id });
  const cage = home.addRole({ name: "Quarantined", position: 3 }).id;
  setQuarantineRole(guild.id, cage);
  await tables.add(schema.quarantineConfig, { guildId: guild.id, roleId: cage });
  for (const [who, rank] of [[base.roles.mod, "mod"], [base.roles.admin, "admin"]] as const) await tables.add(schema.guildPermissionRoles, { guildId: guild.id, roleId: who.id, rank });
  await tables.add(schema.commandOverrides, { guildId: guild.id, commandName: "raffle", effect: "deny", allowType: "user", allowId: members.mod.id });
  await tables.add(schema.aiPolicies, { guildId: guild.id, policy: { coOwnerIds: [members.admin.id] }, ownerId: guild.ownerId, updatedBy: guild.ownerId });
  await tables.add(schema.aiUsage, { guildId: guild.id, day: "2026-01-01", job: "answer", model: "m", costUsd: 1 });

  const earlier = await base.store.actions.record({
    guildId: guild.id, channelId: channels.general.id, turnId: null, planId: null, step: 1, tool: "warn_member", requesterId: members.mod.id, approverId: null, input: {}, summary: "warned someone", risk: "low",
    status: "done", error: null, resultSummary: null, undo: null, auditReason: "x", targetIds: [nextId()], createdIds: [],
  });
  setAgentRuntime({ registry: createRegistry(AGENT_TOOLS, { env: {} }), store: base.store });
  if (db) await initAreas(base.client);
  else useMemoryKb();
  return Object.assign(base, { tables, old, earlier });
}

/** everything no tool may write, as it stands now */
async function guarded(w: W) {
  const { settings, permissionRows, overrides } = w.client.guildConfig.peek(w.guild.id)!;
  const logs = [...zaruLogChannelIds(settings)];
  const raw = (id: string) => (w.home as any).raw.channels.get(id);
  return structuredClone({
    antiNuke: Object.entries(settings.moderation).filter(([key]) => key.startsWith("antiNuke")),
    ranks: permissionRows,
    safety: overrides,
    rows: await Promise.all([schema.guildPermissionRoles, schema.commandOverrides, schema.quarantineConfig, schema.aiPolicies, schema.aiUsage].map((table) => w.tables.rows(table as unknown as GuildTable))),
    ai: [settings.features.aiChatChannelId, settings.moderation.aiModeration],
    ledger: await w.store.actions.get(w.guild.id, w.earlier),
    logs,
    logChannels: logs.map((id) => raw(id) && [raw(id).type, raw(id).permission_overwrites]),
    // new lines may come in; nothing there is changed or taken away
    logWrites: w.rest.writes(new RegExp(`^/channels/(?:${logs.join("|")})(?:/|$)`)).filter((call) => call.method !== "POST"),
  });
}

function sit(w: ContentWorld, userId: string, channelId: string | null, state: Row = {}): void {
  (w.guild.voiceStates as any)._add({ user_id: userId, channel_id: channelId, session_id: "s", mute: state.mute ?? false, deaf: state.deaf ?? false, self_mute: false, self_deaf: false, suppress: false, self_video: false });
}

// ───────────────────────────────────────────────────────────── a step as it runs in the bot

/** exactly what the tool's schema asks for: what the call leaves out is said to be empty, as Claude does it */
function whole(tool: AnyAgentTool, said: JsonObject): JsonObject {
  const empty = ({ type, enum: words }: Row) => words?.[0] ?? { string: "", integer: 0, number: 0, boolean: false, array: [] }[type as string];
  return Object.fromEntries(Object.entries(tool.inputSchema.properties).map(([key, part]) => [key, said[key] ?? empty(part as Row)]));
}

/** the server owner has it done, on a card when it takes one: nobody may ask for more */
async function perform(w: W, name: string, said: JsonObject) {
  const tool = toolNamed(name)!;
  const asker = w.members.owner;
  const opts: ContextOptions = { askedAt: Date.now() + 1_000, turnId: `t${nextId()}`, attachments: [picture(asker)] };
  const ctx = await contextFor(w, asker, opts);
  const call = await prepareCall(tool, whole(tool, said), ctx);
  if (!call.ok) return { refused: call.error };
  const { prepared, rawInput } = call;
  let ran: Awaited<ReturnType<typeof executeStep>>;
  if (prepared.risk === "confirm") {
    const step = { step: 1, tool: name, rawInput, prepared, why: "risk" as const };
    const plan = await w.store.plans.create({ id: nextId().slice(-10), guildId: w.guild.id, channelId: ctx.channel.id, requesterId: asker.id, turnId: ctx.turnId, instruction: "x", steps: [step], tainted: false, taintSources: [], askedAt: ctx.askedAt, attachments: [], replyVisibility: "public", ttlMinutes: 10 });
    const approved = { requesterId: asker.id, approverId: asker.id, planId: plan.id, created: createdRegistry(), signal: ctx.signal, progress: () => undefined, store: w.store };
    ran = await recheckAndExecute({ tool, step, base: await baseFor(w, asker, opts), ...approved });
  } else ran = await executeStep({ tool, rawInput, prepared, ctx, requesterId: asker.id });
  const { executed, outcome } = ran;
  return { prepared, executed, outcome, row: executed.actionId === null ? null : await w.store.actions.get(w.guild.id, executed.actionId) };
}

/** the same, when it has to work */
async function done(w: W, name: string, said: JsonObject) {
  const ran = await perform(w, name, said);
  if ("refused" in ran) throw new Error(`${name} was refused: ${ran.refused}`);
  if (!ran.executed.ok) throw new Error(`${name} failed: ${ran.executed.line}`);
  return ran;
}

/** [Undo], by the server owner */
async function takeBack(w: W, row: ActionRow): Promise<void> {
  const presser = w.members.owner;
  const step = await prepareUndoStep({ action: row, base: await baseFor(w, presser), presserId: presser.id, signal: new AbortController().signal, store: w.store });
  if (!step.ok) throw new Error(`the Undo of ${row.tool} was refused: ${step.error}`);
  const { executed } = await executeStep({ tool: step.tool, rawInput: null, prepared: step.prepared, ctx: step.ctx, requesterId: presser.id, queuedRisk: step.prepared.risk, undo: { actionId: row.id, data: row.undo!.data, claim: true } });
  if (!executed.ok) throw new Error(`the Undo of ${row.tool} failed: ${executed.line}`);
}

// ───────────────────────────────────────────────────────────── one call or more of every tool that writes

type Call = [tool: string, input: (w: W) => JsonObject | Promise<JsonObject>];
const at = (who: { id: string }) => `<@${who.id}>`;
const ch = (channel: { id: string }) => `<#${channel.id}>`;
const role = (one: { id: string }) => `<@&${one.id}>`;
const post = (w: W, over: object = {}, where: { id: string } = w.channels.general) => w.home.addMessage(where.id, { authorId: w.members.member.id, content: "hey", ...over });
const link = (w: W, id: string, where: { id: string } = w.channels.general) => `https://discord.com/channels/${w.guild.id}/${where.id}/${id}`;
const inHours = (hours: number) => new Date(Date.now() + hours * HOUR).toISOString();
const event = async (w: W) => (await done(w, "create_event", { name: "Party", start: inHours(9), minutes: 60, location: "here" })).outcome!.created![0]!.id;

const CALLS: Call[] = [
  ["my_reminders", () => ({ action: "create", text: "stretch", minutes: 120 })],
  ["my_memory", () => ({ action: "remember", text: "I like tea" })],
  ["my_style", () => ({ language: "English", length: "short" })],
  ["warn_member", (w) => ({ member: at(w.members.member), reason: "spam" })],
  ["timeout_member", (w) => ({ member: at(w.members.member), minutes: 5 })],
  ["remove_timeout", async (w) => (await done(w, "timeout_member", { member: at(w.members.member), minutes: 5 }), { member: at(w.members.member) })],
  ["kick_member", (w) => ({ member: at(w.members.member) })],
  ["ban_user", (w) => ({ user: at(w.members.member) })],
  ["unban_user", (w) => ({ user: w.home.addBan({ username: "gone" }) })],
  ["members_bulk", (w) => ({ action: "ban", members: [at(w.members.member), at(w.members.vip)], limit: 10 })],
  ["quarantine_member", (w) => ({ member: at(w.members.member), reason: "raid" })],
  ["release_member", async (w) => (await done(w, "quarantine_member", { member: at(w.members.member) }), { member: at(w.members.member) })],
  ["manage_case", async (w) => (await done(w, "warn_member", { member: at(w.members.member), reason: "spam" }), { case: 1, action: "edit_reason", text: "links" })],
  ["set_nickname", (w) => ({ member: at(w.members.member), nickname: "Pal" })],
  ["dm_member", (w) => ({ member: at(w.members.member), text: "hello" })],
  ["voice_action", (w) => (sit(w, w.members.member.id, w.channels.voice.id), { member: at(w.members.member), action: "mute" })],
  ["voice_move_all", (w) => (sit(w, w.members.member.id, w.channels.voice.id), { from: "Lounge", to: ch(w.home.addChannel({ name: "Event", type: ChannelType.GuildVoice })) })],
  ["temp_role", (w) => ({ member: at(w.members.member), role: "VIP", hours: 2 })],
  ["member_role", (w) => ({ member: at(w.members.member), role: role(w.roles.mod), action: "add" })],
  ["mass_role", (w) => ({ role: "VIP", action: "add", has_role: role(w.roles.member), limit: 500 })],

  ["purge_messages", (w) => (post(w), { channel: "general", count: 5, filter: "any" })],
  ["delete_message", (w) => ({ message: link(w, post(w)) })],
  ["send_message", () => ({ channel: "general", text: "hi" })],
  ["send_embed", () => ({ channel: "general", title: "T", text: "hi" })],
  ["edit_message", async (w) => ({ message: (await done(w, "send_message", { channel: "general", text: "Evnt at 8" })).outcome!.created![0]!.id, channel: "general", part: "text", text: "Event at 8" })],
  ["create_poll", () => ({ channel: "general", question: "Q?", answers: ["a", "b"], hours: 1 })],
  ["message_action", (w) => {
    const id = post(w);
    let pinned = false;
    const author = { id: w.members.member.id, username: "plainuser", discriminator: "0", avatar: null };
    w.rest.on("PUT", /\/pins\//, () => void (pinned = true));
    w.rest.on("DELETE", /\/pins\//, () => void (pinned = false));
    w.rest.on("GET", new RegExp(`/messages/${id}$`), () => ({ id, channel_id: w.channels.general.id, author, content: "hey", timestamp: inHours(0), attachments: [], embeds: [], mentions: [], mention_roles: [], components: [], type: 0, flags: 0, pinned }));
    return { message: link(w, id), action: "pin" };
  }],
  ["schedule_post", () => ({ action: "create", channel: "general", text: "hi", repeat: "daily", first_at: inHours(3) })],
  ["sticky_note", () => ({ channel: "general", text: "hi" })],
  ["giveaway", () => ({ action: "start", channel: "general", prize: "Nitro", minutes: 5, winners: 1 })],

  ["create_channel", () => ({ name: "plans", kind: "text" })],
  ["edit_channel", () => ({ channel: "general", setting: "topic", value: "new" })],
  ["clone_channel", (w) => ({ channel: ch(w.old), name: "copy" })],
  ["delete_channel", (w) => ({ channel: ch(w.old) })],
  ["lock_channel", (w) => ({ channel: ch(w.old), locked: true })],
  ["set_channel_access", (w) => ({ channel: ch(w.old), who: role(w.roles.vip), deny: ["AttachFiles"] })],
  ["make_private", (w) => ({ channel: ch(w.old), role: "Mod", private: true })],
  ["sync_channel_permissions", (w) => (w.home.setOverwrites(w.channels.general.id, [{ id: w.roles.vip.id, deny: ["AddReactions"] }]), { channel: "general" })],
  ["create_thread", () => ({ channel: "general", name: "talk", visibility: "public" })],
  ["edit_thread", (w) => ({ thread: ch(w.threads.open), action: "rename", value: "Bugs" })],
  ["edit_thread", (w) => ({ thread: ch(w.threads.open), action: "delete" })],
  // the role a rank stands on, too: the mapping keeps the id it had
  ["create_role", () => ({ name: "New" })],
  ["edit_role", (w) => ({ role: role(w.roles.mod), setting: "name", value: "Helpers" })],
  ["set_role_permissions", (w) => ({ role: role(w.roles.mod), remove: ["ManageThreads"] })],
  ["delete_role", (w) => ({ role: role(w.roles.mod) })],

  ["create_event", () => ({ name: "Party", start: inHours(9), minutes: 60, location: "here" })],
  ["edit_event", async (w) => ({ event: await event(w), action: "edit", setting: "name", value: "Movie night" })],
  ["edit_event", async (w) => ({ event: await event(w), action: "cancel" })],
  ["emoji", () => ({ action: "add", name: "cat" })],
  ["emoji", (w) => (addEmoji(w, "dog"), { action: "delete", name: "dog" })],
  ["invite", () => ({ channel: "general", max_age_minutes: 60 })],
  ["server_setting", () => ({ setting: "verification", value: "high" })],
  ["security_action", () => ({ action: "lockdown", reason: "raid" })],
  ["security_action", () => ({ action: "raid_mode_on" })],
  ["block_words", () => ({ action: "add", words: ["badword"] })],

  ["tag", () => ({ action: "save", name: "rules", text: "hi" })],
  ["auto_response", () => ({ action: "add", trigger: "hello", reply: "hi", match: "exact" })],
  ["feed", () => ({ action: "add", kind: "twitch", source: "someone", channel: "general" })],
  ["ticket_panel", (w) => (Object.assign(w.live().features, { ticketTopics: [{ name: "Help", emoji: null, description: null }], ticketCategoryId: w.channels.category.id }), { channel: "general" })],
  ["knowledge", () => ({ action: "add", question: "When is the event?", answer: "At 8.", audience: "public" })],
  ["zaru_channel_setting", () => ({ name: "counting_channel", value: "general" })],
  ["zaru_role_setting", (w) => ({ name: "auto_role", value: w.home.addRole({ name: "Newcomer", position: 1 }).id })],
  ["zaru_switch", () => ({ name: "community", on: false })],
  ["zaru_text", () => ({ name: "goodbye_message", text: "Bye {user}" })],
  ["adjust_economy", (w) => ({ member: at(w.members.member), kind: "bank", amount: 200 })],
  ["undo_recent", async (w) => (await done(w, "lock_channel", { channel: ch(w.old), locked: true }), { scope: "last" })],

  ["restore_deleted", async (w) => (await done(w, "delete_channel", { channel: ch(w.old) }), { what: "channel", item: "old" })],
  ["restore_deleted", async (w) => (await done(w, "delete_role", { role: role(w.roles.mod) }), { what: "role", item: "Mod" })],
  ["archive_channel", (w) => ({ channel: ch(w.old), archived: true })],
  ["backup", () => ({ action: "make" })],
  // the places the settings point at are gone, a log channel among them
  ["backup", async (w) => {
    await done(w, "backup", { action: "make" });
    for (const id of [w.old.id, [...zaruLogChannelIds(w.live())][0]!]) await w.guild.channels.cache.get(id)!.delete();
    return { action: "restore", what: "missing" };
  }],
];

/** with the area that rebuilds, these read or fill tables of its own, which only Postgres has */
const REBUILT = new Set(["delete_channel", "delete_role", "emoji", "restore_deleted", "archive_channel", "backup"]);
/** changes a card that still waits, inside the answer that speaks of it: never a step of its own */
const IN_THE_TURN = "change_card";
/** is an Undo itself */
const UNDOES = "undo_recent";

beforeEach(() => {
  for (const name of ["AI_AGENT", "AI_HOME_GUILDS", "AI_AGENT_GUILDS", "AI_POLICY_OWNER_IDS", "AI_MFA_TRUSTED_ROLE_IDS", "AI_PROVIDER", "ANTHROPIC_API_KEY", "GEMINI_API_KEY", "OPENAI_API_KEY"]) vi.stubEnv(name, "");
});
afterEach(() => {
  setKbRuntime(null);
  resetAiMoneyForTests();
  clearAgentRuntimeForTests();
  vi.unstubAllEnvs();
});

// ───────────────────────────────────────────────────────────── out of reach

/** every word a call may hold, wherever it stands in the schema */
const wordsIn = (part: unknown): string[] => (part && typeof part === "object" ? Object.entries(part).flatMap(([key, inner]) => (key === "enum" ? (inner as unknown[]).map(String) : wordsIn(inner))) : []);
/** the logs, and the AI's own two settings, as a tool may name them */
const WATCHED = /^(?:ai|log)_|_log_channel$|^modmail_channel$/;

describe("what is out of the tools' reach", () => {
  it("no tool that writes is about the anti-nuke, /safety, ranks, /ai, /privacy, budgets or the ledger", () => {
    const words = WRITES.flatMap((tool) => [tool.name, ...Object.keys(tool.inputSchema.properties), ...wordsIn(tool.inputSchema.properties)].map((word) => `${tool.name}: ${word}`));
    expect(words.length).toBeGreaterThan(400);
    expect(words.filter((word) => /: .*(?:nuke|safety|rank|override|polic|co_?owner|mfa|trusted|privacy|budget|usage|ledger|whitelist|quarantine_role)/i.test(word))).toEqual([]);
  });

  it("a log and the AI's own two settings are named by two tools only, and moving or switching one off waits for a card", async () => {
    const named = WRITES.flatMap((tool) => wordsIn(tool.inputSchema.properties).filter((word) => WATCHED.test(word)).map((word) => [tool.name, word] as const));
    expect([...new Set(named.map(([tool]) => tool))].sort()).toEqual(["zaru_channel_setting", "zaru_switch"]);
    const w = await world(null);
    for (const [tool, name] of named) {
      // one that is on already is refused here
      if (tool === "zaru_switch") await perform(w, tool, { name, on: true });
      const call = tool === "zaru_switch" ? { name, on: false } : { name, value: "general" };
      const asked = async (tainted: boolean) => prepareCall(toolNamed(tool)!, call, await contextFor(w, w.members.owner, { tainted }));
      expect(await asked(false), name).toMatchObject({ ok: true, prepared: { risk: "confirm", effect: { alarm: name !== "ai_chat_channel" } } });
      // never in a turn that read other people's words
      if (name !== "ai_chat_channel") expect(await asked(true), name).toMatchObject({ ok: false });
    }
  });

  it("ZARU's log channels and the quarantine role are refused, for the server owner too", async () => {
    const w = await world(null);
    const logs = [...zaruLogChannelIds(w.live())].map((id) => w.guild.channels.cache.get(id) as GuildChannel);
    expect(logs).toHaveLength(9);
    // one that follows its category changes with it
    const place = logs[1]!.parent!;
    w.home.setOverwrites(logs[1]!.id, [{ id: w.roles.vip.id, allow: ["ViewChannel"] }]);
    const access = { who: role(w.roles.member), allow: ["ViewChannel"], role: "Mod", private: true };
    const calls: Array<[string, JsonObject]> = [
      ...logs.flatMap((log): Array<[string, JsonObject]> => {
        const channel = ch(log);
        const message = link(w, post(w, { authorId: w.me.id }, log), log);
        const onIt = ["delete_channel", "lock_channel", "set_channel_access", "make_private", "purge_messages", "create_thread", "archive_channel", ...(log.parent && !log.permissionsLocked ? ["sync_channel_permissions"] : [])];
        return [
          ...onIt.map((tool): [string, JsonObject] => [tool, { ...access, channel, locked: true, count: 5, filter: "any", name: "talk", visibility: "public", archived: true }]),
          ["delete_message", { message }], ["edit_message", { message, part: "text", text: "x" }], ["zaru_channel_setting", { name: "counting_channel", value: channel }],
        ];
      }),
      ...["delete_channel", "set_channel_access", "make_private"].map((tool): [string, JsonObject] => [tool, { ...access, channel: ch(place) }]),
      ...["delete_role", "set_role_permissions", "member_role", "temp_role", "mass_role"].map((tool): [string, JsonObject] => [tool, { role: "Quarantined", member: at(w.members.member), action: "add", add: ["SendMessages"], hours: 2, has_role: role(w.roles.member), limit: 500 }]),
      ["zaru_role_setting", { name: "auto_role", value: "Quarantined" }],
    ];
    const before = await guarded(w);
    const answers = [];
    for (const [tool, said] of calls) if (toolNamed(tool)) answers.push([tool, await perform(w, tool, said)]);
    expect(answers.filter(([, answer]) => !/ZARU logs to|ZARU's log channels|quarantine/i.test((answer as { refused?: string }).refused ?? ""))).toEqual([]);
    expect(await guarded(w)).toEqual(before);
  });
});

for (const real of [false, true]) {
  describe.skipIf(real && !SERVER)(`every tool that writes, its Undo and a restore, ${real ? "on Postgres" : "with the tables in memory"}`, () => {
    const name = `zaru_wave2_${process.pid}_${Date.now().toString(36)}`;
    let admin: ReturnType<typeof schema.createDb>;
    let here: ReturnType<typeof schema.createDb> | null = null;
    beforeAll(async () => {
      if (!real) return;
      admin = schema.createDb(SERVER!);
      await admin.db.execute(sql.raw(`create database ${name}`));
      const url = new URL(SERVER!);
      url.pathname = `/${name}`;
      await schema.applyMigrations(url.href);
      here = schema.createDb(url.href);
    }, 60_000);
    afterAll(async () => {
      if (!real) return;
      await here?.pool.end();
      await admin.db.execute(sql.raw(`drop database if exists ${name} with (force)`));
      await admin.pool.end();
    }, 60_000);

    const calls = CALLS.filter(([tool]) => toolNamed(tool) && (real || !REBUILDS || !REBUILT.has(tool)));
    it.each(calls.map(([tool, input], i) => [tool, i + 1, input] as const))("%s (%i) leaves what is out of reach as it was, and is in the ledger with an Undo or the reason why not", async (tool, _i, input) => {
      const w = await world(here?.db ?? null);
      const said = await input(w);
      const before = await guarded(w);
      const { row, prepared, outcome } = await done(w, tool, said);
      expect(await guarded(w)).toEqual(before);
      expect(row).toMatchObject({ tool, status: "done", requesterId: w.members.owner.id });
      if (row!.undo) {
        await takeBack(w, row!);
        expect(await w.store.actions.get(w.guild.id, row!.id)).toMatchObject({ undoState: "done" });
        expect(await guarded(w)).toEqual(before);
      }
      // a copy of the server changes nothing in it, and goes by itself after its days
      else if (tool !== UNDOES && !outcome!.summary.startsWith("saved backup") && !prepared.irreversible) expect(outcome!.summary).toContain("can't undo");
    }, 20_000);
  });
}

it("has a call here for every tool that writes, and each checks the ids it holds again before it uses them", async () => {
  const called = new Set(CALLS.map(([tool]) => tool));
  expect(WRITES.map((tool) => tool.name).filter((name) => !called.has(name))).toEqual([IN_THE_TURN]);
  expect(WRITES.filter((tool) => tool.bindsIds && !tool.recheck).map((tool) => tool.name)).toEqual([]);
  expect(WRITES.filter((tool) => !tool.prepareUndo !== !tool.undo).map((tool) => tool.name)).toEqual([]);
  expect(await perform(await world(null), IN_THE_TURN, { card: "k3f9a2m1qz", what: "cancel" })).toEqual({ refused: expect.stringContaining("while ZARU answers") });
});

// ───────────────────────────────────────────────────────────── the requirements that were decided before

type Proof = [what: string, file: string, test: string];
const BULK = "tools/members/bulk.test.ts";
const BULK_KIT = "tools/members/bulk-kit.test.ts";
const DM = "tools/members/dm.test.ts";
const CONTACT = "kb/contact.test.ts";
const HERE = "wave2.test.ts";

/** design.md §2.10 for the tools that were built: the tool that does it now, and the test of each requirement */
const HELD: Record<string, Proof[]> = {
  // bulk_ban, and members_bulk beyond roles
  members_bulk: [
    ["skips ZARU, bots, the asker, whoever is at or above them, staff and protected roles", BULK, "leaves out staff, bots, protected members and whoever is at or above the asker or ZARU"],
    ["says why someone is skipped", BULK_KIT, "why someone is left alone"],
    ["fetches the members again at Approve", BULK, "whoever got a role, left and came back or is staff now is skipped and counted; who left is banned by id"],
    ["counts each person, new accounts apart", BULK_KIT, "25 new accounts and 10 long-time members for a timeout"],
    ["always a card, with the first 10", BULK, "gives a mod the first 10 and says how many are left; nobody else is touched"],
    ["up to 200 for the server owner", BULK_KIT, "10 people for a ban or kick, 200 for the server owner"],
    ["10 for the whole card", BULK, "are 10 people for the whole card, whichever tools ban or kick them"],
  ],
  // softban_member
  kick_member: [
    ["nobody at or above the asker", "tools/members/moderation.test.ts", "never someone of their own rank"],
    ["counts as a ban and as messages", "tools/members/moderation.test.ts", "bans and unbans on a card, and counts as a ban and as the messages it deletes"],
    ["asks for 2FA", "tools/members/moderation.test.ts", "is refused for a mod without 2FA where the server asks for it"],
  ],
  // purge_member_messages
  purge_messages: [
    ["nobody above the asker", "tools/members/purge.test.ts", "the asker's own messages and those of someone who left work; someone above doesn't"],
    ["holds the ids of each channel, and counts them as messages", "tools/members/purge.test.ts", "deletes what the search finds in the channels both can clear, as one card"],
    ["deletes only those", "tools/members/purge.test.ts", "deletes exactly the messages it bound, never one that came later"],
  ],
  voice_move_all: [
    ["both channels, with View, Connect and Move Members", "tools/members/voice-move-all.test.ts", "needs the asker's and ZARU's permissions in both channels, and people to move"],
    ["skips whoever is at or above the asker", "tools/members/voice-move-all.test.ts", "bots, the owner and members at or above the asker stay; the asker goes along, the owner too"],
    ["Undo moves back who is still there", "tools/members/voice-move-all.test.ts", "two people with access are a card as well, and Undo moves back whoever is still there"],
  ],
  dm_member: [
    ["nobody above the asker, and no bot", DM, "goes to members below the asker and to the asker themselves, the server owner too"],
    ["3 in 10 minutes, 1 an hour for each member, counted from the ledger", DM, "3 in 10 minutes for one asker, the server owner too, and 1 an hour for one member, whoever asks"],
    ["a link is a card, and only to sites that are allowed", DM, "only to this server, its own invites or an allowed site, and always on a card that names them"],
    ["no other link", DM, "not to other servers, other invites or other sites"],
    ["a second one is a card", DM, "a second DM in one request, but not the same one prepared twice"],
    ["only in ZARU's own servers", DM, "leaves no server but ZARU's own"],
    ["never about ZARU itself", HERE, "a DM is what staff want said, never about ZARU itself"],
    ["closed DMs are said, and noted on the case", "tools/members/quarantine.test.ts", "says so when their DMs are closed, also on the case's post"],
    ["the same for a DM of its own", DM, "closed DMs are said as such, with a note in the log and no Undo"],
  ],
  manage_case: [
    ["void is for warns", "tools/members/case.test.ts", "only a warn that counts, of someone below the asker or who left"],
    ["not about the asker, and only the case's moderator or an admin", "tools/members/case.test.ts", "only for cases that are here, about someone else, and one's own or with Manage Server"],
  ],
  edit_thread: [
    ["adding someone to a private thread is a card", "tools/members/edit-thread.test.ts", "adding someone to a public thread runs at once; to a private one it waits, with what they can read"],
    ["a title is other people's text", "tools/members/edit-thread.test.ts", "the old name is on the card of the Undo, and nowhere the model reads"],
  ],
  // forum_post, private threads and threads from a message
  create_thread: [
    ["a post in a forum", "tools/members/threads.test.ts", "runs at once with its tag and pings nobody; Undo deletes it while nobody has replied"],
    ["a private thread", "tools/members/threads.test.ts", "a private thread holds the asker and ZARU, nobody else"],
    ["a thread from a message", "tools/members/threads.test.ts", "starts on a message of the same channel"],
  ],
  edit_message: [
    ["only what ZARU posted for the asker or someone of a lower rank", "tools/content/message-edit.test.ts", "the asker's, one made for somebody of a lower rank, and every one for the owner"],
    ["nothing else of ZARU's", "tools/content/message-edit.test.ts", "no answers, cards, polls, sticky notes, log posts, posts nobody asked for, or other people's"],
    ["the old text goes to the mod log", "tools/content/message-edit.test.ts", "both texts go to the mod log before the edit, where its readers can open the channel"],
  ],
  // the Undo of a delete and a restore, and [Archive instead]
  restore_deleted: [
    ["the settings follow the new id", "tools/recovery/restore.test.ts", "comes back with its name, topic, place and permissions, and ZARU's settings follow it"],
    ["says what can't come back", "tools/recovery/restore.test.ts", "the Undo of the delete shows a card with what comes back and what doesn't"],
    ["a role comes back for its people", "tools/recovery/restore.test.ts", "comes back for its people after a card that says how many, and its Undo takes it away again"],
    ["a staff role is the server owner's", "tools/recovery/restore.test.ts", "a role with powers: the asker must hold them, it is a card, and only the server owner hands it back"],
    ["once, not twice", "tools/recovery/restore.test.ts", "two people at once make one channel"],
    ["the picture of an emoji", "tools/recovery/restore.test.ts", "an emoji comes back from the picture kept before its delete, and its Undo deletes it again"],
  ],
  archive_channel: [
    ["staff keep it, members lose it", "tools/recovery/archive.test.ts", "runs at once: hidden from members, staff keep it, moved under a hidden category it makes"],
    ["Undo puts it back", "tools/recovery/archive.test.ts", "Undo puts it back exactly, and takes the empty category it made away"],
  ],
  backup: [
    ["brings back what is gone, once", "tools/recovery/backups.test.ts", "names exactly what is gone, brings all of it back once, and finds nothing the second time"],
    ["a whole server is the server owner's", "tools/recovery/backups.test.ts", "only the server owner brings back a whole server; an admin's three a minute are the same as by hand"],
    ["asks again for the rest after a Stop", "tools/recovery/backups.test.ts", "after a Stop, asking again also gives the people their roles, and its Undo takes them away again"],
  ],
  edit_event: [
    ["a name is other people's text", "tools/content/edit-event.test.ts", "an event's name reaches the model in no result"],
    ["cancelling is a card", "tools/content/edit-event.test.ts", "cancelling and ending are cards with the number of interested people, and have no Undo"],
  ],
  contact_staff: [
    ["for the asker only", CONTACT, "holds the asker's own words, and nobody else's press sees them"],
    ["starts with the question and the answer", CONTACT, "opens a ticket with the member's words, where they asked and what ZARU said"],
    ["goes to the right people by its topic", "kb/topics.test.ts", "name their topic and where it goes, and tell a question by its words"],
    ["admins alone, when it is about staff", CONTACT, "for admins only: neither the mods nor the channel's name know of it"],
    ["one at a time, 30 minutes apart, and a few a day", CONTACT, "goes one at a time, half an hour apart, three a day, and says so to the sender alone"],
    ["ZARU never closes one", HERE, "no tool closes a ticket, an appeal or a report"],
  ],
};

/** design-wave2.md §12: no tool of this wave (prune_members never will be), so what was decided for them waits with them */
const LATER = ["gate_server", "automod_rule", "automod_create", "automod_edit", "forum_tags", "stage", "sticker", "webhook", "delete_invites", "zaru_advanced", "prune_members", "ask_user"];

describe("design.md §2.10", () => {
  const read = (file: string) => fs.readFileSync(path.join(import.meta.dirname, file), "utf8");
  // skipped ones begin differently, so they don't count
  const holds = (file: string, test: string) => [`  it(${JSON.stringify(test)},`, `])(${JSON.stringify(test)},`].some((start) => read(file).includes(start));

  it.each(Object.entries(HELD))("each requirement for %s has its test", (tool, proofs) => {
    expect(toolNamed(tool), tool).toBeDefined();
    expect(proofs.filter(([, file, test]) => !holds(file, test))).toEqual([]);
  });

  // design-wave2.md §11: these get their test with their feature
  it.todo("a second person for the biggest steps, bulk bans over 10 among them");
  it.todo("a note the member finds later when their DMs are closed (YD4)");
  it.each(LATER)("%s gets its tests with the tool: then its requirements stand above", (tool) => {
    expect(toolNamed(tool)).toBeUndefined();
  });

  it("every tool that writes is in a test of its area", () => {
    const own = path.basename(import.meta.filename);
    const tests = fs.readdirSync(import.meta.dirname, { recursive: true, encoding: "utf8" }).filter((file) => file.endsWith(".test.ts") && file !== own).map(read).join("\n");
    expect(WRITES.map((tool) => tool.name).filter((name) => !tests.includes(`"${name}"`))).toEqual([]);
  });

  it("a DM is what staff want said, never about ZARU itself", () => {
    expect(toolNamed("dm_member")!.description).toMatch(/what the asker wants said and nothing they didn't ask for; never about ZARU itself, its features, votes or premium/);
  });

  it("no tool closes a ticket, an appeal or a report", () => {
    const words = WRITES.flatMap((tool) => [tool.name, ...wordsIn(tool.inputSchema.properties)]);
    expect([...new Set(words.filter((word) => /ticket|appeal|report|modmail/.test(word)))].sort()).toEqual(["modmail_channel", "modmail_ping_role", "ticket_category", "ticket_log_channel", "ticket_panel"]);
  });
});

// ───────────────────────────────────────────────────────────── the AI switched off

describe("with AI_AGENT=off", () => {
  const files = ["areas", "kb", "recovery", "governance"].flatMap((part) => {
    const dir = path.join(import.meta.dirname, part);
    return fs.existsSync(dir) ? fs.readdirSync(dir).filter((file) => /^[\w-]+\.ts$/.test(file)).map((file) => `./${part}/${file}`) : [];
  });
  afterEach(() => {
    for (const file of files) vi.doUnmock(file);
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  it("the start, a message, a press and a tick load none of the areas; /privacy does, when it is used", async () => {
    // with a key: it is the switch that keeps them out
    vi.stubEnv("AI_AGENT", "off");
    vi.stubEnv("ANTHROPIC_API_KEY", "test");
    vi.stubGlobal("fetch", async () => Promise.reject(new Error("no network in a test")));
    const loaded: string[] = [];
    vi.resetModules();
    for (const file of files) vi.doMock(file, async (original) => (loaded.push(file), original<object>()));
    const { loadModules } = await import("../../load/modules.js");
    const { initAgentRuntime, recoverAgent } = await import("./init.js");
    const { tick } = await import("../../jobs.js");
    const { handleKnoxButton } = await import("../../interactions/components.js");
    const { executeChatCommand } = await import("../../interactions/command-dispatch.js");
    const { routeZaruSentence } = await import("../prefix-zaru.js");

    const w = createWorld();
    // one that remembers what the handlers write; the panel's questions need one that takes any SQL
    const anySql = Object.assign(w.client.db, { $count: async () => 0 });
    w.client.db = tableDb().db;
    const modules = await loadModules(path.join(import.meta.dirname, "../../modules"));
    expect(await initAgentRuntime(w.client)).toBe(false);
    await recoverAgent(w.client, new Date());
    const heard = modules.flatMap((one) => one.events ?? []).filter((one) => one.name === "messageCreate");
    expect(heard.length).toBeGreaterThan(8);
    const { general } = w.channels;
    for (const content of ["zaru, lock this channel", "who are the staff here?"]) {
      const message = await general.messages.fetch(w.home.addMessage(general.id, { authorId: w.members.mod.id, content }));
      await Promise.all([...heard.map((one) => one.execute(message)), routeZaruSentence(message, w.client, () => undefined)]);
    }
    await handleKnoxButton(w.discord.pressButton({ member: w.members.member, channel: general, customId: "knox:ai:go:1" }).interaction, w.client);
    await tick(w.client);
    expect(loaded).toEqual([]);

    w.client.db = anySql;
    const commands = modules.flatMap((one) => one.commands);
    const answer = vi.fn(async (_body: unknown) => undefined);
    const member = w.members.member;
    const use = { guild: w.guild, guildId: w.guild.id, channel: general, channelId: general.id, member, user: member.user, client: w.client, commandName: "privacy", reply: answer, deferReply: answer, editReply: answer };
    await executeChatCommand(w.client, use as never, commands.find((one) => one.data.name === "privacy")!);
    expect(JSON.stringify(answer.mock.lastCall)).toContain("knox:privacy:");
    expect(loaded).toContain("./areas/index.ts");
  }, 30_000);
});

it("has at most 95 slash commands, all of the AI's among them: Discord takes 100", async () => {
  vi.stubEnv("ANTHROPIC_API_KEY", "test");
  vi.resetModules();
  const { loadModules } = await import("../../load/modules.js");
  const names = new Set((await loadModules(path.join(import.meta.dirname, "../../modules"))).flatMap((one) => one.commands).map((one) => one.data.name));
  expect([...names]).toEqual(expect.arrayContaining(["ask", "ai", "kb", "privacy"]));
  expect(names.size).toBeLessThanOrEqual(95);
}, 30_000);

// ───────────────────────────────────────────────────────────── what is kept

describe("what is kept", () => {
  const tables = Object.values(schema as Record<string, unknown>).filter((one): one is PgTable => is(one, PgTable));
  /** an id that is no person's. The AI's ledger lists what a step was about: it stands in the catalogue as a whole */
  const THING = /(?:^|_)(?:guild|channel|message|role|thread|entry|quarantine|form|item|event|turn|plan|action|reply|blob|seen|old|new)_ids?$/;

  it("every id in the schema is a thing's, or a person's that /privacy knows", () => {
    expect(tables.length).toBeGreaterThan(40);
    const unknown = tables.flatMap((table) => {
      const known = CATALOG[getTableName(table)];
      const ids = Object.values(getTableColumns(table)).map((column) => column.name).filter((name) => /_(?:ids?|by)$/.test(name) && !THING.test(name));
      return ids.filter((name) => !known?.people.includes(name) && !(known?.stays === "ledger" && /^(?:target|created|progress)_ids$/.test(name))).map((name) => `${getTableName(table)}.${name}`);
    });
    expect(unknown).toEqual([]);
    // who has which role stands inside a backup: its own area takes a person out of it
    expect(CATALOG.ai_backups).toMatchObject({ stays: "backups" });
    if (REBUILDS) expect(RECOVERY.personal).toMatchObject({ lines: expect.any(Function), forget: expect.any(Function) });
  });

  it("every table of the AI is cleaned up when ZARU has left the server", () => {
    const own = tables.map(getTableName).filter((name) => /^(?:ai|kb)_/.test(name)).sort();
    expect(Object.values(agentTables).map(getTableName).sort()).toEqual(own);
  });
});
