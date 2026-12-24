import { ActionRowBuilder, ButtonBuilder, ButtonStyle, DiscordAPIError } from "discord.js";
import { and, eq, sql, type SQL } from "drizzle-orm";
import { giveaways } from "@knox/db";
import type { KnoxClient } from "../../../client.js";
import { knoxEmbed } from "../../../interactions/embed.js";
import { logger } from "../../../logger.js";

/** /giveaway start caps prizes at this; older rows (or ones the assistant made) are cut so the result still posts */
export const MAX_PRIZE_LENGTH = 200;
/** a result that can't be posted is drawn again on this many later tries, then the giveaway stays ended */
const MAX_ANNOUNCE_TRIES = 5;
const announceTries = new Map<number, number>();

/**
 * up to `count` different winners. Entries may list a user more than once (bonus-role weighting), so each pick is
 * from the raw pool, and every copy of a winner is then stripped so nobody wins twice.
 */
export function pickWinners(entries: readonly string[], count: number, random: () => number = Math.random): string[] {
  const pool = [...entries];
  const winners: string[] = [];
  while (winners.length < count && pool.length) {
    const picked = pool[Math.floor(random() * pool.length)]!;
    winners.push(picked);
    for (let j = pool.length - 1; j >= 0; j--) if (pool[j] === picked) pool.splice(j, 1);
  }
  return winners;
}

/** the pool without these users (every copy): what a reroll may still pick from */
export function withoutWinners(entries: readonly string[], winners: readonly string[]): string[] {
  const won = new Set(winners);
  return entries.filter((id) => !won.has(id));
}

/**
 * the pool without these users (every copy), worked out inside the database from the row as it is then, so it
 * can't undo another change made meanwhile (a reroll taking its own winner out)
 */
export function entriesWithout(winners: readonly string[]): SQL {
  // jsonb - text drops every array element equal to that string
  return winners.reduce<SQL>((pool, winner) => sql`${pool} - ${winner}::text`, sql`${giveaways.entries}`);
}

/** the prize as it fits in a message */
export function shownPrize(prize: string) {
  return prize.length > MAX_PRIZE_LENGTH ? `${prize.slice(0, MAX_PRIZE_LENGTH - 1).trimEnd()}…` : prize;
}

/**
 * announced: winners posted. already-ended: someone else finished it first. reopened: the result couldn't be posted,
 * so the giveaway is open again and a later try draws it. unannounced: it stays ended without a posted result.
 */
export type FinishOutcome = "announced" | "already-ended" | "reopened" | "unannounced";

class NowhereToPost extends Error {}

/** the result wasn't posted: reopen the giveaway for another try when that is safe, else leave it ended */
async function notPosted(client: KnoxClient, id: number, guildId: string, winners: string[], err: unknown): Promise<FinishOutcome> {
  // nobody saw this draw. When Discord surely didn't post it (no channel, or a refusal), reopen the giveaway so a
  // later try draws and posts again instead of losing the result; an unclear failure (a timeout) might have posted,
  // so it stays ended rather than risk a second, different set of winners
  const tries = (announceTries.get(id) ?? 0) + 1;
  const surelyNotPosted = err instanceof NowhereToPost || err instanceof DiscordAPIError;
  if (surelyNotPosted && tries < MAX_ANNOUNCE_TRIES) {
    announceTries.set(id, tries);
    const reopened = await client.db
      .update(giveaways)
      .set({ ended: false })
      .where(eq(giveaways.id, id))
      .returning({ id: giveaways.id })
      .catch(() => []);
    if (reopened.length) {
      logger.warn({ err, giveawayId: id, guildId, tries }, "giveaway result couldn't be posted; reopened to try again");
      return "reopened";
    }
  }
  announceTries.delete(id);
  logger.warn({ err, giveawayId: id, guildId, winners }, "giveaway ended without a posted result");
  return "unannounced";
}

export async function finishGiveaway(client: KnoxClient, id: number): Promise<FinishOutcome> {
  // claimed and ended in one statement: the job tick and /giveaway end (or two slow ticks) can't both draw winners
  const [row] = await client.db
    .update(giveaways)
    .set({ ended: true })
    .where(and(eq(giveaways.id, id), eq(giveaways.ended, false)))
    .returning();
  if (!row) return "already-ended";

  const winners = pickWinners(row.entries, row.winnerCount);
  const prize = shownPrize(row.prize);
  const text = winners.length ? winners.map((winner) => `<@${winner}>`).join(", ") : "Nobody joined.";
  const guild = client.guilds.cache.get(row.guildId);
  const found = guild ? await guild.channels.fetch(row.channelId).catch(() => null) : null;
  const channel = found && found.isTextBased() && !found.isDMBased() ? found : null;
  let failure: unknown = channel ? null : new NowhereToPost();
  if (channel) {
    // winners are pinged in the message text (mentions inside an embed never notify anyone)
    await channel
      .send({
        content: winners.length ? `🎉 ${text} won **${prize}**!` : undefined,
        allowedMentions: { users: winners },
        embeds: [knoxEmbed().setTitle("Giveaway ended").setDescription(`**${prize}**\nWinners: ${text}`)],
      })
      .catch((err: unknown) => {
        failure = err ?? new Error("send failed");
      });
  }
  if (failure || !channel) return notPosted(client, id, row.guildId, winners, failure);
  announceTries.delete(id);

  // winners leave the pool, so a reroll picks someone new (still weighted by bonus entries). Removed in the database
  // rather than written back from this draw's copy, so a reroll that ran during the send keeps its own removal.
  // One ended early keeps the time it really ended: a reroll is for the channel's last one
  await client.db
    .update(giveaways)
    .set({ endsAt: sql`least(${giveaways.endsAt}, now())`, ...(winners.length ? { entries: entriesWithout(winners) } : {}) })
    .where(eq(giveaways.id, id))
    .catch((err) => logger.warn({ err, giveawayId: id }, "couldn't store when the giveaway ended, or take its winners out of the pool"));

  // the Join button on the original post goes grey so nobody taps a finished giveaway
  const original = await channel.messages.fetch(row.messageId).catch(() => null);
  await original
    ?.edit({
      components: [
        new ActionRowBuilder<ButtonBuilder>().addComponents(
          new ButtonBuilder().setCustomId("knox:giveaway:ended").setLabel("Ended").setStyle(ButtonStyle.Secondary).setDisabled(true),
        ),
      ],
    })
    .catch(() => undefined);
  return "announced";
}
