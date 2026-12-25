// Server Settings → Integrations lets admins say who may use each of ZARU's slash commands, and in which channels.
// Discord enforces that for /purge, but "?purge" is a message, so the prefix path has to read the same settings here.
import { ApplicationCommandPermissionType, PermissionFlagsBits, type GuildMember } from "discord.js";
import type { KnoxClient } from "../client.js";
import { logger } from "../logger.js";

export type CommandOverride = { id: string; type: ApplicationCommandPermissionType; permission: boolean };

export type IntegrationVerdict = {
  /** false = the command is switched off in this channel */
  channel: boolean | null;
  /** false = this member may not use it; true = explicitly allowed; null = no setting, Discord's defaults apply */
  member: boolean | null;
  /** the member verdict came from the command's own settings, not the app-wide ones */
  memberFromCommand: boolean;
};

/**
 * Discord's order: the command's own settings beat the app-wide ones; a user beats their roles, any allowed role beats
 * the denied ones, and the roles beat @everyone (whose id is the guild id). "All channels" is the guild id minus one.
 */
export function integrationVerdict(args: {
  guildId: string;
  userId: string;
  roleIds: readonly string[];
  channelId: string;
  command: readonly CommandOverride[];
  app: readonly CommandOverride[];
}): IntegrationVerdict {
  const allChannels = (BigInt(args.guildId) - 1n).toString();
  const channelRule = (list: readonly CommandOverride[]) => {
    const channels = list.filter((o) => o.type === ApplicationCommandPermissionType.Channel);
    const hit = channels.find((o) => o.id === args.channelId) ?? channels.find((o) => o.id === allChannels);
    return hit ? hit.permission : null;
  };
  const memberRule = (list: readonly CommandOverride[]) => {
    const user = list.find((o) => o.type === ApplicationCommandPermissionType.User && o.id === args.userId);
    if (user) return user.permission;
    const roles = list.filter((o) => o.type === ApplicationCommandPermissionType.Role && o.id !== args.guildId && args.roleIds.includes(o.id));
    if (roles.length) return roles.some((o) => o.permission);
    const everyone = list.find((o) => o.type === ApplicationCommandPermissionType.Role && o.id === args.guildId);
    return everyone ? everyone.permission : null;
  };
  const commandMember = memberRule(args.command);
  return {
    channel: channelRule(args.command) ?? channelRule(args.app),
    member: commandMember ?? memberRule(args.app),
    memberFromCommand: commandMember !== null,
  };
}

const TTL_MS = 5 * 60_000;
/** per guild: overrides by command id (the app-wide ones under the application id); null = couldn't read them */
const byGuild = new Map<string, { at: number; overrides: Map<string, CommandOverride[]> | null }>();
let commandIdsAt = 0;

/** an admin changed the Integrations settings; read them again next time */
export function forgetIntegrationPermissions(guildId: string) {
  byGuild.delete(guildId);
}

async function guildOverrides(client: KnoxClient, guildId: string) {
  const hit = byGuild.get(guildId);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.overrides;
  let overrides: Map<string, CommandOverride[]> | null = null;
  try {
    const fetched = await client.application!.commands.permissions.fetch({ guild: guildId });
    overrides = new Map([...fetched.entries()].map(([id, list]) => [id, list.map((o) => ({ id: o.id, type: o.type, permission: o.permission }))]));
  } catch (err) {
    // unreadable settings never block a command; Discord's defaults (checked by the caller) still apply
    logger.debug({ err, guildId }, "command permissions unreadable");
  }
  byGuild.set(guildId, { at: Date.now(), overrides });
  return overrides;
}

async function commandId(client: KnoxClient, name: string): Promise<string | null> {
  const commands = client.application?.commands;
  if (!commands) return null;
  let found = commands.cache.find((c) => c.name === name && !c.guildId);
  // the command list is only cached when ZARU re-registers it, so fetch it once (and again at most every 10 minutes)
  if (!found && Date.now() - commandIdsAt > 10 * 60_000) {
    commandIdsAt = Date.now();
    await commands.fetch().catch((err: unknown) => logger.debug({ err }, "command list unreadable"));
    found = commands.cache.find((c) => c.name === name && !c.guildId);
  }
  return found?.id ?? null;
}

/**
 * what the Integrations settings say about this member using this command in this channel. The owner and
 * Administrators always may, as with slash commands.
 */
export async function integrationsAllow(
  client: KnoxClient,
  member: GuildMember,
  channelId: string,
  commandName: string,
): Promise<IntegrationVerdict> {
  const none: IntegrationVerdict = { channel: null, member: null, memberFromCommand: false };
  const guild = member.guild;
  if (member.id === guild.ownerId || member.permissions.has(PermissionFlagsBits.Administrator)) return none;
  const appId = client.application?.id;
  if (!appId) return none;
  const overrides = await guildOverrides(client, guild.id);
  if (!overrides?.size) return none;
  const id = await commandId(client, commandName);
  // a thread follows its parent channel's setting
  const channel = guild.channels.cache.get(channelId);
  const settingsChannel = channel?.isThread() ? (channel.parentId ?? channelId) : channelId;
  return integrationVerdict({
    guildId: guild.id,
    userId: member.id,
    roleIds: [...member.roles.cache.keys()],
    channelId: settingsChannel,
    command: id ? (overrides.get(id) ?? []) : [],
    app: overrides.get(appId) ?? [],
  });
}
