// ZARU's one door to Claude. Every Claude call goes through here, on the official SDK (@anthropic-ai/sdk).
// It picks the model and effort for each job, asks for JSON with structured outputs, opts into the server-side
// fallback when a request is declined, caches system prompts that never change, and counts what each call costs
// against a daily dollar ceiling (AI_DAILY_BUDGET_USD), kept on disk so a restart does not reset the day's total.
import Anthropic from "@anthropic-ai/sdk";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { logger } from "../logger.js";
import type { ApiFlags } from "./agent/types.js";

/** what the call is for: each job has its own model (default Claude Opus 5.5), effort and time limit */
export type ClaudeJob = "chat" | "plan" | "scan" | "moderation" | "agent" | "answer" | "deep";
/** the jobs of the AI brain, which run a tool loop: a staff turn, a member's answer, and a member's answer on the stronger model */
export type ToolJob = "agent" | "answer" | "deep";
export type Effort = "low" | "medium" | "high" | "xhigh" | "max";
export type JsonSchema = Record<string, unknown>;

export const DEFAULT_MODEL = "claude-opus-5-5";

/** chat and moderation want a fast answer; planning server changes and reading a whole server want more thought */
const DEFAULT_EFFORT: Record<ClaudeJob, Effort> = { chat: "low", plan: "medium", scan: "medium", moderation: "low", agent: "medium", answer: "medium", deep: "medium" };

/**
 * the AI brain's jobs use the settings of another job until they get their own: staff turns those of plan, member
 * answers those of chat, and deep those of staff turns, so without a setting of its own it runs on the staff's model
 */
const INHERITS: Partial<Record<ClaudeJob, ClaudeJob>> = { agent: "plan", answer: "chat", deep: "agent" };

/** thinking is always on and counts toward max_tokens, so each call gets room for it on top of the answer */
const THINKING_ROOM: Record<Effort, number> = { low: 2_000, medium: 8_000, high: 16_000, xhigh: 24_000, max: 32_000 };

/**
 * Moderation sits in front of the automod rules, so it gets one quick try and no SDK retry: a slow or busy API
 * pauses AI moderation (ai-moderation.ts) instead of holding up every message. Plan and scan can write long
 * answers, so they stream (no idle connection to time out) and get a generous ceiling. For the AI brain's jobs the
 * time is only the wait for the response to start: the turn's own deadline and the stream's idle limit do the rest.
 */
const CALL: Record<ClaudeJob, { timeoutMs: number; maxRetries: number; stream: boolean }> = {
  chat: { timeoutMs: 60_000, maxRetries: 1, stream: false },
  plan: { timeoutMs: 600_000, maxRetries: 1, stream: true },
  scan: { timeoutMs: 600_000, maxRetries: 1, stream: true },
  moderation: { timeoutMs: 10_000, maxRetries: 0, stream: false },
  agent: { timeoutMs: 120_000, maxRetries: 1, stream: true },
  answer: { timeoutMs: 45_000, maxRetries: 1, stream: true },
  deep: { timeoutMs: 120_000, maxRetries: 1, stream: true },
};

/** models older than the effort parameter reject it (Claude Haiku 4.5, Sonnet 4.5 and earlier) */
export function acceptsEffort(model: string): boolean {
  return !/^claude-(3|haiku-4|sonnet-4-5|sonnet-4-[0-2]\b|sonnet-4-20|opus-4-[01]\b|opus-4-20)/.test(model);
}

const EFFORTS = new Set<string>(["low", "medium", "high", "xhigh", "max"]);

type Env = Record<string, string | undefined>;

let warnedOldChatModel = false;

/** the job's own env value, then those of the jobs it inherits from, nearest first, then the one for every job */
function jobSetting(job: ClaudeJob, name: "MODEL" | "EFFORT", env: Env): string {
  for (let from: ClaudeJob | undefined = job; from; from = INHERITS[from]) {
    const value = env[`CLAUDE_${from.toUpperCase()}_${name}`]?.trim();
    if (value) return value;
  }
  return env[`CLAUDE_${name}`]?.trim() || "";
}

/** CLAUDE_<JOB>_MODEL (agent then reads PLAN's, answer CHAT's, deep AGENT's and then PLAN's), then CLAUDE_MODEL, then Claude Opus 5.5 */
export function modelFor(job: ClaudeJob, env: Env = process.env): string {
  if (env.ANTHROPIC_CHAT_MODEL && !warnedOldChatModel && env === process.env) {
    warnedOldChatModel = true;
    logger.warn("ANTHROPIC_CHAT_MODEL is no longer read: use CLAUDE_CHAT_MODEL (or CLAUDE_MODEL for every job)");
  }
  return jobSetting(job, "MODEL", env) || DEFAULT_MODEL;
}

/** the same chain for CLAUDE_<JOB>_EFFORT, then the job's default */
export function effortFor(job: ClaudeJob, env: Env = process.env): Effort {
  const raw = jobSetting(job, "EFFORT", env).toLowerCase();
  return EFFORTS.has(raw) ? (raw as Effort) : DEFAULT_EFFORT[job];
}

/** thinking harder means another model than an ordinary answer's; when one model does both jobs there is nothing to offer */
export function deepHelps(env: Env = process.env): boolean {
  return modelFor("deep", env) !== modelFor("answer", env);
}

// ---------------------------------------------------------------- cost

/**
 * US dollars per million tokens. An unknown model is priced like the dearest one here, so the ceiling errs safe.
 * write1h: cache entries kept an hour (twice the input price when left out). long: the prices of a prompt above `over` tokens.
 */
type Rates = { input: number; output: number; cacheWrite: number; cacheRead: number; write1h?: number };
type Price = Rates & { long?: Rates & { over: number } };
const PRICES: Array<[RegExp, Price]> = [
  [/^claude-opus-5-6/, { input: 4, output: 20, cacheWrite: 5, cacheRead: 0.2, write1h: 8 }],
  [/^claude-opus-5-5/, { input: 4, output: 20, cacheWrite: 5, cacheRead: 0.2, write1h: 8 }],
  [/^claude-opus-(5|4-[678])/, { input: 5, output: 25, cacheWrite: 6.25, cacheRead: 0.5 }],
  [/^claude-sonnet-5-6/, { input: 2, output: 10, cacheWrite: 2.5, cacheRead: 0.1, write1h: 4 }],
  [/^claude-sonnet-5-5/, { input: 2, output: 10, cacheWrite: 2.5, cacheRead: 0.1, write1h: 4 }],
  [/^claude-sonnet-5/, { input: 2, output: 10, cacheWrite: 2.5, cacheRead: 0.2 }],
  [/^claude-sonnet-4-6/, { input: 3, output: 15, cacheWrite: 3.75, cacheRead: 0.3 }],
  [
    /^claude-haiku-5-5/,
    {
      input: 0.1,
      output: 0.5,
      cacheWrite: 0.125,
      cacheRead: 0.01,
      write1h: 0.2,
      long: { over: 100_000, input: 0.5, output: 2.5, cacheWrite: 0.625, cacheRead: 0.05, write1h: 1 },
    },
  ],
  [/^claude-haiku-4-5/, { input: 1, output: 5, cacheWrite: 1.25, cacheRead: 0.1 }],
  [/^claude-(fable|mythos)-5-2/, { input: 8, output: 40, cacheWrite: 10, cacheRead: 0.2 }],
];
const DEAREST: Price = { input: 10, output: 50, cacheWrite: 12.5, cacheRead: 1 };

export function priceOf(model: string): Price {
  return PRICES.find(([pattern]) => pattern.test(model))?.[1] ?? DEAREST;
}

export type TokenUsage = {
  input_tokens: number;
  output_tokens: number;
  cache_creation_input_tokens?: number | null;
  cache_read_input_tokens?: number | null;
  /** how the cache writes split by lifetime; without it they all count as 5-minute writes */
  cache_creation?: { ephemeral_1h_input_tokens?: number | null } | null;
};

/** dollars for one model's share of a call; output_tokens already includes the thinking */
export function costUsd(model: string, usage: TokenUsage): number {
  const price = priceOf(model);
  const written = usage.cache_creation_input_tokens ?? 0;
  const read = usage.cache_read_input_tokens ?? 0;
  const prompt = usage.input_tokens + written + read;
  const p: Rates = price.long && prompt > price.long.over ? price.long : price;
  const hour = Math.min(written, usage.cache_creation?.ephemeral_1h_input_tokens ?? 0);
  const millions =
    usage.input_tokens * p.input +
    usage.output_tokens * p.output +
    (written - hour) * p.cacheWrite +
    hour * (p.write1h ?? p.input * 2) +
    read * p.cacheRead;
  return millions / 1_000_000;
}

/** web searches are billed on top of the tokens: $10 per 1,000 (web fetches cost only their tokens) */
export function webSearchCostUsd(requests: number): number {
  return Math.max(0, requests) * 0.01;
}

type Iteration = TokenUsage & { type: string; model?: string | null };

/**
 * a call that fell back to another model reports each model's share in usage.iterations; price each at its own
 * rate. Otherwise the top-level usage is the whole call.
 */
export function callCostUsd(requested: string, served: string, usage: TokenUsage & { iterations?: Iteration[] | null }): number {
  const parts = (usage.iterations ?? []).filter((it) => it.type === "message" || it.type === "fallback_message");
  if (parts.length) return parts.reduce((sum, it) => sum + costUsd(it.model || requested, it), 0);
  return costUsd(served || requested, usage);
}

// ---------------------------------------------------------------- daily ceiling

/** AI_DAILY_BUDGET_USD: a dollar amount per UTC day ("off" removes the ceiling); $5 when unset */
export function dailyBudgetUsd(env: Env = process.env): number | null {
  const raw = env.AI_DAILY_BUDGET_USD?.trim();
  if (!raw) return 5;
  if (/^(off|none|unlimited)$/i.test(raw)) return null;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : 5;
}

/**
 * AI_MODERATION_SHARE: the part of the daily budget AI moderation may use (default 0.5). Moderation runs on every
 * message, so without its own share a busy server could spend the whole day's budget on it and leave nothing for
 * the staff instructions and chat.
 */
export function moderationShare(env: Env = process.env): number {
  const value = Number(env.AI_MODERATION_SHARE?.trim());
  return env.AI_MODERATION_SHARE?.trim() && Number.isFinite(value) && value >= 0 && value <= 1 ? value : 0.5;
}

export type BudgetShares = { staffReserve: number; moderationReserve: number };

/**
 * AI_STAFF_RESERVE and AI_MODERATION_RESERVE: the parts of the daily budget the AI brain leaves alone. Member answers
 * stop before both (65 % of the day by default), staff turns before moderation's (85 %), so a busy day of questions
 * can't switch off the staff's assistant or AI moderation.
 */
export function budgetShares(env: Env = process.env): BudgetShares {
  const share = (key: string, fallback: number) => {
    const raw = env[key]?.trim();
    const value = Number(raw);
    return raw && Number.isFinite(value) && value >= 0 && value <= 1 ? value : fallback;
  };
  return { staffReserve: share("AI_STAFF_RESERVE", 0.2), moderationReserve: share("AI_MODERATION_RESERVE", 0.15) };
}

type Day = { day: string; usd: number; calls: number; byJob: Partial<Record<ClaudeJob, number>> };

/** how often a file that is busy is asked again, and how long to wait before each time */
const READ_AGAIN_MS = [20, 50, 100];
const pause = (ms: number) => void Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** the file's text, or null when there is none yet; Windows refuses a file for a moment while something else (a virus scanner, a backup) has it open */
function readWhenFree(file: string): string | null {
  for (let tried = 0; ; tried++) {
    try {
      return readFileSync(file, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
      if (tried >= READ_AGAIN_MS.length) throw err;
      pause(READ_AGAIN_MS[tried]!);
    }
  }
}

/** written beside the real file, then renamed over it, so a crash mid-write can't leave half a file; where Windows refuses the rename (the file is open elsewhere), written directly */
function replaceFile(file: string, text: string): void {
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, text);
  try {
    renameSync(tmp, file);
  } catch {
    writeFileSync(file, text);
    rmSync(tmp, { force: true });
  }
}

/** today's spend, total and per job, on disk when a file is given so a restart does not reset it */
export class SpendLedger {
  private state: Day | null = null;
  /** the last few other days: a PC clock that jumps to another day and back finds that day's total again */
  private others: Day[] = [];
  private warnedSave = false;
  constructor(
    private readonly file: string | null,
    private readonly now: () => Date = () => new Date(),
  ) {}

  private today() {
    return this.now().toISOString().slice(0, 10);
  }

  current(): Day {
    const day = this.today();
    if (!this.state && this.file) {
      try {
        // no file yet: the day starts at zero
        const { others, ...last } = JSON.parse(readWhenFree(this.file) ?? "{}") as Partial<Day> & { others?: Array<Partial<Day>> };
        this.others = [...(Array.isArray(others) ? others : []), last].flatMap((saved) =>
          typeof saved.day === "string" && typeof saved.usd === "number" && Number.isFinite(saved.usd)
            ? [{ day: saved.day, usd: saved.usd, calls: Number(saved.calls) || 0, byJob: saved.byJob && typeof saved.byJob === "object" ? saved.byJob : {} }]
            : [],
        );
      } catch (err) {
        logger.warn({ err, file: this.file }, "could not read the AI spend file: today's total starts at zero");
      }
    }
    if (this.state?.day !== day) {
      const seen = [...this.others, ...(this.state ? [this.state] : [])];
      this.state = seen.find((d) => d.day === day) ?? { day, usd: 0, calls: 0, byJob: {} };
      this.others = seen.filter((d) => d.day !== day).slice(-3);
    }
    return this.state;
  }

  /** returns the day it was put on */
  add(usd: number, job: ClaudeJob): string {
    const day = this.current();
    day.usd += usd;
    day.calls += 1;
    day.byJob[job] = (day.byJob[job] ?? 0) + usd;
    if (!this.file) return day.day;
    try {
      replaceFile(this.file, JSON.stringify({ ...day, ...(this.others.length ? { others: this.others } : {}) }));
    } catch (err) {
      if (!this.warnedSave) {
        this.warnedSave = true;
        logger.warn({ err, file: this.file }, "could not save the AI spend file: the daily total will restart at zero if ZARU restarts");
      }
    }
    return day.day;
  }
}

/** apps/bot/.ai-spend.json whether ZARU runs from src (tsx) or dist (node), and whatever folder it was started in */
const SPEND_FILE = process.env.AI_SPEND_FILE || path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../.ai-spend.json");
const ledger = new SpendLedger(SPEND_FILE);

/** next 00:00 UTC, when the daily budget starts again */
function nextUtcMidnight(now = new Date()) {
  return Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
}

/** why a job may not call Claude right now (the day's budget, or moderation's share of it), or null */
export function budgetBlock(job: ClaudeJob, day: Day, budget: number | null, share: number): "budget" | "moderation share" | null {
  if (budget === null) return null;
  if (day.usd >= budget) return "budget";
  if (job === "moderation" && (day.byJob.moderation ?? 0) >= budget * share) return "moderation share";
  return null;
}

type BudgetStop = "budget" | "moderation share" | "reserve";

/** what the calls running right now may still cost, so several at once can't overshoot the ceiling together */
const inFlight = new Map<symbol, number>();

/** characters of the prompt that become tokens; a picture or a PDF counts as a fixed size instead of its base64 */
function promptChars(...parts: unknown[]): number {
  let media = 0;
  const text = JSON.stringify(parts, (key, value: unknown) => {
    if (key === "data" && typeof value === "string" && value.length > 6_400) {
      media += 6_400;
      return "";
    }
    return value;
  });
  return text.length + media;
}

/** holds an estimate (input characters / 4 at the input price, plus every output token) until the call settles; returns the release */
function reserveSpend(model: string, chars: number, maxTokens: number): () => void {
  const key = Symbol("claude call");
  const p = priceOf(model);
  inFlight.set(key, ((chars / 4) * p.input + maxTokens * p.output) / 1_000_000);
  return () => void inFlight.delete(key);
}

function inFlightUsd(): number {
  let sum = 0;
  for (const usd of inFlight.values()) sum += usd;
  return sum;
}

const isToolJob = (job: ClaudeJob): job is ToolJob => job === "agent" || job === "answer" || job === "deep";

/** deep stops this much of the day before ordinary answers do (at 50 % by default), so they go on when it rests */
const DEEP_RESERVE = 0.15;

/** the older jobs keep budgetBlock's rule; the AI brain's jobs stop earlier, and count what is still running */
function stopFor(job: ClaudeJob, running: number): BudgetStop | null {
  const budget = dailyBudgetUsd();
  const day = ledger.current();
  if (budget === null) return null;
  if (!isToolJob(job)) return budgetBlock(job, day, budget, moderationShare());
  const { staffReserve, moderationReserve } = budgetShares();
  const usable = Math.max(0, 1 - moderationReserve - (job === "agent" ? 0 : staffReserve) - (job === "deep" ? DEEP_RESERVE : 0));
  // rounded, so 65 % of $5 is 3.25 and not 3.2500000000000004
  const limit = Math.round(budget * usable * 1e6) / 1e6;
  const usd = day.usd + running;
  if (usd >= budget) return "budget";
  return usd >= limit ? "reserve" : null;
}

/** why this job can't call Claude now, counting what is still running; null when it can. Every budget check asks this. */
export function blockedFor(job: ClaudeJob): BudgetStop | null {
  return stopFor(job, inFlightUsd());
}

/** when Claude answers again for this job (ms since epoch), or null when it is not paused by the budget */
export function claudePausedUntil(job: ClaudeJob): number | null {
  if (!blockedFor(job)) return null;
  // held back only by calls that are still running: it opens again once they settle, not at midnight
  return stopFor(job, 0) ? nextUtcMidnight() : Date.now() + 60_000;
}

/** true when the budget itself has room for this job: only calls that are still running hold it back, for a moment */
export function claudeOnlyBusy(job: ClaudeJob): boolean {
  return stopFor(job, 0) === null;
}

/** what Claude has cost today (UTC), for logs and staff commands */
export function claudeSpendToday() {
  const day = ledger.current();
  return { day: day.day, usd: day.usd, calls: day.calls, byJob: { ...day.byJob }, budgetUsd: dailyBudgetUsd(), moderationShare: moderationShare() };
}

// ---------------------------------------------------------------- who the calls were for

type Tokens = { input: number; cacheRead: number; cacheWrite: number; output: number };

/** what one call used, or several of the same day, server, job and model added up */
export type ClaudeUse = Tokens & {
  /** UTC, YYYY-MM-DD: the day it went on in the spend file */
  day: string;
  /** null: the call belongs to no server */
  guildId: string | null;
  job: ClaudeJob;
  /** the one that answered */
  model: string;
  calls: number;
  webSearches: number;
  /** all of it: also what an attempt cost that broke off, and each model's share after a fallback */
  costUsd: number;
};

/** sums nobody has taken yet; the oldest makes room when there are too many */
const waiting = new Map<string, ClaudeUse>();
const MAX_WAITING = 1_000;

let usageHook: ((use: ClaudeUse) => void) | null = null;
let warnedUsage = false;

function keepWaiting(use: ClaudeUse) {
  const key = [use.day, use.guildId ?? "", use.job, use.model].join("|");
  const sum = waiting.get(key);
  if (sum) {
    for (const part of ["calls", "input", "cacheRead", "cacheWrite", "output", "webSearches", "costUsd"] as const) sum[part] += use[part];
    return;
  }
  if (waiting.size >= MAX_WAITING) waiting.delete(waiting.keys().next().value!);
  waiting.set(key, { ...use });
}

/** counting must never stop or fail a call: what the hook doesn't take waits here instead */
function tellUsage(use: ClaudeUse) {
  if (usageHook) {
    try {
      usageHook({ ...use });
      return;
    } catch (err) {
      if (!warnedUsage) logger.warn({ err }, "could not count what a Claude call used: the sums wait in memory");
      warnedUsage = true;
    }
  }
  keepWaiting(use);
}

/**
 * `record` hears of every call right after it was counted, a failed one that had cost something included, and first of
 * all of the sums from before it was set (`calls` says how many). It only adds up in memory and returns at once, because
 * the call is still running. null: the sums wait here again.
 */
export function setClaudeUsage(record: ((use: ClaudeUse) => void) | null): void {
  usageHook = record;
  warnedUsage = false;
  if (!record) return;
  const before = [...waiting.values()];
  waiting.clear();
  for (const use of before) tellUsage(use);
}

const tokensOf = (usage: TokenUsage): Tokens => ({
  input: usage.input_tokens,
  cacheRead: usage.cache_read_input_tokens ?? 0,
  cacheWrite: usage.cache_creation_input_tokens ?? 0,
  output: usage.output_tokens,
});

const addTokens = (a: Tokens, b: Tokens): Tokens => ({ input: a.input + b.input, cacheRead: a.cacheRead + b.cacheRead, cacheWrite: a.cacheWrite + b.cacheWrite, output: a.output + b.output });

/** the one place where a call is counted: on the day's ledger and for the usage hook */
function countCost(req: { job: ClaudeJob; guildId: string | null }, model: string, used: Tokens & { webSearches: number; costUsd: number }) {
  const day = ledger.add(used.costUsd, req.job);
  tellUsage({ day, guildId: req.guildId ?? null, job: req.job, model, calls: 1, ...used });
}

/** what an answer that broke off had cost: what Claude wrote so far is billed, and its own count of that comes only at the end. null: nothing was */
function costSoFar(partial: Anthropic.Beta.BetaMessage | undefined, written: number, asked: string): { model: string; used: Tokens & Spent } | null {
  if (!partial?.usage) return null;
  const model = partial.model || asked;
  const usage = { ...partial.usage, output_tokens: Math.max(partial.usage.output_tokens, Math.ceil(written / 4)) };
  // the count of searches comes at the end too; until then their results tell
  const webSearches = Math.max(usage.server_tool_use?.web_search_requests ?? 0, partial.content.filter((block) => block.type === "web_search_tool_result" && Array.isArray(block.content)).length);
  return { model, used: { ...tokensOf(usage), webSearches, costUsd: costUsd(model, usage) + webSearchCostUsd(webSearches) } };
}

// ---------------------------------------------------------------- structured outputs

/**
 * the bot's schemas were written for Gemini; Claude's structured outputs need additionalProperties: false on every
 * object, lower-case types, and none of the numeric, length or array-size constraints
 */
export function toClaudeSchema(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(toClaudeSchema);
  if (!schema || typeof schema !== "object") return schema;
  const DROP = new Set(["propertyOrdering", "nullable", "minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "multipleOf", "minLength", "maxLength", "pattern", "minItems", "maxItems", "uniqueItems", "minProperties", "maxProperties"]);
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(schema as Record<string, unknown>)) {
    if (DROP.has(key)) continue;
    if (key === "type" && typeof value === "string") out.type = value.toLowerCase();
    else if (key === "properties" && value && typeof value === "object") {
      out.properties = Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([name, sub]) => [name, toClaudeSchema(sub)]));
    } else if (key === "enum" || key === "required" || key === "const") out[key] = value;
    else out[key] = toClaudeSchema(value);
  }
  if (out.type === "object") out.additionalProperties = false;
  return out;
}

const schemaText = (schema: JsonSchema) => JSON.stringify(schema, (key, value: unknown) => (key === "propertyOrdering" ? undefined : value));

/** schemas the API would not compile: from then on they go into the prompt as text instead */
const schemaRefused = new WeakSet<object>();

/**
 * models with a server-side fallback for declined requests. Claude Haiku 5.5 has none (the docs say not to send the
 * option: with "default" a decline just stays a decline), and older models predate it.
 */
export function offersFallbacks(model: string): boolean {
  return /^claude-(opus-5(-5)?|sonnet-5-5|fable-5(-\d+)?|mythos-5(-\d+)?)$/.test(model);
}

/** models whose requests the API rejected with the fallback option (e.g. an account without that beta) */
const fallbacksRefused = new Set<string>();

// ---------------------------------------------------------------- the call

export type ClaudeFailure = "no_key" | "budget" | "refusal" | "max_tokens" | "empty" | "rate_limited" | "overloaded" | "timeout" | "billing" | "auth" | "bad_request" | "network" | "error";

export type Spent = { costUsd: number; webSearches: number };

export class ClaudeError extends Error {
  constructor(
    readonly reason: ClaudeFailure,
    message: string,
    readonly detail?: unknown,
  ) {
    super(message);
    this.name = "ClaudeError";
  }

  /** what a tool-loop request that didn't answer cost all the same */
  spent?: Spent;

  /** Anthropic is busy or slow, not broken: worth pausing and trying again later */
  get retryLater() {
    return this.reason === "rate_limited" || this.reason === "overloaded" || this.reason === "timeout";
  }
}

export type ClaudeRequest = {
  job: ClaudeJob;
  system: string;
  /** the system text is identical on every call, so it is cached (cache reads cost 5% of normal input) */
  stableSystem?: boolean;
  user: string;
  /** room for the answer itself; room for thinking is added on top */
  answerTokens: number;
  /** ask for one JSON object matching this schema (structured outputs) */
  schema?: JsonSchema;
  /** the server the call is for; null only when it belongs to none */
  guildId: string | null;
};

export type ClaudeAnswer = { text: string; model: string; costUsd: number; ms: number; stopReason: string | null };

let client: Anthropic | null = null;
function anthropic() {
  if (!process.env.ANTHROPIC_API_KEY) throw new ClaudeError("no_key", "ANTHROPIC_API_KEY is not set");
  client ??= new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY, maxRetries: 2 });
  return client;
}

function classify(err: unknown): ClaudeError {
  if (err instanceof ClaudeError) return err;
  const message = err instanceof Error ? err.message : String(err);
  // most specific first: OverloadedError is an InternalServerError, a timeout is a connection error, and every
  // connection error is an APIError
  if (err instanceof Anthropic.RateLimitError) return new ClaudeError("rate_limited", message, err);
  if (err instanceof Anthropic.OverloadedError || err instanceof Anthropic.InternalServerError) return new ClaudeError("overloaded", message, err);
  if (err instanceof Anthropic.AuthenticationError || err instanceof Anthropic.PermissionDeniedError) return new ClaudeError("auth", message, err);
  if (err instanceof Anthropic.APIConnectionTimeoutError) return new ClaudeError("timeout", message, err);
  if (err instanceof Anthropic.APIConnectionError) return new ClaudeError("network", message, err);
  if (err instanceof Anthropic.APIError && err.status === 402) return new ClaudeError("billing", message, err);
  // prepaid credit running out comes back as a 400 whose message says so; named here so the logs say what to do
  if (err instanceof Anthropic.BadRequestError && /credit balance/i.test(message)) return new ClaudeError("billing", message, err);
  if (err instanceof Anthropic.BadRequestError) return new ClaudeError("bad_request", message, err);
  return new ClaudeError("error", message, err);
}

/** a 400 that names one of the optional parts, so dropping that part is worth one more (unbilled) try */
const OPTIONAL_PART_400 = /fallback|output_config|format|schema|json/i;

let lastBudgetWarning = "";
let lastAuthWarning = 0;
/** "job:reason" -> last warn; failures of the same kind are logged once a minute, the rest at debug */
const lastFailureWarning = new Map<string, number>();

const PAUSE_LOG: Record<BudgetStop, string> = {
  budget: "Claude daily budget reached: AI answers pause until 00:00 UTC (raise AI_DAILY_BUDGET_USD to change)",
  "moderation share": "AI moderation used its share of the Claude budget: it pauses until 00:00 UTC, chat and instructions carry on (AI_MODERATION_SHARE)",
  reserve: "the rest of today's Claude budget is kept back (AI_STAFF_RESERVE, AI_MODERATION_RESERVE): this job pauses until 00:00 UTC",
};

/** throws ClaudeError("budget") when the job may not call now; warns once per day and reason */
function refuseWhenBlocked(job: ClaudeJob) {
  const blocked = blockedFor(job);
  if (!blocked) return;
  const budget = dailyBudgetUsd();
  const spent = ledger.current();
  const key = blocked === "reserve" ? `${spent.day}:${blocked}:${job}` : `${spent.day}:${blocked}`;
  if (lastBudgetWarning !== key) {
    lastBudgetWarning = key;
    logger.warn({ job, spentUsd: Number(spent.usd.toFixed(4)), inFlightUsd: Number(inFlightUsd().toFixed(4)), byJob: spent.byJob, budgetUsd: budget, calls: spent.calls }, PAUSE_LOG[blocked]);
  }
  throw new ClaudeError(
    "budget",
    blocked === "budget" ? `daily budget of $${budget} reached` : blocked === "reserve" ? "the rest of the daily budget is kept back" : "moderation's share of the daily budget reached",
  );
}

/** one warning a minute per job and reason, the rest at debug; a rejected key at most every ten minutes */
function logFailure(job: ClaudeJob, model: string, failure: ClaudeError, started: number) {
  if (failure.reason === "auth" && Date.now() - lastAuthWarning > 10 * 60_000) {
    lastAuthWarning = Date.now();
    logger.error({ err: failure.message }, "Claude rejected the API key: check ANTHROPIC_API_KEY");
  } else if (failure.reason !== "auth") {
    const key = `${job}:${failure.reason}`;
    const loud = Date.now() - (lastFailureWarning.get(key) ?? 0) > 60_000;
    if (loud) lastFailureWarning.set(key, Date.now());
    const line = { job, model, reason: failure.reason, err: failure.message, ms: Date.now() - started };
    if (loud) logger.warn(line, failure.reason === "billing" ? "Claude call failed: the Anthropic account is out of credit or over its spend limit" : "Claude call failed");
    else logger.debug(line, "Claude call failed");
  }
}

/** one question to Claude; throws ClaudeError when there is no usable answer */
export async function askClaude(req: ClaudeRequest): Promise<ClaudeAnswer> {
  const api = anthropic();
  refuseWhenBlocked(req.job);

  const model = modelFor(req.job);
  const effort = effortFor(req.job);
  const started = Date.now();

  const call = CALL[req.job];
  const send = (structured: boolean, fallbacks: boolean) => {
    const system = req.schema && !structured ? `${req.system}\nAnswer with one JSON object only, matching this schema: ${schemaText(req.schema)}` : req.system;
    const format = structured && req.schema ? { format: { type: "json_schema" as const, schema: toClaudeSchema(req.schema) as JsonSchema } } : {};
    const params = {
      model,
      max_tokens: req.answerTokens + THINKING_ROOM[effort],
      system: [{ type: "text" as const, text: system, ...(req.stableSystem ? { cache_control: { type: "ephemeral" as const } } : {}) }],
      messages: [{ role: "user" as const, content: req.user }],
      output_config: { ...(acceptsEffort(model) ? { effort } : {}), ...format },
      // a request Claude's safety classifiers decline is retried server-side on Anthropic's recommended model
      ...(fallbacks ? { betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" as const } : {}),
    };
    const options = { timeout: call.timeoutMs, maxRetries: call.maxRetries };
    if (!call.stream) return api.beta.messages.create(params, options);
    const stream = api.beta.messages.stream(params, options);
    let written = 0;
    stream.on("text", (delta) => void (written += delta.length));
    stream.on("thinking", (delta) => void (written += delta.length));
    return stream.finalMessage().catch((err: unknown) => {
      const cost = costSoFar(stream.currentMessage, written, model);
      if (cost) countCost(req, cost.model, cost.used);
      throw err;
    });
  };

  let res: Awaited<ReturnType<typeof send>> | undefined;
  const wantStructured = Boolean(req.schema && !schemaRefused.has(req.schema));
  const fallbacksAccepted = offersFallbacks(model) && !fallbacksRefused.has(model);
  // A 400 is not billed. When one comes back, the optional parts most likely to be refused (the fallback option and
  // the schema) are dropped one at a time, then together; whichever drop made the call work is remembered, so the
  // next call does not pay for the same 400.
  const variants: Array<[structured: boolean, fallbacks: boolean]> = [[wantStructured, fallbacksAccepted]];
  if (fallbacksAccepted) variants.push([wantStructured, false]);
  if (wantStructured) variants.push([false, fallbacksAccepted]);
  if (fallbacksAccepted && wantStructured) variants.push([false, false]);
  const release = reserveSpend(model, req.system.length + req.user.length, req.answerTokens + THINKING_ROOM[effort]);
  try {
    let firstError: unknown;
    for (const [structured, fallbacks] of variants) {
      try {
        res = await send(structured, fallbacks);
      } catch (err) {
        if (!(err instanceof Anthropic.BadRequestError)) throw err;
        firstError ??= err;
        // a 400 about something else (a bad image, no credit left) will not go away by dropping these parts
        if (!OPTIONAL_PART_400.test((firstError as Error).message)) break;
        continue;
      }
      if (fallbacks !== fallbacksAccepted) {
        fallbacksRefused.add(model);
        logger.warn({ job: req.job, model, err: (firstError as Error).message }, "Claude refused the server-side fallback option for this model; its declined requests now come back as refusals");
      }
      if (req.schema && structured !== wantStructured) {
        schemaRefused.add(req.schema);
        logger.warn({ job: req.job, err: (firstError as Error).message }, "Claude refused the JSON schema; asking with the schema in the prompt from now on");
      }
      break;
    }
    if (!res) throw firstError;
  } catch (err) {
    const failure = requestFailure(err);
    logFailure(req.job, model, failure, started);
    throw failure;
  } finally {
    release();
  }

  const ms = Date.now() - started;
  const cost = callCostUsd(model, res.model, res.usage as TokenUsage & { iterations?: Iteration[] | null });
  countCost(req, res.model || model, { ...tokensOf(res.usage as TokenUsage), webSearches: 0, costUsd: cost });
  const today = ledger.current();
  const fellBack = (res.usage.iterations ?? []).some((it) => it.type === "fallback_message");
  logger.info(
    {
      job: req.job,
      model: res.model,
      effort,
      ms,
      in: res.usage.input_tokens,
      cacheRead: res.usage.cache_read_input_tokens ?? 0,
      cacheWrite: res.usage.cache_creation_input_tokens ?? 0,
      out: res.usage.output_tokens,
      stop: res.stop_reason,
      fellBack: fellBack || undefined,
      costUsd: Number(cost.toFixed(5)),
      todayUsd: Number(today.usd.toFixed(4)),
      guildId: req.guildId,
    },
    "claude call",
  );

  // a decline can arrive before any output (empty content) or part-way (partial content to throw away)
  if (res.stop_reason === "refusal") throw new ClaudeError("refusal", `declined (${res.stop_details?.category ?? "no category"})`, res.stop_details);
  const text = res.content
    .filter((block): block is Anthropic.Beta.BetaTextBlock => block.type === "text")
    .map((block) => block.text)
    .join("")
    .trim();
  // a cut-off JSON object is useless; a cut-off chat line is still worth posting
  if (res.stop_reason === "max_tokens" && (req.schema || !text)) throw new ClaudeError("max_tokens", "the answer did not fit in max_tokens");
  if (!text) throw new ClaudeError("empty", "Claude answered with no text");
  return { text, model: res.model, costUsd: cost, ms, stopReason: res.stop_reason };
}

// ---------------------------------------------------------------- one request of a tool loop (the AI brain)

export type ClaudeToolRequest = {
  job: ToolJob;
  /** [0] frozen and cached, [1] the turn's <zaru_context> */
  system: Anthropic.Beta.BetaTextBlockParam[];
  tools: Anthropic.Beta.BetaToolUnion[];
  messages: Anthropic.Beta.BetaMessageParam[];
  maxTokens: number;
  /** the turn's snapshot; the request sends exactly these */
  flags: ApiFlags;
  /** only a turn's first request may answer a 400 by dropping strict, web tools or fallbacks (later ones would break preserved thinking) */
  ladder: boolean;
  /** Stop + the turn's deadline, composed by runTurn (AbortSignal.any) */
  signal: AbortSignal;
  /** the SDK's per-request streamIdleTimeout */
  streamIdleMs: number;
  container?: string;
  /** the server the turn runs in; null only when it belongs to none */
  guildId: string | null;
  turnId?: string;
  /** soFar = every text block of this request so far, joined */
  onText?: (delta: string, soFar: string) => void;
  onThinking?: (snapshot: string) => void;
  onBlockStart?: (block: { type: string; name?: string }) => void;
};

/**
 * Joins the blocks of one answer into the text people read: cited text comes in many blocks that belong together, and
 * what follows a search, a tool or thinking is a paragraph of its own. A fallback part-way is no break: the second
 * model carries on in the first one's sentence.
 */
export function answerText() {
  let said = "";
  let gap = false;
  let carriesOn = false;
  let begins = false;
  return {
    /** a block of this type begins */
    block(type: string): void {
      begins = type === "text" && !carriesOn;
      if (type === "fallback") carriesOn = true;
      else if (type === "text") carriesOn = false;
      else if (!carriesOn || !type.endsWith("thinking")) {
        gap = true;
        carriesOn = false;
      }
    },
    /** more of the text block; returns the whole text so far */
    add(delta: string): string {
      if (gap && said.trim()) {
        const start = delta.trimStart();
        // the line breaks a paragraph opens with may come on their own
        if (!start) return said;
        said = `${said.trimEnd()}\n\n${start}`;
      } else said += begins && /[.!?।]$/.test(said) && /^\p{Lu}/u.test(delta) ? ` ${delta}` : delta; // a cited sentence often comes without the space before it
      gap = false;
      if (delta) begins = false;
      return said;
    },
  };
}

export type ClaudeToolResponse = { message: Anthropic.Beta.BetaMessage; model: string; costUsd: number; ms: number; webSearches: number; fellBack: boolean; flags: ApiFlags };

const OFF = /^(off|false|0|no|disabled?|none)$/i;
const ON = /^(on|true|1|yes|enabled?)$/i;

/** set once the API answered 400 to that part in this process; new turns then start without it */
const strictRefused = new Set<ToolJob>(); // per job: each has tools of its own, and a member's few fit where all of a moderator's don't
let webRefused = false;

/** the flags a new turn should snapshot: strict, web and fallbacks unless switched off or refused before */
export function currentApiFlags(job: ToolJob): ApiFlags {
  const model = modelFor(job);
  return {
    strict: !strictRefused.has(job) && !OFF.test(process.env.AI_STRICT_TOOLS?.trim() ?? ""),
    web: !webRefused && !OFF.test(process.env.AI_WEB?.trim() ?? ""),
    fallbacks: offersFallbacks(model) && !fallbacksRefused.has(model),
  };
}

/**
 * How many input tokens these tools and this system prompt are for the job's model, counted by Anthropic (free, but one
 * API request). The counting endpoint takes no server tools, so web search and fetch are left out. For scripts/agent-eval.ts.
 */
export async function countToolTokens(job: ToolJob, system: Anthropic.Beta.BetaTextBlockParam[], tools: Anthropic.Beta.BetaToolUnion[]): Promise<number> {
  try {
    const counted = await anthropic().beta.messages.countTokens({ model: modelFor(job), system, tools: tools.filter((tool) => !isWebTool(tool)) as Anthropic.Beta.BetaTool[], messages: [{ role: "user", content: "hi" }] });
    return counted.input_tokens;
  } catch (err) {
    throw classify(err);
  }
}

/** AI_CACHE_TTL=1h keeps the staff prompt cached for an hour, for servers whose staff turns are usually more than five minutes apart */
function promptCache(job: ToolJob): Anthropic.Beta.BetaCacheControlEphemeral {
  return job === "agent" && process.env.AI_CACHE_TTL?.trim().toLowerCase() === "1h" ? { type: "ephemeral", ttl: "1h" } : { type: "ephemeral" };
}

const isWebTool = (tool: Anthropic.Beta.BetaToolUnion) => "type" in tool && typeof tool.type === "string" && /^web_(search|fetch)_/.test(tool.type);

const NO_WEB_NOTE = "Web search is unavailable right now: answer from what you know and say it may be out of date.";

/** the request's tools and system for these flags; the same flags always give the same bytes, so a turn's prefix never changes */
function toolPrefix(req: ClaudeToolRequest, flags: ApiFlags): { tools: Anthropic.Beta.BetaToolUnion[]; system: Anthropic.Beta.BetaTextBlockParam[] } {
  let tools = req.tools;
  let system = req.system.map((block, i) => (i === 0 ? { ...block, cache_control: promptCache(req.job) } : block));
  if (!flags.web && tools.some(isWebTool)) {
    tools = tools.filter((tool) => !isWebTool(tool));
    system = [...system, { type: "text", text: NO_WEB_NOTE }];
  }
  if (!flags.strict) {
    tools = tools.map((tool) => {
      if (!("strict" in tool)) return tool;
      const { strict: _strict, ...rest } = tool;
      return rest as Anthropic.Beta.BetaToolUnion;
    });
  }
  return { tools, system };
}

const STRICT_400 = /schema.*(complex|compil)|compiled grammar|\bstrict\b/i;

/** the optional part a 400 is about, when this request sent it */
function refusedPart(err: unknown, sent: ApiFlags): keyof ApiFlags | null {
  if (!(err instanceof Anthropic.BadRequestError)) return null;
  if (sent.fallbacks && /fallback/i.test(err.message)) return "fallbacks";
  if (sent.web && /web_(search|fetch)/i.test(err.message)) return "web";
  if (sent.strict && STRICT_400.test(err.message)) return "strict";
  return null;
}

/** later turns of this process start without that part; logged once */
function rememberRefused(part: keyof ApiFlags, job: ToolJob, model: string, err: unknown) {
  const line = { job, model, err: err instanceof Error ? err.message : String(err) };
  if (part === "fallbacks") {
    if (!fallbacksRefused.has(model)) logger.warn(line, "Claude refused the server-side fallback option for this model; its declined requests now come back as refusals");
    fallbacksRefused.add(model);
  } else if (part === "strict") {
    if (!strictRefused.has(job)) logger.warn(line, "Claude refused the strict tool schemas; tool inputs are checked only by ZARU from now on");
    strictRefused.add(job);
  } else {
    if (!webRefused) logger.warn(line, "Claude refused the web tools (switched off for this Anthropic organization?); ZARU answers without web search from now on");
    webRefused = true;
  }
}

/** Anthropic's spend and usage limits, whatever status they come with */
const USAGE_LIMIT = /reached your (?:specified )?(?:workspace )?API usage limits/i;

/** why a request failed: an error that arrives inside a stream has no HTTP status, only its type */
function requestFailure(err: unknown): ClaudeError {
  if (err instanceof Anthropic.APIError) {
    if (err.errorCode === "enforced_spend_limit_reached" || USAGE_LIMIT.test(err.message)) return new ClaudeError("billing", err.message, err);
    if (err.status === undefined) {
      if (err.type === "overloaded_error" || err.type === "api_error" || err.type === "timeout_error") return new ClaudeError("overloaded", err.message, err);
      if (err.type === "rate_limit_error") return new ClaudeError("rate_limited", err.message, err);
      if (err.type === "billing_error") return new ClaudeError("billing", err.message, err);
    }
  }
  return classify(err);
}

/**
 * One streamed request of a tool loop. Resolves with the message whatever its stop_reason, a refusal included (the
 * loop decides); throws ClaudeError for everything else. What it cost is on the ledger either way.
 */
export async function claudeToolRequest(req: ClaudeToolRequest): Promise<ClaudeToolResponse> {
  const api = anthropic();
  refuseWhenBlocked(req.job);
  const model = modelFor(req.job);
  const effort = effortFor(req.job);
  const call = CALL[req.job];
  const started = Date.now();
  const progressNotes = ON.test(process.env.AI_PROGRESS_NOTES?.trim() ?? "") && /^claude-(opus|sonnet)-5-5$/.test(model);
  const flags: ApiFlags = { ...req.flags, fallbacks: req.flags.fallbacks && offersFallbacks(model) };
  /** what an attempt cost that broke off or came back unreadable */
  const lost: Spent = { costUsd: 0, webSearches: 0 };
  let lostTokens: Tokens = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 };
  let lostModel = model;

  const attempt = async (): Promise<Anthropic.Beta.BetaMessage> => {
    const { tools, system } = toolPrefix(req, flags);
    const betas: Anthropic.Beta.AnthropicBeta[] = [];
    // a request Claude's safety classifiers decline is retried server-side on Anthropic's recommended model
    if (flags.fallbacks) betas.push("server-side-fallback-2026-07-01");
    if (progressNotes) betas.push("thinking-display-updates-2026-08-18");
    const stream = api.beta.messages.stream(
      {
        model,
        max_tokens: req.maxTokens,
        system,
        tools,
        tool_choice: { type: "auto" },
        messages: req.messages,
        // caches the growing end of the conversation; system[0] carries its own breakpoint
        cache_control: { type: "ephemeral" },
        ...(acceptsEffort(model) ? { output_config: { effort } } : {}),
        ...(progressNotes ? { thinking: { type: "adaptive" as const, display: "updates" as const } } : {}),
        ...(flags.fallbacks ? { fallbacks: "default" as const } : {}),
        ...(req.container ? { container: req.container } : {}),
        ...(betas.length ? { betas } : {}),
      },
      { timeout: call.timeoutMs, maxRetries: call.maxRetries, signal: req.signal, streamIdleTimeout: req.streamIdleMs },
    );
    // the SDK's own text snapshot covers one block; citations split an answer into many
    const said = answerText();
    let written = 0;
    stream.on("text", (delta) => {
      written += delta.length;
      const soFar = said.add(delta);
      if (soFar) req.onText?.(delta, soFar);
    });
    stream.on("thinking", (delta, snapshot) => {
      written += delta.length;
      req.onThinking?.(snapshot);
    });
    stream.on("inputJson", (partial) => void (written += partial.length));
    stream.on("streamEvent", (event) => {
      if (event.type !== "content_block_start") return;
      const block = event.content_block;
      said.block(block.type);
      req.onBlockStart?.("name" in block && typeof block.name === "string" ? { type: block.type, name: block.name } : { type: block.type });
    });
    try {
      return await stream.finalMessage();
    } catch (err) {
      // Stop, the deadline or a broken stream
      const cost = costSoFar(stream.currentMessage, written, model);
      if (cost) {
        lostModel = cost.model;
        lostTokens = addTokens(lostTokens, cost.used);
        lost.webSearches += cost.used.webSearches;
        lost.costUsd += cost.used.costUsd;
      }
      throw err;
    }
  };

  const release = reserveSpend(model, promptChars(req.system, req.tools, req.messages), req.maxTokens);
  let message: Anthropic.Beta.BetaMessage | undefined;
  /** the parts dropped so far; other turns learn of them only once a request without them was answered */
  const dropped: Array<{ part: keyof ApiFlags; err: unknown }> = [];
  try {
    let reissued = false;
    while (!message) {
      try {
        message = await attempt();
      } catch (err) {
        if (req.signal.aborted) throw err;
        const part = refusedPart(err, flags);
        if (part) {
          // a 400 is not billed, and before the turn's first answer nothing depends on the exact tools yet
          if (!req.ladder) throw new ClaudeError("error", (err as Error).message, err);
          flags[part] = false;
          dropped.push({ part, err });
          continue;
        }
        // tool input that isn't JSON rejects with a plain AnthropicError: ask once more. API errors are never retried here.
        if (!reissued && err instanceof Anthropic.AnthropicError && !(err instanceof Anthropic.APIError)) {
          reissued = true;
          logger.debug({ job: req.job, model, err: err.message }, "Claude sent a tool call that could not be read; asking again");
          continue;
        }
        throw err;
      }
    }
  } catch (err) {
    if (lost.costUsd) countCost(req, lostModel, { ...lostTokens, ...lost });
    const stopped = req.signal.aborted;
    const failure = stopped ? new ClaudeError("error", "the request was stopped", err) : requestFailure(err);
    if (lost.costUsd) failure.spent = lost;
    if (stopped) logger.debug({ job: req.job, model, ms: Date.now() - started, turnId: req.turnId }, "Claude call stopped");
    else logFailure(req.job, model, failure, started);
    throw failure;
  } finally {
    release();
  }

  for (const { part, err } of dropped) rememberRefused(part, req.job, model, err);

  const ms = Date.now() - started;
  const answeredWith = message.usage.server_tool_use?.web_search_requests ?? 0;
  const webSearches = lost.webSearches + answeredWith;
  const cost = lost.costUsd + callCostUsd(model, message.model, message.usage as TokenUsage & { iterations?: Iteration[] | null }) + webSearchCostUsd(answeredWith);
  countCost(req, message.model || model, { ...addTokens(tokensOf(message.usage), lostTokens), webSearches, costUsd: cost });
  const fellBack = (message.usage.iterations ?? []).some((it) => it.type === "fallback_message");
  logger.info(
    {
      job: req.job,
      model: message.model,
      effort,
      ms,
      in: message.usage.input_tokens,
      cacheRead: message.usage.cache_read_input_tokens ?? 0,
      cacheWrite: message.usage.cache_creation_input_tokens ?? 0,
      out: message.usage.output_tokens,
      stop: message.stop_reason,
      fellBack: fellBack || undefined,
      webSearches: webSearches || undefined,
      costUsd: Number(cost.toFixed(5)),
      todayUsd: Number(ledger.current().usd.toFixed(4)),
      guildId: req.guildId,
      turnId: req.turnId,
    },
    "claude call",
  );
  return { message, model: message.model, costUsd: cost, ms, webSearches, fellBack, flags };
}
