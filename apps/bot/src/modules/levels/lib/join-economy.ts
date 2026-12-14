import type { GuildMember } from "discord.js";
import { memberProfiles } from "@knox/db";
import type { KnoxClient } from "../../../client.js";
import { getEconomyCaps, roomUnderCap } from "../../../lib/economy-caps.js";

/**
 * UnbelievaBoat set-start-balance: a member's first ever profile here starts with bank coins. Only a brand-new row gets
 * them, so leaving and rejoining (or emptying a wallet first) can't farm the start balance again.
 */
export async function applyJoinStartBalance(client: KnoxClient, member: GuildMember) {
  if (member.user.bot) return;
  const cached = await client.guildConfig.get(member.guild.id);
  const start = cached.settings.features.startBankBalance ?? 0;
  if (start <= 0 || !cached.settings.features.economyEnabled) return;
  const { maxBank } = await getEconomyCaps(client.db, member.guild.id);
  await client.db
    .insert(memberProfiles)
    .values({ guildId: member.guild.id, userId: member.id, bank: Math.min(start, roomUnderCap(0, maxBank)) })
    .onConflictDoNothing({ target: [memberProfiles.guildId, memberProfiles.userId] });
}
