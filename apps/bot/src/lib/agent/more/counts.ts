// How often a question was asked again and how often somebody had the stronger model today, counted from the rows of
// ai_turns, so the numbers stand after a restart. A turn that cost nothing got no answer from Claude and uses up no
// try; one that still runs counts.
import { and, count, eq, gt, gte, isNull, or, sql } from "drizzle-orm";
import { aiTurnMessages, aiTurns, type KnoxDb } from "@knox/db";
import { KINDS } from "./kinds.js";

type Db = Pick<KnoxDb, "select">;

const counts = or(gt(aiTurns.costUsd, 0), isNull(aiTurns.status));
/** the start of the UTC day */
const today = sql`date_trunc('day', now(), 'UTC')`;
const labels = KINDS.map((kind) => `[${kind}] `);

/** how often a button asked this question again; root: the first turn of the question */
export async function pressesOn(db: Db, guildId: string, userId: string, root: string): Promise<number> {
  const labelled = or(...labels.map((label) => sql`starts_with(${aiTurns.question}, ${label})`));
  const [row] = await db
    .select({ n: count() })
    .from(aiTurns)
    // three presses, each within a day of the answer before: older rows can't be of this question. The time is there for the index
    .where(and(eq(aiTurns.guildId, guildId), eq(aiTurns.userId, userId), gte(aiTurns.createdAt, sql`now() - interval '5 days'`), eq(aiTurns.parentTurnId, root), labelled, counts));
  return row?.n ?? 0;
}

/** answers of the stronger model today (UTC): this person's, and the whole server's */
export async function deepToday(db: Db, guildId: string, userId: string): Promise<{ mine: number; server: number; byUser: ReadonlyMap<string, number> }> {
  const rows = await db
    .select({ userId: aiTurns.userId, n: count() })
    .from(aiTurns)
    .where(and(eq(aiTurns.guildId, guildId), gte(aiTurns.createdAt, today), sql`starts_with(${aiTurns.question}, '[deep] ')`, counts))
    .groupBy(aiTurns.userId);
  const byUser = new Map(rows.map((row) => [row.userId, row.n]));
  return { mine: byUser.get(userId) ?? 0, server: rows.reduce((sum, { n }) => sum + n, 0), byUser };
}

/** the messages an answer stands in, oldest first */
export async function answerMessages(db: Db, guildId: string, turnId: string): Promise<Array<{ channelId: string; messageId: string }>> {
  const rows = await db
    .select({ channelId: aiTurnMessages.channelId, messageId: aiTurnMessages.messageId })
    .from(aiTurnMessages)
    .where(and(eq(aiTurnMessages.guildId, guildId), eq(aiTurnMessages.turnId, turnId)));
  return rows.sort((a, b) => (BigInt(a.messageId) < BigInt(b.messageId) ? -1 : 1));
}
