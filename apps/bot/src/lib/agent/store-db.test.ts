// The database store: the SQL of its claims and sweeps, always; and against a real Postgres when TEST_DATABASE_URL
// names a server this user may create databases on (CI does): each run works in a scratch database it drops again.
import net from "node:net";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { applyMigrations, createDb, guilds, tickets, type KnoxDb, type KnoxPool } from "@knox/db";
import { and, eq, getTableName, sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { logger } from "../../logger.js";
import { agentTables, createDbStore, withAnswerLimit } from "./store-db.js";
import { snowflake } from "./testing/ids.js";
import { storeContract } from "./testing/store-contract.js";
import type { ActionRow, AgentStore, NewActionRow, NewPlan, NewTurn, TurnFinish, UndoPlan } from "./types.js";

const SERVER = process.env.TEST_DATABASE_URL;
if (process.env.CI && !SERVER) throw new Error("TEST_DATABASE_URL must be set in CI: without it every test here that needs Postgres is skipped");
const MIGRATIONS = fileURLToPath(new URL("../../../../../packages/db/drizzle", import.meta.url));

const USER = snowflake(501);
const CHANNEL = snowflake(601);
const CARD = snowflake(701);
const TARGET = snowflake(801);
const UNDO: UndoPlan = { tool: "x", data: null, summary: "back", fidelity: "full" };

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
  const OFFERED_AGAIN = `"undo_state" = case when "ai_actions"."undo_expires_at" > now() then 'available' else 'expired' end`;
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
    expect(sent[0]!.sql).toMatch(/^update "ai_actions" set .*"undone_at" = now\(\).* returning /);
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
    expect(await store.turns.failInterrupted(before)).toEqual([]);
    expect(await store.plans.failInterrupted(before)).toEqual([]);
    expect(await store.actions.failInterrupted(before)).toEqual({ actions: 0, undos: 0 });
    const [cutOff, turns, plans, actions, undos] = sent.map((s) => where(s.sql));
    const ago = String.raw`now\(\) - \$\d::float8 \* interval '1 millisecond'`;
    for (const text of [cutOff, turns]) expect(text).toMatch(new RegExp(String.raw`^ where \("ai_turns"\."status" is null and "ai_turns"\."created_at" < ${ago}\)$`));
    expect(plans).toMatch(new RegExp(String.raw`^ where \("ai_plans"\."status" = \$\d and "ai_plans"\."decided_at" < ${ago}\)$`));
    expect(actions).toMatch(new RegExp(String.raw`^ where \("ai_actions"\."status" = \$\d and "ai_actions"\."created_at" < ${ago}\)$`));
    expect(undos).toMatch(new RegExp(String.raw`^ where \("ai_actions"\."undo_state" = \$\d and \("ai_actions"\."undone_at" is null or "ai_actions"\."undone_at" < ${ago}\)\)$`));
    expect(sent[4]!.sql).toMatch(/"undo_state" = case when exists \(select 1 from "ai_actions" as back where .* and back\.status = 'undo'\) then 'done' when "ai_actions"\."undo_expires_at" > now\(\) then 'available' else 'expired' end/);
  });

  it("offers an Undo that didn't work again, by the database's clock and only while somebody holds it", async () => {
    const { store, sent } = recorded();
    await store.actions.finishUndo("g1", 7, false, "changed since");
    await store.actions.finishUndo("g1", 7, true, "put back");
    expect(sent.map((s) => where(s.sql))).toEqual(Array(2).fill(expect.stringMatching(/^ where \(\("ai_actions"\."id" = \$\d and "ai_actions"\."guild_id" = \$\d\) and "ai_actions"\."undo_state" = \$\d\)$/)));
    expect(sent[0]!.sql).toContain(OFFERED_AGAIN);
    expect(sent[0]!.params).toEqual([null, null, "changed since", 7, "g1", "running"]);
    expect(sent[1]!.sql).toContain('"undone_at" = now()');
    expect(sent[1]!.params).toEqual(["done", "put back", 7, "g1", "running"]);
  });

  it("searches target, progress and created ids in one guild, with one parameter for however many ids", async () => {
    const { store, sent } = recorded();
    await store.actions.newerTouching("g1", 7, ["1", "2"]);
    await store.actions.creatorOf("g1", "3");
    expect(sent[0]!.sql).toMatch(/"ai_actions"\."target_ids" && \$\d+ or "ai_actions"\."progress_ids" \?\| \$\d+::text\[\]/);
    expect(sent[0]!.params.filter((param) => param === `{"1","2"}`)).toHaveLength(2);
    expect(sent[1]!.sql).toMatch(/"ai_actions"\."created_ids" @> \$\d/);
    for (const s of sent) expect(s.sql).toMatch(/"ai_actions"\."guild_id" = \$1/);
  });
});

it("passes answers and errors on, and stops waiting after its limit", async () => {
  const active = vi.fn<() => Promise<null>>();
  const store = withAnswerLimit({ holds: { active } } as unknown as AgentStore, 20);
  active.mockResolvedValueOnce(null).mockRejectedValueOnce(new Error("down")).mockReturnValueOnce(new Promise(() => undefined));
  expect(await store.holds.active("g", "u")).toBeNull();
  await expect(store.holds.active("g", "u")).rejects.toThrow("down");
  await expect(store.holds.active("g", "u")).rejects.toMatchObject({ message: "the database did not answer holds.active within 20 ms", code: "DB_NO_ANSWER" });
});

it("gives back only a claim that came after its limit, and logs one it could not give back", async () => {
  const row = { id: 7, guildId: "g" } as ActionRow;
  const claimUndo = vi.fn<() => Promise<ActionRow | null>>();
  const free = vi.fn<(late: ActionRow) => Promise<void>>().mockRejectedValueOnce(new Error("down again")).mockResolvedValue(undefined);
  const logged = vi.spyOn(logger, "error").mockImplementation(() => undefined);
  const store = withAnswerLimit({ actions: { claimUndo } } as unknown as AgentStore, 20, { "actions.claimUndo": free });
  const after = (ms: number, answer: ActionRow | null) => new Promise<ActionRow | null>((resolve) => setTimeout(resolve, ms, answer));
  try {
    claimUndo.mockResolvedValueOnce(row).mockReturnValueOnce(after(60, null)).mockReturnValueOnce(after(60, row));
    expect(await store.actions.claimUndo("g", 7, "u")).toBe(row);
    const late = [store.actions.claimUndo("g", 7, "u"), store.actions.claimUndo("g", 7, "u")];
    await Promise.all(late.map((claim) => expect(claim).rejects.toThrow("did not answer")));
    await vi.waitFor(() => expect(logged).toHaveBeenCalledTimes(1));
    expect(free.mock.calls).toEqual([[row]]);
  } finally {
    logged.mockRestore();
  }
});

describe.skipIf(!SERVER)("the database store on Postgres", () => {
  const names: string[] = [];
  const pools: KnoxPool[] = [];
  let home: string;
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
  /** a database reached through a line a test can hold: what is sent meanwhile waits, both ways, until it is let go */
  async function overLine(url: string): Promise<{ db: KnoxDb; hold: () => void; letGo: () => void; close: () => Promise<void> }> {
    const to = new URL(url);
    const real = { port: Number(to.port || 5432), host: to.hostname };
    let held: Array<() => void> | null = null;
    const sockets: net.Socket[] = [];
    const line = net.createServer((near) => {
      const far = net.connect(real);
      sockets.push(near, far);
      for (const [from, other] of [[near, far], [far, near]] as const) {
        from.on("data", (data) => void (held ? held.push(() => other.write(data)) : other.write(data)));
        from.on("error", () => undefined);
      }
    });
    await new Promise<void>((resolve) => line.listen(0, "127.0.0.1", resolve));
    to.hostname = "127.0.0.1";
    to.port = String((line.address() as net.AddressInfo).port);
    const { db: far, pool } = createDb(to.href);
    await far.execute(sql`select 1`);
    return {
      db: far,
      hold: () => void (held = []),
      letGo: () => {
        const waiting = held ?? [];
        held = null;
        for (const send of waiting) send();
      },
      close: async () => {
        for (const socket of sockets) socket.destroy();
        await pool.end({ timeout: 0 });
        line.close();
      },
    };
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
    expect(tables.size).toBe(14);
    for (const [table, sets] of tables) await db.execute(sql.raw(`update "${table}" set ${sets.join(", ")}`));
  }

  beforeAll(async () => {
    home = await scratch();
    await applyMigrations(home);
    db = open(home);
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

  it.each([
    { from: 31, tables: 0, brings: "all of its tables" },
    { from: 32, tables: 7, brings: "the tables of its second wave" },
  ])("adds $brings to a database at 00$from and keeps what was there", async ({ from, tables }) => {
    const url = await scratch();
    const older = await mkdtemp(path.join(tmpdir(), "zaru-migrations-"));
    const journalFile = path.join(older, "meta", "_journal.json");
    try {
      await cp(MIGRATIONS, older, { recursive: true });
      const journal = JSON.parse(await readFile(journalFile, "utf8")) as { entries: Array<{ idx: number }> };
      const total = journal.entries.length;
      await writeFile(journalFile, JSON.stringify({ ...journal, entries: journal.entries.filter((e) => e.idx <= from) }));
      const old = open(url);
      await migrate(old, { migrationsFolder: older });
      const count = async (source: string) => Number((await old.execute<{ n: string }>(sql.raw(`select count(*) as n from ${source}`)))[0]!.n);
      const aiTables = String.raw`information_schema.tables where table_schema = 'public' and table_name ~ '^(ai|kb)_'`;
      expect(await count("drizzle.__drizzle_migrations")).toBe(from + 1);
      expect(await count(aiTables)).toBe(tables);
      await old.insert(guilds).values({ id: "g1", name: "Older than this version", ownerId: USER });
      // in SQL: this version's own insert already names the new column
      await old.execute(sql`insert into tickets (guild_id, channel_id, opener_id, topic) values ('g1', ${CHANNEL}, ${USER}, 'billing')`);
      const kept = createDbStore(old);
      if (tables) {
        await kept.turns.start(turn("g1"));
        await kept.actions.record(action("g1", { status: "done", undo: UNDO }));
        await kept.memories.add({ guildId: "g1", scope: "server", subjectId: null, text: "opens at 9", authorId: USER, audience: "public", originTainted: false, sourceMessageId: null });
      }
      const before = tables ? await Promise.all([kept.turns.get("g1", "t1"), kept.actions.recent("g1", { limit: 5 }), kept.memories.list("g1", "server", null, { limit: 5 })]) : null;

      await applyMigrations(url);
      expect(await count(aiTables)).toBe(Object.keys(agentTables).length);
      expect(await old.select().from(guilds)).toMatchObject([{ id: "g1", name: "Older than this version" }]);
      expect(await old.select().from(tickets)).toMatchObject([{ guildId: "g1", topic: "billing", open: true, audience: "staff" }]);
      if (before) expect(await Promise.all([kept.turns.get("g1", "t1"), kept.actions.recent("g1", { limit: 5 }), kept.memories.list("g1", "server", null, { limit: 5 })])).toEqual(before);
      else await kept.turns.start(turn("g1"));
      expect(await kept.turns.get("g1", "t1")).toMatchObject({ question: "hi" });

      await applyMigrations(url);
      expect(await count("drizzle.__drizzle_migrations")).toBe(total);
    } finally {
      await rm(older, { recursive: true, force: true });
    }
  }, 60_000);

  it("has a server and a time on everything the AI stores, for the clean-up", async () => {
    const stored = await db.execute<{ name: string }>(
      sql`select table_name as name from information_schema.columns where table_schema = 'public' and table_name ~ '^(ai|kb)_' and is_nullable = 'NO' and column_name in ('guild_id', 'created_at') group by 1 having count(*) = 2`,
    );
    expect(Object.values(agentTables).map(getTableName).sort()).toEqual(stored.map((row) => row.name).sort());
    expect(stored).toHaveLength(17);
  });

  it("finds saved answers by the words the bot wrote for them, once per indexed message", async () => {
    const [a, b] = [await guild(), await guild()];
    const { kbEntries } = agentTables;
    const entry = (guildId: string, over: Partial<typeof kbEntries.$inferInsert> = {}) =>
      ({ guildId, kind: "saved", body: "Open Settings and press Verify.", audience: "public", authorId: USER, savedBy: USER, ...over }) satisfies typeof kbEntries.$inferInsert;
    const made = await db
      .insert(kbEntries)
      .values([entry(a, { search: "'verifi':1A 'it''s':7B '\\\\':9D" }), entry(a), entry(b, { search: "'verifi':1A" })])
      .returning();
    expect(made.map((row) => row.search)).toEqual(["'\\\\':9 'it''s':7B 'verifi':1A", "", "'verifi':1A"]);
    expect(made[1]).toMatchObject({ question: "", phrasings: [], phrasedAt: null, foldVersion: 0, uses: 0, helped: 0, notHelped: 0, validUntil: null, originTainted: false });
    const found = await db
      .select({ id: kbEntries.id })
      .from(kbEntries)
      .where(and(eq(kbEntries.guildId, a), sql`${kbEntries.search} @@ ${"'verifi' | 'role'"}::tsquery`));
    expect(found).toEqual([{ id: made[0]!.id }]);

    // several saved answers may come from one message; the message itself is indexed once per server
    const from = { sourceMessageId: snowflake(77) };
    const page = { ...from, kind: "page" };
    await db.insert(kbEntries).values([entry(a, from), entry(a, from), entry(a, page), entry(b, page)]);
    await expect(db.insert(kbEntries).values(entry(a, page))).rejects.toMatchObject({ code: "23505" });
  });

  it("settles every call on a line that stopped carrying anything", async () => {
    const line = await overLine(home);
    try {
      line.hold();
      await expect(createDbStore(line.db, { answerMs: 200 }).holds.active("g", "u")).rejects.toThrow("did not answer");
    } finally {
      await line.close();
    }
  });

  it("gives back a claim that reached the database after nobody waited for it any more", async () => {
    const guildId = await guild();
    const line = await overLine(home);
    const far = createDbStore(line.db, { answerMs: 200 });
    /** which change the row is at: a claim that never arrived must not pass for one that was given back */
    const version = async (table: string) => (await db.execute<{ xmin: string }>(sql.raw(`select xmin::text from ${table}`)))[0]!.xmin;
    try {
      const { id } = await store.plans.create(plan(guildId));
      await store.plans.setCard(id, guildId, CHANNEL, CARD);
      const row = await store.actions.record(action(guildId, { status: "done", undo: UNDO }));
      const tap = { id, guildId, userId: USER, cardMessageId: CARD };
      const [planBefore, undoBefore] = [await version("ai_plans"), await version("ai_actions")];

      line.hold();
      await expect(far.plans.claim(tap)).rejects.toThrow("did not answer plans.claim");
      line.letGo();
      await vi.waitFor(async () => {
        expect(await version("ai_plans")).not.toBe(planBefore);
        expect(await store.plans.get(guildId, id)).toMatchObject({ status: "pending", decidedBy: null, decidedAt: null });
      }, 5_000);
      expect(await store.plans.claim(tap)).toMatchObject({ status: "running", decidedBy: USER });

      line.hold();
      await expect(far.actions.claimUndo(guildId, row, USER)).rejects.toThrow("did not answer actions.claimUndo");
      line.letGo();
      await vi.waitFor(async () => {
        expect(await version("ai_actions")).not.toBe(undoBefore);
        expect(await store.actions.get(guildId, row)).toMatchObject({ undoState: "available", undoneBy: null, undoneAt: null });
      }, 5_000);
      expect(await store.actions.claimUndo(guildId, row, USER)).toMatchObject({ undoState: "running" });
    } finally {
      await line.close();
    }
  }, 15_000);

  it("keeps a mass step's longest list of ids when an earlier save arrives last, also after its end", async () => {
    const guildId = await guild();
    const ids = Array.from({ length: 30 }, (_, i) => snowflake(10_000 + i));
    const mass = await store.actions.record(action(guildId));
    const saved = async () => (await store.actions.get(guildId, mass))?.progressIds;
    await store.actions.progress(mass, guildId, ids.slice(0, 1));
    await store.actions.progress(mass, guildId, ids);
    await store.actions.progress(mass, guildId, ids.slice(0, 21));
    expect(await saved()).toEqual(ids);
    await store.actions.finish(mass, guildId, done());
    await store.actions.progress(mass, guildId, ids.slice(0, 29));
    expect(await saved()).toEqual(ids);
  });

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

      // one that didn't work is open to everyone again, and again only one gets it
      await store.actions.finishUndo(guildId, row, false, "Discord said no");
      const again = await Promise.all(Array.from({ length: 8 }, (_, i) => store.actions.claimUndo(guildId, row, snowflake(i))));
      expect(again.filter(Boolean)).toHaveLength(1);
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

  it("finds a newer mass step by any of the thousands of ids it reached", async () => {
    const guildId = await guild();
    const reached = Array.from({ length: 3000 }, (_, i) => snowflake(10_000 + i));
    const first = await store.actions.record(action(guildId, { status: "done", targetIds: reached.slice(-1) }));
    const mass = await store.actions.record(action(guildId, { targetIds: [TARGET, ...reached.slice(0, 19)] }));
    await store.actions.progress(mass, guildId, reached);
    await store.actions.finish(mass, guildId, done());
    const touching = async (ids: readonly string[]) => (await store.actions.newerTouching(guildId, first, ids))?.id ?? null;
    expect(await touching(reached.slice(-1))).toBe(mass);
    expect(await touching([TARGET])).toBe(mass);
    const others = Array.from({ length: 3000 }, (_, i) => snowflake(20_000 + i));
    expect(await touching(others)).toBeNull();
    expect(await touching([...others, reached[1500]!])).toBe(mass);
    expect(await touching(['{"}', "a,b", "null"])).toBeNull();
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
      const row = await store.actions.record(action(guildId, { status: "done", undo: UNDO }));
      expect(await store.actions.claimUndo(guildId, row, USER)).toMatchObject({ undoState: "running" });
      expect(await store.plans.failInterrupted(startedAt)).toEqual([]);
      expect(await store.actions.failInterrupted(startedAt)).toEqual({ actions: 0, undos: 0 });
      await age(2000);
      expect((await store.plans.failInterrupted(startedAt)).map((p) => p.id)).toEqual([id]);
      expect(await store.actions.failInterrupted(startedAt)).toEqual({ actions: 0, undos: 1 });
      expect(await store.actions.get(guildId, row)).toMatchObject({ undoState: "available", undoneBy: null, undoneAt: null });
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
