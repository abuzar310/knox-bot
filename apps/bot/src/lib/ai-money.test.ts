// Counting what the AI cost: every call once, whatever the database does meanwhile. The SQL runs on a scratch database
// when TEST_DATABASE_URL names a Postgres server.
import { addAiUsage, aiUsage, aiUsageSummary, applyMigrations, createDb, guilds, type KnoxDb, type KnoxPool } from "@knox/db";
import { sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { sharesOf, usageText } from "../modules/admin/lib/ai-money-panel.js";
import { logger } from "../logger.js";
import { control } from "./agent/areas/control.js";
import { createDbStore } from "./agent/store-db.js";
import { createWorld, type World } from "./agent/testing/fakes.js";

const hook = vi.hoisted(() => {
  process.env.AI_SPEND_FILE = `${process.env.TMPDIR ?? process.env.TEMP ?? "/tmp"}/zaru-money-${process.pid}.json`;
  process.env.LOG_LEVEL = "silent";
  return { tell: null as ((use: unknown) => void) | null, waiting: [] as unknown[] };
});
// claude.ts keeps what was counted before anybody asked, and hands it over; so does this one
vi.mock("./claude.js", async (original) => ({
  ...(await original<object>()),
  setClaudeUsage: (tell: typeof hook.tell) => {
    hook.tell = tell;
    if (tell) for (const use of hook.waiting.splice(0)) tell(use);
  },
}));

import { flushAiMoney, resetAiMoneyForTests, startAiMoney } from "./ai-money.js";
import type { ClaudeUse } from "./claude.js";

const SERVER = process.env.TEST_DATABASE_URL;
if (process.env.CI && !SERVER) throw new Error("TEST_DATABASE_URL must be set in CI: without it every test here that needs Postgres is skipped");

const TODAY = () => new Date().toISOString().slice(0, 10);
const use = (over: Partial<ClaudeUse> = {}): ClaudeUse => ({ day: TODAY(), guildId: "g1", job: "answer", model: "m", calls: 1, input: 100, cacheRead: 10, cacheWrite: 5, output: 20, webSearches: 0, costUsd: 0.01, ...over });
const call = (over: Partial<ClaudeUse> = {}): void => {
  if (hook.tell) hook.tell(use(over));
  else hook.waiting.push(use(over));
};

it("names where it went, the biggest first", () => {
  expect(sharesOf({ agent: 5, plan: 1.2, answer: 2, deep: 0.1, moderation: 1.2, scan: 0.001 })).toBe("staff requests 65 % · answers 22 % · spam check 13 % · setup scan under 1 %");
  expect(sharesOf({})).toBe("");
});

describe.skipIf(!SERVER)("on Postgres", () => {
  const name = `zaru_money_${process.pid}_${Date.now().toString(36)}`;
  const admin = SERVER ? createDb(SERVER) : null!;
  let pool: KnoxPool;
  let db: KnoxDb;
  beforeAll(async () => {
    await admin.db.execute(sql.raw(`create database ${name}`));
    const url = new URL(SERVER!);
    url.pathname = `/${name}`;
    await applyMigrations(url.href);
    ({ db, pool } = createDb(url.href));
  }, 60_000);
  afterAll(async () => {
    await pool.end();
    await admin.db.execute(sql.raw(`drop database ${name} with (force)`));
    await admin.pool.end();
  }, 60_000);
  beforeEach(async () => {
    resetAiMoneyForTests();
    hook.waiting.length = 0;
    await db.delete(aiUsage);
    vi.spyOn(logger, "warn").mockImplementation(() => undefined);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  const rows = () => db.select().from(aiUsage).orderBy(aiUsage.id);
  const total = async () => (await rows()).reduce((sum, row) => ({ calls: sum.calls + row.calls, usd: sum.usd + row.costUsd }), { calls: 0, usd: 0 });

  it("adds twenty calls of one kind to one row, and what was counted before the start with them", async () => {
    call({ calls: 3, costUsd: 0.03 });
    startAiMoney();
    for (let i = 0; i < 20; i++) call({ webSearches: 1 });
    call({ guildId: null, job: "scan" });
    expect(await flushAiMoney(db)).toBe(true);
    expect(await rows()).toMatchObject([
      { day: TODAY(), guildId: "g1", job: "answer", model: "m", payer: "host", calls: 23, inputTokens: 2_100, cacheReadTokens: 210, cacheWriteTokens: 105, outputTokens: 420, webSearches: 20, costUsd: expect.closeTo(0.23) },
      { guildId: "", job: "scan", calls: 1 },
    ]);
    // nothing new: nothing is written
    const insert = vi.spyOn(db, "insert");
    await flushAiMoney(db);
    expect(insert).not.toHaveBeenCalled();
  });

  it("loses nothing to a database that is away, and says so once in ten minutes", async () => {
    startAiMoney();
    call();
    const insert = vi.spyOn(db, "insert").mockImplementation(() => {
      throw new Error("gone");
    });
    expect([await flushAiMoney(db), await flushAiMoney(db)]).toEqual([false, false]);
    call();
    expect(logger.warn).toHaveBeenCalledTimes(1);
    insert.mockRestore();
    expect(await flushAiMoney(db)).toBe(true);
    expect((await total()).calls).toBe(2);
  });

  it("a write that is only slow is counted once", async () => {
    startAiMoney();
    call();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let arrive!: () => void;
    const held = new Promise<void>((resolve) => (arrive = resolve));
    const slow = { insert: () => ({ values: (values: never) => ({ onConflictDoUpdate: (set: never) => held.then(() => db.insert(aiUsage).values(values).onConflictDoUpdate(set)) }) }) } as unknown as KnoxDb;
    const first = flushAiMoney(slow);
    await vi.advanceTimersByTimeAsync(15_000);
    vi.useRealTimers();
    expect(await first).toBe(false);
    expect(await flushAiMoney(db)).toBe(true);
    arrive();
    await vi.waitFor(async () => expect((await total()).calls).toBe(1));
  });

  it("a call that comes in during a write goes with the next one, and two writes at once add up", async () => {
    startAiMoney();
    call();
    const first = flushAiMoney(db);
    call();
    await Promise.all([first, flushAiMoney(db)]);
    await Promise.all(Array.from({ length: 10 }, () => addAiUsage(db, [{ ...use(), guildId: "g1" }])));
    expect(await rows()).toHaveLength(1);
    expect((await total()).calls).toBe(12);
  });

  it("keeps the day each call was counted on, over midnight and with a clock that was wrong for a while", async () => {
    startAiMoney();
    for (const day of ["2026-12-24", "2026-12-25", "2031-01-01", "2026-12-25"]) call({ day });
    await flushAiMoney(db);
    expect((await rows()).map(({ day, calls }) => [day, calls])).toEqual([["2026-12-24", 1], ["2026-12-25", 2], ["2031-01-01", 1]]);
  });

  it("sums today, a week and a month of one server", async () => {
    const at = (day: string, costUsd: number, over: object = {}) => ({ ...use({ day, costUsd }), guildId: "g1", ...over });
    await addAiUsage(db, [at("2026-12-24", 1), at("2026-12-24", 2, { job: "agent" }), at("2026-12-18", 4), at("2026-12-17", 8), at("2026-11-25", 16), at("2026-11-24", 32), at("2026-12-24", 64, { guildId: "g2" }), at("2027-03-01", 128)]);
    const sums = await aiUsageSummary(db, "g1", "2026-12-24");
    expect([sums.today.usd, sums.days7.usd, sums.days30.usd, sums.today.calls]).toEqual([3, 7, 31, 2]);
    expect(sums.byJob).toEqual({ answer: 29, agent: 2 });
  });

  it("these counts use up no server's daily limit: only its turns do", async () => {
    await db.insert(guilds).values({ id: "g1", name: "Test", ownerId: "1" }).onConflictDoNothing();
    const store = createDbStore(db);
    const [{ today }] = (await db.execute<{ today: string }>(sql`select to_char(now() at time zone 'UTC', 'YYYY-MM-DD') as today`)) as unknown as [{ today: string }];
    await addAiUsage(db, [{ ...use({ day: today, costUsd: 0.2, job: "moderation" }), guildId: "g1" }, { ...use({ day: "2020-01-01", costUsd: 9 }), guildId: "g1" }]);
    expect((await store.turns.guildToday("g1")).costUsd).toBe(0);
    await store.turns.start({ id: "t1", guildId: "g1", channelId: "1", userId: "2", mode: "answer", entry: "mention", parentTurnId: null, question: "x" });
    await store.turns.finish("t1", "g1", { status: "answered", answer: "", model: null, requests: 1, tools: [], webSearches: 2, costUsd: 0.3, tainted: false, sensitive: false, planId: null, ms: 1 });
    expect(await store.turns.guildToday("g1")).toEqual({ costUsd: expect.closeTo(0.3), webSearches: 2 });
  });

  describe("the area and /ai usage", () => {
    let w: World;
    beforeEach(() => {
      for (const key of ["AI_HOME_GUILDS", "AI_AGENT_GUILDS", "AI_GUILD_DAILY_USD", "AI_DAILY_BUDGET_USD"]) vi.stubEnv(key, "");
      w = createWorld();
      w.client.db = db;
    });

    it("listens from its start, writes in the tick, and writes the rest at the shutdown", async () => {
      call();
      await control.init!(w.client);
      call();
      await control.jobs!.find((job) => job.name === "AI usage")!.run(w.client);
      expect((await total()).calls).toBe(2);
      call();
      await control.flush!();
      expect((await total()).calls).toBe(3);
    });

    it("shows this server's numbers, and the whole bot's in the host's own server only", async () => {
      startAiMoney();
      expect(await usageText(w.client, w.guild)).toContain("No AI use counted here yet.");
      call({ guildId: w.guild.id, costUsd: 0.41, webSearches: 1 });
      call({ guildId: w.guild.id, costUsd: 0.09, job: "agent" });
      call({ guildId: w.away.guild.id, costUsd: 0.12 });
      call({ guildId: null, costUsd: 5 });
      // no server is named as the host's: its bill is shown nowhere
      const plain = await usageText(w.client, w.guild);
      expect(plain).toContain("**Today:** $0.50 · 2 calls · 1 web search");
      expect(plain).toContain("answers 82 % · staff requests 18 %");
      expect(plain).not.toMatch(/Whole bot today|Other servers/);
      vi.stubEnv("AI_HOME_GUILDS", w.guild.id);
      const home = await usageText(w.client, w.guild);
      expect(home).toMatch(/\*\*Whole bot today:\*\* \$[\d.]+ of \$5\.00/);
      expect(home).toContain("**Other servers today:** $0.12 (1 server)");
      const other = await usageText(w.client, w.away.guild);
      expect(other).toContain("**Limit:** $0.25 a day, set by the person who runs ZARU");
      expect(other).not.toMatch(/Whole bot/);
    });

    it("says in one line that the counts can't be read", async () => {
      vi.spyOn(db, "select").mockImplementation(() => {
        throw new Error("gone");
      });
      expect(await usageText(w.client, w.guild)).toBe("I can't read the counts right now. Try again in a minute.");
    });
  });
});

