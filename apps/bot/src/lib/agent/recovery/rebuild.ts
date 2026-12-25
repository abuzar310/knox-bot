// Making a thing again from its shape (design-wave2.md §7.7). Each kind has a check, which prepare() and the fresh check
// run and which says what will be different, and the rebuild itself, which runs the check once more. A thing is made in
// one request with its permissions already on it, so a hidden channel is never visible for a moment; which new id stands
// for the old one is stored straight after, before anything else that can fail.
import { AutoModerationActionType, ChannelType, OverwriteType, PermissionFlagsBits, type Guild, type GuildChannelCreateOptions, type GuildMember, type NonThreadGuildBasedChannel } from "discord.js";
import { isQuarantined, quarantineRoleOf } from "../../role-guard.js";
import { memberPermissionsIn, type AccessData } from "../access-diff.js";
import { auditReason } from "../audit.js";
import { ToolRefusal } from "../errors.js";
import { DANGEROUS_PERMS, missingPermsLine, nonStaffCanView, requireChannelPerms, requireHoldsPerms } from "../gate.js";
import { bitsOf, permissionKeysOf } from "../perm-words.js";
import { logChannelReached } from "../policy.js";
import { discordCode } from "../resolve.js";
import { actionIdOf } from "../step.js";
import { requireServerPerms } from "../tools/content/shared.js";
import { permissionList, zaruMaySet } from "../tools/members/access.js";
import { CATEGORY_MAX, CHANNELS_MAX, requireCommunityFor } from "../tools/members/channels.js";
import { mentions, plural, rowsOf } from "../tools/members/shared.js";
import type { PermissionKey, ToolContext } from "../types.js";
import { kindWord, leftOutOf, withRecorded, type ChannelShape, type EmojiShape, type Entry, type LeftOut, type RoleShape, type RuleShape, type Shape, type ShapeKind, type Sight, type StickerShape } from "./shapes.js";
import { needStore } from "./store.js";

const P = PermissionFlagsBits;
const DANGER_BITS = bitsOf(DANGEROUS_PERMS);
const EVERYTHING = -1n;
const ROLES_MAX = 250;
const HOUR_MS = 3_600_000;
/** how long a step waits for one emoji or sticker: Discord makes ZARU wait inside the request, and Stop can't reach in there */
const WAIT_MS = 30_000;

/** what comes back differently, for people; who gains what; and whether that makes it a grant or a lowering */
export type Check = { notes: string[]; access: string[]; grants: boolean; lowers: boolean };
const fine = (): Check => ({ notes: [], access: [], grants: false, lowers: false });

// ───────────────────────────────────────────────────────────── old ids and new ones

export type Links = Sight & {
  put(oldId: string, newId: string): void;
  /** the roles this same step makes first, with the permissions they get, and the categories: both by old id */
  coming: ReadonlyMap<string, bigint>;
  /** who is still here, asked once each */
  people: Map<string, Promise<Presence>>;
  /** from when the records are: a role takes along only what a channel left out after that */
  since: Date;
  /** what those channels left out, read once */
  leftOut?: Promise<LeftOut[]>;
};
/** on the server, left it, or no longer on Discord */
type Presence = "here" | "left" | "deleted";

const idsIn = (shape: Shape): string[] => {
  if (shape.what === "channel") return [shape.id, ...(shape.category ? [shape.category] : []), ...shape.overwrites.map((one) => one.id), ...[...(shape.forum?.tags ?? []).map((tag) => tag.emoji), shape.forum?.defaultReaction].flatMap((emoji) => (emoji?.id ? [emoji.id] : []))];
  if (shape.what === "role") return [shape.id, ...shape.overwrites.map((one) => one.channel)];
  if (shape.what === "emoji") return [shape.id, ...shape.roles];
  if (shape.what === "automod_rule") return [shape.id, ...shape.exemptRoles, ...shape.exemptChannels, ...shape.actions.flatMap((action) => (action.channel ? [action.channel] : []))];
  return [shape.id];
};

export async function linksFor(ctx: Pick<ToolContext, "guild">, shapes: readonly Shape[], opts: { since?: Date; coming?: ReadonlyMap<string, bigint> } = {}): Promise<Links> {
  const map = await needStore().forwards.current(ctx.guild.id, [...new Set(shapes.flatMap(idsIn))]);
  return { of: (id) => map.get(id) ?? id, put: (oldId, newId) => void map.set(oldId, newId), coming: opts.coming ?? new Map(), people: new Map(), since: opts.since ?? new Date() };
}

const UNKNOWN_RULE = 10066;

/** AutoMod rules aren't kept in memory, so of those it never says yes */
export function onServer(guild: Guild, kind: ShapeKind, id: string): boolean {
  const { channels, roles, emojis, stickers } = guild;
  return kind === "channel" ? channels.cache.has(id) : kind === "role" ? roles.cache.has(id) : kind === "emoji" ? emojis.cache.has(id) : kind === "sticker" && stickers.cache.has(id);
}

/** the thing that stands in its place already, as a link where Discord has one; null when nothing does */
export async function aliveAs(ctx: ToolContext, shape: Shape, links: Links): Promise<string | null> {
  const id = links.of(shape.id);
  const { guild } = ctx;
  switch (shape.what) {
    case "channel":
      return guild.channels.cache.has(id) ? `<#${id}>` : null;
    case "role":
      return guild.roles.cache.has(id) ? `<@&${id}>` : null;
    case "emoji":
      return guild.emojis.cache.get(id)?.toString() ?? null;
    case "sticker":
      return guild.stickers.cache.has(id) ? `the sticker with the id ${id}` : null;
    case "automod_rule":
      try {
        return (await guild.autoModerationRules.fetch({ autoModerationRule: id, force: true })) ? `the AutoMod rule with the id ${id}` : null;
      } catch (err) {
        if (discordCode(err) === UNKNOWN_RULE || discordCode(err) === 10_000) return null;
        throw new ToolRefusal("not_found", "I couldn't check the AutoMod rules with Discord right now; try again in a moment.");
      }
  }
}

/** the new id stands for the old one from now on; a step that breaks off later still knows what it made. False when that couldn't be stored, also at the second try */
async function remember(ctx: ToolContext, kind: ShapeKind, shape: { id: string }, newId: string, links: Links): Promise<boolean> {
  // the newest of its ids is the one that points on: A → B → C
  const last = links.of(shape.id);
  links.put(shape.id, newId);
  links.put(last, newId);
  const store = () => needStore().forwards.add(ctx.guild.id, [{ kind, oldId: last, newId, actionId: actionIdOf(ctx) }]);
  return store()
    .catch(store)
    .then(
      () => true,
      (err: unknown) => {
        ctx.log.error({ err, kind, oldId: last, newId }, "could not store what came back as what");
        return false;
      },
    );
}

// ───────────────────────────────────────────────────────────── who and what

/** what a member may allow or deny in a channel that doesn't exist yet: what they have on the server, and Manage Permissions only for administrators */
const settable = (who: GuildMember): bigint => (who.id === who.guild.ownerId || who.permissions.has(P.Administrator) ? EVERYTHING : who.permissions.bitfield & ~P.ManageRoles);
const words = (bits: bigint): string => permissionList(permissionKeysOf(bits));

/** blocks for people who left that Discord wouldn't take, for an hour */
const refusedBlocks = new Map<string, number>();
const blockKey = (guild: Guild, id: string): string => `${guild.id}:${id}`;
const wasRefused = (guild: Guild, id: string): boolean => Date.now() - (refusedBlocks.get(blockKey(guild, id)) ?? 0) < HOUR_MS;
/** tests only */
export const forgetRefusedBlocks = (): void => refusedBlocks.clear();

async function lookUp(ctx: ToolContext, id: string): Promise<Presence> {
  const { guild } = ctx;
  if (guild.members.cache.has(id)) return "here";
  try {
    if (guild.members.cache.size < guild.memberCount) {
      await guild.members.fetch({ user: id, force: true });
      return "here";
    }
  } catch (err) {
    if (discordCode(err) !== 10007 && discordCode(err) !== 10013) throw new ToolRefusal("not_found", `I couldn't check <@${id}> with Discord right now; try again in a moment.`);
  }
  try {
    await ctx.client.users.fetch(id);
    return "left";
  } catch (err) {
    // nobody can come back as them; any other answer keeps the block
    return discordCode(err) === 10013 ? "deleted" : "left";
  }
}
function presence(ctx: ToolContext, id: string, links: Links): Promise<Presence> {
  const known = links.people.get(id) ?? lookUp(ctx, id);
  links.people.set(id, known);
  return known;
}

// ───────────────────────────────────────────────────────────── channels

type Blocks = { entries: Entry[]; blockedAway: string[]; /** entries of roles that are gone: they come with the role */ leftOut: Entry[] };

/**
 * The recorded permissions as far as they can be put back. An allow for someone or something gone is left out; a block
 * for a person who left stays, so they are still blocked when they come back; what the asker or ZARU may not give is left
 * out and named; a block ZARU can't write makes it a lowering, with a line that says who gains what.
 */
async function entriesFor(ctx: ToolContext, shape: ChannelShape, links: Links, where: string): Promise<Check & Blocks> {
  const { guild, me } = ctx;
  const out: Check & Blocks = { ...fine(), entries: [], blockedAway: [], leftOut: [] };
  const [zaru, asker] = [settable(me), settable(ctx.member)];
  // a block on something nobody has closes nothing
  const roles = [...guild.roles.cache.values()].filter((role) => !role.permissions.has(P.Administrator) && !(role.managed && role.tags?.botId));
  const held = [...roles.map((role) => role.permissions.bitfield), ...links.coming.values(), ...shape.overwrites.map((one) => BigInt(one.allow))].reduce((sum, bits) => sum | bits, 0n);
  let gone = 0;
  let goneBlocks = 0;
  for (const one of shape.overwrites) {
    let [allow, deny] = [BigInt(one.allow), BigInt(one.deny)];
    const id = one.type === "role" ? links.of(one.id) : one.id;
    const everyone = id === guild.id;
    const role = one.type === "role" ? guild.roles.cache.get(id) : undefined;
    const comes = one.type === "role" && !role && links.coming.has(one.id);
    const who = everyone ? "@everyone" : one.type === "member" ? `<@${id}>` : role ? `<@&${id}>` : "a role that comes back too";
    const gains = (bits: bigint, why: string): string => `${everyone ? `@everyone can now ${words(bits)}` : `${who} gain ${words(bits)}`} ${where}: ${why}`;
    const mine = id === me.id || (!!role?.managed && me.roles.cache.has(id));
    if (one.type === "role" && !role && !comes) {
      if (allow || deny) out.leftOut.push(one);
      if (deny) goneBlocks++;
      else if (allow) gone++;
      continue;
    }
    if (one.type === "member" && id !== me.id) {
      const is = await presence(ctx, id, links);
      if (is !== "here") {
        if (allow) gone++;
        allow = 0n;
        if (is === "deleted" || !deny) continue;
        if (wasRefused(guild, id)) {
          out.lowers = true;
          out.access.push(gains(deny, "Discord won't take the block for someone who left"));
          continue;
        }
        out.blockedAway.push(id);
      }
    }
    if (role ? quarantineRoleOf(guild.id) === role.id : one.type === "member" && isQuarantined(guild.id, id)) allow = 0n;
    const zaruLacks = allow & ~zaru;
    const askerLacks = mine ? 0n : allow & ~zaruLacks & ~asker;
    if (zaruLacks) out.notes.push(`${who} doesn't get ${words(zaruLacks)} back ${where}: ZARU doesn't have that itself`);
    if (askerLacks) out.notes.push(`${who} doesn't get ${words(askerLacks)} back ${where}: you don't have that yourself`);
    allow &= ~(zaruLacks | askerLacks);
    const open = deny & ~zaru & held;
    if (open) {
      out.lowers = true;
      out.access.push(gains(open, "ZARU can't write that block"));
    }
    deny &= zaru;
    if (!mine && allow & DANGER_BITS) {
      out.grants = true;
      out.access.push(everyone ? `@everyone can now ${words(allow & DANGER_BITS)} ${where}` : `${who} gain ${words(allow & DANGER_BITS)} ${where}`);
    }
    if (allow || deny) out.entries.push({ id: comes ? one.id : id, type: one.type, allow: allow.toString(), deny: deny.toString() });
  }
  if (gone) out.notes.push(`${plural(gone, "permission")} ${where} for roles or people who are gone ${gone === 1 ? "isn't" : "aren't"} put back`);
  if (goneBlocks) out.notes.push(`${plural(goneBlocks, "block")} ${where} for a role that is gone ${goneBlocks === 1 ? "comes" : "come"} back with that role`);
  keepZaruIn(ctx, shape, out.entries, links.now);
  return out;
}

/** ZARU can still open and manage what it made */
function keepZaruIn(ctx: ToolContext, shape: ChannelShape, entries: Entry[], now?: AccessData): void {
  const voice = shape.type === ChannelType.GuildVoice || shape.type === ChannelType.GuildStageVoice;
  const needs = (P.ViewChannel | P.ManageChannels | (voice ? P.Connect : 0n)) & settable(ctx.me);
  const live = entries.filter((one) => one.type === "member" || ctx.guild.roles.cache.has(one.id));
  const has = memberPermissionsIn(withRecorded(ctx, { ...shape, overwrites: live }, now), ctx.me.id, shape.id);
  if ((has & needs) === needs) return;
  const own = entries.find((one) => one.id === ctx.me.id) ?? { id: ctx.me.id, type: "member" as const, allow: "0", deny: "0" };
  if (!entries.includes(own)) entries.push(own);
  own.allow = (BigInt(own.allow) | needs).toString();
  own.deny = (BigInt(own.deny) & ~needs).toString();
}

export type ChannelCheck = Check & Blocks & { parent: string | null; type: ChannelShape["type"] };

/** `where`: how its access lines name it; `made`: how many channels the step makes before this one */
export async function checkChannel(ctx: ToolContext, shape: ChannelShape, links: Links, where = "in it", made = 0): Promise<ChannelCheck> {
  const { guild } = ctx;
  if (guild.channels.cache.filter((channel) => !channel.isThread()).size + made >= CHANNELS_MAX) throw new ToolRefusal("limit", `The server is full: ${CHANNELS_MAX} channels. Delete some first.`);
  requireServerPerms(ctx, ["ManageChannels", ...(shape.overwrites.length ? (["ManageRoles"] as const) : [])]);
  const news = shape.type === ChannelType.GuildAnnouncement && !guild.features.includes("COMMUNITY");
  if (!news) requireCommunityFor(ctx, shape.kind);
  const check = await entriesFor(ctx, shape, links, where);
  if (news) check.notes.push("it comes back as a text channel: announcement channels need Community");
  let parent: string | null = null;
  if (shape.category) {
    const category = guild.channels.cache.get(links.of(shape.category));
    if (category?.type === ChannelType.GuildCategory) {
      const may = await requireChannelPerms(ctx, category, ["ManageChannels"]).then(() => true, () => false);
      if (may && category.children.cache.size < CATEGORY_MAX) parent = category.id;
      else check.notes.push(may ? `<#${category.id}> is full, so it comes back at the top level` : "it comes back at the top level: you or ZARU can't manage channels in its category");
    } else if (links.coming.has(shape.category)) parent = shape.category;
    else check.notes.push("its category is gone, so it comes back at the top level");
  }
  for (const use of shape.serverUses ?? []) {
    const taken = use === "system" ? guild.systemChannelId : guild.afkChannelId;
    if (taken || !mayManageServer(ctx)) check.notes.push(`it was the server's ${use === "system" ? "system messages" : "AFK"} channel; ${taken ? `<#${taken}> is that now` : "set that again in Server Settings"}`);
  }
  return { ...check, parent, type: news ? ChannelType.GuildText : shape.type };
}

const mayManageServer = (ctx: ToolContext): boolean => [ctx.member, ctx.me].every((who) => who.id === ctx.guild.ownerId || who.permissions.has(P.ManageGuild));

export type Made = {
  newId: string;
  notes: string[];
  /** false: that it stands for the old one couldn't be noted down */
  stored: boolean;
  /** a channel's entries of roles that are gone */
  leftOut?: LeftOut[];
  /** what a role got in single channels */
  channels?: RoleAccess[];
};

const emojiFor = (ctx: ToolContext, emoji: { id: string | null; name: string | null } | null, links: Links): { id: string | null; name: string | null } | null => {
  if (!emoji?.id) return emoji;
  const live = links.of(emoji.id);
  return ctx.guild.emojis.cache.has(live) ? { id: live, name: emoji.name } : null;
};

function channelOptions(ctx: ToolContext, shape: ChannelShape, check: ChannelCheck, links: Links): GuildChannelCreateOptions {
  const { forum } = shape;
  const voice = shape.userLimit !== undefined || shape.bitrate !== undefined;
  const tag = (one: NonNullable<ChannelShape["forum"]>["tags"][number]) => ({ name: one.name, moderated: one.moderated, emoji: emojiFor(ctx, one.emoji, links) });
  const threads = forum?.threadSlowmode ?? shape.threadSlowmode;
  const archive = forum?.autoArchive ?? shape.autoArchive;
  return {
    name: shape.name,
    type: check.type as GuildChannelCreateOptions["type"],
    position: shape.position,
    ...(check.parent ? { parent: links.of(check.parent) } : {}),
    permissionOverwrites: check.entries.map((one) => ({ id: links.of(one.id), type: one.type === "member" ? OverwriteType.Member : OverwriteType.Role, allow: BigInt(one.allow), deny: BigInt(one.deny) })),
    ...(shape.topic ? { topic: shape.topic } : {}),
    ...(shape.nsfw ? { nsfw: true } : {}),
    ...(shape.slowmode ? { rateLimitPerUser: shape.slowmode } : {}),
    ...(voice ? { userLimit: shape.userLimit ?? 0, bitrate: Math.min(shape.bitrate ?? 64_000, ctx.guild.maximumBitrate), ...(shape.region ? { rtcRegion: shape.region } : {}), ...(shape.videoQuality ? { videoQualityMode: shape.videoQuality } : {}) } : {}),
    ...(forum
      ? {
          availableTags: forum.tags.map(tag),
          ...(forum.defaultReaction && emojiFor(ctx, forum.defaultReaction, links) ? { defaultReactionEmoji: emojiFor(ctx, forum.defaultReaction, links)! } : {}),
          ...(forum.sortOrder === null ? {} : { defaultSortOrder: forum.sortOrder }),
          ...(forum.layout === null ? {} : { defaultForumLayout: forum.layout }),
        }
      : {}),
    ...(threads ? { defaultThreadRateLimitPerUser: threads } : {}),
    ...(archive ? { defaultAutoArchiveDuration: archive } : {}),
    reason: auditReason(ctx.auditReason, "brought back"),
  } as GuildChannelCreateOptions;
}

/** Discord's refusals in words; anything else stays as it was */
function inWords(err: unknown, ctx: ToolContext, shape: Shape, links: Links): unknown {
  switch (discordCode(err)) {
    case 30013:
      return new ToolRefusal("limit", `The server is full: ${CHANNELS_MAX} channels. Delete some first.`);
    case 30005:
      return new ToolRefusal("limit", `The server is full: ${ROLES_MAX} roles. Delete some first.`);
    case 30008:
    case 30018:
    case 30039:
      return new ToolRefusal("limit", "No free slot for it. I can try again when there is room.");
    case 50013:
    case 50001: {
      const missing = ctx.me.permissions.missing(["ManageChannels", "ManageRoles", "CreateGuildExpressions", "ManageGuild"]) as PermissionKey[];
      if (missing.length) return new ToolRefusal("bot_permission", missingPermsLine("bot", missing, "server"));
      const category = shape.what === "channel" && shape.category ? ctx.guild.channels.cache.get(links.of(shape.category)) : undefined;
      return new ToolRefusal("bot_permission", `Discord didn't let ZARU make the ${kindWord(shape)} with the old id ${shape.id}. Look at ${category ? `ZARU's permissions in <#${category.id}> and at ` : ""}the place of ZARU's role in Server Settings → Roles.`);
    }
    default:
      return err;
  }
}

/** a bitrate or feature over the server's boost level */
const BOOST_CODES = [30052, 50101];
const REFUSED_ENTRY = [50035, 10007, 10009, 10013];

export async function rebuildChannel(ctx: ToolContext, shape: ChannelShape, links: Links): Promise<Made> {
  const { guild } = ctx;
  const check = await checkChannel(ctx, shape, links);
  const options = channelOptions(ctx, shape, check, links);
  const notes = [...check.notes];
  let channel: NonThreadGuildBasedChannel;
  try {
    channel = await guild.channels.create(options).catch((err: unknown) => {
      if (!BOOST_CODES.includes(discordCode(err) ?? 0) || !options.bitrate) throw err;
      notes.push("its bitrate is Discord's normal one now");
      return guild.channels.create({ ...options, bitrate: 64_000 });
    });
  } catch (err) {
    if (check.blockedAway.length && REFUSED_ENTRY.includes(discordCode(err) ?? 0)) {
      for (const id of check.blockedAway) refusedBlocks.set(blockKey(guild, id), Date.now());
      throw new ToolRefusal("unsupported", `Discord won't take the block for ${mentions(check.blockedAway, "@")}, who left. Ask again and I'll show you a card without it.`);
    }
    throw inWords(err, ctx, shape, links);
  }
  const stored = await remember(ctx, "channel", shape, channel.id, links);
  for (const use of shape.serverUses ?? []) {
    if ((use === "system" ? guild.systemChannelId : guild.afkChannelId) || !mayManageServer(ctx)) continue;
    await guild.edit({ ...(use === "system" ? { systemChannel: channel.id } : { afkChannel: channel.id }), reason: auditReason(ctx.auditReason, "brought back") }).catch((err: unknown) => {
      ctx.log.warn({ err, channelId: channel.id }, "could not make a channel the server's own again");
      notes.push("I couldn't make it the server's own channel again");
    });
  }
  return { newId: channel.id, notes, stored, leftOut: check.leftOut.map(({ id, allow, deny }) => ({ channel: channel.id, role: id, allow, deny })) };
}

// ───────────────────────────────────────────────────────────── roles

export type RoleAccess = { channel: string; allow: string; deny: string };
export type RoleCheck = Check & { permissions: string; channels: RoleAccess[] };

/** what channels that came back since the records were made left out, by the ids of now, newest first */
async function readLeftOut(ctx: ToolContext, since: Date): Promise<LeftOut[]> {
  const store = needStore();
  const rows = await store.deletes(ctx.guild.id, { sinceDays: 90, limit: 1_000 });
  const list = rows.filter((row) => row.createdAt > since).flatMap((row) => leftOutOf(row.snapshot));
  const now = await store.forwards.current(ctx.guild.id, [...new Set(list.flatMap((one) => [one.channel, one.role]))]);
  return list.map((one) => ({ ...one, channel: now.get(one.channel) ?? one.channel, role: now.get(one.role) ?? one.role }));
}

/** what the role may do in single channels: its own record, and what channels that came back while it was gone left out */
async function recordedAccess(ctx: ToolContext, shape: RoleShape, links: Links): Promise<RoleAccess[]> {
  const found = new Map(shape.overwrites.map((one) => [links.of(one.channel), { ...one, channel: links.of(one.channel) }]));
  links.leftOut ??= readLeftOut(ctx, links.since);
  for (const { role, ...one } of await links.leftOut) if (role === links.of(shape.id) && !found.has(one.channel)) found.set(one.channel, one);
  return [...found.values()];
}

export async function checkRole(ctx: ToolContext, shape: RoleShape, links: Links, made = 0): Promise<RoleCheck> {
  const { guild, me } = ctx;
  if (guild.roles.cache.size + made >= ROLES_MAX) throw new ToolRefusal("limit", `The server is full: ${ROLES_MAX} roles. Delete some first.`);
  requireServerPerms(ctx, ["ManageRoles"]);
  const out: RoleCheck = { ...fine(), permissions: "0", channels: [] };
  const all = BigInt(shape.permissions);
  const mayGive = me.permissions.has(P.Administrator) ? EVERYTHING : me.permissions.bitfield;
  if (all & ~mayGive) out.notes.push(`it comes back without ${words(all & ~mayGive)}: ZARU doesn't have that itself`);
  out.permissions = (all & mayGive).toString();
  if (all & mayGive & DANGER_BITS) {
    out.grants = true;
    out.access.push(`people with it gain ${words(all & mayGive & DANGER_BITS)} server-wide`);
  }
  if ((shape.colors.secondary !== null || shape.colors.tertiary !== null) && !guild.features.includes("ENHANCED_ROLE_COLORS")) out.notes.push("only its first colour comes back: this server doesn't have the others any more");
  if (shape.emoji && !guild.features.includes("ROLE_ICONS")) out.notes.push("its icon doesn't come back: this server has no role icons now");
  if (shape.icon) out.notes.push("the picture it had as an icon isn't kept");

  /** a block that can't be set again makes it a lowering, and the card says for what and where */
  const lost = (deny: bigint, where: string, why: string): void => {
    out.lowers = true;
    out.access.push(`people with it gain ${words(deny)} ${where}: ${why}`);
  };
  const kept: string[] = [];
  let hidden = 0;
  for (const one of await recordedAccess(ctx, shape, links)) {
    const channel = guild.channels.cache.get(one.channel);
    // a channel that comes back in the same step brings this entry itself
    if (!channel || channel.isThread()) continue;
    let [allow, deny] = [BigInt(one.allow), BigInt(one.deny)];
    if (logChannelReached(channel, ctx.settings)) {
      if (deny) lost(deny, `in <#${channel.id}>`, "ZARU logs there and changes nothing in it");
      else out.notes.push(`its permissions in <#${channel.id}> stay off: ZARU logs there`);
      continue;
    }
    try {
      await requireChannelPerms(ctx, channel, ["ViewChannel", "ManageRoles"]);
      requireHoldsPerms(ctx, allow, channel);
    } catch (err) {
      if (!(err instanceof ToolRefusal)) throw err;
      const seen = channel.permissionsFor(ctx.member).has(P.ViewChannel);
      if (deny) lost(deny, seen ? `in <#${channel.id}>` : "in a channel you can't open", "you or ZARU can't set its block there");
      else if (seen) kept.push(channel.id);
      else hidden++;
      continue;
    }
    const [cantAllow, cantDeny] = [allow, deny].map((bits) => bitsOf(permissionKeysOf(bits).filter((key) => !zaruMaySet(ctx, channel, key)))) as [bigint, bigint];
    if (cantAllow) out.notes.push(`it doesn't get ${words(cantAllow)} back in <#${channel.id}>: ZARU can't give that there`);
    if (cantDeny) lost(cantDeny, `in <#${channel.id}>`, "ZARU can't write that block");
    allow &= ~cantAllow;
    deny &= ~cantDeny;
    const opens = allow & P.ViewChannel && !nonStaffCanView(channel, rowsOf(ctx)) ? P.ViewChannel : 0n;
    const gains = (allow & DANGER_BITS) | opens;
    if (gains) {
      out.grants = true;
      out.access.push(`people with it gain ${words(gains)} in <#${channel.id}>`);
    }
    if (allow || deny) out.channels.push({ channel: channel.id, allow: allow.toString(), deny: deny.toString() });
  }
  if (kept.length) out.notes.push(`its permissions in ${mentions(kept, "#")} aren't put back: you or ZARU can't set them there`);
  if (hidden) out.notes.push(`its permissions in ${plural(hidden, "channel")} you can't open aren't put back`);
  return out;
}

/** the role, its place and its permissions in single channels; the people come after the live role passed its check (restore.ts) */
export async function rebuildRole(ctx: ToolContext, shape: RoleShape, links: Links): Promise<Made> {
  const { guild, me } = ctx;
  const check = await checkRole(ctx, shape, links);
  const reason = auditReason(ctx.auditReason, "brought back");
  const more = guild.features.includes("ENHANCED_ROLE_COLORS");
  const role = await guild.roles
    .create({
      name: shape.name,
      colors: { primaryColor: shape.colors.primary, ...(more && shape.colors.secondary !== null ? { secondaryColor: shape.colors.secondary } : {}), ...(more && shape.colors.tertiary !== null ? { tertiaryColor: shape.colors.tertiary } : {}) },
      permissions: BigInt(check.permissions),
      hoist: shape.hoist,
      mentionable: shape.mentionable,
      ...(shape.emoji && guild.features.includes("ROLE_ICONS") ? { unicodeEmoji: shape.emoji } : {}),
      reason,
    })
    .catch((err: unknown) => {
      throw inWords(err, ctx, shape, links);
    });
  const stored = await remember(ctx, "role", shape, role.id, links);
  const notes = [...check.notes];
  const note = (what: string) => (err: unknown) => {
    ctx.log.warn({ err, roleId: role.id }, "a role that came back is missing something");
    notes.push(what);
  };
  // below ZARU's own top role, and below the asker's unless they own the server
  const top = Math.min(me.roles.highest.position, ctx.member.id === guild.ownerId ? Infinity : ctx.member.roles.highest.position) - 1;
  const place = Math.max(1, Math.min(shape.position, top));
  if (place !== role.position) await role.setPosition(place, { reason }).catch(note("I couldn't put it back in its place in the role list"));
  const failed: string[] = [];
  for (const { channel: id, allow, deny } of check.channels) {
    const channel = guild.channels.cache.get(id);
    if (!channel || channel.isThread()) continue;
    // it writes this role's entry only, whatever else changed there meanwhile
    await channel.permissionOverwrites.create(role.id, { [allow]: true, [deny]: false }, { type: OverwriteType.Role, reason }).catch((err: unknown) => {
      ctx.log.warn({ err, roleId: role.id, channelId: id }, "could not put a role's permissions back in a channel");
      failed.push(id);
    });
  }
  if (failed.length) notes.push(`I couldn't put its permissions back in ${mentions(failed, "#")}`);
  return { newId: role.id, notes, stored, channels: check.channels };
}

// ───────────────────────────────────────────────────────────── emojis and stickers

/** Discord makes ZARU wait: this one may still come by itself */
export class StillWaiting extends ToolRefusal {
  constructor() {
    super("limit", "Discord is making me wait, so it may come a little later by itself. Look again in a few minutes.");
  }
}

/**
 * The id of what `create` makes, or StillWaiting when Discord takes too long or Stop was pressed. The request itself
 * can't be called back: what comes of it later is stored like the others, or removed again when the step was undone.
 */
async function inTime(ctx: ToolContext, shape: EmojiShape | StickerShape, create: Promise<{ id: string }>, links: Links, takeAway: (id: string) => Promise<unknown>): Promise<string> {
  const { guild, signal, store } = ctx;
  const actionId = actionIdOf(ctx);
  let timer: NodeJS.Timeout | undefined;
  let stop: (() => void) | undefined;
  const late = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), WAIT_MS);
    stop = () => resolve(null);
    signal.addEventListener("abort", stop, { once: true });
  });
  const made = await Promise.race([create, late]).finally(() => {
    clearTimeout(timer);
    signal.removeEventListener("abort", stop!);
  });
  if (made) return made.id;
  const last = links.of(shape.id);
  void create
    .then(async ({ id }) => {
      const row = actionId === null ? null : await store.actions.get(guild.id, actionId);
      if (row?.undoState === "done") await takeAway(id);
      else await needStore().forwards.add(guild.id, [{ kind: shape.what, oldId: last, newId: id, actionId }]);
    })
    .catch((err: unknown) => ctx.log.warn({ err, kind: shape.what }, "a picture that Discord kept waiting didn't come back"));
  throw new StillWaiting();
}

/** the roles it is limited to now; [] for everyone */
function emojiRoles(ctx: ToolContext, shape: EmojiShape, links: Links): string[] {
  const roles = shape.roles.filter((id) => ctx.guild.roles.cache.has(links.of(id)) || links.coming.has(id));
  if (shape.roles.length && !roles.length) throw new ToolRefusal("not_found", "It was only for a role that is gone. Bring the role back first.");
  return roles;
}

const NO_PICTURE = "I have no copy of its picture, so I can't bring it back.";

export function checkPicture(ctx: ToolContext, shape: EmojiShape | StickerShape, links: Links): Check {
  requireServerPerms(ctx, ["CreateGuildExpressions"]);
  if (!shape.blob) throw new ToolRefusal("not_found", NO_PICTURE);
  const check = fine();
  if (shape.what === "emoji" && emojiRoles(ctx, shape, links).length < shape.roles.length) check.notes.push("some of the roles it was for are gone");
  return check;
}

export async function rebuildPicture(ctx: ToolContext, shape: EmojiShape | StickerShape, links: Links): Promise<Made> {
  const { guild } = ctx;
  const { notes } = checkPicture(ctx, shape, links);
  const picture = await needStore().blobs.get(guild.id, shape.blob!);
  if (!picture) throw new ToolRefusal("not_found", NO_PICTURE);
  const reason = auditReason(ctx.auditReason, "brought back");
  const create: Promise<{ id: string }> =
    shape.what === "emoji"
      ? guild.emojis.create({ attachment: picture.bytes, name: shape.name, roles: emojiRoles(ctx, shape, links).map(links.of), reason })
      : guild.stickers.create({ file: { attachment: picture.bytes, name: `sticker.${picture.mime.split("/")[1] ?? "png"}` }, name: shape.name, tags: shape.tags ?? shape.name, description: shape.description ?? "", reason });
  const newId = await inTime(ctx, shape, create, links, (id) => (shape.what === "emoji" ? guild.emojis.delete(id, reason) : guild.stickers.delete(id, reason))).catch((err: unknown) => {
    throw inWords(err, ctx, shape, links);
  });
  return { newId, notes, stored: await remember(ctx, shape.what, shape, newId, links) };
}

// ───────────────────────────────────────────────────────────── AutoMod rules

/** its actions as they can be now: an alert to a channel that is gone is left out */
function ruleActions(ctx: ToolContext, shape: RuleShape, links: Links): RuleShape["actions"] {
  return shape.actions.flatMap((action) => {
    if (action.type !== AutoModerationActionType.SendAlertMessage || !action.channel) return [action];
    const channel = links.of(action.channel);
    return ctx.guild.channels.cache.has(channel) || links.coming.has(action.channel) ? [{ ...action, channel }] : [];
  });
}

export function checkRule(ctx: ToolContext, shape: RuleShape, links: Links): Check {
  requireServerPerms(ctx, ["ManageGuild", ...(shape.actions.some((action) => action.type === AutoModerationActionType.Timeout) ? (["ModerateMembers"] as const) : [])]);
  const actions = ruleActions(ctx, shape, links);
  if (!actions.length) throw new ToolRefusal("not_found", "All it did was send an alert to a channel that is gone. Bring that channel back first.");
  const check = fine();
  if (actions.length < shape.actions.length) check.notes.push("its alert went to a channel that is gone, so that part is left out");
  const gone = shape.exemptRoles.filter((id) => !ctx.guild.roles.cache.has(links.of(id)) && !links.coming.has(id)).length + shape.exemptChannels.filter((id) => !ctx.guild.channels.cache.has(links.of(id)) && !links.coming.has(id)).length;
  if (gone) check.notes.push(`${plural(gone, "exception")} for roles or channels that are gone ${gone === 1 ? "is" : "are"} left out`);
  return check;
}

export async function rebuildRule(ctx: ToolContext, shape: RuleShape, links: Links): Promise<Made> {
  const { guild } = ctx;
  const { notes } = checkRule(ctx, shape, links);
  const { metadata } = shape;
  const rule = await guild.autoModerationRules
    .create({
      name: shape.name,
      eventType: shape.event,
      triggerType: shape.trigger,
      triggerMetadata: {
        ...(metadata.keywords.length ? { keywordFilter: metadata.keywords } : {}),
        ...(metadata.regex.length ? { regexPatterns: metadata.regex } : {}),
        ...(metadata.presets.length ? { presets: metadata.presets } : {}),
        ...(metadata.allowList.length ? { allowList: metadata.allowList } : {}),
        ...(metadata.mentionLimit === null ? {} : { mentionTotalLimit: metadata.mentionLimit, mentionRaidProtectionEnabled: metadata.raidProtection }),
      },
      actions: ruleActions(ctx, shape, links).map((action) => ({
        type: action.type,
        metadata: { ...(action.channel ? { channel: action.channel } : {}), ...(action.seconds === null ? {} : { durationSeconds: action.seconds }), ...(action.message === null ? {} : { customMessage: action.message }) },
      })),
      enabled: shape.enabled,
      exemptRoles: shape.exemptRoles.map(links.of).filter((id) => guild.roles.cache.has(id)),
      exemptChannels: shape.exemptChannels.map(links.of).filter((id) => guild.channels.cache.has(id)),
      reason: auditReason(ctx.auditReason, "brought back"),
    })
    .catch((err: unknown) => {
      throw inWords(err, ctx, shape, links);
    });
  return { newId: rule.id, notes, stored: await remember(ctx, "automod_rule", shape, rule.id, links) };
}

// ───────────────────────────────────────────────────────────── any kind

/** `where`: how its access lines name it; `made`: how many channels or roles the step makes before this one. `channels`: what a role gets in single channels */
export async function checkShape(ctx: ToolContext, shape: Shape, links: Links, where?: string, made?: number): Promise<Check & { opens: string[]; channels?: RoleAccess[] }> {
  switch (shape.what) {
    case "channel": {
      const check = await checkChannel(ctx, shape, links, where, made);
      return { ...check, opens: [`${shape.id}:${check.type}`, ...check.entries.map((one) => `${one.id}:${one.allow}:${one.deny}`)] };
    }
    case "role": {
      const check = await checkRole(ctx, shape, links, made);
      return { ...check, opens: [`${shape.id}:${check.permissions}`, ...check.channels.map((one) => `${one.channel}:${one.allow}:${one.deny}`)] };
    }
    case "automod_rule":
      return { ...checkRule(ctx, shape, links), opens: [] };
    default:
      return { ...checkPicture(ctx, shape, links), opens: [] };
  }
}

export function rebuildShape(ctx: ToolContext, shape: Shape, links: Links): Promise<Made> {
  if (shape.what === "channel") return rebuildChannel(ctx, shape, links);
  if (shape.what === "role") return rebuildRole(ctx, shape, links);
  return shape.what === "automod_rule" ? rebuildRule(ctx, shape, links) : rebuildPicture(ctx, shape, links);
}
