// What the member, channel and role tools share (design.md §2.3, §2.4): the asker's reason, velocity charges, the
// log-channel refusal, the bridge to today's executors, exact overwrite writes and the checks every Undo starts with.
import { createHash } from "node:crypto";
import { OverwriteType, PermissionFlagsBits, type GuildBasedChannel, type GuildMember, type NonThreadGuildBasedChannel, type Role } from "discord.js";
import { and, eq } from "drizzle-orm";
import type { ZodType } from "zod";
import { tickets } from "@knox/db";
import { hasMinRank } from "@knox/shared";
import { guessRankFromRoleName } from "../../../../permissions/resolve.js";
import type { PermissionRoleRow } from "../../../../types.js";
import type { Action } from "../../../assistant/actions.js";
import { runLegacyAction } from "../../../assistant/execute.js";
import { quarantineRoleOf } from "../../../role-guard.js";
import { accessDataOf, memberPermissionsIn, rolesPermissionsIn, type AccessData, type AccessEdit } from "../../access-diff.js";
import { ToolRefusal } from "../../errors.js";
import { DANGEROUS_PERMS, contextConfig, grantsDanger } from "../../gate.js";
import { onList, policyFor } from "../../governance/policy-cache.js";
import { bitsOf } from "../../perm-words.js";
import { logChannelReached } from "../../policy.js";
import { discordCode, isFresh, resolveRole } from "../../resolve.js";
import { cut, label, oneLine } from "../../sanitize.js";
import { restoreOverwrites, snapshotOverwrites, type OverwriteSnapshot } from "../../undo-kit.js";
import type { ActionRow, AgentMode, JsonValue, PermissionKey, ToolContext, VelocityCharge, VelocityKind } from "../../types.js";

export const MODES: readonly AgentMode[] = ["agent"];
const REASON_MAX = 400;

export const MEMBER_REF = "A mention like <@123>, a user id, or the exact username or display name";
export const ROLE_REF = "A mention like <@&123>, a role id, or the exact role name";
export const CHANNEL_REF = 'A mention like <#123>, a channel id, the exact name, or "here"';
/** a reason parameter; `where`: the places that will show it */
export const reasonRef = (where = ""): string => `The asker's own reason${where ? ` for ${where}` : ""}, short; empty string if they gave none, never your guess`;
export const REASON_REF = reasonRef("the audit log");

export const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? "" : "s"}`;
export const stamp = (at: number | Date, style: "f" | "R" = "f"): string => `<t:${Math.floor(new Date(at).getTime() / 1000)}:${style}>`;
export const joinAnd = (list: readonly string[]): string => (list.length <= 1 ? (list[0] ?? "") : `${list.slice(0, -1).join(", ")} and ${list[list.length - 1]}`);
/** "<@&1>, <@&2> and 3 more" */
export function mentions(ids: readonly string[], sigil: "@" | "@&" | "#", max = 5): string {
  const shown = ids.slice(0, max).map((id) => `<${sigil}${id}>`);
  return ids.length > max ? `${shown.join(", ")} and ${ids.length - max} more` : joinAnd(shown);
}

export const isServerOwner = (ctx: ToolContext): boolean => ctx.member.id === ctx.guild.ownerId;
export const rowsOf = (ctx: ToolContext): readonly PermissionRoleRow[] => contextConfig(ctx)?.rows ?? [];

// ───────────────────────────────────────────────────────────── reasons, velocity, executors

/** the asker's reason on one line, its links not clickable (it goes to the member as a DM); "" when none was given */
export const cleanReason = (raw: string): string => oneLine(raw, REASON_MAX).replace(/:\/\//g, ":⁄⁄");
/** what the case and the DM say, as today's commands do when no reason was given */
export const caseReason = (ctx: ToolContext, reason: string): string => reason || `asked by ${ctx.member.user.tag}`;
/** the step line with its reason, so the person approving reads what the case and the DM will say */
export const withReason = (summary: string, reason: string): string => (reason ? `${summary} (reason: ${cut(reason, REASON_MAX)})` : summary);
/** a case on the card: what a lowering lifts. The reason is staff text, for people only */
export const caseLine = (caseNumber: number, reason: string | null | undefined): string => `🧾 case #${caseNumber}${reason ? `: ${label(reason, 200)}` : ""}`;

export function charge(kind: VelocityKind, who: GuildMember | { createdAt: Date } | null = null): VelocityCharge {
  const fresh = who !== null && isFresh(who);
  return { kind, established: fresh ? 0 : 1, fresh: fresh ? 1 : 0 };
}

/** today's executor for one action, with the agent's audit tag; its line may hold names, so it is for people only */
export async function legacy(ctx: ToolContext, action: Action, reason?: string): Promise<{ line: string; createdId: string | null }> {
  const { line, created } = await runLegacyAction(ctx.client, ctx.guild, ctx.member, ctx.channel, action, {
    tag: ctx.auditReason,
    reason,
    askedAt: ctx.askedAt,
    signal: ctx.signal,
  });
  return { line, createdId: created[0]?.id ?? null };
}

/** the case number today's executors put in their line, or null when the case couldn't be written */
export function caseNumberIn(line: string): number | null {
  const found = /case #(\d+)/.exec(line);
  return found ? Number(found[1]) : null;
}
export const caseNote = (n: number | null): string => (n === null ? "" : ` (case #${n})`);

// ───────────────────────────────────────────────────────────── channels ZARU logs to

/** no AI tool deletes, purges, locks, syncs or edits the overwrites of a channel ZARU logs to, whoever asks (RA4) */
export function refuseLogChannel(ctx: ToolContext, channel: GuildBasedChannel): void {
  const hit = logChannelReached(channel, ctx.settings);
  if (!hit) return;
  const what = hit === channel.id ? `<#${hit}> is a channel ZARU logs to` : `that would change <#${hit}>, a channel ZARU logs to`;
  throw new ToolRefusal("protected", `${what[0]!.toUpperCase()}${what.slice(1)}, so the AI leaves it alone. Point that log somewhere else first.`);
}

/** a channel that is AI-free only through its category stays with one that is; `to`: null for the top level or a new category */
export function refuseLeavingAiFree(ctx: ToolContext, channel: GuildBasedChannel, to: string | null, verb: "archive" | "move"): void {
  const governance = contextConfig(ctx)?.governance;
  const free = governance ? policyFor(ctx.guild, governance).aiFreeChannelIds : [];
  if (free.includes(channel.id) || (to !== null && free.includes(to)) || !onList(free, ctx.guild, channel.id)) return;
  throw new ToolRefusal("protected", `ZARU's AI stays out of <#${channel.id}> because of its category. Add the channel itself in \`/ai channels\` first, then ${verb} it.`);
}

/** an open ticket is closed with its own command, which writes the transcript and tells the opener */
export async function refuseOpenTicket(ctx: ToolContext, channel: GuildBasedChannel): Promise<void> {
  const where = and(eq(tickets.guildId, ctx.guild.id), eq(tickets.channelId, channel.id), eq(tickets.open, true));
  const [open] = await ctx.client.db
    .select({ id: tickets.id })
    .from(tickets)
    .where(where)
    .limit(1)
    .catch((err: unknown) => {
      ctx.log.warn({ err, channelId: channel.id }, "could not look up a ticket");
      throw new ToolRefusal("protected", `I couldn't check whether <#${channel.id}> is an open ticket; try again in a moment.`);
    });
  if (open) throw new ToolRefusal("protected", `<#${channel.id}> is an open ticket; close it with /ticket close first.`);
}

export type AreaChannel = NonThreadGuildBasedChannel;
export const isVoice = (channel: GuildBasedChannel): boolean => channel.isVoiceBased();

/** changes to a category reach every channel in it that follows its permissions */
export function followersWarning(channel: AreaChannel): string[] {
  if (!("children" in channel)) return [];
  const n = channel.children.cache.filter((child) => child.permissionsLocked).size;
  return n ? [`ℹ️ ${plural(n, "channel")} in it follow${n === 1 ? "s" : ""} its permissions and change${n === 1 ? "s" : ""} too`] : [];
}

// ───────────────────────────────────────────────────────────── overwrites

export type PermissionEdit = Partial<Record<PermissionKey, boolean | null>>;
type Entry = { id: string; type: "role" | "member"; allow: string; deny: string };

/** one overwrite as it will be once these permissions are allowed (true), denied (false) or left to the role (null) */
export function editedEntry(channel: AreaChannel, id: string, type: "role" | "member", edit: PermissionEdit): Entry {
  const now = channel.permissionOverwrites.cache.get(id);
  let allow = now?.allow.bitfield ?? 0n;
  let deny = now?.deny.bitfield ?? 0n;
  for (const [key, value] of Object.entries(edit) as Array<[PermissionKey, boolean | null]>) {
    const bit = PermissionFlagsBits[key];
    allow = value === true ? allow | bit : allow & ~bit;
    deny = value === false ? deny | bit : deny & ~bit;
  }
  return { id, type, allow: allow.toString(), deny: deny.toString() };
}

/** an entry that allows and denies nothing is written as no entry at all */
export const settled = (entry: Entry): OverwriteSnapshot => (entry.allow === "0" && entry.deny === "0" ? { id: entry.id, type: entry.type, absent: true } : entry);
export const asEdit = (entry: OverwriteSnapshot): AccessEdit => ("absent" in entry ? { id: entry.id, type: entry.type, remove: true } : entry);

export function sameEntry(a: OverwriteSnapshot, b: OverwriteSnapshot): boolean {
  const empty = (s: OverwriteSnapshot) => "absent" in s || (s.allow === "0" && s.deny === "0");
  if (empty(a) || empty(b)) return empty(a) && empty(b);
  return !("absent" in a) && !("absent" in b) && a.allow === b.allow && a.deny === b.deny;
}
export function stillAs(channel: AreaChannel, entries: readonly OverwriteSnapshot[]): boolean {
  const live = snapshotOverwrites(channel, entries.map((e) => e.id));
  return entries.every((entry, i) => sameEntry(entry, live[i]!));
}

/** waits (briefly) until the gateway has brought ZARU's own change back into the cache, so the next step on the same thing starts from it */
export async function untilSeen(seen: () => boolean, ms = 2_000): Promise<void> {
  for (const end = Date.now() + ms; !seen() && Date.now() < end; ) await new Promise((resolve) => setTimeout(resolve, 50));
}

/** the Quarantined role opens nothing, or a quarantine stops working */
export function refuseOpeningQuarantine(ctx: ToolContext, roleId: string): void {
  if (quarantineRoleOf(ctx.guild.id) === roleId) throw new ToolRefusal("protected", "That's the Quarantined role: it gives nothing, or quarantine stops working.");
}

/** what an entry gives compared with the live one: the permissions it newly allows, and the denies it lifts */
export function given(channel: AreaChannel, entry: OverwriteSnapshot): { allowed: bigint; lifted: bigint } {
  const live = channel.permissionOverwrites.cache.get(entry.id);
  const [allow, deny] = "absent" in entry ? [0n, 0n] : [BigInt(entry.allow), BigInt(entry.deny)];
  return { allowed: allow & ~(live?.allow.bitfield ?? 0n), lifted: (live?.deny.bitfield ?? 0n) & ~deny };
}

/** the same entry in a copy of the server's permissions, as Discord would have it after the write */
function applyEntry(data: AccessData, channelId: string, entry: OverwriteSnapshot): void {
  const { overwrites } = data.channels.get(channelId)!;
  if ("absent" in entry) overwrites.delete(entry.id);
  else overwrites.set(entry.id, { id: entry.id, type: entry.type, allow: BigInt(entry.allow), deny: BigInt(entry.deny) });
}
function dataAfter(ctx: ToolContext, channel: AreaChannel, entries: readonly OverwriteSnapshot[]): AccessData {
  const data = accessDataOf(ctx.guild, rowsOf(ctx));
  for (const entry of entries) applyEntry(data, channel.id, entry);
  return data;
}

/** what ZARU needs in a channel for the next overwrite write there */
const TO_WRITE = PermissionFlagsBits.ViewChannel | PermissionFlagsBits.ManageRoles;
/** in a voice or stage channel nothing else works without Connect */
const toWriteIn = (channel: AreaChannel): bigint => (channel.isVoiceBased() ? TO_WRITE | PermissionFlagsBits.Connect : TO_WRITE);

/**
 * The order these entries are written in. Each is a request of its own, and Discord refuses the next one once ZARU
 * can't see the channel or manage its permissions, so ZARU must still be able to after every one. ZARU's own entry waits
 * for the end: it is often what keeps ZARU in. A set no order can finish, or one that leaves ZARU out, is refused before
 * anything is written.
 */
export function inSafeOrder(ctx: ToolContext, channel: AreaChannel, entries: readonly OverwriteSnapshot[]): OverwriteSnapshot[] {
  const left = [...entries].sort((a, b) => Number(a.id === ctx.me.id) - Number(b.id === ctx.me.id));
  const data = accessDataOf(ctx.guild, rowsOf(ctx));
  const { overwrites } = data.channels.get(channel.id)!;
  const needs = toWriteIn(channel);
  const canGoOn = (entry: OverwriteSnapshot): boolean => {
    const was = overwrites.get(entry.id);
    applyEntry(data, channel.id, entry);
    const can = (memberPermissionsIn(data, ctx.me.id, channel.id) & needs) === needs;
    if (was) overwrites.set(entry.id, was);
    else overwrites.delete(entry.id);
    return can;
  };
  const ordered: OverwriteSnapshot[] = [];
  while (left.length) {
    const next = left.findIndex(canGoOn);
    if (next < 0) throw new ToolRefusal("bot_permission", `ZARU would lose its own access to <#${channel.id}> that way, so I left it alone. Give ZARU's role **View Channel**${channel.isVoiceBased() ? ", **Connect**" : ""} and **Manage Roles** there first.`);
    const entry = left.splice(next, 1)[0]!;
    applyEntry(data, channel.id, entry);
    ordered.push(entry);
  }
  return ordered;
}

/**
 * Reads the channel from Discord again right before a write. The step was worked out from the overwrites ZARU knew; when
 * someone just changed one of these (or any, without ids), it says so before anything is written.
 */
export async function requireUnchanged(ctx: ToolContext, channel: AreaChannel, ids?: readonly string[]): Promise<void> {
  const known = snapshotOverwrites(channel, ids);
  // the answer brings this same channel in ZARU's own list up to date
  await ctx.guild.channels.fetch(channel.id, { force: true });
  const more = !ids && channel.permissionOverwrites.cache.some((ow) => !known.some((e) => e.id === ow.id));
  if (more || !stillAs(channel, known)) throw new ToolRefusal("drift", `The permissions of <#${channel.id}> changed just now, so I left them alone; ask again to do it with what they are now.`);
}

/** writes these entries exactly, in an order ZARU can finish, unless one of them changed just now */
export async function writeEntries(ctx: ToolContext, channel: AreaChannel, entries: readonly OverwriteSnapshot[], reason: string): Promise<void> {
  await requireUnchanged(ctx, channel, entries.map((e) => e.id));
  const ordered = inSafeOrder(ctx, channel, entries);
  await restoreOverwrites(channel, ordered, snapshotOverwrites(channel, ordered.map((e) => e.id)), reason);
  await untilSeen(() => stillAs(channel, entries));
}

/** what ZARU needs to keep in a channel it changes, or it couldn't put the change back */
const KEEP: readonly PermissionKey[] = ["ViewChannel", "SendMessages", "Connect", "ManageChannels", "ManageRoles", "ManageMessages"];

/** a member's permissions in the channel once these entries are written */
export function permissionsAfter(ctx: ToolContext, channel: AreaChannel, entries: readonly OverwriteSnapshot[], memberId: string): bigint {
  return memberPermissionsIn(dataAfter(ctx, channel, entries), memberId, channel.id);
}

/** the permissions ZARU has in the channel now and would lose through these entries */
export function zaruLoses(ctx: ToolContext, channel: AreaChannel, entries: readonly OverwriteSnapshot[]): PermissionKey[] {
  const now = channel.permissionsFor(ctx.me);
  const after = permissionsAfter(ctx, channel, entries, ctx.me.id);
  return KEEP.filter((key) => now?.has(PermissionFlagsBits[key]) && (after & PermissionFlagsBits[key]) === 0n);
}

/** the overwrite that lets ZARU keep what the change would take from it, as today's private channels do; none when it loses nothing */
export function keepZaruIn(ctx: ToolContext, channel: AreaChannel, entries: readonly OverwriteSnapshot[]): OverwriteSnapshot[] {
  const lost = zaruLoses(ctx, channel, entries);
  if (!lost.length) return [];
  // Manage Permissions can only be given to someone who already has it as their own overwrite, so it isn't tried
  const keep = lost.filter((key) => key !== "ManageRoles");
  return keep.length ? [editedEntry(channel, ctx.me.id, "member", Object.fromEntries(keep.map((key) => [key, true])) as PermissionEdit)] : [];
}

const DANGER_BITS = bitsOf(DANGEROUS_PERMS);

/** what lifting this entry's denies gives people back, through their other roles or @everyone; everything when it can't be worked out */
function regained(before: AccessData, after: AccessData, channelId: string, entry: OverwriteSnapshot): bigint {
  // a role that is gone has nobody in it
  if (entry.type === "role" && !before.roles.has(entry.id)) return 0n;
  try {
    if (entry.type === "member") return memberPermissionsIn(after, entry.id, channelId) & ~memberPermissionsIn(before, entry.id, channelId);
    const others = [...before.roles.values()].filter((role) => !role.botRole).map((role) => role.id);
    return others.reduce((sum, other) => sum | (rolesPermissionsIn(after, [entry.id, other], channelId) & ~rolesPermissionsIn(before, [entry.id, other], channelId)), 0n);
  } catch {
    return DANGER_BITS;
  }
}

/** the dangerous permissions these entries give: newly allowed, or no longer denied to someone who has them otherwise */
export function dangerComingBack(ctx: ToolContext, channel: AreaChannel, entries: readonly OverwriteSnapshot[]): PermissionKey[] {
  const gives = entries.map((entry) => ({ entry, ...given(channel, entry) }));
  let gained = gives.reduce((sum, { allowed }) => sum | (allowed & DANGER_BITS), 0n);
  const lifting = gives.filter(({ lifted }) => (lifted & DANGER_BITS) !== 0n);
  if (lifting.length) {
    const [before, after] = [accessDataOf(ctx.guild, rowsOf(ctx)), dataAfter(ctx, channel, entries)];
    for (const { entry, lifted } of lifting) gained |= lifted & DANGER_BITS & regained(before, after, channel.id, entry);
  }
  return grantsDanger(gained);
}

/** what a step gives, all of it, as one short text for `StepEffect.gains`; "" for nothing */
export const fingerprint = (parts: readonly string[]): string => (parts.length ? createHash("sha256").update(parts.join("|")).digest("hex").slice(0, 16) : "");

// ───────────────────────────────────────────────────────────── roles

/** whether a role carries a dangerous permission, server-wide or through a channel's overwrite */
export function roleCarriesDanger(role: Role): boolean {
  if (grantsDanger(role.permissions.bitfield).length) return true;
  return role.guild.channels.cache.some((channel) => !channel.isThread() && ((channel.permissionOverwrites.cache.get(role.id)?.allow.bitfield ?? 0n) & DANGER_BITS) !== 0n);
}

/** the server has told ZARU which roles are staff; without that, commands guess from role names */
export const hasStaffMapping = (ctx: ToolContext): boolean => rowsOf(ctx).some((row) => row.rank === "admin" || row.rank === "mod" || row.rank === "owner");
/** while no staff role is mapped, commands take a role's rank from its name, so the name alone gives power */
export function staffLike(ctx: ToolContext, name: string): "admin" | "mod" | null {
  if (hasStaffMapping(ctx)) return null;
  const rank = guessRankFromRoleName(name);
  return rank === "admin" || rank === "mod" ? rank : null;
}
export const staffLikeWarning = (rank: string): string => `This server hasn't told ZARU which roles are staff, so commands treat a role with this name as ${rank === "admin" ? "an admin" : "a mod"} role.`;
export const mappedRank = (ctx: ToolContext, roleId: string): string | null => rowsOf(ctx).find((row) => row.roleId === roleId)?.rank ?? null;
export const isProtectedRole = (ctx: ToolContext, roleId: string): boolean => ctx.settings.features.protectedRoleIds.includes(roleId);

/** a role by reference, or its name when an earlier step on the same card creates it */
export function roleOrPending(ctx: ToolContext, ref: string): Role | { pending: string } {
  try {
    return resolveRole(ctx, ref);
  } catch (err) {
    const name = ref.trim().replace(/^@/, "");
    if (err instanceof ToolRefusal && err.code === "not_found" && ctx.created.get("role", name) === "pending") return { pending: name };
    throw err;
  }
}

// ───────────────────────────────────────────────────────────── undo

/** the data an Undo stored, read back; a shape this version doesn't know is refused, never guessed at */
export function undoData<T>(schema: ZodType<T>, data: JsonValue): T {
  const parsed = schema.safeParse(data);
  if (!parsed.success) throw new ToolRefusal("drift", "I can't read what that step recorded, so I won't undo it.");
  return parsed.data;
}

/** the ledger row being undone */
export async function undoneRow(ctx: ToolContext): Promise<ActionRow> {
  const row = ctx.undoOf === null ? null : await ctx.store.actions.get(ctx.guild.id, ctx.undoOf).catch(() => null);
  if (!row) throw new ToolRefusal("drift", "I can't check what changed since, so I won't undo it right now.");
  return row;
}

/** the member as Discord has them now, or null when they left; any other answer refuses */
export async function freshMember(ctx: ToolContext, id: string): Promise<GuildMember | null> {
  try {
    return await ctx.guild.members.fetch({ user: id, force: true });
  } catch (err) {
    if (discordCode(err) === 10007) return null;
    throw new ToolRefusal("not_found", `I couldn't check <@${id}> with Discord right now; try again in a moment.`);
  }
}
export async function memberStillHere(ctx: ToolContext, id: string): Promise<GuildMember> {
  const member = await freshMember(ctx, id);
  if (!member) throw new ToolRefusal("drift", `<@${id}> has left the server since.`);
  return member;
}

export function channelStillHere(ctx: ToolContext, id: string): GuildBasedChannel {
  const channel = ctx.guild.channels.cache.get(id);
  if (!channel) throw new ToolRefusal("drift", "That channel is gone.");
  return channel;
}
export function areaStillHere(ctx: ToolContext, id: string): AreaChannel {
  const channel = channelStillHere(ctx, id);
  if (channel.isThread()) throw new ToolRefusal("drift", "That isn't the channel it was.");
  return channel;
}
export function roleStillHere(ctx: ToolContext, id: string): Role {
  const role = ctx.guild.roles.cache.get(id);
  if (!role) throw new ToolRefusal("drift", "That role is gone.");
  return role;
}

export function requireAdmin(ctx: ToolContext, what: string): void {
  if (!hasMinRank(ctx.rank, "admin")) throw new ToolRefusal("rank", `Only admins can ${what} through ZARU.`);
}

export const overwriteKind = (type: OverwriteType): "role" | "member" => (type === OverwriteType.Member ? "member" : "role");
