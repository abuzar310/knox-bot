// Who gains or loses what (design.md §2.0 "Access lines", RA2). accessDiff copies the guild's roles and overwrites
// into plain data, applies the change to the copy, and runs Discord's permission algorithm before and after, with
// no API calls. Its grants / lowers / raises fill a step's effect, and its lines go on the card. Anything it can't
// evaluate counts as a grant.
import { ChannelType, OverwriteType, PermissionFlagsBits, PermissionsBitField, type Guild } from "discord.js";
import type { PermissionRoleRow } from "../../types.js";
import { DANGEROUS_PERMS, MODERATION_POWERS } from "./gate.js";
import { bitsOf, permissionKeysOf, permissionWord } from "./perm-words.js";
import type { PermissionKey } from "./types.js";

const P = PermissionFlagsBits;
const ALL = PermissionsBitField.All;
const DANGER_BITS = bitsOf(DANGEROUS_PERMS);
const POWER_BITS = bitsOf(MODERATION_POWERS);
const MAX_LINES = 8;

/** bitfields as decimal strings, so prepared inputs can carry them as JSON */
export type AccessEdit = { id: string; type: "role" | "member"; allow: string; deny: string } | { id: string; type: "role" | "member"; remove: true };

export type AccessChange =
  | { kind: "overwrites"; channelId: string; edits: readonly AccessEdit[] }
  | { kind: "sync"; channelId: string }
  | { kind: "role_permissions"; roleId: string; permissions: string }
  | { kind: "member_roles"; memberId: string; add: readonly string[]; remove: readonly string[] };

export type AccessDiff = {
  /** a dangerous permission, or sight of a staff-only channel or private thread, gained by anyone; for overwrite edits and syncs, sight of any channel gained */
  grants: boolean;
  /** @everyone or a role gains a permission it lacked */
  lowers: boolean;
  /** only losses, and only for @everyone or roles */
  raises: boolean;
  /** members who lose something through this change (one member's overwrite, or the holders of a role losing permissions) */
  membersLosing: number;
  /** ≤ 8 code-built lines: "<@&1> gain View in <#2> and <#3> (and 2 more)", "@everyone can now send messages in <#4>", "held by about 214 members" */
  lines: string[];
};

// ───────────────────────────────────────────────────────────── plain data

type RoleData = { id: string; permissions: bigint; position: number; botRole: boolean; staff: boolean };
type OverwriteData = { id: string; type: "role" | "member"; allow: bigint; deny: bigint };
type ChannelData = { id: string; parentId: string | null; thread: boolean; privateThread: boolean; position: number; overwrites: Map<string, OverwriteData> };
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

/** Discord's math for a role alone (with @everyone), as discord.js's rolePermissions; null channel = server-wide */
export function rolePermissionsIn(data: AccessData, roleId: string, channelId: string | null): bigint {
  const role = data.roles.get(roleId);
  const everyone = data.roles.get(data.guildId);
  if (!role || !everyone) throw new Unevaluable(`role ${roleId} is not cached`);
  let bits = role.permissions | everyone.permissions;
  if ((bits & P.Administrator) === P.Administrator) return ALL;
  if (channelId === null) return bits;
  const channel = host(data, channelId);
  const everyoneOw = channel.overwrites.get(data.guildId);
  const roleOw = channel.overwrites.get(roleId);
  bits = (bits & ~(everyoneOw?.deny ?? 0n)) | (everyoneOw?.allow ?? 0n);
  bits = (bits & ~(roleOw?.deny ?? 0n)) | (roleOw?.allow ?? 0n);
  return bits;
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

function who(data: AccessData, subject: Subject): string {
  if (subject.type === "member") return `<@${subject.id}>`;
  return subject.id === data.guildId ? "@everyone" : `<@&${subject.id}>`;
}

function permList(bits: bigint): string {
  if ((bits & ALL) === ALL) return "every permission (Administrator)";
  const keys = permissionKeysOf(bits);
  const names = keys.slice(0, 4).map((key: PermissionKey) => (key === "ViewChannel" ? "View" : permissionWord(key)));
  return keys.length > 4 ? `${names.join(", ")} (and ${keys.length - 4} more)` : names.join(", ");
}

function channelList(ids: string[]): string {
  const shown = ids.slice(0, 3).map((id) => `<#${id}>`);
  const text = shown.length <= 1 ? (shown[0] ?? "") : `${shown.slice(0, -1).join(", ")} and ${shown[shown.length - 1]}`;
  return ids.length > 3 ? `${text} (and ${ids.length - 3} more)` : text;
}

function lineFor(data: AccessData, subject: Subject, gained: boolean, bits: bigint, channels: string[] | null): string {
  const where = channels ? `in ${channelList(channels)}` : "server-wide";
  if (subject.type === "role" && subject.id === data.guildId) {
    const words = permissionKeysOf(bits).map((key) => (key === "ViewChannel" ? "see" : permissionWord(key).toLowerCase()));
    const list = words.length > 4 ? `${words.slice(0, 4).join(", ")} (and ${words.length - 4} more)` : words.join(", ");
    return `@everyone can ${gained ? "now" : "no longer"} ${list} ${where}`;
  }
  return `${who(data, subject)} ${gained ? "gain" : "lose"} ${permList(bits)} ${where}`;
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
    lines: [`I couldn't work out who gains or loses access through ${target}, so this counts as a grant.`],
  });
  try {
    const before = accessDataOf(guild, rows);
    const after = applyChange(before, change);

    // who and where to compare
    const subjects: Subject[] = [];
    let channelIds: Array<string | null>;
    if (change.kind === "overwrites" || change.kind === "sync") {
      channelIds = [change.channelId];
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

    const result: AccessDiff = { grants: false, lowers: false, raises: false, membersLosing: 0, lines: [] };
    const lines: string[] = [];
    const extra: string[] = [];
    let anyGain = false;
    let anyLoss = false;
    let memberLoss = false;
    const staffCache = new Map<string, boolean>();
    const isStaffOnly = (id: string) => {
      if (!staffCache.has(id)) staffCache.set(id, staffOnly(before, id));
      return staffCache.get(id)!;
    };

    for (const subject of subjects) {
      // an overwrite left behind by a deleted role affects nobody
      if (subject.type === "role" && !before.roles.has(subject.id)) continue;
      const perms = (data: AccessData, channelId: string | null) =>
        subject.type === "role" ? rolePermissionsIn(data, subject.id, channelId) : memberPermissionsIn(data, subject.id, channelId);
      const gains = new Map<string, { bits: bigint; channels: string[] }>();
      const losses = new Map<string, { bits: bigint; channels: string[] }>();
      let serverGain = 0n;
      let serverLoss = 0n;
      let lost = false;
      let evaluated = true;
      for (const channelId of channelIds) {
        let was: bigint;
        let now: bigint;
        try {
          was = perms(before, channelId);
          now = perms(after, channelId);
        } catch (err) {
          if (!(err instanceof Unevaluable)) throw err;
          evaluated = false;
          break;
        }
        const gained = now & ~was;
        const removed = was & ~now;
        if (gained) {
          anyGain = true;
          if (subject.type === "role") result.lowers = true;
          if ((gained & DANGER_BITS) !== 0n) result.grants = true;
          if (channelId !== null && (gained & P.ViewChannel) !== 0n) {
            if (change.kind === "overwrites" || change.kind === "sync" || isStaffOnly(channelId)) result.grants = true;
          }
          if (channelId === null) serverGain |= gained;
          else {
            const key = gained.toString();
            const entry = gains.get(key) ?? { bits: gained, channels: [] };
            entry.channels.push(channelId);
            gains.set(key, entry);
          }
        }
        if (removed) {
          anyLoss = true;
          lost = true;
          if (subject.type === "member") memberLoss = true;
          if (channelId === null) serverLoss |= removed;
          else {
            const key = removed.toString();
            const entry = losses.get(key) ?? { bits: removed, channels: [] };
            entry.channels.push(channelId);
            losses.set(key, entry);
          }
        }
      }
      if (!evaluated) {
        // this subject can't be judged: treat it as gaining
        result.grants = true;
        anyGain = true;
        lines.push(`I couldn't work out what ${who(before, subject)} gains or loses, so this counts as a grant.`);
        continue;
      }
      if (serverGain) lines.push(lineFor(before, subject, true, serverGain, null));
      for (const entry of gains.values()) lines.push(lineFor(before, subject, true, entry.bits, entry.channels));
      if (serverLoss) lines.push(lineFor(before, subject, false, serverLoss, null));
      for (const entry of losses.values()) lines.push(lineFor(before, subject, false, entry.bits, entry.channels));
      if (lost) result.membersLosing += subject.type === "member" ? 1 : holders(guild, before, subject.id);
      if (change.kind === "role_permissions" && subject.type === "role" && (lost || gains.size || serverGain)) {
        const n = holders(guild, before, subject.id);
        extra.push(`held by about ${n} member${n === 1 ? "" : "s"}`);
      }
    }
    result.raises = !anyGain && anyLoss && !memberLoss;
    const all = [...lines, ...extra];
    result.lines = all.length > MAX_LINES ? [...all.slice(0, MAX_LINES - 1), `(and ${all.length - MAX_LINES + 1} more changes)`] : all;
    return result;
  } catch {
    return unevaluable();
  }
}
