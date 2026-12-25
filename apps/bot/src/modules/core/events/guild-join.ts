import {
  AuditLogEvent,
  ChannelType,
  Events,
  PermissionFlagsBits,
  type Guild,
  type NewsChannel,
  type TextChannel,
  type User,
} from "discord.js";
import type { KnoxBoundEvent } from "../../../types.js";
import type { KnoxClient } from "../../../client.js";
import { aboutComponents, applyGuildNickname, introEmbed } from "../../../lib/about.js";
import { agentEnabledFor } from "../../../lib/agent/flags.js";
import { rankSetupPayload } from "../../../lib/rank-setup.js";
import { ensureGuildSettings } from "../../../config/save-settings.js";
import { logger } from "../../../logger.js";

async function findInviter(guild: Guild): Promise<User | null> {
  try {
    const logs = await guild.fetchAuditLogs({ type: AuditLogEvent.BotAdd, limit: 8 });
    const botId = guild.client.user?.id;
    const entry = logs.entries.find((e) => e.targetId === botId);
    const executor = entry?.executor;
    if (!executor || executor.partial) {
      if (!entry?.executorId) return null;
      return guild.client.users.fetch(entry.executorId).catch(() => null);
    }
    return executor;
  } catch {
    return null;
  }
}

async function findIntroChannel(guild: Guild): Promise<TextChannel | NewsChannel | null> {
  const me = guild.members.me ?? (await guild.members.fetchMe());
  const canTalk = (channel: TextChannel | NewsChannel | null | undefined) =>
    Boolean(
      channel &&
        channel.permissionsFor(me)?.has([
          PermissionFlagsBits.ViewChannel,
          PermissionFlagsBits.SendMessages,
          PermissionFlagsBits.EmbedLinks,
        ]),
    );

  if (guild.systemChannel && canTalk(guild.systemChannel)) return guild.systemChannel;

  const text = [...guild.channels.cache.values()]
    .filter(
      (ch): ch is TextChannel | NewsChannel =>
        ch.type === ChannelType.GuildText || ch.type === ChannelType.GuildAnnouncement,
    )
    .filter((ch) => canTalk(ch))
    .sort((a, b) => a.rawPosition - b.rawPosition)[0];

  return text ?? null;
}

export const guildJoinEvent: KnoxBoundEvent = {
  name: Events.GuildCreate,
  async execute(...args: unknown[]) {
    const guild = args[0] as Guild;
    if (!guild.available) return;
    if (guild.joinedTimestamp && Date.now() - guild.joinedTimestamp > 90_000) return;

    const client = guild.client as KnoxClient;
    try {
      await ensureGuildSettings(client, {
        id: guild.id,
        name: guild.name,
        icon: guild.icon,
        ownerId: guild.ownerId,
      });
    } catch (err) {
      logger.warn({ err, guildId: guild.id }, "join settings failed");
    }

    await applyGuildNickname(guild);

    const inviter = (await findInviter(guild)) ?? (await guild.fetchOwner().catch(() => null))?.user ?? null;
    const intro = introEmbed(inviter, guild.name);
    if (agentEnabledFor("answer")) intro.addFields({ name: "AI", value: "I also answer questions with AI. Admins: `/ai mode` changes that or switches it off, `/ai channels` keeps it out of a channel." });

    if (inviter) {
      await inviter
        .send({
          embeds: [intro],
          components: aboutComponents(),
        })
        .catch(() => undefined);
    }

    const channel = await findIntroChannel(guild);
    if (channel) {
      await channel.send({ embeds: [intro], components: aboutComponents({ staffRoles: true }) }).catch((err) => {
        logger.warn({ err, guildId: guild.id }, "join intro channel failed");
      });
      await channel.send(rankSetupPayload(guild)).catch((err) => {
        logger.warn({ err, guildId: guild.id }, "join rank setup failed");
      });
    }
  },
};
