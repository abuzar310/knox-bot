// What a delete removes, captured right before it (design.md RA7): plain JSON on the ledger row in the shapes of
// recovery/shapes.ts, never sent to the model, so that its Undo and restore_deleted can put a channel or role back.
// ZARU settings are kept as the names of the keys that point at it, never their values, so no webhook token or text
// can end up here.
import type { Role } from "discord.js";
import { and, eq } from "drizzle-orm";
import type { GuildSettings } from "@knox/config";
import { tempRoles } from "@knox/db";
import { contextConfig } from "../../gate.js";
import { fetchAllMembers } from "../../batch.js";
import { helpModeOf } from "../../kb/runtime.js";
import { channelShapeOf, roleShapeOf, type RoleShape } from "../../recovery/shapes.js";
import type { JsonObject, ToolContext } from "../../types.js";
import type { AreaChannel } from "./shared.js";

/** a role goes back to this many people at most */
export const HOLDERS_MAX = 1_000;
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

/** everything needed to make the channel again, except its messages */
export async function channelSnapshot(ctx: ToolContext, channel: AreaChannel): Promise<JsonObject> {
  const help = await helpModeOf(ctx.guild.id, channel.id).catch((err: unknown) => void ctx.log.warn({ err, channelId: channel.id }, "could not read whether a channel is a help channel"));
  return { ...channelShapeOf(channel), settings: settingsKeysFor(ctx.settings, channel.id), ...(help ? { help } : {}) } as unknown as JsonObject;
}

/** who has the role only for a while, and until when; undefined when that can't be read */
async function holderEnds(ctx: ToolContext, roleId: string): Promise<Array<[string, string]> | undefined> {
  try {
    const rows = await ctx.client.db.select().from(tempRoles).where(and(eq(tempRoles.guildId, ctx.guild.id), eq(tempRoles.roleId, roleId)));
    return rows.map((row) => [row.userId, row.expiresAt.toISOString()]);
  } catch (err) {
    ctx.log.warn({ err, roleId }, "could not read who has a role for a while only");
    return undefined;
  }
}

/** everything needed to make the role again and give it back to the people who had it */
export async function roleSnapshot(ctx: ToolContext, role: Role): Promise<JsonObject> {
  // the whole member list, so holders ZARU hasn't seen yet are on record too
  await fetchAllMembers(ctx.guild).catch(() => undefined);
  const holders = [...role.members.keys()];
  const ends = await holderEnds(ctx, role.id);
  const config = contextConfig(ctx);
  const overwrites: RoleShape["overwrites"] = [];
  for (const channel of ctx.guild.channels.cache.values()) {
    const ow = channel.isThread() ? undefined : channel.permissionOverwrites.cache.get(role.id);
    if (ow) overwrites.push({ channel: channel.id, allow: ow.allow.bitfield.toString(), deny: ow.deny.bitfield.toString() });
  }
  return {
    ...roleShapeOf(role),
    holderCount: holders.length,
    holders: holders.slice(0, HOLDERS_MAX),
    ...(ends ? { holderEnds: ends } : {}),
    overwrites,
    settings: settingsKeysFor(ctx.settings, role.id),
    ranks: (config?.rows ?? []).filter((row) => row.roleId === role.id).map((row) => row.rank),
    commandRules: (config?.overrides ?? []).filter((row) => row.allowType === "role" && row.allowId === role.id).map((row) => ({ command: row.commandName, effect: row.effect })),
  } as unknown as JsonObject;
}
