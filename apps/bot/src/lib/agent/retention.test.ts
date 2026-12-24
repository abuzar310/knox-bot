// Retention: the shape of what it deletes, always; the real thing against a scratch database when TEST_DATABASE_URL
// names a Postgres server (CI does), with every row's time and the clock fixed.
import { applyMigrations, createDb, guilds, type KnoxDb, type KnoxPool } from "@knox/db";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { pruneAgentData } from "./retention.js";
import { agentTables, createDbStore } from "./store-db.js";
import { snowflake } from "./testing/ids.js";

const SERVER = process.env.TEST_DATABASE_URL;
if (process.env.CI && !SERVER) throw new Error("TEST_DATABASE_URL must be set in CI: without it every test here that needs Postgres is skipped");
const { aiActions, aiHolds, aiMemories, aiPlans, aiTurnMessages, aiTurns, aiVelocity } = agentTables;

const NOW = new Date("2026-12-24T12:00:00Z");
const DAY = 86_400_000;
const MINUTE = 60_000;
const USER = snowflake(501);
const CHANNEL = snowflake(601);
const NOTHING = { turns: 0, messages: 0, plans: 0, actions: 0, undoExpired: 0, velocity: 0, leftGuilds: 0 };

describe("what retention sends", () => {
  it("bounds every delete by a date worked out from the clock it is given", async () => {
    const { db, pool } = createDb("postgres://nobody@127.0.0.1:1/none");
    const sent: Array<{ sql: string; params: unknown[] }> = [];
    pool.unsafe = ((text: string, params: unknown[]) => {
      sent.push({ sql: text, params });
      return Object.assign(Promise.resolve(Object.assign([], { count: 0 })), { values: () => Promise.resolve([]) });
    }) as never;
    pool.begin = ((run: (client: KnoxPool) => Promise<unknown>) => run(pool)) as never;
    expect(await pruneAgentData(db, NOW)).toEqual(NOTHING);

    const [left, ...rest] = sent;
    expect(left!.sql).toMatch(/^select "id" from "guilds" where .* for update$/);
    expect(left!.params).toEqual(["unknown", ...Array<string>(7).fill("2026-11-24T12:00:00.000Z")]);
    expect(rest.map((s) => [s.sql, ...s.params])).toEqual([
      ['delete from "ai_turn_messages" where "ai_turn_messages"."created_at" < $1', "2026-12-17T12:00:00.000Z"],
      ['delete from "ai_turns" where "ai_turns"."created_at" < $1', "2026-11-24T12:00:00.000Z"],
      ['delete from "ai_plans" where "ai_plans"."created_at" < $1', "2026-11-24T12:00:00.000Z"],
      ['delete from "ai_actions" where "ai_actions"."created_at" < $1', "2026-09-25T12:00:00.000Z"],
      ['delete from "ai_velocity" where "ai_velocity"."created_at" < $1', "2026-12-22T12:00:00.000Z"],
      ['delete from "ai_holds" where "ai_holds"."lifted_at" < $1', "2026-09-25T12:00:00.000Z"],
      ['update "ai_actions" set "undo_state" = $1 where ("ai_actions"."undo_state" = $2 and "ai_actions"."undo_expires_at" <= $3)', "expired", "available", "2026-12-24T12:00:00.000Z"],
    ]);
  });
});

describe.skipIf(!SERVER)("retention on Postgres", () => {
  const name = `zaru_retention_${process.pid}_${Date.now().toString(36)}`;
  let db: KnoxDb;
  let pool: KnoxPool;
  let ids = 0;

  const serverSql = async (statement: string) => {
    const server = createDb(SERVER!).pool;
    await server.unsafe(statement).finally(() => server.end());
  };
  const ago = (days: number, extraMs = 0) => new Date(NOW.getTime() - days * DAY - extraMs);
  const guild = async (ownerId: string = USER) => {
    const id = snowflake(1000 + ids++);
    await db.insert(guilds).values({ id, name: "Test", ownerId });
    return id;
  };

  // one row of each kind, made at `createdAt`; each returns what tells it apart
  const turn = async (guildId: string, createdAt: Date) => {
    const id = `t${ids++}`;
    await db.insert(aiTurns).values({ id, guildId, channelId: CHANNEL, userId: USER, mode: "answer", entry: "mention", question: "?", createdAt });
    return id;
  };
  const message = async (guildId: string, turnId: string, createdAt: Date) => {
    const messageId = snowflake(5000 + ids++);
    await db.insert(aiTurnMessages).values({ messageId, turnId, guildId, channelId: CHANNEL, createdAt });
    return messageId;
  };
  const plan = async (guildId: string, createdAt: Date) => {
    const id = `p${ids++}`;
    await db.insert(aiPlans).values({ id, guildId, channelId: CHANNEL, requesterId: USER, turnId: "t", instruction: "ban them", steps: [], tainted: false, askedAt: 1, replyVisibility: "public", createdAt, expiresAt: createdAt });
    return id;
  };
  const action = async (guildId: string, createdAt: Date, over: Partial<typeof aiActions.$inferInsert> = {}) => {
    const [row] = await db
      .insert(aiActions)
      .values({ guildId, channelId: CHANNEL, step: 1, tool: "delete_channel", requesterId: USER, summary: "delete it", risk: "confirm", status: "done", auditReason: "x", snapshot: { name: "general" }, createdAt, ...over })
      .returning();
    return row!.id;
  };
  const memory = async (guildId: string, createdAt: Date) => {
    const [row] = await db.insert(aiMemories).values({ guildId, scope: "server", text: "opens at 9", authorId: USER, createdAt }).returning();
    return row!.id;
  };
  const velocity = async (guildId: string, createdAt: Date) => {
    const [row] = await db.insert(aiVelocity).values({ guildId, requesterId: USER, kind: "ban", established: 1, fresh: 0, createdAt }).returning();
    return row!.id;
  };
  const hold = async (guildId: string, createdAt: Date, liftedAt: Date | null) => {
    const [row] = await db.insert(aiHolds).values({ guildId, userId: USER, reason: "burst", createdAt, liftedAt }).returning();
    return row!.id;
  };
  const oneOfEach = async (guildId: string, createdAt: Date) => {
    await message(guildId, await turn(guildId, createdAt), createdAt);
    await plan(guildId, createdAt);
    await action(guildId, createdAt);
    await memory(guildId, createdAt);
    await velocity(guildId, createdAt);
    await hold(guildId, createdAt, null);
  };
  /** how many rows each of the seven tables holds for this server */
  const rows = async (guildId: string) => {
    const counts: Record<string, number> = {};
    for (const [key, table] of Object.entries(agentTables)) counts[key] = (await db.select().from(table)).filter((row) => row.guildId === guildId).length;
    return counts;
  };
  const each = (n: number) => ({ aiActions: n, aiHolds: n, aiMemories: n, aiPlans: n, aiTurnMessages: n, aiTurns: n, aiVelocity: n });

  beforeAll(async () => {
    await serverSql(`create database ${name}`);
    const url = new URL(SERVER!);
    url.pathname = `/${name}`;
    await applyMigrations(url.href);
    ({ db, pool } = createDb(url.href));
  }, 60_000);
  afterEach(async () => {
    vi.useRealTimers();
    await db.delete(guilds);
  });
  afterAll(async () => {
    await pool.end();
    await serverSql(`drop database ${name} with (force)`);
  }, 60_000);

  it("removes rows past their window and keeps the ones just inside it", async () => {
    const g = await guild();
    await turn(g, ago(30, MINUTE));
    const newTurn = await turn(g, ago(30, -MINUTE));
    await message(g, newTurn, ago(7, MINUTE));
    const newMessage = await message(g, newTurn, ago(7, -MINUTE));
    await plan(g, ago(30, MINUTE));
    const newPlan = await plan(g, ago(30, -MINUTE));
    await action(g, ago(90, MINUTE));
    const newAction = await action(g, ago(90, -MINUTE));
    await velocity(g, ago(2, MINUTE));
    const newVelocity = await velocity(g, ago(2, -MINUTE));
    await hold(g, ago(200), ago(90, MINUTE));
    const heldHolds = [await hold(g, ago(200), ago(90, -MINUTE)), await hold(g, ago(400), null)];
    const memories = [await memory(g, ago(1000))];

    expect(await pruneAgentData(db, NOW)).toEqual({ turns: 1, messages: 1, plans: 1, actions: 1, undoExpired: 0, velocity: 1, leftGuilds: 0 });
    expect((await db.select().from(aiTurns)).map((r) => r.id)).toEqual([newTurn]);
    expect((await db.select().from(aiTurnMessages)).map((r) => r.messageId)).toEqual([newMessage]);
    expect((await db.select().from(aiPlans)).map((r) => r.id)).toEqual([newPlan]);
    expect(await db.select().from(aiActions)).toMatchObject([{ id: newAction, snapshot: { name: "general" } }]);
    expect((await db.select().from(aiVelocity)).map((r) => r.id)).toEqual([newVelocity]);
    expect((await db.select().from(aiHolds)).map((r) => r.id).sort()).toEqual(heldHolds.sort());
    expect((await db.select().from(aiMemories)).map((r) => r.id)).toEqual(memories);
    expect(await pruneAgentData(db, NOW)).toEqual(NOTHING);
  });

  it("expires Undos past their deadline and no others", async () => {
    const g = await guild();
    const due = await action(g, ago(2), { undoState: "available", undoExpiresAt: ago(1) });
    const open = await action(g, ago(0), { undoState: "available", undoExpiresAt: ago(-1) });
    const used = await action(g, ago(2), { undoState: "done", undoExpiresAt: ago(1) });
    expect(await pruneAgentData(db, NOW)).toEqual({ ...NOTHING, undoExpired: 1 });
    const store = createDbStore(db);
    expect([(await store.actions.get(g, due))?.undoState, (await store.actions.get(g, open))?.undoState, (await store.actions.get(g, used))?.undoState]).toEqual(["expired", "available", "done"]);
  });

  it.each([
    ["fast", 400 * DAY],
    ["slow", -400 * DAY],
  ])("goes by the database's clock when the bot's is far too %s and no time is given", async (_how, skew) => {
    const g = await guild();
    const real = Date.now();
    const kept = await turn(g, new Date(real - 29 * DAY));
    await turn(g, new Date(real - 31 * DAY));
    const open = await action(g, new Date(real), { undoState: "available", undoExpiresAt: new Date(real + 60 * MINUTE) });
    const due = await action(g, new Date(real), { undoState: "available", undoExpiresAt: new Date(real - 60 * MINUTE) });
    vi.useFakeTimers({ toFake: ["Date"], now: real + skew });
    expect(await pruneAgentData(db)).toEqual({ ...NOTHING, turns: 1, undoExpired: 1 });
    expect((await db.select().from(aiTurns)).map((r) => r.id)).toEqual([kept]);
    const store = createDbStore(db);
    expect((await store.actions.get(g, due))?.undoState).toBe("expired");
    expect(await store.actions.claimUndo(g, open, USER)).toMatchObject({ id: open });
  });

  it("removes everything of a server ZARU left, memories included, 30 days after its newest row", async () => {
    const [left, active] = [await guild("unknown"), await guild()];
    // most of these would stay for longer, or for good, in a server ZARU is still in
    for (const g of [left, active]) {
      await action(g, ago(31));
      await memory(g, ago(300));
      await hold(g, ago(60), null);
      await oneOfEach(g, ago(30, MINUTE));
    }
    expect(await pruneAgentData(db, NOW)).toMatchObject({ leftGuilds: 1 });
    expect(await rows(left)).toEqual(each(0));
    expect(await rows(active)).toMatchObject({ aiActions: 2, aiMemories: 2, aiHolds: 2 });
    // the server's own row, and its settings, are not the AI's to remove
    expect((await db.select().from(guilds)).map((r) => r.id).sort()).toEqual([left, active].sort());
    expect(await pruneAgentData(db, NOW)).toEqual(NOTHING);
  });

  it.each([
    ["turn", turn],
    ["plan", plan],
    ["action", action],
    ["memory", memory],
    ["velocity row", velocity],
    ["hold", (g: string, at: Date) => hold(g, at, null)],
  ] as const)("keeps a left server's rows while one %s is younger than 30 days", async (_kind, make) => {
    const left = await guild("unknown");
    await memory(left, ago(300));
    await make(left, ago(30, -MINUTE));
    expect(await pruneAgentData(db, NOW)).toMatchObject({ leftGuilds: 0 });
    expect((await rows(left)).aiMemories).toBeGreaterThan(0);
  });

  it("keeps the rows of a server ZARU came back to", async () => {
    const g = await guild("unknown");
    await memory(g, ago(300));
    await action(g, ago(60));
    await db.update(guilds).set({ ownerId: USER });
    expect(await pruneAgentData(db, NOW)).toEqual(NOTHING);
    expect(await rows(g)).toMatchObject({ aiMemories: 1, aiActions: 1 });
  });
});
