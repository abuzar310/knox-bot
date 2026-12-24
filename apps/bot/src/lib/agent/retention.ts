// How long ZARU's AI keeps what it stores (design.md §1.10, §4.5). Runs once a day. Like store-db.ts it reaches the
// ai_* tables, so jobs.ts loads it dynamically.
import { guilds, type KnoxDb } from "@knox/db";
import { and, eq, exists, gte, inArray, lt, lte, not, or, sql } from "drizzle-orm";
import { agentTables } from "./store-db.js";

const { aiActions, aiHolds, aiPlans, aiTurnMessages, aiTurns, aiVelocity } = agentTables;

const DAY_MS = 86_400_000;
/** days; memories have none: they stay until forgotten, or until ZARU has left the server */
const KEEP = { messages: 7, turns: 30, plans: 30, actions: 90, velocity: 2, liftedHolds: 90, leftGuild: 30 };
/** what the GuildDelete handler sets as the owner id; GuildCreate puts the real one back */
const LEFT = "unknown";

export type PruneResult = { turns: number; messages: number; plans: number; actions: number; undoExpired: number; velocity: number; leftGuilds: number };

/**
 * Deletes rows past their window (a delete's snapshot goes with its action), marks Undos past their deadline as
 * expired, and removes everything the AI stored about a server ZARU left once its newest row there is 30 days old.
 * Without `now` it asks the database for the time: every stored time is the database's, and the PC the bot runs on may
 * be fast or slow.
 */
export async function pruneAgentData(db: KnoxDb, now?: Date): Promise<PruneResult> {
  const at = now ?? new Date((await db.execute<{ now: string }>(sql`select now() as now`))[0]!.now);
  const before = (days: number) => new Date(at.getTime() - days * DAY_MS);
  // first, while every row that shows when the server was last active is still there
  const leftGuilds = await purgeLeftGuilds(db, before(KEEP.leftGuild));
  const messages = await db.delete(aiTurnMessages).where(lt(aiTurnMessages.createdAt, before(KEEP.messages)));
  const turns = await db.delete(aiTurns).where(lt(aiTurns.createdAt, before(KEEP.turns)));
  const plans = await db.delete(aiPlans).where(lt(aiPlans.createdAt, before(KEEP.plans)));
  const actions = await db.delete(aiActions).where(lt(aiActions.createdAt, before(KEEP.actions)));
  const velocity = await db.delete(aiVelocity).where(lt(aiVelocity.createdAt, before(KEEP.velocity)));
  await db.delete(aiHolds).where(lt(aiHolds.liftedAt, before(KEEP.liftedHolds)));
  const undos = await db
    .update(aiActions)
    .set({ undoState: "expired" })
    .where(and(eq(aiActions.undoState, "available"), lte(aiActions.undoExpiresAt, at)));
  return { turns: turns.count, messages: messages.count, plans: plans.count, actions: actions.count, undoExpired: undos.count, velocity: velocity.count, leftGuilds };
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
