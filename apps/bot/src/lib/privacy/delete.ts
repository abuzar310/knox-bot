// "Delete my data": what goes when somebody ticks a box of /privacy. One transaction a box, so one that fails is named and
// the others still count. There is no Undo. Daily limits and cooldowns are counted from some of these rows, so what they
// need stays: a deleted history never gives anybody new tries.
import { aiMemories, aiPlans, aiTurnMessages, aiTurns, highlights, memberProfiles, reminders, type KnoxDb } from "@knox/db";
import { and, eq, inArray, isNotNull, lt, notInArray, or, sql } from "drizzle-orm";
import type { KnoxClient } from "../../client.js";
import { logger } from "../../logger.js";
import { uncacheWord } from "../../modules/community/lib/highlights.js";
import type { AgentArea, KnoxTx } from "../agent/areas/types.js";
import { clearPrivateActions, clearPrivatePlans, emptyTurns, onlyLabel, usesTool } from "../agent/retention.js";
import type { BoxId } from "./catalog.js";

export type PersonalArea = { name: AgentArea["name"]; personal: NonNullable<AgentArea["personal"]> };
/** the areas of the AI that keep something about a person. It throws when they can't be loaded, and then the box they belong to fails */
export type PersonalAreas = () => Promise<readonly PersonalArea[]>;

export type BoxResult = { box: BoxId; ok: true; /** rows that are gone, or emptied */ count: number } | { box: BoxId; ok: false };

type Person = { guildId: string; userId: string };

async function eraseNotes(tx: KnoxTx, { guildId, userId }: Person): Promise<number> {
  const gone = await tx
    .delete(aiMemories)
    .where(and(eq(aiMemories.guildId, guildId), eq(aiMemories.scope, "self"), eq(aiMemories.subjectId, userId)))
    .returning({ id: aiMemories.id });
  // the copies: the questions they were told in, what an Undo would bring back, and cards that are over
  await emptyTurns(tx, and(eq(aiTurns.guildId, guildId), eq(aiTurns.userId, userId), usesTool(["my_memory"])));
  await clearPrivateActions(tx, ["my_memory"], { guildId, userId });
  await clearPrivatePlans(tx, ["my_memory"], { guildId, userId });
  return gone.length;
}

async function eraseQuestions(tx: KnoxTx, { guildId, userId }: Person, areas: readonly PersonalArea[]): Promise<number> {
  // an answer that is being written right now isn't one of them
  const mine = and(eq(aiTurns.guildId, guildId), eq(aiTurns.userId, userId), isNotNull(aiTurns.status));
  await tx.delete(aiTurnMessages).where(inArray(aiTurnMessages.turnId, tx.select({ id: aiTurns.id }).from(aiTurns).where(mine)));
  const old = await tx
    .delete(aiTurns)
    .where(and(mine, lt(aiTurns.createdAt, sql`date_trunc('day', now(), 'UTC')`)))
    .returning({ id: aiTurns.id });
  // today's limits are counted from these; the clean-up takes them once the day is over (retention.ts)
  const today = await tx
    .update(aiTurns)
    .set({ question: onlyLabel, answer: null })
    .where(and(mine, or(isNotNull(aiTurns.answer), sql`${aiTurns.question} <> ${onlyLabel}`)))
    .returning({ id: aiTurns.id });
  // a card repeats the words it came from; one that waits still needs them
  await tx
    .update(aiPlans)
    .set({ instruction: "" })
    .where(and(eq(aiPlans.guildId, guildId), eq(aiPlans.requesterId, userId), notInArray(aiPlans.status, ["pending", "running"])));
  let count = old.length + today.length;
  for (const { personal } of areas) count += Object.values(await personal.forget(tx, guildId, userId)).reduce((sum, n) => sum + n, 0);
  return count;
}

async function eraseReminders(tx: KnoxTx, { guildId, userId }: Person): Promise<number> {
  const gone = await tx
    .delete(reminders)
    .where(and(eq(reminders.guildId, guildId), eq(reminders.userId, userId)))
    .returning({ id: reminders.id });
  await emptyTurns(tx, and(eq(aiTurns.guildId, guildId), eq(aiTurns.userId, userId), usesTool(["my_reminders"])));
  await clearPrivateActions(tx, ["my_reminders"], { guildId, userId });
  await clearPrivatePlans(tx, ["my_reminders"], { guildId, userId });
  return gone.length;
}

const eraseHighlights = async (tx: KnoxTx, { guildId, userId }: Person): Promise<number> =>
  (
    await tx
      .delete(highlights)
      .where(and(eq(highlights.guildId, guildId), eq(highlights.userId, userId)))
      .returning({ word: highlights.word })
  ).length;

/** birthdayLastYear stays: with it nobody is wished twice in a year by typing the day in again */
const eraseBirthday = async (tx: KnoxTx, { guildId, userId }: Person): Promise<number> =>
  (
    await tx
      .update(memberProfiles)
      .set({ birthdayMonth: null, birthdayDay: null, afkReason: null })
      .where(and(eq(memberProfiles.guildId, guildId), eq(memberProfiles.userId, userId), or(isNotNull(memberProfiles.birthdayMonth), isNotNull(memberProfiles.birthdayDay), isNotNull(memberProfiles.afkReason))))
      .returning({ userId: memberProfiles.userId })
  ).length;

/** the ticked boxes, one after the other. The log gets the server, the boxes and counts, never who it was */
export async function eraseMember(client: KnoxClient, person: Person, boxes: readonly BoxId[], areas: PersonalAreas): Promise<BoxResult[]> {
  const db: KnoxDb = client.db;
  const { guildId, userId } = person;
  const run: Record<BoxId, () => Promise<number>> = {
    notes: () => db.transaction((tx) => eraseNotes(tx, person)),
    questions: async () => {
      const all = await areas();
      return db.transaction((tx) => eraseQuestions(tx, person, all));
    },
    reminders: () => db.transaction((tx) => eraseReminders(tx, person)),
    highlights: async () => {
      const count = await db.transaction((tx) => eraseHighlights(tx, person));
      uncacheWord(client, guildId, userId, null);
      return count;
    },
    birthday: async () => {
      const count = await db.transaction((tx) => eraseBirthday(tx, person));
      client.afk.get(guildId)?.delete(userId);
      return count;
    },
  };
  const results: BoxResult[] = [];
  for (const box of new Set(boxes)) {
    try {
      results.push({ box, ok: true, count: await run[box]() });
    } catch (err) {
      logger.error({ err, guildId, box }, "a member's data could not be deleted: they were told which part");
      results.push({ box, ok: false });
    }
  }
  logger.info({ guildId, results }, "a member deleted their own data");
  return results;
}

/** one note of theirs, with what an Undo or a card that is over kept of their notes; false when it is gone already */
export async function eraseNote(db: KnoxDb, { guildId, userId }: Person, id: number): Promise<boolean> {
  if (!Number.isInteger(id) || id < 1 || id > 2_147_483_647) return false;
  return db.transaction(async (tx) => {
    const gone = await tx
      .delete(aiMemories)
      .where(and(eq(aiMemories.id, id), eq(aiMemories.guildId, guildId), eq(aiMemories.scope, "self"), eq(aiMemories.subjectId, userId)))
      .returning({ id: aiMemories.id });
    if (!gone.length) return false;
    await clearPrivateActions(tx, ["my_memory"], { guildId, userId });
    await clearPrivatePlans(tx, ["my_memory"], { guildId, userId });
    return true;
  });
}
