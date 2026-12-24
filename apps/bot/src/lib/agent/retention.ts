// How long ZARU's AI keeps what it stores (design.md §1.10, §4.5; wave2/design-wave2.md §4). Runs once a day, also with
// the AI off. Like store-db.ts it reaches the AI's tables, so jobs.ts loads it dynamically.
import { guilds, type KnoxDb } from "@knox/db";
import { and, eq, exists, gte, inArray, isNull, lt, lte, not, notExists, or, sql } from "drizzle-orm";
import { agentTables } from "./store-db.js";

const { aiActions, aiBackups, aiBlobs, aiForwards, aiHolds, aiPlans, aiTurnMessages, aiTurns, aiUsage, aiVelocity, aiWebRequests, kbQuestions } = agentTables;

const DAY_MS = 86_400_000;
/** days; memories, a member's own switches, saved answers and settings have none: they stay until removed, or until ZARU has left the server */
const KEEP = { messages: 7, turns: 30, plans: 30, actions: 90, velocity: 2, liftedHolds: 90, webRequests: 1, questions: 30, usage: 400, blobs: 90, forwards: 400, leftGuild: 30 };
/** the same for backups, by kind; `manual` is the longest, and holds for any other kind too */
const KEEP_BACKUP = { daily: 14, before_restore: 7, manual: 90 };
/** what the GuildDelete handler sets as the owner id; GuildCreate puts the real one back */
const LEFT = "unknown";

export type PruneResult = {
  turns: number;
  messages: number;
  plans: number;
  actions: number;
  undoExpired: number;
  velocity: number;
  webRequests: number;
  questions: number;
  usage: number;
  backups: number;
  blobs: number;
  forwards: number;
  leftGuilds: number;
};

/**
 * Deletes rows past their window (a delete's snapshot goes with its action), marks Undos past their deadline as
 * expired, and removes everything the AI stored about a server ZARU left once its newest row there is 30 days old.
 * Without `now` it asks the database for the time: every stored time is the database's, and the PC the bot runs on may
 * be fast or slow. A table that can't be cleared doesn't stop the others; at the end the error names it, so the daily
 * job tries again.
 */
export async function pruneAgentData(db: KnoxDb, now?: Date): Promise<PruneResult> {
  const at = now ?? new Date((await db.execute<{ now: string }>(sql`select now() as now`))[0]!.now);
  const before = (days: number) => new Date(at.getTime() - days * DAY_MS);
  const failed: Array<{ what: string; err: unknown }> = [];
  const clear = async (what: string, run: () => PromiseLike<{ count: number }>): Promise<number> => {
    try {
      return (await run()).count;
    } catch (err) {
      failed.push({ what, err });
      return 0;
    }
  };

  // first, while every row that shows when the server was last active is still there
  const leftGuilds = await clear("servers ZARU left", async () => ({ count: await purgeLeftGuilds(db, before(KEEP.leftGuild)) }));
  const messages = await clear("ai_turn_messages", () => db.delete(aiTurnMessages).where(lt(aiTurnMessages.createdAt, before(KEEP.messages))));
  const turns = await clear("ai_turns", () => db.delete(aiTurns).where(lt(aiTurns.createdAt, before(KEEP.turns))));
  const plans = await clear("ai_plans", () => db.delete(aiPlans).where(lt(aiPlans.createdAt, before(KEEP.plans))));
  const actions = await clear("ai_actions", () => db.delete(aiActions).where(lt(aiActions.createdAt, before(KEEP.actions))));
  const velocity = await clear("ai_velocity", () => db.delete(aiVelocity).where(lt(aiVelocity.createdAt, before(KEEP.velocity))));
  await clear("ai_holds", () => db.delete(aiHolds).where(lt(aiHolds.liftedAt, before(KEEP.liftedHolds))));
  const webRequests = await clear("ai_web_requests", () => db.delete(aiWebRequests).where(lt(aiWebRequests.createdAt, before(KEEP.webRequests))));
  const questions = await clear("kb_questions", () => db.delete(kbQuestions).where(lt(kbQuestions.createdAt, before(KEEP.questions))));
  const usage = await clear("ai_usage", () => db.delete(aiUsage).where(lt(aiUsage.createdAt, before(KEEP.usage))));
  const olderBackup = (kind: keyof typeof KEEP_BACKUP) => lt(aiBackups.createdAt, before(KEEP_BACKUP[kind]));
  const backups = await clear("ai_backups", () =>
    db.delete(aiBackups).where(
      and(
        or(and(eq(aiBackups.kind, "daily"), olderBackup("daily")), and(eq(aiBackups.kind, "before_restore"), olderBackup("before_restore")), olderBackup("manual")),
        or(isNull(aiBackups.keepUntil), lte(aiBackups.keepUntil, at)),
      ),
    ),
  );
  // after the backups: a picture goes with the last one that lists it
  const listedIn = db
    .select({ one: sql`1` })
    .from(aiBackups)
    .where(and(eq(aiBackups.guildId, aiBlobs.guildId), sql`${aiBlobs.id} = any(${aiBackups.blobIds})`));
  const blobs = await clear("ai_blobs", () => db.delete(aiBlobs).where(and(lt(aiBlobs.createdAt, before(KEEP.blobs)), notExists(listedIn))));
  const forwards = await clear("ai_forwards", () => db.delete(aiForwards).where(lt(aiForwards.createdAt, before(KEEP.forwards))));
  const undoExpired = await clear("Undos", () =>
    db
      .update(aiActions)
      .set({ undoState: "expired" })
      .where(and(eq(aiActions.undoState, "available"), lte(aiActions.undoExpiresAt, at))),
  );
  if (failed.length) {
    throw new AggregateError(
      failed.map(({ err }) => err),
      `old AI records could not be cleared: ${failed.map(({ what }) => what).join(", ")}`,
    );
  }
  return { turns, messages, plans, actions, undoExpired, velocity, webRequests, questions, usage, backups, blobs, forwards, leftGuilds };
}

/** the number of servers whose rows went. The server's own row stays locked meanwhile, so a rejoin waits or is seen */
async function purgeLeftGuilds(db: KnoxDb, cutoff: Date): Promise<number> {
  const tables = Object.values(agentTables);
  return db.transaction(async (tx) => {
    const rowsOf = (since?: Date) =>
      or(
        ...tables.map((table) =>
          exists(
            tx
              .select({ one: sql`1` })
              .from(table)
              .where(and(eq(table.guildId, guilds.id), since && gte(table.createdAt, since))),
          ),
        ),
      )!;
    const left = await tx
      .select({ id: guilds.id })
      .from(guilds)
      .where(and(eq(guilds.ownerId, LEFT), rowsOf(), not(rowsOf(cutoff))))
      .for("update");
    if (!left.length) return 0;
    const ids = left.map((guild) => guild.id);
    for (const table of tables) await tx.delete(table).where(inArray(table.guildId, ids));
    return left.length;
  });
}
