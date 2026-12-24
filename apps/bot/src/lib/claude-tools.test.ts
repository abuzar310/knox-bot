import { readFileSync, rmSync } from "node:fs";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const sdk = vi.hoisted(() => {
  // claude.ts reads both when it is loaded; the ledger must never be the bot's real one
  const file = `${process.env.TMPDIR ?? process.env.TEMP ?? "/tmp"}/zaru-claude-tools-${process.pid}-${Date.now()}.json`;
  process.env.AI_SPEND_FILE = file;
  process.env.ANTHROPIC_API_KEY = "test-key";
  return { file, calls: [] as Array<{ params: Record<string, any>; options: Record<string, any> }>, answer: null as null | ((params: any, options: any) => unknown) };
});

vi.mock("@anthropic-ai/sdk", async (original) => {
  const actual = await original<typeof import("@anthropic-ai/sdk")>();
  class FakeAnthropic extends actual.default {
    constructor(options: any) {
      super(options);
      (this as any).beta = {
        messages: {
          stream: (params: any, opts: any) => {
            sdk.calls.push({ params: structuredClone(params), options: opts });
            return sdk.answer!(params, opts);
          },
          countTokens: async (params: any) => {
            sdk.calls.push({ params: structuredClone(params), options: {} });
            return { input_tokens: 1_234 };
          },
        },
      };
    }
  }
  return { ...actual, default: FakeAnthropic, Anthropic: FakeAnthropic };
});

import Anthropic from "@anthropic-ai/sdk";
import { fallbackBlock, fakeStream, message, says, text, thinking, toolUse, webSearch, webSearchError } from "./agent/testing/fake-claude.js";
import {
  ClaudeError,
  askClaude,
  blockedFor,
  budgetShares,
  claudeOnlyBusy,
  claudePausedUntil,
  claudeSpendToday,
  claudeToolRequest,
  costUsd,
  countToolTokens,
  currentApiFlags,
  effortFor,
  modelFor,
  webSearchCostUsd,
  type ClaudeToolRequest,
} from "./claude.js";

const AI_KEYS = /^(CLAUDE_|AI_(?!SPEND_FILE))/;
const saved = { ...process.env };

const spent = () => claudeSpendToday().usd;

function setEnv(env: Record<string, string>) {
  for (const key of Object.keys(process.env)) if (AI_KEYS.test(key)) delete process.env[key];
  Object.assign(process.env, env);
}

const OWNER_PC = { CLAUDE_PLAN_MODEL: "claude-sonnet-5-5", CLAUDE_CHAT_MODEL: "claude-haiku-5-5" };

beforeEach(() => {
  setEnv({ ...OWNER_PC, AI_DAILY_BUDGET_USD: "off" });
  sdk.calls.length = 0;
  sdk.answer = () => fakeStream(says("hi"));
});
afterEach(() => {
  vi.useRealTimers();
});
afterAll(() => {
  for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
  Object.assign(process.env, saved);
  rmSync(sdk.file, { force: true });
  rmSync(`${sdk.file}.tmp`, { force: true });
});

const WEB = { type: "web_search_20260318", name: "web_search", max_uses: 3 } as unknown as Anthropic.Beta.BetaToolUnion;
const LOOKUP = { name: "lookup", description: "x", strict: true, input_schema: { type: "object", properties: {}, additionalProperties: false } } as unknown as Anthropic.Beta.BetaToolUnion;

function request(over: Partial<ClaudeToolRequest> = {}): ClaudeToolRequest {
  const job = over.job ?? "agent";
  return {
    job,
    system: [{ type: "text", text: "prompt" }, { type: "text", text: "<zaru_context>now</zaru_context>" }],
    tools: [LOOKUP, WEB],
    messages: [{ role: "user", content: "hello" }],
    maxTokens: 1_000,
    flags: { strict: true, web: true, fallbacks: true },
    ladder: true,
    signal: new AbortController().signal,
    streamIdleMs: 45_000,
    ...over,
  };
}

const badRequest = (msg: string) => new Anthropic.BadRequestError(400, { type: "error", error: { type: "invalid_request_error", message: msg } }, msg, new Headers());

/** a call that costs exactly this much, by output tokens of Haiku ($0.50 per million) */
async function spend(usd: number, job: "agent" | "answer" = "answer") {
  const budget = process.env.AI_DAILY_BUDGET_USD;
  const model = process.env.CLAUDE_ANSWER_MODEL;
  process.env.AI_DAILY_BUDGET_USD = "off";
  process.env.CLAUDE_ANSWER_MODEL = "claude-haiku-5-5";
  sdk.answer = () => fakeStream(says("x", { model: "claude-haiku-5-5", usage: { input_tokens: 0, output_tokens: Math.round((usd / 0.5) * 1_000_000) } }));
  await claudeToolRequest(request({ job }));
  sdk.answer = () => fakeStream(says("hi"));
  sdk.calls.length = 0;
  process.env.AI_DAILY_BUDGET_USD = budget;
  if (model === undefined) delete process.env.CLAUDE_ANSWER_MODEL;
  else process.env.CLAUDE_ANSWER_MODEL = model;
}

describe("which model answers whom", () => {
  it("gives staff the planner's model and members the chat's, both at medium effort", () => {
    expect(modelFor("agent", OWNER_PC)).toBe("claude-sonnet-5-5");
    expect(modelFor("answer", OWNER_PC)).toBe("claude-haiku-5-5");
    expect(effortFor("agent", OWNER_PC)).toBe("medium");
    expect(effortFor("answer", OWNER_PC)).toBe("medium");
  });

  it("lets CLAUDE_AGENT_* and CLAUDE_ANSWER_* win, then the older job, then CLAUDE_*", () => {
    const env = { ...OWNER_PC, CLAUDE_AGENT_MODEL: "claude-opus-5-5", CLAUDE_ANSWER_MODEL: "claude-sonnet-5-5", CLAUDE_AGENT_EFFORT: "high", CLAUDE_ANSWER_EFFORT: "low" };
    expect([modelFor("agent", env), modelFor("answer", env), effortFor("agent", env), effortFor("answer", env)]).toEqual(["claude-opus-5-5", "claude-sonnet-5-5", "high", "low"]);
    expect(effortFor("agent", { CLAUDE_PLAN_EFFORT: "high", CLAUDE_EFFORT: "low" })).toBe("high");
    expect(effortFor("answer", { CLAUDE_CHAT_EFFORT: "high", CLAUDE_EFFORT: "low" })).toBe("high");
    expect(modelFor("answer", { CLAUDE_MODEL: "claude-haiku-5-5" })).toBe("claude-haiku-5-5");
    expect(effortFor("agent", { CLAUDE_EFFORT: "low" })).toBe("low");
  });

  it("stays on Opus 5.5 when nothing is set", () => {
    expect(modelFor("agent", {})).toBe("claude-opus-5-5");
    expect(modelFor("answer", {})).toBe("claude-opus-5-5");
  });
});

describe("what a request sends", () => {
  it("streams with the job's model, effort, automatic tool choice and caching, and never a format", async () => {
    await claudeToolRequest(request({ container: "cont_1" }));
    const { params } = sdk.calls[0]!;
    expect(params).toMatchObject({
      model: "claude-sonnet-5-5",
      max_tokens: 1_000,
      tool_choice: { type: "auto" },
      cache_control: { type: "ephemeral" },
      output_config: { effort: "medium" },
      container: "cont_1",
      fallbacks: "default",
      betas: ["server-side-fallback-2026-07-01"],
    });
    expect(params.output_config).not.toHaveProperty("format");
    expect(params).not.toHaveProperty("temperature");
    expect(params).not.toHaveProperty("thinking");
    expect(params.system[0].cache_control).toEqual({ type: "ephemeral" });
    expect(params.system[1]).not.toHaveProperty("cache_control");
  });

  it("hands the SDK the turn's signal, the idle limit, the first-byte limit and one retry", async () => {
    const signal = new AbortController().signal;
    await claudeToolRequest(request({ signal, streamIdleMs: 45_000 }));
    expect(sdk.calls[0]!.options).toMatchObject({ timeout: 120_000, maxRetries: 1, streamIdleTimeout: 45_000 });
    expect(sdk.calls[0]!.options.signal).toBe(signal);
    await claudeToolRequest(request({ job: "answer", streamIdleMs: 30_000 }));
    expect(sdk.calls[1]!.options).toMatchObject({ timeout: 45_000, maxRetries: 1, streamIdleTimeout: 30_000 });
  });

  it("asks for a fallback only from models that have one, and only when the turn's flags allow it", async () => {
    await claudeToolRequest(request({ job: "answer" }));
    expect(sdk.calls[0]!.params).toMatchObject({ model: "claude-haiku-5-5" });
    expect(sdk.calls[0]!.params).not.toHaveProperty("fallbacks");
    expect(sdk.calls[0]!.params).not.toHaveProperty("betas");
    await claudeToolRequest(request({ flags: { strict: true, web: true, fallbacks: false } }));
    expect(sdk.calls[1]!.params).not.toHaveProperty("fallbacks");
    expect(currentApiFlags("agent").fallbacks).toBe(true);
    expect(currentApiFlags("answer").fallbacks).toBe(false);
  });

  it("switches off strict schemas, the web and the short cache by env", async () => {
    setEnv({ ...OWNER_PC, AI_DAILY_BUDGET_USD: "off", AI_STRICT_TOOLS: "off", AI_WEB: "off", AI_CACHE_TTL: "1h", AI_PROGRESS_NOTES: "on" });
    expect(currentApiFlags("agent")).toMatchObject({ strict: false, web: false });
    await claudeToolRequest(request({ flags: currentApiFlags("agent") }));
    const { params } = sdk.calls[0]!;
    expect(params.tools).toEqual([{ name: "lookup", description: "x", input_schema: LOOKUP && (LOOKUP as any).input_schema }]);
    expect(params.system.at(-1).text).toContain("Web search is unavailable");
    expect(params.system[0].cache_control).toEqual({ type: "ephemeral", ttl: "1h" });
    expect(params.thinking).toEqual({ type: "adaptive", display: "updates" });
    expect(params.betas).toContain("thinking-display-updates-2026-08-18");
    // answers keep the five-minute cache, and Haiku has no progress notes
    await claudeToolRequest(request({ job: "answer" }));
    expect(sdk.calls[1]!.params.system[0].cache_control).toEqual({ type: "ephemeral" });
    expect(sdk.calls[1]!.params).not.toHaveProperty("thinking");
  });

  it("streams every text block as one growing text, and names the blocks as they start", async () => {
    const shown: string[] = [];
    const blocks: unknown[] = [];
    const notes: string[] = [];
    sdk.answer = () => fakeStream(message([thinking("looking"), ...webSearch("x", [{ url: "https://a.example" }]), text("One "), text("two.")]));
    const res = await claudeToolRequest(request({ onText: (_d, soFar) => shown.push(soFar), onBlockStart: (b) => blocks.push(b), onThinking: (t) => notes.push(t) }));
    expect(shown.at(-1)).toBe("One two.");
    expect(shown.every((snapshot) => "One two.".startsWith(snapshot))).toBe(true);
    expect(blocks).toContainEqual({ type: "server_tool_use", name: "web_search" });
    expect(notes).toEqual(["looking"]);
    expect(res.message.stop_reason).toBe("end_turn");
  });

  it("streams a paragraph break after a search, and none where a second model carries the sentence on", async () => {
    const shown: string[] = [];
    sdk.answer = () => fakeStream(message([text("Let me look."), ...webSearch("x", [{ url: "https://a.example" }]), text("They won by"), fallbackBlock(), thinking("hm"), text(" three runs.")]));
    await claudeToolRequest(request({ onText: (_d, soFar) => shown.push(soFar) }));
    expect(shown.at(-1)).toBe("Let me look.\n\nThey won by three runs.");
    expect(shown.every((snapshot) => shown.at(-1)!.startsWith(snapshot))).toBe(true);
  });

  it("resolves with a refusal instead of throwing: the loop decides what to say", async () => {
    sdk.answer = () => fakeStream(message([], { stop: "refusal", category: "cyber" }));
    const res = await claudeToolRequest(request());
    expect(res.message.stop_reason).toBe("refusal");
    expect(res.message.stop_details).toMatchObject({ category: "cyber" });
  });
});

describe("what it costs", () => {
  it("adds exactly $0.02 for two web searches", async () => {
    sdk.answer = () => fakeStream(says("a"));
    const plain = await claudeToolRequest(request());
    sdk.answer = () => fakeStream(says("a", { webSearches: 2 }));
    const searched = await claudeToolRequest(request());
    expect(searched.webSearches).toBe(2);
    expect(searched.costUsd - plain.costUsd).toBeCloseTo(0.02, 10);
    expect(webSearchCostUsd(2)).toBe(0.02);
  });

  it("prices one-hour cache writes at twice the input price, and Haiku's long prompts on their own card", () => {
    const hour = costUsd("claude-sonnet-5-5", { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 1_000_000, cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 1_000_000 } } as never);
    const five = costUsd("claude-sonnet-5-5", { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 1_000_000 });
    expect(hour).toBeCloseTo(4, 6);
    expect(five).toBeCloseTo(2.5, 6);
    const short = costUsd("claude-haiku-5-5", { input_tokens: 100_000, output_tokens: 1_000 });
    const long = costUsd("claude-haiku-5-5", { input_tokens: 100_001, output_tokens: 1_000 });
    expect(short).toBeCloseTo(0.0105, 6);
    expect(long).toBeCloseTo(0.0525, 4);
  });

  it("puts every answer on the day's ledger, a refusal too", async () => {
    const before = spent();
    sdk.answer = () => fakeStream(message([], { stop: "refusal", usage: { input_tokens: 1_000_000, output_tokens: 0 } }));
    const res = await claudeToolRequest(request());
    expect(res.costUsd).toBeCloseTo(2, 6);
    expect(spent() - before).toBeCloseTo(2, 6);
    expect(JSON.parse(readFileSync(sdk.file, "utf8")).usd).toBeCloseTo(spent(), 6);
  });

  it("counts what a stopped answer had already cost", async () => {
    const before = spent();
    const stop = new AbortController();
    sdk.answer = (_p, options) =>
      fakeStream("hang", { signal: options.signal, aborted: () => new Anthropic.APIUserAbortError(), partial: says("half an answer", { usage: { input_tokens: 1_000_000, output_tokens: 1 } }) });
    const running = claudeToolRequest(request({ signal: stop.signal }));
    setTimeout(() => stop.abort(), 5);
    await expect(running).rejects.toMatchObject({ reason: "error", message: "the request was stopped" });
    expect(spent() - before).toBeGreaterThan(2);
    expect(spent() - before).toBeLessThan(2.001);
  });
});

describe("a request that gives no answer", () => {
  const half = () => message([...webSearch("x", [{ url: "https://a.example" }]), ...webSearch("y", [{ url: "https://b.example" }]), ...webSearchError(), text("half")], { usage: { input_tokens: 1_000_000, output_tokens: 1 } });

  it("says what it had cost, with the searches it had made", async () => {
    const before = spent();
    sdk.answer = () => fakeStream(new Anthropic.APIConnectionError({ message: "terminated" }), { partial: half() });
    const err = await claudeToolRequest(request()).catch((e: ClaudeError) => e);
    expect(err).toMatchObject({ reason: "network", spent: { webSearches: 2 } });
    expect((err as ClaudeError).spent!.costUsd).toBeCloseTo(2.02, 3);
    expect(spent() - before).toBeCloseTo((err as ClaudeError).spent!.costUsd, 6);
  });

  it("says so when it was stopped too", async () => {
    const stop = new AbortController();
    sdk.answer = (_p, options) => fakeStream("hang", { signal: options.signal, aborted: () => new Anthropic.APIUserAbortError(), partial: half() });
    const running = claudeToolRequest(request({ signal: stop.signal })).catch((e: ClaudeError) => e);
    setTimeout(() => stop.abort(), 5);
    expect(await running).toMatchObject({ message: "the request was stopped", spent: { webSearches: 2 } });
  });

  it("counts them with the answer when the second try worked", async () => {
    const answers = [
      () => fakeStream(new Anthropic.AnthropicError("Unable to parse tool parameter JSON"), { partial: half() }),
      () => fakeStream(says("ok", { webSearches: 1, usage: { input_tokens: 0, output_tokens: 0 } })),
    ];
    sdk.answer = () => answers.shift()!();
    const before = spent();
    const res = await claudeToolRequest(request());
    expect(res.webSearches).toBe(3);
    expect(res.costUsd).toBeCloseTo(2.03, 3);
    expect(spent() - before).toBeCloseTo(res.costUsd, 6);
  });
});

describe("a 400 about an optional part", () => {
  // each part stays off for the rest of the process once refused, so the order of these tests matters
  it("keeps every part for later turns when leaving it out didn't help", async () => {
    const before = currentApiFlags("agent");
    for (const why of ["tools.1: web_search and strict fallbacks were refused", "This request was restricted by your organization"]) {
      sdk.answer = () => fakeStream(badRequest(why));
      await expect(claudeToolRequest(request())).rejects.toMatchObject({ reason: "bad_request" });
      expect(currentApiFlags("agent"), why).toEqual(before);
    }
    // the last one is about none of them
    expect(sdk.calls).toHaveLength(5);
  });

  it("fails a later request of the turn instead of changing its tools", async () => {
    sdk.answer = () => fakeStream(badRequest("tools.0: strict schema is too complex"));
    await expect(claudeToolRequest(request({ ladder: false }))).rejects.toMatchObject({ reason: "error" });
    expect(sdk.calls).toHaveLength(1);
    expect(currentApiFlags("agent").strict).toBe(true);
  });

  it("drops fallbacks, then strict, on a turn's first request, and says which flags it sent", async () => {
    sdk.answer = (params) => {
      if (params.fallbacks) return fakeStream(badRequest("fallbacks: not available"));
      if (params.tools.some((t: any) => t.strict)) return fakeStream(badRequest("Schema is too complex to compile"));
      return fakeStream(says("ok"));
    };
    const res = await claudeToolRequest(request());
    expect(sdk.calls).toHaveLength(3);
    expect(res.flags).toEqual({ strict: false, web: true, fallbacks: false });
    expect(currentApiFlags("agent")).toEqual({ strict: false, web: true, fallbacks: false });
    // the caller's snapshot is not changed under it
    expect(request().flags).toEqual({ strict: true, web: true, fallbacks: true });
  });

  it("drops the web tools when the organization has them switched off, and tells Claude", async () => {
    sdk.answer = (params) => (params.tools.some((t: any) => t.type?.startsWith("web_")) ? fakeStream(badRequest("web_search is not enabled for this organization")) : fakeStream(says("ok")));
    const res = await claudeToolRequest(request({ job: "answer" }));
    expect(res.flags.web).toBe(false);
    expect(sdk.calls[1]!.params.tools).toHaveLength(1);
    expect(sdk.calls[1]!.params.system.at(-1).text).toContain("Web search is unavailable");
    expect(currentApiFlags("answer").web).toBe(false);
  });

  it("does not retry a 400 about anything else", async () => {
    sdk.answer = () => fakeStream(badRequest("messages.0.content.0.image: could not process image"));
    await expect(claudeToolRequest(request())).rejects.toMatchObject({ reason: "bad_request" });
    expect(sdk.calls).toHaveLength(1);
  });
});

describe("answers that break", () => {
  it("asks once more when a tool call isn't readable JSON, and only once", async () => {
    const answers = [new Anthropic.AnthropicError("Unable to parse tool parameter JSON"), message([toolUse("lookup")])];
    sdk.answer = () => fakeStream(answers.shift()!);
    const res = await claudeToolRequest(request());
    expect(res.message.stop_reason).toBe("tool_use");
    expect(sdk.calls).toHaveLength(2);
    sdk.answer = () => fakeStream(new Anthropic.AnthropicError("Unable to parse tool parameter JSON"));
    await expect(claudeToolRequest(request())).rejects.toBeInstanceOf(ClaudeError);
    expect(sdk.calls).toHaveLength(4);
  });

  it("names what went wrong", async () => {
    sdk.answer = () => fakeStream(new Anthropic.RateLimitError(429, undefined, "slow down", new Headers()));
    await expect(claudeToolRequest(request())).rejects.toMatchObject({ reason: "rate_limited" });
    sdk.answer = () => fakeStream(new Anthropic.APIConnectionTimeoutError());
    await expect(claudeToolRequest(request())).rejects.toMatchObject({ reason: "timeout" });
  });

  it("names what went wrong in the middle of an answer, and an account's own limit whatever its status", async () => {
    const inStream = (type: string, message = "x") => new Anthropic.APIError(undefined, { type: "error", error: { type, message } }, undefined, new Headers(), type as never);
    const limit = "You have reached your specified API usage limits. You will regain access on 2099-01-01 at 00:00 UTC.";
    const cases: Array<[Error, string]> = [
      [inStream("overloaded_error"), "overloaded"],
      [inStream("api_error"), "overloaded"],
      [inStream("timeout_error"), "overloaded"],
      [inStream("rate_limit_error"), "rate_limited"],
      [inStream("billing_error"), "billing"],
      [badRequest(limit), "billing"],
      [new Anthropic.RateLimitError(429, { type: "error", error: { type: "rate_limit_error", message: limit } }, limit, new Headers()), "billing"],
      [new Anthropic.PermissionDeniedError(403, { type: "error", error: { type: "permission_error", message: "x", details: { error_code: "enforced_spend_limit_reached" } } }, "x", new Headers()), "billing"],
      [new Anthropic.APIConnectionError({ message: "terminated" }), "network"],
    ];
    for (const [err, reason] of cases) {
      sdk.answer = () => fakeStream(err);
      await expect(claudeToolRequest(request()), reason).rejects.toMatchObject({ reason });
    }
  });
});

describe("the day's budget", () => {
  beforeEach(() => {
    // a new UTC day, so each test starts from zero
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(Date.UTC(2099, 0, ++day, 12)));
  });
  let day = 0;

  it("reads the two reserves, and ignores nonsense", () => {
    expect(budgetShares({})).toEqual({ staffReserve: 0.2, moderationReserve: 0.15 });
    expect(budgetShares({ AI_STAFF_RESERVE: "0.1", AI_MODERATION_RESERVE: "0" })).toEqual({ staffReserve: 0.1, moderationReserve: 0 });
    expect(budgetShares({ AI_STAFF_RESERVE: "lots", AI_MODERATION_RESERVE: "7" })).toEqual({ staffReserve: 0.2, moderationReserve: 0.15 });
  });

  it("stops answers at 65 % and staff at 85 %, and leaves moderation the rest", async () => {
    setEnv({ ...OWNER_PC, AI_DAILY_BUDGET_USD: "5" });
    expect([blockedFor("answer"), blockedFor("agent")]).toEqual([null, null]);
    await spend(3.24);
    expect([blockedFor("answer"), blockedFor("agent")]).toEqual([null, null]);
    await spend(0.01);
    expect([blockedFor("answer"), blockedFor("agent"), blockedFor("moderation")]).toEqual(["reserve", null, null]);
    await spend(1);
    expect([blockedFor("answer"), blockedFor("agent"), blockedFor("moderation"), blockedFor("chat")]).toEqual(["reserve", "reserve", null, null]);
    await spend(0.75);
    expect([blockedFor("answer"), blockedFor("agent"), blockedFor("moderation"), blockedFor("chat")]).toEqual(["budget", "budget", "budget", "budget"]);
  });

  it("gives a pause time exactly when a job is blocked: the next UTC midnight", async () => {
    setEnv({ ...OWNER_PC, AI_DAILY_BUDGET_USD: "5" });
    await spend(3.5);
    const midnight = Date.UTC(2099, 0, day + 1);
    for (const job of ["answer", "agent", "chat", "plan", "moderation"] as const) expect(claudePausedUntil(job) !== null).toBe(blockedFor(job) !== null);
    expect(claudePausedUntil("answer")).toBe(midnight);
    expect(claudeOnlyBusy("answer")).toBe(false);
    expect(claudePausedUntil("agent")).toBeNull();
    await expect(claudeToolRequest(request({ job: "answer" }))).rejects.toMatchObject({ reason: "budget" });
    expect(sdk.calls).toHaveLength(0);
    await expect(claudeToolRequest(request({ job: "agent" }))).resolves.toBeTruthy();
  });

  it("counts requests that are still running", async () => {
    // Haiku: 1,000,000 output tokens are $0.50, so one such request already fills 65 % of $0.70
    setEnv({ ...OWNER_PC, AI_DAILY_BUDGET_USD: "0.7" });
    const stop = new AbortController();
    sdk.answer = (_p, options) => fakeStream("hang", { signal: options.signal, aborted: () => new Anthropic.APIUserAbortError() });
    const running = claudeToolRequest(request({ job: "answer", maxTokens: 1_000_000, signal: stop.signal }));
    expect(blockedFor("answer")).toBe("reserve");
    // it opens again once the call settles, not at midnight
    expect(claudePausedUntil("answer")).toBe(Date.now() + 60_000);
    expect(claudeOnlyBusy("answer")).toBe(true);
    await expect(claudeToolRequest(request({ job: "answer" }))).rejects.toMatchObject({ reason: "budget" });
    // the older jobs keep their rule: only what is settled counts
    expect(blockedFor("chat")).toBeNull();
    stop.abort();
    await expect(running).rejects.toBeInstanceOf(ClaudeError);
    expect(blockedFor("answer")).toBeNull();
    expect(claudePausedUntil("answer")).toBeNull();
  });

  it("counts a picture as a picture, not as its base64 text", async () => {
    setEnv({ ...OWNER_PC, AI_DAILY_BUDGET_USD: "0.01" });
    const stop = new AbortController();
    sdk.answer = (_p, options) => fakeStream("hang", { signal: options.signal, aborted: () => new Anthropic.APIUserAbortError() });
    const image = { type: "image" as const, source: { type: "base64" as const, media_type: "image/png" as const, data: "A".repeat(5_000_000) } };
    const running = claudeToolRequest(request({ job: "answer", maxTokens: 10, signal: stop.signal, messages: [{ role: "user", content: [image] }] }));
    expect(blockedFor("answer")).toBeNull();
    stop.abort();
    await expect(running).rejects.toBeInstanceOf(ClaudeError);
  });

  it("still answers the older jobs through askClaude", async () => {
    sdk.answer = () => fakeStream(says("four"));
    const answer = await askClaude({ job: "plan", system: "s", user: "2+2", answerTokens: 100 });
    expect(answer.text).toBe("four");
  });
});

describe("countToolTokens", () => {
  it("counts for the job's model, without the web tools, and costs nothing", async () => {
    const before = spent();
    const own = { name: "look", description: "Looks.", input_schema: { type: "object" } } as Anthropic.Beta.BetaToolUnion;
    expect(await countToolTokens("answer", [{ type: "text", text: "prompt" }], [own, WEB])).toBe(1_234);
    expect(sdk.calls[0]!.params).toMatchObject({ model: "claude-haiku-5-5", tools: [own] });
    expect(sdk.calls[0]!.params.tools).toHaveLength(1);
    expect(spent()).toBe(before);
  });
});
