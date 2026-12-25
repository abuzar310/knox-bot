// Member lookups (design.md §2.1): member_info, list_members and my_status. People are ids here; every name, nickname
// and case reason goes into an untrusted block, and only the asker's own record is ever shown to a member.
import type { GuildMember } from "discord.js";
import { and, count as countRows, eq, gt, gte, max } from "drizzle-orm";
import { z } from "zod";
import { inviteJoins, memberDailyMessages, memberProfiles, quarantineConfig, quarantines, reminders, tempRoles } from "@knox/db";
import { getUserHistory } from "../../../../modules/moderation/lib/cases.js";
import { xpForLevel } from "../../../profiles.js";
import { dayKeyAgo } from "../../../stats.js";
import { wealthRank } from "../../../xp.js";
import { aiReadSlot, fetchAllMembers } from "../../batch.js";
import { ToolRefusal } from "../../errors.js";
import { agentRankOf, commandFamily, contextConfig, isStaffMember } from "../../gate.js";
import { lowerEnum, p, readTool, toolSchema } from "../../registry.js";
import { resolveMember, resolveRole, resolveUser } from "../../resolve.js";
import type { AnyAgentTool, JsonObject, ToolContext, UntrustedText } from "../../types.js";
import {
  BOTH_MODES,
  DAY_MS,
  NameLines,
  Places,
  SNOWFLAKE,
  STAFF_ONLY,
  blocksOf,
  cachedMembers,
  count,
  daysSince,
  discordRead,
  flat,
  found,
  iso,
  lean,
  madeAt,
  mayOpen,
  nameField,
  nameLabel,
  ofGuild,
  optional,
  peopleBlock,
  placeFinder,
  placeNames,
  shortStamp,
  staffTurn,
  stamp,
  tryDiscordRead,
  userLine,
  warnState,
  timeOf,
} from "./common.js";
import { lastActiveDays } from "./server.js";

const TOP_ROLES = 10;
const RECENT_CASES = 5;
const OWN_CASES = 10;
const HISTORY = 100;
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

type ProfileRow = typeof memberProfiles.$inferSelect;

/** a member's stored profile, or null: looking someone up never creates a row for them */
async function profileOf(ctx: ToolContext, userId: string): Promise<ProfileRow | null> {
  const rows = await optional(ctx, "the profile", ctx.client.db.select().from(memberProfiles).where(and(eq(memberProfiles.guildId, ctx.guild.id), eq(memberProfiles.userId, userId))).limit(1), []);
  return ofGuild(ctx, rows).find((row) => row.userId === userId) ?? null;
}

function birthdayOf(profile: ProfileRow | null): string | undefined {
  const month = MONTHS[(profile?.birthdayMonth ?? 0) - 1];
  return month && profile?.birthdayDay ? `${profile.birthdayDay} ${month}` : undefined;
}

/** what everyone may know about a member */
function publicCard(ctx: ToolContext, member: GuildMember, profile: ProfileRow | null): JsonObject {
  const roles = [...member.roles.cache.values()].filter((role) => role.id !== ctx.guild.id).sort((a, b) => b.position - a.position);
  const { levelsEnabled } = ctx.settings.features;
  return lean({
    who: `<@${member.id}>`,
    bot: member.user.bot || undefined,
    guildOwner: member.id === ctx.guild.ownerId || undefined,
    joined: member.joinedTimestamp ? stamp(member.joinedTimestamp) : undefined,
    daysHere: member.joinedTimestamp ? daysSince(member.joinedTimestamp) : undefined,
    accountMade: stamp(member.user.createdTimestamp),
    accountDays: daysSince(member.user.createdTimestamp),
    topRoles: roles.slice(0, TOP_ROLES).map((role) => ({ id: role.id, name: nameLabel(role.name) })),
    moreRoles: roles.length > TOP_ROLES ? roles.length - TOP_ROLES : undefined,
    boostingSince: timeOf(member.premiumSinceTimestamp),
    level: levelsEnabled ? (profile?.level ?? 0) : undefined,
    rep: profile?.rep ?? 0,
    birthday: birthdayOf(profile),
  });
}

/** what staff see besides, and the texts that go with it */
async function staffCard(ctx: ToolContext, userId: string, member: GuildMember | null, places: Places, lines: NameLines): Promise<{ card: JsonObject; reasons: string[]; names: string[]; people: string[] }> {
  const db = ctx.client.db;
  const guildId = ctx.guild.id;
  const [history, held, temporary, joins, active] = await Promise.all([
    optional(ctx, "the cases", getUserHistory(db, guildId, userId, HISTORY), []),
    optional(ctx, "the quarantine", db.select().from(quarantines).where(and(eq(quarantines.guildId, guildId), eq(quarantines.userId, userId))), []),
    optional(ctx, "temporary roles", db.select().from(tempRoles).where(and(eq(tempRoles.guildId, guildId), eq(tempRoles.userId, userId))), []),
    optional(ctx, "who invited them", db.select().from(inviteJoins).where(and(eq(inviteJoins.guildId, guildId), eq(inviteJoins.memberId, userId))), []),
    lastActiveDays(ctx, [userId]),
  ]);
  const cases = ofGuild(ctx, history)
    .filter((row) => row.targetId === userId)
    .sort((a, b) => b.caseNumber - a.caseNumber);
  const warns = cases.filter((row) => warnState(row) === "counts");
  const inState = (state: "voided" | "noted") => cases.filter((row) => warnState(row) === state).length || undefined;
  const since = Date.now() - ctx.settings.moderation.warnWindowDays * DAY_MS;
  const recent = cases.slice(0, RECENT_CASES);
  const quarantine = ofGuild(ctx, held).find((row) => row.userId === userId);
  const roles = ofGuild(ctx, temporary).filter((row) => row.userId === userId);
  const join = ofGuild(ctx, joins).find((row) => row.memberId === userId);
  const until = member?.communicationDisabledUntilTimestamp;
  const names: string[] = [];
  if (member?.nickname) names.push(`nickname of <@${userId}>: ${flat(member.nickname, 64)}`);

  // the voice room is only named when the asker could see them in it
  const room = member?.voice.channel ?? null;
  const inRoom = room && (await mayOpen(ctx, room)) ? room : null;
  if (inRoom) places.add(inRoom);
  const people = [...recent.map((row) => row.moderatorId), ...roles.map((row) => row.grantedBy)];
  const inviter = join?.inviterId && SNOWFLAKE.test(join.inviterId) ? join.inviterId : null;
  if (inviter) people.push(inviter);
  return {
    names,
    people,
    reasons: [
      ...recent.map((row) => `case ${row.caseNumber}: ${flat(row.reason, 300)}${row.evidence ? ` (evidence: ${flat(row.evidence, 200)})` : ""}`),
      ...roles.filter((row) => row.reason).map((row) => `temporary role <@&${row.roleId}>: ${flat(row.reason, 200)}`),
    ],
    card: lean({
      zaruRank: member ? agentRankOf(member, contextConfig(ctx)?.rows ?? []) : undefined,
      hasNickname: member?.nickname ? true : undefined,
      timedOutUntil: until && until > Date.now() ? timeOf(until) : undefined,
      notPastScreening: member?.pending || undefined,
      voice: inRoom ? lean({ channel: { id: inRoom.id, ...nameField(lines, inRoom) }, mutedByStaff: member?.voice.serverMute || undefined, deafenedByStaff: member?.voice.serverDeaf || undefined }) : undefined,
      warnings: warns.length,
      warningsThatCount: warns.filter((row) => row.createdAt.getTime() >= since).length,
      voidedWarnings: inState("voided"),
      filterWarnings: inState("noted"),
      cases: cases.length,
      casesMayBeMore: cases.length >= HISTORY || undefined,
      recentCases: recent.map((row) => lean({ number: row.caseNumber, type: row.type, at: timeOf(row.createdAt), by: `<@${row.moderatorId}>`, minutes: row.durationMs ? Math.round(row.durationMs / 60_000) : undefined, active: row.active, voided: warnState(row) === "voided" || undefined })),
      quarantined: quarantine ? lean({ since: timeOf(quarantine.createdAt), until: timeOf(quarantine.until), case: quarantine.caseNumber }) : undefined,
      temporaryRoles: roles.length ? roles.map((row) => lean({ id: row.id, role: `<@&${row.roleId}>`, until: timeOf(row.expiresAt), by: `<@${row.grantedBy}>` })) : undefined,
      lastActiveDay: active.get(userId) ?? "not in the last 90 days",
      invitedBy: inviter ? `<@${inviter}>` : join?.inviterId === "vanity" ? "the server's vanity link" : undefined,
      inviteCode: join?.code ?? undefined,
    }),
  };
}

const memberInfo = readTool<{ member: string }>({
  name: "member_info",
  group: "lookup",
  description:
    "Look up one member. Everyone gets the public card: name, when they joined, account age, top roles, booster status, level, rep and birthday if set. Staff also get nickname, timeout, voice state, recent cases, warn count, quarantine and temporary roles, last active day and who invited them. Use list_members to find people by a filter.",
  inputSchema: toolSchema({ member: p.str('A member: a mention, an id, @username or name. "" = the asker') }),
  input: z.object({ member: z.string().max(200) }).strict(),
  modes: BOTH_MODES,
  minRank: "member",
  askerPerms: [],
  botPerms: [],
  async run(input, ctx) {
    const staff = staffTurn(ctx);
    const raw = input.member.trim();
    let member: GuildMember | null;
    let outsider: { id: string; createdAt: Date } | null = null;
    if (!raw || /^(me|myself)$/i.test(raw)) {
      member = ctx.member;
    } else if (staff && (SNOWFLAKE.test(raw) || /^<@!?\d+>$/.test(raw))) {
      // staff also ask about people who have left or were banned
      await aiReadSlot(ctx.signal);
      const user = await resolveUser(ctx, raw);
      member = user.member;
      if (!member) outsider = { id: user.id, createdAt: user.createdAt };
    } else {
      member = await resolveMember(ctx, raw, { exact: false, allowSelf: true });
    }
    const userId = member?.id ?? outsider!.id;
    const profile = await profileOf(ctx, userId);
    const card = member ? publicCard(ctx, member, profile) : lean({ who: `<@${userId}>`, onThisServer: false, accountMade: timeOf(outsider!.createdAt), accountDays: daysSince(outsider!.createdAt.getTime()), level: profile?.level, rep: profile?.rep });
    const places = new Places(ctx);
    const untrusted: UntrustedText[] = [];
    if (!staff) {
      return found({ summary: `<@${userId}>'s public card.`, data: card, untrusted: member ? peopleBlock(ctx, [member]) : [], places, open: true });
    }
    const lines = new NameLines(await placeNames(ctx));
    const extra = await staffCard(ctx, userId, member, places, lines);
    if (member) untrusted.push(...peopleBlock(ctx, [member, ...cachedMembers(ctx, extra.people)]));
    else {
      const user = ctx.client.users.cache.get(userId);
      if (user) untrusted.push({ source: "names", text: userLine(user) });
    }
    return found({
      summary: `<@${userId}>${member ? "" : " isn't on this server (any more)"}: the public card and the staff fields.`,
      data: { ...card, staffOnly: extra.card },
      untrusted: [...untrusted, ...blocksOf("names", extra.names), ...lines.blocks(), ...blocksOf("case", extra.reasons)],
      places,
      staffOnly: true,
    });
  },
});

// ───────────────────────────────────────────────────────────── list_members

const FILTERS = [
  "joined_within_days",
  "account_younger_than_days",
  "no_avatar",
  "timed_out",
  "boosters",
  "bots",
  "no_roles",
  "has_role",
  "in_voice",
  "name_contains",
  "active_within_days",
] as const;
type Filter = (typeof FILTERS)[number];

function daysValue(value: string, max: number): number {
  const days = Number(/^\s*(\d{1,4})\s*(?:d|days?)?\s*$/i.exec(value)?.[1] ?? NaN);
  if (!Number.isInteger(days) || days < 1 || days > max) throw new ToolRefusal("invalid", `Give a number of days from 1 to ${max} in value.`);
  return days;
}

/** the test each filter runs on a member, and a line saying what it looked for */
async function filterOf(ctx: ToolContext, filter: Filter, value: string): Promise<{ test: (member: GuildMember) => boolean; means: string }> {
  const now = Date.now();
  switch (filter) {
    case "joined_within_days": {
      const days = daysValue(value, 3650);
      return { test: (m) => (m.joinedTimestamp ?? 0) >= now - days * DAY_MS, means: `joined in the last ${count(days, "day")}` };
    }
    case "account_younger_than_days": {
      const days = daysValue(value, 3650);
      return { test: (m) => madeAt(m.id) > now - days * DAY_MS, means: `have an account younger than ${count(days, "day")}` };
    }
    case "no_avatar":
      return { test: (m) => !m.user.avatar && !m.avatar, means: "have no avatar" };
    case "timed_out":
      return { test: (m) => (m.communicationDisabledUntilTimestamp ?? 0) > now, means: "are timed out now" };
    case "boosters":
      return { test: (m) => !!m.premiumSinceTimestamp, means: "boost this server" };
    case "bots":
      return { test: (m) => m.user.bot, means: "are bots" };
    case "no_roles":
      return { test: (m) => m.roles.cache.size <= 1, means: "have no role" };
    case "has_role": {
      const role = resolveRole(ctx, value, { exact: true });
      return { test: (m) => m.roles.cache.has(role.id), means: `have <@&${role.id}>` };
    }
    case "in_voice": {
      // a room the asker can't open doesn't count: they'd learn who is in it
      const open = new Set<string>();
      const find = placeFinder(ctx);
      for (const id of new Set([...ctx.guild.voiceStates.cache.values()].map((state) => state.channelId))) if (id && (await find(id))) open.add(id);
      return { test: (m) => !!m.voice.channelId && open.has(m.voice.channelId), means: "are in a voice room the asker can see" };
    }
    case "name_contains": {
      const want = flat(value, 64).toLowerCase();
      if (want.length < 2) throw new ToolRefusal("invalid", "Give at least two characters of the name in value.");
      const names = (m: GuildMember) => [m.nickname, m.user.globalName, m.user.username].some((name) => name && flat(name, 64).toLowerCase().includes(want));
      return { test: names, means: "have that in a name" };
    }
    case "active_within_days": {
      const days = daysValue(value, 90);
      const since = dayKeyAgo(days - 1);
      const rows = await ctx.client.db
        .select({ guildId: memberDailyMessages.guildId, userId: memberDailyMessages.userId, day: max(memberDailyMessages.day) })
        .from(memberDailyMessages)
        .where(and(eq(memberDailyMessages.guildId, ctx.guild.id), gte(memberDailyMessages.day, since)))
        .groupBy(memberDailyMessages.guildId, memberDailyMessages.userId);
      const active = new Set(ofGuild(ctx, rows).filter((row) => (row.day ?? "") >= since).map((row) => row.userId));
      return { test: (m) => active.has(m.id), means: `wrote something in the last ${count(days, "day")}` };
    }
  }
}

const listMembers = readTool<{ filter: Filter; value: string; limit: number }>({
  name: "list_members",
  group: "lookup",
  description:
    "Find members by one filter and get the count plus up to 100 of them (id, name, joined, account age). Filters: joined_within_days, account_younger_than_days, no_avatar, timed_out, boosters, bots, no_roles, has_role, in_voice, name_contains, active_within_days. Use it before mass actions to see who would be affected.",
  inputSchema: toolSchema({
    filter: p.str("The one filter to use", FILTERS),
    value: p.str('For the filter: a number of days, a role, or part of a name. "" when it needs none'),
    limit: p.int("How many to list (1-100); the count is always complete"),
  }),
  input: z.object({ filter: lowerEnum(FILTERS), value: z.string().max(200), limit: z.number().int().min(1).max(100) }).strict(),
  modes: STAFF_ONLY,
  minRank: "mod",
  askerPerms: [],
  botPerms: [],
  commands: commandFamily("zaru"),
  status: () => "Going through the members…",
  async run(input, ctx) {
    const filter = await filterOf(ctx, input.filter, input.value);
    await discordRead(ctx, "the member list", () => fetchAllMembers(ctx.guild));
    // the list is asked for once a minute at most; the cache it fills also knows who joined or left since
    const everyone = ctx.guild.members.cache;
    const hits = [...everyone.values()].filter(filter.test).sort((a, b) => (b.joinedTimestamp ?? 0) - (a.joinedTimestamp ?? 0) || (a.id < b.id ? -1 : 1));
    const shown = hits.slice(0, input.limit);
    const short = everyone.size < ctx.guild.memberCount;
    const places = new Places(ctx);
    const rows = shown.map((member) => {
      const room = input.filter === "in_voice" ? member.voice.channel : null;
      if (room) places.add(room);
      const until = input.filter === "timed_out" ? member.communicationDisabledUntilTimestamp : null;
      const accountDays = daysSince(madeAt(member.id));
      // each time as a code for the answer, and as ISO to count calendar days with
      return lean({
        who: `<@${member.id}>`,
        joined: member.joinedTimestamp ? shortStamp(member.joinedTimestamp) : undefined,
        joinedIso: iso(member.joinedTimestamp),
        ...(accountDays < 365 ? { accountDays } : { accountYears: Math.floor(accountDays / 365) }),
        bot: member.user.bot || undefined,
        in: room ? `<#${room.id}>` : undefined,
        timedOutUntil: until ? shortStamp(until) : undefined,
        timedOutUntilIso: iso(until),
      });
    });
    const bots = hits.filter((member) => member.user.bot).length;
    return found({
      summary: `${count(hits.length, "member")} ${filter.means}${bots && input.filter !== "bots" ? ` (${count(bots, "bot")} among them)` : ""}${hits.length > shown.length ? `; the ${shown.length} who joined last are listed` : ""}.${short ? ` Only ${everyone.size} of ${ctx.guild.memberCount} members were loaded, so the real number may be higher.` : ""}`,
      data: { filter: input.filter, total: hits.length, bots, members: rows, more: hits.length - shown.length, ...(short ? { incomplete: true } : {}) },
      untrusted: peopleBlock(ctx, shown),
      places,
    });
  },
});

// ───────────────────────────────────────────────────────────── my_status

/** what a reason may hold besides words: mentions and links that name nobody, then people as mentions or bare ids */
const IDS_IN_TEXT = /<#\d+>|<@&\d+>|<a?:\w+:\d+>|\/channels\/\d+(?:\/\d+){0,2}|<@!?(\d{17,20})>|(?<!\d)(\d{17,20})(?!\d)/g;

/** the names a reason could use for whoever handled these cases, and the usernames of the staff who are here; longest first */
async function moderatorNames(ctx: ToolContext, moderatorIds: ReadonlySet<string>): Promise<string[]> {
  const names = new Set<string>();
  const add = (...list: Array<string | null | undefined>) => list.forEach((name) => name && names.add(flat(name, 64)));
  for (const id of moderatorIds) {
    // ZARU's own cases name nobody
    if (id === ctx.me.id || id === ctx.member.id) continue;
    const member = ctx.guild.members.cache.get(id);
    // someone who has left is still named by the default reason of their cases
    const user = member?.user ?? ctx.client.users.cache.get(id) ?? (await tryDiscordRead(ctx, "who handled a case", () => ctx.client.users.fetch(id)));
    add(member?.nickname, user?.globalName, user?.username);
  }
  const rows = contextConfig(ctx)?.rows ?? [];
  for (const member of ctx.guild.members.cache.values()) if (!member.user.bot && member.id !== ctx.member.id && isStaffMember(member, rows)) add(member.user.username);
  return [...names].filter((name) => name.length > 1).sort((a, b) => b.length - a.length);
}

/** a case reason for the member it is about: whoever handled it, or was named in it, stays out of it */
function withoutModerators(ctx: ToolContext, reason: string, moderatorIds: ReadonlySet<string>, names: readonly string[]): string {
  let text = flat(reason, 1_000)
    // undoing a warn writes who did it in front
    .replace(/\[void by\b[^\]]*\]\s*/gi, "")
    // a case that was given no reason says who asked for it instead ("Name#1234" is how older ones are written)
    .replace(/\basked by\s+(?:[^():;,|]{1,40}#\d{4}\b|[^\s():;,|]+)/gi, "asked by a moderator")
    .replace(IDS_IN_TEXT, (whole: string, mention?: string, bare?: string) => {
      const id = mention ?? bare;
      return !id || id === ctx.member.id ? whole : moderatorIds.has(id) ? "a moderator" : "someone";
    });
  for (const name of names) {
    // a two-letter name is also a word: only as it is written
    text = text.replace(new RegExp(`(?<![\\p{L}\\p{N}_])@?${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:#\\d{1,4})?(?![\\p{L}\\p{N}_])`, name.length < 3 ? "gu" : "giu"), "a moderator");
  }
  return flat(text, 300) || "(no reason given)";
}

const myStatus = readTool<Record<string, never>>({
  name: "my_status",
  group: "lookup",
  description:
    "The asker's own numbers: level, XP and leaderboard position, wallet and bank, rep, birthday, reminders, AFK and timeout status. Only in a private reply: their warning count, their own recent cases (number, type, date and reason) and where to appeal. Never anyone else's record.",
  inputSchema: toolSchema({}),
  input: z.object({}).strict(),
  modes: BOTH_MODES,
  minRank: "member",
  askerPerms: [],
  botPerms: [],
  async run(_input, ctx) {
    const db = ctx.client.db;
    const guildId = ctx.guild.id;
    const me = ctx.member.id;
    const { levelsEnabled, economyEnabled, currencyName } = ctx.settings.features;
    const profile = await profileOf(ctx, me);
    const [ahead, wealth, waiting] = await Promise.all([
      profile && levelsEnabled
        ? optional(ctx, "the leaderboard place", db.select({ n: countRows() }).from(memberProfiles).where(and(eq(memberProfiles.guildId, guildId), gt(memberProfiles.xp, profile.xp))), null)
        : Promise.resolve(null),
      profile && economyEnabled ? optional(ctx, "the wealth place", wealthRank(db, guildId, me), null) : Promise.resolve(null),
      optional(ctx, "the reminders", db.select().from(reminders).where(and(eq(reminders.guildId, guildId), eq(reminders.userId, me))), []),
    ]);
    const xp = profile?.xp ?? 0;
    const level = profile?.level ?? 0;
    const until = ctx.member.communicationDisabledUntilTimestamp;
    const data = lean({
      who: `<@${me}>`,
      level: levelsEnabled ? level : undefined,
      xp: levelsEnabled ? xp : undefined,
      xpToNextLevel: levelsEnabled ? Math.max(0, xpForLevel(level + 1) - xp) : undefined,
      leaderboardPlace: ahead ? Number(ahead[0]?.n ?? 0) + 1 : undefined,
      money: economyEnabled ? lean({ wallet: profile?.wallet ?? 0, bank: profile?.bank ?? 0, currency: flat(currencyName, 30), richestPlace: wealth ?? undefined }) : undefined,
      rep: profile?.rep ?? 0,
      birthday: birthdayOf(profile),
      reminders: ofGuild(ctx, waiting).filter((row) => row.userId === me).length,
      afk: ctx.client.afk.get(guildId)?.has(me) || (profile?.afkReason ?? null) !== null,
      timedOut: until && until > Date.now() ? `until ${stamp(until)}` : "no",
    });
    if (ctx.replyVisibility !== "private") {
      // the admin module has /ask
      const how = ctx.settings.moduleFlags.admin ? ": the asker sees theirs with /ask private:True" : "";
      return found({ summary: `Your numbers. Warnings, mutes and other cases with their reasons are only shown in private${how}.`, data, open: true });
    }

    const [history, configs] = await Promise.all([
      getUserHistory(db, guildId, me, HISTORY),
      optional(ctx, "the appeal channel", db.select().from(quarantineConfig).where(eq(quarantineConfig.guildId, guildId)), []),
    ]);
    const own = ofGuild(ctx, history)
      .filter((row) => row.targetId === me)
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || b.caseNumber - a.caseNumber);
    const shown = own.slice(0, OWN_CASES);
    const places = new Places(ctx);
    const appeal = await placeFinder(ctx)(ofGuild(ctx, configs)[0]?.appealChannelId);
    if (appeal) places.add(appeal);
    const warnings = own.filter((row) => warnState(row) === "counts").length;
    const handledBy = (rows: typeof own) => new Set(rows.map((row) => row.moderatorId).filter((id) => SNOWFLAKE.test(id)));
    const names = await moderatorNames(ctx, handledBy(shown));
    /** a warn that was taken back, or a filter's note, says so: neither counts towards an automatic punishment */
    const standing = (row: (typeof shown)[number]): JsonObject => (warnState(row) === "voided" ? { voided: true } : warnState(row) === "noted" ? { doesNotCount: true } : {});
    return found({
      summary: `Your numbers and your own record: ${count(warnings, "warning")} in force, ${count(own.length, "case")} in all${own.length > shown.length ? ` (the newest ${shown.length} are listed)` : ""}.${appeal ? ` Appeals go in <#${appeal.id}>.` : " To appeal, contact the staff (staff_list says how)."} This is a private reply.`,
      data: {
        ...data,
        record: {
          warnings,
          cases: shown.map((row) => ({ ...lean({ number: row.caseNumber, type: row.type, at: timeOf(row.createdAt), minutes: row.durationMs ? Math.round(row.durationMs / 60_000) : undefined }), ...standing(row) })),
          more: own.length - shown.length,
          appealChannelId: appeal?.id ?? null,
        },
      },
      untrusted: blocksOf("case", shown.map((row) => `case ${row.caseNumber}: ${withoutModerators(ctx, row.reason, handledBy(own), names)}`)),
      places,
    });
  },
});

export const MEMBER_READS: readonly AnyAgentTool[] = [memberInfo, listMembers, myStatus];
