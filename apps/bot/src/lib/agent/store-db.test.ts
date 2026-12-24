// The database store: the SQL of its claims and sweeps, always; and against a real Postgres when TEST_DATABASE_URL
// names a server this user may create databases on (CI does): each run works in a scratch database it drops again.
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { applyMigrations, createDb, guilds, type KnoxDb, type KnoxPool } from "@knox/db";
import { eq, sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { agentTables, createDbStore } from "./store-db.js";
import { snowflake } from "./testing/ids.js";
import { storeContract } from "./testing/store-contract.js";
import type { AgentStore, NewActionRow, NewPlan, NewTurn, TurnFinish, UndoPlan } from "./types.js";

const SERVER = process.env.TEST_DATABASE_URL;
if (process.env.CI && !SERVER) throw new Error("TEST_DATABASE_URL must be set in CI: without it every test here that needs Postgres is skipped");
const MIGRATIONS = fileURLToPath(new URL("../../../../../packages/db/drizzle", import.meta.url));

const USER = snowflake(501);
const CHANNEL = snowflake(601);
const CARD = snowflake(701);
const TARGET = snowflake(801);
const UNDO: UndoPlan = { tool: "x", data: null, summary: "back", fidelity: "full" };
const HOUR = 3_600_000;

const turn = (guildId: string, over: Partial<NewTurn> = {}): NewTurn => ({ id: "t1", guildId, channelId: CHANNEL, userId: USER, mode: "agent", entry: "mention", parentTurnId: null, question: "hi", ...over });
const ended = (over: Partial<TurnFinish> = {}): TurnFinish => ({ status: "answered", answer: "hello", model: "m", requests: 1, tools: [], webSearches: 0, costUsd: 0.01, tainted: false, sensitive: false, planId: null, ms: 5, ...over });
const plan = (guildId: string, over: Partial<NewPlan> = {}): NewPlan => ({
  id: "p1",
  guildId,
  channelId: CHANNEL,
  requesterId: USER,
  turnId: "t1",
  instruction: "ban them",
  steps: [],
  tainted: false,
  taintSources: [],
  askedAt: 1,
  attachments: [],
  replyVisibility: "public",
  ttlMinutes: 10,
  ...over,
});
const action = (guildId: string, over: Partial<NewActionRow> = {}): NewActionRow => ({
  guildId,
  channelId: CHANNEL,
  turnId: "t1",
  planId: null,
  step: 1,
  tool: "delete_channel",
  requesterId: USER,
  approverId: null,
  input: { channel: TARGET },
  summary: "delete it",
  risk: "confirm",
  status: "running",
  error: null,
  resultSummary: null,
  undo: null,
  auditReason: "ZARU AI · x",
  targetIds: [TARGET],
  createdIds: [],
  ...over,
});
const done = (over: Partial<Parameters<AgentStore["actions"]["finish"]>[2]> = {}) => ({ status: "done" as const, error: null, resultSummary: "ok", undo: null, createdIds: [], snapshot: null, ...over });

describe("the database store's SQL", () => {
  /** every statement the store sends, answered with no rows; nothing connects */
  function recorded() {
    const { db, pool } = createDb("postgres://nobody@127.0.0.1:1/none");
    const sent: Array<{ sql: string; params: unknown[] }> = [];
    pool.unsafe = ((text: string, params: unknown[]) => {
      sent.push({ sql: text, params });
      return Object.assign(Promise.resolve([]), { values: () => Promise.resolve([]) });
    }) as never;
    return { store: createDbStore(db), sent };
  }
  const where = (text: string) => text.slice(text.lastIndexOf(" where "), text.includes(" returning ") ? text.lastIndexOf(" returning ") : undefined);

  it("claims a plan in one UPDATE that checks guild, requester, card, status and the database's clock", async () => {
    const { store, sent } = recorded();
    expect(await store.plans.claim({ id: "p1", guildId: "g1", userId: "u1", cardMessageId: "m1" })).toBeNull();
    expect(sent).toHaveLength(1);
    expect(sent[0]!.sql).toMatch(/^update "ai_plans" set .*"decided_at" = now\(\).* returning /);
    for (const column of ["id", "guild_id", "requester_id", "card_message_id", "status"]) expect(where(sent[0]!.sql)).toMatch(new RegExp(`"ai_plans"\\."${column}" = \\$\\d`));
    expect(where(sent[0]!.sql)).toContain('"ai_plans"."expires_at" > now()');
    expect(sent[0]!.params).toEqual(["running", "u1", "p1", "g1", "u1", "m1", "pending"]);
  });

  it("claims an Undo in one UPDATE that checks guild, state and the database's clock", async () => {
    const { store, sent } = recorded();
    expect(await store.actions.claimUndo("g1", 7, "u1")).toBeNull();
    expect(sent).toHaveLength(1);
    expect(sent[0]!.sql).toMatch(/^update "ai_actions" set .* returning /);
    expect(where(sent[0]!.sql)).toBe(' where (("ai_actions"."id" = $3 and "ai_actions"."guild_id" = $4) and "ai_actions"."undo_state" = $5 and "ai_actions"."undo_expires_at" > now())');
    expect(sent[0]!.params).toEqual(["running", "u1", 7, "g1", "available"]);
  });

  it("expires due plans in one UPDATE on the database's clock", async () => {
    const { store, sent } = recorded();
    expect(await store.plans.expireDue()).toEqual([]);
    expect(sent).toHaveLength(1);
    expect(where(sent[0]!.sql)).toBe(' where ("ai_plans"."status" = $2 and "ai_plans"."expires_at" <= now())');
    expect(sent[0]!.params).toEqual(["expired", "pending"]);
  });

  it("fails only unfinished rows older than the restart", async () => {
    const { store, sent } = recorded();
    const before = new Date();
    expect(await store.turns.failInterrupted(before)).toBe(0);
    expect(await store.plans.failInterrupted(before)).toEqual([]);
    expect(await store.actions.failInterrupted(before)).toEqual({ actions: 0, undos: 0 });
    const [turns, plans, actions, undos] = sent.map((s) => where(s.sql));
    const ago = String.raw`now\(\) - \$\d::float8 \* interval '1 millisecond'`;
    expect(turns).toMatch(new RegExp(String.raw`^ where \("ai_turns"\."status" is null and "ai_turns"\."created_at" < ${ago}\)$`));
    expect(plans).toMatch(new RegExp(String.raw`^ where \("ai_plans"\."status" = \$\d and "ai_plans"\."decided_at" < ${ago}\)$`));
    expect(actions).toMatch(new RegExp(String.raw`^ where \("ai_actions"\."status" = \$\d and "ai_actions"\."created_at" < ${ago}\)$`));
    expect(undos).toMatch(/^ where "ai_actions"\."undo_state" = \$\d$/);
    expect(sent[3]!.sql).toContain(`case when "ai_actions"."undo_expires_at" > now() then 'available' else 'expired' end`);
  });

  it("searches target and created ids with the operators the GIN indexes serve", async () => {
    const { store, sent } = recorded();
    await store.actions.newerTouching("g1", 7, ["1", "2"]);
    await store.actions.creatorOf("g1", "3");
    expect(sent[0]!.sql).toMatch(/"ai_actions"\."target_ids" && \$\d/);
    expect(sent[1]!.sql).toMatch(/"ai_actions"\."created_ids" @> \$\d/);
    for (const s of sent) expect(s.sql).toMatch(/"ai_actions"\."guild_id" = \$1/);
  });
});

describe.skipIf(!SERVER)("the database store on Postgres", () => {
  const names: string[] = [];
  const pools: KnoxPool[] = [];
  let db: KnoxDb;
  let store: AgentStore;
  let guildCount = 0;

  const serverSql = async (statement: string) => {
    const { pool } = createDb(SERVER!);
    await pool.unsafe(statement).finally(() => pool.end());
  };
  /** an empty database of its own; afterAll drops it */
  async function scratch(): Promise<string> {
    const name = `zaru_store_${process.pid}_${Date.now().toString(36)}_${names.length}`;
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
  async function guild(): Promise<string> {
    const id = snowflake(1000 + guildCount++);
    await db.insert(guilds).values({ id, name: "Test", ownerId: USER });
    return id;
  }
  /** moves every time the ai_* tables hold back by `ms` */
  async function age(ms: number): Promise<void> {
    const columns = await db.execute<{ t: string; c: string }>(
      sql`select table_name as t, column_name as c from information_schema.columns where table_schema = 'public' and table_name like 'ai\\_%' and data_type = 'timestamp with time zone'`,
    );
    const tables = new Map<string, string[]>();
    for (const { t, c } of columns) tables.set(t, [...(tables.get(t) ?? []), `"${c}" = "${c}" - interval '${ms} milliseconds'`]);
    expect(tables.size).toBe(7);
    for (const [table, sets] of tables) await db.execute(sql.raw(`update "${table}" set ${sets.join(", ")}`));
  }

  beforeAll(async () => {
    const url = await scratch();
    await applyMigrations(url);
    db = open(url);
    store = createDbStore(db);
  }, 60_000);
  afterEach(async () => {
    vi.useRealTimers();
    await db.delete(guilds);
  });
  afterAll(async () => {
    await Promise.all(pools.map((pool) => pool.end()));
    for (const name of names) await serverSql(`drop database ${name} with (force)`);
  }, 60_000);

  storeContract("the database store", async () => ({ store, guildA: await guild(), guildB: await guild(), advance: age }));

  it("adds the seven tables to a database at 0031 and keeps what was there", async () => {
    const url = await scratch();
    const older = await mkdtemp(path.join(tmpdir(), "zaru-migrations-"));
    const journalFile = path.join(older, "meta", "_journal.json");
    try {
      await cp(MIGRATIONS, older, { recursive: true });
      const journal = JSON.parse(await readFile(journalFile, "utf8")) as { entries: Array<{ idx: number }> };
      const total = journal.entries.length;
      await writeFile(journalFile, JSON.stringify({ ...journal, entries: journal.entries.filter((e) => e.idx <= 31) }));
      const old = open(url);
      await migrate(old, { migrationsFolder: older });
      const count = async (from: string) => Number((await old.execute<{ n: string }>(sql.raw(`select count(*) as n from ${from}`)))[0]!.n);
      const aiTables = String.raw`information_schema.tables where table_schema = 'public' and table_name like 'ai\_%'`;
      expect(await count("drizzle.__drizzle_migrations")).toBe(32);
      expect(await count(aiTables)).toBe(0);
      await old.insert(guilds).values({ id: "g1", name: "Older than the AI", ownerId: USER });

      await applyMigrations(url);
      expect(await count(aiTables)).toBe(7);
      expect(await old.select().from(guilds)).toMatchObject([{ id: "g1", name: "Older than the AI" }]);
      await createDbStore(old).turns.start(turn("g1"));
      expect(await createDbStore(old).turns.get("g1", "t1")).toMatchObject({ question: "hi" });

      await applyMigrations(url);
      expect(await count("drizzle.__drizzle_migrations")).toBe(total);
    } finally {
      await rm(older, { recursive: true, force: true });
    }
  }, 60_000);

  it("gives one of many simultaneous taps the plan, and one the Undo", async () => {
    const guildId = await guild();
    for (let round = 0; round < 10; round++) {
      const { id } = await store.plans.create(plan(guildId, { id: `p${round}` }));
      await store.plans.setCard(id, guildId, CHANNEL, CARD);
      const claims = await Promise.all(Array.from({ length: 8 }, () => store.plans.claim({ id, guildId, userId: USER, cardMessageId: CARD })));
      expect(claims.filter(Boolean)).toHaveLength(1);

      const row = await store.actions.record(action(guildId));
      await store.actions.finish(row, guildId, done({ undo: UNDO }));
      const undos = await Promise.all(Array.from({ length: 8 }, (_, i) => store.actions.claimUndo(guildId, row, snowflake(i))));
      expect(undos.filter(Boolean)).toHaveLength(1);
      expect((await store.actions.get(guildId, row))?.undoneBy).toBe(undos.find(Boolean)!.undoneBy);
    }
  });

  it("keeps two servers apart in every read, claim and change", async () => {
    const [a, b] = [await guild(), await guild()];
    await store.turns.start(turn(a));
    await store.turns.finish("t1", a, ended());
    await store.turns.linkMessages("t1", a, CHANNEL, [snowflake(911)]);
    await store.turns.start(turn(b, { id: "t2" }));
    await store.turns.linkMessages("t2", b, CHANNEL, [snowflake(911)]);
    expect((await store.turns.byMessage(a, snowflake(911)))?.id).toBe("t1");
    expect(await store.turns.byMessage(b, snowflake(911))).toBeNull();
    expect((await store.turns.guildToday(b)).costUsd).toBe(0);

    await store.plans.create(plan(a));
    await store.plans.setCard("p1", a, CHANNEL, CARD);
    expect(await store.plans.claim({ id: "p1", guildId: b, userId: USER, cardMessageId: CARD })).toBeNull();
    expect(await store.plans.claim({ id: "p1", guildId: a, userId: USER, cardMessageId: snowflake(702) })).toBeNull();

    const row = await store.actions.record(action(a));
    await store.actions.finish(row, a, done({ createdIds: [TARGET], undo: UNDO }));
    expect([await store.actions.get(b, row), await store.actions.newerTouching(b, 0, [TARGET]), await store.actions.creatorOf(b, TARGET), await store.actions.claimUndo(b, row, USER)]).toEqual([null, null, null, null]);
    expect(await store.actions.recent(b, { limit: 5 })).toEqual([]);
    await store.actions.claimUndo(a, row, USER);
    await store.actions.finishUndo(b, row, true, "not theirs");
    expect((await store.actions.get(a, row))?.undoState).toBe("running");
  });

  it("leaves a step alone once it has ended, whatever finishes late", async () => {
    const guildId = await guild();
    const stuck = await store.actions.record(action(guildId));
    await age(HOUR);
    await store.actions.failInterrupted(new Date(Date.now() - 60_000));
    const failed = await store.actions.get(guildId, stuck);
    expect(failed).toMatchObject({ status: "failed", undoState: "none" });
    await store.actions.finish(stuck, guildId, done({ undo: UNDO, createdIds: [TARGET], snapshot: { name: "general" } }));
    expect(await store.actions.get(guildId, stuck)).toEqual(failed);
  });

  it("finishes only a running plan", async () => {
    const guildId = await guild();
    const [waiting, cancelled] = [await store.plans.create(plan(guildId)), await store.plans.create(plan(guildId, { id: "p2" }))];
    await store.plans.cancel(cancelled.id, guildId, USER);
    for (const { id } of [waiting, cancelled]) await store.plans.finish(id, guildId, "done", [{ step: 1, ok: true, line: "late", actionId: null }]);
    expect(await store.plans.get(guildId, waiting.id)).toMatchObject({ status: "pending", results: [] });
    expect(await store.plans.get(guildId, cancelled.id)).toMatchObject({ status: "cancelled", results: [] });
  });

  it("finishes only an Undo somebody claimed", async () => {
    const guildId = await guild();
    const row = await store.actions.record(action(guildId));
    await store.actions.finish(row, guildId, done({ undo: UNDO }));
    await store.actions.finishUndo(guildId, row, true, "nobody claimed it");
    expect(await store.actions.get(guildId, row)).toMatchObject({ undoState: "available", undoneAt: null, undoNote: null });
    await store.actions.claimUndo(guildId, row, USER);
    await store.actions.finishUndo(guildId, row, false, "changed since");
    await store.actions.finishUndo(guildId, row, true, "late");
    expect(await store.actions.get(guildId, row)).toMatchObject({ undoState: "failed", undoNote: "changed since" });
  });

  it("starts the day at midnight UTC wherever the database is set to be", async () => {
    const guildId = await guild();
    // one transaction, so now() stands still and midnight can't pass halfway through
    await db.transaction(async (tx) => {
      await tx.execute(sql`set local timezone to 'Asia/Kolkata'`);
      const today = createDbStore(tx as unknown as KnoxDb);
      const { aiTurns } = agentTables;
      const midnight = sql`date_trunc('day', now(), 'UTC')`;
      for (const [id, createdAt, costUsd] of [["before", sql`${midnight} - interval '1 second'`, 4], ["at", midnight, 0.5]] as const) {
        await today.turns.start(turn(guildId, { id }));
        await today.turns.finish(id, guildId, ended({ webSearches: 1, costUsd }));
        await tx.update(aiTurns).set({ createdAt }).where(eq(aiTurns.id, id));
      }
      expect(await today.turns.countToday(guildId, USER, "agent")).toEqual({ turns: 1, searchTurns: 1 });
      expect(await today.turns.guildToday(guildId)).toEqual({ costUsd: 0.5, webSearches: 1 });
    });
  });

  it("offers the Undo of a step recorded as done, until its deadline", async () => {
    const guildId = await guild();
    const [short, long] = [await store.actions.record(action(guildId, { status: "done", undo: { ...UNDO, ttlHours: 1 } })), await store.actions.record(action(guildId, { status: "done", undo: UNDO }))];
    const unfinished = await store.actions.record(action(guildId, { undo: UNDO }));
    const row = (await store.actions.get(guildId, short))!;
    expect(row).toMatchObject({ status: "done", undoState: "available", undo: { ttlHours: 1 } });
    expect(row.undoExpiresAt!.getTime() - row.createdAt.getTime()).toBe(HOUR);
    expect(await store.actions.get(guildId, unfinished)).toMatchObject({ undoState: "none", undoExpiresAt: null });
    const undoable = async () => (await store.actions.recent(guildId, { undoable: true, limit: 9 })).map((r) => r.id);
    expect(await undoable()).toEqual([long, short]);
    await age(2 * HOUR);
    expect(await undoable()).toEqual([long]);
  });

  it("names nobody as the creator for a step that didn't work", async () => {
    const guildId = await guild();
    const row = await store.actions.record(action(guildId, { createdIds: [TARGET] }));
    expect(await store.actions.creatorOf(guildId, TARGET)).toBeNull();
    await store.actions.finish(row, guildId, done({ status: "failed", error: "x", createdIds: [TARGET] }));
    expect(await store.actions.creatorOf(guildId, TARGET)).toBeNull();
  });

  it("assumes a turn cut off by a restart had read other people's and staff-only text", async () => {
    const guildId = await guild();
    await store.turns.start(turn(guildId));
    await store.turns.start(turn(guildId, { id: "t2" }));
    await store.turns.finish("t2", guildId, ended());
    await age(HOUR);
    expect(await store.turns.failInterrupted(new Date(Date.now() - 60_000))).toBe(1);
    expect(await store.turns.get(guildId, "t1")).toMatchObject({ status: "failed", tainted: true, sensitive: true });
    expect(await store.turns.get(guildId, "t2")).toMatchObject({ status: "answered", tainted: false, sensitive: false });
  });

  it("finds nothing for ids no row can have, and nothing touching no ids", async () => {
    const guildId = await guild();
    const made = await store.memories.add({ guildId, scope: "self", subjectId: USER, text: "likes tea", authorId: USER, audience: "public", originTainted: false, sourceMessageId: null });
    await store.actions.record(action(guildId, { status: "done" }));
    for (const id of [99_999_999_999, 2_147_483_648, 1.5, 0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(await store.actions.get(guildId, id)).toBeNull();
      expect(await store.actions.claimUndo(guildId, id, USER)).toBeNull();
      expect(await store.memories.remove(guildId, "self", USER, id)).toBeNull();
      expect(await store.holds.lift(guildId, id, USER)).toBe(false);
      await store.actions.finish(id, guildId, done());
      await store.actions.progress(id, guildId, [TARGET]);
      await store.actions.finishUndo(guildId, id, true, "x");
      await store.memories.touch(guildId, [id]);
    }
    expect(await store.memories.list(guildId, "self", USER, { limit: 9 })).toMatchObject([{ id: made.id, lastUsedAt: null }]);
    await store.memories.touch(guildId, [Number.NaN, made.id]);
    expect((await store.memories.list(guildId, "self", USER, { limit: 9 }))[0]?.lastUsedAt).toBeInstanceOf(Date);
    expect(await store.actions.newerTouching(guildId, 0, [])).toBeNull();
  });

  it("round-trips a 256 KB snapshot as JSON Postgres can read", async () => {
    const guildId = await guild();
    const snapshot = { name: "general", overwrites: Array.from({ length: 100 }, (_, i) => ({ id: snowflake(i), allow: "1024", deny: "0" })), topic: "é \"quoted\" \\u0000 🎉".repeat(9000), parent: null };
    expect(JSON.stringify(snapshot).length).toBeGreaterThan(200_000);
    const [deleted, other] = [await store.actions.record(action(guildId)), await store.actions.record(action(guildId))];
    await store.actions.finish(deleted, guildId, done({ snapshot }));
    await store.actions.finish(other, guildId, done());
    expect((await store.actions.get(guildId, deleted))?.snapshot).toEqual(snapshot);
    expect((await store.actions.get(guildId, other))?.snapshot).toBeNull();
    const [types] = await db.execute(sql`select jsonb_typeof(snapshot) as snapshot, jsonb_typeof(input) as input from ai_actions where id = ${deleted}`);
    expect(types).toEqual({ snapshot: "object", input: "object" });
  });

  it("stores text Postgres would refuse, without the broken characters", async () => {
    const guildId = await guild();
    const cutEmoji = "party 🎉".slice(0, 7);
    const row = await store.actions.record(action(guildId, { input: { text: cutEmoji, [cutEmoji]: ["a\0b"] }, summary: "a\0b", error: null }));
    expect(await store.actions.get(guildId, row)).toMatchObject({ input: { text: "party \uFFFD", "party \uFFFD": ["a\uFFFDb"] }, summary: "a\uFFFDb" });
    await store.turns.start(turn(guildId, { question: `${"x".repeat(400)}\0` }));
    expect((await store.turns.get(guildId, "t1"))?.question).toHaveLength(300);
  });

  it("goes by the database's clock when the bot's clock is wrong", async () => {
    const guildId = await guild();
    for (const skew of [-15 * 60_000, 15 * 60_000]) {
      vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + skew });
      const startedAt = new Date(Date.now() - 1000);
      const id = `skew${skew}`;
      await store.velocity.record({ guildId, requesterId: id, charges: [{ kind: "ban", established: 2, fresh: 1 }], actionId: null });
      expect(await store.velocity.sum(guildId, id, new Date(Date.now() - 60_000))).toEqual({ ban: { established: 2, fresh: 1 } });

      await store.plans.create(plan(guildId, { id }));
      await store.plans.setCard(id, guildId, CHANNEL, CARD);
      expect(await store.plans.expireDue()).toEqual([]);
      expect(await store.plans.claim({ id, guildId, userId: USER, cardMessageId: CARD })).toMatchObject({ status: "running" });
      expect(await store.plans.failInterrupted(startedAt)).toEqual([]);
      await age(2000);
      expect((await store.plans.failInterrupted(startedAt)).map((p) => p.id)).toEqual([id]);
      vi.useRealTimers();
    }
  });

  it("deletes a server's AI rows with the server", async () => {
    const guildId = await guild();
    await store.turns.start(turn(guildId));
    await store.turns.linkMessages("t1", guildId, CHANNEL, [snowflake(911)]);
    await store.memories.add({ guildId, scope: "server", subjectId: null, text: "opens at 9", authorId: USER, audience: "public", originTainted: false, sourceMessageId: null });
    await db.delete(guilds);
    expect(await store.turns.get(guildId, "t1")).toBeNull();
    expect(await store.memories.count(guildId, "server", null)).toBe(0);
  });
});
