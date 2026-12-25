// Who can see and use a channel (design.md §2.4): lock, overwrites, private channels, following the category. Each
// step works out what changes for whom before it runs (accessDiff), closing runs at once, opening waits for a card
// unless it puts back exactly what ZARU or /lock recorded, and nothing here touches a channel ZARU logs to.
import { OverwriteType, PermissionFlagsBits, Role, type GuildBasedChannel, type GuildMember, type AnyThreadChannel } from "discord.js";
import { z } from "zod";
import { LOCK_PERMISSIONS, lockEdit, lockRecordPlan, overwriteState, unlockEdit, type OverwriteState } from "../../../../modules/moderation/lib/lock-kit.js";
import { findChannelLock, forgetChannelLock, rememberChannelLock } from "../../../../modules/moderation/lib/lockdown.js";
import { accessDiff, refreshRoleCounts, type AccessDiff } from "../../access-diff.js";
import { auditReason } from "../../audit.js";
import { isQuarantined } from "../../../role-guard.js";
import { ToolRefusal } from "../../errors.js";
import { commandFamily, dragAboveLine, isStaffRole, requireChannelPerms, requireHoldsPerms, requireMemberTarget, requireRoleInReach, selfRolePanelRoleIds } from "../../gate.js";
import { parsePermissionWords, permissionWord } from "../../perm-words.js";
import { stepEffect } from "../../policy.js";
import { p, toolSchema } from "../../registry.js";
import { channelKind, requireSeen, resolveChannel, resolveMember, resolveRole, targetOf } from "../../resolve.js";
import { label } from "../../sanitize.js";
import { requireNoNewerAction, restoreOverwrites, snapshotOverwrites, type OverwriteSnapshot } from "../../undo-kit.js";
import type { ActionRow, AgentTool, JsonValue, PermissionKey, Prepared, StepEffect, ToolContext, ToolOutcome, UndoPlan } from "../../types.js";
import {
  CHANNEL_REF,
  MODES,
  REASON_REF,
  areaStillHere,
  asEdit,
  channelStillHere,
  charge,
  cleanReason,
  dangerComingBack,
  editedEntry,
  followersWarning,
  given,
  inSafeOrder,
  isServerOwner,
  isVoice,
  joinAnd,
  keepZaruIn,
  legacy,
  mentions,
  permissionsAfter,
  plural,
  refuseLogChannel,
  refuseOpenTicket,
  refuseOpeningQuarantine,
  requireAdmin,
  requireUnchanged,
  rowsOf,
  sameEntry,
  settled,
  stillAs,
  undoData,
  undoneRow,
  untilSeen,
  withReason,
  writeEntries,
  zaruLoses,
  type AreaChannel,
  type PermissionEdit,
} from "./shared.js";

const entryShape = z.union([
  z.object({ id: z.string(), type: z.enum(["role", "member"]), absent: z.literal(true) }).strict(),
  z.object({ id: z.string(), type: z.enum(["role", "member"]), allow: z.string(), deny: z.string() }).strict(),
]);

export async function overwritesDiff(ctx: ToolContext, channel: AreaChannel, entries: readonly OverwriteSnapshot[]): Promise<AccessDiff> {
  await refreshRoleCounts(ctx.guild);
  return accessDiff(ctx.guild, { kind: "overwrites", channelId: channel.id, edits: entries.map(asEdit) }, rowsOf(ctx));
}

/** putting recorded overwrites back: only a dangerous permission coming back is a grant, the rest was there before */
export async function restoreEffect(ctx: ToolContext, channel: AreaChannel, entries: readonly OverwriteSnapshot[]): Promise<StepEffect> {
  const diff = await overwritesDiff(ctx, channel, entries);
  return stepEffect({ lowers: diff.lowers || diff.grants, raises: diff.raises, restores: true, grants: dangerComingBack(ctx, channel, entries).length > 0, access: diff.lines, gains: diff.gains });
}

/** the steps that change who can use a channel; a new topic or slowmode leaves a lock or a closed channel as it was */
const CHANGES_ACCESS: ReadonlySet<string> = new Set(["lock_channel", "set_channel_access", "make_private", "sync_channel_permissions", "archive_channel"]);
const LOOK_BACK = 500;

/** the newest step ZARU did to who can use this channel, when it was this tool and nobody undid it */
export async function newestBy(ctx: ToolContext, channelId: string, tool: string): Promise<ActionRow | null> {
  let row = await ctx.store.actions.newerTouching(ctx.guild.id, 0, [channelId]).catch(() => null);
  if (row && !CHANGES_ACCESS.has(row.tool)) {
    const rows = await ctx.store.actions.recent(ctx.guild.id, { limit: LOOK_BACK }).catch(() => []);
    // one that failed counts when it may have changed something
    row = rows.find((r) => CHANGES_ACCESS.has(r.tool) && r.targetIds.includes(channelId) && r.status !== "running" && (r.status !== "failed" || r.undoState !== "none")) ?? null;
  }
  return row && row.tool === tool && row.status === "done" && row.undoState !== "done" ? row : null;
}

// ───────────────────────────────────────────────────────────── the Undo every overwrite step shares

export const overwriteUndo = z.object({ channel: z.string(), before: z.array(entryShape), after: z.array(entryShape), mode: z.string(), lock: z.unknown().optional() }).strict();
export type OverwriteUndo = { channel: string; before: OverwriteSnapshot[]; after: OverwriteSnapshot[]; mode: string; lock?: unknown };

/** `lock` is the /lock record as it should be after the Undo: null for none, left out when the step didn't touch it */
function overwritePlan(tool: string, summary: string, data: OverwriteUndo): UndoPlan {
  return { tool, data: JSON.parse(JSON.stringify(data)) as JsonValue, summary, fidelity: "full" };
}

/**
 * The presser may change permissions here and holds the powers that come back, now or once this is back: hiding a
 * channel, or denying a permission in it, can take that from the person who asked for it.
 */
function requireMayRestore(ctx: ToolContext, channel: AreaChannel, before: readonly OverwriteSnapshot[], danger: readonly PermissionKey[]): void {
  const needs = PermissionFlagsBits.ViewChannel | PermissionFlagsBits.ManageRoles;
  const after = permissionsAfter(ctx, channel, before, ctx.member.id);
  if (!ctx.member.permissionsIn(channel).has(needs) && (after & needs) !== needs) throw new ToolRefusal("asker_permission", `You need **Manage Roles** in <#${channel.id}> for that.`);
  requireHoldsPerms(ctx, danger.filter((key) => (after & PermissionFlagsBits[key]) === 0n), channel);
}

/** the entries an Undo still has to put back, and may: the ones ZARU changed and nobody changed since */
function stillOurs(channel: AreaChannel, plan: OverwriteUndo): OverwriteSnapshot[] {
  const expected = new Map(plan.after.map((e) => [e.id, e]));
  const live = snapshotOverwrites(channel, plan.before.map((e) => e.id));
  return plan.before.filter((entry, i) => expected.has(entry.id) && sameEntry(live[i]!, expected.get(entry.id)!) && !sameEntry(live[i]!, entry));
}

/** recorded entries without the ones that would open something for someone in quarantine, and a line for each of those: their release doesn't put them back */
export function withoutQuarantined(ctx: ToolContext, channel: AreaChannel, entries: readonly OverwriteSnapshot[]): { entries: OverwriteSnapshot[]; held: string[]; notes: string[] } {
  const opens = (entry: OverwriteSnapshot): boolean => {
    const { allowed, lifted } = given(channel, entry);
    return (allowed | lifted) !== 0n;
  };
  const held = entries.filter((entry) => entry.type === "member" && isQuarantined(ctx.guild.id, entry.id) && opens(entry)).map((entry) => entry.id);
  return {
    entries: entries.filter((entry) => !held.includes(entry.id)),
    held,
    notes: held.map((id) => `<@${id}> is quarantined, so their own permissions in <#${channel.id}> stay as they are; a release doesn't bring those back`),
  };
}
const quarantinedLine = (id: string): string => `<@${id}> is quarantined, so nothing opens for them before their release.`;

export async function prepareOverwriteUndo(data: JsonValue, ctx: ToolContext): Promise<Prepared> {
  const plan = undoData(overwriteUndo, data) as OverwriteUndo;
  const row = await undoneRow(ctx);
  const channel = areaStillHere(ctx, plan.channel);
  refuseLogChannel(ctx, channel);
  await requireChannelPerms(ctx, channel, ["ManageRoles"], "bot");
  for (const entry of plan.before) {
    // someone may have been promoted since: the same rule as for the step itself
    const member = entry.type === "member" && entry.id !== ctx.me.id && (row.tool === "set_channel_access" || row.tool === "backup") ? ctx.guild.members.cache.get(entry.id) : undefined;
    if (member) requireMemberTarget(ctx, member, { rule: "affect", protectedApplies: false });
  }
  await requireNoNewerAction(ctx, row, [channel.id]);
  const { entries: intact, held, notes } = withoutQuarantined(ctx, channel, stillOurs(channel, plan));
  if (!intact.length && held.length) throw new ToolRefusal("protected", quarantinedLine(held[0]!));
  if (!intact.length) throw new ToolRefusal("drift", `Changed since: the permissions of <#${channel.id}> aren't what ZARU set.`);
  const danger = dangerComingBack(ctx, channel, intact);
  requireMayRestore(ctx, channel, intact, danger);
  inSafeOrder(ctx, channel, intact);
  return {
    input: data,
    summary: `put the permissions of <#${channel.id}> back as they were`,
    risk: "low",
    targets: [targetOf(channel)],
    ...(notes.length ? { warnings: notes.map((line) => `ℹ️ ${line}.`) } : {}),
    effect: await restoreEffect(ctx, channel, intact),
    ...(danger.length ? { velocity: [charge("grant")] } : {}),
  };
}

export async function undoOverwrites(prepared: Prepared, ctx: ToolContext): Promise<ToolOutcome> {
  const plan = undoData(overwriteUndo, prepared.input) as OverwriteUndo;
  const channel = areaStillHere(ctx, plan.channel);
  const free = withoutQuarantined(ctx, channel, plan.before);
  if (free.held.length && !free.entries.length) throw new ToolRefusal("protected", quarantinedLine(free.held[0]!));
  plan.before = free.entries;
  const ours = inSafeOrder(ctx, channel, stillOurs(channel, plan));
  const before = [...ours, ...plan.before.filter((e) => !ours.includes(e))];
  const live = new Map(snapshotOverwrites(channel, before.map((e) => e.id)).map((e) => [e.id, e]));
  // an entry that says nothing counts as no entry, however Discord kept it
  const after = plan.after.map((e) => (sameEntry(e, live.get(e.id) ?? e) ? (live.get(e.id) ?? e) : e));
  const { restored, skipped } = await restoreOverwrites(channel, before, after, auditReason(ctx.auditReason, "undo"));
  await untilSeen(() => stillAs(channel, before.filter((e) => !skipped.includes(e.id))));
  if (plan.lock !== undefined) {
    await forgetChannelLock(ctx.client, ctx.guild.id, channel.id);
    if (plan.lock !== null) await rememberChannelLock(ctx.client, ctx.guild.id, channel.id, ctx.member.id, unlockEdit(plan.lock));
  }
  if (!restored && skipped.length) return { ok: false, summary: "someone changed those permissions since" };
  const roles = skipped.filter((id) => id !== ctx.guild.id && ctx.guild.roles.cache.has(id));
  const left = [...(skipped.includes(ctx.guild.id) ? ["@everyone"] : []), ...roles.map((id) => `<@&${id}>`), ...skipped.filter((id) => id !== ctx.guild.id && !roles.includes(id)).map((id) => `<@${id}>`)];
  return { ok: true, summary: [`put the permissions of <#${channel.id}> back${left.length ? `, except for ${joinAnd(left)}: changed by someone since` : ""}`, ...free.notes].join("; ") };
}

// ───────────────────────────────────────────────────────────── lock_channel

const lockInput = z.object({ channel: z.string(), locked: z.boolean(), reason: z.string() }).strict();
/** `open`: roles that can still write or react in the locked channel */
type LockStep = { channel: string; locked: boolean; reason: string; thread: boolean; exact: boolean; open: string[] };
const threadUndo = z.object({ thread: z.string(), locked: z.boolean() }).strict();
const LOCKABLE = ["text", "announcement", "voice", "stage", "forum", "media", "thread"] as const;

const everyoneState = (ctx: ToolContext, channel: AreaChannel): OverwriteState => overwriteState(channel.permissionOverwrites.cache.get(ctx.guild.id));
const isLockedState = (state: OverwriteState): boolean => LOCK_PERMISSIONS.every((key) => state[key] === false);

const LOCK_BITS = LOCK_PERMISSIONS.reduce((sum, key) => sum | PermissionFlagsBits[key], 0n);
/** the locked permissions this entry sets another way than they are now */
function lockChanges(channel: AreaChannel, entry: OverwriteSnapshot): PermissionKey[] {
  const live = channel.permissionOverwrites.cache.get(entry.id);
  const [allow, deny] = "absent" in entry ? [0n, 0n] : [BigInt(entry.allow), BigInt(entry.deny)];
  const changed = ((live?.allow.bitfield ?? 0n) ^ allow) | ((live?.deny.bitfield ?? 0n) ^ deny);
  return LOCK_PERMISSIONS.filter((key) => (changed & PermissionFlagsBits[key]) !== 0n);
}

/** a lock closes the channel for @everyone only: roles, other than staff's and bots', whose own overwrite there still lets them write or react */
const openDespiteLock = (ctx: ToolContext, channel: AreaChannel): string[] =>
  [...channel.permissionOverwrites.cache.values()].flatMap((ow) => {
    const role = ow.id === ctx.guild.id || (ow.allow.bitfield & LOCK_BITS) === 0n ? undefined : ctx.guild.roles.cache.get(ow.id);
    return role && !role.tags?.botId && !isStaffRole(role, rowsOf(ctx)) ? [role.id] : [];
  });
const stillWrite = (roleIds: readonly string[]): string => `${mentions(roleIds, "@&")} can still write or react there through ${roleIds.length === 1 ? "its" : "their"} own access`;

/** ZARU's own entry as it was before its lock, when the lock added it and nobody changed it since; null when there is nothing to put back */
async function ownBeforeLock(ctx: ToolContext, channel: AreaChannel): Promise<OverwriteSnapshot | null> {
  const parsed = overwriteUndo.safeParse((await newestBy(ctx, channel.id, "lock_channel"))?.undo?.data);
  if (!parsed.success || parsed.data.mode !== "lock" || parsed.data.channel !== channel.id) return null;
  const mine = (entries: readonly OverwriteSnapshot[]) => entries.find((e) => e.id === ctx.me.id);
  const [was, wrote] = [mine(parsed.data.before as OverwriteSnapshot[]), mine(parsed.data.after as OverwriteSnapshot[])];
  return was && wrote && stillAs(channel, [wrote]) ? was : null;
}

/** the @everyone entry an unlock writes, and whether it is exactly what the lock changed */
async function unlockPlan(ctx: ToolContext, channel: AreaChannel): Promise<{ entry: OverwriteSnapshot; exact: boolean; record: { state: unknown } | null }> {
  const state = everyoneState(ctx, channel);
  if (!LOCK_PERMISSIONS.some((key) => state[key] === false)) throw new ToolRefusal("invalid", `<#${channel.id}> isn't locked.`);
  const record = await findChannelLock(ctx.client, ctx.guild.id, channel.id);
  const inLockdown = ctx.settings.moderation.lockdownChannelIds.includes(channel.id);
  const exact = record !== null && isLockedState(state) && !inLockdown;
  return { entry: settled(editedEntry(channel, ctx.guild.id, "role", unlockEdit(exact ? record.state : null))), exact, record };
}

async function prepareThreadLock(ctx: ToolContext, thread: AnyThreadChannel, locked: boolean, reason: string): Promise<Prepared<LockStep>> {
  await requireChannelPerms(ctx, thread, ["ManageThreads"]);
  if (thread.archived) throw new ToolRefusal("invalid", `<#${thread.id}> is archived; open it first.`);
  if (!!thread.locked === locked) throw new ToolRefusal("invalid", `<#${thread.id}> is ${locked ? "already locked" : "not locked"}.`);
  // ZARU's own lock is the record: only a step that locked it (its Undo unlocks) makes this unlock a restore
  const did = locked ? null : threadUndo.safeParse((await newestBy(ctx, thread.id, "lock_channel"))?.undo?.data);
  const own = did?.success === true && did.data.thread === thread.id && !did.data.locked;
  return {
    input: { channel: thread.id, locked, reason, thread: true, exact: own, open: [] },
    summary: withReason(`${locked ? "lock" : "unlock"} the thread <#${thread.id}>`, reason),
    risk: "low",
    targets: [targetOf(thread)],
    effect: stepEffect(locked ? { raises: true } : { lowers: true, restores: own, access: [`@everyone can now post in the thread <#${thread.id}>`] }),
  };
}

const lockChannel: AgentTool<z.infer<typeof lockInput>, LockStep> = {
  name: "lock_channel",
  group: "channels",
  description:
    'Lock a channel or thread so members can\'t post or react, or unlock it. Use it for "lock", "pause chat", "make read-only". Locking runs at once. Unlocking puts back exactly what the lock changed; a channel that ZARU or /lock didn\'t lock (one that is read-only by design, say) goes on the approval card, which says who will be able to post. A lock has no end time: when the asker names one, say it stays until someone unlocks it. Use security_action lockdown to lock the whole server.',
  inputSchema: toolSchema({ channel: p.str(CHANNEL_REF), locked: p.bool("true locks it, false unlocks it"), reason: p.str(REASON_REF) }),
  input: lockInput,
  strict: true,
  modes: MODES,
  minRank: "mod",
  askerPerms: [],
  botPerms: [],
  risk: "low",
  commands: commandFamily("lock"),
  targetRule: "none",
  mfa: true,
  async prepare(input, ctx) {
    const channel = await resolveChannel(ctx, input.channel, { kinds: LOCKABLE, exact: true });
    refuseLogChannel(ctx, channel);
    const reason = cleanReason(input.reason);
    if (channel.isThread()) return prepareThreadLock(ctx, channel, input.locked, reason);
    await requireChannelPerms(ctx, channel, ["ManageRoles"]);
    if (input.locked) {
      await refuseOpenTicket(ctx, channel);
      if (isLockedState(everyoneState(ctx, channel))) throw new ToolRefusal("invalid", `<#${channel.id}> is already locked.`);
      const entry = editedEntry(channel, ctx.guild.id, "role", lockEdit());
      requireZaruMaySet(ctx, channel, lockChanges(channel, entry));
      const diff = await overwritesDiff(ctx, channel, [entry]);
      const open = openDespiteLock(ctx, channel);
      return {
        input: { channel: channel.id, locked: true, reason, thread: false, exact: false, open },
        summary: withReason(`lock <#${channel.id}>`, reason),
        risk: "low",
        targets: [targetOf(channel)],
        ...(open.length ? { warnings: [`${stillWrite(open)}.`] } : {}),
        effect: stepEffect({ raises: true, access: diff.lines, gains: diff.gains }),
      };
    }
    const lockdown = ctx.settings.moderation.lockdownChannelIds.includes(channel.id);
    if (lockdown) requireAdmin(ctx, "open a channel while a lockdown is on");
    const { entry, exact } = await unlockPlan(ctx, channel);
    requireZaruMaySet(ctx, channel, lockChanges(channel, entry));
    const diff = await overwritesDiff(ctx, channel, [entry]);
    return {
      input: { channel: channel.id, locked: false, reason, thread: false, exact, open: [] },
      summary: withReason(`unlock <#${channel.id}>`, reason),
      risk: "low",
      targets: [targetOf(channel)],
      ...(exact ? {} : { warnings: [lockdown ? "A server lockdown closed this channel; this opens it while the lockdown is on." : "Neither ZARU nor /lock locked it this way, so it may be read-only on purpose."] }),
      effect: stepEffect({ lowers: true, restores: exact, grants: !exact && diff.grants, access: diff.lines, gains: diff.gains }),
    };
  },
  async execute({ input }, ctx) {
    const reason = auditReason(ctx.auditReason, input.reason);
    const verb = input.locked ? "locked" : "unlocked";
    if (input.thread) {
      const thread = channelStillHere(ctx, input.channel) as AnyThreadChannel;
      await thread.setLocked(input.locked, reason);
      return {
        ok: true,
        summary: `${verb} the thread <#${thread.id}>`,
        undo: { tool: "lock_channel", data: { thread: thread.id, locked: !input.locked }, summary: `${input.locked ? "unlock" : "lock"} <#${thread.id}> again`, fidelity: "full" },
      };
    }
    const channel = areaStillHere(ctx, input.channel);
    const { client, guild } = ctx;
    let entries: OverwriteSnapshot[];
    let lock: unknown;
    if (input.locked) {
      const record = await findChannelLock(client, guild.id, channel.id).catch(() => null);
      // which record to keep is /lock's own rule: a second lock, a lock undone by hand, a lock during a lockdown
      const plan = lockRecordPlan(everyoneState(ctx, channel), {
        hasRecord: record !== null,
        inLockdown: ctx.settings.moderation.lockdownChannelIds.includes(channel.id),
        everyoneRoleCanSend: guild.roles.everyone.permissions.has("SendMessages"),
      });
      const entry = editedEntry(channel, guild.id, "role", lockEdit());
      entries = [entry, ...keepZaruIn(ctx, channel, [entry])];
      const before = snapshotOverwrites(channel, entries.map((e) => e.id));
      await writeEntries(ctx, channel, entries, reason);
      if (plan.replaceOld) await forgetChannelLock(client, guild.id, channel.id);
      if (plan.save) await rememberChannelLock(client, guild.id, channel.id, ctx.member.id, plan.save);
      lock = plan.save ? null : (record?.state ?? null);
      return { ok: true, summary: `locked <#${channel.id}>${input.open.length ? `; ${stillWrite(input.open)}` : ""}`, undo: overwritePlan("lock_channel", `unlock <#${channel.id}> exactly as it was`, { channel: channel.id, before, after: entries, mode: "lock", lock }) };
    }
    const { entry, exact, record } = await unlockPlan(ctx, channel);
    // what the lock gave ZARU itself goes too, or the channel would stop following its category
    const own = exact ? await ownBeforeLock(ctx, channel) : null;
    entries = own && !zaruLoses(ctx, channel, [entry, own]).length ? [entry, own] : [entry];
    const before = snapshotOverwrites(channel, entries.map((e) => e.id));
    await writeEntries(ctx, channel, entries, reason);
    if (record) await forgetChannelLock(client, guild.id, channel.id);
    return {
      ok: true,
      summary: `unlocked <#${channel.id}>${input.exact ? ", as it was before the lock" : ""}`,
      undo: overwritePlan("lock_channel", `lock <#${channel.id}> again`, { channel: channel.id, before, after: entries, mode: "unlock", lock: record?.state ?? null }),
    };
  },
  async prepareUndo(data, ctx) {
    const thread = threadUndo.safeParse(data);
    if (!thread.success) return prepareOverwriteUndo(data, ctx);
    const { thread: id, locked } = thread.data;
    const row = await undoneRow(ctx);
    const channel = channelStillHere(ctx, id);
    if (!channel.isThread() || channel.archived) throw new ToolRefusal("drift", "That thread is archived now.");
    refuseLogChannel(ctx, channel);
    await requireChannelPerms(ctx, channel, ["ManageThreads"]);
    if (!!channel.locked === locked) throw new ToolRefusal("drift", `Changed since: <#${id}> is ${locked ? "locked" : "unlocked"} again already.`);
    await requireNoNewerAction(ctx, row, [id]);
    return { input: data, summary: `${locked ? "lock" : "unlock"} the thread <#${id}> again`, risk: "low", targets: [targetOf(channel)], effect: stepEffect(locked ? { raises: true, restores: true } : { lowers: true, restores: true }) };
  },
  async undo(prepared, ctx) {
    const thread = threadUndo.safeParse(prepared.input);
    if (!thread.success) return undoOverwrites(prepared, ctx);
    await (channelStillHere(ctx, thread.data.thread) as AnyThreadChannel).setLocked(thread.data.locked, auditReason(ctx.auditReason, "undo"));
    return { ok: true, summary: `${thread.data.locked ? "locked" : "unlocked"} the thread <#${thread.data.thread}> again` };
  },
};

// ───────────────────────────────────────────────────────────── set_channel_access

const accessInput = z.object({ channel: z.string(), who: z.string(), allow: z.array(z.string()).max(40), deny: z.array(z.string()).max(40), reset: z.array(z.string()).max(40) }).strict();
type AccessStep = { channel: string; entries: OverwriteSnapshot[]; who: string; type: "role" | "member" };

/** a role, a member or @everyone, by mention, id or exact name; a name both a role and a member have is asked about */
async function resolveWho(ctx: ToolContext, ref: string): Promise<Role | GuildMember> {
  const raw = ref.trim();
  if (!raw) throw new ToolRefusal("invalid", 'Say for whom: a role, a member or "everyone".');
  if (/^<@!?\d+>$/.test(raw)) return resolveMember(ctx, raw, { exact: true });
  if (/^<@&\d+>$/.test(raw) || /^@?everyone$/i.test(raw)) return resolveRole(ctx, raw, { exact: true, allowEveryone: true });
  if (/^\d{17,20}$/.test(raw)) {
    requireSeen(ctx, raw);
    return ctx.guild.roles.cache.has(raw) ? resolveRole(ctx, raw, { exact: true, allowEveryone: true }) : resolveMember(ctx, raw, { exact: true });
  }
  const missing = (err: unknown): null => {
    if (err instanceof ToolRefusal && err.code === "not_found") return null;
    throw err;
  };
  const role = await Promise.resolve().then(() => resolveRole(ctx, raw, { exact: true })).catch(missing);
  const member = await resolveMember(ctx, raw, { exact: true }).catch(missing);
  if (role && member) {
    throw new ToolRefusal("ambiguous", "A role and a member are both called that; which one did you mean?", [
      { id: role.id, label: targetOf(role).label, detail: "role" },
      { id: member.id, label: targetOf(member).label, detail: "member" },
    ]);
  }
  if (!role && !member) throw new ToolRefusal("not_found", "I can't find a role or member with that name.");
  return (role ?? member)!;
}

const WORD_HELP = "view, send, history, attach, embed, react, connect, speak, stream, threads, send_in_threads, manage_messages, mention_everyone, or Discord's own permission names";

/** permission words → flags; a word that isn't one is refused with examples, never skipped */
export function permissionWords(words: readonly string[]): PermissionKey[] {
  const { keys, unknown } = parsePermissionWords(words);
  if (unknown.length) throw new ToolRefusal("invalid", `I don't know the permission ${joinAnd(unknown.slice(0, 5).map((w) => `"${label(w, 40)}"`))}. Use words like ${WORD_HELP}.`);
  return keys;
}
export const permissionList = (keys: readonly PermissionKey[]): string => joinAnd(keys.map((key) => (key === "ViewChannel" ? "View" : permissionWord(key))));

/** the same permission can't be allowed and denied in one step */
export function requireNoOverlap(...lists: ReadonlyArray<readonly PermissionKey[]>): void {
  const seen = new Set<PermissionKey>();
  for (const key of lists.flat()) {
    if (seen.has(key)) throw new ToolRefusal("invalid", `**${permissionWord(key)}** is in there twice; say one thing for it.`);
    seen.add(key);
  }
}

/** Discord lets ZARU set only permissions it has on the server or in the category, unless its own entry in the channel has Manage Roles; that one is for administrators */
export function zaruMaySet(ctx: ToolContext, channel: AreaChannel, key: PermissionKey): boolean {
  const { me } = ctx;
  const entrusted = channel.permissionOverwrites.cache.some((ow) => (ow.id === me.id || me.roles.cache.has(ow.id)) && ow.allow.has("ManageRoles"));
  if (entrusted || me.permissions.has("Administrator")) return true;
  return key !== "ManageRoles" && (me.permissions.has(key) || !!channel.parent?.permissionsFor(me).has(key));
}
export function requireZaruMaySet(ctx: ToolContext, channel: AreaChannel, keys: readonly PermissionKey[]): void {
  const missing = keys.filter((key) => !zaruMaySet(ctx, channel, key));
  if (missing.length) throw new ToolRefusal("bot_permission", `Discord doesn't let ZARU change ${permissionList(missing)} there: ${missing.includes("ManageRoles") ? "that takes Administrator" : "ZARU's role needs it on the server first"}.`);
}

const setChannelAccess: AgentTool<z.infer<typeof accessInput>, AccessStep> = {
  name: "set_channel_access",
  group: "channels",
  description:
    "Change permission overwrites on one channel or category for a role, a member or everyone: allow, deny or reset (back to inherit) permission words such as view, send, history, attach, embed, react, connect, speak, threads, manage_messages. You may only set permissions the asker has there. A member overwrite can't target the server owner, ZARU, other bots or anyone at or above the asker. Taking permissions away from everyone or a role runs at once; giving @everyone or a role a permission, opening a hidden channel, granting a powerful permission, or taking a permission from one member goes on the approval card, with who gains or loses what.",
  inputSchema: toolSchema({
    channel: p.str(CHANNEL_REF),
    who: p.str('A role (mention, id or exact name), a member (mention, id or exact name) or "everyone"'),
    allow: p.strs("Permission words to allow; an empty list for none"),
    deny: p.strs("Permission words to deny; an empty list for none"),
    reset: p.strs("Permission words to set back to inherit; an empty list for none"),
  }),
  input: accessInput,
  strict: true,
  modes: MODES,
  minRank: "admin",
  askerPerms: [],
  botPerms: [],
  risk: "low",
  commands: [],
  targetRule: "affect",
  mfa: true,
  async prepare(input, ctx) {
    const found = await resolveChannel(ctx, input.channel, { exact: true });
    if (found.isThread()) throw new ToolRefusal("unsupported", "A thread follows its channel's permissions; name the channel instead.");
    const channel: AreaChannel = found;
    refuseLogChannel(ctx, channel);
    await requireChannelPerms(ctx, channel, ["ManageRoles"]);
    const allow = permissionWords(input.allow);
    const deny = permissionWords(input.deny);
    const reset = permissionWords(input.reset);
    const keys = [...allow, ...deny, ...reset];
    if (!keys.length) throw new ToolRefusal("invalid", "Say which permissions to allow, deny or reset.");
    requireNoOverlap(allow, deny, reset);
    const who = await resolveWho(ctx, input.who);
    const isRole = who instanceof Role;
    if (isRole) requireRoleInReach(ctx, who, { allowEveryone: true });
    else requireMemberTarget(ctx, who, { rule: "affect", protectedApplies: false });
    requireHoldsPerms(ctx, keys, channel);
    requireZaruMaySet(ctx, channel, keys);
    const edit: PermissionEdit = {};
    for (const key of allow) edit[key] = true;
    for (const key of deny) edit[key] = false;
    for (const key of reset) edit[key] = null;
    const entry = settled(editedEntry(channel, who.id, isRole ? "role" : "member", edit));
    if (sameEntry(entry, snapshotOverwrites(channel, [who.id])[0]!)) throw new ToolRefusal("invalid", "Those permissions are already set that way.");
    const more = given(channel, entry);
    if (isRole && (more.allowed | more.lifted) !== 0n) refuseOpeningQuarantine(ctx, who.id);
    if (!isRole && (more.allowed | more.lifted) !== 0n && isQuarantined(ctx.guild.id, who.id)) throw new ToolRefusal("protected", quarantinedLine(who.id));
    const entries = [entry, ...keepZaruIn(ctx, channel, [entry])];
    inSafeOrder(ctx, channel, entries);
    const diff = await overwritesDiff(ctx, channel, [entry]);
    const punishes = !isRole && diff.membersLosing > 0;
    if (punishes) requireMemberTarget(ctx, who as GuildMember, { rule: "punish", protectedApplies: true });
    const danger = dangerComingBack(ctx, channel, [entry]).length > 0;
    const name = isRole ? (who.id === ctx.guild.id ? "@everyone" : `<@&${who.id}>`) : `<@${who.id}>`;
    const parts = [...(allow.length ? [`allow ${permissionList(allow)}`] : []), ...(deny.length ? [`deny ${permissionList(deny)}`] : []), ...(reset.length ? [`reset ${permissionList(reset)}`] : [])];
    // whoever approves should know when a self-role panel hands the role out
    const handedOut = isRole && (danger || diff.grants) && selfRolePanelRoleIds(ctx).has(who.id);
    const warnings = [...(handedOut ? [`Anyone can take ${name} from a self-role panel, so this gives it to everyone who wants it.`] : []), ...followersWarning(channel)];
    return {
      input: { channel: channel.id, entries, who: who.id, type: isRole ? "role" : "member" },
      summary: `in <#${channel.id}>, for ${name}: ${parts.join("; ")}`,
      risk: "low",
      // @everyone is the server itself, not something other steps should wait for
      targets: [targetOf(channel), ...(who.id === ctx.guild.id ? [] : [targetOf(who)])],
      ...(warnings.length ? { warnings } : {}),
      effect: stepEffect({ grants: diff.grants, lowers: diff.lowers, raises: isRole && !diff.grants && !diff.lowers, punishes, access: diff.lines, gains: diff.gains }),
      velocity: [...(danger ? [charge("grant", isRole ? null : (who as GuildMember))] : []), ...(punishes ? [charge("punish", who as GuildMember)] : [])],
    };
  },
  async execute({ input, summary }, ctx) {
    const channel = areaStillHere(ctx, input.channel);
    const before = snapshotOverwrites(channel, input.entries.map((e) => e.id));
    await writeEntries(ctx, channel, input.entries, auditReason(ctx.auditReason));
    return {
      ok: true,
      summary: `set the permissions ${summary}`,
      undo: overwritePlan("set_channel_access", `put the permissions of <#${channel.id}> back as they were`, { channel: channel.id, before, after: input.entries, mode: "access" }),
    };
  },
  prepareUndo: prepareOverwriteUndo,
  undo: undoOverwrites,
};

// ───────────────────────────────────────────────────────────── make_private

const privateInput = z.object({ channel: z.string(), role: z.string(), private: z.boolean() }).strict();
/** `others`: who still sees it through an entry of their own; `apart`: channels of the category that don't follow it and stay visible */
type PrivateStep = { channel: string; role: string | null; private: boolean; entries: OverwriteSnapshot[]; exact: boolean; blind: boolean; others: string[]; apart: string[] };

/** what the role a channel is kept for gets there */
const useOf = (channel: AreaChannel): PermissionKey[] => ["ViewChannel", isVoice(channel) ? "Connect" : "SendMessages"];

/** what today's private channels write: @everyone can't see it, the role and ZARU can see and use it */
function closingEntries(ctx: ToolContext, channel: AreaChannel, roleId: string): OverwriteSnapshot[] {
  const use: PermissionEdit = Object.fromEntries(useOf(channel).map((key) => [key, true]));
  return [editedEntry(channel, ctx.guild.id, "role", { ViewChannel: false }), editedEntry(channel, roleId, "role", use), editedEntry(channel, ctx.me.id, "member", use)];
}

/**
 * The role must be in the asker's and ZARU's reach, with one exception: a staff role at or above the asker's own ("only
 * for @Mod", asked by a mod). Keeping one channel for it gives the asker nothing, so it waits for a card with this line.
 */
function keptForHigher(ctx: ToolContext, role: Role): string | null {
  const above = !isServerOwner(ctx) && ctx.member.roles.highest.comparePositionTo(role) <= 0;
  if (!above || role.managed || !isStaffRole(role, rowsOf(ctx))) {
    requireRoleInReach(ctx, role);
    return null;
  }
  if (ctx.me.roles.highest.comparePositionTo(role) <= 0) throw new ToolRefusal("hierarchy", `<@&${role.id}> is at or above ZARU's top role, so ZARU can't manage it. ${dragAboveLine(role)}`);
  return `<@&${role.id}> is at or above your own top role.`;
}

/** the roles and members, as mentions, whose own entry lets them see the channel, besides the role it is for and ZARU */
const seenThrough = (ctx: ToolContext, channel: AreaChannel, roleId: string): string[] =>
  [...channel.permissionOverwrites.cache.values()]
    .filter((ow) => ow.allow.has("ViewChannel") && ow.id !== ctx.guild.id && ow.id !== roleId && ow.id !== ctx.me.id && !ctx.me.roles.cache.has(ow.id))
    .map((ow) => (ow.type === OverwriteType.Member ? `<@${ow.id}>` : `<@&${ow.id}>`));
export const named = (list: readonly string[], max = 5): string => (list.length > max ? `${list.slice(0, max).join(", ")} and ${list.length - max} more` : joinAnd(list));

/** channels in a category that keep permissions of their own and stay visible to more people than the role; only ones the asker can see */
function staysVisible(ctx: ToolContext, channel: AreaChannel, roleId: string): string[] {
  if (!("children" in channel)) return [];
  const open = (child: AreaChannel): boolean =>
    child.permissionsFor(ctx.guild.roles.everyone).has("ViewChannel") ||
    child.permissionOverwrites.cache.some((ow) => {
      const role = ow.id === roleId || !ow.allow.has("ViewChannel") ? undefined : ctx.guild.roles.cache.get(ow.id);
      return !!role && !role.tags?.botId && !isStaffRole(role, rowsOf(ctx));
    });
  return [...channel.children.cache.values()].filter((child) => child.permissionsLocked === false && child.permissionsFor(ctx.member).has("ViewChannel") && open(child)).map((child) => child.id);
}
const apartLine = (ids: readonly string[]): string =>
  ids.length === 1 ? `<#${ids[0]}> in it keeps its own permissions and stays visible; ask me to sync it` : `${ids.length} channels in it keep their own permissions and stay visible (${mentions(ids, "#")}); ask me to sync them`;

/** what ZARU's own make_private left and replaced, when that is still exactly how the channel is */
async function ownClosing(ctx: ToolContext, channel: AreaChannel): Promise<OverwriteUndo | null> {
  const row = await newestBy(ctx, channel.id, "make_private");
  const parsed = overwriteUndo.safeParse(row?.undo?.data);
  if (!parsed.success) return null;
  const plan = parsed.data as OverwriteUndo;
  return plan.mode === "close" && plan.channel === channel.id && stillAs(channel, plan.after) ? plan : null;
}

const makePrivate: AgentTool<z.infer<typeof privateInput>, PrivateStep> = {
  name: "make_private",
  group: "channels",
  description:
    "Make a channel or category visible only to one role (everyone else loses view), or open it to everyone again with private=false. Opening puts back exactly what ZARU's own make-private changed; opening a channel ZARU didn't close goes on the approval card, which says who will see it.",
  inputSchema: toolSchema({
    channel: p.str(CHANNEL_REF),
    role: p.str("private=true: the role that keeps access (a mention, an id or the exact name); empty string when opening"),
    private: p.bool("true hides it from everyone but the role, false opens it again"),
  }),
  input: privateInput,
  modes: MODES,
  minRank: "mod",
  askerPerms: [],
  botPerms: [],
  risk: "low",
  commands: commandFamily("lock"),
  targetRule: "none",
  mfa: true,
  async prepare(input, ctx) {
    const found = await resolveChannel(ctx, input.channel, { exact: true });
    if (found.isThread()) throw new ToolRefusal("unsupported", "A thread follows its channel; name the channel instead.");
    const channel: AreaChannel = found;
    refuseLogChannel(ctx, channel);
    await requireChannelPerms(ctx, channel, ["ManageRoles"]);
    const kind = channelKind(channel) === "category" ? "category" : "channel";
    const followers = followersWarning(channel);
    if (input.private) {
      await refuseOpenTicket(ctx, channel);
      const role = resolveRole(ctx, input.role, { exact: true });
      refuseOpeningQuarantine(ctx, role.id);
      const higher = keptForHigher(ctx, role);
      requireHoldsPerms(ctx, useOf(channel), channel);
      const entries = closingEntries(ctx, channel, role.id);
      if (stillAs(channel, entries.slice(0, 2))) throw new ToolRefusal("invalid", `<#${channel.id}> is already private to <@&${role.id}>.`);
      const diff = await overwritesDiff(ctx, channel, entries.filter((e) => e.id !== ctx.me.id));
      const blind = !isServerOwner(ctx) && (permissionsAfter(ctx, channel, entries, ctx.member.id) & PermissionFlagsBits.ViewChannel) === 0n;
      const others = seenThrough(ctx, channel, role.id);
      const apart = staysVisible(ctx, channel, role.id);
      const warnings = [...(higher ? [higher] : []), ...(others.length ? [`${named(others)} can still see it through access of their own there.`] : []), ...(apart.length ? [`${apartLine(apart)}.`] : []), ...(blind ? ["You won't see it yourself after this."] : []), ...followers];
      return {
        input: { channel: channel.id, role: role.id, private: true, entries, exact: false, blind, others, apart },
        summary: `make the ${kind} <#${channel.id}> visible only to <@&${role.id}>`,
        risk: higher ? "confirm" : "low",
        targets: [targetOf(channel), targetOf(role)],
        ...(warnings.length ? { warnings } : {}),
        effect: stepEffect({ raises: true, grants: diff.grants, lowers: diff.lowers, access: diff.lines, gains: diff.gains }),
      };
    }
    const own = await ownClosing(ctx, channel);
    if (own) {
      const danger = dangerComingBack(ctx, channel, own.before);
      if (danger.length) requireHoldsPerms(ctx, danger, channel);
      inSafeOrder(ctx, channel, own.before);
      return {
        input: { channel: channel.id, role: null, private: false, entries: own.before, exact: true, blind: false, others: [], apart: [] },
        summary: `open the ${kind} <#${channel.id}> again, as it was before ZARU made it private`,
        risk: "low",
        targets: [targetOf(channel)],
        ...(followers.length ? { warnings: followers } : {}),
        effect: await restoreEffect(ctx, channel, own.before),
        ...(danger.length ? { velocity: [charge("grant")] } : {}),
      };
    }
    if (!channel.permissionOverwrites.cache.get(ctx.guild.id)?.deny.has("ViewChannel")) throw new ToolRefusal("invalid", `<#${channel.id}> isn't hidden from everyone.`);
    const entries = [settled(editedEntry(channel, ctx.guild.id, "role", { ViewChannel: null }))];
    const diff = await overwritesDiff(ctx, channel, entries);
    return {
      input: { channel: channel.id, role: null, private: false, entries, exact: false, blind: false, others: [], apart: [] },
      summary: `open the ${kind} <#${channel.id}> to everyone`,
      risk: "low",
      targets: [targetOf(channel)],
      warnings: ["ZARU didn't make it private this way, so it may be hidden on purpose.", ...followers],
      effect: stepEffect({ lowers: true, grants: true, access: diff.lines, gains: diff.gains }),
    };
  },
  async execute({ input }, ctx) {
    const channel = areaStillHere(ctx, input.channel);
    const before = snapshotOverwrites(channel, input.entries.map((e) => e.id));
    const reason = auditReason(ctx.auditReason);
    const undo = (mode: string, summary: string): UndoPlan => overwritePlan("make_private", summary, { channel: channel.id, before, after: input.entries, mode });
    if (input.private) {
      await requireUnchanged(ctx, channel, before.map((e) => e.id));
      const { line } = await legacy(ctx, { type: "restrict_channel", args: { channel: channel.id, role: input.role! } });
      await untilSeen(() => stillAs(channel, input.entries));
      const notes = [...(input.others.length ? [`${named(input.others)} can still see it through access of their own`] : []), ...(input.apart.length ? [apartLine(input.apart)] : []), ...(input.blind ? ["the asker can't see it now (Undo opens it again)"] : [])];
      return { ok: true, summary: [`made <#${channel.id}> visible only to <@&${input.role}>`, ...notes].join("; "), cardLine: line, undo: undo("close", `open <#${channel.id}> again, exactly as it was`) };
    }
    await writeEntries(ctx, channel, input.entries, reason);
    return { ok: true, summary: `opened <#${channel.id}>${input.exact ? ", as it was before ZARU made it private" : " to everyone"}`, undo: undo("open", `make <#${channel.id}> private again, exactly as it was`) };
  },
  prepareUndo: prepareOverwriteUndo,
  undo: undoOverwrites,
};

// ───────────────────────────────────────────────────────────── sync_channel_permissions

const syncInput = z.object({ channel: z.string() }).strict();

/** the entries of anyone but ZARU itself: check 12 is about handing power to people */
const forOthers = (ctx: ToolContext, entries: readonly OverwriteSnapshot[]): OverwriteSnapshot[] => entries.filter((e) => e.id !== ctx.me.id && e.id !== ctx.me.roles.botRole?.id);

/** every overwrite of the channel and its category, as they are now and as they will be once it follows the category */
function syncEntries(channel: AreaChannel, parent: AreaChannel): { before: OverwriteSnapshot[]; after: OverwriteSnapshot[] } {
  const ids = [...new Set([...channel.permissionOverwrites.cache.keys(), ...parent.permissionOverwrites.cache.keys()])];
  return { before: snapshotOverwrites(channel, ids), after: snapshotOverwrites(parent, ids) };
}

/** a category can hold an entry of its own for a person: it opens nothing for them while they are in quarantine */
function requireNoneQuarantined(ctx: ToolContext, channel: AreaChannel, entries: readonly OverwriteSnapshot[]): void {
  const { held } = withoutQuarantined(ctx, channel, entries);
  if (held.length) throw new ToolRefusal("protected", quarantinedLine(held[0]!));
}

const syncPermissions: AgentTool<z.infer<typeof syncInput>, { channel: string; category: string }> = {
  name: "sync_channel_permissions",
  group: "channels",
  description: "Make a channel follow its category's permissions again; its own overwrites are dropped (Undo puts them back). Goes on the approval card, which lists who gains access.",
  inputSchema: toolSchema({ channel: p.str(CHANNEL_REF) }),
  input: syncInput,
  modes: MODES,
  minRank: "admin",
  askerPerms: ["ManageRoles"],
  botPerms: ["ManageRoles"],
  risk: "confirm",
  commands: [],
  targetRule: "none",
  async prepare(input, ctx) {
    const channel: GuildBasedChannel = await resolveChannel(ctx, input.channel, { exact: true });
    if (channel.isThread() || !channel.parent) throw new ToolRefusal("invalid", `<#${channel.id}> isn't in a category.`);
    refuseLogChannel(ctx, channel);
    await requireChannelPerms(ctx, channel, ["ManageRoles"]);
    // following a category is an edit of the channel itself, which Discord allows ZARU only with this one too
    await requireChannelPerms(ctx, channel, ["ManageChannels"], "bot");
    if (channel.permissionsLocked) throw new ToolRefusal("invalid", `<#${channel.id}> already follows its category.`);
    const { after } = syncEntries(channel, channel.parent);
    const lost = zaruLoses(ctx, channel, after);
    if (lost.length) throw new ToolRefusal("bot_permission", `ZARU would lose ${permissionList(lost)} in <#${channel.id}> that way and couldn't put it back; give ZARU's role access to the category first.`);
    requireNoneQuarantined(ctx, channel, after);
    const others = forOthers(ctx, after);
    const gives = others.map((entry) => given(channel, entry)).reduce((sum, { allowed, lifted }) => sum | allowed | lifted, 0n);
    requireHoldsPerms(ctx, gives, channel);
    const danger = dangerComingBack(ctx, channel, others).length > 0;
    await refreshRoleCounts(ctx.guild);
    const diff = accessDiff(ctx.guild, { kind: "sync", channelId: channel.id }, rowsOf(ctx));
    const own = channel.permissionOverwrites.cache.size;
    return {
      input: { channel: channel.id, category: channel.parent.id },
      summary: `make <#${channel.id}> follow the permissions of its category <#${channel.parent.id}>${own ? `, dropping its own ${plural(own, "overwrite")}` : ""}`,
      risk: "confirm",
      targets: [targetOf(channel)],
      effect: stepEffect({ grants: diff.grants, lowers: diff.lowers, raises: diff.raises, access: diff.lines, gains: diff.gains }),
      ...(danger ? { velocity: [charge("grant")] } : {}),
    };
  },
  async execute({ input }, ctx) {
    const channel = areaStillHere(ctx, input.channel);
    const parent = areaStillHere(ctx, input.category);
    const { before, after } = syncEntries(channel, parent);
    // both as they are on Discord now: the category's are what gets written, the channel's own are what Undo puts back
    await requireUnchanged(ctx, channel);
    await requireUnchanged(ctx, parent);
    requireNoneQuarantined(ctx, channel, after);
    const { line } = await legacy(ctx, { type: "sync_permissions", args: { channel: channel.id } });
    await untilSeen(() => stillAs(channel, after));
    return {
      ok: true,
      summary: `<#${channel.id}> follows its category <#${parent.id}> now`,
      cardLine: line,
      undo: overwritePlan("sync_channel_permissions", `put the own permissions of <#${channel.id}> back`, { channel: channel.id, before, after, mode: "sync" }),
    };
  },
  prepareUndo: prepareOverwriteUndo,
  undo: undoOverwrites,
};

export const ACCESS_TOOLS = [lockChannel, setChannelAccess, makePrivate, syncPermissions];
