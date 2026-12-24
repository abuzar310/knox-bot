// What a delete removes, captured right before it (design.md RA7): plain JSON on the ledger row, never sent to the
// model, so a later version can put a channel or role back. ZARU settings are kept as the names of the keys that
// point at it, never their values, so no webhook token or text can end up here.
import type { Role } from "discord.js";
import type { GuildSettings } from "@knox/config";
import { contextConfig } from "../../gate.js";
import { fetchAllMembers } from "../../batch.js";
import { channelKind } from "../../resolve.js";
import type { JsonObject, JsonValue, ToolContext } from "../../types.js";
import { overwriteKind, type AreaChannel } from "./shared.js";

const HOLDERS_MAX = 1_000;
const PATHS_MAX = 50;

/** the settings keys whose value is this id: "logChannelId", "features.starboardChannelId", "features.delayedRoles[2].roleId" */
export function settingsKeysFor(settings: GuildSettings, id: string): string[] {
  const found: string[] = [];
  const walk = (value: unknown, path: string, depth: number): void => {
    if (found.length >= PATHS_MAX || depth > 8) return;
    if (value === id) found.push(path);
    else if (Array.isArray(value)) value.forEach((entry, i) => walk(entry, `${path}[${i}]`, depth + 1));
    else if (value && typeof value === "object") for (const [key, entry] of Object.entries(value)) walk(entry, path ? `${path}.${key}` : key, depth + 1);
  };
  walk(settings, "", 0);
  return found;
}

function overwritesOf(channel: AreaChannel): JsonValue {
  return channel.permissionOverwrites.cache.map((ow) => ({ id: ow.id, type: overwriteKind(ow.type), allow: ow.allow.bitfield.toString(), deny: ow.deny.bitfield.toString() }));
}

/** everything needed to make the channel again, except its messages */
export function channelSnapshot(ctx: ToolContext, channel: AreaChannel): JsonObject {
  const snapshot: JsonObject = {
    what: "channel",
    id: channel.id,
    type: channel.type,
    kind: channelKind(channel),
    name: channel.name,
    category: channel.parentId,
    position: channel.rawPosition,
    overwrites: overwritesOf(channel),
    topic: "topic" in channel ? (channel.topic ?? null) : null,
    slowmode: "rateLimitPerUser" in channel ? (channel.rateLimitPerUser ?? 0) : 0,
    nsfw: "nsfw" in channel ? channel.nsfw : false,
    settings: settingsKeysFor(ctx.settings, channel.id),
  };
  if (channel.isVoiceBased()) Object.assign(snapshot, { userLimit: channel.userLimit, bitrate: channel.bitrate, region: channel.rtcRegion ?? null });
  if ("availableTags" in channel) {
    snapshot.forum = {
      tags: channel.availableTags.map((tag) => ({ name: tag.name, moderated: tag.moderated, emoji: tag.emoji ? { id: tag.emoji.id, name: tag.emoji.name } : null })),
      defaultReaction: channel.defaultReactionEmoji ? { id: channel.defaultReactionEmoji.id, name: channel.defaultReactionEmoji.name } : null,
      sortOrder: channel.defaultSortOrder ?? null,
      layout: "defaultForumLayout" in channel ? (channel.defaultForumLayout as number) : null,
      threadSlowmode: channel.defaultThreadRateLimitPerUser ?? null,
      autoArchive: channel.defaultAutoArchiveDuration ?? null,
    };
  }
  return snapshot;
}

/** everything needed to make the role again and give it back to the people who had it */
export async function roleSnapshot(ctx: ToolContext, role: Role): Promise<JsonObject> {
  // the whole member list, so holders ZARU hasn't seen yet are on record too
  await fetchAllMembers(ctx.guild).catch(() => undefined);
  const holders = [...role.members.keys()];
  const config = contextConfig(ctx);
  const overwrites: JsonValue[] = [];
  for (const channel of ctx.guild.channels.cache.values()) {
    const ow = channel.isThread() ? undefined : channel.permissionOverwrites.cache.get(role.id);
    if (ow) overwrites.push({ channel: channel.id, allow: ow.allow.bitfield.toString(), deny: ow.deny.bitfield.toString() });
  }
  return {
    what: "role",
    id: role.id,
    name: role.name,
    colors: { primary: role.colors.primaryColor, secondary: role.colors.secondaryColor ?? null, tertiary: role.colors.tertiaryColor ?? null },
    icon: role.icon ?? null,
    emoji: role.unicodeEmoji ?? null,
    permissions: role.permissions.bitfield.toString(),
    position: role.rawPosition,
    hoist: role.hoist,
    mentionable: role.mentionable,
    holderCount: holders.length,
    holders: holders.slice(0, HOLDERS_MAX),
    overwrites,
    settings: settingsKeysFor(ctx.settings, role.id),
    ranks: (config?.rows ?? []).filter((row) => row.roleId === role.id).map((row) => row.rank),
    commandRules: (config?.overrides ?? []).filter((row) => row.allowType === "role" && row.allowId === role.id).map((row) => ({ command: row.commandName, effect: row.effect })),
  };
}
