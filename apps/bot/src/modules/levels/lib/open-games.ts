// Blackjack hands and higher-lower ladders wait for their buttons in memory, with the bet already taken. A clean stop
// (Ctrl-C, the supervisor restarting the bot) settles them first, the way their 90 s timers would, while Discord and
// the database are still up. A crash, a power cut or a closed console window can't settle them: their bets stay
// listed in a small file (stake-journal.ts) and the next start pays them back.
import { Events } from "discord.js";
import { setTimeout as sleep } from "node:timers/promises";
import type { KnoxClient } from "../../../client.js";
import { logger } from "../../../logger.js";
import { addWallet } from "../../../lib/xp.js";
import { settleOpenBlackjack } from "./blackjack.js";
import { settleOpenHigherLower } from "./higher-lower.js";
import { stakeJournal } from "./stake-journal.js";

const REFUND_TRIES = 5;
const REFUND_RETRY_MS = 60_000;

/** pays back the bets of games the last run never settled; a database that isn't up yet gets a few more tries */
async function refundLeftoverBets(client: KnoxClient, attempt = 1): Promise<void> {
  // the bet is also the stake, so it lands in full even over a cash cap
  const { refunded, failed } = await stakeJournal.refundLeftovers((s) => addWallet(client.db, s.guildId, s.userId, s.bet, s.bet));
  if (refunded) logger.info({ refunded }, "paid back bets of games a crash left open");
  if (!failed) return;
  logger.warn({ failed, attempt }, "could not pay back some bets of games a crash left open");
  if (attempt < REFUND_TRIES) setTimeout(() => void refundLeftoverBets(client, attempt + 1), REFUND_RETRY_MS).unref();
}

/**
 * pays back leftover bets once this copy is logged in. Not before: a second copy waiting for the instance lock would
 * read the running copy's open games as leftovers and pay them twice.
 */
export function refundBetsWhenReady(client: KnoxClient) {
  client.once(Events.ClientReady, () => {
    void refundLeftoverBets(client).catch((err) => logger.warn({ err }, "paying back leftover bets failed"));
  });
}

/** pays out every open game; gives up waiting after `maxWaitMs` so a slow database can't hold up the stop */
export async function settleOpenGames(client: KnoxClient, maxWaitMs = 4_000) {
  if (!client.blackjack.size && !client.higherLower.size) return;
  const settling = Promise.allSettled([settleOpenBlackjack(client), settleOpenHigherLower(client)]).then(([bj, hl]) => {
    logger.info({ blackjack: bj.status === "fulfilled" ? bj.value : 0, higherLower: hl.status === "fulfilled" ? hl.value : 0 }, "open games settled before stopping");
  });
  await Promise.race([settling, sleep(maxWaitMs)]);
}

/** runs settleOpenGames before the client is destroyed, which is the first thing the bot's shutdown does */
export function settleGamesOnShutdown(client: KnoxClient) {
  const destroy = client.destroy.bind(client);
  client.destroy = async () => {
    await settleOpenGames(client).catch((err) => logger.warn({ err }, "settling open games failed"));
    return destroy();
  };
}
