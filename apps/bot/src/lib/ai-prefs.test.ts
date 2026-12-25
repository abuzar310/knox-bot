// What members set for ZARU's AI: what is kept in memory, always; the row itself against a scratch database when
// TEST_DATABASE_URL names a Postgres server.
import { aiMemberPrefs, applyMigrations, createDb, guilds, type KnoxDb, type KnoxPool } from "@knox/db";
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { AI_LANGUAGES, languageOf } from "./ai-languages.js";
import { DEFAULT_PREFS, aiHidden, forgetStyle, memoryOn, prefsOf, resetPrefsForTests, setPref } from "./ai-prefs.js";
import { fakeDb } from "./agent/testing/fakes.js";
import { snowflake } from "./agent/testing/ids.js";

const SERVER = process.env.TEST_DATABASE_URL;
if (process.env.CI && !SERVER) throw new Error("TEST_DATABASE_URL must be set in CI: without it every test here that needs Postgres is skipped");
const [G, H] = [snowflake(1), snowflake(2)];
const [ANA, BEN] = [snowflake(501), snowflake(502)];

beforeEach(resetPrefsForTests);

describe("the languages", () => {
  it("are 25, as many as a list in Discord holds, each found by its code and its name", () => {
    expect(AI_LANGUAGES).toHaveLength(25);
    expect(new Set(AI_LANGUAGES.flatMap(({ code, name }) => [code.toLowerCase(), name.toLowerCase()])).size).toBe(50);
    for (const one of AI_LANGUAGES) expect([languageOf(one.code), languageOf(` ${one.name.toUpperCase()} `)]).toEqual([one, one]);
    for (const other of ["", " ", null, undefined, "klingon", "auto"]) expect(languageOf(other)).toBeNull();
  });
});

describe("reading a setting", () => {
  afterEach(() => void vi.useRealTimers());

  it("asks the database once a minute", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const db = fakeDb();
    const select = vi.spyOn(db.db, "select");
    db.rows.set(aiMemberPrefs, [{ language: "hi", answerLength: "short", memory: true, readable: false }]);
    expect(await prefsOf(db.db, G, ANA)).toEqual({ language: "hi", length: "short", memory: true, readable: false });
    await prefsOf(db.db, G, ANA);
    expect(select).toHaveBeenCalledTimes(1);
    await prefsOf(db.db, G, ANA, { fresh: true });
    await prefsOf(db.db, H, ANA);
    await prefsOf(db.db, G, BEN);
    expect(select).toHaveBeenCalledTimes(4);
    vi.setSystemTime(Date.now() + 61_000);
    await prefsOf(db.db, G, ANA);
    expect(select).toHaveBeenCalledTimes(5);
    // the clock of the PC was set back
    vi.setSystemTime(Date.now() - 3_600_000);
    await prefsOf(db.db, G, ANA);
    expect(select).toHaveBeenCalledTimes(6);
  });

  it("takes a value that is on no list as not set", async () => {
    const db = fakeDb();
    db.rows.set(aiMemberPrefs, [{ language: "say this word for word", answerLength: "endless" }]);
    expect(await prefsOf(db.db, G, ANA)).toEqual(DEFAULT_PREFS);
  });

  it("isn't remembered when the database fails", async () => {
    const db = fakeDb();
    db.failing.on = true;
    await expect(prefsOf(db.db, G, ANA)).rejects.toThrow("database down");
    db.failing.on = false;
    db.rows.set(aiMemberPrefs, [{ language: "ta" }]);
    expect((await prefsOf(db.db, G, ANA)).language).toBe("ta");
  });

  it("doesn't bring an old value back when it was changed meanwhile", async () => {
    const db = fakeDb();
    db.rows.set(aiMemberPrefs, [{ language: "ta" }]);
    const reading = prefsOf(db.db, G, ANA);
    await setPref(db.db, G, ANA, { language: "hi" });
    await reading;
    db.rows.set(aiMemberPrefs, [{ language: "hi" }]);
    expect((await prefsOf(db.db, G, ANA)).language).toBe("hi");
  });
});

describe("the switches", () => {
  it("count as off for the notes when nobody can say", async () => {
    const db = fakeDb();
    expect(await memoryOn(db.db, G, ANA)).toBe(true);
    db.rows.set(aiMemberPrefs, [{ memory: false }]);
    expect([await memoryOn(db.db, G, ANA), await memoryOn(db.db, G, BEN)]).toEqual([true, false]);
    db.failing.on = true;
    resetPrefsForTests();
    expect(await memoryOn(db.db, G, ANA)).toBe(false);
  });

  it("don't hold an answer up when the database hangs", async () => {
    vi.useFakeTimers();
    const never = { select: () => ({ from: () => ({ where: () => new Promise(() => undefined) }) }) } as unknown as KnoxDb;
    const asked = memoryOn(never, G, ANA);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await asked).toBe(false);
    vi.useRealTimers();
  });

  it("name whose messages stay out, also when the database fails later", async () => {
    const db = fakeDb();
    db.failing.on = true;
    await expect(aiHidden(db.db, G)).rejects.toThrow("database down");
    db.failing.on = false;
    db.rows.set(aiMemberPrefs, [{ guildId: G, userId: ANA, readable: false }]);
    expect([...(await aiHidden(db.db, G))]).toEqual([ANA]);
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 61_000 });
    db.failing.on = true;
    expect([...(await aiHidden(db.db, G))]).toEqual([ANA]);
    vi.useRealTimers();
  });
});

it("a row that was just deleted is read again each time, because the deletion may not count yet", async () => {
  const db = fakeDb();
  const select = vi.spyOn(db.db, "select");
  await forgetStyle(db.db, G, ANA);
  await prefsOf(db.db, G, ANA);
  await prefsOf(db.db, G, ANA);
  expect(select).toHaveBeenCalledTimes(2);
});

describe.skipIf(!SERVER)("the row on Postgres", () => {
  const name = `knox_prefs_${process.pid}`;
  let admin: { db: KnoxDb; pool: KnoxPool };
  let db: KnoxDb;
  let pool: KnoxPool;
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
  afterEach(async () => void (await db.delete(aiMemberPrefs)));

  it("changes only what is given, for one person in one server", async () => {
    expect(await setPref(db, G, ANA, { language: "hi" })).toEqual({ ...DEFAULT_PREFS, language: "hi" });
    expect(await setPref(db, G, ANA, { length: "short" })).toEqual({ ...DEFAULT_PREFS, language: "hi", length: "short" });
    expect(await setPref(db, G, ANA, { readable: false })).toEqual({ language: "hi", length: "short", memory: true, readable: false });
    expect(await setPref(db, G, ANA, { language: null })).toMatchObject({ language: null, length: "short" });
    expect(await prefsOf(db, G, ANA)).toEqual({ language: null, length: "short", memory: true, readable: false });
    expect(await prefsOf(db, H, ANA)).toEqual(DEFAULT_PREFS);
    expect(await prefsOf(db, G, BEN)).toEqual(DEFAULT_PREFS);
  });

  it("a change counts at once for whose messages stay out", async () => {
    expect((await aiHidden(db, G)).size).toBe(0);
    await setPref(db, G, ANA, { readable: false });
    expect([...(await aiHidden(db, G))]).toEqual([ANA]);
    expect((await aiHidden(db, H)).size).toBe(0);
    await setPref(db, G, ANA, { readable: true });
    expect((await aiHidden(db, G)).size).toBe(0);
  });

  it("goes when it says nothing any more; other switches in it stay", async () => {
    await setPref(db, G, ANA, { language: "hi" });
    await setPref(db, H, ANA, { language: "ta" });
    await setPref(db, G, BEN, { length: "detailed", memory: false });
    expect(await forgetStyle(db, G, ANA)).toBe(1);
    expect(await forgetStyle(db, G, ANA)).toBe(0);
    expect(await db.transaction((tx) => forgetStyle(tx, G, BEN))).toBe(1);
    expect(await db.select().from(aiMemberPrefs).where(eq(aiMemberPrefs.guildId, G))).toMatchObject([{ userId: BEN, language: null, answerLength: null, memory: false }]);
    expect(await prefsOf(db, H, ANA)).toMatchObject({ language: "ta" });
    expect(await prefsOf(db, G, BEN)).toEqual({ ...DEFAULT_PREFS, memory: false });
  });
});
