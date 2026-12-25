// A server with everything the lookups must be careful about: places hidden from some staff, private threads, rooms
// and tickets named after members, reasons and names that must never leave an untrusted block. Tests only.
import { ChannelType, GuildScheduledEventEntityType, GuildScheduledEventStatus, type GuildBasedChannel, type GuildMember, type GuildTextBasedChannel } from "discord.js";
import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";
import { expect } from "vitest";
import {
  autoResponses,
  channelDailyMessages,
  customTags,
  feedSubscriptions,
  giveaways,
  guildDailyStats,
  guildIncomeRoles,
  inviteJoins,
  levelRewards,
  lotteries,
  memberDailyMessages,
  memberProfiles,
  modCases,
  quarantineConfig,
  quarantines,
  reactionPanels,
  reminders,
  scheduledPosts,
  shopItems,
  stickyMessages,
  tempRoles,
  tempVoiceChannels,
  tickets,
} from "@knox/db";
import { resetBatchStateForTests } from "../../../batch.js";
import { prepareCall } from "../../../step.js";
import { contextFor, createWorld, type ContextOptions } from "../../../testing/fakes.js";
import { useMemoryKb } from "../../../kb/testing/memory-kb.js";
import type { AnyAgentTool, JsonValue, Prepared, ToolContext, ToolOutcome } from "../../../types.js";
import { READ_TOOLS } from "../index.js";
import { knowledge, knowledgeList } from "../kb.js";
import { resetFaqCacheForTests } from "../knowledge.js";
import { resetRoleCountsForTests } from "../roles.js";

const DAY = 86_400_000;
export const today = () => new Date().toISOString().slice(0, 10);

/** words that members or staff typed: none of them may ever stand outside an untrusted block */
export const SAID = {
  nick: "Very Important",
  global: "Plain",
  publicThread: "gossip-thread",
  privateThread: "whisper-corner",
  hiddenThread: "lair-whispers",
  tempRoom: "Very Important's room",
  ticket: "ticket-plainuser",
  caseReason: "called everyone a walnut",
  evidence: "screenshot-of-walnut",
  eventName: "Walnut Party",
  vipEvent: "Champagne Night",
  prize: "a golden walnut",
  tag: "walnut-tag",
  sticky: "read the walnut rules",
  post: "daily walnut post",
  autoReply: "walnut autoreply",
  feed: "WalnutTV",
  ticketReason: "someone stole my walnut",
  message: "I like walnuts a lot",
  hookName: "Walnut Hook",
  emojiName: "walnutparty",
  shopItem: "Walnut Crown",
  buttonLabel: "Give me walnuts",
  tempReason: "walnut of the week",
  banReason: "walnut smuggling",
  ruleName: "No walnut talk",
} as const;

export const HOOK_TOKEN = "hook-token-that-must-stay-here";

export type ReadWorld = ReturnType<typeof createReadWorld>;

export function createReadWorld() {
  resetBatchStateForTests();
  resetFaqCacheForTests();
  resetRoleCountsForTests();
  const world = createWorld();
  const kb = useMemoryKb();
  const { home, guild, roles, members, channels, rest, db } = world;
  const everyone = guild.id;
  const only = (...ids: string[]) => [{ id: everyone, deny: ["ViewChannel" as const] }, ...[...ids, roles.zaru.id].map((id) => ({ id, allow: ["ViewChannel" as const] }))];

  const vipOnly = home.addChannel({ name: "vip-only", overwrites: only(roles.vip.id, roles.mod.id) }) as GuildTextBasedChannel & GuildBasedChannel;
  const lair = home.addChannel({ name: "lair-of-doom", topic: "doomsday plans", overwrites: only() }) as GuildTextBasedChannel & GuildBasedChannel;
  const obfuscated = home.addChannel({ name: "___hidden___" });
  const tempRoom = home.addChannel({ name: SAID.tempRoom, type: ChannelType.GuildVoice });
  const lairRoom = home.addChannel({ name: "doom-room", type: ChannelType.GuildVoice, overwrites: only() });
  const ticketCategory = home.addChannel({ name: "Tickets", type: ChannelType.GuildCategory, overwrites: only(roles.mod.id) });
  const ticket = home.addChannel({ name: SAID.ticket, parentId: ticketCategory.id, topic: "Ticket · plainuser", overwrites: [...only(roles.mod.id), { id: members.member.id, type: "member", allow: ["ViewChannel"] }] }) as GuildTextBasedChannel & GuildBasedChannel;
  const gossip = home.addThread({ name: SAID.publicThread, parentId: channels.general.id });
  const whisper = home.addThread({ name: SAID.privateThread, parentId: channels.general.id, private: true, memberIds: [members.admin.id] });
  const lairThread = home.addThread({ name: SAID.hiddenThread, parentId: lair.id });

  const { features } = home.settings;
  features.ticketCategoryId = ticketCategory.id;
  features.modmailChannelId = channels.staff.id;

  const guildId = guild.id;
  const at = (days: number) => new Date(Date.now() - days * DAY);
  const soon = (days: number) => new Date(Date.now() + days * DAY);
  const plain = members.member.id;
  const vip = members.vip.id;
  const mod = members.mod.id;
  const day = today();
  // another server's rows and another member's rows are mixed in: the fake database applies no conditions
  const away = world.away.guild.id;
  const caseRow = (n: number, extra: Record<string, unknown> = {}) => ({ id: n, guildId, caseNumber: n, type: "warn", targetId: plain, moderatorId: mod, reason: SAID.caseReason, durationMs: null, active: true, source: "command", auditEntryId: null, evidence: SAID.evidence, createdAt: at(20 - n), ...extra });
  const rows: Array<[unknown, unknown[]]> = [
    [modCases, [caseRow(1), caseRow(2, { type: "mute", durationMs: 600_000 }), caseRow(3, { targetId: vip, reason: "a vip secret" }), caseRow(9, { guildId: away, reason: "from another server" })]],
    [tempVoiceChannels, [{ channelId: tempRoom.id, guildId, ownerId: vip }]],
    [tickets, [{ id: 4, guildId, channelId: ticket.id, openerId: plain, claimedBy: mod, topic: "Support", reason: SAID.ticketReason, open: true, createdAt: at(1) }]],
    [memberProfiles, [{ guildId, userId: plain, xp: 900, level: 3, wallet: 120, bank: 40, rep: 2, birthdayMonth: 4, birthdayDay: 9, afkReason: null }, { guildId, userId: vip, xp: 4000, level: 6, wallet: 5, bank: 5, rep: 9, birthdayMonth: null, birthdayDay: null, afkReason: null }]],
    [guildDailyStats, [{ guildId, day, messages: 50, joins: 3, leaves: 1, voiceMinutes: 90 }]],
    [memberDailyMessages, [{ guildId, day, userId: plain, messages: 30 }, { guildId, day, userId: vip, messages: 20 }, { guildId: away, day, userId: mod, messages: 99 }]],
    [channelDailyMessages, [{ guildId, day, channelId: channels.general.id, messages: 25 }, { guildId, day, channelId: vipOnly.id, messages: 12 }, { guildId, day, channelId: lair.id, messages: 13 }]],
    [giveaways, [
      { id: 7, guildId, channelId: channels.general.id, messageId: "111111111111111111", prize: SAID.prize, winnerCount: 1, hostId: mod, endsAt: soon(1), ended: false, entries: [plain, vip], requiredRoleId: null },
      { id: 8, guildId, channelId: lair.id, messageId: "111111111111111112", prize: "a doom prize", winnerCount: 1, hostId: mod, endsAt: soon(2), ended: false, entries: [], requiredRoleId: null },
    ]],
    [lotteries, [{ guildId, pot: 500, ticketPrice: 100, intervalHours: 24, channelId: vipOnly.id, drawAt: soon(1), createdAt: at(3) }]],
    [scheduledPosts, [{ id: 11, guildId, channelId: channels.general.id, content: SAID.post, repeat: "daily", atUtc: "09:00", weekday: null, nextRunAt: soon(1), createdBy: mod }, { id: 12, guildId, channelId: lair.id, content: "doom post", repeat: "daily", atUtc: null, weekday: null, nextRunAt: soon(1), createdBy: mod }]],
    [feedSubscriptions, [{ id: 21, guildId, channelId: channels.general.id, kind: "youtube", source: "UCwalnut", label: SAID.feed, pingRoleId: null, template: null, live: false, paused: false, createdBy: mod }]],
    [customTags, [{ guildId, name: SAID.tag, content: "walnut facts", authorId: mod }]],
    [autoResponses, [{ id: 31, guildId, trigger: "walnut?", reply: SAID.autoReply, match: "contains", createdBy: mod }]],
    [stickyMessages, [{ channelId: channels.general.id, guildId, content: SAID.sticky, createdBy: mod, createdAt: at(2) }, { channelId: lair.id, guildId, content: "doom sticky", createdBy: mod, createdAt: at(2) }]],
    [tempRoles, [{ id: 41, guildId, userId: plain, roleId: roles.vip.id, expiresAt: soon(3), grantedBy: mod, reason: SAID.tempReason }]],
    [quarantines, [{ id: 51, guildId, userId: vip, roleIds: [roles.vip.id], caseNumber: 3, until: soon(1), createdAt: at(1) }]],
    [quarantineConfig, [{ guildId, roleId: roles.member.id, appealChannelId: channels.general.id, reviewChannelId: channels.staff.id }]],
    [inviteJoins, [{ id: 1, guildId, memberId: plain, inviterId: vip, code: "abcDEF" }]],
    [levelRewards, [{ guildId, level: 5, roleId: roles.vip.id }]],
    [reactionPanels, [{ guildId, messageId: "111111111111111113", channelId: channels.general.id, mapping: [{ roleId: roles.vip.id, label: SAID.buttonLabel }] }, { guildId, messageId: "111111111111111114", channelId: lair.id, mapping: [{ roleId: roles.vip.id, label: "doom button" }] }]],
    [shopItems, [{ id: 61, guildId, name: SAID.shopItem, description: null, price: 900, roleId: roles.vip.id, stock: null }]],
    [guildIncomeRoles, [{ guildId, roleId: roles.vip.id, amount: 50 }]],
    [reminders, [{ id: 71, guildId, userId: plain, channelId: channels.general.id, text: "feed the walnut tree", fireAt: soon(1) }, { id: 72, guildId, userId: vip, channelId: channels.general.id, text: "someone else's reminder", fireAt: soon(1) }]],
  ];
  for (const [table, list] of rows) db.rows.set(table, list);

  // voice: a member in the lounge, a vip in their own room, the boss in a room most staff can't open
  const states = guild.voiceStates as unknown as { _add(state: Record<string, unknown>): void };
  const sit = (member: GuildMember, channelId: string, extra: Record<string, unknown> = {}) => states._add({ user_id: member.id, channel_id: channelId, session_id: "s", self_mute: false, self_deaf: false, mute: false, deaf: false, self_video: false, suppress: false, ...extra });
  sit(members.member, channels.voice.id, { self_mute: true });
  sit(members.vip, tempRoom.id);
  sit(members.boss, lairRoom.id);

  (guild.emojis as unknown as { _add(data: Record<string, unknown>): void })._add({ id: "900000000000000001", name: SAID.emojiName, animated: false, available: true, managed: false, roles: [] });
  (guild.stickers as unknown as { _add(data: Record<string, unknown>): void })._add({ id: "900000000000000002", name: "walnutsticker", description: "a walnut", tags: "walnut", type: 2, format_type: 1, available: true, guild_id: guildId });

  const event = (id: string, name: string, channelId: string | null, extra: Record<string, unknown> = {}) => ({
    id, guild_id: guildId, channel_id: channelId, creator_id: mod, name, description: `${name} description`, scheduled_start_time: soon(2).toISOString(), scheduled_end_time: soon(2.1).toISOString(), privacy_level: 2,
    status: GuildScheduledEventStatus.Scheduled, entity_type: channelId ? GuildScheduledEventEntityType.Voice : GuildScheduledEventEntityType.External, entity_id: null, entity_metadata: channelId ? null : { location: "the walnut grove" }, user_count: 4, ...extra,
  });
  const EVENTS = { open: "800000000000000001", vip: "800000000000000002", lair: "800000000000000003" };
  rest.on("GET", /^\/guilds\/\d+\/scheduled-events$/, () => [event(EVENTS.open, SAID.eventName, null), event(EVENTS.vip, SAID.vipEvent, vipOnly.id), event(EVENTS.lair, "Doom Gathering", lair.id)]);

  const invite = (code: string, channel: GuildBasedChannel) => ({ code, type: 0, guild: { id: guildId, name: "Home" }, channel: { id: channel.id, name: channel.name, type: channel.type }, inviter: { id: mod, username: "moduser", discriminator: "0", avatar: null }, uses: 3, max_uses: 0, max_age: 0, temporary: false, created_at: at(5).toISOString() });
  rest.on("GET", /^\/guilds\/\d+\/invites$/, () => [invite("openCODE", channels.general), invite("doomCODE", lair)]);
  const hook = (id: string, channel: GuildBasedChannel, name: string) => ({ id, type: 1, guild_id: guildId, channel_id: channel.id, name, avatar: null, token: HOOK_TOKEN, url: `https://discord.com/api/webhooks/${id}/${HOOK_TOKEN}`, application_id: null, user: { id: mod, username: "moduser", discriminator: "0", avatar: null } });
  rest.on("GET", /^\/guilds\/\d+\/webhooks$/, () => [hook("700000000000000001", channels.general, SAID.hookName), hook("700000000000000002", lair, "Doom Hook")]);
  rest.on("GET", /^\/guilds\/\d+\/auto-moderation\/rules$/, () => [
    { id: "600000000000000001", guild_id: guildId, name: SAID.ruleName, creator_id: mod, event_type: 1, trigger_type: 1, trigger_metadata: { keyword_filter: ["badwalnut"], regex_patterns: [], allow_list: [] }, actions: [{ type: 1, metadata: {} }, { type: 2, metadata: { channel_id: lair.id } }], enabled: true, exempt_roles: [roles.mod.id], exempt_channels: [lair.id, channels.general.id] },
  ]);
  rest.on("GET", /^\/guilds\/\d+\/audit-logs$/, () => ({ audit_log_entries: [], users: [], webhooks: [], integrations: [], guild_scheduled_events: [], threads: [], application_commands: [], auto_moderation_rules: [] }));
  rest.on("GET", /^\/guilds\/\d+\/messages\/search$/, () => ({ total_results: 0, messages: [] }));
  rest.on("GET", /^\/channels\/\d+\/messages\/pins$/, () => ({ items: [], has_more: false }));
  home.addBan({ id: "500000000000000001", username: "smuggler" }, SAID.banReason);
  home.addMessage(channels.general.id, { authorId: plain, content: SAID.message, at: Date.now() - 3_600_000 });
  home.addMessage(lair.id, { authorId: members.admin.id, content: "doom at dawn", at: Date.now() - 3_600_000 });
  home.addMessage(whisper.id, { authorId: members.admin.id, content: "psst", at: Date.now() - 3_600_000 });

  return { ...world, kb, places: { vipOnly, lair, obfuscated, tempRoom, lairRoom, ticketCategory, ticket, gossip, whisper, lairThread }, events: EVENTS };
}

// ───────────────────────────────────────────────────────────── running tools the way the loop does

export function toolNamed(name: string): AnyAgentTool {
  const tool = [...READ_TOOLS, knowledge, knowledgeList].find((t) => t.name === name);
  if (!tool) throw new Error(`no tool ${name}`);
  return tool;
}

/** prepare through core's gate and run; a refusal fails the test */
export async function call(name: string, input: JsonValue, ctx: ToolContext): Promise<ToolOutcome> {
  const tool = toolNamed(name);
  const ready = await prepareCall(tool, input, ctx);
  if (!ready.ok) throw new Error(`${name} refused: ${ready.error}`);
  return tool.execute(ready.prepared, ctx);
}

/** the line a refused call gives the model, whether prepare or the lookup itself refused; null when it wasn't refused */
export async function refusal(name: string, input: JsonValue, ctx: ToolContext): Promise<string | null> {
  const tool = toolNamed(name);
  const ready = await prepareCall(tool, input, ctx);
  if (!ready.ok) return ready.error;
  try {
    await tool.execute(ready.prepared as Prepared, ctx);
    return null;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

export async function callAs(world: ReadWorld, member: GuildMember, name: string, input: JsonValue, opts: ContextOptions = {}): Promise<ToolOutcome> {
  return call(name, input, await contextFor(world, member, opts));
}

export async function refusalAs(world: ReadWorld, member: GuildMember, name: string, input: JsonValue, opts: ContextOptions = {}): Promise<string | null> {
  return refusal(name, input, await contextFor(world, member, opts));
}

/** what the model reads as ZARU's own words: the summary and the data */
export const trustedText = (outcome: ToolOutcome): string => `${outcome.summary}\n${JSON.stringify(outcome.data ?? null)}`;
export const untrustedText = (outcome: ToolOutcome): string => (outcome.untrusted ?? []).map((u) => u.text).join("\n");
export const everything = (outcome: ToolOutcome): string => JSON.stringify(outcome);

/** nothing members or staff typed stands outside an untrusted block */
export function expectClean(outcome: ToolOutcome): void {
  const text = trustedText(outcome);
  for (const [what, said] of Object.entries(SAID)) expect(text.includes(said), `${what} ("${said}") outside an untrusted block: ${text}`).toBe(false);
}

/** every channel whose id the result carries is one of its sources */
export function expectSources(world: ReadWorld, outcome: ToolOutcome): void {
  const text = everything({ ...outcome, sourceChannelIds: [] });
  const sources = new Set(outcome.sourceChannelIds ?? []);
  for (const id of world.guild.channels.cache.keys()) if (text.includes(id)) expect(sources.has(id), `#${world.guild.channels.cache.get(id)!.name} is named but not a source: ${text}`).toBe(true);
}

// ───────────────────────────────────────────────────────────── a reminders table that keeps its rows

type ReminderRow = { id: number; guildId: string; userId: string; channelId: string; text: string; fireAt: Date };

/** `"reminders"."guild_id" = $1 and …` → the columns and values a query asked for; anything else fails the test */
function conditionsOf(where: SQL): Record<string, unknown> {
  const { sql, params } = new PgDialect().sqlToQuery(where);
  const out: Record<string, unknown> = {};
  for (const part of sql.replace(/^\(|\)$/g, "").split(" and ")) {
    const match = /^\(?"reminders"\."(\w+)" = \$(\d+)\)?$/.exec(part.trim());
    if (!match) throw new Error(`the reminders fake doesn't know this condition: ${part}`);
    out[match[1]!] = params[Number(match[2]) - 1];
  }
  return out;
}

/** the fake database with a real reminders table: insert, select and delete obey their conditions */
export function withReminders(world: ReadWorld, start: Array<Omit<ReminderRow, "id"> & { id?: number }> = []): ReminderRow[] {
  const rows: ReminderRow[] = [];
  let ids = 100;
  const add = (row: Omit<ReminderRow, "id"> & { id?: number }): ReminderRow => {
    const made = { ...row, id: row.id ?? ++ids };
    rows.push(made);
    return made;
  };
  start.forEach(add);
  const fits = (row: ReminderRow, wanted: Record<string, unknown>) =>
    Object.entries(wanted).every(([column, value]) => ({ id: row.id, guild_id: row.guildId, user_id: row.userId } as Record<string, unknown>)[column] === value);
  const real = world.client.db as unknown as Record<string, (...args: unknown[]) => any>;
  const thenable = (resolve: () => unknown, steps: Record<string, (...args: any[]) => unknown> = {}): any =>
    new Proxy(() => undefined, {
      get: (_t, name) => {
        if (name === "then") return (ok: any, bad: any) => Promise.resolve().then(resolve).then(ok, bad);
        return (...args: unknown[]) => {
          steps[String(name)]?.(...args);
          return thenable(resolve, steps);
        };
      },
    });
  const db = {
    ...real,
    select: (...columns: unknown[]) => ({
      from: (table: unknown) => {
        if (table !== reminders) return real.select!(...columns).from(table);
        let wanted: Record<string, unknown> = {};
        return thenable(() => rows.filter((row) => fits(row, wanted)), { where: (where: SQL) => (wanted = conditionsOf(where)) });
      },
    }),
    insert: (table: unknown) => {
      if (table !== reminders) return real.insert!(table);
      let values: Omit<ReminderRow, "id">;
      return thenable(() => [add(values)], { values: (given: Omit<ReminderRow, "id">) => (values = given) });
    },
    delete: (table: unknown) => {
      if (table !== reminders) return real.delete!(table);
      let wanted: Record<string, unknown> | null = null;
      return thenable(
        () => {
          const gone = rows.filter((row) => wanted === null || fits(row, wanted));
          for (const row of gone) rows.splice(rows.indexOf(row), 1);
          return gone;
        },
        { where: (where: SQL) => (wanted = conditionsOf(where)) },
      );
    },
  };
  (world.client as unknown as { db: unknown }).db = db;
  return rows;
}
