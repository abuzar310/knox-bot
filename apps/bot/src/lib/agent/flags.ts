// The AI brain's switches and limits, read from the environment (design.md §1.1, §1.4, §4.6, Appendix B).
// index.ts and the entry points import this file statically to decide whether the agent runs at all, so it imports
// nothing from the agent runtime or the new database tables: only env parsing, the AI provider check and the
// existing home-server rule.
import { readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import type { Guild } from "discord.js";
import { aiProvider } from "../ai-moderation.js";
import { isHomeGuild } from "../assistant/owner-mod.js";
import { logger } from "../../logger.js";
import type { AgentMode, TurnLimits } from "./types.js";

type Env = Record<string, string | undefined>;

// ───────────────────────────────────────────────────────────── env parsing

const OFF_WORDS = new Set(["off", "false", "0", "no", "disabled", "disable", "legacy", "none"]);
const ON_WORDS = new Set(["on", "true", "1", "yes", "enabled", "enable", "all", "both"]);

/** a whole, non-negative number from the env, or the default when unset or unreadable */
function envNumber(env: Env, key: string, fallback: number, opts: { min?: number; max?: number; integer?: boolean } = {}): number {
  const raw = env[key]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value)) return fallback;
  if (opts.integer && !Number.isInteger(value)) return fallback;
  if (opts.min !== undefined && value < opts.min) return fallback;
  if (opts.max !== undefined && value > opts.max) return fallback;
  return value;
}

/** "on" / "off" style switches; anything unreadable keeps the default */
function envSwitch(env: Env, key: string, fallback: boolean): boolean {
  const raw = env[key]?.trim().toLowerCase();
  if (!raw) return fallback;
  if (OFF_WORDS.has(raw)) return false;
  if (ON_WORDS.has(raw)) return true;
  return fallback;
}

/** Discord ids from a comma, space or semicolon separated list; anything that isn't an id is dropped */
export function envIds(env: Env, key: string): string[] {
  const raw = env[key];
  if (!raw) return [];
  return [...new Set(raw.split(/[\s,;]+/).filter((id) => /^\d{17,20}$/.test(id)))];
}

// ───────────────────────────────────────────────────────────── AI_AGENT

export type AgentFlag = "on" | "off" | "members" | "staff";

let warnedFlag: string | null = null;

/** Claude Code puts its own name in AI_AGENT in the terminals it opens ("claude-code_2-1-358_agent") */
const TOOL_NAME = /^claude[-_]code/i;

/** AI_AGENT as the files given with `node --env-file` have it, where a value from the terminal wins over the file's */
export function envFileFlag(args: readonly string[] = process.execArgv): string | undefined {
  let line: string | undefined;
  for (const [i, arg] of args.entries()) {
    const option = /^--env-file(?:-if-exists)?(?:=([\s\S]+))?$/.exec(arg);
    if (!option) continue;
    try {
      line = parseEnv(readFileSync(option[1] ?? args[i + 1] ?? "", "utf8")).AI_AGENT ?? line;
    } catch {
      // no such file: node has said so itself, or was told that it may be missing
    }
  }
  return line;
}

let ownLine: { value: string | undefined } | null = null;

/** the owner's value: a coding tool's name isn't one, so then the settings file counts, or the default */
function flagLine(env: Env): string | undefined {
  const raw = env.AI_AGENT;
  if (!raw || !TOOL_NAME.test(raw.trim())) return raw;
  if (env !== process.env) return undefined;
  if (!ownLine) {
    ownLine = { value: envFileFlag() };
    logger.info({ ignored: raw, aiAgent: ownLine.value ?? "on (the default)" }, "AI_AGENT holds the name of the coding tool that opened this terminal, so ZARU goes by its settings file or the default");
  }
  return ownLine.value;
}

/**
 * AI_AGENT: on (default), off, members, staff. A value ZARU can't read is treated as off, so a typo in the rollback
 * line leaves today's planner and chat running rather than the new brain.
 */
export function agentFlag(env: Env = process.env): AgentFlag {
  const raw = flagLine(env)?.trim().toLowerCase();
  if (!raw) return "on";
  if (OFF_WORDS.has(raw)) return "off";
  if (ON_WORDS.has(raw)) return "on";
  if (raw === "members" || raw === "member" || raw === "answer" || raw === "answers") return "members";
  if (raw === "staff" || raw === "agent" || raw === "mods") return "staff";
  if (warnedFlag !== raw && env === process.env) {
    warnedFlag = raw;
    logger.warn({ value: raw }, "AI_AGENT has a value ZARU doesn't know (on, off, members, staff): the AI brain stays off");
  }
  return "off";
}

/** false when AI_AGENT turns this mode off or the AI provider is not Anthropic */
export function agentEnabledFor(mode: AgentMode, env: Env = process.env): boolean {
  if (aiProvider(env) !== "anthropic") return false;
  const flag = agentFlag(env);
  if (flag === "off") return false;
  if (flag === "members") return mode === "answer";
  if (flag === "staff") return mode === "agent";
  return true;
}

/** AI_WEB: web search and fetch for every mode (default on) */
export function webEnabled(env: Env = process.env): boolean {
  return envSwitch(env, "AI_WEB", true);
}

// ───────────────────────────────────────────────────────────── guild policy (design.md §1.1)

/** home guilds: AI_HOME_GUILDS, else isHomeGuild(); others get answer mode only (unless in AI_AGENT_GUILDS) and a small daily cap */
export type GuildAiPolicy = { home: boolean; agent: boolean; dailyUsd: number | null };

let warnedNoHome = false;

/**
 * ZARU's home server(s) get everything. Home is AI_HOME_GUILDS when set, else the server that holds the Owner role
 * (isHomeGuild). When every server ZARU is in has loaded and none of them passes isHomeGuild (the role was recreated,
 * or ZARU runs elsewhere), every server counts as home and a warning is logged once, so the owner is never locked out
 * of their own AI.
 */
export function guildAiPolicy(guild: Guild, env: Env = process.env): GuildAiPolicy {
  const listed = envIds(env, "AI_HOME_GUILDS");
  let home: boolean;
  if (listed.length) {
    home = listed.includes(guild.id);
  } else if (isHomeGuild(guild)) {
    home = true;
  } else {
    const guilds = guild.client?.guilds?.cache;
    // a server Discord hasn't sent yet (it has no roles, not even @everyone) may be the home one
    home = ![...(guilds?.values() ?? [])].some((g) => isHomeGuild(g) || (g.available === false && !g.roles.cache.size));
    if (home && !warnedNoHome) {
      warnedNoHome = true;
      logger.warn("no server ZARU is in holds the Owner role and AI_HOME_GUILDS is unset: every server counts as ZARU's home for the AI");
    }
  }
  const agent = home || envIds(env, "AI_AGENT_GUILDS").includes(guild.id);
  return { home, agent, dailyUsd: home ? null : envNumber(env, "AI_GUILD_DAILY_USD", 0.25, { min: 0 }) };
}

/** a server the host named, or the one with the Owner role. Unlike guildAiPolicy it never takes a server for home because nobody knows better */
export function isNamedHome(guild: Guild, env: Env = process.env): boolean {
  const listed = envIds(env, "AI_HOME_GUILDS");
  return listed.length ? listed.includes(guild.id) : isHomeGuild(guild);
}

/** AI_POLICY_OWNER_IDS: accounts that count as the server owner for changing a named home's AI settings, and for nothing else */
export const ownsPolicy = (guild: Guild, userId: string, env: Env = process.env): boolean => isNamedHome(guild, env) && envIds(env, "AI_POLICY_OWNER_IDS").includes(userId);

/** what the whole bot costs its host is shown in the host's own server only */
export const showsHostSpend = isNamedHome;

// ───────────────────────────────────────────────────────────── per-turn limits (design.md §1.4)

const limitsEnv: Env = process.env;

/** what one turn may do; the dollar ceilings follow AI_TURN_USD_AGENT / AI_TURN_USD_ANSWER, read once at start */
export const AGENT_LIMITS: Record<AgentMode, TurnLimits> = {
  agent: {
    maxRequests: 10,
    wallClockMs: 150_000,
    maxTokens: 8_000,
    maxTokensRetry: 16_000,
    maxImmediateWrites: 12,
    maxQueuedSteps: 25,
    maxUsd: envNumber(limitsEnv, "AI_TURN_USD_AGENT", 0.3, { min: 0 }),
    maxToolResultTokens: 60_000,
    maxReads: 24,
    streamIdleMs: 45_000,
  },
  answer: {
    maxRequests: 5,
    wallClockMs: 60_000,
    // thinking counts too, and so does all of it in a request that searches the web; Hindi in its own letters takes 3 times the tokens
    maxTokens: 8_000,
    maxTokensRetry: 12_000,
    // answer mode only writes the asker's own reminders and memories, and those never wait for a card
    maxImmediateWrites: 4,
    maxQueuedSteps: 0,
    maxUsd: envNumber(limitsEnv, "AI_TURN_USD_ANSWER", 0.04, { min: 0 }),
    maxToolResultTokens: 20_000,
    maxReads: 3,
    streamIdleMs: 30_000,
  },
};

/** Think harder: a member's answer on the staff's model. The members' tools and their few writes, with more time and room to think */
export const DEEP_LIMITS: TurnLimits = {
  ...AGENT_LIMITS.answer,
  maxRequests: 6,
  wallClockMs: 120_000,
  // a request that searches can cost $0.10 on that model: with less, the money would be spent and the answer cut off
  maxUsd: 0.2,
  maxToolResultTokens: 30_000,
  maxReads: 5,
  streamIdleMs: 45_000,
};
/** uses a day (UTC), of one member and of one server */
export const DEEP_PER_MEMBER = 2;
export const DEEP_PER_GUILD = 10;

/** the rest of §1.4's table, which TurnLimits doesn't carry: per-call caps the registry and the loop apply */
export const AGENT_EXTRA_LIMITS: Record<AgentMode, { readMessagesLimit: number; webSearchMaxUses: number; webFetchMaxUses: number; pauseTurnResumes: number; parallelReads: number; timeToFirstByteMs: number }> = {
  agent: { readMessagesLimit: 50, webSearchMaxUses: 5, webFetchMaxUses: 3, pauseTurnResumes: 3, parallelReads: 8, timeToFirstByteMs: 120_000 },
  answer: { readMessagesLimit: 20, webSearchMaxUses: 3, webFetchMaxUses: 2, pauseTurnResumes: 3, parallelReads: 3, timeToFirstByteMs: 45_000 },
};

// ───────────────────────────────────────────────────────────── caps (Appendix B)

export type AgentCaps = {
  memberDailyAnswers: number;
  memberDailySearchAnswers: number;
  guildDailySearches: number;
  staffDailyTurns: number;
  nonHomeGuildDailyUsd: number;
  staffReserve: number;
  moderationReserve: number;
  answersPerGuild: number;
  answersPerHost: number;
  agentTurnsPerGuild: number;
  channelAnswersPerMinute: number;
  newMemberMinutes: number;
  newAccountDays: number;
  mfaTrustedRoleIds: readonly string[];
  searchCountry: string;
  searchTimezone: string;
  progressNotes: boolean;
  strictTools: boolean;
  confirmTtlMinutes: number;
  undoHours: number;
  logExpired: boolean;
};

/** every cap with the defaults of Appendix B; an unreadable value keeps its default */
export function agentCaps(env: Env = process.env): AgentCaps {
  const int = (key: string, fallback: number, min = 0) => envNumber(env, key, fallback, { min, integer: true });
  const share = (key: string, fallback: number) => envNumber(env, key, fallback, { min: 0, max: 1 });
  const country = env.AI_SEARCH_COUNTRY?.trim().toUpperCase();
  const timezone = env.AI_SEARCH_TIMEZONE?.trim();
  return {
    memberDailyAnswers: int("AI_MEMBER_DAILY_ANSWERS", 40),
    memberDailySearchAnswers: int("AI_MEMBER_DAILY_SEARCH_ANSWERS", 8),
    guildDailySearches: int("AI_GUILD_DAILY_SEARCHES", 100),
    staffDailyTurns: int("AI_STAFF_DAILY_TURNS", 150),
    nonHomeGuildDailyUsd: envNumber(env, "AI_GUILD_DAILY_USD", 0.25, { min: 0 }),
    staffReserve: share("AI_STAFF_RESERVE", 0.2),
    moderationReserve: share("AI_MODERATION_RESERVE", 0.15),
    answersPerGuild: int("AI_ANSWERS_PER_GUILD", 3, 1),
    answersPerHost: int("AI_ANSWERS_PER_HOST", 8, 1),
    agentTurnsPerGuild: int("AI_AGENT_TURNS_PER_GUILD", 2, 1),
    channelAnswersPerMinute: int("AI_CHANNEL_ANSWERS_PER_MIN", 6, 1),
    newMemberMinutes: int("AI_NEW_MEMBER_MINUTES", 10),
    newAccountDays: int("AI_NEW_ACCOUNT_DAYS", 7),
    // Q12: empty means only the guild owner moderates through ZARU in a server that requires 2FA
    mfaTrustedRoleIds: envIds(env, "AI_MFA_TRUSTED_ROLE_IDS"),
    searchCountry: country && /^[A-Z]{2}$/.test(country) ? country : "IN",
    searchTimezone: timezone && /^[A-Za-z_]+(?:\/[A-Za-z0-9_+-]+)*$/.test(timezone) ? timezone : "Asia/Kolkata",
    progressNotes: envSwitch(env, "AI_PROGRESS_NOTES", false),
    strictTools: envSwitch(env, "AI_STRICT_TOOLS", true),
    confirmTtlMinutes: int("AI_CONFIRM_TTL_MIN", 10, 1),
    undoHours: int("AI_UNDO_HOURS", 24, 1),
    logExpired: envSwitch(env, "AI_LOG_EXPIRED", false),
  };
}

// ───────────────────────────────────────────────────────────── answers (design-wave2.md §6.3)

export type AnswerSettings = {
  /** what Think harder may cost in a day, in the whole bot; 0 switches it off */
  deepDailyUsd: number;
  /** the rest of a long public answer goes in a thread */
  answerThreads: boolean;
  /** how long the AI channel waits for the next of several quick messages; 0: not at all */
  burstMs: number;
};

export function answerSettings(env: Env = process.env): AnswerSettings {
  return {
    deepDailyUsd: envNumber(env, "AI_DEEP_DAILY_USD", 0.6, { min: 0 }),
    answerThreads: envSwitch(env, "AI_ANSWER_THREADS", true),
    burstMs: envNumber(env, "AI_BURST_MS", 1_200, { min: 0, max: 4_000, integer: true }),
  };
}
