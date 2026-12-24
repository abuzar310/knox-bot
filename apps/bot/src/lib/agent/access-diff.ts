// Who gains or loses what (design.md §2.0 "Access lines", RA2). accessDiff copies the guild's roles and overwrites
// into plain data, applies the change to the copy, and runs Discord's permission algorithm before and after, with
// no API calls. Its grants / lowers / raises fill a step's effect, and its lines go on the card. Anything it can't
// evaluate counts as a grant.
import { createHash } from "node:crypto";
import { ChannelType, OverwriteType, PermissionFlagsBits, PermissionsBitField, type Guild, type GuildBasedChannel } from "discord.js";
import type { PermissionRoleRow } from "../../types.js";
import { DANGEROUS_PERMS, MODERATION_POWERS } from "./gate.js";
import { bitsOf, permissionKeysOf, permissionWord } from "./perm-words.js";
import type { PermissionKey } from "./types.js";

const P = PermissionFlagsBits;
const ALL = PermissionsBitField.All;
const DANGER_BITS = bitsOf(DANGEROUS_PERMS);
const POWER_BITS = bitsOf(MODERATION_POWERS);
/** the powers that work channel by channel: held on the server, they start to work in a channel once someone sees it */
const CHANNEL_POWERS = bitsOf(["ManageThreads", "ManageMessages", "ManageChannels", "ManageRoles", "ManageWebhooks", "MentionEveryone", "MoveMembers", "MuteMembers", "DeafenMembers"]);
const MAX_LINES = 8;
/** how many permissions a line names; moderator powers are always all named */
const MAX_NAMED = 4;

/** bitfields as decimal strings, so prepared inputs can carry them as JSON */
export type AccessEdit = { id: string; type: "role" | "member"; allow: string; deny: string } | { id: string; type: "role" | "member"; remove: true };

export type AccessChange =
  | { kind: "overwrites"; channelId: string; edits: readonly AccessEdit[] }
  | { kind: "sync"; channelId: string }
  | { kind: "role_permissions"; roleId: string; permissions: string }
  | { kind: "member_roles"; memberId: string; add: readonly string[]; remove: readonly string[] };

export type AccessDiff = {
  /** a dangerous permission, or sight of a staff-only channel, or of a channel's private threads, gained by anyone; for overwrite edits and syncs, sight of any channel gained */
  grants: boolean;
  /** @everyone or a role gains a permission it lacked */
  lowers: boolean;
  /** only losses, and only for @everyone, or for roles through a channel's overwrites (taking a role's own permissions away is no protection) */
  raises: boolean;
  /** members who lose something through this change (one member's overwrite, or the holders of a role losing permissions) */
  membersLosing: number;
  /** a short fingerprint of everything gained (who, where, which permissions), "" when nothing is: the lines leave things out when there are many. Goes into StepEffect.gains */
  gains: string;
  /** ≤ 8 code-built lines: "<@&1> gain View in <#2> and <#3> (and 2 more)", "@everyone can now send messages in <#4>", "held by about 214 members" */
  lines: string[];
};

// ───────────────────────────────────────────────────────────── plain data

type RoleData = { id: string; permissions: bigint; position: number; botRole: boolean; staff: boolean };
type OverwriteData = { id: string; type: "role" | "member"; allow: bigint; deny: bigint };
/** `follows`: its overwrites are its category's, so Discord changes them together */
type ChannelData = { id: string; parentId: string | null; thread: boolean; privateThread: boolean; follows: boolean; position: number; overwrites: Map<string, OverwriteData> };
type MemberData = { id: string; roleIds: ReadonlySet<string>; bot: boolean };

export type AccessData = {
  guildId: string;
  ownerId: string;
  memberCount: number;
  roles: Map<string, RoleData>;
  channels: Map<string, ChannelData>;
  members: Map<string, MemberData>;
};

class Unevaluable extends Error {}

const OBFUSCATED_NAME = "___hidden___";
/** CHANNEL_OBFUSCATED: Discord sends channels ZARU can't view this way since November 2026 */
const OBFUSCATED_FLAG = 1n << 17n;

/** a channel Discord only half shows ZARU: no real name, and permissions that aren't the real ones */
export function isObfuscated(channel: GuildBasedChannel): boolean {
  const flags = (channel as { flags?: { bitfield?: number | bigint } | null }).flags?.bitfield ?? 0;
  return channel.name === OBFUSCATED_NAME || (BigInt(flags) & OBFUSCATED_FLAG) !== 0n;
}

/** how many channels of the server ZARU knows nothing about */
export const hiddenChannels = (guild: Guild): number => guild.channels.cache.filter(isObfuscated).size;

const STAFF_RANKS = new Set(["owner", "admin", "mod"]);

/** the guild's roles, channels, overwrites and cached members as plain data (no discord.js objects) */
export function accessDataOf(guild: Guild, rows: readonly PermissionRoleRow[]): AccessData {
  const mapped = new Set(rows.filter((row) => STAFF_RANKS.has(row.rank)).map((row) => row.roleId));
  const roles = new Map<string, RoleData>();
  for (const role of guild.roles.cache.values()) {
    const permissions = role.permissions.bitfield;
    roles.set(role.id, {
      id: role.id,
      permissions,
      position: role.position,
      botRole: role.managed && !!role.tags?.botId,
      staff: role.id !== guild.id && (mapped.has(role.id) || (permissions & P.Administrator) === P.Administrator || (permissions & POWER_BITS) !== 0n),
    });
  }
  const channels = new Map<string, ChannelData>();
  for (const channel of guild.channels.cache.values()) {
    const overwrites = new Map<string, OverwriteData>();
    if (!channel.isThread()) {
      for (const ow of channel.permissionOverwrites.cache.values()) {
        overwrites.set(ow.id, { id: ow.id, type: ow.type === OverwriteType.Member ? "member" : "role", allow: ow.allow.bitfield, deny: ow.deny.bitfield });
      }
    }
    channels.set(channel.id, {
      id: channel.id,
      parentId: channel.parentId ?? null,
      thread: channel.isThread(),
      privateThread: channel.type === ChannelType.PrivateThread,
      follows: !channel.isThread() && channel.permissionsLocked === true,
      position: "position" in channel && typeof channel.position === "number" ? channel.position : 0,
      overwrites,
    });
  }
  const members = new Map<string, MemberData>();
  for (const member of guild.members.cache.values()) {
    members.set(member.id, { id: member.id, roleIds: new Set(member.roles.cache.keys()), bot: member.user.bot });
  }
  return { guildId: guild.id, ownerId: guild.ownerId, memberCount: guild.memberCount, roles, channels, members };
}

/** the channel whose overwrites apply: the channel itself, or a thread's parent (discord.js gives threads their parent's permissions) */
function host(data: AccessData, channelId: string): ChannelData {
  const channel = data.channels.get(channelId);
  if (!channel) throw new Unevaluable(`channel ${channelId} is not cached`);
  if (!channel.thread) return channel;
  const parent = channel.parentId ? data.channels.get(channel.parentId) : undefined;
  if (!parent) throw new Unevaluable(`the parent of thread ${channelId} is not cached`);
  return parent;
}

/** Discord's math for someone holding exactly these roles (and @everyone), with no overwrite of their own; null channel = server-wide */
export function rolesPermissionsIn(data: AccessData, roleIds: readonly string[], channelId: string | null): bigint {
  let bits = 0n;
  for (const id of [data.guildId, ...roleIds]) {
    const role = data.roles.get(id);
    if (!role) throw new Unevaluable(`role ${id} is not cached`);
    bits |= role.permissions;
  }
  if ((bits & P.Administrator) === P.Administrator) return ALL;
  if (channelId === null) return bits;
  const channel = host(data, channelId);
  const everyoneOw = channel.overwrites.get(data.guildId);
  bits = (bits & ~(everyoneOw?.deny ?? 0n)) | (everyoneOw?.allow ?? 0n);
  let deny = 0n;
  let allow = 0n;
  for (const id of roleIds) {
    const ow = id === data.guildId ? undefined : channel.overwrites.get(id);
    deny |= ow?.deny ?? 0n;
    allow |= ow?.allow ?? 0n;
  }
  return (bits & ~deny) | allow;
}

/** Discord's math for a role alone (with @everyone), as discord.js's rolePermissions; null channel = server-wide */
export function rolePermissionsIn(data: AccessData, roleId: string, channelId: string | null): bigint {
  return rolesPermissionsIn(data, [roleId], channelId);
}

/** Discord's math for a member: the owner, roles, Administrator, then @everyone, role and member overwrites */
export function memberPermissionsIn(data: AccessData, memberId: string, channelId: string | null): bigint {
  if (memberId === data.ownerId) return ALL;
  const member = data.members.get(memberId);
  if (!member) throw new Unevaluable(`member ${memberId} is not cached`);
  let bits = data.roles.get(data.guildId)?.permissions ?? 0n;
  for (const id of member.roleIds) bits |= data.roles.get(id)?.permissions ?? 0n;
  if ((bits & P.Administrator) === P.Administrator) return ALL;
  if (channelId === null) return bits;
  const channel = host(data, channelId);
  const everyoneOw = channel.overwrites.get(data.guildId);
  bits = (bits & ~(everyoneOw?.deny ?? 0n)) | (everyoneOw?.allow ?? 0n);
  let deny = 0n;
  let allow = 0n;
  for (const ow of channel.overwrites.values()) {
    if (ow.id === data.guildId || ow.type !== "role" || !member.roleIds.has(ow.id)) continue;
    deny |= ow.deny;
    allow |= ow.allow;
  }
  bits = (bits & ~deny) | allow;
  const own = channel.overwrites.get(memberId);
  if (own && own.type === "member") bits = (bits & ~own.deny) | own.allow;
  return bits;
}

/** a member without staff rank can see it (the plain-data twin of gate.nonStaffCanView, judged on the state before a change) */
function staffOnly(data: AccessData, channelId: string): boolean {
  const channel = data.channels.get(channelId);
  if (!channel) return true;
  if (channel.privateThread) return true;
  for (const role of data.roles.values()) {
    if (role.staff || role.botRole) continue;
    if ((rolePermissionsIn(data, role.id, channelId) & P.ViewChannel) !== 0n) return false;
  }
  const hostChannel = host(data, channelId);
  for (const ow of hostChannel.overwrites.values()) {
    if (ow.type !== "member" || (ow.allow & P.ViewChannel) === 0n) continue;
    const member = data.members.get(ow.id);
    // an unknown member counts as staff here, so sight of the channel still reads as a grant
    if (!member || member.bot || member.id === data.ownerId) continue;
    const staff = [...member.roleIds].some((id) => data.roles.get(id)?.staff);
    if (!staff && (memberPermissionsIn(data, ow.id, channelId) & P.ViewChannel) !== 0n) return false;
  }
  return true;
}

function parseBits(value: string): bigint {
  if (!/^\d{1,40}$/.test(String(value))) throw new Unevaluable(`"${value}" is not a permission bitfield`);
  return BigInt(value);
}

function applyChange(data: AccessData, change: AccessChange): AccessData {
  const after: AccessData = { ...data, roles: new Map(data.roles), channels: new Map(data.channels), members: new Map(data.members) };
  switch (change.kind) {
    case "overwrites": {
      const channel = data.channels.get(change.channelId);
      if (!channel || channel.thread) throw new Unevaluable("that channel can't be checked");
      const overwrites = new Map(channel.overwrites);
      for (const edit of change.edits) {
        if ("remove" in edit) overwrites.delete(edit.id);
        else overwrites.set(edit.id, { id: edit.id, type: edit.type, allow: parseBits(edit.allow), deny: parseBits(edit.deny) });
      }
      after.channels.set(channel.id, { ...channel, overwrites });
      return after;
    }
    case "sync": {
      const channel = data.channels.get(change.channelId);
      if (!channel || channel.thread || !channel.parentId) throw new Unevaluable("that channel isn't in a category");
      const parent = data.channels.get(channel.parentId);
      if (!parent) throw new Unevaluable("its category is not cached");
      after.channels.set(channel.id, { ...channel, overwrites: new Map(parent.overwrites) });
      return after;
    }
    case "role_permissions": {
      const role = data.roles.get(change.roleId);
      if (!role) throw new Unevaluable("that role is not cached");
      after.roles.set(role.id, { ...role, permissions: parseBits(change.permissions) });
      return after;
    }
    case "member_roles": {
      const member = data.members.get(change.memberId);
      if (!member) throw new Unevaluable("that member is not cached");
      const roleIds = new Set(member.roleIds);
      for (const id of change.add) {
        if (!data.roles.has(id)) throw new Unevaluable(`role ${id} is not cached`);
        roleIds.add(id);
      }
      for (const id of change.remove) roleIds.delete(id);
      after.members.set(member.id, { ...member, roleIds });
      return after;
    }
  }
}

// ───────────────────────────────────────────────────────────── what a channel's new overwrites do to roles

type Delta = { gained: bigint; lost: bigint };

function delta(was: bigint, now: bigint): Delta {
  return { gained: now & ~was, lost: was & ~now };
}

/**
 * What new overwrites on one channel do to the holders of each role, named in them or not. Overwrites work on what
 * people hold elsewhere: in a server where @everyone sees nothing and a Member role does, lifting @everyone's deny
 * opens the channel to every Member, and lifting one role's deny opens it to its holders who are also Members. Every
 * change shows on @everyone, on one role, or on a role whose overwrite changed together with one other role.
 */
function roleChanges(before: AccessData, after: AccessData, channelId: string) {
  const [old, now] = [host(before, channelId).overwrites, host(after, channelId).overwrites];
  const changed = (id: string) => (old.get(id)?.allow ?? 0n) !== (now.get(id)?.allow ?? 0n) || (old.get(id)?.deny ?? 0n) !== (now.get(id)?.deny ?? 0n);
  const people = [...before.roles.values()].filter((r) => r.id !== before.guildId && !r.botRole).map((r) => r.id);
  const alone = new Map<string, Delta>();
  /** the role by itself, with @everyone */
  const own = (roleId: string): Delta => {
    let d = alone.get(roleId);
    if (!d) alone.set(roleId, (d = delta(rolePermissionsIn(before, roleId, channelId), rolePermissionsIn(after, roleId, channelId))));
    return d;
  };
  /** the roles people hold beside this one; null while some members aren't cached */
  const heldBeside = (roleId: string): ReadonlySet<string> | null => {
    if (before.members.size < before.memberCount) return null;
    const ids = new Set<string>();
    for (const member of before.members.values()) if (member.roleIds.has(roleId)) for (const id of member.roleIds) ids.add(id);
    return ids;
  };
  /** what its holders gain or lose only together with another role; what either role does alone has its own line */
  const together = (roleId: string): Delta => {
    const sum: Delta = { gained: 0n, lost: 0n };
    if (roleId === before.guildId || !changed(roleId)) return sum;
    // lifting a deny opens what any other role gives, and a new deny closes it, whoever holds both. An allow beating
    // another role's deny matters only where someone holds both: ZARU's quarantine role denies View in every
    // channel and nobody keeps a role beside it, so making a channel private to Mods must not read as a grant
    const [was, is] = [old.get(roleId), now.get(roleId)];
    const lifted = (was?.deny ?? 0n) & ~(is?.deny ?? 0n);
    const closed = (is?.deny ?? 0n) & ~(was?.deny ?? 0n);
    /** bits this role's overwrite changed; the other role's own changes are reported with that role */
    const touched = lifted | closed | ((was?.allow ?? 0n) ^ (is?.allow ?? 0n));
    let beside: ReadonlySet<string> | null | undefined;
    const someoneHolds = (other: string) => {
      if (beside === undefined) beside = heldBeside(roleId);
      return beside === null || beside.has(other);
    };
    const [everyone, mine] = [own(before.guildId), own(roleId)];
    for (const other of people) {
      if (other === roleId) continue;
      const pair = delta(rolesPermissionsIn(before, [roleId, other], channelId), rolesPermissionsIn(after, [roleId, other], channelId));
      const theirs = own(other);
      const gained = pair.gained & touched & ~(everyone.gained | mine.gained | theirs.gained);
      const lost = pair.lost & touched & ~(everyone.lost | mine.lost | theirs.lost);
      const unsure = (gained & ~lifted) | (lost & ~closed);
      const all = unsure !== 0n && someoneHolds(other);
      sum.gained |= all ? gained : gained & lifted;
      sum.lost |= all ? lost : lost & closed;
    }
    return sum;
  };
  return { changed, everyoneChanged: changed(before.guildId), people, own, together };
}

// ───────────────────────────────────────────────────────────── holder counts

const COUNT_TTL_MS = 5 * 60_000;
const holderCounts = new Map<string, { at: number; counts: Map<string, number> }>();

/** refreshes the guild's role holder counts (guild.roles.fetchMemberCounts, cached five minutes); never throws */
export async function refreshRoleCounts(guild: Guild, now = Date.now()): Promise<void> {
  const cached = holderCounts.get(guild.id);
  if (cached && now - cached.at < COUNT_TTL_MS) return;
  try {
    const counts = await guild.roles.fetchMemberCounts();
    holderCounts.set(guild.id, { at: now, counts: new Map([...counts.entries()].map(([id, n]) => [id, Number(n)])) });
  } catch {
    // the cached members are the fallback
  }
}

function holders(guild: Guild, data: AccessData, roleId: string): number {
  if (roleId === data.guildId) return data.memberCount;
  const counted = holderCounts.get(guild.id)?.counts.get(roleId);
  if (counted !== undefined) return counted;
  let n = 0;
  for (const member of data.members.values()) if (member.roleIds.has(roleId)) n++;
  return n;
}

// ───────────────────────────────────────────────────────────── lines

type Subject = { type: "role" | "member"; id: string };
/** roles the change doesn't name that gain or lose the same share a line */
type Subjects = Subject | { type: "roles"; ids: string[] };

function who(data: AccessData, subject: Subjects): string {
  if (subject.type === "roles") return mentionList(subject.ids, "@&");
  if (subject.type === "member") return `<@${subject.id}>`;
  return subject.id === data.guildId ? "@everyone" : `<@&${subject.id}>`;
}

/** the permissions a line names, as `word` says them: every moderator power first, then the others as far as there is room */
function permList(bits: bigint, word: (key: PermissionKey) => string): string {
  const keys = permissionKeysOf(bits);
  const risky = keys.filter((key) => DANGEROUS_PERMS.includes(key));
  const shown = [...risky, ...keys.filter((key) => !risky.includes(key))].slice(0, Math.max(MAX_NAMED, risky.length));
  const more = keys.length - shown.length;
  return `${shown.map(word).join(", ")}${more ? ` (and ${more} more)` : ""}`;
}

function mentionList(ids: string[], sigil: "#" | "@&"): string {
  const shown = ids.slice(0, 3).map((id) => `<${sigil}${id}>`);
  const text = shown.length <= 1 ? (shown[0] ?? "") : `${shown.slice(0, -1).join(", ")} and ${shown[shown.length - 1]}`;
  return ids.length > 3 ? `${text} (and ${ids.length - 3} more)` : text;
}

function lineFor(data: AccessData, subject: Subjects, gained: boolean, bits: bigint, channels: string[] | null): string {
  const where = channels ? `in ${mentionList(channels, "#")}` : "server-wide";
  // Administrator is every permission everywhere, whatever else is listed
  const every = (bits & P.Administrator) !== 0n ? "every permission (Administrator)" : null;
  if (subject.type === "role" && subject.id === data.guildId) {
    const list = every ? `use ${every}` : permList(bits, (key) => (key === "ViewChannel" ? "see" : permissionWord(key).toLowerCase()));
    return `@everyone can ${gained ? "now" : "no longer"} ${list} ${where}`;
  }
  return `${who(data, subject)} ${gained ? "gain" : "lose"} ${every ?? permList(bits, (key) => (key === "ViewChannel" ? "View" : permissionWord(key)))} ${where}`;
}

/** a line that tells of access gained (the card's grants); "held by about N members" and loss lines are not */
export function isGainLine(line: string): boolean {
  return / gain /.test(line) || /^@everyone can now /.test(line) || /^I couldn't work out/.test(line);
}

// ───────────────────────────────────────────────────────────── the diff

/** applies the change to copies of the roles and overwrites and runs Discord's permission math before and after, with no API calls; anything it can't evaluate counts as a grant */
export function accessDiff(guild: Guild, change: AccessChange, rows: readonly PermissionRoleRow[]): AccessDiff {
  const target = change.kind === "role_permissions" ? `<@&${change.roleId}>` : change.kind === "member_roles" ? `<@${change.memberId}>` : `<#${change.channelId}>`;
  const unevaluable = (): AccessDiff => ({
    grants: true,
    lowers: false,
    raises: false,
    membersLosing: 0,
    gains: "unknown",
    lines: [`I couldn't work out who gains or loses access through ${target}, so this counts as a grant.`],
  });
  try {
    const before = accessDataOf(guild, rows);
    const after = applyChange(before, change);

    // who and where to compare
    const subjects: Subject[] = [];
    let channelIds: Array<string | null>;
    let roles: ReturnType<typeof roleChanges> | null = null;
    /** where a change to one channel's overwrites shows: there, and in the channels that follow it */
    let places: string[] = [];
    if (change.kind === "overwrites" || change.kind === "sync") {
      channelIds = [change.channelId];
      const following = [...before.channels.values()].filter((c) => c.follows && c.parentId === change.channelId).map((c) => c.id);
      places = [change.channelId, ...following.sort((a, b) => (a.length - b.length) || (a < b ? -1 : 1))];
      roles = roleChanges(before, after, change.channelId);
      const ids = new Map<string, "role" | "member">([[before.guildId, "role"]]);
      for (const data of [before, after]) for (const ow of host(data, change.channelId).overwrites.values()) ids.set(ow.id, ow.type);
      for (const [id, type] of ids) subjects.push({ type, id });
    } else {
      channelIds = [null, ...[...before.channels.values()].filter((c) => !c.thread).sort((a, b) => a.position - b.position || (a.id < b.id ? -1 : 1)).map((c) => c.id)];
      subjects.push(change.kind === "role_permissions" ? { type: "role", id: change.roleId } : { type: "member", id: change.memberId });
    }
    subjects.sort((a, b) => {
      const rank = (s: Subject) => (s.type === "role" && s.id === before.guildId ? 0 : s.type === "role" ? 1 : 2);
      return rank(a) - rank(b) || (before.roles.get(b.id)?.position ?? 0) - (before.roles.get(a.id)?.position ?? 0) || (a.id < b.id ? -1 : 1);
    });

    const result: AccessDiff = { grants: false, lowers: false, raises: false, membersLosing: 0, gains: "", lines: [] };
    // gains first, and among them moderator powers and sight of staff-only channels: what the lines have no room for is
    // never the more important part
    const gainLines: Array<{ text: string; first: boolean }> = [];
    const lossLines: string[] = [];
    const extra: string[] = [];
    let anyGain = false;
    let anyLoss = false;
    let memberLoss = false;
    const staffCache = new Map<string, boolean>();
    const isStaffOnly = (id: string) => {
      if (!staffCache.has(id)) staffCache.set(id, staffOnly(before, id));
      return staffCache.get(id)!;
    };
    const sees = (bits: bigint) => (bits & P.ViewChannel) !== 0n;
    const gainEntries = new Set<string>();
    /** the flags one subject's change sets; `holds`: what they can do there after it */
    const note = (subject: Subject, channelId: string | null, { gained, lost }: Delta, holds = 0n) => {
      if (gained) {
        anyGain = true;
        for (const place of channelId === null ? ["server"] : roles ? places : [channelId]) gainEntries.add(`${subject.id} ${place} ${gained}`);
        if (subject.type === "role") result.lowers = true;
        if ((gained & DANGER_BITS) !== 0n) result.grants = true;
        if (channelId !== null && sees(gained)) {
          // without View Channel none of their powers worked there; Manage Threads opens its private threads too
          if (roles || isStaffOnly(channelId) || (holds & CHANNEL_POWERS) !== 0n) result.grants = true;
        }
      }
      if (lost) {
        anyLoss = true;
        if (subject.type === "member") memberLoss = true;
      }
    };
    /** one gain on the card; the staff-only channels of its list come first */
    const gainLine = (subject: Subjects, bits: bigint, channels: string[] | null, suffix = "") => {
      const staff = channels && sees(bits) ? channels.filter(isStaffOnly) : [];
      const list = channels && [...staff, ...channels.filter((id) => !staff.includes(id))];
      gainLines.push({ text: `${lineFor(before, subject, true, bits, list)}${suffix}`, first: staff.length > 0 || (bits & DANGER_BITS) !== 0n });
    };
    const loses = (roleId: string) => {
      result.membersLosing += holders(guild, before, roleId);
    };

    for (const subject of subjects) {
      // an overwrite left behind by a deleted role affects nobody
      if (subject.type === "role" && !before.roles.has(subject.id)) continue;
      // a member's own overwrite that stays as it is: what happens to them happens through their roles
      if (roles && subject.type === "member" && !roles.changed(subject.id)) continue;
      const isEveryone = subject.type === "role" && subject.id === before.guildId;
      const perms = (data: AccessData, channelId: string | null) =>
        subject.type === "role" ? rolePermissionsIn(data, subject.id, channelId) : memberPermissionsIn(data, subject.id, channelId);
      const gains = new Map<string, { bits: bigint; channels: string[] }>();
      const losses = new Map<string, { bits: bigint; channels: string[] }>();
      const group = (into: typeof gains, bits: bigint, channelId: string) => {
        const entry = into.get(bits.toString()) ?? { bits, channels: [] };
        entry.channels.push(channelId);
        into.set(bits.toString(), entry);
      };
      let serverGain = 0n;
      let serverLoss = 0n;
      let lost = false;
      let evaluated = true;
      for (const channelId of channelIds) {
        let d: Delta;
        let holds: bigint;
        try {
          holds = perms(after, channelId);
          d = delta(perms(before, channelId), holds);
        } catch (err) {
          if (!(err instanceof Unevaluable)) throw err;
          evaluated = false;
          break;
        }
        note(subject, channelId, d, holds);
        // "@everyone can now see it" already says so for every role
        const said = roles && subject.type === "role" && !isEveryone ? roles.own(before.guildId) : { gained: 0n, lost: 0n };
        const [gained, removed] = [d.gained & ~said.gained, d.lost & ~said.lost];
        if (removed) lost = true;
        if (channelId === null) {
          serverGain |= gained;
          serverLoss |= removed;
        } else {
          if (gained) group(gains, gained, channelId);
          if (removed) group(losses, removed, channelId);
        }
      }
      if (!evaluated) {
        // this subject can't be judged: treat it as gaining
        result.grants = true;
        anyGain = true;
        gainEntries.add(`${subject.id} unknown`);
        gainLines.push({ text: `I couldn't work out what ${who(before, subject)} gains or loses, so this counts as a grant.`, first: true });
        continue;
      }
      if (serverGain) gainLine(subject, serverGain, null);
      for (const entry of gains.values()) gainLine(subject, entry.bits, roles ? places : entry.channels);
      if (serverLoss) lossLines.push(lineFor(before, subject, false, serverLoss, null));
      for (const entry of losses.values()) lossLines.push(lineFor(before, subject, false, entry.bits, roles ? places : entry.channels));

      if (roles && subject.type === "role") {
        const d = roles.together(subject.id);
        note(subject, channelIds[0]!, d);
        if (d.gained) gainLine(subject, d.gained, places, " (with their other roles)");
        if (d.lost) lossLines.push(`${lineFor(before, subject, false, d.lost, places)} (with their other roles)`);
        if (d.lost) lost = true;
      }
      if (lost && subject.type === "member") result.membersLosing += 1;
      else if (lost) loses(subject.id);

      if (isEveryone && roles?.everyoneChanged) {
        // the roles the change doesn't name, right after @everyone: lowest first, where the roles most people hold sit
        const named = new Set(subjects.map((s) => s.id));
        const same = { gained: new Map<string, string[]>(), lost: new Map<string, string[]>() };
        const others = roles.people.filter((id) => !named.has(id)).sort((a, b) => before.roles.get(a)!.position - before.roles.get(b)!.position || (a < b ? -1 : 1));
        const said = roles.own(before.guildId);
        for (const id of others) {
          const d = roles.own(id);
          note({ type: "role", id }, channelIds[0]!, d);
          for (const side of ["gained", "lost"] as const) {
            const bits = (d[side] & ~said[side]).toString();
            if (bits !== "0") same[side].set(bits, [...(same[side].get(bits) ?? []), id]);
          }
          if (d.lost & ~said.lost) loses(id);
        }
        for (const [bits, ids] of same.gained) gainLine({ type: "roles", ids }, BigInt(bits), places);
        for (const [bits, ids] of same.lost) lossLines.push(lineFor(before, { type: "roles", ids }, false, BigInt(bits), places));
      }
      if (change.kind === "role_permissions" && subject.type === "role" && (lost || gains.size || serverGain)) {
        const n = holders(guild, before, subject.id);
        extra.push(`held by about ${n} member${n === 1 ? "" : "s"}`);
      }
    }
    // a role may open more in the channels Discord hides from ZARU, and nobody else would say so
    const hidden = (change.kind === "member_roles" && change.add.length) || (change.kind === "role_permissions" && anyGain) ? hiddenChannels(guild) : 0;
    if (hidden) gainEntries.add(`hidden ${hidden}`);
    if (hidden) extra.push(`ZARU can't see ${hidden} channel${hidden === 1 ? "" : "s"} here, so what this opens there isn't listed`);
    // people hold several of these roles: never more than the whole server
    result.membersLosing = Math.min(result.membersLosing, Math.max(before.memberCount, before.members.size));
    // taking a permission from a role protects nothing by itself; from @everyone it does
    const protects = change.kind !== "role_permissions" || change.roleId === before.guildId;
    result.raises = !anyGain && anyLoss && !memberLoss && protects;
    if (gainEntries.size) result.gains = createHash("sha256").update([...gainEntries].sort().join("\n")).digest("hex").slice(0, 16);
    const all = [...[...gainLines].sort((a, b) => Number(b.first) - Number(a.first)).map((line) => line.text), ...lossLines];
    const room = MAX_LINES - extra.length;
    result.lines = [...(all.length > room ? [...all.slice(0, room - 1), `(and ${all.length - room + 1} more changes)`] : all), ...extra];
    return result;
  } catch {
    return unevaluable();
  }
}
