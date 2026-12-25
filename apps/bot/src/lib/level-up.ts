// What happens when a member reaches a new level, from chat or from voice: reward roles, then an announcement.
import { and, eq, gt, lte } from "drizzle-orm";
import type { Guild, GuildMember, TextBasedChannel } from "discord.js";
import { levelRewards } from "@knox/db";
import type { KnoxClient } from "../client.js";
import { canGrantRole } from "./roles.js";
import { knoxEmbed } from "../interactions/embed.js";

/**
 * gives the reward roles of every level above `fromLevel` up to `level`, so a jump of several levels at once (an XP
 * boost, a multiplier, a staff grant) still hands out the ones in between. Without `fromLevel`, only `level`'s own.
 */
export async function grantLevelRewards(client: KnoxClient, guild: Guild, member: GuildMember, level: number, fromLevel = level - 1) {
  const rewards = await client.db
    .select()
    .from(levelRewards)
    .where(and(eq(levelRewards.guildId, guild.id), gt(levelRewards.level, Math.min(fromLevel, level - 1)), lte(levelRewards.level, level)));
  for (const reward of rewards) {
    const role = guild.roles.cache.get(reward.roleId);
    if (canGrantRole(role) && !member.roles.cache.has(role.id)) {
      await member.roles.add(role, `Level ${reward.level} reward`).catch(() => undefined);
    }
  }
}

export async function applyLevelUp(
  client: KnoxClient,
  guild: Guild,
  member: GuildMember,
  level: number,
  embedColor: string,
  announceChannelId: string | null,
  fallback?: TextBasedChannel | null,
  how: "chat" | "voice" = "chat",
  /** the level before this jump; rewards for every level in between are given too */
  fromLevel = level - 1,
) {
  await grantLevelRewards(client, guild, member, level, fromLevel);
  const channel = announceChannelId ? await guild.channels.fetch(announceChannelId).catch(() => null) : fallback ?? null;
  if (!channel || !channel.isTextBased() || channel.isDMBased()) return;
  await channel
    .send({
      embeds: [knoxEmbed(embedColor).setTitle("Level up").setDescription(`${member} hit **level ${level}**${how === "voice" ? " (voice time)" : ""}`)],
      allowedMentions: { users: [member.id] },
    })
    .catch(() => undefined);
}
