// ZARU's one door to Claude. Every Claude call goes through here, on the official SDK (@anthropic-ai/sdk).
// It picks the model and effort for each job, asks for JSON with structured outputs, opts into the server-side
// fallback when a request is declined, caches system prompts that never change, and counts what each call costs
// against a daily dollar ceiling (AI_DAILY_BUDGET_USD), kept on disk so a restart does not reset the day's total.
import Anthropic from "@anthropic-ai/sdk";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { logger } from "../logger.js";

/** what the call is for: each job has its own model (default Claude Opus 5.5), effort and time limit */
export type ClaudeJob = "chat" | "plan" | "scan" | "moderation";
export type Effort = "low" | "medium" | "high" | "xhigh" | "max";
export type JsonSchema = Record<string, unknown>;

export const DEFAULT_MODEL = "claude-opus-5-5";

/** chat and moderation want a fast answer; planning server changes and reading a whole server want more thought */
const DEFAULT_EFFORT: Record<ClaudeJob, Effort> = { chat: "low", plan: "medium", scan: "medium", moderation: "low" };

/** thinking is always on and counts toward max_tokens, so each call gets room for it on top of the answer */
const THINKING_ROOM: Record<Effort, number> = { low: 2_000, medium: 8_000, high: 16_000, xhigh: 24_000, max: 32_000 };

const TIMEOUT_MS: Record<ClaudeJob, number> = { chat: 60_000, plan: 120_000, scan: 120_000, moderation: 20_000 };

const EFFORTS = new Set<string>(["low", "medium", "high", "xhigh", "max"]);

type Env = Record<string, string | undefined>;

/** CLAUDE_<JOB>_MODEL, then CLAUDE_MODEL, then Claude Opus 5.5 */
export function modelFor(job: ClaudeJob, env: Env = process.env): string {
  return env[`CLAUDE_${job.toUpperCase()}_MODEL`]?.trim() || env.CLAUDE_MODEL?.trim() || DEFAULT_MODEL;
}

/** CLAUDE_<JOB>_EFFORT, then CLAUDE_EFFORT, then the job's default */
export function effortFor(job: ClaudeJob, env: Env = process.env): Effort {
  const raw = (env[`CLAUDE_${job.toUpperCase()}_EFFORT`] || env.CLAUDE_EFFORT || "").trim().toLowerCase();
  return EFFORTS.has(raw) ? (raw as Effort) : DEFAULT_EFFORT[job];
}

// ---------------------------------------------------------------- cost

/** US dollars per million tokens. An unknown model is priced like the dearest one here, so the ceiling errs safe. */
type Price = { input: number; output: number; cacheWrite: number; cacheRead: number };
const PRICES: Array<[RegExp, Price]> = [
  [/^claude-opus-5-5/, { input: 4, output: 20, cacheWrite: 5, cacheRead: 0.2 }],
  [/^claude-opus-(5|4-[678])/, { input: 5, output: 25, cacheWrite: 6.25, cacheRead: 0.5 }],
  [/^claude-sonnet-5-5/, { input: 2, output: 10, cacheWrite: 2.5, cacheRead: 0.1 }],
  [/^claude-sonnet-5/, { input: 2, output: 10, cacheWrite: 2.5, cacheRead: 0.2 }],
  [/^claude-sonnet-4-6/, { input: 3, output: 15, cacheWrite: 3.75, cacheRead: 0.3 }],
  [/^claude-haiku-5-5/, { input: 0.1, output: 0.5, cacheWrite: 0.125, cacheRead: 0.01 }],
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
};

/** dollars for one model's share of a call; output_tokens already includes the thinking */
export function costUsd(model: string, usage: TokenUsage): number {
  const p = priceOf(model);
  const millions =
    usage.input_tokens * p.input +
    usage.output_tokens * p.output +
    (usage.cache_creation_input_tokens ?? 0) * p.cacheWrite +
    (usage.cache_read_input_tokens ?? 0) * p.cacheRead;
  return millions / 1_000_000;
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

type Day = { day: string; usd: number; calls: number };

/** today's spend, on disk when a file is given so a restart does not reset it */
export class SpendLedger {
  private state: Day | null = null;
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
        const saved = JSON.parse(readFileSync(this.file, "utf8")) as Partial<Day>;
        if (saved.day === day && typeof saved.usd === "number") this.state = { day, usd: saved.usd, calls: Number(saved.calls) || 0 };
      } catch {
        // no file yet, or an unreadable one: start the day at zero
      }
    }
    if (!this.state || this.state.day !== day) this.state = { day, usd: 0, calls: 0 };
    return this.state;
  }

  add(usd: number) {
    const day = this.current();
    day.usd += usd;
    day.calls += 1;
    if (!this.file) return;
    try {
      writeFileSync(this.file, JSON.stringify(day));
    } catch (err) {
      logger.debug({ err, file: this.file }, "could not save the AI spend file");
    }
  }
}

const ledger = new SpendLedger(process.env.AI_SPEND_FILE || path.resolve(process.cwd(), ".ai-spend.json"));

/** what Claude has cost today (UTC), for logs and staff commands */
export function claudeSpendToday() {
  const day = ledger.current();
  return { day: day.day, usd: day.usd, calls: day.calls, budgetUsd: dailyBudgetUsd() };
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

/** false once the API has rejected the server-side fallback option (e.g. an account without that beta) */
let fallbacksAccepted = true;

// ---------------------------------------------------------------- the call

export type ClaudeFailure = "no_key" | "budget" | "refusal" | "max_tokens" | "empty" | "rate_limited" | "overloaded" | "billing" | "auth" | "bad_request" | "network" | "error";

export class ClaudeError extends Error {
  constructor(
    readonly reason: ClaudeFailure,
    message: string,
    readonly detail?: unknown,
  ) {
    super(message);
    this.name = "ClaudeError";
  }

  /** Anthropic is busy, not broken: worth pausing and trying again later */
  get retryLater() {
    return this.reason === "rate_limited" || this.reason === "overloaded";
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
  /** for the logs */
  guildId?: string;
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
  // most specific first: OverloadedError is an InternalServerError, and every connection error is an APIError
  if (err instanceof Anthropic.RateLimitError) return new ClaudeError("rate_limited", message, err);
  if (err instanceof Anthropic.OverloadedError || err instanceof Anthropic.InternalServerError) return new ClaudeError("overloaded", message, err);
  if (err instanceof Anthropic.AuthenticationError || err instanceof Anthropic.PermissionDeniedError) return new ClaudeError("auth", message, err);
  if (err instanceof Anthropic.APIConnectionError) return new ClaudeError("network", message, err);
  if (err instanceof Anthropic.APIError && err.status === 402) return new ClaudeError("billing", message, err);
  if (err instanceof Anthropic.BadRequestError) return new ClaudeError("bad_request", message, err);
  return new ClaudeError("error", message, err);
}

let lastBudgetWarning = "";
let lastAuthWarning = 0;

/** one question to Claude; throws ClaudeError when there is no usable answer */
export async function askClaude(req: ClaudeRequest): Promise<ClaudeAnswer> {
  const api = anthropic();
  const budget = dailyBudgetUsd();
  const spent = ledger.current();
  if (budget !== null && spent.usd >= budget) {
    if (lastBudgetWarning !== spent.day) {
      lastBudgetWarning = spent.day;
      logger.warn({ spentUsd: Number(spent.usd.toFixed(4)), budgetUsd: budget, calls: spent.calls }, "Claude daily budget reached: AI answers pause until 00:00 UTC (raise AI_DAILY_BUDGET_USD to change)");
    }
    throw new ClaudeError("budget", `daily budget of $${budget} reached`);
  }

  const model = modelFor(req.job);
  const effort = effortFor(req.job);
  const started = Date.now();

  const send = (structured: boolean, fallbacks: boolean) => {
    const system = req.schema && !structured ? `${req.system}\nAnswer with one JSON object only, matching this schema: ${schemaText(req.schema)}` : req.system;
    return api.beta.messages.create(
      {
        model,
        max_tokens: req.answerTokens + THINKING_ROOM[effort],
        system: [{ type: "text", text: system, ...(req.stableSystem ? { cache_control: { type: "ephemeral" as const } } : {}) }],
        messages: [{ role: "user", content: req.user }],
        output_config: { effort, ...(structured && req.schema ? { format: { type: "json_schema" as const, schema: toClaudeSchema(req.schema) as JsonSchema } } : {}) },
        // a request Claude's safety classifiers decline is retried server-side on Anthropic's recommended model
        ...(fallbacks ? { betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" as const } : {}),
      },
      { timeout: TIMEOUT_MS[req.job], maxRetries: req.job === "moderation" ? 1 : 2 },
    );
  };

  let res: Awaited<ReturnType<typeof send>> | undefined;
  const wantStructured = Boolean(req.schema && !schemaRefused.has(req.schema));
  // A 400 is not billed. When one comes back, the optional parts most likely to be refused (the fallback option and
  // the schema) are dropped one at a time, then together; whichever drop made the call work is remembered, so the
  // next call does not pay for the same 400.
  const variants: Array<[structured: boolean, fallbacks: boolean]> = [[wantStructured, fallbacksAccepted]];
  if (fallbacksAccepted) variants.push([wantStructured, false]);
  if (wantStructured) variants.push([false, fallbacksAccepted]);
  if (fallbacksAccepted && wantStructured) variants.push([false, false]);
  try {
    let firstError: unknown;
    for (const [structured, fallbacks] of variants) {
      try {
        res = await send(structured, fallbacks);
      } catch (err) {
        if (!(err instanceof Anthropic.BadRequestError)) throw err;
        firstError ??= err;
        continue;
      }
      if (fallbacks !== fallbacksAccepted) {
        fallbacksAccepted = false;
        logger.warn({ job: req.job, err: (firstError as Error).message }, "Claude refused the server-side fallback option; declined requests now come back as refusals");
      }
      if (req.schema && structured !== wantStructured) {
        schemaRefused.add(req.schema);
        logger.warn({ job: req.job, err: (firstError as Error).message }, "Claude refused the JSON schema; asking with the schema in the prompt from now on");
      }
      break;
    }
    if (!res) throw firstError;
  } catch (err) {
    const failure = classify(err);
    if (failure.reason === "auth" && Date.now() - lastAuthWarning > 10 * 60_000) {
      lastAuthWarning = Date.now();
      logger.error({ err: failure.message }, "Claude rejected the API key: check ANTHROPIC_API_KEY");
    } else {
      logger.warn({ job: req.job, model, reason: failure.reason, err: failure.message, ms: Date.now() - started }, "Claude call failed");
    }
    throw failure;
  }

  const ms = Date.now() - started;
  const cost = callCostUsd(model, res.model, res.usage as TokenUsage & { iterations?: Iteration[] | null });
  ledger.add(cost);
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
