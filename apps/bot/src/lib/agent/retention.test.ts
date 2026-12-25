// Retention: the shape of what it deletes, always; the real thing against a scratch database when TEST_DATABASE_URL
// names a Postgres server (CI does), with every row's time and the clock fixed.
import { applyMigrations, createDb, guilds, type KnoxDb, type KnoxPool } from "@knox/db";
import { eq, getTableName, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { pruneAgentData } from "./retention.js";
import { agentTables, createDbStore } from "./store-db.js";
import { snowflake } from "./testing/ids.js";

const SERVER = process.env.TEST_DATABASE_URL;
if (process.env.CI && !SERVER) throw new Error("TEST_DATABASE_URL must be set in CI: without it every test here that needs Postgres is skipped");
const { aiActions, aiBackups, aiBlobs, aiForwards, aiHolds, aiMemberPrefs, aiMemories, aiPlans, aiPolicies } = agentTables;
const { aiTurnMessages, aiTurns, aiUsage, aiVelocity, aiWebRequests, kbEntries, kbQuestions, kbSettings } = agentTables;

const NOW = new Date("2026-12-24T12:00:00Z");
const DAY = 86_400_000;
const MINUTE = 60_000;
const USER = snowflake(501);
const CHANNEL = snowflake(601);
const NOTHING = { turns: 0, messages: 0, plans: 0, actions: 0, undoExpired: 0, velocity: 0, webRequests: 0, questions: 0, usage: 0, backups: 0, blobs: 0, forwards: 0, leftGuilds: 0 };

describe("what retention sends", () => {
  /** every statement it sends; nothing connects, and one that `refuse` matches fails */
  function recorded(refuse?: (text: string) => boolean) {
    const { db, pool } = createDb("postgres://nobody@127.0.0.1:1/none");
    const sent: Array<{ sql: string; params: unknown[] }> = [];
    pool.unsafe = ((text: string, params: unknown[]) => {
      sent.push({ sql: text, params });
      const answer = async <T>(value: T) => {
        if (refuse?.(text)) throw new Error("refused");
        return value;
      };
      // drizzle waits for one of the two: the rows, or only their values
      return { then: (...then: Parameters<Promise<unknown>["then"]>) => answer(Object.assign([], { count: 0 })).then(...then), values: () => answer([]) };
    }) as never;
    pool.begin = ((run: (client: KnoxPool) => Promise<unknown>) => run(pool)) as never;
    return { db, sent };
  }

  it("bounds every delete by a date worked out from the clock it is given", async () => {
    const { db, sent } = recorded();
    expect(await pruneAgentData(db, NOW)).toEqual(NOTHING);

    const [left, ...rest] = sent;
    expect(left!.sql).toMatch(/^select "id" from "guilds" where .* for update$/);
    expect(left!.params).toEqual(["unknown", ...Array<string>(17).fill("2026-11-24T12:00:00.000Z")]);
    for (const table of Object.values(agentTables)) expect(left!.sql).toContain(` from "${getTableName(table)}" where `);
    // the words that go sooner than their row: what they do is played on Postgres below
    const words = rest.splice(-6);
    expect(words.map((s) => /^update "(\w+)" set "(\w+)"/.exec(s.sql)?.slice(1).join("."))).toEqual(["ai_actions.undo", "ai_actions.input", "ai_plans.steps", "ai_plans.instruction", "ai_turns.question", "ai_turns.question"]);
    for (const { sql: text } of words) expect(text).toContain(" where ");
    expect(rest.map((s) => [s.sql, ...s.params])).toEqual([
      ['delete from "ai_turn_messages" where "ai_turn_messages"."created_at" < $1', "2026-12-17T12:00:00.000Z"],
      [
        `delete from "ai_turns" where ("ai_turns"."created_at" < $1 or ("ai_turns"."status" is not null and "ai_turns"."answer" is null and "ai_turns"."question" = coalesce(substring("ai_turns"."question" from '^\\[[a-z]+\\] '), '') and "ai_turns"."created_at" < date_trunc('day', $2::timestamptz, 'UTC')))`,
        ...["2026-11-24T12:00:00.000Z", "2026-12-24T12:00:00.000Z"],
      ],
      ['delete from "ai_plans" where "ai_plans"."created_at" < $1', "2026-11-24T12:00:00.000Z"],
      ['delete from "ai_actions" where "ai_actions"."created_at" < $1', "2026-09-25T12:00:00.000Z"],
      ['delete from "ai_velocity" where "ai_velocity"."created_at" < $1', "2026-12-22T12:00:00.000Z"],
      ['delete from "ai_holds" where "ai_holds"."lifted_at" < $1', "2026-09-25T12:00:00.000Z"],
      ['delete from "ai_web_requests" where "ai_web_requests"."created_at" < $1', "2026-12-23T12:00:00.000Z"],
      ['delete from "kb_questions" where "kb_questions"."created_at" < $1', "2026-11-24T12:00:00.000Z"],
      ['delete from "ai_usage" where "ai_usage"."created_at" < $1', "2025-11-19T12:00:00.000Z"],
      [
        'delete from "ai_backups" where ((("ai_backups"."kind" = $1 and "ai_backups"."created_at" < $2) or ("ai_backups"."kind" = $3 and "ai_backups"."created_at" < $4) or "ai_backups"."created_at" < $5) and ("ai_backups"."keep_until" is null or "ai_backups"."keep_until" <= $6))',
        ...["daily", "2026-12-10T12:00:00.000Z", "before_restore", "2026-12-17T12:00:00.000Z", "2026-09-25T12:00:00.000Z", "2026-12-24T12:00:00.000Z"],
      ],
      [
        'delete from "ai_blobs" where ("ai_blobs"."created_at" < $1 and not exists (select 1 from "ai_backups" where ("ai_backups"."guild_id" = "ai_blobs"."guild_id" and "ai_blobs"."id" = any("ai_backups"."blob_ids"))))',
        "2026-09-25T12:00:00.000Z",
      ],
      ['delete from "ai_forwards" where "ai_forwards"."created_at" < $1', "2025-11-19T12:00:00.000Z"],
      ['update "ai_actions" set "undo_state" = $1 where ("ai_actions"."undo_state" = $2 and "ai_actions"."undo_expires_at" <= $3)', "expired", "available", "2026-12-24T12:00:00.000Z"],
    ]);
  });

  it("clears every other table when one can't be cleared, and then fails with its name, so that the job tries again", async () => {
    const all = recorded();
    await pruneAgentData(all.db, NOW);
    const updates = ["Undos", "private Undos", "private steps", "private cards", "private cards", "private requests", "private requests"];
    const names = all.sent.map(({ sql: text }) => (text.startsWith("select") ? "servers ZARU left" : text.startsWith("update") ? updates.shift()! : /"(\w+)"/.exec(text)![1]!));
    for (const [at, { sql: text }] of all.sent.entries()) {
      const { db, sent } = recorded((one) => one === text);
      const name = names[at]!;
      await expect(pruneAgentData(db, NOW)).rejects.toMatchObject({ message: `old AI records could not be cleared: ${name}`, errors: [{ message: "refused" }] });
      // what belongs to the same step comes after it and waits for the next try
      expect(sent).toEqual(all.sent.filter((_, i) => i <= at || names[i] !== name));
    }
    await expect(pruneAgentData(recorded((one) => /^delete from "(ai_plans|kb_questions)"/.test(one)).db, NOW)).rejects.toThrow("old AI records could not be cleared: ai_plans, kb_questions");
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
  const prefs = (guildId: string, createdAt: Date) => db.insert(aiMemberPrefs).values({ guildId, userId: USER, readable: false, createdAt });
  const webRequest = async (guildId: string, createdAt: Date) => {
    const id = `web${ids++}`;
    await db.insert(aiWebRequests).values({ id, guildId, userId: USER, kind: "look", payload: {}, createdAt, expiresAt: createdAt });
    return id;
  };
  const entry = (guildId: string, createdAt: Date, over: Partial<typeof kbEntries.$inferInsert> = {}) =>
    db.insert(kbEntries).values({ guildId, kind: "saved", body: "opens at 9", audience: "public", authorId: USER, savedBy: USER, createdAt, ...over });
  const question = async (guildId: string, createdAt: Date) => {
    const [row] = await db.insert(kbQuestions).values({ guildId, channelId: CHANNEL, userId: USER, question: "when?", outcome: "unanswered", posted: false, createdAt }).returning();
    return row!.id;
  };
  const helpSettings = (guildId: string, createdAt: Date) => db.insert(kbSettings).values({ guildId, updatedBy: USER, createdAt });
  const policy = (guildId: string, createdAt: Date) => db.insert(aiPolicies).values({ guildId, policy: { mode: "answers" }, updatedBy: USER, createdAt });
  const usage = async (guildId: string, createdAt: Date) => {
    const [row] = await db.insert(aiUsage).values({ day: createdAt.toISOString().slice(0, 10), guildId, job: "agent", model: `m${ids++}`, calls: 1, costUsd: 0.1, createdAt }).returning();
    return row!.id;
  };
  const PICTURE = Buffer.from([0, 1, 254, 255]);
  const blob = async (guildId: string, createdAt: Date, id = `hash${ids++}`) => {
    await db.insert(aiBlobs).values({ guildId, id, mime: "image/png", size: PICTURE.length, data: PICTURE, createdAt });
    return id;
  };
  const backup = async (guildId: string, createdAt: Date, over: Partial<typeof aiBackups.$inferInsert> = {}) => {
    const [row] = await db.insert(aiBackups).values({ guildId, kind: "daily", counts: { roles: 2 }, hash: "h", size: 3, data: Buffer.from("zip"), createdAt, ...over }).returning();
    return row!.id;
  };
  const forward = async (guildId: string, createdAt: Date) => {
    const oldId = snowflake(3000 + ids++);
    await db.insert(aiForwards).values({ guildId, oldId, newId: snowflake(4000), kind: "channel", createdAt });
    return oldId;
  };
  const oneOfEach = async (guildId: string, createdAt: Date) => {
    await message(guildId, await turn(guildId, createdAt), createdAt);
    await plan(guildId, createdAt);
    await action(guildId, createdAt);
    await memory(guildId, createdAt);
    await velocity(guildId, createdAt);
    await hold(guildId, createdAt, null);
    for (const make of [prefs, webRequest, entry, question, helpSettings, policy, usage, forward]) await make(guildId, createdAt);
    await backup(guildId, createdAt, { blobIds: [await blob(guildId, createdAt)] });
  };
  /** how many rows each table holds for this server */
  const rows = async (guildId: string) => {
    const counts: Record<string, number> = {};
    for (const [key, table] of Object.entries(agentTables)) counts[key] = (await db.select().from(table)).filter((row) => row.guildId === guildId).length;
    return counts;
  };
  const each = (n: number) => Object.fromEntries(Object.keys(agentTables).map((key) => [key, n]));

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
    // it has no foreign key to guilds
    await db.delete(aiUsage);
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

    expect(await pruneAgentData(db, NOW)).toEqual({ ...NOTHING, turns: 1, messages: 1, plans: 1, actions: 1, velocity: 1 });
    expect((await db.select().from(aiTurns)).map((r) => r.id)).toEqual([newTurn]);
    expect((await db.select().from(aiTurnMessages)).map((r) => r.messageId)).toEqual([newMessage]);
    expect((await db.select().from(aiPlans)).map((r) => r.id)).toEqual([newPlan]);
    expect(await db.select().from(aiActions)).toMatchObject([{ id: newAction, snapshot: { name: "general" } }]);
    expect((await db.select().from(aiVelocity)).map((r) => r.id)).toEqual([newVelocity]);
    expect((await db.select().from(aiHolds)).map((r) => r.id).sort()).toEqual(heldHolds.sort());
    expect((await db.select().from(aiMemories)).map((r) => r.id)).toEqual(memories);
    expect(await pruneAgentData(db, NOW)).toEqual(NOTHING);
  });

  it.each([
    ["requests from the dashboard", 1, webRequest, aiWebRequests, aiWebRequests.id, "webRequests"],
    ["questions", 30, question, kbQuestions, kbQuestions.id, "questions"],
    ["the counts of what the AI cost", 400, usage, aiUsage, aiUsage.id, "usage"],
    ["pictures no backup lists", 90, blob, aiBlobs, aiBlobs.id, "blobs"],
    ["the old ids of rebuilt things", 400, forward, aiForwards, aiForwards.oldId, "forwards"],
    ["daily backups", 14, backup, aiBackups, aiBackups.id, "backups"],
    ["backups made on request", 90, (g: string, at: Date) => backup(g, at, { kind: "manual", createdBy: USER }), aiBackups, aiBackups.id, "backups"],
    ["backups made before a restore", 7, (g: string, at: Date) => backup(g, at, { kind: "before_restore", createdBy: USER }), aiBackups, aiBackups.id, "backups"],
  ] as const)("keeps %s for %i days", async (_what, days, make, table, id, counted) => {
    const g = await guild();
    await make(g, ago(days, MINUTE));
    const inside = await make(g, ago(days, -MINUTE));
    expect(await pruneAgentData(db, NOW)).toEqual({ ...NOTHING, [counted]: 1 });
    expect((await db.select({ id }).from(table)).map((row) => row.id)).toEqual([inside]);
    expect(await pruneAgentData(db, NOW)).toEqual(NOTHING);
  });

  it("keeps switches, saved answers and settings however old they are", async () => {
    const g = await guild();
    for (const make of [prefs, entry, helpSettings, policy]) await make(g, ago(3000));
    await entry(g, ago(3000), { validUntil: ago(2000) });
    expect(await pruneAgentData(db, NOW)).toEqual(NOTHING);
    expect(await rows(g)).toEqual({ ...each(0), aiMemberPrefs: 1, kbEntries: 2, kbSettings: 1, aiPolicies: 1 });
  });

  it("keeps a pinned backup until its day, and a picture as long as a backup of its server lists it", async () => {
    const [g, other] = [await guild(), await guild()];
    const [old, shared] = [await blob(g, ago(200)), await blob(g, ago(200))];
    await blob(other, ago(200), shared);
    await backup(g, ago(100), { kind: "manual", blobIds: [old, shared] });
    const pinned = await backup(g, ago(100), { blobIds: [shared], keepUntil: ago(0, -MINUTE) });
    expect(await pruneAgentData(db, NOW)).toEqual({ ...NOTHING, backups: 1, blobs: 2 });
    expect(await db.select().from(aiBackups)).toMatchObject([{ id: pinned, blobIds: [shared], data: Buffer.from("zip") }]);
    expect(await db.select().from(aiBlobs)).toMatchObject([{ guildId: g, id: shared, data: PICTURE }]);

    await db.update(aiBackups).set({ keepUntil: NOW });
    expect(await pruneAgentData(db, NOW)).toEqual({ ...NOTHING, backups: 1, blobs: 1 });
  });

  it("clears the other tables while one is missing", async () => {
    const g = await guild();
    for (const make of [plan, question, turn]) await make(g, ago(31));
    await db.execute(sql`alter table ai_plans rename to ai_plans_away`);
    try {
      // the rows of a server ZARU left go all together or not at all, so that step has to wait too
      await expect(pruneAgentData(db, NOW)).rejects.toThrow("old AI records could not be cleared: servers ZARU left, ai_plans");
    } finally {
      await db.execute(sql`alter table ai_plans_away rename to ai_plans`);
    }
    expect(await rows(g)).toEqual({ ...each(0), aiPlans: 1 });
    expect(await pruneAgentData(db, NOW)).toEqual({ ...NOTHING, plans: 1 });
  });

  it("takes private words out of rows that are there already, once nothing needs them", async () => {
    const g = await guild();
    const WORDS = "allergic to walnuts";
    const old = async (id: string, over: Partial<typeof aiTurns.$inferInsert>) => void (await db.insert(aiTurns).values({ id, guildId: g, channelId: CHANNEL, userId: USER, mode: "answer", entry: "mention", question: WORDS, status: "answered", answer: WORDS, tools: ["web_search"], createdAt: ago(3), ...over }));
    await old("a", { tools: ["my_memory"], question: `[deep] ${WORDS}` });
    // twice further down the talk, and one that was cut off
    await old("b", { parentTurnId: "a" });
    await old("c", { parentTurnId: "b" });
    await old("d", { status: "failed", tools: null });
    await old("plain", { question: "why", answer: "because" });
    await old("from-plain", { parentTurnId: "plain", question: "and then", answer: "this" });
    await old("runs", { status: null, answer: null, tools: null, question: "still going" });

    const undo = { tool: "my_memory", data: { text: WORDS }, summary: "x", fidelity: "full" };
    const mine = { tool: "my_memory", input: { action: "remember", text: WORDS, id: 0 }, undo };
    const open = await action(g, ago(0), { ...mine, undoState: "available", undoExpiresAt: ago(-1) });
    const over = await action(g, ago(2), { ...mine, undoState: "available", undoExpiresAt: ago(1) });
    const refused = await action(g, ago(2), { ...mine, undo: null, status: "refused" });
    const other = await action(g, ago(2), { input: { text: "a topic" }, undo, undoState: "expired" });
    const step = { step: 1, tool: "my_memory", rawInput: { text: WORDS }, prepared: { input: { text: WORDS }, text: WORDS, summary: "remember a note" }, why: "forced" };
    const card = async (createdAt: Date, over: Partial<typeof aiPlans.$inferInsert>) => {
      const id = await plan(g, createdAt);
      await db.update(aiPlans).set({ steps: [step], instruction: WORDS, ...over }).where(eq(aiPlans.id, id));
      return id;
    };
    const [done, recent, waits, others] = [await card(ago(3), { status: "done" }), await card(ago(1), { status: "done" }), await card(ago(3), { status: "pending" }), await card(ago(3), { status: "done", steps: [{ ...step, tool: "lock_channel" }], instruction: "lock it" })];

    expect(await pruneAgentData(db, NOW)).toEqual({ ...NOTHING, undoExpired: 1 });
    expect((await db.select().from(aiTurns).orderBy(aiTurns.id)).map((row) => [row.id, row.question, row.answer])).toEqual([
      ["a", "[deep] ", ""],
      ["b", "", ""],
      ["c", "", ""],
      ["d", "", ""],
      ["from-plain", "and then", "this"],
      ["plain", "why", "because"],
      ["runs", "still going", null],
    ]);
    const actions = new Map((await db.select().from(aiActions)).map((row) => [row.id, row]));
    // an Undo that can still be pressed keeps what it needs
    expect(actions.get(open)).toMatchObject({ input: { action: "remember", id: 0 }, undo });
    for (const id of [over, refused]) expect(actions.get(id)).toMatchObject({ input: { action: "remember", id: 0 }, undo: null });
    expect(actions.get(other)).toMatchObject({ input: { text: "a topic" }, undo });
    const plans = new Map((await db.select().from(aiPlans)).map((row) => [row.id, row]));
    expect(plans.get(done)).toMatchObject({ instruction: "", steps: [{ step: 1, tool: "my_memory", rawInput: {}, prepared: { input: {}, summary: "remember a note" } }] });
    expect(JSON.stringify(plans.get(done))).not.toContain("walnuts");
    for (const id of [recent, waits]) expect(plans.get(id)).toMatchObject({ instruction: WORDS, steps: [step] });
    expect(plans.get(others)).toMatchObject({ instruction: "lock it", steps: [{ rawInput: { text: WORDS } }] });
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
    // here the daily backup and the short-lived rows are past their own window; the rest stays
    expect(await rows(active)).toMatchObject({ aiActions: 2, aiMemories: 2, aiHolds: 2, aiMemberPrefs: 1, aiPolicies: 1, aiUsage: 1, aiBlobs: 1, aiForwards: 1, kbEntries: 1, kbSettings: 1 });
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
    ["member's switch", prefs],
    ["saved answer", (g: string, at: Date) => entry(g, at)],
    ["question", question],
    ["help channel setting", helpSettings],
    ["AI setting", policy],
    ["cost row", usage],
    ["picture", blob],
    ["backup", (g: string, at: Date) => backup(g, at, { kind: "manual" })],
    ["old id of a rebuilt thing", forward],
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
