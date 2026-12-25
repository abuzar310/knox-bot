// The SQL behind the dashboard's AI page (docs/ai-brain/wave2/drafts/dashboard.md §3-§5): the letter box between the
// website and the bot, and what the page reads. The database's clock counts in every comparison, because the website
// and the bot run on two machines. Nothing here writes to a table other than ai_web_requests.
import { randomInt } from "node:crypto";
import { and, arrayContains, desc, eq, gt, gte, inArray, isNull, lt, notInArray, or, sql, type SQL } from "drizzle-orm";
import type { KnoxDb } from "./client.js";
import { aiActions, aiHolds, aiPlans, aiTurnMessages, aiTurns, aiWebRequests, commandOverrides, guilds } from "./schema.js";

/** Postgres tells the bot on this channel that a request is waiting */
export const AI_WEB_CHANNEL = "knox_ai_web";

const PAYLOAD_MAX = 8 * 1024;
const RESULT_MAX = 200 * 1024;
const ID_CHARS = "0123456789abcdefghijklmnopqrstuvwxyz";

/** per person and server. A page question lives 10 seconds: nobody waits longer, and a late answer helps nobody */
export const WEB_LIMITS = { look: { seconds: 10, open: 3, minute: 30 } } as const;
export type WebKind = keyof typeof WEB_LIMITS;

export type WebRequestRow = typeof aiWebRequests.$inferSelect;
/** names one request, and only for the person and server it belongs to */
export type WebRequestRef = { id: string; guildId: string; userId: string };

const ago = (amount: number, unit: "second" | "minute" | "day") => sql`now() - ${amount}::float8 * ${sql.raw(`interval '1 ${unit}'`)}`;
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value) ?? "", "utf8");
const isRequest = (ref: WebRequestRef) => and(eq(aiWebRequests.id, ref.id), eq(aiWebRequests.guildId, ref.guildId), eq(aiWebRequests.userId, ref.userId));
/** a request the bot died with blocks nobody for longer than this */
const stillOpen = or(and(eq(aiWebRequests.status, "pending"), gt(aiWebRequests.expiresAt, sql`now()`)), and(eq(aiWebRequests.status, "running"), gt(aiWebRequests.createdAt, ago(5, "minute"))));

// ───────────────────────────────────────────────────────────── the website's side of the letter box

export type AddedRequest = { ok: true; id: string } | { ok: false; why: "limit" | "size" | "no_guild" };

/** puts a question in and wakes the bot. One person's requests are counted one after the other, so twenty at once can't pass the limit together */
export async function addWebRequest(db: KnoxDb, input: { guildId: string; userId: string; kind: WebKind; payload: Record<string, unknown> }): Promise<AddedRequest> {
  const { guildId, userId, kind, payload } = input;
  if (!/^\d{17,20}$/.test(userId)) throw new Error("a dashboard request needs a Discord user id");
  if (bytes(payload) > PAYLOAD_MAX) return { ok: false, why: "size" };
  const limits = WEB_LIMITS[kind];
  const id = `web${Array.from({ length: 12 }, () => ID_CHARS[randomInt(ID_CHARS.length)]).join("")}`;
  return db.transaction(async (tx): Promise<AddedRequest> => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`${guildId}:${userId}`}, 0))`);
    const [guild] = await tx.select({ id: guilds.id }).from(guilds).where(eq(guilds.id, guildId)).limit(1);
    if (!guild) return { ok: false, why: "no_guild" };
    const [used] = await tx
      .select({ open: sql<number>`(count(*) filter (where ${stillOpen}))::int`, minute: sql<number>`(count(*) filter (where ${gt(aiWebRequests.createdAt, ago(1, "minute"))}))::int` })
      .from(aiWebRequests)
      .where(and(eq(aiWebRequests.guildId, guildId), eq(aiWebRequests.userId, userId), eq(aiWebRequests.kind, kind), gt(aiWebRequests.createdAt, ago(5, "minute"))));
    if (used!.open >= limits.open || used!.minute >= limits.minute) return { ok: false, why: "limit" };
    await tx.insert(aiWebRequests).values({ id, guildId, userId, kind, payload, expiresAt: sql`now() + ${limits.seconds}::float8 * interval '1 second'` });
    await tx.execute(sql`select pg_notify(${AI_WEB_CHANNEL}, ${id})`);
    return { ok: true, id };
  });
}

export async function readWebRequest(db: KnoxDb, ref: WebRequestRef): Promise<{ status: string; result: unknown } | null> {
  const [row] = await db.select({ status: aiWebRequests.status, result: aiWebRequests.result }).from(aiWebRequests).where(isRequest(ref)).limit(1);
  return row ?? null;
}

/** nobody took it: it never runs any more. False when the bot was faster */
export async function withdrawWebRequest(db: KnoxDb, ref: WebRequestRef): Promise<boolean> {
  const rows = await db
    .update(aiWebRequests)
    .set({ status: "failed", finishedAt: sql`now()`, payload: {} })
    .where(and(isRequest(ref), eq(aiWebRequests.status, "pending")))
    .returning({ id: aiWebRequests.id });
  return rows.length > 0;
}

/** the answer was read: names and texts go at once. The empty row stays for the limits until retention clears it */
export async function forgetWebAnswer(db: KnoxDb, ref: WebRequestRef): Promise<void> {
  await db
    .update(aiWebRequests)
    .set({ result: null, payload: {} })
    .where(and(isRequest(ref), notInArray(aiWebRequests.status, ["pending", "running"])));
}

// ───────────────────────────────────────────────────────────── the bot's side

/** the oldest request that still counts, now running. One statement, so a request never runs twice; people in `busy` wait for their turn */
export async function claimWebRequest(db: KnoxDb, busy: readonly string[] = []): Promise<WebRequestRow | null> {
  const next = db
    .select({ id: aiWebRequests.id })
    .from(aiWebRequests)
    .where(and(eq(aiWebRequests.status, "pending"), gt(aiWebRequests.expiresAt, sql`now()`), busy.length ? notInArray(aiWebRequests.userId, [...busy]) : undefined))
    .orderBy(aiWebRequests.createdAt)
    .limit(1)
    .for("update", { skipLocked: true });
  const [row] = await db
    .update(aiWebRequests)
    .set({ status: "running" })
    // "=", not "in": Postgres may run a sub-select behind "in" once per row, and then one claim takes several requests
    .where(and(eq(aiWebRequests.id, sql`(${next})`), eq(aiWebRequests.status, "pending")))
    .returning();
  return row ?? null;
}

/** false when the answer is too big to store; the row is still running then */
export async function finishWebRequest(db: KnoxDb, id: string, status: "done" | "refused" | "failed", result: unknown): Promise<boolean> {
  if (bytes(result) > RESULT_MAX) return false;
  await db
    .update(aiWebRequests)
    .set({ status, result, finishedAt: sql`now()` })
    .where(and(eq(aiWebRequests.id, id), eq(aiWebRequests.status, "running")));
  return true;
}

/** at the bot's start: what was running went down with the last run. It never runs again */
export async function failInterruptedWebRequests(db: KnoxDb, line: string): Promise<number> {
  const rows = await db
    .update(aiWebRequests)
    .set({ status: "failed", result: { line }, finishedAt: sql`now()` })
    .where(eq(aiWebRequests.status, "running"))
    .returning({ id: aiWebRequests.id });
  return rows.length;
}

/** how long the oldest live request has waited, in seconds; null when none waits */
export async function longestWebWait(db: KnoxDb): Promise<number | null> {
  const [row] = await db
    .select({ seconds: sql<number | null>`extract(epoch from now() - min(${aiWebRequests.createdAt}))::float8` })
    .from(aiWebRequests)
    .where(and(eq(aiWebRequests.status, "pending"), gt(aiWebRequests.expiresAt, sql`now()`)));
  return row?.seconds ?? null;
}

/** the bot is answering somebody right now, so a question nobody took may only be waiting its turn */
export async function webIsBusy(db: KnoxDb): Promise<boolean> {
  const [row] = await db.select({ id: aiWebRequests.id }).from(aiWebRequests).where(and(eq(aiWebRequests.status, "running"), gt(aiWebRequests.createdAt, ago(20, "second")))).limit(1);
  return !!row;
}

/** answers nobody came to read */
export async function clearWebAnswers(db: KnoxDb): Promise<number> {
  const rows = await db
    .update(aiWebRequests)
    .set({ result: null, payload: {} })
    .where(and(lt(aiWebRequests.createdAt, ago(5, "minute")), notInArray(aiWebRequests.status, ["running"]), or(sql`${aiWebRequests.result} is not null`, sql`${aiWebRequests.payload} <> '{}'::jsonb`)))
    .returning({ id: aiWebRequests.id });
  return rows.length;
}

/** a word to the bot itself, to learn whether it hears this channel */
export async function sayOnWebChannel(db: KnoxDb, word: string): Promise<void> {
  await db.execute(sql`select pg_notify(${AI_WEB_CHANNEL}, ${word})`);
}

// ───────────────────────────────────────────────────────────── what the page shows

/** never the input, the Undo data or what a delete removed: the page has no use for them */
const ledgerColumns = {
  id: aiActions.id,
  guildId: aiActions.guildId,
  channelId: aiActions.channelId,
  turnId: aiActions.turnId,
  planId: aiActions.planId,
  step: aiActions.step,
  tool: aiActions.tool,
  requesterId: aiActions.requesterId,
  approverId: aiActions.approverId,
  summary: aiActions.summary,
  status: aiActions.status,
  error: aiActions.error,
  targetIds: aiActions.targetIds,
  createdIds: aiActions.createdIds,
  progressIds: aiActions.progressIds,
  undoesActionId: aiActions.undoesActionId,
  undoState: aiActions.undoState,
  undoNote: aiActions.undoNote,
  undoneBy: aiActions.undoneBy,
  undoneAt: aiActions.undoneAt,
  undoExpiresAt: aiActions.undoExpiresAt,
  /** by the database's clock */
  undoOpen: sql<boolean>`coalesce(${aiActions.undoState} = 'available' and ${aiActions.undoExpiresAt} > now(), false)`,
  createdAt: aiActions.createdAt,
};
export type LedgerRow = Awaited<ReturnType<typeof ledgerRows>>[number];

export type LedgerFilter = {
  requesterId?: string;
  tool?: string;
  /** asked in this channel, or about it */
  channelId?: string;
  days: number;
  state?: "undoable" | "problems";
};

/**
 * One page, newest first, and whether older ones follow. A reverse stands on the step it reversed, so it has no line of
 * its own. `ownOnly`: nothing of anyone else. `personalTools`: only their owner ever gets those rows.
 */
export async function ledgerPage(
  db: KnoxDb,
  guildId: string,
  input: { viewerId: string; ownOnly: boolean; personalTools: Iterable<string>; filter: LedgerFilter; before?: number; limit: number },
): Promise<{ rows: LedgerRow[]; older: LedgerRow | null }> {
  const { filter, viewerId } = input;
  const own = eq(aiActions.requesterId, viewerId);
  const where: Array<SQL | undefined> = [
    eq(aiActions.guildId, guildId),
    isNull(aiActions.undoesActionId),
    input.ownOnly ? own : or(own, notInArray(aiActions.tool, [...input.personalTools])),
    gte(aiActions.createdAt, ago(filter.days, "day")),
    input.before ? lt(aiActions.id, input.before) : undefined,
    filter.requesterId ? eq(aiActions.requesterId, filter.requesterId) : undefined,
    filter.tool ? eq(aiActions.tool, filter.tool) : undefined,
    filter.channelId ? or(eq(aiActions.channelId, filter.channelId), arrayContains(aiActions.targetIds, [filter.channelId]), arrayContains(aiActions.createdIds, [filter.channelId])) : undefined,
    filter.state === "undoable" ? and(eq(aiActions.undoState, "available"), gt(aiActions.undoExpiresAt, sql`now()`)) : undefined,
    filter.state === "problems" ? inArray(aiActions.status, ["failed", "refused"]) : undefined,
  ];
  const rows = await db.select(ledgerColumns).from(aiActions).where(and(...where)).orderBy(desc(aiActions.id)).limit(input.limit + 1);
  return { rows: rows.slice(0, input.limit), older: rows[input.limit] ?? null };
}

export async function ledgerRows(db: KnoxDb, guildId: string, ids: readonly number[]) {
  if (!ids.length) return [];
  return db.select(ledgerColumns).from(aiActions).where(and(eq(aiActions.guildId, guildId), inArray(aiActions.id, [...ids])));
}

/** who asked, with which tools (null: still running or cut off, so nobody knows) and where the answer stands. Never the words */
export type TurnFacts = { id: string; userId: string; tools: string[] | null; messageId: string | null; messageChannelId: string | null };

export async function turnFacts(db: KnoxDb, guildId: string, turnIds: readonly string[]): Promise<TurnFacts[]> {
  if (!turnIds.length) return [];
  const [turns, messages] = await Promise.all([
    db.select({ id: aiTurns.id, userId: aiTurns.userId, tools: aiTurns.tools }).from(aiTurns).where(and(eq(aiTurns.guildId, guildId), inArray(aiTurns.id, [...turnIds]))),
    db
      .select({ turnId: aiTurnMessages.turnId, messageId: aiTurnMessages.messageId, channelId: aiTurnMessages.channelId })
      .from(aiTurnMessages)
      .where(and(eq(aiTurnMessages.guildId, guildId), inArray(aiTurnMessages.turnId, [...turnIds])))
      .orderBy(desc(aiTurnMessages.createdAt), desc(aiTurnMessages.messageId)),
  ]);
  // the last one written is the first message of the answer
  const first = new Map(messages.map((m) => [m.turnId, m]));
  return turns.map((turn) => ({ ...turn, messageId: first.get(turn.id)?.messageId ?? null, messageChannelId: first.get(turn.id)?.channelId ?? null }));
}

/**
 * What people wrote to ZARU, by turn id. The viewer's own words, and for the server owner everyone's, except of a turn
 * that used a private tool or was cut off so that nobody knows.
 */
export async function turnWords(db: KnoxDb, guildId: string, input: { turnIds: readonly string[]; viewerId: string; serverOwner: boolean; privateTools: Iterable<string> }): Promise<Map<string, string>> {
  if (!input.turnIds.length) return new Map();
  const own = eq(aiTurns.userId, input.viewerId);
  const secret = sql.join([...input.privateTools].map((tool) => sql`${tool}`), sql`, `);
  const open = and(sql`jsonb_typeof(${aiTurns.tools}) = 'array'`, sql`not exists (select 1 from jsonb_array_elements_text(case when jsonb_typeof(${aiTurns.tools}) = 'array' then ${aiTurns.tools} else '[]'::jsonb end) as used(tool) where used.tool in (${secret}))`);
  const rows = await db
    .select({ id: aiTurns.id, question: aiTurns.question })
    .from(aiTurns)
    .where(and(eq(aiTurns.guildId, guildId), inArray(aiTurns.id, [...input.turnIds]), input.serverOwner ? or(own, open) : own));
  // a question that came from a button is stored as "[again] …"; the label isn't the asker's
  return new Map(rows.map((row) => [row.id, row.question.replace(/^\[\w+\] /, "").trim()]));
}

/** cards that wait for a tap, newest first. Never their steps' texts or the words they came from */
export async function waitingCards(db: KnoxDb, guildId: string, input: { ownerId?: string; limit: number }) {
  return db
    .select({
      id: aiPlans.id,
      turnId: aiPlans.turnId,
      requesterId: aiPlans.requesterId,
      channelId: aiPlans.channelId,
      cardChannelId: aiPlans.cardChannelId,
      cardMessageId: aiPlans.cardMessageId,
      tools: sql<string[]>`jsonb_path_query_array(${aiPlans.steps}, '$[*].tool')`,
      expiresAt: aiPlans.expiresAt,
    })
    .from(aiPlans)
    .where(and(eq(aiPlans.guildId, guildId), eq(aiPlans.status, "pending"), gt(aiPlans.expiresAt, sql`now()`), input.ownerId ? eq(aiPlans.requesterId, input.ownerId) : undefined))
    .orderBy(desc(aiPlans.createdAt))
    .limit(input.limit);
}
export type WaitingCard = Awaited<ReturnType<typeof waitingCards>>[number];

/** where the cards of these plans stand, and the steps of those that still wait for a tap */
export async function plansOf(db: KnoxDb, guildId: string, planIds: readonly string[]) {
  if (!planIds.length) return [];
  return db
    .select({
      id: aiPlans.id,
      requesterId: aiPlans.requesterId,
      channelId: aiPlans.channelId,
      cardChannelId: aiPlans.cardChannelId,
      cardMessageId: aiPlans.cardMessageId,
      replyVisibility: aiPlans.replyVisibility,
      waitingSteps: sql<unknown[] | null>`case when ${aiPlans.status} = 'pending' and ${aiPlans.expiresAt} > now() then ${aiPlans.steps} end`,
    })
    .from(aiPlans)
    .where(and(eq(aiPlans.guildId, guildId), inArray(aiPlans.id, [...planIds])));
}
export type WebPlan = Awaited<ReturnType<typeof plansOf>>[number];

export async function openHolds(db: KnoxDb, guildId: string): Promise<Array<{ userId: string; reason: string; createdAt: Date }>> {
  return db
    .select({ userId: aiHolds.userId, reason: aiHolds.reason, createdAt: aiHolds.createdAt })
    .from(aiHolds)
    .where(and(eq(aiHolds.guildId, guildId), isNull(aiHolds.liftedAt)))
    .orderBy(desc(aiHolds.createdAt))
    .limit(25);
}

/** the /safety rules of one server, for the website's own check */
export async function commandOverridesOf(db: KnoxDb, guildId: string): Promise<Array<{ commandName: string; allowType: string; allowId: string; effect: string }>> {
  return db
    .select({ commandName: commandOverrides.commandName, allowType: commandOverrides.allowType, allowId: commandOverrides.allowId, effect: commandOverrides.effect })
    .from(commandOverrides)
    .where(eq(commandOverrides.guildId, guildId));
}

// ───────────────────────────────────────────────────────────── /privacy

export async function countWebRequests(db: KnoxDb, guildId: string, userId: string): Promise<number> {
  return db.$count(aiWebRequests, and(eq(aiWebRequests.guildId, guildId), eq(aiWebRequests.userId, userId)));
}
