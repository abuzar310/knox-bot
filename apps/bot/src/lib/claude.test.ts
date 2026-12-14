import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { DEFAULT_MODEL, SpendLedger, callCostUsd, costUsd, dailyBudgetUsd, effortFor, modelFor, toClaudeSchema } from "./claude.js";
import { aiProvider } from "./ai-moderation.js";
import { PLAN_SCHEMA } from "./assistant/actions.js";

describe("model and effort per job", () => {
  it("uses Claude Opus 5.5 for every job by default", () => {
    for (const job of ["chat", "plan", "scan", "moderation"] as const) expect(modelFor(job, {})).toBe(DEFAULT_MODEL);
    expect(DEFAULT_MODEL).toBe("claude-opus-5-5");
  });

  it("lets one job, or all of them, use another model", () => {
    expect(modelFor("chat", { CLAUDE_MODEL: "claude-sonnet-5-5" })).toBe("claude-sonnet-5-5");
    expect(modelFor("moderation", { CLAUDE_MODEL: "claude-sonnet-5-5", CLAUDE_MODERATION_MODEL: "claude-haiku-5-5" })).toBe("claude-haiku-5-5");
  });

  it("keeps chat and moderation quick and gives planning more thought", () => {
    expect(effortFor("chat", {})).toBe("low");
    expect(effortFor("moderation", {})).toBe("low");
    expect(effortFor("plan", {})).toBe("medium");
    expect(effortFor("plan", { CLAUDE_PLAN_EFFORT: "HIGH" })).toBe("high");
    expect(effortFor("chat", { CLAUDE_EFFORT: "nonsense" })).toBe("low");
  });
});

describe("cost", () => {
  it("prices Claude Opus 5.5 at $4 in, $20 out, $5 cache write and $0.20 cache read per million", () => {
    expect(costUsd("claude-opus-5-5", { input_tokens: 1_000_000, output_tokens: 0 })).toBeCloseTo(4);
    expect(costUsd("claude-opus-5-5", { input_tokens: 0, output_tokens: 1_000_000 })).toBeCloseTo(20);
    expect(costUsd("claude-opus-5-5", { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 1_000_000, cache_read_input_tokens: 1_000_000 })).toBeCloseTo(5.2);
  });

  it("prices an unknown model like the dearest one, so the ceiling errs safe", () => {
    expect(costUsd("claude-something-new", { input_tokens: 1_000_000, output_tokens: 0 })).toBeCloseTo(10);
  });

  it("prices each model's share when a declined call fell back to another model", () => {
    const usage = {
      input_tokens: 2_000,
      output_tokens: 1_000,
      iterations: [
        { type: "message", model: null, input_tokens: 1_000, output_tokens: 0 },
        { type: "fallback_message", model: "claude-opus-4-8", input_tokens: 1_000, output_tokens: 1_000 },
      ],
    };
    // 1k in at Opus 5.5 ($0.004) + 1k in and 1k out at Opus 4.8 ($0.005 + $0.025)
    expect(callCostUsd("claude-opus-5-5", "claude-opus-4-8", usage)).toBeCloseTo(0.034, 6);
    expect(callCostUsd("claude-opus-5-5", "claude-opus-5-5", { input_tokens: 1_000, output_tokens: 100 })).toBeCloseTo(0.006, 6);
  });
});

describe("daily budget", () => {
  it("defaults to $5, takes a number, and 'off' removes it", () => {
    expect(dailyBudgetUsd({})).toBe(5);
    expect(dailyBudgetUsd({ AI_DAILY_BUDGET_USD: "2.5" })).toBe(2.5);
    expect(dailyBudgetUsd({ AI_DAILY_BUDGET_USD: "off" })).toBeNull();
    expect(dailyBudgetUsd({ AI_DAILY_BUDGET_USD: "lots" })).toBe(5);
  });

  it("adds up the day, starts again at midnight UTC, and survives a restart", () => {
    const file = path.join(mkdtempSync(path.join(tmpdir(), "zaru-spend-")), "spend.json");
    let now = new Date("2026-12-14T10:00:00Z");
    const ledger = new SpendLedger(file, () => now);
    ledger.add(0.25);
    ledger.add(0.5);
    expect(ledger.current()).toMatchObject({ day: "2026-12-14", usd: 0.75, calls: 2 });
    expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({ usd: 0.75 });

    const restarted = new SpendLedger(file, () => now);
    expect(restarted.current().usd).toBeCloseTo(0.75);

    now = new Date("2026-12-15T00:00:01Z");
    expect(restarted.current()).toMatchObject({ day: "2026-12-15", usd: 0, calls: 0 });
  });
});

describe("structured output schema", () => {
  it("closes every object, lower-cases types and drops what Claude does not accept", () => {
    const out = toClaudeSchema({
      type: "OBJECT",
      propertyOrdering: ["a"],
      properties: { a: { type: "STRING", maxLength: 5 }, n: { type: "integer", minimum: 0 }, list: { type: "array", minItems: 2, items: { type: "object", properties: { x: { type: "string", enum: ["p", "q"] } }, required: ["x"] } } },
      required: ["a"],
    });
    expect(out).toEqual({
      type: "object",
      properties: { a: { type: "string" }, n: { type: "integer" }, list: { type: "array", items: { type: "object", properties: { x: { type: "string", enum: ["p", "q"] } }, required: ["x"], additionalProperties: false } } },
      required: ["a"],
      additionalProperties: false,
    });
  });

  it("keeps the planner's keep argument, which purge uses", () => {
    const schema = toClaudeSchema(PLAN_SCHEMA) as { properties: { actions: { items: { properties: { args: { properties: Record<string, unknown>; additionalProperties: boolean } } } } } };
    const args = schema.properties.actions.items.properties.args;
    expect(args.properties.keep).toEqual({ type: "integer" });
    expect(args.additionalProperties).toBe(false);
  });
});

describe("provider order", () => {
  it("uses Claude whenever its key is set, unless AI_PROVIDER says otherwise", () => {
    expect(aiProvider({ ANTHROPIC_API_KEY: "k", GEMINI_API_KEY: "g", OPENAI_API_KEY: "o" })).toBe("anthropic");
    expect(aiProvider({ ANTHROPIC_API_KEY: "k", GEMINI_API_KEY: "g", AI_PROVIDER: "gemini" })).toBe("gemini");
    expect(aiProvider({ GEMINI_API_KEY: "g", AI_PROVIDER: "claude" })).toBe("gemini");
    expect(aiProvider({})).toBeNull();
  });
});
