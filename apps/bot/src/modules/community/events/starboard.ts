import {
  ChannelType,
  Events,
  PermissionFlagsBits,
  type GuildBasedChannel,
  type MessageReaction,
  type PartialMessageReaction,
  type User,
} from "discord.js";
import { and, eq } from "drizzle-orm";
import { starboardMap } from "@knox/db";
import type { KnoxBoundEvent } from "../../../types.js";
import type { KnoxClient } from "../../../client.js";
import { knoxEmbed } from "../../../interactions/embed.js";
import { logger } from "../../../logger.js";

/**
 * Whether a message from this channel may be copied to the board: never from a private thread, never from an
 * NSFW channel to a board that isn't, and never from a channel some role that reads the board can't see (staff
 * rooms, hidden channels), since the board would show it to them.
 */
export function boardMayShow(source: GuildBasedChannel, board: GuildBasedChannel): boolean {
  if (source.type === ChannelType.PrivateThread) return false;
  // a thread follows its parent channel
  const from = source.isThread() ? source.parent : source;
  if (!from) return false;
  const nsfw = (channel: GuildBasedChannel) => "nsfw" in channel && channel.nsfw === true;
  if (nsfw(from) && !nsfw(board)) return false;
  for (const role of source.guild.roles.cache.values()) {
    const readsBoard = board.permissionsFor(role)?.has(PermissionFlagsBits.ViewChannel) ?? false;
    if (readsBoard && !from.permissionsFor(role)?.has(PermissionFlagsBits.ViewChannel)) return false;
  }
  return true;
}

/** stars on one message are handled one at a time, so two quick stars can't both post it */
const syncing = new Map<string, Promise<void>>();

function oneAtATime(key: string, task: () => Promise<void>): Promise<void> {
  const next = (syncing.get(key) ?? Promise.resolve()).then(task).catch((err) => logger.warn({ err }, "starboard update failed"));
  syncing.set(key, next);
  void next.then(() => {
    if (syncing.get(key) === next) syncing.delete(key);
  });
  return next;
}

/** bring the starboard in line with a message's current ⭐ count: post, update, or take down */
async function syncStar(reaction: MessageReaction | PartialMessageReaction, user: User) {
  if (user.bot) return;
  if (reaction.emoji.name !== "⭐") return;
  // each run reads the message afresh, so the last one in line posts the latest count
  await oneAtATime(reaction.message.id, () => syncStarNow(reaction));
}

async function syncStarNow(reaction: MessageReaction | PartialMessageReaction) {
  const message = await reaction.message.fetch().catch(() => null);
  if (!message?.guild || message.author.bot) return;
  const client = message.client as KnoxClient;
  const cached = await client.guildConfig.get(message.guild.id);
  if (!cached.settings.moduleFlags.community) return;
  const f = cached.settings.features;
  if (!f.starboardEnabled || !f.starboardChannelId) return;
  if (message.channelId === f.starboardChannelId) return;
  const count = message.reactions.cache.get("⭐")?.count ?? 0;

  const board = await message.guild.channels.fetch(f.starboardChannelId).catch(() => null);
  if (!board || !board.isTextBased() || board.isDMBased()) return;

  const [existing] = await client.db
    .select()
    .from(starboardMap)
    .where(and(eq(starboardMap.guildId, message.guild.id), eq(starboardMap.sourceMessageId, message.id)))
    .limit(1);

  if (count < f.starboardMin) {
    // stars taken back below the bar: the board entry comes down
    if (existing) {
      const starMsg = await board.messages.fetch(existing.starMessageId).catch(() => null);
      await starMsg?.delete().catch(() => undefined);
      await client.db
        .delete(starboardMap)
        .where(and(eq(starboardMap.guildId, message.guild.id), eq(starboardMap.sourceMessageId, message.id)));
    }
    return;
  }
  if (!message.channel.isDMBased() && !boardMayShow(message.channel, board)) return;

  const embed = knoxEmbed(cached.settings.embedColor)
    .setAuthor({ name: message.author.username, iconURL: message.author.displayAvatarURL() })
    .setDescription(message.content?.slice(0, 1800) || "*attachment / embed*")
    .setFooter({ text: `⭐ ${count}` });
  const image = message.attachments.find((a) => a.contentType?.startsWith("image/"));
  if (image) embed.setImage(image.url);

  if (existing) {
    const starMsg = await board.messages.fetch(existing.starMessageId).catch(() => null);
    if (starMsg) await starMsg.edit({ embeds: [embed] }).catch(() => undefined);
    return;
  }
  const sent = await board.send({ embeds: [embed], content: `${message.url}` });
  const [saved] = await client.db
    .insert(starboardMap)
    .values({
      guildId: message.guild.id,
      sourceMessageId: message.id,
      starMessageId: sent.id,
    })
    .onConflictDoNothing()
    .returning({ starMessageId: starboardMap.starMessageId });
  // someone else's post got there first (another ZARU, mid-restart): ours would be a duplicate with no entry
  if (!saved) await sent.delete().catch(() => undefined);
}

export const starboardEvent: KnoxBoundEvent = {
  name: Events.MessageReactionAdd,
  async execute(...args: unknown[]) {
    await syncStar(args[0] as MessageReaction | PartialMessageReaction, args[1] as User);
  },
};

export const starboardRemoveEvent: KnoxBoundEvent = {
  name: Events.MessageReactionRemove,
  async execute(...args: unknown[]) {
    await syncStar(args[0] as MessageReaction | PartialMessageReaction, args[1] as User);
  },
};
