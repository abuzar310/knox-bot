import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { DEFAULT_MODEL, SpendLedger, acceptsEffort, budgetBlock, callCostUsd, costUsd, dailyBudgetUsd, effortFor, moderationShare, modelFor, offersFallbacks, toClaudeSchema } from "./claude.js";
import { aiProvider } from "./ai-moderation.js";
import { PLAN_SCHEMA } from "./assistant/actions.js";

describe("model and effort per job", () => {
  it("uses Claude Opus 5.5 for every job by default", () => {
    for (const job of ["chat", "plan", "scan", "moderation", "agent", "answer", "deep"] as const) expect(modelFor(job, {})).toBe(DEFAULT_MODEL);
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
    const each = { input_tokens: 1_000_000, output_tokens: 1_000_000, cache_creation_input_tokens: 2_000_000, cache_read_input_tokens: 1_000_000, cache_creation: { ephemeral_1h_input_tokens: 1_000_000 } };
    expect(costUsd("claude-opus-5-6", each)).toBeCloseTo(4 + 20 + 5 + 8 + 0.2);
    expect(costUsd("claude-sonnet-5-6", each)).toBeCloseTo(2 + 10 + 2.5 + 4 + 0.1);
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
    expect(ledger.add(0.25, "moderation")).toBe("2026-12-14");
    ledger.add(0.5, "plan");
    expect(ledger.current()).toMatchObject({ day: "2026-12-14", usd: 0.75, calls: 2, byJob: { moderation: 0.25, plan: 0.5 } });
    expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({ usd: 0.75, byJob: { moderation: 0.25 } });

    const restarted = new SpendLedger(file, () => now);
    expect(restarted.current().usd).toBeCloseTo(0.75);
    expect(restarted.current().byJob.moderation).toBeCloseTo(0.25);

    now = new Date("2026-12-15T00:00:01Z");
    expect(restarted.current()).toMatchObject({ day: "2026-12-15", usd: 0, calls: 0, byJob: {} });
    expect(restarted.add(0.1, "deep")).toBe("2026-12-15");
    expect(new SpendLedger(null, () => now).add(0.1, "deep")).toBe("2026-12-15");
  });

  it("finds a day again after the clock was on another one, also from the file", () => {
    const file = path.join(mkdtempSync(path.join(tmpdir(), "zaru-spend-")), "spend.json");
    let now = new Date("2026-12-14T10:00:00Z");
    const ledger = new SpendLedger(file, () => now);
    ledger.add(4.9, "agent");
    now = new Date("2026-12-15T10:00:00Z");
    ledger.add(0.1, "agent");
    expect(new SpendLedger(file, () => new Date("2026-12-14T10:00:00Z")).current()).toMatchObject({ usd: 4.9, calls: 1, byJob: { agent: 4.9 } });
    now = new Date("2026-12-14T10:00:00Z");
    expect(ledger.current()).toMatchObject({ day: "2026-12-14", usd: 4.9 });
    now = new Date("2026-12-15T10:00:00Z");
    expect(ledger.current()).toMatchObject({ day: "2026-12-15", usd: 0.1 });
  });

  it("starts at zero rather than trusting a broken file", () => {
    const file = path.join(mkdtempSync(path.join(tmpdir(), "zaru-spend-")), "spend.json");
    writeFileSync(file, '{"day":"2026-12-14","usd":"lots"');
    expect(new SpendLedger(file, () => new Date("2026-12-14T10:00:00Z")).current().usd).toBe(0);
  });

  it("stops moderation at its share so instructions and chat keep the rest", () => {
    const day = (usd: number, moderation: number) => ({ day: "2026-12-14", usd, calls: 1, byJob: { moderation } });
    expect(moderationShare({})).toBe(0.5);
    expect(moderationShare({ AI_MODERATION_SHARE: "0.2" })).toBe(0.2);
    expect(moderationShare({ AI_MODERATION_SHARE: "7" })).toBe(0.5);
    expect(budgetBlock("moderation", day(2.5, 2.5), 5, 0.5)).toBe("moderation share");
    expect(budgetBlock("plan", day(2.5, 2.5), 5, 0.5)).toBeNull();
    expect(budgetBlock("chat", day(5, 2.5), 5, 0.5)).toBe("budget");
    expect(budgetBlock("moderation", day(100, 100), null, 0.5)).toBeNull();
  });
});

describe("effort", () => {
  it("is sent only to models that accept it", () => {
    for (const model of ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5", "claude-opus-4-8", "claude-sonnet-4-6", "claude-opus-4-5"]) expect(acceptsEffort(model)).toBe(true);
    for (const model of ["claude-haiku-4-5", "claude-sonnet-4-5", "claude-3-7-sonnet-latest"]) expect(acceptsEffort(model)).toBe(false);
  });
});

describe("server-side fallbacks", () => {
  it("are sent only to models that have them", () => {
    for (const model of ["claude-opus-5-5", "claude-opus-5", "claude-sonnet-5-5", "claude-fable-5-2", "claude-mythos-5-1"]) expect(offersFallbacks(model)).toBe(true);
    // Haiku 5.5 has no server-side fallback; older models predate the option
    for (const model of ["claude-haiku-5-5", "claude-sonnet-5", "claude-opus-4-6", "claude-opus-4-8", "claude-haiku-4-5"]) expect(offersFallbacks(model)).toBe(false);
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
