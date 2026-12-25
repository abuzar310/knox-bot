// temp_role and member_role (design.md §2.3): one role for one member. What a role opens is worked out from the live
// server (accessDiff), so a role that carries power or shows a staff-only channel waits for a card.
import { and, eq } from "drizzle-orm";
import { PermissionFlagsBits, Role, type GuildMember } from "discord.js";
import { z } from "zod";
import { tempRoles } from "@knox/db";
import { formatDuration } from "../../../../modules/moderation/lib/duration.js";
import { logLine } from "../../../../modules/moderation/lib/modlog.js";
import { isQuarantined, quarantineRoleOf } from "../../../role-guard.js";
import { roleGrantProblem } from "../../../roles.js";
import { accessDataOf, accessDiff, memberPermissionsIn, refreshRoleCounts, type AccessDiff } from "../../access-diff.js";
import { auditReason } from "../../audit.js";
import { ToolRefusal } from "../../errors.js";
import { commandFamily, requireGrantable, requireMemberTarget, requireRoleInReach } from "../../gate.js";
import { stepEffect } from "../../policy.js";
import { lowerEnum, p, toolSchema } from "../../registry.js";
import { pendingTarget, resolveMember, resolveRole, targetOf } from "../../resolve.js";
import { quoted } from "../../sanitize.js";
import { requireNoNewerAction } from "../../undo-kit.js";
import type { AgentTool, JsonValue, ToolContext } from "../../types.js";
import { MEMBER_REF, MODES, REASON_REF, ROLE_REF, charge, cleanReason, isServerOwner, legacy, memberStillHere, roleCarriesDanger, roleOrPending, roleStillHere, rowsOf, staffLike, staffLikeWarning, stamp, undoData, undoneRow, untilSeen, withReason } from "./shared.js";

const HOUR_MS = 3_600_000;

/** nothing but the quarantine code moves the Quarantined role, or gives a quarantined member another one */
export function refuseQuarantine(ctx: ToolContext, role: Role, member: GuildMember | null, giving: boolean): void {
  if (quarantineRoleOf(ctx.guild.id) === role.id) throw new ToolRefusal("protected", "That's the Quarantined role; use quarantine_member or release_member.");
  if (giving && member && isQuarantined(ctx.guild.id, member.id)) throw new ToolRefusal("protected", `<@${member.id}> is quarantined; release them first.`);
}

/** what the member gains or loses through these roles, from the live server */
async function memberRolesDiff(ctx: ToolContext, member: GuildMember, change: { add?: string; remove?: string }): Promise<AccessDiff> {
  await refreshRoleCounts(ctx.guild);
  return accessDiff(ctx.guild, { kind: "member_roles", memberId: member.id, add: change.add ? [change.add] : [], remove: change.remove ? [change.remove] : [] }, rowsOf(ctx));
}

const TALK = PermissionFlagsBits.ViewChannel | PermissionFlagsBits.SendMessages;
const SPEAK = PermissionFlagsBits.ViewChannel | PermissionFlagsBits.Connect | PermissionFlagsBits.Speak;

/**
 * A role like "Muted" or "Jail": it shuts someone else out of more than half the channels they can talk in now. A role
 * that hides a few channels (a region, a game, spoilers) isn't one
 */
function silences(ctx: ToolContext, member: GuildMember, roleId: string): boolean {
  if (member.id === ctx.member.id || member.roles.cache.has(roleId)) return false;
  const before = accessDataOf(ctx.guild, rowsOf(ctx));
  const own = before.members.get(member.id);
  if (!own) return false;
  const after = { ...before, members: new Map(before.members).set(member.id, { ...own, roleIds: new Set([...own.roleIds, roleId]) }) };
  let had = 0;
  let lost = 0;
  for (const channel of ctx.guild.channels.cache.values()) {
    if (channel.isThread() || "children" in channel) continue;
    const needs = channel.isVoiceBased() ? SPEAK : TALK;
    if ((memberPermissionsIn(before, member.id, channel.id) & needs) !== needs) continue;
    had++;
    if ((memberPermissionsIn(after, member.id, channel.id) & needs) !== needs) lost++;
  }
  return lost * 2 > had;
}

/** giving such a role is a punishment: the same people are safe from it as from a timeout */
function givingPunishes(ctx: ToolContext, member: GuildMember, roleId: string): boolean {
  const punishes = silences(ctx, member, roleId);
  if (punishes) requireMemberTarget(ctx, member, { rule: "punish", protectedApplies: true });
  return punishes;
}

// ───────────────────────────────────────────────────────────── temp_role

const tempInput = z.object({ member: z.string(), role: z.string(), hours: z.number().int().min(1).max(8_760), reason: z.string() }).strict();
const tempUndo = z.object({ member: z.string(), role: z.string(), expiresAt: z.string(), before: z.string().nullable() }).strict();

const tempRow = (ctx: ToolContext, member: string, role: string) => and(eq(tempRoles.guildId, ctx.guild.id), eq(tempRoles.userId, member), eq(tempRoles.roleId, role));

async function runningTemp(ctx: ToolContext, member: string, role: string): Promise<{ expiresAt: Date } | null> {
  const [row] = await ctx.client.db.select().from(tempRoles).where(tempRow(ctx, member, role)).limit(1);
  return row ? { expiresAt: row.expiresAt } : null;
}

const tempRole: AgentTool<z.infer<typeof tempInput>, { member: string; role: string; hours: number; reason: string; before: string | null }> = {
  name: "temp_role",
  group: "roles",
  description:
    "Give a member a role for a limited time; ZARU removes it when the time is up. Roles with moderator powers, staff roles and protected roles can't be given this way (the same rule as /temprole).",
  inputSchema: toolSchema({ member: p.str(MEMBER_REF), role: p.str(ROLE_REF), hours: p.int("1 to 8760 (a year)"), reason: p.str(REASON_REF) }),
  input: tempInput,
  modes: MODES,
  minRank: "mod",
  askerPerms: ["ManageRoles"],
  botPerms: ["ManageRoles"],
  risk: "low",
  commands: commandFamily("temprole"),
  targetRule: "affect",
  async prepare(input, ctx) {
    const self = isServerOwner(ctx);
    const member = await resolveMember(ctx, input.member, { exact: true, allowSelf: self });
    if (!(self && member.id === ctx.member.id)) requireMemberTarget(ctx, member, { rule: "affect", protectedApplies: false });
    const role = resolveRole(ctx, input.role, { exact: true });
    requireGrantable(ctx, role, member);
    const problem = roleGrantProblem(role);
    if (problem) throw new ToolRefusal("protected", `<@&${role.id}> can't be given for a while: ${problem}.`);
    const like = staffLike(ctx, role.name);
    if (like) throw new ToolRefusal("protected", `<@&${role.id}> can't be given for a while: ${staffLikeWarning(like)}`);
    refuseQuarantine(ctx, role, member, true);
    // a timer left from a time they had it before is none for the role they get now
    const running = member.roles.cache.has(role.id) ? await runningTemp(ctx, member.id, role.id) : null;
    // the timer would take away a role they were meant to keep
    if (member.roles.cache.has(role.id) && !running) throw new ToolRefusal("invalid", `<@${member.id}> already has <@&${role.id}> for good.`);
    const reason = cleanReason(input.reason);
    const diff = await memberRolesDiff(ctx, member, { add: role.id });
    const punishes = givingPunishes(ctx, member, role.id);
    return {
      input: { member: member.id, role: role.id, hours: input.hours, reason, before: running?.expiresAt.toISOString() ?? null },
      summary: withReason(`${running ? "set" : "give"} <@${member.id}> ${running ? "'s temporary " : ""}<@&${role.id}> ${running ? "to end in" : "for"} ${formatDuration(input.hours * HOUR_MS)}`.replace("> 's", ">'s"), reason),
      risk: "low",
      targets: [targetOf(member), targetOf(role)],
      effect: stepEffect({ grants: diff.grants, punishes, access: diff.lines, gains: diff.gains }),
      velocity: [...(diff.grants ? [charge("grant", member)] : []), ...(punishes ? [charge("punish", member)] : [])],
    };
  },
  async execute({ input }, ctx) {
    const member = await memberStillHere(ctx, input.member);
    const ms = input.hours * HOUR_MS;
    const expiresAt = new Date(Date.now() + ms);
    const row = { expiresAt, grantedBy: ctx.member.id, reason: input.reason || null };
    // the row first: a role without one would never be taken back
    await ctx.client.db
      .insert(tempRoles)
      .values({ guildId: ctx.guild.id, userId: member.id, roleId: input.role, ...row })
      .onConflictDoUpdate({ target: [tempRoles.guildId, tempRoles.userId, tempRoles.roleId], set: row });
    try {
      if (!member.roles.cache.has(input.role)) await member.roles.add(input.role, auditReason(ctx.auditReason, `temporary role (${formatDuration(ms)})${input.reason ? `: ${input.reason}` : ""}`));
    } catch (err) {
      if (input.before === null) await ctx.client.db.delete(tempRoles).where(tempRow(ctx, member.id, input.role)).catch(() => undefined);
      throw err;
    }
    await logLine(ctx.guild, ctx.settings, "Temporary role", `<@${member.id}> got <@&${input.role}> for ${formatDuration(ms)} (until ${stamp(expiresAt)}) from <@${ctx.member.id}>${input.reason ? ` · ${input.reason}` : ""}`).catch(() => undefined);
    return {
      ok: true,
      summary: `<@${member.id}> has <@&${input.role}> until ${stamp(expiresAt)}`,
      undo: {
        tool: "temp_role",
        data: { member: member.id, role: input.role, expiresAt: expiresAt.toISOString(), before: input.before },
        summary: input.before === null ? `take <@&${input.role}> back from <@${member.id}>` : `put back when <@${member.id}>'s <@&${input.role}> ends`,
        fidelity: "full",
      },
    };
  },
  async prepareUndo(data, ctx) {
    const plan = undoData(tempUndo, data);
    const row = await undoneRow(ctx);
    const member = await memberStillHere(ctx, plan.member);
    if (!(isServerOwner(ctx) && member.id === ctx.member.id)) requireMemberTarget(ctx, member, { rule: "affect", protectedApplies: false });
    const role = roleStillHere(ctx, plan.role);
    requireRoleInReach(ctx, role);
    const running = await runningTemp(ctx, plan.member, plan.role);
    if (!running || Math.abs(running.expiresAt.getTime() - Date.parse(plan.expiresAt)) > 1_000) throw new ToolRefusal("drift", "Changed since: that temporary role isn't the running one any more.");
    if (!member.roles.cache.has(role.id)) throw new ToolRefusal("drift", `<@${member.id}> doesn't have <@&${role.id}> any more.`);
    await requireNoNewerAction(ctx, row, [member.id]);
    return {
      input: plan as JsonValue,
      summary: plan.before === null ? `take <@&${role.id}> back from <@${member.id}>` : `let <@${member.id}>'s <@&${role.id}> end ${stamp(Date.parse(plan.before))} again`,
      risk: "low",
      targets: [targetOf(member), targetOf(role)],
      effect: stepEffect({ restores: true }),
    };
  },
  async undo(prepared, ctx) {
    const plan = undoData(tempUndo, prepared.input);
    if (plan.before !== null) {
      await ctx.client.db.update(tempRoles).set({ expiresAt: new Date(plan.before) }).where(tempRow(ctx, plan.member, plan.role));
      return { ok: true, summary: `<@${plan.member}>'s <@&${plan.role}> ends ${stamp(Date.parse(plan.before))} again` };
    }
    const member = await memberStillHere(ctx, plan.member);
    await member.roles.remove(plan.role, auditReason(ctx.auditReason, "undo of a temporary role"));
    await ctx.client.db.delete(tempRoles).where(tempRow(ctx, plan.member, plan.role));
    return { ok: true, summary: `took <@&${plan.role}> back from <@${plan.member}>` };
  },
};

// ───────────────────────────────────────────────────────────── member_role

const ROLE_ACTIONS = ["add", "remove"] as const;
type RoleAction = (typeof ROLE_ACTIONS)[number];
const roleInput = z.object({ member: z.string(), role: z.string(), action: lowerEnum(ROLE_ACTIONS), reason: z.string() }).strict();
/** `timer`: the temporary role a removal ended, so its Undo gives it back until the same time */
const roleUndo = z
  .object({ member: z.string(), role: z.string(), action: z.enum(ROLE_ACTIONS), timer: z.object({ expiresAt: z.string(), grantedBy: z.string(), reason: z.string().nullable() }).strict().optional() })
  .strict();

/** who may get or lose this role from this person; the self-role panels' own roles are the only ones to give yourself */
function requireRoleChange(ctx: ToolContext, member: GuildMember, role: Role, action: RoleAction): void {
  const ownerSelf = isServerOwner(ctx) && member.id === ctx.member.id;
  if (action === "add") {
    if (!ownerSelf) requireMemberTarget(ctx, member, { rule: "affect", allowSelf: true, protectedApplies: false });
    requireGrantable(ctx, role, member);
  } else {
    if (!ownerSelf) requireMemberTarget(ctx, member, { rule: "punish", protectedApplies: true });
    requireRoleInReach(ctx, role);
  }
  refuseQuarantine(ctx, role, member, action === "add");
}

const memberRole: AgentTool<z.infer<typeof roleInput>, { member: string; role: string | null; action: RoleAction; reason: string }> = {
  name: "member_role",
  group: "roles",
  description:
    "Give one member a role or take one away. The role must sit below the asker's and ZARU's top role. Staff roles (the ones mapped to ZARU ranks) and protected roles can only be given by the server owner; giving a role with powerful permissions, or one that opens a staff-only channel, goes on the approval card and needs the asker to hold those permissions. Taking a role away also goes on the card. Taking roles from protected members is refused.",
  inputSchema: toolSchema({ member: p.str(`${MEMBER_REF}; "me" for the asker (only roles the self-role panels offer)`), role: p.str(ROLE_REF), action: p.str("add gives the role, remove takes it away", ROLE_ACTIONS), reason: p.str(REASON_REF) }),
  input: roleInput,
  strict: true,
  modes: MODES,
  minRank: "admin",
  askerPerms: ["ManageRoles"],
  botPerms: ["ManageRoles"],
  risk: "low",
  commands: [],
  targetRule: "affect",
  async prepare(input, ctx) {
    const member = await resolveMember(ctx, input.member, { exact: true, allowSelf: input.action === "add" || isServerOwner(ctx) });
    const reason = cleanReason(input.reason);
    const role = input.action === "add" ? roleOrPending(ctx, input.role) : resolveRole(ctx, input.role, { exact: true });
    if (!(role instanceof Role)) {
      // a role an earlier step on this card creates: it has no powers yet, and Approve checks it again once it exists
      if (!(isServerOwner(ctx) && member.id === ctx.member.id)) requireMemberTarget(ctx, member, { rule: "affect", protectedApplies: false });
      const like = staffLike(ctx, role.pending);
      return {
        input: { member: member.id, role: null, action: input.action, reason },
        summary: withReason(`give <@${member.id}> the new role ${quoted(role.pending)}`, reason),
        risk: "low",
        targets: [targetOf(member), pendingTarget("role", role.pending)],
        ...(like ? { warnings: [staffLikeWarning(like)], velocity: [charge("grant", member)] } : {}),
        effect: stepEffect({ grants: like !== null }),
      };
    }
    requireRoleChange(ctx, member, role, input.action);
    const has = member.roles.cache.has(role.id);
    if (!has && input.action === "remove" && isQuarantined(ctx.guild.id, member.id)) throw new ToolRefusal("protected", `<@${member.id}> is quarantined: ZARU keeps their roles and gives them back at the release. Release them first, then take <@&${role.id}>.`);
    if (has && input.action === "add") {
      const running = await runningTemp(ctx, member.id, role.id);
      throw new ToolRefusal("invalid", `<@${member.id}> already has <@&${role.id}>${running ? `, as a temporary role until ${stamp(running.expiresAt)}` : ""}.`);
    }
    if (!has && input.action === "remove") throw new ToolRefusal("invalid", `<@${member.id}> doesn't have <@&${role.id}>.`);
    const adding = input.action === "add";
    const diff = await memberRolesDiff(ctx, member, adding ? { add: role.id } : { remove: role.id });
    const like = adding ? staffLike(ctx, role.name) : null;
    const grants = adding && (diff.grants || like !== null);
    const punishes = !adding || givingPunishes(ctx, member, role.id);
    return {
      input: { member: member.id, role: role.id, action: input.action, reason },
      summary: withReason(adding ? `give <@${member.id}> <@&${role.id}>` : `take <@&${role.id}> from <@${member.id}>`, reason),
      risk: "low",
      targets: [targetOf(member), targetOf(role)],
      ...(like ? { warnings: [staffLikeWarning(like)] } : {}),
      effect: stepEffect({ grants, punishes, access: diff.lines, gains: diff.gains }),
      velocity: [...(grants ? [charge("grant", member)] : []), ...(punishes ? [charge("punish", member)] : [])],
    };
  },
  async execute({ input }, ctx) {
    const { member, role, action, reason } = input;
    if (role === null) throw new ToolRefusal("not_found", "That role doesn't exist yet.");
    const { line } = await legacy(ctx, { type: action === "add" ? "give_role" : "remove_role", args: { member, role } }, reason);
    await untilSeen(() => ctx.guild.members.cache.get(member)?.roles.cache.has(role) !== (action === "remove"));
    // the timer of an earlier temporary role would take away this same role, which they have for good now or may get later
    const [ended] = await ctx.client.db
      .delete(tempRoles)
      .where(tempRow(ctx, member, role))
      .returning()
      .catch((err: unknown) => {
        ctx.log.warn({ err }, "the timer of a temporary role could not be cleared");
        return [];
      });
    const timer = action === "remove" && ended ? { expiresAt: ended.expiresAt.toISOString(), grantedBy: ended.grantedBy, reason: ended.reason } : null;
    return {
      ok: true,
      summary: action === "add" ? `<@${member}> now has <@&${role}>` : `<@${member}> no longer has <@&${role}>`,
      cardLine: line,
      undo: {
        tool: "member_role",
        data: { member, role, action, ...(timer ? { timer } : {}) },
        summary: action === "add" ? `take <@&${role}> from <@${member}> again` : `give <@&${role}> back to <@${member}>`,
        fidelity: "full",
      },
    };
  },
  async prepareUndo(data, ctx) {
    const plan = undoData(roleUndo, data);
    const row = await undoneRow(ctx);
    const member = await memberStillHere(ctx, plan.member);
    const role = roleStillHere(ctx, plan.role);
    const giving = plan.action === "remove";
    if (giving) requireRoleChange(ctx, member, role, "add");
    else {
      if (!(isServerOwner(ctx) && member.id === ctx.member.id)) requireMemberTarget(ctx, member, { rule: "affect", allowSelf: true, protectedApplies: false });
      requireRoleInReach(ctx, role);
      refuseQuarantine(ctx, role, member, false);
    }
    if (member.roles.cache.has(role.id) === giving) throw new ToolRefusal("drift", giving ? `<@${member.id}> has <@&${role.id}> again already.` : `<@${member.id}> doesn't have <@&${role.id}> any more.`);
    const until = plan.timer ? Date.parse(plan.timer.expiresAt) : null;
    if (until !== null && until <= Date.now()) throw new ToolRefusal("drift", `<@${member.id}> had <@&${role.id}> only until ${stamp(until)}, and that has passed.`);
    await requireNoNewerAction(ctx, row, [member.id]);
    const diff = await memberRolesDiff(ctx, member, giving ? { add: role.id } : { remove: role.id });
    // only a dangerous permission coming back is a grant: the state before already gave the rest
    const danger = giving && roleCarriesDanger(role);
    return {
      input: plan as JsonValue,
      summary: giving ? `give <@&${role.id}> back to <@${member.id}>${until === null ? "" : ` until ${stamp(until)}`}` : `take <@&${role.id}> from <@${member.id}> again`,
      risk: "low",
      targets: [targetOf(member), targetOf(role)],
      effect: stepEffect({ restores: true, grants: danger, access: diff.lines, gains: diff.gains }),
      ...(danger ? { velocity: [charge("grant", member)] } : {}),
    };
  },
  async undo(prepared, ctx) {
    const { member, role, action, timer } = undoData(roleUndo, prepared.input);
    const giving = action === "remove";
    if (timer) {
      // the row first, as when it was given
      const row = { expiresAt: new Date(timer.expiresAt), grantedBy: timer.grantedBy, reason: timer.reason };
      await ctx.client.db
        .insert(tempRoles)
        .values({ guildId: ctx.guild.id, userId: member, roleId: role, ...row })
        .onConflictDoUpdate({ target: [tempRoles.guildId, tempRoles.userId, tempRoles.roleId], set: row });
    }
    const { line } = await legacy(ctx, { type: giving ? "give_role" : "remove_role", args: { member, role } }, "undo").catch(async (err: unknown) => {
      if (timer) await ctx.client.db.delete(tempRoles).where(tempRow(ctx, member, role)).catch(() => undefined);
      throw err;
    });
    return { ok: true, summary: giving ? `gave <@&${role}> back to <@${member}>${timer ? ` until ${stamp(Date.parse(timer.expiresAt))}` : ""}` : `took <@&${role}> from <@${member}> again`, cardLine: line };
  },
};

export const MEMBER_ROLE_TOOLS = [tempRole, memberRole];
