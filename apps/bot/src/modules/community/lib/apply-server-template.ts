import {
  ChannelType,
  OverwriteType,
  PermissionFlagsBits,
  PermissionsBitField,
  type Guild,
  type GuildChannelCreateOptions,
  type OverwriteData,
} from "discord.js";
import type { ServerBlueprint } from "./server-blueprint.js";
import { withoutAdministrator } from "../../../lib/roles.js";

const DELAY_MS = 350;
const MAX_NEW_CHANNELS = 80;

// A pasted Discord template is someone else's server: it can grant @everyone (or a role many members already
// hold, since roles with the same name are reused) Manage Messages or Manage Channels. Only plain member powers
// are copied from it; staff powers are left off and listed, for an admin to add by hand if they trust it.
const MEMBER_POWERS =
  PermissionFlagsBits.CreateInstantInvite |
  PermissionFlagsBits.ChangeNickname |
  PermissionFlagsBits.ViewChannel |
  PermissionFlagsBits.SendMessages |
  PermissionFlagsBits.SendTTSMessages |
  PermissionFlagsBits.SendMessagesInThreads |
  PermissionFlagsBits.CreatePublicThreads |
  PermissionFlagsBits.CreatePrivateThreads |
  PermissionFlagsBits.EmbedLinks |
  PermissionFlagsBits.AttachFiles |
  PermissionFlagsBits.AddReactions |
  PermissionFlagsBits.UseExternalEmojis |
  PermissionFlagsBits.UseExternalStickers |
  PermissionFlagsBits.ReadMessageHistory |
  PermissionFlagsBits.UseApplicationCommands |
  PermissionFlagsBits.SendVoiceMessages |
  PermissionFlagsBits.SendPolls |
  PermissionFlagsBits.UseExternalApps |
  PermissionFlagsBits.CreateGuildExpressions |
  PermissionFlagsBits.CreateEvents |
  PermissionFlagsBits.Connect |
  PermissionFlagsBits.Speak |
  PermissionFlagsBits.Stream |
  PermissionFlagsBits.UseVAD |
  PermissionFlagsBits.RequestToSpeak |
  PermissionFlagsBits.UseEmbeddedActivities |
  PermissionFlagsBits.UseSoundboard |
  PermissionFlagsBits.UseExternalSounds;

/** the member powers in `bits`, and the names of the staff powers that were left off */
export function memberPowersOnly(bits: bigint): { kept: bigint; dropped: string[] } {
  const kept = bits & MEMBER_POWERS;
  const dropped = new PermissionsBitField(bits & ~MEMBER_POWERS).toArray();
  return { kept, dropped };
}

function readBits(raw: string | number | null | undefined): bigint {
  try {
    return BigInt(raw ?? 0);
  } catch {
    return 0n;
  }
}

export type ApplyTemplateResult = {
  createdRoles: string[];
  skippedRoles: string[];
  createdChannels: string[];
  skippedChannels: string[];
  errors: string[];
};

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function existingRoleId(guild: Guild, name: string) {
  return guild.roles.cache.find((r) => r.name.toLowerCase() === name.toLowerCase())?.id;
}

function existingChannel(
  guild: Guild,
  name: string,
  parentId: string | null,
  type: ChannelType,
) {
  return guild.channels.cache.find((ch) => {
    if (ch.name.toLowerCase() !== name.toLowerCase()) return false;
    if (ch.type !== type) return false;
    if (ch.isDMBased()) return false;
    const currentParent = "parentId" in ch ? (ch.parentId ?? null) : null;
    return currentParent === parentId;
  });
}

export async function applyServerTemplate(
  guild: Guild,
  blueprint: ServerBlueprint,
): Promise<ApplyTemplateResult> {
  const result: ApplyTemplateResult = {
    createdRoles: [],
    skippedRoles: [],
    createdChannels: [],
    skippedChannels: [],
    errors: [],
  };

  const me = guild.members.me ?? (await guild.members.fetchMe());
  if (!me.permissions.has(PermissionFlagsBits.ManageRoles)) {
    result.errors.push("ZARU needs **Manage Roles**");
    return result;
  }
  if (!me.permissions.has(PermissionFlagsBits.ManageChannels)) {
    result.errors.push("ZARU needs **Manage Channels**");
    return result;
  }

  const idMap = new Map<string, string>();
  idMap.set("0", guild.id);
  // staff powers the template asked for and ZARU left off, to list in the result
  const leftOff: string[] = [];

  for (const role of blueprint.roles) {
    const already = existingRoleId(guild, role.name);
    if (already) {
      idMap.set(role.placeholderId, already);
      result.skippedRoles.push(role.name);
      continue;
    }
    let permissions: bigint | undefined;
    if (role.permissions != null) {
      const { kept, dropped } = memberPowersOnly(readBits(role.permissions));
      permissions = withoutAdministrator(kept);
      if (dropped.length) leftOff.push(`role ${role.name}: ${dropped.join(", ")}`);
    }
    try {
      const created = await guild.roles.create({
        name: role.name,
        color: role.color,
        hoist: role.hoist ?? false,
        mentionable: role.mentionable ?? false,
        permissions,
        reason: `ZARU template: ${blueprint.name}`,
      });
      idMap.set(role.placeholderId, created.id);
      result.createdRoles.push(role.name);
      await sleep(DELAY_MS);
    } catch (err) {
      result.errors.push(`role ${role.name}: ${err instanceof Error ? err.message : "failed"}`);
    }
  }

  const categories = blueprint.channels.filter((c) => c.type === ChannelType.GuildCategory);
  const rest = blueprint.channels.filter((c) => c.type !== ChannelType.GuildCategory);

  const createOne = async (channel: (typeof blueprint.channels)[number], parentId: string | null) => {
    if (result.createdChannels.length >= MAX_NEW_CHANNELS) {
      result.errors.push(`Stopped at ${MAX_NEW_CHANNELS} new channels`);
      return;
    }
    const already = existingChannel(guild, channel.name, parentId, channel.type);
    if (already) {
      idMap.set(channel.placeholderId, already.id);
      result.skippedChannels.push(channel.name);
      return;
    }

    const overwrites: OverwriteData[] = [];
    for (const ow of channel.overwrites ?? []) {
      const targetId = idMap.get(ow.placeholderId);
      if (!targetId) continue;
      // denying is always safe; allowing is limited to member powers
      const { kept, dropped } = memberPowersOnly(readBits(ow.allow));
      if (dropped.length) {
        const who = targetId === guild.id ? "@everyone" : (guild.roles.cache.get(targetId)?.name ?? "a role");
        leftOff.push(`#${channel.name} for ${who}: ${dropped.join(", ")}`);
      }
      overwrites.push({
        id: targetId,
        type: OverwriteType.Role,
        allow: kept,
        deny: readBits(ow.deny),
      });
    }

    const options = {
      name: channel.name,
      type: channel.type,
      topic: channel.topic ?? undefined,
      nsfw: channel.nsfw,
      bitrate: channel.bitrate,
      userLimit: channel.userLimit,
      rateLimitPerUser: channel.slowmode,
      parent: parentId ?? undefined,
      permissionOverwrites: overwrites.length ? overwrites : undefined,
      reason: `ZARU template: ${blueprint.name}`,
    } as GuildChannelCreateOptions;

    try {
      const created = await guild.channels.create(options);
      idMap.set(channel.placeholderId, created.id);
      result.createdChannels.push(channel.name);
      await sleep(DELAY_MS);
    } catch (err) {
      result.errors.push(
        `channel ${channel.name}: ${err instanceof Error ? err.message : "failed"}`,
      );
    }
  };

  for (const category of categories) {
    await createOne(category, null);
  }
  for (const channel of rest) {
    const parentId = channel.parentPlaceholderId
      ? (idMap.get(channel.parentPlaceholderId) ?? null)
      : null;
    await createOne(channel, parentId);
  }

  if (leftOff.length) {
    const shown = leftOff.slice(0, 10).join("; ");
    const more = leftOff.length > 10 ? ` (and ${leftOff.length - 10} more)` : "";
    result.errors.push(`Staff powers in the template were left off: ${shown}${more}. Add them in Server Settings if you trust it.`);
  }

  return result;
}
