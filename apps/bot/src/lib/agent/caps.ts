// Who gets an AI turn right now, and what it may still spend (design.md §3.2, §3.6): the new-member and raid rules,
// running turns, the channel's pace, the day's caps per member, staff member and server, and the budget. The caller
// must call release() when the turn has ended, however it ended.
import { PermissionFlagsBits, type Guild, type GuildMember } from "discord.js";
import type { GuildSettings } from "@knox/config";
import type { KnoxClient } from "../../client.js";
import { AI_LIMITS, makeAiBudget } from "../ai-reply-guard.js";
import { blockedFor, claudeOnlyBusy, claudePausedUntil, currentApiFlags } from "../claude.js";
import { soon } from "./context/soon.js";
import { agentCaps, guildAiPolicy, webEnabled, type AgentCaps } from "./flags.js";
import type { AgentMode, AgentStore, Asker } from "./types.js";

export type CapReason =
  | "member_daily"
  | "member_hourly"
  | "guild_daily"
  | "guild_usd"
  | "staff_daily"
  | "budget"
  | "paused"
  | "busy"
  | "new_member"
  | "raid"
  | "channel_rate";

export type CapDecision =
  | {
      ok: true;
      /** false: the web is off, or a cap on searches (or 80 % of the server's dollars) is reached */
      webSearch: boolean;
      /** web searches left in this server today; 0 when a cap holds them back; null when the web is switched off or Anthropic refused it */
      searchesLeft: number | null;
      /** one line worth saying under the answer (searches just ran out), at most once an hour per person */
      notice: string | null;
      release: () => void;
    }
  | {
      ok: false;
      reason: CapReason;
      /** what to answer; null: stay silent (a slash command, which must answer, uses capLine) */
      message: string | null;
      /** when it is worth asking again, ms since epoch */
      retryAt: number | null;
    };

const MINUTE = 60_000;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** this many refused answers in an hour rest a member's AI for an hour */
const REFUSALS_PER_HOUR = 5;
/** answers and web search stop at this part of a server's own daily dollars */
const GUILD_USD_SOFT = 0.8;
/** /ai status goes without the line when the database is slow */
const LOOK_MS = 1_500;

// ───────────────────────────────────────────────────────────── what this process remembers

const running = { answer: new Map<string, number>(), agent: new Map<string, number>(), answers: 0 };
const channelAnswers = new Map<string, number[]>();
const refusals = new Map<string, number[]>();
const pausedUntil = new Map<string, number>();
/** who was told, and until when to say nothing more */
const told = new Map<string, number>();
let hourlyClock = 0;
let hourly = makeAiBudget(AI_LIMITS, () => hourlyClock);

export function resetCapsForTests(): void {
  for (const map of [running.answer, running.agent, channelAnswers, refusals, pausedUntil, told]) map.clear();
  running.answers = 0;
  hourly = makeAiBudget(AI_LIMITS, () => hourlyClock);
}

/** still to come; one further off than an hour (the longest it is ever set for) is from before the PC's clock was set back */
const ahead = (until: number | undefined, at: number): boolean => until !== undefined && until > at && until - at < HOUR + MINUTE;

/** drops what is over, so these maps stay as small as the last hour was busy */
function tidy(at: number): void {
  if (told.size > 500) for (const [key, until] of told) if (!ahead(until, at)) told.delete(key);
  if (channelAnswers.size > 200) for (const [key, times] of channelAnswers) if (!recent(times, at, MINUTE).length) channelAnswers.delete(key);
  if (refusals.size > 200) for (const [key, times] of refusals) if (!recent(times, at, HOUR).length) refusals.delete(key);
  if (pausedUntil.size > 200) for (const [key, until] of pausedUntil) if (!ahead(until, at)) pausedUntil.delete(key);
}

const recent = (times: readonly number[] | undefined, at: number, window: number): number[] => (times ?? []).filter((t) => t <= at && at - t < window);

/**
 * Claude declined a member's question. Five in an hour rest that member's AI for an hour; true exactly when this one
 * did, so the caller can tell the staff once.
 */
export function noteRefusedAnswer(guildId: string, userId: string, now: number = Date.now()): boolean {
  tidy(now);
  const key = `${guildId}:${userId}`;
  const times = [...recent(refusals.get(key), now, HOUR), now];
  if (times.length < REFUSALS_PER_HOUR) {
    refusals.set(key, times);
    return false;
  }
  refusals.delete(key);
  pausedUntil.set(key, now + HOUR);
  return true;
}

// ───────────────────────────────────────────────────────────── a server's own daily dollars

/** what rests at this cost of a day: answers a little before the rest */
function usedUpBy(guild: Guild, costUsd: number): Record<AgentMode, boolean> {
  const { dailyUsd } = guildAiPolicy(guild);
  return { answer: dailyUsd !== null && costUsd >= dailyUsd * GUILD_USD_SOFT, agent: dailyUsd !== null && costUsd >= dailyUsd };
}

/** until when this server's own limit holds each half back, for /ai status; null: it doesn't, or nobody can say */
export async function guildLimitUntil(store: AgentStore | undefined, guild: Guild, at = Date.now()): Promise<Record<AgentMode, number | null>> {
  const none = { answer: null, agent: null };
  if (!store || guildAiPolicy(guild).dailyUsd === null) return none;
  try {
    const usedUp = usedUpBy(guild, (await soon(store.turns.guildToday(guild.id), LOOK_MS)).costUsd);
    const midnight = nextUtcMidnight(at);
    return { answer: usedUp.answer ? midnight : null, agent: usedUp.agent ? midnight : null };
  } catch {
    return none;
  }
}

// ───────────────────────────────────────────────────────────── slots

/** takes one of the slots for running turns, or says there is none; release() may be called twice */
function takeSlot(guildId: string, mode: AgentMode, caps: AgentCaps): (() => void) | null {
  const perGuild = running[mode];
  const inGuild = perGuild.get(guildId) ?? 0;
  if (inGuild >= (mode === "agent" ? caps.agentTurnsPerGuild : caps.answersPerGuild)) return null;
  if (mode === "answer" && running.answers >= caps.answersPerHost) return null;
  perGuild.set(guildId, inGuild + 1);
  if (mode === "answer") running.answers++;
  let held = true;
  return () => {
    if (!held) return;
    held = false;
    const left = (perGuild.get(guildId) ?? 1) - 1;
    if (left > 0) perGuild.set(guildId, left);
    else perGuild.delete(guildId);
    if (mode === "answer") running.answers = Math.max(0, running.answers - 1);
  };
}

// ───────────────────────────────────────────────────────────── words

/** what a cap means, in one line; for a slash command, which always has to answer */
export function capLine(reason: CapReason, retryAt: number | null): string {
  const when = retryAt ? ` <t:${Math.ceil(retryAt / 1000)}:R>` : " later";
  switch (reason) {
    case "member_daily":
      return `That's all the questions I can answer for you today. Ask me again${when}.`;
    case "member_hourly":
      return `That's a lot of questions for one hour. Ask me again${when}.`;
    case "guild_daily":
    case "guild_usd":
      return `I've answered as much as I can in this server today. I'm back${when}.`;
    case "staff_daily":
      return `That's all the requests I can take from you today. Ask me again${when}; the slash commands still work.`;
    case "budget":
      return retryAt ? `AI rests until <t:${Math.ceil(retryAt / 1000)}:t>: today's AI budget is used up.` : "Today's AI budget is used up.";
    case "paused":
      return `I'm taking a break from your questions. Ask me again${when}.`;
    case "busy":
      return "I'm busy with other questions right now. Ask me again in a moment.";
    case "new_member":
      return `I answer members who have been around a little longer. Ask me again${when}, or ask a mod.`;
    case "raid":
      return "I'm not answering questions while the server is locked down. Ask a mod if you need help.";
    case "channel_rate":
      return `This channel asks faster than I can answer. Try again${when}.`;
  }
}

/** these say nothing to a message: a raider learns nothing, and a busy channel gets no extra lines */
const SILENT: ReadonlySet<CapReason> = new Set(["new_member", "raid", "channel_rate"]);

/** true the first time in an hour for this person, or again once it is worth asking (retryAt) */
function tellOnce(key: string, at: number, retryAt: number | null = null): boolean {
  if (ahead(told.get(key), at)) return false;
  told.set(key, Math.min(at + HOUR, retryAt ?? Infinity));
  return true;
}

// ───────────────────────────────────────────────────────────── the check

const nextUtcMidnight = (at: number): number => (Math.floor(at / DAY) + 1) * DAY;
const isStaff = (asker: Asker): boolean => asker.rank === "mod" || asker.rank === "admin" || asker.rank === "owner";

/** a lockdown that somebody opened by hand in Discord stays on record: it counts while one of its channels is really closed */
function lockedDown(guild: Guild, channelIds: readonly string[]): boolean {
  return channelIds.some((id) => guild.channels.cache.get(id)?.permissionsFor(guild.roles.everyone)?.has(PermissionFlagsBits.SendMessages) === false);
}

/** too new here, or the server is under a raid: no answers for now, and until when; null for everyone else, staff included */
export function heldBack(member: GuildMember, asker: Asker, { moderation }: GuildSettings, at: number): { reason: "new_member" | "raid"; retryAt: number | null } | null {
  if (isStaff(asker)) return null;
  const caps = agentCaps();
  const from = Math.max((member.joinedTimestamp ?? 0) + caps.newMemberMinutes * MINUTE, member.user.createdTimestamp + caps.newAccountDays * DAY);
  if (from > at) return { reason: "new_member", retryAt: from };
  const raid = raidOn(member.guild, moderation, at);
  return raid && { reason: "raid", ...raid };
}

/** raid mode or a lockdown is on, whoever asks; retryAt: when it ends by itself */
export function raidOn(guild: Guild, moderation: GuildSettings["moderation"], at: number): { retryAt: number | null } | null {
  const raidEnds = moderation.raidModeUntil ? Date.parse(moderation.raidModeUntil) : NaN;
  // raid mode is switched off by a job: past its end it no longer counts, even before the job ran
  if (moderation.raidMode && !(raidEnds <= at)) return { retryAt: Number.isFinite(raidEnds) ? raidEnds : null };
  return lockedDown(guild, moderation.lockdownChannelIds) ? { retryAt: null } : null;
}

const channelIsFull = (channelId: string, at: number): number | null => {
  const lately = recent(channelAnswers.get(channelId), at, MINUTE);
  return lately.length >= agentCaps().channelAnswersPerMinute ? lately[0]! + MINUTE : null;
};

/**
 * For a help channel, which only knows after it has asked Claude whether it says anything: takes the places that
 * checkTurnCaps with countAnswer: false only looked at. A line without Claude takes the channel's alone. False: they are gone
 */
export function takeAnswerPlace(guildId: string, userId: string, channelId: string, kind: "answer" | "line", at: number = Date.now()): boolean {
  if (channelIsFull(channelId, at) !== null) return false;
  hourlyClock = at;
  if (kind === "answer" && !hourly.take(guildId, userId).ok) return false;
  channelAnswers.set(channelId, [...recent(channelAnswers.get(channelId), at, MINUTE), at]);
  return true;
}

/** caps, concurrency slots (release() when the turn ends) and the new-member / raid rules; DB counts only after the reply is deferred */
export async function checkTurnCaps(input: { store: AgentStore; guild: Guild; member: GuildMember; asker: Asker; mode: AgentMode; channelId: string; now?: Date; /** the places of the channel and the member are looked at, not taken, and nobody is told anything (takeAnswerPlace) */ countAnswer?: false }): Promise<CapDecision> {
  const { store, guild, member, asker, mode, channelId } = input;
  const at = input.now?.getTime() ?? Date.now();
  const caps = agentCaps();
  const who = `${guild.id}:${member.id}`;
  tidy(at);

  const no = (reason: CapReason, retryAt: number | null): CapDecision => {
    // staff asked for something to be done: they always hear why it wasn't
    const speak = mode === "agent" || (input.countAnswer !== false && !SILENT.has(reason) && tellOnce(`${who}:${reason}`, at, retryAt));
    return { ok: false, reason, message: speak ? capLine(reason, retryAt) : null, retryAt };
  };

  if (mode === "answer") {
    if (!isStaff(asker)) {
      const held = heldBack(member, asker, (await (guild.client as KnoxClient).guildConfig.get(guild.id)).settings, at);
      if (held) return no(held.reason, held.retryAt);
    }
    const rests = pausedUntil.get(who);
    if (ahead(rests, at)) return no("paused", rests!);
  }
  if (blockedFor(mode)) return no(claudeOnlyBusy(mode) ? "busy" : "budget", claudePausedUntil(mode));

  // taken before the first question to the database, so a burst can't slip past while the answers are on their way
  const release = takeSlot(guild.id, mode, caps);
  if (!release) return no("busy", at + 30_000);
  const refuse = (reason: CapReason, retryAt: number | null): CapDecision => {
    release();
    return no(reason, retryAt);
  };

  try {
    const [mine, server] = await Promise.all([store.turns.countToday(guild.id, member.id, mode), store.turns.guildToday(guild.id)]);
    const midnight = nextUtcMidnight(at);
    if (mode === "agent" ? mine.turns >= caps.staffDailyTurns : mine.turns >= caps.memberDailyAnswers) return refuse(mode === "agent" ? "staff_daily" : "member_daily", midnight);

    const usedUp = usedUpBy(guild, server.costUsd);
    const soft = usedUp.answer;
    if (usedUp[mode]) return refuse("guild_usd", midnight);

    if (mode === "answer" && input.countAnswer === false) {
      const full = channelIsFull(channelId, at);
      if (full !== null) return refuse("channel_rate", full);
      hourlyClock = at;
      const hour = hourly.look(guild.id, member.id);
      if (hour) return refuse(hour.why === "member" ? "member_hourly" : "guild_daily", hour.retryAt);
    } else if (mode === "answer") {
      // no await from here on: two answers can't both take the last place
      const lately = recent(channelAnswers.get(channelId), at, MINUTE);
      if (lately.length >= caps.channelAnswersPerMinute) {
        channelAnswers.set(channelId, lately);
        return refuse("channel_rate", lately[0]! + MINUTE);
      }
      hourlyClock = at;
      const hour = hourly.take(guild.id, member.id);
      if (!hour.ok) return refuse(hour.why === "member" ? "member_hourly" : "guild_daily", hour.retryAt);
      channelAnswers.set(channelId, [...lately, at]);
    }

    // off by AI_WEB, or refused by Anthropic for this organization: nothing to count, and nothing to promise
    if (!webEnabled() || !currentApiFlags(mode).web) return { ok: true, webSearch: false, searchesLeft: null, notice: null, release };
    const left = Math.max(0, caps.guildDailySearches - server.webSearches);
    const mineUsed = mode === "answer" && mine.searchTurns >= caps.memberDailySearchAnswers;
    const webSearch = left > 0 && !mineUsed && !soft;
    const notice = !webSearch && input.countAnswer !== false && tellOnce(`web:${who}`, at) ? "Web search is used up for today, so this may be out of date." : null;
    return { ok: true, webSearch, searchesLeft: webSearch ? left : 0, notice, release };
  } catch (err) {
    release();
    throw err;
  }
}
