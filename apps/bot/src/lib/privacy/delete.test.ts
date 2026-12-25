// What each box deletes, on a real Postgres (when TEST_DATABASE_URL names a server), with no area of the AI started: the
// presser's rows in this server and nobody else's, no way to new daily tries, and one failing box that stops no other.
import {
  aiActions,
  aiMemberPrefs,
  aiMemories,
  aiPlans,
  aiTurnMessages,
  aiTurns,
  aiWebRequests,
  applyMigrations,
  createDb,
  guilds,
  highlights,
  kbQuestions,
  memberProfiles,
  reminders,
  type KnoxDb,
  type KnoxPool,
} from "@knox/db";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { KnoxClient } from "../../client.js";
import { logger } from "../../logger.js";
import { personalAreas } from "../agent/areas/index.js";
import { deepToday } from "../agent/more/counts.js";
import { pruneAgentData } from "../agent/retention.js";
import { createDbStore } from "../agent/store-db.js";
import { snowflake } from "../agent/testing/ids.js";
import { resetPrefsForTests, setPref } from "../ai-prefs.js";
import { BOXES, type BoxId } from "./catalog.js";
import { eraseMember, eraseNote, type PersonalAreas } from "./delete.js";

const SERVER = process.env.TEST_DATABASE_URL;
if (process.env.CI && !SERVER) throw new Error("TEST_DATABASE_URL must be set in CI: without it every test here that needs Postgres is skipped");

const [HERE, THERE] = [snowflake(1), snowflake(2)];
const [ANA, BEN] = [snowflake(501), snowflake(502)];
const SECRET = "allergic to walnuts";
const DAY = 86_400_000;

describe.skipIf(!SERVER)("deleting one's own data, on Postgres", () => {
  const name = `zaru_privacy_${process.pid}_${Date.now().toString(36)}`;
  const admin = SERVER ? createDb(SERVER) : null!;
  let pool: KnoxPool;
  let db: KnoxDb;
  let client: KnoxClient;
  let n = 0;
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
    vi.restoreAllMocks();
    vi.spyOn(logger, "info").mockImplementation(() => undefined);
    resetPrefsForTests();
    await db.delete(guilds);
    for (const id of [HERE, THERE]) await db.insert(guilds).values({ id, name: "Test", ownerId: "1" });
    client = { db, highlightWords: new Map([[HERE, new Map([["walnut", new Set([ANA, BEN])]])]]), afk: new Map([[HERE, new Set([ANA, BEN])]]) } as unknown as KnoxClient;
  });

  const areas: PersonalAreas = async () => personalAreas();
  const erase = (boxes: BoxId[], from: PersonalAreas = areas) => eraseMember(client, { guildId: HERE, userId: ANA }, boxes, from);
  const ago = (days: number) => new Date(Date.now() - days * DAY);

  type Turn = Partial<typeof aiTurns.$inferInsert>;
  const turn = async (guildId: string, userId: string, over: Turn = {}): Promise<string> => {
    const id = `t${++n}`;
    await db.insert(aiTurns).values({ id, guildId, channelId: "1", userId, mode: "answer", entry: "mention", question: "why does ice float", status: "answered", answer: "it is lighter", tools: [], costUsd: 0.01, webSearches: 1, ...over });
    await db.insert(aiTurnMessages).values({ messageId: `m${n}`, turnId: id, guildId, channelId: "1" });
    return id;
  };
  const plan = async (userId: string, over: Partial<typeof aiPlans.$inferInsert> = {}): Promise<string> => {
    const id = `p${++n}`;
    await db.insert(aiPlans).values({ id, guildId: HERE, channelId: "1", requesterId: userId, turnId: "t0", instruction: `remember ${SECRET}`, steps: [{ step: 1, tool: "my_memory", rawInput: { action: "remember", text: SECRET, id: 0 }, prepared: { input: { action: "remember", text: SECRET }, text: SECRET, summary: "remember a note", risk: "low", targets: [] }, why: "forced" }, { step: 2, tool: "lock_channel", rawInput: { channel: "5" }, prepared: { input: { channel: "5" }, summary: "lock it" }, why: "risk" }], tainted: false, askedAt: 1, replyVisibility: "public", status: "done", expiresAt: ago(0), ...over });
    return id;
  };
  const action = async (userId: string, over: Partial<typeof aiActions.$inferInsert> = {}): Promise<number> => {
    const [row] = await db
      .insert(aiActions)
      .values({ guildId: HERE, channelId: "1", step: 1, tool: "my_memory", requesterId: userId, input: { action: "forget", id: 3 }, summary: "forget note #3", risk: "low", status: "done", undo: { tool: "my_memory", data: { op: "remember", text: SECRET } }, undoState: "available", undoExpiresAt: ago(-1), auditReason: "x", ...over })
      .returning({ id: aiActions.id });
    return row!.id;
  };
  /** one row of everything for this person in this server */
  const everything = async (guildId: string, userId: string): Promise<void> => {
    await db.insert(aiMemories).values({ guildId, scope: "self", subjectId: userId, authorId: userId, text: SECRET });
    await turn(guildId, userId);
    await turn(guildId, userId, { createdAt: ago(3) });
    await db.insert(aiWebRequests).values({ id: `web${++n}`, guildId, userId, kind: "look", payload: {}, createdAt: ago(0.1), expiresAt: ago(0) });
    await db.insert(kbQuestions).values({ guildId, channelId: "1", messageId: `q${n}`, userId, question: "can I", outcome: "unanswered", posted: true });
    await setPref(db, guildId, userId, { language: "hi", readable: false });
    await db.insert(reminders).values({ guildId, userId, channelId: "1", text: "call home", fireAt: ago(-1) });
    await db.insert(highlights).values({ guildId, userId, word: "walnut" });
    await db.insert(memberProfiles).values({ guildId, userId, birthdayMonth: 3, birthdayDay: 4, birthdayLastYear: 2026, afkReason: "lunch", wallet: 500, lastDailyAt: ago(0) });
  };
  /** how many rows of this person each table still has */
  const left = async (guildId: string, userId: string) => ({
    notes: await db.$count(aiMemories, and(eq(aiMemories.guildId, guildId), eq(aiMemories.subjectId, userId))),
    turns: await db.$count(aiTurns, and(eq(aiTurns.guildId, guildId), eq(aiTurns.userId, userId))),
    web: await db.$count(aiWebRequests, and(eq(aiWebRequests.guildId, guildId), eq(aiWebRequests.userId, userId))),
    help: await db.$count(kbQuestions, and(eq(kbQuestions.guildId, guildId), eq(kbQuestions.userId, userId))),
    reminders: await db.$count(reminders, and(eq(reminders.guildId, guildId), eq(reminders.userId, userId))),
    words: await db.$count(highlights, and(eq(highlights.guildId, guildId), eq(highlights.userId, userId))),
  });
  const FULL = { notes: 1, turns: 2, web: 1, help: 1, reminders: 1, words: 1 };
  const profile = async (userId: string) => (await db.select().from(memberProfiles).where(and(eq(memberProfiles.guildId, HERE), eq(memberProfiles.userId, userId))))[0]!;

  it("every box together leaves nothing of the person here but today's counters, and touches nobody else and no other server", async () => {
    for (const [guildId, userId] of [[HERE, ANA], [HERE, BEN], [THERE, ANA]] as const) await everything(guildId, userId);
    const results = await erase(BOXES.map((box) => box.id));
    expect(results.every((one) => one.ok && one.count > 0)).toBe(true);
    expect(await left(HERE, ANA)).toEqual({ notes: 0, turns: 1, web: 0, help: 0, reminders: 0, words: 0 });
    expect(await left(HERE, BEN)).toEqual(FULL);
    expect(await left(THERE, ANA)).toEqual(FULL);
    // coins, cooldowns and the year of the last wish are no part of the boxes
    expect(await profile(ANA)).toMatchObject({ birthdayMonth: null, birthdayDay: null, afkReason: null, birthdayLastYear: 2026, wallet: 500, lastDailyAt: expect.any(Date) });
    expect(await profile(BEN)).toMatchObject({ birthdayMonth: 3, afkReason: "lunch" });
    // the switch is a wish, not a trace: it stays, and the style goes
    expect((await db.select().from(aiMemberPrefs).where(and(eq(aiMemberPrefs.guildId, HERE), eq(aiMemberPrefs.userId, ANA))))[0]).toMatchObject({ readable: false, language: null });
    expect([...client.highlightWords.get(HERE)!.get("walnut")!, ...client.afk.get(HERE)!]).toEqual([BEN, BEN]);
    expect(JSON.stringify(vi.mocked(logger.info).mock.calls)).not.toContain(ANA);
  });

  it.each(BOXES.map((box) => box.id))("the box %s alone leaves the others' rows", async (box) => {
    await everything(HERE, ANA);
    await erase([box]);
    const now = await left(HERE, ANA);
    const gone = Object.entries(FULL).filter(([key, count]) => now[key as keyof typeof FULL] < count).map(([key]) => key);
    expect(gone).toEqual({ notes: ["notes"], questions: ["turns", "web", "help"], reminders: ["reminders"], highlights: ["words"], birthday: [] }[box]);
    expect((await profile(ANA)).birthdayMonth).toBe(box === "birthday" ? null : 3);
  });

  it("today's limits stay used up, the stronger model's too, and those rows go with the next day's clean-up", async () => {
    const store = createDbStore(db);
    const today = await turn(HERE, ANA, { question: "[deep] why does ice float" });
    await turn(HERE, ANA);
    await turn(HERE, ANA, { createdAt: ago(2) });
    const running = await turn(HERE, ANA, { status: null, answer: null });
    const before = [await store.turns.countToday(HERE, ANA, "answer"), await store.turns.guildToday(HERE), (await deepToday(db, HERE, ANA)).mine];
    await erase(["questions"]);
    expect([await store.turns.countToday(HERE, ANA, "answer"), await store.turns.guildToday(HERE), (await deepToday(db, HERE, ANA)).mine]).toEqual(before);
    expect(await store.turns.get(HERE, today)).toMatchObject({ question: "[deep] " });
    // no reply goes on from them, and an answer that is being written is left alone
    expect((await db.select().from(aiTurnMessages)).map((row) => row.turnId)).toEqual([running]);
    expect((await store.turns.get(HERE, running))?.question).toBe("why does ice float");
    await pruneAgentData(db);
    expect(await db.$count(aiTurns)).toBe(3);
    await pruneAgentData(db, ago(-1));
    expect((await db.select().from(aiTurns)).map((row) => row.id)).toEqual([running]);
  });

  it("forgetting all notes leaves no copy of one: not in an Undo, a refused step, an old question or a card that is over", async () => {
    await db.insert(aiMemories).values({ guildId: HERE, scope: "self", subjectId: ANA, authorId: ANA, text: SECRET });
    await turn(HERE, ANA, { question: `remember I'm ${SECRET}`, answer: `ok, ${SECRET}`, tools: ["my_memory"] });
    await action(ANA);
    await action(ANA, { status: "refused", input: { action: "remember", text: SECRET, id: 0 }, undo: null, undoState: "none" });
    await plan(ANA);
    const waits = await plan(ANA, { status: "pending", steps: [], instruction: "lock it" });
    const bens = await action(BEN);
    await erase(["notes"]);
    const dump = JSON.stringify([await db.select().from(aiMemories), await db.select().from(aiTurns), await db.select().from(aiActions).where(eq(aiActions.requesterId, ANA)), await db.select().from(aiPlans)]);
    expect(dump).not.toContain("walnut");
    expect((await db.select().from(aiActions).where(eq(aiActions.requesterId, ANA)).orderBy(aiActions.id)).map((row) => [row.undo, row.undoState, row.input])).toEqual([[null, "expired", { action: "forget", id: 3 }], [null, "none", { action: "remember", id: 0 }]]);
    // the steps that weren't private stay as they were, and so does a card that still waits
    expect((await db.select().from(aiPlans)).find((row) => row.status === "done")!.steps).toMatchObject([{ tool: "my_memory", rawInput: {}, prepared: { input: {}, summary: "remember a note" } }, { tool: "lock_channel", rawInput: { channel: "5" }, prepared: { input: { channel: "5" } } }]);
    expect((await db.select().from(aiPlans).where(eq(aiPlans.id, waits)))[0]!.instruction).toBe("lock it");
    expect((await db.select().from(aiActions).where(eq(aiActions.id, bens)))[0]).toMatchObject({ undoState: "available", undo: { data: { text: SECRET } } });
  });

  it("one box that fails is named, changes nothing, and the others go on", async () => {
    vi.spyOn(logger, "error").mockImplementation(() => undefined);
    await everything(HERE, ANA);
    const broken: PersonalAreas = async () => [...personalAreas(), { name: "recovery", personal: { lines: async () => [], forget: async () => Promise.reject(new Error("no")) } }];
    const results = await erase(["questions", "reminders"], broken);
    expect(results).toEqual([{ box: "questions", ok: false }, { box: "reminders", ok: true, count: 1 }]);
    expect(await left(HERE, ANA)).toEqual({ ...FULL, reminders: 0 });
    // the same when the AI's parts can't be loaded at all
    expect(await erase(["questions"], async () => Promise.reject(new Error("no file")))).toEqual([{ box: "questions", ok: false }]);
  });

  it("one note of one's own, and never somebody else's by its number", async () => {
    const [mine, bens] = await db.insert(aiMemories).values([ANA, BEN].map((userId) => ({ guildId: HERE, scope: "self", subjectId: userId, authorId: userId, text: SECRET }))).returning({ id: aiMemories.id });
    const person = { guildId: HERE, userId: ANA };
    expect([await eraseNote(db, person, bens!.id), await eraseNote(db, { ...person, guildId: THERE }, mine!.id), await eraseNote(db, person, 1e12), await eraseNote(db, person, NaN)]).toEqual([false, false, false, false]);
    // with the copy an Undo would bring back
    const undo = await action(ANA);
    expect([await eraseNote(db, person, mine!.id), await eraseNote(db, person, mine!.id)]).toEqual([true, false]);
    expect((await db.select().from(aiActions).where(eq(aiActions.id, undo)))[0]).toMatchObject({ undo: null, undoState: "expired" });
    expect(await db.$count(aiMemories)).toBe(1);
  });
});
