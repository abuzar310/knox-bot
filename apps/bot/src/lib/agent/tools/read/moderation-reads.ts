// Moderation lookups (design.md §2.1): audit_log, list_cases and recent_actions. Who, what and when are ids and
// enums; every reason and every changed value was typed by someone, so it is untrusted.
import { AuditLogEvent, PermissionFlagsBits, PermissionsBitField, type Guild, type GuildAuditLogsEntry, type GuildBasedChannel, type GuildMember } from "discord.js";
import { and, desc, eq } from "drizzle-orm";
import { z } from "zod";
import { modCases } from "@knox/db";
import { ToolRefusal } from "../../errors.js";
import { commandFamily } from "../../gate.js";
import { permissionKeysOf, permissionWord } from "../../perm-words.js";
import { lowerEnum, p, readTool, toolSchema } from "../../registry.js";
import { resolveMember, resolveRole } from "../../resolve.js";
import type { ActionRow, AnyAgentTool, JsonObject, ToolContext } from "../../types.js";
import {
  Places,
  SNOWFLAKE,
  STAFF_ONLY,
  blocksOf,
  cachedMembers,
  count,
  discordRead,
  flat,
  found,
  iso,
  lean,
  mayOpen,
  ofGuild,
  optional,
  peopleBlock,
  placeFinder,
  resolvePerson,
  resolvePlace,
  seesEverything,
  warnState,
} from "./common.js";

const P = PermissionFlagsBits;

// ───────────────────────────────────────────────────────────── audit_log

const E = AuditLogEvent;
const AUDIT_ACTIONS = {
  any: [],
  ban: [E.MemberBanAdd],
  unban: [E.MemberBanRemove],
  kick: [E.MemberKick],
  timeout: [E.MemberUpdate, E.AutoModerationUserCommunicationDisabled],
  member_roles: [E.MemberRoleUpdate],
  member_update: [E.MemberUpdate],
  channel_create: [E.ChannelCreate],
  channel_delete: [E.ChannelDelete],
  channel_update: [E.ChannelUpdate],
  channel_permissions: [E.ChannelOverwriteCreate, E.ChannelOverwriteUpdate, E.ChannelOverwriteDelete],
  role_create: [E.RoleCreate],
  role_delete: [E.RoleDelete],
  role_update: [E.RoleUpdate],
  message_delete: [E.MessageDelete],
  bulk_delete: [E.MessageBulkDelete],
  webhook: [E.WebhookCreate, E.WebhookUpdate, E.WebhookDelete],
  invite: [E.InviteCreate, E.InviteUpdate, E.InviteDelete],
  emoji: [E.EmojiCreate, E.EmojiUpdate, E.EmojiDelete],
  server_update: [E.GuildUpdate],
  automod: [E.AutoModerationRuleCreate, E.AutoModerationRuleUpdate, E.AutoModerationRuleDelete, E.AutoModerationBlockMessage, E.AutoModerationFlagToChannel, E.AutoModerationUserCommunicationDisabled, E.AutoModerationQuarantineUser],
  prune: [E.MemberPrune],
} as const satisfies Record<string, readonly AuditLogEvent[]>;
type AuditAction = keyof typeof AUDIT_ACTIONS;
const AUDIT_NAMES = Object.keys(AUDIT_ACTIONS) as unknown as readonly [AuditAction, ...AuditAction[]];
const AUDIT_FETCH = 100;
const MAX_CHANGES = 8;
/** how many places that aren't cached one call may ask Discord about; the rest count as out of reach */
const MAX_LOOKUPS = 25;
const NOT_SHOWN = "channels the asker can't open, or that are gone so I can't tell";

type Entry = GuildAuditLogsEntry;
type Change = { key: string; old?: unknown; new?: unknown };

type PlaceFinder = ReturnType<typeof placeFinder>;

const changesOf = (entry: Entry): Change[] => (entry.changes ?? []) as unknown as Change[];

/** the raw id of what an entry was done to; discord.js leaves targetId null for some kinds */
function targetIdOf(entry: Entry): string | null {
  if (entry.targetId) return entry.targetId;
  const id = (entry.target as { id?: unknown } | null)?.id;
  return typeof id === "string" ? id : null;
}

function extraChannelId(entry: Entry): string | null {
  const extra = entry.extra as { channel?: { id?: unknown } | null; channelId?: unknown } | null;
  const id = extra?.channel?.id ?? extra?.channelId;
  return typeof id === "string" ? id : null;
}

/** Discord's permission rows for commands use the channel's id as the key, and "every channel" is the server's id minus one */
const COMMAND_PERMISSION_CHANNEL = 3;

/** every channel an entry is about: its target, the place it happened in, and channel ids among the changes */
function channelIdsOf(entry: Entry, guildId: string): string[] {
  const ids = new Set<string>();
  const add = (id: unknown) => {
    if (typeof id === "string" && SNOWFLAKE.test(id)) ids.add(id);
  };
  // a bulk delete's target is the channel, although Discord files it under messages
  if (entry.targetType === "Channel" || entry.targetType === "Thread" || entry.action === E.MessageBulkDelete) add(targetIdOf(entry));
  // a webhook, an invite, an event or a stage belongs to a channel, whatever about it was changed
  add((entry.target as { channelId?: unknown } | null)?.channelId);
  add(extraChannelId(entry));
  for (const change of changesOf(entry)) {
    if (/channel_id$/.test(change.key)) {
      add(change.old);
      add(change.new);
    } else if (SNOWFLAKE.test(change.key)) {
      const rule = (change.new ?? change.old) as { type?: unknown } | null | undefined;
      if (rule?.type === COMMAND_PERMISSION_CHANNEL && change.key !== String(BigInt(guildId) - 1n)) add(change.key);
    }
  }
  return [...ids];
}

type RawOverwrite = { id: string; type: number | string; allow: string; deny: string };

/** whether someone could see a channel that is gone now, from the overwrites its deletion recorded (Discord's own order) */
function couldSee(member: GuildMember, overwrites: readonly RawOverwrite[]): boolean {
  let bits = member.permissions.bitfield;
  const apply = (rows: readonly RawOverwrite[]) => {
    let allow = 0n;
    let deny = 0n;
    for (const row of rows) {
      allow |= BigInt(row.allow ?? 0);
      deny |= BigInt(row.deny ?? 0);
    }
    bits = (bits & ~deny) | allow;
  };
  apply(overwrites.filter((row) => row.id === member.guild.id));
  apply(overwrites.filter((row) => row.id !== member.guild.id && member.roles.cache.has(row.id)));
  apply(overwrites.filter((row) => row.id === member.id));
  return (bits & P.ViewChannel) !== 0n;
}

/** the overwrites an entry recorded for the channel it created or deleted */
function recordedOverwrites(entry: Entry): RawOverwrite[] | null {
  const change = changesOf(entry).find((one) => one.key === "permission_overwrites");
  const rows = Array.isArray(change?.old) ? change.old : Array.isArray(change?.new) ? change.new : null;
  return rows as RawOverwrite[] | null;
}

/**
 * The channels of an entry the asker can open, and whether the entry must be left out. Staff below Administrator are
 * told about a channel only when it is proven to be open to them: they can open it now, or it is gone and the entry
 * recorded who could see it.
 */
async function reachOf(ctx: ToolContext, entry: Entry, find: PlaceFinder): Promise<{ open: GuildBasedChannel[]; hidden: boolean }> {
  const open: GuildBasedChannel[] = [];
  const target = targetIdOf(entry);
  for (const id of channelIdsOf(entry, ctx.guild.id)) {
    const cached = ctx.guild.channels.cache.has(id);
    // every channel is cached, so one that isn't is gone; an uncached thread may only be archived
    const gone = !cached && id === target && (entry.targetType === "Channel" || entry.action === E.ThreadDelete);
    const channel = gone ? null : await find(id);
    if (channel) {
      open.push(channel);
      continue;
    }
    if (seesEverything(ctx)) continue;
    const recorded = !cached && id === target ? recordedOverwrites(entry) : null;
    if (!recorded || !couldSee(ctx.member, recorded)) return { open, hidden: true };
  }
  return { open, hidden: false };
}

/** "banned" is clearer than MemberBanAdd, but Discord has eighty of these: its own names, split into words */
function actionWord(entry: Entry): string {
  if (entry.action === E.MemberUpdate && changesOf(entry).some((change) => change.key === "communication_disabled_until")) return "timeout";
  return (AuditLogEvent[entry.action] ?? `action ${entry.action}`).replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase();
}

/** the person an entry is about: for a deleted or pinned message, whoever wrote it */
function targetPerson(entry: Entry): string | null {
  const person = entry.targetType === "User" || (entry.targetType === "Message" && entry.action !== E.MessageBulkDelete);
  return person ? targetIdOf(entry) : null;
}

function targetWord(guild: Guild, entry: Entry, visible: ReadonlySet<string>): string | undefined {
  const id = targetIdOf(entry);
  if (!id) return undefined;
  if (targetPerson(entry)) return `<@${id}>`;
  switch (entry.targetType) {
    case "Role":
      return `<@&${id}>`;
    case "Channel":
    case "Thread":
    case "Message":
      return visible.has(id) ? `<#${id}>` : `a channel that is gone or out of reach (${id})`;
    case "Guild":
      return id === guild.id ? "this server" : id;
    default:
      return `${String(entry.targetType).toLowerCase()} ${id}`;
  }
}

function shortValue(value: unknown): string {
  if (value === undefined || value === null || value === "") return "(nothing)";
  if (typeof value === "string") return SNOWFLAKE.test(value) ? value : flat(value, 80);
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) {
    const named = value.slice(0, 6).map((item) => (item && typeof item === "object" ? flat(String((item as { name?: unknown; id?: unknown }).name ?? (item as { id?: unknown }).id ?? "…"), 60) : flat(String(item), 60)));
    return `${named.join(", ")}${value.length > 6 ? ` and ${value.length - 6} more` : ""}` || "(nothing)";
  }
  return flat(JSON.stringify(value), 80);
}

/** "name: old → new"; permission numbers become words */
function changeText(change: Change): string {
  if (change.key === "$add") return `roles given: ${shortValue(change.new)}`;
  if (change.key === "$remove") return `roles taken: ${shortValue(change.new)}`;
  if (/^(?:allow|deny|permissions)$/.test(change.key)) {
    const bits = (value: unknown) => (typeof value === "string" || typeof value === "number") && /^\d+$/.test(String(value)) ? new PermissionsBitField(BigInt(value)).bitfield : 0n;
    const [before, after] = [bits(change.old), bits(change.new)];
    const words = (set: bigint) => permissionKeysOf(set).slice(0, 12).map(permissionWord).join(", ");
    const added = words(after & ~before);
    const gone = words(before & ~after);
    return `${change.key}: ${[added && `+ ${added}`, gone && `- ${gone}`].filter(Boolean).join("; ") || "unchanged"}`;
  }
  if (/channel(?:s|_ids)$/.test(change.key)) {
    // a list of channels may name some the asker can't open
    const size = (value: unknown) => (Array.isArray(value) ? value.length : 0);
    return `${flat(change.key, 40)}: ${count(size(change.old), "channel")} → ${count(size(change.new), "channel")}`;
  }
  return `${flat(change.key, 40)}: ${shortValue(change.old)} → ${shortValue(change.new)}`;
}

/** what an entry was done to: a mention of any kind, an id, or the exact name of a member, a role or a channel */
async function auditTarget(ctx: ToolContext, ref: string): Promise<string | null> {
  const raw = ref.trim();
  if (!raw) return null;
  if (/^<#\d+>$/.test(raw)) return (await resolvePlace(ctx, raw)).id;
  const role = /^<@&(\d{17,20})>$/.exec(raw);
  if (role) return role[1]!;
  // an id may belong to something that is gone, which is what the audit log is asked about
  if (SNOWFLAKE.test(raw)) {
    const channel = ctx.guild.channels.cache.get(raw);
    if (channel && !(await mayOpen(ctx, channel))) return (await resolvePlace(ctx, raw)).id;
    return raw;
  }
  if (/^<@!?\d+>$/.test(raw) || /^(me|myself)$/i.test(raw)) return resolvePerson(ctx, raw);
  const tries: Array<() => Promise<string>> = [
    async () => (await resolveMember(ctx, raw, { exact: true, allowSelf: true })).id,
    async () => resolveRole(ctx, raw).id,
    async () => (await resolvePlace(ctx, raw, { exact: true })).id,
  ];
  const hits = new Set<string>();
  for (const attempt of tries) {
    try {
      hits.add(await attempt());
    } catch (err) {
      if (!(err instanceof ToolRefusal)) throw err;
      if (err.code === "ambiguous") throw err;
    }
  }
  if (hits.size === 1) return [...hits][0]!;
  if (hits.size > 1) throw new ToolRefusal("ambiguous", "More than one thing here has that name; use a mention or an id.", [...hits].map((id) => ({ id, label: id })));
  throw new ToolRefusal("not_found", "I can't find a member, role or channel with that name; for something that is gone, give its id or leave target empty.");
}

const auditLog = readTool<{ action: AuditAction; user: string; target: string; limit: number }>({
  name: "audit_log",
  group: "lookup",
  description:
    "Read Discord's audit log to answer \"who did X\": bans, kicks, timeouts, role and channel changes, deleted messages, webhooks, invites and server edits, newest first. Filter by action, by who did it, or by what it was done to.",
  inputSchema: toolSchema({
    action: p.str("The kind of action; any = all", AUDIT_NAMES),
    user: p.str('Who did it: a member, or "" = anyone'),
    target: p.str('What it was done to: a member, role or channel (or its id), or "" = anything'),
    limit: p.int("How many entries (1-50)"),
  }),
  input: z.object({ action: lowerEnum(AUDIT_NAMES), user: z.string().max(200), target: z.string().max(200), limit: z.number().int().min(1).max(50) }).strict(),
  modes: STAFF_ONLY,
  minRank: "mod",
  askerPerms: ["ViewAuditLog"],
  botPerms: ["ViewAuditLog"],
  commands: commandFamily("zaru"),
  status: () => "Reading the audit log…",
  async run(input, ctx) {
    const [user, target] = [await resolvePerson(ctx, input.user), await auditTarget(ctx, input.target)];
    const events: ReadonlyArray<AuditLogEvent | null> = AUDIT_ACTIONS[input.action].length ? AUDIT_ACTIONS[input.action] : [null];
    const pages = await Promise.all(
      events.map((type) => discordRead(ctx, "the audit log", () => ctx.guild.fetchAuditLogs({ limit: AUDIT_FETCH, ...(type === null ? {} : { type }), ...(user ? { user } : {}) }))),
    );
    const all = pages.flatMap((page) => [...page.entries.values()] as unknown as Entry[]).sort((a, b) => b.createdTimestamp - a.createdTimestamp);
    const find = placeFinder(ctx, MAX_LOOKUPS);
    const everything = seesEverything(ctx);
    const matching: Entry[] = [];
    let notShown = 0;
    for (const entry of all) {
      const timeout = entry.action === E.AutoModerationUserCommunicationDisabled || changesOf(entry).some((change) => change.key === "communication_disabled_until");
      if (input.action === "timeout" && !timeout) continue;
      if (user && entry.executorId !== user) continue;
      if (target && targetIdOf(entry) !== target && extraChannelId(entry) !== target) continue;
      if (!everything && (await reachOf(ctx, entry, find)).hidden) {
        notShown++;
        continue;
      }
      matching.push(entry);
    }
    const shown = matching.slice(0, input.limit);
    const places = new Places(ctx);
    const texts: string[] = [];
    const people = new Set<string>();
    const rows: JsonObject[] = [];
    for (const [i, entry] of shown.entries()) {
      const visible = new Set((await reachOf(ctx, entry, find)).open.map((channel) => places.add(channel)));
      const extra = entry.extra as { count?: number; removed?: number; days?: number } | null;
      const where = extraChannelId(entry);
      for (const id of [entry.executorId, targetPerson(entry)]) if (id) people.add(id);
      rows.push(
        lean({
          n: i + 1,
          at: iso(entry.createdTimestamp),
          did: actionWord(entry),
          by: entry.executorId ? `<@${entry.executorId}>` : undefined,
          to: targetWord(ctx.guild, entry, visible),
          in: where && visible.has(where) ? `<#${where}>` : undefined,
          count: extra?.count ?? extra?.removed ?? undefined,
        }),
      );
      const changes = changesOf(entry);
      const said = [
        entry.reason ? `reason: ${flat(entry.reason, 300)}` : "",
        ...changes.slice(0, MAX_CHANGES).map(changeText),
        changes.length > MAX_CHANGES ? `and ${changes.length - MAX_CHANGES} more changes` : "",
      ].filter(Boolean);
      if (said.length) texts.push(`[${i + 1}] ${said.join(" | ")}`);
    }
    const more = matching.length - shown.length;
    return found({
      summary: `${shown.length ? `${count(shown.length, "audit-log entry", "audit-log entries")}, newest first` : "No audit-log entry matches"}${more ? `; ${more} more matched` : ""}. I looked at the newest ${all.length}${target || input.action === "timeout" ? ", so older matches may exist" : ""}; Discord keeps 45 days.${notShown ? ` ${notShown} more are about ${NOT_SHOWN}.` : ""}`,
      data: { action: input.action, lookedThrough: all.length, more, ...(notShown ? { notShown } : {}), entries: rows },
      untrusted: [...blocksOf("audit_reason", texts), ...peopleBlock(ctx, cachedMembers(ctx, people))],
      places,
    });
  },
});

// ───────────────────────────────────────────────────────────── list_cases

const CASE_TYPES = ["any", "warn", "mute", "unmute", "kick", "ban", "unban", "quarantine", "unquarantine"] as const;
type CaseType = (typeof CASE_TYPES)[number];

const listCases = readTool<{ member: string; type: CaseType; limit: number }>({
  name: "list_cases",
  group: "lookup",
  description:
    'List ZARU moderation cases (warns, timeouts, kicks, bans, quarantines) with number, member, moderator, reason and date, newest first. Use it for "why was X warned" or one member\'s history.',
  inputSchema: toolSchema({
    member: p.str('A member, or the id of someone who has left; "" = everyone'),
    type: p.str("One kind of case (mute = timeout); any = all", CASE_TYPES),
    limit: p.int("How many cases (1-25)"),
  }),
  input: z.object({ member: z.string().max(200), type: lowerEnum(CASE_TYPES), limit: z.number().int().min(1).max(25) }).strict(),
  modes: STAFF_ONLY,
  minRank: "mod",
  askerPerms: [],
  botPerms: [],
  commands: commandFamily("zaru"),
  async run(input, ctx) {
    const member = await resolvePerson(ctx, input.member);
    const guildId = ctx.guild.id;
    const stored = await ctx.client.db
      .select()
      .from(modCases)
      .where(and(eq(modCases.guildId, guildId), member ? eq(modCases.targetId, member) : undefined, input.type === "any" ? undefined : eq(modCases.type, input.type)))
      .orderBy(desc(modCases.caseNumber))
      .limit(input.limit + 1);
    const rows = ofGuild(ctx, stored)
      .filter((row) => (!member || row.targetId === member) && (input.type === "any" || row.type === input.type))
      .sort((a, b) => b.caseNumber - a.caseNumber);
    const shown = rows.slice(0, input.limit);
    const more = rows.length > shown.length;
    return found({
      summary: shown.length
        ? `${count(shown.length, "case")}${member ? ` about <@${member}>` : ""}, newest first${more ? "; there are older ones" : ""}. Reasons are what a moderator, a filter or another bot wrote.`
        : `No case${input.type === "any" ? "" : ` of that kind`}${member ? ` about <@${member}>` : ""} is on record.`,
      data: {
        more,
        cases: shown.map((row) =>
          lean({
            number: row.caseNumber,
            type: row.type,
            member: `<@${row.targetId}>`,
            by: `<@${row.moderatorId}>`,
            at: iso(row.createdAt),
            minutes: row.durationMs ? Math.round(row.durationMs / 60_000) : undefined,
            active: row.active,
            voided: warnState(row) === "voided" || undefined,
            doneByHand: row.source === "audit" || undefined,
          }),
        ),
      },
      untrusted: [
        ...blocksOf("case", shown.map((row) => `case ${row.caseNumber}: ${flat(row.reason, 300)}${row.evidence ? ` (evidence: ${flat(row.evidence, 300)})` : ""}`)),
        ...peopleBlock(ctx, cachedMembers(ctx, shown.flatMap((row) => [row.targetId, row.moderatorId]))),
      ],
    });
  },
});

// ───────────────────────────────────────────────────────────── recent_actions

const SCOPES = ["mine", "here", "server"] as const;
type Scope = (typeof SCOPES)[number];
const MAX_ACTIONS = 25;
/** how many of the newest rows are looked at, and how far back a scan goes when most of them don't belong in the answer */
const ACTION_SCAN = 100;
const ACTION_SCAN_MAX = 1_600;
const CHANNEL_IDS = /<#(\d{17,20})>/g;
/** a member's own reminders and notes change nothing here and are nobody else's business, staff included */
const PERSONAL: ReadonlySet<string> = new Set(["my_reminders", "my_memory"]);

/**
 * A ledger summary without the words that were typed for the action: what was done and to what. A reason, a new name
 * or a topic may be someone else's text, and here it would read as ZARU's own. The tools quote names with quoted(),
 * but this doesn't count on it: everything from the first quote mark to the last one goes.
 */
function withoutTyped(summary: string): string {
  return (
    summary
      .replace(/[\s,;(:-]*\b(?:reason|because)\b[\s\S]*$/i, "")
      .replace(/"[\s\S]*$/, (tail) => {
        const cutOff = /(?:…|\.{3})$/.test(tail) || (tail.match(/"/g)?.length ?? 0) % 2 === 1;
        return `"…"${cutOff ? "" : tail.slice(tail.lastIndexOf('"') + 1)}`;
      })
      // names a summary may carry without quotes: a channel an earlier step makes, a tag, an emoji
      .replace(/(?<!<)#[\s\S]*? \(made by an earlier step\)/g, "a new channel")
      .replace(/\bthe tag \S+/g, "a tag")
      .replace(/(?:\bthe emoji )?<a?:\w+:(\d+)>/g, "emoji $1")
      .replace(/\bthe emoji :\w+:/g, "an emoji")
      .trim() || "(no summary)"
  );
}

/** the newest actions that belong in the answer. Rows that don't (see `keep`) never push the ones that do out of it */
async function newestActions(ctx: ToolContext, filter: { requesterId?: string; channelId?: string; sinceHours: number }, keep: (row: ActionRow) => boolean): Promise<{ rows: ActionRow[]; mayBeMore: boolean }> {
  for (let limit = ACTION_SCAN; ; limit *= 4) {
    const scanned = await ctx.store.actions.recent(ctx.guild.id, { ...filter, limit });
    const rows = scanned.filter(keep);
    const mayBeMore = scanned.length >= limit;
    if (!mayBeMore || rows.length >= ACTION_SCAN || limit >= ACTION_SCAN_MAX) return { rows, mayBeMore };
  }
}

function undoWord(row: ActionRow): JsonObject {
  if (row.undoState === "available" && row.undoExpiresAt && row.undoExpiresAt.getTime() > Date.now()) {
    // an Undo that didn't work is offered again, and only its note says that someone tried
    return { undo: "possible", undoUntil: iso(row.undoExpiresAt)!, ...(row.undoNote ? { lastUndoTry: "failed" } : {}) };
  }
  if (row.undoState === "done") return { undo: "already undone" };
  if (row.undoState === "running") return { undo: "being undone" };
  if (row.undoState === "available" || row.undoState === "expired") return { undo: "too late" };
  return { undo: row.undoState === "failed" ? "tried and failed" : "not possible" };
}

/**
 * Whether the asker's own words in a row may be shown as they are: the turn they asked in read nobody else's text. An
 * unknown or unfinished turn counts as one that did, except the one that is running now
 */
function ownWords(ctx: ToolContext): (row: ActionRow) => Promise<boolean> {
  const clean = new Map<string, Promise<boolean>>();
  return (row) => {
    if (row.requesterId !== ctx.member.id || !row.turnId) return Promise.resolve(false);
    if (row.turnId === ctx.turnId) return Promise.resolve(true);
    let known = clean.get(row.turnId);
    if (!known) {
      known = optional(ctx, "the turn of an action", ctx.store.turns.get(ctx.guild.id, row.turnId), null).then((turn) => turn?.tainted === false);
      clean.set(row.turnId, known);
    }
    return known;
  };
}

const recentActions = readTool<{ scope: Scope; hours: number; requester: string }>({
  name: "recent_actions",
  group: "lookup",
  description:
    'What ZARU\'s AI changed: each action with who asked, who approved, the result and whether it can still be undone. Scope mine (the asker\'s), here (this channel) or server; requester narrows it to one person\'s requests ("what did @x ask you to do today?"). Use it for "what did you change today" and before undo_recent.',
  inputSchema: toolSchema({
    scope: p.str("mine = what the asker asked for; here = asked for in this channel; server = everything", SCOPES),
    hours: p.int("How many hours back (1-168)"),
    requester: p.str('"" = anyone; else only what this person asked for'),
  }),
  input: z.object({ scope: lowerEnum(SCOPES), hours: z.number().int().min(1).max(168), requester: z.string().max(200) }).strict(),
  modes: STAFF_ONLY,
  minRank: "mod",
  askerPerms: [],
  botPerms: [],
  commands: commandFamily("zaru"),
  async run(input, ctx) {
    const named = await resolvePerson(ctx, input.requester);
    if (input.scope === "mine" && named && named !== ctx.member.id) throw new ToolRefusal("invalid", 'Scope "mine" is only what you asked for; use scope here or server with a requester.');
    const requesterId = input.scope === "mine" ? ctx.member.id : named;
    const { rows, mayBeMore } = await newestActions(
      ctx,
      { ...(requesterId ? { requesterId } : {}), ...(input.scope === "here" ? { channelId: ctx.channel.id } : {}), sinceHours: input.hours },
      (row) =>
        row.guildId === ctx.guild.id &&
        row.status !== "running" &&
        (row.requesterId === ctx.member.id || !PERSONAL.has(row.tool)) &&
        (!requesterId || row.requesterId === requesterId) &&
        (input.scope !== "here" || row.channelId === ctx.channel.id),
    );

    const places = new Places(ctx);
    const find = placeFinder(ctx, MAX_LOOKUPS);
    const everything = seesEverything(ctx);
    const channels = ctx.guild.channels.cache;
    const mayQuote = ownWords(ctx);
    const shown: JsonObject[] = [];
    let total = 0;
    let notShown = 0;
    for (const row of rows) {
      const own = row.requesterId === ctx.member.id;
      const mentioned = [...(own ? row.summary : withoutTyped(row.summary)).matchAll(CHANNEL_IDS)].map((match) => match[1]!);
      // a place that isn't cached is gone or an archived thread: someone else's action on it isn't shown unless it proves open
      const ids = new Set([...mentioned.filter((id) => channels.has(id) || !own), ...[...row.targetIds, ...row.progressIds, ...row.createdIds].filter((id) => channels.has(id))]);
      const open: GuildBasedChannel[] = [];
      for (const id of ids) {
        const channel = await find(id);
        if (channel) open.push(channel);
      }
      if (!everything && open.length < ids.size) {
        notShown++;
        continue;
      }
      total++;
      if (shown.length >= MAX_ACTIONS) continue;
      const whole = await mayQuote(row);
      const summary = whole ? row.summary : withoutTyped(row.summary);
      // what it made, as mentions: the typed names of someone else's channels and roles are left out above
      const made = row.createdIds.slice(0, 5).flatMap((id) => (open.some((channel) => channel.id === id) ? [`<#${id}>`] : ctx.guild.roles.cache.has(id) ? [`<@&${id}>`] : []));
      for (const channel of open) if (summary.includes(channel.id) || made.includes(`<#${channel.id}>`)) places.add(channel);
      const askedIn = await find(row.channelId);
      if (askedIn) places.add(askedIn);
      shown.push(
        lean({
          id: row.id,
          at: iso(row.createdAt),
          tool: row.tool,
          did: flat(summary, 300),
          made: made.length ? made : undefined,
          status: row.status === "undo" ? "an undo" : row.status,
          by: `<@${row.requesterId}>`,
          approvedBy: row.approverId ? `<@${row.approverId}>` : undefined,
          in: askedIn ? `<#${askedIn.id}>` : undefined,
          undoes: row.undoesActionId ?? undefined,
          error: own && row.error ? flat(whole ? row.error : withoutTyped(row.error), 200) : undefined,
          // a step that stopped part-way did some of it, and may have kept an Undo for that
          doneBeforeItStopped: (row.status === "failed" && row.progressIds.length) || undefined,
          ...(row.status === "done" || (row.status === "failed" && row.undoState !== "none") ? undoWord(row) : {}),
        }),
      );
    }
    // no names block: names would taint the turn, and an undo right after this would then wait for a card
    return found({
      summary: `${count(total, "action")} by ZARU's AI in the last ${count(input.hours, "hour")}${requesterId ? ` that <@${requesterId}> asked for` : ""}${input.scope === "here" ? ` in <#${ctx.channel.id}>` : ""}, newest first${total > shown.length ? `; the ${shown.length} newest are listed` : ""}.${mayBeMore ? " There may be more." : ""}${notShown ? ` ${notShown} more are about ${NOT_SHOWN}.` : ""}`,
      data: { total, ...(notShown ? { notShown } : {}), actions: shown },
      places,
    });
  },
});

export const MODERATION_READS: readonly AnyAgentTool[] = [auditLog, listCases, recentActions];
