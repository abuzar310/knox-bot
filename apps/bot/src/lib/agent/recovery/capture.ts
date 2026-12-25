// What a server looks like, as plain data (design-wave2.md §7.7): its structure, who holds which role, emoji pictures,
// AutoMod rules and Discord's own server settings. Never messages, threads, invites, webhooks, bans, names of members,
// tickets, voice rooms people opened, or anything from ZARU's own tables.
import { createHash } from "node:crypto";
import { promisify } from "node:util";
import { gunzip, gzip } from "node:zlib";
import { PermissionFlagsBits, type Guild } from "discord.js";
import { eq } from "drizzle-orm";
import type { GuildSettings } from "@knox/config";
import { tempRoles, tempVoiceChannels, tickets } from "@knox/db";
import { z } from "zod";
import type { KnoxClient } from "../../../client.js";
import { logger } from "../../../logger.js";
import { isObfuscated } from "../access-diff.js";
import { fetchAllMembers } from "../batch.js";
import { ToolRefusal } from "../errors.js";
import { placeNames } from "../tools/read/common.js";
import type { ToolContext } from "../types.js";
import { saveEmoji, saveSticker } from "./blobs.js";
import { channelShape, channelShapeOf, emojiShape, emojiShapeOf, roleShape, roleShapeOf, ruleShape, ruleShapeOf, serverShape, serverShapeOf, stickerShape, stickerShapeOf, type ChannelShape, type RoleShape, type Shape } from "./shapes.js";
import { needStore, type BackupKind, type BackupRow } from "./store.js";

const pack = promisify(gzip);
const unpack = promisify(gunzip);

/** gzipped; over it, who holds which role is left out */
const PACKED_MAX = 4 * 1024 * 1024;
const UNPACKED_MAX = 64 * 1024 * 1024;
/** a server with more members gets backups without who has which role */
export const MEMBERS_MAX = 10_000;
/** what the member-count channel is called: ZARU writes the number behind it all day */
const COUNTER_NAME = "Members";

const backupSchema = z.object({
  v: z.literal(1),
  server: serverShape,
  roles: z.array(roleShape),
  channels: z.array(channelShape),
  emojis: z.array(emojiShape),
  stickers: z.array(stickerShape),
  automod: z.array(ruleShape),
  /** who has a role, by role; ids only */
  holders: z.array(z.tuple([z.string(), z.array(z.string())])),
  /** role, person, when it ends: for those who have it only for a while */
  holderEnds: z.array(z.tuple([z.string(), z.string(), z.string()])),
  /** what ZARU couldn't read or had no room for, and "forgot" when someone deleted their data from it */
  without: z.array(z.enum(["automod", "holders", "forgot"])),
});
export type Backup = z.infer<typeof backupSchema>;

export const hashOf = (content: Backup): string => createHash("sha256").update(JSON.stringify(content)).digest("hex");

export const packed = async (content: Backup): Promise<Buffer> => pack(JSON.stringify(content));

export async function unpacked(data: Buffer): Promise<Backup> {
  try {
    return backupSchema.parse(JSON.parse((await unpack(data, { maxOutputLength: UNPACKED_MAX })).toString("utf8")));
  } catch (err) {
    logger.warn({ err }, "a server backup could not be read");
    throw new ToolRefusal("unsupported", "I can't read that backup.");
  }
}

const byId = <T extends { id: string }>(list: T[]): T[] => list.sort((a, b) => (a.id < b.id ? -1 : 1));

/** a role with who had it and what it could do in single channels, as a delete would have recorded it */
export function roleFrom(backup: Backup, shape: RoleShape): RoleShape {
  const holders = backup.holders.find(([id]) => id === shape.id)?.[1] ?? [];
  return {
    ...shape,
    holderCount: holders.length,
    holders,
    holderEnds: backup.holderEnds.filter(([id]) => id === shape.id).map(([, member, until]) => [member, until]),
    overwrites: backup.channels.flatMap((channel) => channel.overwrites.filter((one) => one.id === shape.id).map((one) => ({ channel: channel.id, allow: one.allow, deny: one.deny }))),
  };
}

export const allShapes = (backup: Backup): Shape[] => [...backup.roles.map((role) => roleFrom(backup, role)), ...backup.channels, ...backup.emojis, ...backup.stickers, ...backup.automod];

/** "12 channels, 5 roles, 20 emojis" */
export const COUNTED: ReadonlyArray<[key: string, one: string]> = [
  ["channels", "channel"],
  ["roles", "role"],
  ["emojis", "emoji"],
  ["stickers", "sticker"],
  ["automod", "AutoMod rule"],
];

export type Captured = { content: Backup; counts: Record<string, number>; hash: string; blobIds: string[]; data: Buffer };

type Server = { client: KnoxClient; guild: Guild; settings: GuildSettings };

/** the pictures the backup before has, by emoji or sticker: one never changes while its id stays */
async function knownPictures(guildId: string): Promise<Map<string, string>> {
  const store = needStore();
  const newest = await store.backups.newest(guildId);
  const before = newest && (await store.backups.get(guildId, newest.id));
  if (!before) return new Map();
  const content = await unpacked(before.data).catch(() => null);
  return new Map([...(content?.emojis ?? []), ...(content?.stickers ?? [])].flatMap((one) => (one.blob ? [[one.id, one.blob] as const] : [])));
}

/**
 * Reads the server. `newPictures`: how many emojis and stickers may be downloaded now; the others are in it without
 * their picture until a later one. Rejects when it can't tell which channels are tickets or people's own rooms.
 */
export async function capture({ client, guild, settings }: Server, opts: { newPictures: number; signal?: AbortSignal }): Promise<Captured> {
  const { db } = client;
  const [rooms, open, ends] = await Promise.all([
    db.select().from(tempVoiceChannels).where(eq(tempVoiceChannels.guildId, guild.id)),
    db.select().from(tickets).where(eq(tickets.guildId, guild.id)),
    db.select().from(tempRoles).where(eq(tempRoles.guildId, guild.id)),
  ]);
  const comeAndGo = new Set([...rooms, ...open].map((row) => row.channelId));
  const places = await placeNames({ client, guild, settings, log: logger } as unknown as ToolContext);
  const without: Backup["without"] = [];

  const channels: ChannelShape[] = [];
  for (const channel of guild.channels.cache.values()) {
    if (channel.isThread() || isObfuscated(channel) || comeAndGo.has(channel.id) || places.memberMade(channel)) continue;
    const shape = channelShapeOf(channel);
    channels.push(channel.id === settings.features.statsChannelId ? { ...shape, name: COUNTER_NAME } : shape);
  }
  const roles = guild.roles.cache.map((role) => (role.managed ? { ...roleShapeOf(role), managed: true as const } : roleShapeOf(role)));

  const known = await knownPictures(guild.id);
  let left = opts.newPictures;
  const picture = async (id: string, save: () => Promise<string | null>): Promise<string | null> => known.get(id) ?? (left-- > 0 && !opts.signal?.aborted ? save() : null);
  const where = { guild, log: logger };
  const emojis: Backup["emojis"] = [];
  for (const emoji of guild.emojis.cache.values()) if (!emoji.managed) emojis.push(emojiShapeOf(emoji, await picture(emoji.id, () => saveEmoji(where, emoji))));
  const stickers: Backup["stickers"] = [];
  for (const sticker of guild.stickers.cache.values()) stickers.push(stickerShapeOf(sticker, await picture(sticker.id, () => saveSticker(where, sticker))));

  let automod: Backup["automod"] = [];
  if (guild.members.me?.permissions.has(PermissionFlagsBits.ManageGuild)) automod = (await guild.autoModerationRules.fetch()).map(ruleShapeOf);
  else without.push("automod");

  const holders = new Map<string, string[]>();
  const members = guild.memberCount > MEMBERS_MAX ? null : await fetchAllMembers(guild).catch(() => null);
  if (!members) without.push("holders");
  for (const member of members?.values() ?? []) {
    for (const role of member.roles.cache.values()) {
      if (role.id === guild.id || role.managed) continue;
      const ids = holders.get(role.id);
      if (ids) ids.push(member.id);
      else holders.set(role.id, [member.id]);
    }
  }

  const content: Backup = {
    v: 1,
    server: serverShapeOf(guild),
    roles: byId(roles),
    channels: byId(channels),
    emojis: byId(emojis),
    stickers: byId(stickers),
    automod: byId(automod),
    holders: [...holders].map(([id, ids]): [string, string[]] => [id, ids.sort()]).sort(([a], [b]) => (a < b ? -1 : 1)),
    holderEnds: members ? ends.map((row): [string, string, string] => [row.roleId, row.userId, row.expiresAt.toISOString()]).sort((a, b) => (a.join() < b.join() ? -1 : 1)) : [],
    without,
  };
  let data = await packed(content);
  if (data.length > PACKED_MAX) {
    Object.assign(content, { holders: [], holderEnds: [], without: [...new Set([...without, "holders"])] });
    data = await packed(content);
  }
  if (data.length > PACKED_MAX) throw new ToolRefusal("limit", "This server is too big for a backup.");
  return {
    content,
    counts: { channels: channels.length, roles: roles.length - 1, emojis: emojis.length, stickers: stickers.length, automod: automod.length },
    hash: hashOf(content),
    blobIds: [...new Set([...emojis, ...stickers].flatMap((one) => one.blob ?? []))],
    data,
  };
}

export async function storeBackup(server: Server, captured: Captured, by: { kind: BackupKind; createdBy: string | null; note?: string | null }): Promise<BackupRow> {
  const { counts, hash, blobIds, data } = captured;
  return needStore().backups.add({ guildId: server.guild.id, kind: by.kind, createdBy: by.createdBy, note: by.note ?? null, counts, hash, blobIds, data });
}

// ───────────────────────────────────────────────────────────── "Delete my data"

type Content = Partial<Pick<Backup, "channels" | "holders" | "holderEnds" | "without">>;

const isTheirs = (one: { type: string; id: string }, userId: string): boolean => one.type === "member" && one.id === userId;

/** what a channel allowed them goes; a block against them stays, so that nobody gets back in by deleting their data */
function entriesWithout<T extends { type: string; id: string; allow: string; deny: string }>(entries: readonly T[], userId: string): T[] {
  return entries.flatMap((one) => (!isTheirs(one, userId) ? [one] : one.deny !== "0" ? [{ ...one, allow: "0" }] : []));
}

/** the same backup without this person, or null when they aren't in it */
export function backupWithout<T extends Content>(content: T, userId: string): T | null {
  const next = {
    ...content,
    channels: content.channels?.map((channel) => ({ ...channel, overwrites: entriesWithout(channel.overwrites, userId) })),
    holders: content.holders?.map(([role, ids]) => [role, ids.filter((id) => id !== userId)]).filter(([, ids]) => ids!.length),
    holderEnds: content.holderEnds?.filter(([, id]) => id !== userId),
  } as T;
  if (JSON.stringify(next) === JSON.stringify(content)) return null;
  // what looks new next to this backup may only be gone from it
  return { ...next, without: [...new Set([...(content.without ?? []), "forgot" as const])] };
}

/** the record of one delete without this person, or null when they aren't in it */
export function recordWithout(record: unknown, userId: string): Record<string, unknown> | null {
  if (record === null || typeof record !== "object") return null;
  const { overwrites, holders, holderEnds } = record as { overwrites?: unknown; holders?: unknown; holderEnds?: unknown };
  const next = {
    ...record,
    ...(Array.isArray(overwrites) ? { overwrites: entriesWithout(overwrites, userId) } : {}),
    ...(Array.isArray(holders) ? { holders: holders.filter((id) => id !== userId) } : {}),
    ...(Array.isArray(holderEnds) ? { holderEnds: holderEnds.filter((one) => one?.[0] !== userId) } : {}),
  };
  return JSON.stringify(next) === JSON.stringify(record) ? null : next;
}

/** how often a block against them stays, for "what stays" in /privacy */
export const blocksAgainst = (channels: ReadonlyArray<{ overwrites?: ReadonlyArray<{ type: string; id: string; deny: string }> }>, userId: string): number =>
  channels.reduce((sum, channel) => sum + (channel.overwrites ?? []).filter((one) => isTheirs(one, userId) && one.deny !== "0").length, 0);
