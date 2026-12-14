// Lockdown: stop everyone writing in every public text channel at once, and open exactly those channels again.
// Reached through /raidmode lockdown on|off and the ZARU assistant ("lock down the server").
import { ChannelType, PermissionFlagsBits, type ChatInputCommandInteraction, type Guild, type NewsChannel, type TextChannel } from "discord.js";
import { and, asc, eq, sql } from "drizzle-orm";
import { auditLogs } from "@knox/db";
import type { KnoxClient } from "../../../client.js";
import { persistGuildSettings } from "../../../config/save-settings.js";
import { knoxEmbed } from "../../../interactions/embed.js";
import { logger } from "../../../logger.js";
import { lockdownReopenValue, type OverwriteState } from "./lock-kit.js";
import { logLine } from "./modlog.js";

const MAX_CHANNELS = 100;

export type LockdownResult = { ok: true; count: number; message: string } | { ok: false; error: string };

/** text and announcement channels where @everyone may currently write */
function openChannels(guild: Guild): Array<TextChannel | NewsChannel> {
  return [...guild.channels.cache.values()]
    .filter((c): c is TextChannel | NewsChannel => c.type === ChannelType.GuildText || c.type === ChannelType.GuildAnnouncement)
    .filter((c) => {
      const everyone = c.permissionsFor(guild.roles.everyone);
      return everyone.has(PermissionFlagsBits.ViewChannel) && everyone.has(PermissionFlagsBits.SendMessages);
    });
}

/** lock (or reopen) every public text channel; `actorTag` is written into the audit reason and the log line */
export async function lockdownGuild(client: KnoxClient, guild: Guild, mode: "on" | "off", reasonRaw: string | null, actorTag: string): Promise<LockdownResult> {
  const me = guild.members.me ?? (await guild.members.fetchMe());
  if (!me.permissions.has(PermissionFlagsBits.ManageChannels)) return { ok: false, error: "I need **Manage Channels** for a lockdown." };
  const cached = await client.guildConfig.get(guild.id);
  const mod = cached.settings.moderation;

  if (mode === "on") {
    if (mod.lockdownChannelIds.length) return { ok: false, error: "A lockdown is already on. /raidmode lockdown off (or \"ZARU, end the lockdown\") ends it." };
    const reason = reasonRaw?.trim() || "Lockdown";
    const locked: string[] = [];
    // a channel open to everyone is not under /lock, whatever an old record says (a lock undone by hand): the record
    // goes, so ending the lockdown opens that channel again
    const lockRecords = await channelLockIds(client, guild.id);
    const candidates = openChannels(guild).slice(0, MAX_CHANNELS);
    // record the list before locking: if the save is refused, nothing is locked that "lockdown off" wouldn't know about
    try {
      await persistGuildSettings(client, guild.id, { ...cached.settings, moderation: { ...mod, lockdownChannelIds: candidates.map((c) => c.id) } });
    } catch (err) {
      logger.warn({ err, guildId: guild.id }, "lockdown list could not be saved");
      return { ok: false, error: "I couldn't save the lockdown list, so nothing was locked. Try again in a few seconds." };
    }
    for (const channel of candidates) {
      const ok = await channel.permissionOverwrites
        .edit(guild.roles.everyone, { SendMessages: false }, { reason: `Lockdown by ${actorTag}: ${reason}` })
        .then(() => true, () => false);
      if (!ok) continue;
      locked.push(channel.id);
      if (lockRecords.has(channel.id)) await forgetChannelLock(client, guild.id, channel.id);
      await channel.send({ embeds: [knoxEmbed("#ff5c5c").setTitle("🔒 Channel locked").setDescription(reason)] }).catch(() => undefined);
    }
    await persistGuildSettings(client, guild.id, { ...cached.settings, moderation: { ...mod, lockdownChannelIds: locked } });
    await logLine(guild, cached.settings, "Lockdown on", `${locked.length} channels locked by ${actorTag} · ${reason}`, 0xff5c5c);
    return { ok: true, count: locked.length, message: `Locked ${locked.length} channel${locked.length === 1 ? "" : "s"}. /raidmode lockdown off opens them again.` };
  }

  if (!mod.lockdownChannelIds.length) return { ok: false, error: "No lockdown is on." };
  let unlocked = 0;
  let kept = 0;
  // put back what each channel had before (see lockdownReopenValue), not always "not set"
  const reopen = lockdownReopenValue(guild.roles.everyone.permissions.has(PermissionFlagsBits.SendMessages));
  // a channel a moderator also closed with /lock during the lockdown stays closed until /unlock
  const lockRecords = await channelLockIds(client, guild.id);
  for (const id of mod.lockdownChannelIds) {
    const channel = guild.channels.cache.get(id);
    if (!channel || channel.isThread() || channel.isDMBased()) continue;
    if (lockRecords.has(id)) {
      kept++;
      continue;
    }
    const ok = await channel.permissionOverwrites
      .edit(guild.roles.everyone, { SendMessages: reopen }, { reason: `Lockdown ended by ${actorTag}` })
      .then(() => true, () => false);
    if (!ok) continue;
    unlocked++;
    if (channel.isTextBased()) await channel.send({ embeds: [knoxEmbed("#3ddc84").setTitle("🔓 Channel unlocked")] }).catch(() => undefined);
  }
  await persistGuildSettings(client, guild.id, { ...cached.settings, moderation: { ...mod, lockdownChannelIds: [] } });
  const keptNote = kept ? ` ${kept} stay${kept === 1 ? "s" : ""} locked by /lock; /unlock opens ${kept === 1 ? "it" : "them"}.` : "";
  await logLine(guild, cached.settings, "Lockdown off", `${unlocked} channels unlocked by ${actorTag}${keptNote}`, 0x3ddc84);
  return { ok: true, count: unlocked, message: `Unlocked ${unlocked} channel${unlocked === 1 ? "" : "s"}.${keptNote}` };
}

/** the interaction must already be deferred (ephemeral) */
export async function runLockdown(interaction: ChatInputCommandInteraction, client: KnoxClient, mode: "on" | "off", reasonRaw: string | null) {
  const guild = interaction.guild;
  if (!guild) return;
  const result = await lockdownGuild(client, guild, mode, reasonRaw, interaction.user.tag);
  await interaction.editReply(result.ok ? result.message : result.error);
}

// /lock remembers the @everyone overwrite it replaces, so /unlock can put it back. The record is a row in the
// bot's audit_logs table (action "channel-lock"), kept only while the channel is locked.
const LOCK_ACTION = "channel-lock";

/** the state remembered for a locked channel (the first lock's, if it was locked twice), or null */
export async function findChannelLock(client: KnoxClient, guildId: string, channelId: string): Promise<{ id: number; state: unknown } | null> {
  const [row] = await client.db
    .select({ id: auditLogs.id, payload: auditLogs.payload })
    .from(auditLogs)
    .where(and(eq(auditLogs.guildId, guildId), eq(auditLogs.action, LOCK_ACTION), sql`${auditLogs.payload}->>'channelId' = ${channelId}`))
    .orderBy(asc(auditLogs.id))
    .limit(1);
  return row ? { id: row.id, state: row.payload.state } : null;
}

/** the channels in this server that have a /lock record; empty when the records can't be read */
async function channelLockIds(client: KnoxClient, guildId: string): Promise<Set<string>> {
  const rows = await client.db
    .select({ payload: auditLogs.payload })
    .from(auditLogs)
    .where(and(eq(auditLogs.guildId, guildId), eq(auditLogs.action, LOCK_ACTION)))
    .catch((err: unknown) => {
      logger.warn({ err, guildId }, "could not read the channel lock records");
      return [];
    });
  return new Set(rows.map((r) => String(r.payload.channelId)));
}

/** remembers how the channel was before a lock; best effort, as without it /unlock only falls back to the old way */
export async function rememberChannelLock(client: KnoxClient, guildId: string, channelId: string, actorId: string, state: OverwriteState) {
  await client.db
    .insert(auditLogs)
    .values({ guildId, actorId, action: LOCK_ACTION, payload: { channelId, state } })
    .catch((err: unknown) => logger.warn({ err, guildId, channelId }, "could not remember the channel's permissions before a lock"));
}

/** the channel is open again: every record of its lock goes */
export async function forgetChannelLock(client: KnoxClient, guildId: string, channelId: string) {
  await client.db
    .delete(auditLogs)
    .where(and(eq(auditLogs.guildId, guildId), eq(auditLogs.action, LOCK_ACTION), sql`${auditLogs.payload}->>'channelId' = ${channelId}`))
    .catch((err: unknown) => logger.warn({ err, guildId, channelId }, "could not clear a channel's lock record"));
}
