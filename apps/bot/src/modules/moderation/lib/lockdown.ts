// Lockdown: stop everyone writing in every public text channel at once, and open exactly those channels again.
// Reached through /raidmode lockdown on|off and the ZARU assistant ("lock down the server").
import {
  ChannelType,
  PermissionFlagsBits,
  type ChatInputCommandInteraction,
  type Guild,
  type GuildBasedChannel,
  type GuildMember,
  type NewsChannel,
  type TextChannel,
} from "discord.js";
import { and, asc, eq, sql } from "drizzle-orm";
import type { GuildSettings } from "@knox/config";
import { auditLogs } from "@knox/db";
import type { KnoxClient } from "../../../client.js";
import { persistGuildSettings } from "../../../config/save-settings.js";
import { knoxEmbed } from "../../../interactions/embed.js";
import { logger } from "../../../logger.js";
import { lockdownReopenValue, type OverwriteState } from "./lock-kit.js";
import { logLine } from "./modlog.js";

/** the most channels one lockdown closes */
export const MAX_LOCKDOWN_CHANNELS = 100;
/** the most channels the settings can remember (lockdownChannelIds in packages/config) */
export const MAX_RECORDED = 200;

export type LockdownResult =
  | {
      ok: true;
      count: number;
      message: string;
      /** the channels locked (or opened again) by this call */
      channelIds: string[];
      /** the channels `include` left alone: open ones when locking, still locked and still recorded ones when ending */
      skippedIds: string[];
      /** the ones Discord refused to change; when ending, only told apart from the rest with `include` */
      failedIds: string[];
      /** ending: the ones that stay closed because a moderator closed them with /lock as well */
      keptIds: string[];
    }
  | { ok: false; error: string };

type LockableChannel = TextChannel | NewsChannel;

export type LockdownOptions = {
  /**
   * only touch the channels this accepts; without it, every public channel. Ending a lockdown keeps the others in the
   * record, so someone who may manage them can still open them, and a lockdown while one is on locks what is still open
   */
  include?: (channel: GuildBasedChannel) => boolean;
  /** the whole audit-log reason, instead of "Lockdown by <actorTag>: <reason>" */
  auditReason?: string;
};

/** text and announcement channels where @everyone may currently write */
export function openChannels(guild: Guild): LockableChannel[] {
  return [...guild.channels.cache.values()]
    .filter((c): c is LockableChannel => c.type === ChannelType.GuildText || c.type === ChannelType.GuildAnnouncement)
    .filter((c) => {
      const everyone = c.permissionsFor(guild.roles.everyone);
      return everyone.has(PermissionFlagsBits.ViewChannel) && everyone.has(PermissionFlagsBits.SendMessages);
    });
}

/** whether something other than @everyone lets ZARU write in this channel */
function writesByItself(channel: LockableChannel, me: GuildMember): boolean {
  if (me.permissions.has(PermissionFlagsBits.Administrator)) return true;
  return [me.id, ...me.roles.cache.keys()].some((id) => id !== channel.guild.id && channel.permissionOverwrites.cache.get(id)?.allow.has(PermissionFlagsBits.SendMessages));
}

/** ZARU's own entry when it holds nothing but the Send Messages a lockdown gave it */
function ownLockdownEntry(channel: GuildBasedChannel, me: GuildMember) {
  if (channel.isThread()) return null;
  const own = channel.permissionOverwrites.cache.get(me.id);
  return own && own.allow.bitfield === PermissionFlagsBits.SendMessages && own.deny.bitfield === 0n ? own : null;
}

/** lock (or reopen) every public text channel; `actorTag` is written into the audit reason and the log line */
export async function lockdownGuild(
  client: KnoxClient,
  guild: Guild,
  mode: "on" | "off",
  reasonRaw: string | null,
  actorTag: string,
  opts: LockdownOptions = {},
): Promise<LockdownResult> {
  const { include } = opts;
  const me = guild.members.me ?? (await guild.members.fetchMe());
  if (!me.permissions.has(PermissionFlagsBits.ManageChannels)) return { ok: false, error: "I need **Manage Channels** for a lockdown." };
  const cached = await client.guildConfig.get(guild.id);
  const mod = cached.settings.moderation;

  if (mode === "on") {
    const open = openChannels(guild);
    // a lockdown by someone who can't manage every channel leaves some open: the next one (with its own filter) may
    // close those too, and the record then holds both
    const already = mod.lockdownChannelIds;
    const room = Math.max(0, Math.min(MAX_LOCKDOWN_CHANNELS, MAX_RECORDED - already.length));
    const candidates = open.filter((c) => !include || include(c)).slice(0, room);
    if (already.length && !(include && candidates.length)) {
      return { ok: false, error: "A lockdown is already on. /raidmode lockdown off (or \"ZARU, end the lockdown\") ends it." };
    }
    const skippedIds = include ? open.filter((c) => !include(c)).map((c) => c.id) : [];
    const recorded = (ids: string[]) => [...new Set([...already, ...ids])];
    const reason = reasonRaw?.trim() || "Lockdown";
    const locked: string[] = [];
    const failed: string[] = [];
    // a channel open to everyone is not under /lock, whatever an old record says (a lock undone by hand): the record
    // goes, so ending the lockdown opens that channel again
    const lockRecords = await channelLockIds(client, guild.id);
    // record the list before locking: if the save is refused, nothing is locked that "lockdown off" wouldn't know about
    let saved: GuildSettings;
    try {
      saved = await persistGuildSettings(client, guild.id, { ...cached.settings, moderation: { ...mod, lockdownChannelIds: recorded(candidates.map((c) => c.id)) } });
    } catch (err) {
      logger.warn({ err, guildId: guild.id }, "lockdown list could not be saved");
      return { ok: false, error: "I couldn't save the lockdown list, so nothing was locked. Try again in a few seconds." };
    }
    for (const channel of candidates) {
      const ok = await channel.permissionOverwrites
        .edit(guild.roles.everyone, { SendMessages: false }, { reason: opts.auditReason ?? `Lockdown by ${actorTag}: ${reason}` })
        .then(() => true, () => false);
      if (!ok) {
        failed.push(channel.id);
        continue;
      }
      locked.push(channel.id);
      // the channel's "no" to @everyone also holds for ZARU: without this it can't post the notice or answer there
      if (!writesByItself(channel, me)) {
        await channel.permissionOverwrites.edit(me, { SendMessages: true }, { reason: opts.auditReason ?? `Lockdown by ${actorTag}: ${reason}` }).catch((err: unknown) => logger.warn({ err, guildId: guild.id, channelId: channel.id }, "ZARU can't write in a channel it locked"));
      }
      if (lockRecords.has(channel.id)) await forgetChannelLock(client, guild.id, channel.id);
      await channel.send({ embeds: [knoxEmbed("#ff5c5c").setTitle("🔒 Channel locked").setDescription(reason)] }).catch(() => undefined);
    }
    // built on the first save: a save writes only what differs from what it was built from, and with no channel locked
    // the list from before the lockdown is what has to be written back
    await persistGuildSettings(client, guild.id, { ...saved, moderation: { ...saved.moderation, lockdownChannelIds: recorded(locked) } });
    await logLine(guild, cached.settings, "Lockdown on", `${locked.length} channels locked by ${actorTag} · ${reason}`, 0xff5c5c);
    return { ok: true, count: locked.length, message: `Locked ${locked.length} channel${locked.length === 1 ? "" : "s"}. /raidmode lockdown off opens them again.${failed.length ? ` Discord refused ${failed.length}, still open: ${failed.slice(0, 10).map((id) => `<#${id}>`).join(" ")}` : ""}`, channelIds: locked, skippedIds, failedIds: failed, keptIds: [] };
  }

  if (!mod.lockdownChannelIds.length) return { ok: false, error: "No lockdown is on." };
  const unlocked: string[] = [];
  /** left alone by the filter, or refused by Discord while there is one: these stay in the record */
  const skippedIds: string[] = [];
  const failedIds: string[] = [];
  const keptIds: string[] = [];
  // put back what each channel had before (see lockdownReopenValue), not always "not set"
  const reopen = lockdownReopenValue(guild.roles.everyone.permissions.has(PermissionFlagsBits.SendMessages));
  // a channel a moderator also closed with /lock during the lockdown stays closed until /unlock
  const lockRecords = await channelLockIds(client, guild.id);
  for (const id of mod.lockdownChannelIds) {
    const channel = guild.channels.cache.get(id);
    if (!channel || channel.isThread() || channel.isDMBased()) continue;
    if (include && !include(channel)) {
      skippedIds.push(id);
      continue;
    }
    if (lockRecords.has(id)) {
      keptIds.push(id);
      continue;
    }
    const ok = await channel.permissionOverwrites
      .edit(guild.roles.everyone, { SendMessages: reopen }, { reason: opts.auditReason ?? `Lockdown ended by ${actorTag}` })
      .then(() => true, () => false);
    if (!ok) {
      failedIds.push(id);
      continue;
    }
    unlocked.push(id);
    await ownLockdownEntry(channel, me)?.delete(opts.auditReason ?? `Lockdown ended by ${actorTag}`).catch(() => undefined);
    if (channel.isTextBased()) await channel.send({ embeds: [knoxEmbed("#3ddc84").setTitle("🔓 Channel unlocked")] }).catch(() => undefined);
  }
  await persistGuildSettings(client, guild.id, { ...cached.settings, moderation: { ...mod, lockdownChannelIds: include ? [...skippedIds, ...failedIds] : [] } });
  const kept = keptIds.length;
  const keptNote = kept ? ` ${kept} stay${kept === 1 ? "s" : ""} locked by /lock; /unlock opens ${kept === 1 ? "it" : "them"}.` : "";
  const stuckNote = failedIds.length ? ` Discord refused ${failedIds.length}, still locked: ${failedIds.slice(0, 10).map((id) => `<#${id}>`).join(" ")}. Open them by hand.` : "";
  await logLine(guild, cached.settings, "Lockdown off", `${unlocked.length} channels unlocked by ${actorTag}${keptNote}${stuckNote}`, 0x3ddc84);
  return {
    ok: true,
    count: unlocked.length,
    message: `Unlocked ${unlocked.length} channel${unlocked.length === 1 ? "" : "s"}.${keptNote}${stuckNote}`,
    channelIds: unlocked,
    skippedIds,
    failedIds,
    keptIds,
  };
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
export async function channelLockIds(client: KnoxClient, guildId: string): Promise<Set<string>> {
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
