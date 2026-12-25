// What a channel, role, emoji, sticker or AutoMod rule was, as plain JSON, so that it can be made again (design-wave2.md
// §7.7). The records of deletes and the backups hold the same shapes. Every field added since the first records is
// optional: an old record reads like a new one. Also here: who could see a thing by what its record says, because a gone
// thing has only a name and no permissions that Discord could check.
import { ChannelType, OverwriteType, PermissionFlagsBits, type AutoModerationRule, type Guild, type GuildBasedChannel, type GuildEmoji, type NonThreadGuildBasedChannel, type Role, type Sticker } from "discord.js";
import { z } from "zod";
import { SETTINGS_LOADING_REASON, isConfigUnknown } from "../../../permissions/resolve.js";
import { hasStaffPower } from "../../roles.js";
import { accessDataOf, memberPermissionsIn, rolePermissionsIn, type AccessData } from "../access-diff.js";
import { ToolRefusal } from "../errors.js";
import { contextConfig, requireHoldsPerms } from "../gate.js";
import { channelKind } from "../resolve.js";
import type { JsonValue, ToolContext, UndoPlan } from "../types.js";

const P = PermissionFlagsBits;

const bits = z.string().regex(/^\d{1,40}$/);
const emojiRef = z.object({ id: z.string().nullable(), name: z.string().nullable() }).nullable();
const entry = z.object({ id: z.string(), type: z.enum(["role", "member"]), allow: bits, deny: bits });
export type Entry = z.infer<typeof entry>;

export const channelShape = z.object({
  what: z.literal("channel"),
  id: z.string(),
  type: z.number().int(),
  kind: z.string(),
  name: z.string(),
  category: z.string().nullable(),
  position: z.number(),
  overwrites: z.array(entry),
  topic: z.string().nullable(),
  slowmode: z.number(),
  nsfw: z.boolean(),
  /** delete records only: the settings that pointed at it */
  settings: z.array(z.string()).optional(),
  /** delete records only: what ZARU did by itself in it as a help channel */
  help: z.enum(["watch", "answer"]).optional(),
  userLimit: z.number().optional(),
  bitrate: z.number().optional(),
  region: z.string().nullable().optional(),
  videoQuality: z.number().optional(),
  threadSlowmode: z.number().optional(),
  autoArchive: z.number().optional(),
  /** the server's own system or AFK channel */
  serverUses: z.array(z.enum(["system", "afk"])).optional(),
  forum: z
    .object({
      tags: z.array(z.object({ name: z.string(), moderated: z.boolean(), emoji: emojiRef })),
      defaultReaction: emojiRef,
      sortOrder: z.number().nullable(),
      layout: z.number().nullable(),
      threadSlowmode: z.number().nullable(),
      autoArchive: z.number().nullable(),
    })
    .optional(),
});
export type ChannelShape = z.infer<typeof channelShape>;

export const roleShape = z.object({
  what: z.literal("role"),
  id: z.string(),
  name: z.string(),
  colors: z.object({ primary: z.number(), secondary: z.number().nullable(), tertiary: z.number().nullable() }),
  icon: z.string().nullable(),
  emoji: z.string().nullable(),
  permissions: bits,
  position: z.number(),
  hoist: z.boolean(),
  mentionable: z.boolean(),
  holderCount: z.number(),
  holders: z.array(z.string()),
  /** who had it only for a while, with the time it ends */
  holderEnds: z.array(z.tuple([z.string(), z.string()])).optional(),
  overwrites: z.array(z.object({ channel: z.string(), allow: bits, deny: bits })),
  settings: z.array(z.string()).optional(),
  ranks: z.array(z.string()).optional(),
  commandRules: z.array(z.object({ command: z.string(), effect: z.string() })).optional(),
  /** backups only: it belongs to a bot or to Discord, and only they can make it */
  managed: z.literal(true).optional(),
});
export type RoleShape = z.infer<typeof roleShape>;

export const emojiShape = z.object({ what: z.literal("emoji"), id: z.string(), name: z.string(), animated: z.boolean(), roles: z.array(z.string()), /** its picture in ai_blobs; null when it couldn't be kept */ blob: z.string().nullable() });
export type EmojiShape = z.infer<typeof emojiShape>;

export const stickerShape = z.object({ what: z.literal("sticker"), id: z.string(), name: z.string(), description: z.string().nullable(), tags: z.string().nullable(), format: z.number(), blob: z.string().nullable() });
export type StickerShape = z.infer<typeof stickerShape>;

export const ruleShape = z.object({
  what: z.literal("automod_rule"),
  id: z.string(),
  name: z.string(),
  event: z.number(),
  trigger: z.number(),
  metadata: z.object({ keywords: z.array(z.string()), regex: z.array(z.string()), presets: z.array(z.number()), allowList: z.array(z.string()), mentionLimit: z.number().nullable(), raidProtection: z.boolean() }),
  actions: z.array(z.object({ type: z.number(), channel: z.string().nullable(), seconds: z.number().nullable(), message: z.string().nullable() })),
  enabled: z.boolean(),
  exemptRoles: z.array(z.string()),
  exemptChannels: z.array(z.string()),
});
export type RuleShape = z.infer<typeof ruleShape>;

/** the server's own settings: shown in a compare, never put back from here */
export const serverShape = z.object({
  name: z.string(),
  verification: z.number(),
  contentFilter: z.number(),
  notifications: z.number(),
  afk: z.string().nullable(),
  system: z.string().nullable(),
  rules: z.string().nullable(),
  updates: z.string().nullable(),
});
export type ServerShape = z.infer<typeof serverShape>;

export const shapeSchema = z.discriminatedUnion("what", [channelShape, roleShape, emojiShape, stickerShape, ruleShape]);
export type Shape = z.infer<typeof shapeSchema>;
export type ShapeKind = Shape["what"];

/** what a delete recorded, or null when it isn't one of these */
export function shapeOf(snapshot: JsonValue | null): Shape | null {
  const parsed = shapeSchema.safeParse(snapshot);
  return parsed.success ? parsed.data : null;
}

/** what a role that was gone had in a channel when that channel came back: it goes there with the role */
export type LeftOut = { channel: string; role: string; allow: string; deny: string };
const leftOutSchema = z.object({ what: z.literal("left_out"), entries: z.array(z.tuple([z.string(), z.string(), bits, bits])) });
/** the ledger row of a restore keeps them, short: a big restore has hundreds */
export const leftOutRecord = (list: readonly LeftOut[]): JsonValue => ({ what: "left_out", entries: list.map((one) => [one.channel, one.role, one.allow, one.deny]) });
export function leftOutOf(snapshot: JsonValue | null): LeftOut[] {
  const parsed = leftOutSchema.safeParse(snapshot);
  return parsed.success ? parsed.data.entries.map(([channel, role, allow, deny]) => ({ channel, role, allow, deny })) : [];
}

/** "channel", "category", "role", "emoji", "sticker", "AutoMod rule" */
export const kindWord = (shape: Pick<Shape, "what"> & { type?: number }): string =>
  shape.what === "automod_rule" ? "AutoMod rule" : shape.what === "channel" && shape.type === ChannelType.GuildCategory ? "category" : shape.what;

/** the Undo of a delete: the record is on the ledger row, so the plan only says what to bring back */
export const bringBackPlan = (kind: ShapeKind, id: string): UndoPlan => ({ tool: "restore_deleted", data: { do: "bring_back", kind, id }, summary: `bring the deleted ${kindWord({ what: kind })} back`, fidelity: "partial" });

// ───────────────────────────────────────────────────────────── from the live server

const entriesOf = (channel: NonThreadGuildBasedChannel): Entry[] =>
  channel.permissionOverwrites.cache.map((ow) => ({ id: ow.id, type: ow.type === OverwriteType.Member ? ("member" as const) : ("role" as const), allow: ow.allow.bitfield.toString(), deny: ow.deny.bitfield.toString() }));

/** everything needed to make the channel again, except its messages */
export function channelShapeOf(channel: NonThreadGuildBasedChannel): ChannelShape {
  const shape: ChannelShape = {
    what: "channel",
    id: channel.id,
    type: channel.type,
    kind: channelKind(channel),
    name: channel.name,
    category: channel.parentId,
    position: channel.rawPosition,
    overwrites: entriesOf(channel),
    topic: "topic" in channel ? (channel.topic ?? null) : null,
    slowmode: "rateLimitPerUser" in channel ? (channel.rateLimitPerUser ?? 0) : 0,
    nsfw: "nsfw" in channel ? channel.nsfw : false,
  };
  if (channel.isVoiceBased()) {
    Object.assign(shape, { userLimit: channel.userLimit, bitrate: channel.bitrate, region: channel.rtcRegion ?? null });
    if (channel.videoQualityMode) shape.videoQuality = channel.videoQualityMode;
  }
  if ("availableTags" in channel) {
    shape.forum = {
      tags: channel.availableTags.map((tag) => ({ name: tag.name, moderated: tag.moderated, emoji: tag.emoji ? { id: tag.emoji.id, name: tag.emoji.name } : null })),
      defaultReaction: channel.defaultReactionEmoji ? { id: channel.defaultReactionEmoji.id, name: channel.defaultReactionEmoji.name } : null,
      sortOrder: channel.defaultSortOrder ?? null,
      layout: "defaultForumLayout" in channel ? (channel.defaultForumLayout as number) : null,
      threadSlowmode: channel.defaultThreadRateLimitPerUser ?? null,
      autoArchive: channel.defaultAutoArchiveDuration ?? null,
    };
  } else {
    if ("defaultThreadRateLimitPerUser" in channel && channel.defaultThreadRateLimitPerUser) shape.threadSlowmode = channel.defaultThreadRateLimitPerUser;
    if ("defaultAutoArchiveDuration" in channel && channel.defaultAutoArchiveDuration) shape.autoArchive = channel.defaultAutoArchiveDuration;
  }
  const uses = [...(channel.guild.systemChannelId === channel.id ? (["system"] as const) : []), ...(channel.guild.afkChannelId === channel.id ? (["afk"] as const) : [])];
  if (uses.length) shape.serverUses = uses;
  return shape;
}

/** the role itself; who has it and what it may do in single channels is added by whoever records it */
export function roleShapeOf(role: Role): RoleShape {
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
    holderCount: 0,
    holders: [],
    overwrites: [],
  };
}

export const emojiShapeOf = (emoji: GuildEmoji, blob: string | null): EmojiShape => ({ what: "emoji", id: emoji.id, name: emoji.name ?? "emoji", animated: !!emoji.animated, roles: [...emoji.roles.cache.keys()], blob });

export const stickerShapeOf = (sticker: Sticker, blob: string | null): StickerShape => ({ what: "sticker", id: sticker.id, name: sticker.name, description: sticker.description, tags: sticker.tags, format: sticker.format, blob });

export const ruleShapeOf = (rule: AutoModerationRule): RuleShape => ({
  what: "automod_rule",
  id: rule.id,
  name: rule.name,
  event: rule.eventType,
  trigger: rule.triggerType,
  metadata: {
    keywords: [...(rule.triggerMetadata.keywordFilter ?? [])],
    regex: [...(rule.triggerMetadata.regexPatterns ?? [])],
    presets: [...(rule.triggerMetadata.presets ?? [])],
    allowList: [...(rule.triggerMetadata.allowList ?? [])],
    mentionLimit: rule.triggerMetadata.mentionTotalLimit ?? null,
    raidProtection: rule.triggerMetadata.mentionRaidProtectionEnabled ?? false,
  },
  actions: rule.actions.map((action) => ({ type: action.type, channel: action.metadata.channelId ?? null, seconds: action.metadata.durationSeconds ?? null, message: action.metadata.customMessage ?? null })),
  enabled: rule.enabled,
  exemptRoles: [...rule.exemptRoles.keys()],
  exemptChannels: [...rule.exemptChannels.keys()],
});

export const serverShapeOf = (guild: Guild): ServerShape => ({
  name: guild.name,
  verification: guild.verificationLevel,
  contentFilter: guild.explicitContentFilter,
  notifications: guild.defaultMessageNotifications,
  afk: guild.afkChannelId ?? null,
  system: guild.systemChannelId ?? null,
  rules: guild.rulesChannelId ?? null,
  updates: guild.publicUpdatesChannelId ?? null,
});

// ───────────────────────────────────────────────────────────── who could see it

/** the server's permissions now, to ask about many things in one go: valid only until something changes */
export const permissionsNow = (ctx: Pick<ToolContext, "guild">): AccessData => accessDataOf(ctx.guild, contextConfig(ctx as ToolContext)?.rows ?? []);

/** the server's permissions with this channel in them, as its record has it. Entries of roles and people that are gone reach nobody */
export function withRecorded(ctx: Pick<ToolContext, "guild">, shape: Pick<ChannelShape, "id" | "category" | "position"> & { overwrites: readonly Entry[] }, now = permissionsNow(ctx)): AccessData {
  const data = { ...now, channels: new Map(now.channels) };
  data.channels.set(shape.id, {
    id: shape.id,
    parentId: null,
    thread: false,
    privateThread: false,
    follows: false,
    position: shape.position,
    overwrites: new Map(shape.overwrites.map((one) => [one.id, { id: one.id, type: one.type, allow: BigInt(one.allow), deny: BigInt(one.deny) }])),
  });
  return data;
}

/** what a record is read with */
export type Sight = {
  /** what stands for an old id now; the id itself when nothing does */
  of(id: string): string;
  /** the server's permissions, read once for a look at many things */
  now?: AccessData;
};
/** the channel's permissions on record, for the roles that stand for the old ones now */
const recordedNow = (ctx: ToolContext, shape: ChannelShape, { of, now }: Sight): AccessData =>
  withRecorded(ctx, { ...shape, overwrites: shape.overwrites.map((one) => (one.type === "role" ? { ...one, id: of(one.id) } : one)) }, now);

/** could the asker open it, by the permissions on record. The server owner and whoever had ZARU delete it always could */
export function couldSee(ctx: ToolContext, shape: Shape, sight: Sight, deletedBy: string | null = null): boolean {
  if (ctx.member.id === ctx.guild.ownerId || deletedBy === ctx.member.id || ctx.member.permissions.has(P.Administrator)) return true;
  if (shape.what === "automod_rule") return ctx.member.permissions.has(P.ManageGuild);
  if (shape.what !== "channel") return true;
  try {
    return (memberPermissionsIn(recordedNow(ctx, shape, sight), ctx.member.id, shape.id) & P.ViewChannel) !== 0n;
  } catch {
    return false;
  }
}

/**
 * Could everyone who can read `where` have seen it: whether its name may stand there. gate.audienceCovers for a channel
 * that is gone; false whenever it can't decide. Everyone in a server sees its roles, emojis and stickers
 */
export function audienceCouldSee(ctx: ToolContext, shape: Shape, where: GuildBasedChannel, sight: Sight): boolean {
  if (shape.what === "automod_rule") return false;
  if (shape.what !== "channel") return true;
  try {
    const { guild } = ctx;
    const place = where.isThread() ? where.parentId : where.id;
    if (!place) return false;
    const data = recordedNow(ctx, shape, sight);
    const recorded = data.channels.get(shape.id)!;
    const outside = (id: string, permissions: typeof rolePermissionsIn): boolean => (permissions(data, id, place) & P.ViewChannel) !== 0n && (permissions(data, id, shape.id) & P.ViewChannel) === 0n;
    for (const role of data.roles.values()) if (!role.botRole && outside(role.id, rolePermissionsIn)) return false;
    const holders = new Set<string>();
    for (const one of [...recorded.overwrites.values(), ...(data.channels.get(place)?.overwrites.values() ?? [])]) if (one.type === "member") holders.add(one.id);
    // someone a role keeps out of it may read this place through another role; who had a role that is gone, nobody knows
    const denying = [...recorded.overwrites.values()].filter((one) => one.type === "role" && one.id !== guild.id && (one.deny & ~one.allow & P.ViewChannel) !== 0n);
    if (denying.some((one) => !data.roles.has(one.id)) || (denying.length && data.members.size < guild.memberCount)) return false;
    for (const member of data.members.values()) if (denying.some((one) => member.roleIds.has(one.id))) holders.add(member.id);
    for (const id of holders) {
      const member = data.members.get(id);
      if (!member || (!member.bot && outside(id, memberPermissionsIn))) return false;
    }
    return true;
  } catch {
    return false;
  }
}

// ───────────────────────────────────────────────────────────── may this person bring this role back

/** it gives a ZARU rank or is protected, now or when it was recorded. `ids`: every id it ever had */
export function staffMark(ctx: ToolContext, shape: RoleShape, ids: readonly string[]): string | null {
  const config = contextConfig(ctx);
  if (ctx.degraded || !config || isConfigUnknown(config.rows)) throw new ToolRefusal("settings_loading", SETTINGS_LOADING_REASON);
  const rank = config.rows.find((row) => ids.includes(row.roleId))?.rank ?? shape.ranks?.[0];
  if (rank) return `mapped to ZARU rank **${rank}**`;
  const wasProtected = shape.settings?.some((path) => path.startsWith("features.protectedRoleIds"));
  return wasProtected || ids.some((id) => ctx.settings.features.protectedRoleIds.includes(id)) ? "a protected role" : null;
}

/**
 * gate.requireGrantable for a role that doesn't exist yet, by its record: a role with a rank or a protected one only for
 * the server owner; the asker holds every permission it has
 */
export function requireShapeGrantable(ctx: ToolContext, shape: RoleShape, ids: readonly string[]): void {
  const mark = staffMark(ctx, shape, ids);
  if (mark && ctx.member.id !== ctx.guild.ownerId) throw new ToolRefusal("protected", `That role was ${mark}, so only the server owner can bring it back.`);
  requireHoldsPerms(ctx, BigInt(shape.permissions));
}

/** nobody hands a role with one of these to many people at once */
export const isPowerful = (shape: Pick<RoleShape, "permissions">): boolean => hasStaffPower(BigInt(shape.permissions));
