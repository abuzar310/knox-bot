// The limits of the buttons, counted from stored turns, against a scratch database when TEST_DATABASE_URL names a
// Postgres server.
import { aiTurns, applyMigrations, createDb, guilds, type KnoxDb, type KnoxPool } from "@knox/db";
import { sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createDbStore } from "../store-db.js";
import { snowflake } from "../testing/ids.js";
import { answerMessages, deepToday, pressesOn } from "./counts.js";

const SERVER = process.env.TEST_DATABASE_URL;
if (process.env.CI && !SERVER) throw new Error("TEST_DATABASE_URL must be set in CI: without it every test here that needs Postgres is skipped");
const [G, H] = [snowflake(1), snowflake(2)];
const [ANA, BEN] = [snowflake(501), snowflake(502)];
const CHANNEL = snowflake(601);

describe.skipIf(!SERVER)("counting on Postgres", () => {
  const name = `knox_counts_${process.pid}`;
  let admin: { db: KnoxDb; pool: KnoxPool };
  let db: KnoxDb;
  let pool: KnoxPool;
  let n = 0;
  beforeAll(async () => {
    admin = createDb(SERVER!);
    await admin.db.execute(sql.raw(`create database ${name}`));
    const url = new URL(SERVER!);
    url.pathname = `/${name}`;
    ({ db, pool } = createDb(url.toString()));
    await applyMigrations(url.href);
    await db.insert(guilds).values([{ id: G, name: "one", ownerId: ANA }, { id: H, name: "two", ownerId: ANA }]);
  }, 60_000);
  afterAll(async () => {
    await pool?.end();
    await admin?.db.execute(sql.raw(`drop database if exists ${name} with (force)`));
    await admin?.pool.end();
  });
  afterEach(async () => void (await db.delete(aiTurns)));

  type Row = Partial<typeof aiTurns.$inferInsert>;
  /** an answered turn that cost something */
  const turn = async (question: string, over: Row = {}): Promise<void> =>
    void (await db.insert(aiTurns).values({ id: `t${n++}`, guildId: G, channelId: CHANNEL, userId: ANA, mode: "answer", entry: "mention", question, status: "answered", costUsd: 0.01, ...over }));

  it("counts every kind of press on one question, and nothing else", async () => {
    for (const kind of ["again", "deep", "short", "easy", "long"]) await turn(`[${kind}] why`, { parentTurnId: "root" });
    expect(await pressesOn(db, G, ANA, "root")).toBe(5);
    await turn("why", { parentTurnId: "root" });
    await turn(" [again] why", { parentTurnId: "root" });
    await turn("[other] why", { parentTurnId: "root" });
    await turn("[again] why", { parentTurnId: "another" });
    await turn("[again] why", { parentTurnId: "root", userId: BEN });
    await turn("[again] why", { parentTurnId: "root", guildId: H });
    // no answer of Claude's, no try; one that still runs is one
    await turn("[again] why", { parentTurnId: "root", status: "failed", costUsd: 0 });
    expect(await pressesOn(db, G, ANA, "root")).toBe(5);
    await turn("[again] why", { parentTurnId: "root", status: null, costUsd: null });
    expect(await pressesOn(db, G, ANA, "root")).toBe(6);
    expect(await pressesOn(db, G, ANA, "nothing")).toBe(0);
  });

  it("counts the stronger model's answers of today, from midnight UTC", async () => {
    const today = sql`date_trunc('day', now(), 'UTC')`;
    await turn("[deep] a", { createdAt: today as never });
    await turn("[deep] b", { userId: BEN });
    expect(await deepToday(db, G, ANA)).toMatchObject({ mine: 1, server: 2 });
    await turn("[deep] c", { createdAt: sql`${today} - interval '1 second'` as never });
    await turn("[again] d");
    await turn(" [deep] e");
    await turn("[deep] f", { status: "failed", costUsd: 0 });
    await turn("[deep] g", { guildId: H });
    expect(await deepToday(db, G, ANA)).toMatchObject({ mine: 1, server: 2 });
    await turn("[deep] h", { status: null, costUsd: null });
    expect(await deepToday(db, G, ANA)).toMatchObject({ mine: 2, server: 3 });
    expect(await deepToday(db, H, BEN)).toMatchObject({ mine: 0, server: 1 });
  });

  it("finds the messages of an answer in order, and only in its server", async () => {
    await turn("why", { id: "root" });
    const store = createDbStore(db);
    await store.turns.linkMessages("root", G, CHANNEL, [snowflake(12), snowflake(11)]);
    await store.turns.linkMessages("root", G, snowflake(602), [snowflake(13)]);
    expect(await answerMessages(db, G, "root")).toEqual([
      { channelId: CHANNEL, messageId: snowflake(11) },
      { channelId: CHANNEL, messageId: snowflake(12) },
      { channelId: snowflake(602), messageId: snowflake(13) },
    ]);
    expect(await answerMessages(db, H, "root")).toEqual([]);
  });
});
