// A rolling server lottery: members buy tickets with coins into a shared pot, and on a timer ZARU draws one
// weighted-random winner, pays the whole pot, and starts the next round. If nobody entered, the pot rolls over.
// The draw and every ticket purchase lock the lottery row inside a transaction, so a ticket bought during a draw lands
// either in the round being drawn (with its coins in the pot that is paid) or in the next one, never in neither.
import { and, eq, lte, sql } from "drizzle-orm";
import { lotteries, lotteryTickets, memberProfiles, type KnoxDb } from "@knox/db";
import type { KnoxClient } from "../../../client.js";
import { MAX_COINS, getEconomyCaps, roomUnderCap } from "../../../lib/economy-caps.js";
import { logger } from "../../../logger.js";

export const MAX_TICKETS = 100;

export function nextDraw(intervalHours: number, from = new Date()): Date {
  return new Date(from.getTime() + intervalHours * 3_600_000);
}

/** pick a winner by ticket weight; pure, so the odds are testable */
export function pickWinner(entries: { userId: string; tickets: number }[], roll: number): string | null {
  const total = entries.reduce((sum, e) => sum + e.tickets, 0);
  if (total <= 0) return null;
  let target = Math.floor(roll * total);
  for (const e of entries) {
    target -= e.tickets;
    if (target < 0) return e.userId;
  }
  return entries[entries.length - 1]?.userId ?? null;
}

/**
 * how a jackpot lands: the winner's wallet up to the cash cap, then the bank up to the bank cap; whatever still doesn't
 * fit stays in the pot for the next round, so a cap never destroys the coins other members paid in
 */
export function splitJackpot(pot: number, wallet: number, bank: number, caps: { maxWallet: number; maxBank: number }) {
  const toWallet = Math.min(pot, roomUnderCap(wallet, caps.maxWallet));
  const toBank = Math.min(pot - toWallet, roomUnderCap(bank, caps.maxBank));
  return { toWallet, toBank, left: pot - toWallet - toBank };
}

/**
 * adds bought tickets and their price to the pot in one transaction that locks the lottery row first (the draw takes
 * the same lock), so the tickets and the coins always belong to the same round. Null when there is no lottery or the
 * pot can't hold more (the caller refunds).
 */
export async function addLotteryTickets(db: KnoxDb, guildId: string, userId: string, count: number, cost: number): Promise<{ pot: number; tickets: number } | null> {
  return db.transaction(async (tx) => {
    const [round] = await tx
      .update(lotteries)
      .set({ pot: sql`${lotteries.pot} + ${cost}` })
      .where(and(eq(lotteries.guildId, guildId), sql`${lotteries.pot}::bigint + ${cost} <= ${MAX_COINS}`))
      .returning({ pot: lotteries.pot });
    if (!round) return null;
    const [mine] = await tx
      .insert(lotteryTickets)
      .values({ guildId, userId, tickets: count })
      .onConflictDoUpdate({ target: [lotteryTickets.guildId, lotteryTickets.userId], set: { tickets: sql`${lotteryTickets.tickets} + ${count}` } })
      .returning({ tickets: lotteryTickets.tickets });
    return { pot: round.pot, tickets: mine?.tickets ?? count };
  });
}

/** run every tick: draw any lottery whose time is up */
export async function runLotteryDraws(client: KnoxClient) {
  const due = await client.db.select().from(lotteries).where(lte(lotteries.drawAt, new Date())).catch(() => []);
  for (const row of due) {
    // claim the draw by pushing drawAt forward first, so a slow draw can't run twice
    const claimed = await client.db
      .update(lotteries)
      .set({ drawAt: nextDraw(row.intervalHours) })
      .where(and(eq(lotteries.guildId, row.guildId), lte(lotteries.drawAt, new Date())))
      .returning({ guildId: lotteries.guildId });
    if (!claimed.length) continue;
    await drawOne(client, row.guildId, row.channelId).catch((err) => logger.warn({ err, guildId: row.guildId }, "lottery draw failed"));
  }
}

type DrawResult =
  | { kind: "rollover"; pot: number }
  | { kind: "won"; winner: string; pot: number; paid: number; left: number; wallet: number; odds: number };

/**
 * one draw as one transaction: the lottery row is locked, so the pot read here is the pot paid, the tickets removed
 * are exactly the tickets drawn from, and the winner's coins land in the same commit
 */
async function settleDraw(db: KnoxDb, guildId: string, caps: { maxWallet: number; maxBank: number }): Promise<DrawResult | null> {
  return db.transaction(async (tx) => {
    const [round] = await tx.select({ pot: lotteries.pot }).from(lotteries).where(eq(lotteries.guildId, guildId)).for("update");
    if (!round) return null;
    const entries = await tx
      .delete(lotteryTickets)
      .where(eq(lotteryTickets.guildId, guildId))
      .returning({ userId: lotteryTickets.userId, tickets: lotteryTickets.tickets });
    const winner = round.pot > 0 ? pickWinner(entries, Math.random()) : null;
    if (!winner) return { kind: "rollover", pot: round.pot };
    const [profile] = await tx
      .select({ wallet: memberProfiles.wallet, bank: memberProfiles.bank })
      .from(memberProfiles)
      .where(and(eq(memberProfiles.guildId, guildId), eq(memberProfiles.userId, winner)))
      .for("update");
    // a winner with no profile row can't be paid: the whole pot rolls over
    const split = profile ? splitJackpot(round.pot, profile.wallet, profile.bank, caps) : { toWallet: 0, toBank: 0, left: round.pot };
    if (profile) {
      await tx
        .update(memberProfiles)
        .set({ wallet: profile.wallet + split.toWallet, bank: profile.bank + split.toBank })
        .where(and(eq(memberProfiles.guildId, guildId), eq(memberProfiles.userId, winner)));
    }
    await tx.update(lotteries).set({ pot: split.left }).where(eq(lotteries.guildId, guildId));
    const total = entries.reduce((sum, e) => sum + e.tickets, 0);
    const mine = entries.find((e) => e.userId === winner)?.tickets ?? 0;
    return {
      kind: "won",
      winner,
      pot: round.pot,
      paid: split.toWallet + split.toBank,
      left: split.left,
      wallet: (profile?.wallet ?? 0) + split.toWallet,
      odds: total > 0 ? Math.round((mine / total) * 100) : 0,
    };
  });
}

async function drawOne(client: KnoxClient, guildId: string, channelId: string | null) {
  const announce = async (text: string) => {
    if (!channelId) return;
    const guild = client.guilds.cache.get(guildId);
    const channel = guild ? await guild.channels.fetch(channelId).catch(() => null) : null;
    if (channel?.isTextBased() && !channel.isDMBased()) await channel.send({ content: text, allowedMentions: { parse: ["users"] } }).catch(() => undefined);
  };

  const result = await settleDraw(client.db, guildId, await getEconomyCaps(client.db, guildId));
  if (!result) return;
  if (result.kind === "rollover") {
    if (result.pot > 0) await announce(`🎟️ Lottery drawn: nobody bought a ticket, so **${result.pot}** coins roll over to the next round.`);
    return; // pot stays (drawAt already advanced)
  }
  // the "X of the Y jackpot" wording only when a cap really kept part of the pot back
  const won = result.left > 0 ? `won **${result.paid}** of the **${result.pot}** coin jackpot` : `won the **${result.pot}** coin jackpot`;
  const kept = result.left > 0 ? ` Their wallet and bank were full, so **${result.left}** coins stay in the pot for the next round.` : "";
  await announce(
    `🎉 **Lottery!** <@${result.winner}> ${won} with a ${result.odds}% chance (wallet **${result.wallet}**).${kept} A new round starts now — \`/lottery buy\` to enter.`,
  );
}
