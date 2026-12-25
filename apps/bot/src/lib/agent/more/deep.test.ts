// Think harder: every limit on its own, in the order they are asked, and what the button and /ask say then.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const day = vi.hoisted(() => {
  process.env.LOG_LEVEL = "silent";
  delete process.env.AI_AGENT;
  return { mine: 0, server: 0, down: false, blocked: null as string | null, byJob: {} as Record<string, number>, byUser: new Map<string, number>() };
});
vi.mock("./counts.js", () => ({
  deepToday: async () => {
    if (day.down) throw new Error("database down");
    return { mine: day.mine, server: day.server, byUser: day.byUser };
  },
}));
vi.mock("../../claude.js", async (original) => ({
  ...(await original<typeof import("../../claude.js")>()),
  blockedFor: (job: string) => (job === "deep" ? day.blocked : null),
  claudePausedUntil: () => 1_900_000_000_000,
  claudeSpendToday: () => ({ byJob: day.byJob }),
}));

import { AGENT_LIMITS, DEEP_LIMITS } from "../flags.js";
import { createWorld, type World } from "../testing/fakes.js";
import { PLAIN_LINE, deepAllowed, deepOffered, deepProfile, resetDeepForTests } from "./deep.js";

const NOW = Date.UTC(2026, 11, 24, 15, 0);
const MIDNIGHT = Date.UTC(2026, 11, 25) / 1000;
let w: World;
beforeEach(() => {
  w = createWorld();
  Object.assign(day, { mine: 0, server: 0, down: false, blocked: null, byJob: {}, byUser: new Map() });
  resetDeepForTests();
  vi.stubEnv("AI_HOME_GUILDS", w.guild.id);
  vi.stubEnv("AI_AGENT_GUILDS", "");
  vi.stubEnv("CLAUDE_PLAN_MODEL", "claude-sonnet-5-5");
  vi.stubEnv("CLAUDE_CHAT_MODEL", "claude-haiku-5-5");
  for (const name of ["CLAUDE_MODEL", "CLAUDE_DEEP_MODEL", "CLAUDE_AGENT_MODEL", "CLAUDE_ANSWER_MODEL", "AI_DEEP_DAILY_USD"]) vi.stubEnv(name, "");
});
afterEach(() => vi.unstubAllEnvs());
const button = (guild = w.guild) => deepAllowed(w.client, guild, w.members.member.id, "refuse", { now: NOW });
const ask = (guild = w.guild) => deepAllowed(w.client, guild, w.members.member.id, "plain", { now: NOW });

describe("Think harder", () => {
  it("goes on while every limit has room", async () => {
    Object.assign(day, { mine: 1, server: 9, byJob: { deep: 0.59, answer: 2 } });
    expect(await button()).toEqual({ go: "deep" });
    expect(await ask()).toEqual({ go: "deep" });
  });

  it.each([
    ["the day's money", { blocked: "reserve" }, "Think harder is resting until <t:1900000000:t>. Try again still works."],
    ["two a day for one member", { mine: 2 }, `You've used Think harder 2 times today. It's back <t:${MIDNIGHT}:R>.`],
    ["ten a day for a server", { server: 10 }, `Think harder is used up here for today. It's back <t:${MIDNIGHT}:R>.`],
    ["its own dollars", { byJob: { deep: 0.6 } }, `Think harder is used up for today. It's back <t:${MIDNIGHT}:R>.`],
    ["limits that can't be read", { down: true }, "I couldn't check today's limits just now. Try again in a moment."],
  ])("stops at %s: the button says so, and /ask answers the normal way", async (_what, state, line) => {
    Object.assign(day, state);
    expect(await button()).toEqual({ refuse: line });
    expect(await ask()).toEqual({ go: "plain", line: PLAIN_LINE });
  });

  it("names the first limit that is reached", async () => {
    Object.assign(day, { mine: 2, server: 10, byJob: { deep: 9 } });
    expect(await button()).toMatchObject({ refuse: expect.stringContaining("You've used") });
    day.blocked = "budget";
    expect(await button()).toMatchObject({ refuse: expect.stringContaining("resting") });
  });

  it("is offered in the owner's servers and listed ones, with another model than answers have, and while it may cost something", async () => {
    expect(deepOffered(w.guild)).toBe(true);
    expect(deepOffered(w.away.guild)).toBe(false);
    expect(await button(w.away.guild)).toMatchObject({ refuse: expect.stringContaining("isn't available here") });
    expect(await ask(w.away.guild)).toMatchObject({ go: "plain" });
    vi.stubEnv("AI_AGENT_GUILDS", w.away.guild.id);
    expect(deepOffered(w.away.guild)).toBe(true);
    vi.stubEnv("AI_DEEP_DAILY_USD", "0");
    expect(deepOffered(w.guild)).toBe(false);
    vi.stubEnv("AI_DEEP_DAILY_USD", "");
    vi.stubEnv("CLAUDE_DEEP_MODEL", "claude-haiku-5-5");
    expect(deepOffered(w.guild)).toBe(false);
  });

  it("has more time and look-ups than an answer, and no more steps", async () => {
    const profile = deepProfile(w.client, w.guild, w.members.member.id, "refuse");
    expect(profile).toMatchObject({ job: "deep", limits: { maxRequests: 6, wallClockMs: 120_000, maxTokens: 8_000, maxReads: 5, maxUsd: 0.2, maxQueuedSteps: 0 } });
    expect(DEEP_LIMITS.maxImmediateWrites).toBe(AGENT_LIMITS.answer.maxImmediateWrites);
    expect(await profile.allowed()).toEqual({ go: "deep" });
  });

  it("gives the last place of a server to one person only, also before that turn is stored", async () => {
    day.server = 9;
    const [first, second] = [w.members.member, w.members.vip].map(({ id }) => deepProfile(w.client, w.guild, id, "refuse"));
    expect(await Promise.all([first!.allowed(), second!.allowed()])).toEqual([{ go: "deep" }, { refuse: expect.stringContaining("used up here") }]);
    // once it is stored it is counted there, and not twice
    Object.assign(day, { server: 9, byUser: new Map([[w.members.member.id, 1]]) });
    expect(await second!.allowed()).toEqual({ go: "deep" });
  });
});
