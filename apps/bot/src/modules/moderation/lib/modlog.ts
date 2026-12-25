import {
  EmbedBuilder,
  escapeMarkdown,
  type Guild,
  type GuildMember,
  type User,
} from "discord.js";
import type { GuildSettings } from "@knox/config";
import { formatDuration } from "./duration.js";
import { postLog, streamChannelId, type LogStream } from "../../../lib/log-target.js";
import { keptRoleAbove } from "../../../lib/role-guard.js";
import { logger } from "../../../logger.js";

/**
 * Posts a case to the log channel. Never throws: the action it records has already happened, so a log channel ZARU
 * can't write in must not turn a done ban into an error, or stop a warn before its DM and escalation.
 */
export async function sendModLog(
  guild: Guild,
  settings: GuildSettings | null,
  input: {
    title: string;
    caseNumber: number;
    action: string;
    target: User;
    moderator: User;
    reason: string;
    durationMs?: number | null;
    color?: number;
    /** one more line about how it went (DM_NOT_DELIVERED) */
    note?: string;
  },
) {
  const embed = new EmbedBuilder()
    .setColor(input.color ?? 0xe8ff47)
    .setTitle(input.title)
    .addFields(
      { name: "Case", value: `#${input.caseNumber}`, inline: true },
      { name: "Action", value: input.action, inline: true },
      {
        name: "Target",
        value: `${input.target.tag} (\`${input.target.id}\`)`,
        inline: false,
      },
      {
        name: "Moderator",
        value: `${input.moderator.tag} (\`${input.moderator.id}\`)`,
        inline: false,
      },
      { name: "Reason", value: (input.reason || "No reason provided").slice(0, 1000) },
    )
    .setTimestamp(new Date());

  if (input.durationMs) {
    embed.addFields({
      name: "Duration",
      value: formatDuration(input.durationMs),
      inline: true,
    });
  }
  if (input.note) embed.addFields({ name: "Note", value: input.note.slice(0, 1000) });

  await postCase(guild, settings, embed);
}

async function postCase(guild: Guild, settings: GuildSettings | null, embed: EmbedBuilder): Promise<void> {
  const channelId = settings?.logChannelId;
  if (!channelId) return;
  const channel = await guild.channels.fetch(channelId).catch(() => null);
  if (!channel || !channel.isTextBased() || channel.isDMBased()) return;
  await channel.send({ embeds: [embed] }).catch((err: unknown) => logger.debug({ err, guildId: guild.id, channelId }, "mod log post failed"));
}

const MASS_LOG_PEOPLE = 40;

/** one post for a step on many members: who, by whom and why, and the first 40 of them. Never throws, like sendModLog */
export async function sendMassModLog(
  guild: Guild,
  settings: GuildSettings | null,
  input: { title: string; cases: { from: number; to: number } | null; people: readonly { id: string; name: string }[]; moderator: User; reason: string; durationMs?: number | null; color?: number },
) {
  const { cases, people } = input;
  const shown = people.slice(0, MASS_LOG_PEOPLE).map(({ id, name }) => `${escapeMarkdown(name.replace(/\s+/g, " ").slice(0, 32))} (\`${id}\`)`);
  if (people.length > shown.length) shown.push(`and ${people.length - shown.length} more`);
  const embed = new EmbedBuilder()
    .setColor(input.color ?? 0xe8ff47)
    .setTitle(input.title)
    .setDescription(shown.join("\n").slice(0, 4000) || null)
    .addFields(
      { name: "Cases", value: !cases ? "none" : cases.from === cases.to ? `#${cases.from}` : `#${cases.from} to #${cases.to}`, inline: true },
      { name: "Members", value: String(people.length), inline: true },
      { name: "Moderator", value: `${input.moderator.tag} (\`${input.moderator.id}\`)`, inline: false },
      { name: "Reason", value: (input.reason || "No reason provided").slice(0, 1000) },
    )
    .setTimestamp(new Date());
  if (input.durationMs) embed.addFields({ name: "Duration", value: formatDuration(input.durationMs), inline: true });
  await postCase(guild, settings, embed);
}

/** a one-line entry in the log channel for actions that have no case (purge, lock, slowmode, lifted bans) */
export async function logLine(
  guild: Guild,
  settings: GuildSettings | null,
  title: string,
  text: string,
  color = 0xe8ff47,
  stream: LogStream = "mod",
) {
  if (!streamChannelId(settings, stream)) return;
  await postLog(guild, settings, stream, {
    embeds: [new EmbedBuilder().setColor(color).setTitle(title).setDescription(text.slice(0, 2000)).setTimestamp(new Date())],
  });
}

/** the note on a case's post when the member's DMs are closed */
export const DM_NOT_DELIVERED = "DM not delivered";

/** tells the member what happened, by DM, best effort (send it before a kick or ban: afterwards the DM can't open). False when it didn't arrive */
export async function notifyTarget(user: User, guild: Guild, what: string, reason: string, durationMs?: number | null): Promise<boolean> {
  const when = durationMs ? ` for **${formatDuration(durationMs)}**` : "";
  return user
    .send({ content: `**${guild.name}:** you were ${what}${when}.\nReason: ${(reason || "No reason provided").slice(0, 500)}`, allowedMentions: { parse: [] } })
    .then(
      () => true,
      () => false,
    );
}

/** a protected role cannot be kicked, banned, muted, or disconnected by ZARU */
export function protectedBlock(
  target: { roles: { cache: { has(id: string): boolean } } },
  roleIds: readonly string[] | undefined,
): string | null {
  if (!roleIds?.length) return null;
  if (!roleIds.some((id) => target.roles.cache.has(id))) return null;
  return "They have a protected role. I won't kick, ban, mute, or disconnect them.";
}

export function canModerate(
  moderator: GuildMember,
  target: GuildMember,
): string | null {
  if (moderator.id === target.id) return "You can't moderate yourself.";
  if (target.id === moderator.guild.ownerId) return "You can't moderate the server owner.";
  if (target.user.bot) return "Use Discord's tools for bots.";
  if (
    moderator.id !== moderator.guild.ownerId &&
    moderator.roles.highest.position <= target.roles.highest.position
  ) {
    return "You can't moderate someone with an equal or higher role.";
  }
  if (moderator.id !== moderator.guild.ownerId && keptRoleAbove(target, moderator.roles.highest)) {
    return "They are quarantined, and the roles they get back are equal to or higher than yours.";
  }
  const me = moderator.guild.members.me;
  if (me && me.roles.highest.position <= target.roles.highest.position) {
    return "ZARU's role is too low to moderate that member.";
  }
  return null;
}
