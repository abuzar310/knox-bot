// The knowledge base on a real Postgres, when TEST_DATABASE_URL names a server this user may create databases on: the
// contract, the release set through its search, and the facts that come over from the version before.
import { readFileSync } from "node:fs";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { applyMigrations, createDb, guilds, kbEntries, kbSettings, type KnoxDb, type KnoxPool } from "@knox/db";
import { eq, sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { logger } from "../../../logger.js";
import { createDbStore } from "../store-db.js";
import { coverage, fold } from "./fold.js";
import { foldEntry, strongHit } from "./search.js";
import { countQuestions, createKbStore, forgetQuestions } from "./store-db.js";
import { createMemoryKb } from "./testing/memory-kb.js";
import { kbStoreContract } from "./testing/store-contract.js";
import type { KbStore } from "./types.js";

const SERVER = process.env.TEST_DATABASE_URL;
if (process.env.CI && !SERVER) throw new Error("TEST_DATABASE_URL must be set in CI: without it every test here that needs Postgres is skipped");
const MIGRATIONS = fileURLToPath(new URL("../../../../../../packages/db/drizzle", import.meta.url));

let n = 0;
kbStoreContract("the knowledge base in memory", async () => ({ store: createMemoryKb(), guildA: `a${++n}`, guildB: `b${n}` }));

describe.skipIf(!SERVER)("the knowledge base on Postgres", () => {
  const names: string[] = [];
  const pools: KnoxPool[] = [];
  let db: KnoxDb;
  let store: KbStore;

  const serverSql = async (statement: string) => {
    const { pool } = createDb(SERVER!);
    await pool.unsafe(statement).finally(() => pool.end());
  };
  async function scratch(): Promise<string> {
    const name = `zaru_kb_${process.pid}_${Date.now().toString(36)}_${names.length}`;
    await serverSql(`create database ${name}`);
    names.push(name);
    const url = new URL(SERVER!);
    url.pathname = `/${name}`;
    return url.href;
  }
  function open(url: string): KnoxDb {
    const { db: opened, pool } = createDb(url);
    pools.push(pool);
    return opened;
  }
  const guild = async (on = db): Promise<string> => {
    const id = `g${++n}`;
    await on.insert(guilds).values({ id, name: "Test", ownerId: "1" });
    return id;
  };

  beforeAll(async () => {
    const url = await scratch();
    await applyMigrations(url);
    db = open(url);
    store = createKbStore(db);
  }, 60_000);
  afterAll(async () => {
    await Promise.all(pools.map((pool) => pool.end()));
    for (const name of names) await serverSql(`drop database ${name} with (force)`);
  }, 60_000);

  kbStoreContract("the knowledge base on Postgres", async () => ({ store, guildA: await guild(), guildB: await guild() }));

  it("finds the right entry for the release questions, quotes none wrongly and stays quiet on chat", async () => {
    const release = JSON.parse(readFileSync(new URL("../evals/paraphrases.json", import.meta.url), "utf8")) as { entries: Array<{ id: number; q: string; a: string; also: string[] }>; ask: Array<[string, number]>; quiet: string[] };
    const guildId = await guild();
    const idOf = new Map<number, number>();
    for (const one of release.entries) idOf.set(one.id, (await store.add({ guildId, question: one.q, body: one.a, phrasings: one.also, audience: "public", authorId: "1", savedBy: "1", originTainted: false, sourceChannelId: null, sourceMessageId: null, validUntil: null })).id);
    const hits = async (question: string) => {
      const words = fold(question);
      return (await store.find(guildId, words, { staff: false }, 40)).map((entry) => ({ entry, coverage: coverage(words, foldEntry(undefined, entry)) })).filter((hit) => hit.coverage > 0).sort((a, b) => b.coverage - a.coverage || a.entry.id - b.entry.id);
    };
    let right = 0;
    const wrong: string[] = [];
    for (const [question, id] of release.ask) {
      const found = await hits(question);
      if (found.slice(0, 5).some((hit) => hit.entry.id === idOf.get(id))) right++;
      const strong = strongHit(found);
      if (strong && strong.id !== idOf.get(id)) wrong.push(question);
    }
    expect(right).toBeGreaterThanOrEqual(47);
    expect(wrong).toEqual([]);
    for (const chat of release.quiet) expect(strongHit(await hits(chat)), chat).toBeNull();
  });

  it("indexes what an older version left, and not what changed meanwhile", async () => {
    const guildId = await guild();
    const made = await store.add({ guildId, question: "", body: "Movie night is on Friday", audience: "public", authorId: "1", savedBy: "1", originTainted: false, sourceChannelId: null, sourceMessageId: null, validUntil: null });
    await db.update(kbEntries).set({ foldVersion: 0, search: "" }).where(eq(kbEntries.id, made.id));
    expect(await store.find(guildId, fold("movie"), { staff: false }, 5)).toEqual([]);
    while (await store.reindex(100));
    expect(await store.find(guildId, fold("movie"), { staff: false }, 5)).toHaveLength(1);
    expect((await store.get(guildId, made.id))!.updatedAt).toEqual(made.updatedAt);
  });

  it("reads settings it can't understand as nothing set, and says so in the log", async () => {
    const guildId = await guild();
    const logged = vi.spyOn(logger, "error").mockImplementation(() => undefined);
    await db.insert(kbSettings).values({ guildId, helpChannels: [{ id: "?" }], updatedBy: "1" });
    expect((await store.settings.get(guildId)).helpChannels).toEqual([]);
    expect(logged).toHaveBeenCalledOnce();
    logged.mockRestore();
  });

  it("counts and forgets one person's questions, in the caller's transaction", async () => {
    const guildId = await guild();
    await store.questions.note({ guildId, channelId: "1", messageId: "2", userId: "u1", turnId: null, question: "q", gist: "", outcome: "unanswered", posted: true });
    expect(await countQuestions(db, guildId, "u1")).toBe(1);
    await expect(db.transaction(async (tx) => { await forgetQuestions(tx, guildId, "u1"); throw new Error("back"); })).rejects.toThrow("back");
    expect(await countQuestions(db, guildId, "u1")).toBe(1);
    expect(await forgetQuestions(db, guildId, "u1")).toBe(1);
  });

  it("brings over every fact of the version before, which still finds its own until one is removed, changed or narrowed", async () => {
    const url = await scratch();
    const older = await mkdtemp(path.join(tmpdir(), "zaru-kb-migrations-"));
    try {
      await cp(MIGRATIONS, older, { recursive: true });
      const file = path.join(older, "meta", "_journal.json");
      const journal = JSON.parse(await readFile(file, "utf8")) as { entries: Array<{ idx: number }> };
      await writeFile(file, JSON.stringify({ ...journal, entries: journal.entries.filter((entry) => entry.idx <= 33) }));
      const old = open(url);
      await migrate(old, { migrationsFolder: older });
      const [home, away] = [await guild(old), await guild(old)];
      const facts = createDbStore(old).memories;
      const fact = (text: string, over: object = {}) => facts.add({ guildId: home, scope: "server", subjectId: null, text, authorId: "7", audience: "public", originTainted: false, sourceMessageId: null, ...over });
      for (const text of ["opens at nine", "event on Sunday", "ask Sam", "stays as it is"]) await fact(text);
      await fact("keys are with the boss", { audience: "staff", originTainted: true, authorId: "8" });
      await fact("elsewhere", { guildId: away });
      await fact("likes turnips", { scope: "self", subjectId: "9" });
      const before = await facts.list(home, "server", null, { limit: 50 });

      await applyMigrations(url);
      const kb = createKbStore(old);
      expect(await facts.list(home, "server", null, { limit: 50 })).toEqual(before);
      while (await kb.reindex(100));
      const all = (await kb.list(home, { words: [], page: 1, perPage: 50 })).rows;
      expect(all.map((entry) => [entry.body, entry.audience, entry.authorId, entry.originTainted, entry.question])).toEqual(before.map((row) => [row.text, row.audience, row.authorId, row.originTainted, ""]));
      expect((await kb.find(home, fold("opens"), { staff: false }, 5)).map((entry) => entry.body)).toEqual(["opens at nine"]);
      expect((await kb.list(away, { words: [], page: 1, perPage: 50 })).rows.map((entry) => entry.body)).toEqual(["elsewhere"]);

      const named = (body: string) => all.find((entry) => entry.body === body)!;
      const [removed, narrowed, reworded, kept] = ["opens at nine", "event on Sunday", "ask Sam", "stays as it is"].map(named);
      const gone = await kb.remove(home, removed!.id, removed!.updatedAt);
      await kb.edit(home, narrowed!.id, { audience: "staff" }, narrowed!.updatedAt);
      await kb.edit(home, reworded!.id, { body: "ask Kim", authorId: "10" }, reworded!.updatedAt);
      await kb.edit(home, kept!.id, { question: "Does it stay?" }, kept!.updatedAt);
      const left = async () => (await facts.list(home, "server", null, { limit: 50 })).map((row) => row.text).sort();
      expect(await left()).toEqual(["keys are with the boss", "stays as it is"]);
      // an Undo brings back the entry alone
      const { id: _id, updatedAt: _at, ...row } = gone!;
      await kb.add(row);
      expect(await left()).toEqual(["keys are with the boss", "stays as it is"]);
      expect(await facts.list(home, "self", "9", { limit: 5 })).toHaveLength(1);
      // running it again copies nothing twice
      await applyMigrations(url);
      expect(Number((await old.execute<{ n: string }>(sql`select count(*) as n from kb_entries where guild_id = ${home}`))[0]!.n)).toBe(5);
    } finally {
      await rm(older, { recursive: true, force: true });
    }
  }, 60_000);
});
