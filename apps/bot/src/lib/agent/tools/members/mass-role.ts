// mass_role (design.md §2.3, RA6): one role for many members, chosen by filters. The filters run once, when the card
// is made, and bind the exact member ids; Approve changes those and nobody else, even if more people fit by then.
import type { GuildMember, Role } from "discord.js";
import { and, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import { tempRoles } from "@knox/db";
import { isQuarantined } from "../../../role-guard.js";
import { accessDataOf, accessDiff, hiddenChannels, refreshRoleCounts, rolesPermissionsIn } from "../../access-diff.js";
import { auditReason } from "../../audit.js";
import { fetchAllMembers, runBatch, saveProgress } from "../../batch.js";
import { ToolRefusal } from "../../errors.js";
import { isStaffRole, requireGrantable, requireRoleInReach } from "../../gate.js";
import { stepEffect } from "../../policy.js";
import { lowerEnum, p, toolSchema } from "../../registry.js";
import { isFresh, resolveMember, resolveRole, targetOf } from "../../resolve.js";
import { changedSince } from "../../undo-kit.js";
import type { AgentTool, JsonValue, Prepared, TargetRef, ToolContext, VelocityCharge } from "../../types.js";
import { MODES, ROLE_REF, fingerprint, isServerOwner, mappedRank, mentions, plural, roleCarriesDanger, roleStillHere, rowsOf, stamp, undoData, undoneRow } from "./shared.js";
import { refuseQuarantine } from "./member-roles.js";

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const ACTIONS = ["add", "remove"] as const;
type MassAction = (typeof ACTIONS)[number];

const massInput = z
  .object({
    role: z.string(),
    action: lowerEnum(ACTIONS),
    joined_within_hours: z.number().int().min(0).max(720),
    account_younger_than_days: z.number().int().min(0).max(36_500),
    has_role: z.string(),
    lacks_role: z.string(),
    no_roles: z.boolean(),
    no_avatar: z.boolean(),
    include_bots: z.boolean(),
    members: z.array(z.string()).max(500),
    limit: z.number().int().min(1).max(500),
  })
  .strict();
type MassInput = z.infer<typeof massInput>;

/** `opens` is a fingerprint of what the role alone lets someone do where, so Approve can tell when that changed */
type Bound = { role: string; action: MassAction; ids: string[]; bots: boolean; skipped: number; already: number; notes: string; opens: string };

/** why this member is left alone, or null: at or above the asker or ZARU, the owner, ZARU, the asker, protected or quarantined */
function skipReason(ctx: ToolContext, member: GuildMember, action: MassAction, bots: boolean): string | null {
  if (member.user.bot && !bots) return "bot";
  if (member.id === ctx.guild.ownerId || member.id === ctx.me.id || member.id === ctx.member.id) return "self";
  if (!isServerOwner(ctx) && ctx.member.roles.highest.comparePositionTo(member.roles.highest) <= 0) return "rank";
  if (ctx.me.roles.highest.comparePositionTo(member.roles.highest) <= 0) return "rank";
  if (action === "remove" && ctx.settings.features.protectedRoleIds.some((id) => member.roles.cache.has(id))) return "protected";
  if (action === "add" && isQuarantined(ctx.guild.id, member.id)) return "quarantined";
  return null;
}

function checkRole(ctx: ToolContext, role: Role, action: MassAction): void {
  if (action === "add") requireGrantable(ctx, role, "many");
  else requireRoleInReach(ctx, role);
  refuseQuarantine(ctx, role, null, false);
}

/**
 * What the role lets people do where, steady whoever is on the list; "" for nothing: what someone with no other role
 * gains from it, and what its own overwrites allow, since that also beats a deny another role of theirs has there
 */
function roleOpens(ctx: ToolContext, roleId: string): string {
  const data = accessDataOf(ctx.guild, rowsOf(ctx));
  const parts: string[] = [];
  for (const id of [null, ...[...data.channels.values()].filter((c) => !c.thread).map((c) => c.id).sort()]) {
    const allowed = (id && data.channels.get(id)?.overwrites.get(roleId)?.allow) || 0n;
    const gives = allowed | (rolesPermissionsIn(data, [roleId], id) & ~rolesPermissionsIn(data, [], id));
    if (gives) parts.push(`${id ?? "server"}:${gives}`);
  }
  // one more channel hidden from ZARU may be one the role opens
  const hidden = hiddenChannels(ctx.guild);
  return fingerprint(hidden ? [...parts, `hidden:${hidden}`] : parts);
}

/** the channels the role opens, from the member with the fewest roles: they gain the most */
async function openedBy(ctx: ToolContext, role: Role, members: readonly GuildMember[]): Promise<{ grants: boolean; lines: string[] }> {
  await refreshRoleCounts(ctx.guild);
  const sample = [...members].sort((a, b) => a.roles.cache.size - b.roles.cache.size || (a.id < b.id ? -1 : 1))[0]!;
  const diff = accessDiff(ctx.guild, { kind: "member_roles", memberId: sample.id, add: [role.id], remove: [] }, rowsOf(ctx));
  return { grants: diff.grants, lines: diff.lines.map((line) => line.replaceAll(`<@${sample.id}>`, "they")) };
}

function memberTarget(member: GuildMember): TargetRef {
  const target = targetOf(member);
  return member.joinedTimestamp === null ? target : { ...target, label: `${target.label}, joined ${stamp(member.joinedTimestamp)}` };
}

/** taking a staff role, or one with moderator powers, counts as what it is for each of them */
const takesPower = (ctx: ToolContext, role: Role, action: MassAction): boolean => action === "remove" && (isStaffRole(role, rowsOf(ctx)) || roleCarriesDanger(role));

function membersCharge(members: readonly GuildMember[]): VelocityCharge {
  const fresh = members.filter(isFresh).length;
  return { kind: "members", established: members.length - fresh, fresh };
}

/** up to five people by mention, more by their number */
export const someOf = (ids: readonly string[]): string => (ids.length <= 5 ? mentions(ids, "@") : plural(ids.length, "member"));

function massStep(ctx: ToolContext, input: Bound, role: Role, members: readonly GuildMember[], access: { grants: boolean; lines: string[] }): Prepared<Bound> {
  const adding = input.action === "add";
  const power = takesPower(ctx, role, input.action);
  const rank = power ? mappedRank(ctx, role.id) : null;
  const left = [
    ...(input.skipped ? [`${plural(input.skipped, "member")} skipped (at or above you or ZARU, protected or quarantined)`] : []),
    ...(input.already ? [`${plural(input.already, "member")} ${adding ? "already had it" : "didn't have it"}`] : []),
  ];
  return {
    input,
    summary: `${adding ? "give" : "take"} <@&${role.id}> ${adding ? "to" : "from"} ${someOf(input.ids)}${input.notes ? ` (${input.notes})` : ""}`,
    risk: "confirm",
    targets: [targetOf(role), ...members.map(memberTarget)],
    count: members.length,
    ...(left.length || rank ? { warnings: [...(rank ? [`<@&${role.id}> is mapped to ZARU rank ${rank}; they lose that rank.`] : []), ...left.map((line) => `ℹ️ ${line}`)] } : {}),
    effect: stepEffect({ grants: access.grants, punishes: !adding, fanout: members.length, access: access.lines, ...(adding ? { gains: input.opens } : {}) }),
    velocity: [membersCharge(members), ...(power ? [{ ...membersCharge(members), kind: "punish" as const }] : [])],
  };
}

/** the members who fit the filters, newest joins first */
async function pick(ctx: ToolContext, input: MassInput): Promise<{ members: GuildMember[]; notes: string }> {
  if (input.members.length) {
    const list = new Map<string, GuildMember>();
    for (const ref of input.members) {
      const member = await resolveMember(ctx, ref, { exact: true });
      list.set(member.id, member);
    }
    return { members: [...list.values()], notes: "from the list" };
  }
  const has = input.has_role.trim() ? resolveRole(ctx, input.has_role, { exact: true }) : null;
  const lacks = input.lacks_role.trim() ? resolveRole(ctx, input.lacks_role, { exact: true }) : null;
  const now = Date.now();
  const notes = [
    ...(input.joined_within_hours ? [`joined in the last ${plural(input.joined_within_hours, "hour")}`] : []),
    ...(input.account_younger_than_days ? [`account under ${plural(input.account_younger_than_days, "day")} old`] : []),
    ...(has ? [`with <@&${has.id}>`] : []),
    ...(lacks ? [`without <@&${lacks.id}>`] : []),
    ...(input.no_roles ? ["with no roles"] : []),
    ...(input.no_avatar ? ["with no avatar"] : []),
  ];
  await fetchAllMembers(ctx.guild);
  // the list is asked for once a minute at most; the cache it fills also knows who joined or left since
  const members = [...ctx.guild.members.cache.values()].filter(
    (m) =>
      (!input.joined_within_hours || (m.joinedTimestamp !== null && now - m.joinedTimestamp <= input.joined_within_hours * HOUR_MS)) &&
      (!input.account_younger_than_days || now - m.user.createdTimestamp < input.account_younger_than_days * DAY_MS) &&
      (!has || m.roles.cache.has(has.id)) &&
      (!lacks || !m.roles.cache.has(lacks.id)) &&
      (!input.no_roles || m.roles.cache.size <= 1) &&
      (!input.no_avatar || m.user.avatar === null),
  );
  members.sort((a, b) => (b.joinedTimestamp ?? 0) - (a.joinedTimestamp ?? 0) || (a.id < b.id ? -1 : 1));
  return { members, notes: notes.join(", ") || "everyone who can get it" };
}

/** the bound ids as members: from the cache, and asked for by id when they aren't in it; someone who left drops out */
async function liveMembers(ctx: ToolContext, ids: readonly string[]): Promise<GuildMember[]> {
  const missing = ids.filter((id) => !ctx.guild.members.cache.has(id));
  for (let i = 0; i < missing.length; i += 100) await ctx.guild.members.fetch({ user: missing.slice(i, i + 100) }).catch(() => undefined);
  return ids.flatMap((id) => ctx.guild.members.cache.get(id) ?? []);
}

/** one member at a time, with the ids done saved as it goes; a permission error or Stop ends it */
async function runMass(ctx: ToolContext, roleId: string, action: MassAction, ids: readonly string[], reason: string) {
  const adding = action === "add";
  return runBatch(
    ids,
    async (id) => {
      const member = ctx.guild.members.cache.get(id);
      if (!member || member.roles.cache.has(roleId) === adding) return "skipped";
      await (adding ? member.roles.add(roleId, reason) : member.roles.remove(roleId, reason));
      return "done";
    },
    {
      idOf: (id) => id,
      signal: ctx.signal,
      onProgress: (n, total, doneIds) => {
        ctx.progress(`${adding ? "Gave" : "Took"} <@&${roleId}> ${adding ? "to" : "from"} ${n}/${total} members`);
        void saveProgress(ctx, doneIds);
      },
    },
  );
}

const reverse = z.object({ role: z.string(), action: z.enum(ACTIONS), ids: z.array(z.string()) }).strict();

const massRole: AgentTool<MassInput, Bound> = {
  name: "mass_role",
  group: "roles",
  description:
    "Give or take one role for many members at once (up to 500), chosen by filters: joined within N hours, account younger than N days, has a role, lacks a role, no roles at all, no avatar, or a list of members; bots only when include_bots is true. ZARU counts them first and the card shows how many and the first 10; only those exact members are changed, even if more join before Approve. It runs one member at a time, can be stopped, and can be undone. Staff roles, protected roles and roles with powerful permissions can't be handed out this way. Use member_role for one person.",
  inputSchema: toolSchema({
    role: p.str(ROLE_REF),
    action: p.str("add gives the role, remove takes it away", ACTIONS),
    joined_within_hours: p.int("Only members who joined in the last N hours, up to 720; 0 = any"),
    account_younger_than_days: p.int("Only Discord accounts younger than N days; 0 = any"),
    has_role: p.str("Only members who have this role; empty string = any"),
    lacks_role: p.str("Only members without this role; empty string = any"),
    no_roles: p.bool("Only members with no roles at all"),
    no_avatar: p.bool("Only members without a profile picture"),
    include_bots: p.bool("Also change bots; false unless the asker says so"),
    members: p.strs("Exactly these members (mentions, ids or exact names) instead of the filters; an empty list = use the filters"),
    limit: p.int("1 to 500: the most members to change; 500 unless the asker gave a number"),
  }),
  input: massInput,
  strict: true,
  modes: MODES,
  minRank: "admin",
  askerPerms: ["ManageRoles"],
  botPerms: ["ManageRoles"],
  risk: "confirm",
  commands: [],
  targetRule: "none",
  bindsIds: true,
  async prepare(input, ctx) {
    const role = resolveRole(ctx, input.role, { exact: true });
    checkRole(ctx, role, input.action);
    const { members, notes } = await pick(ctx, input);
    const adding = input.action === "add";
    let skipped = 0;
    let already = 0;
    const fit: GuildMember[] = [];
    for (const member of members) {
      const why = skipReason(ctx, member, input.action, input.include_bots);
      if (why === "bot") continue;
      if (member.roles.cache.has(role.id) === adding) already++;
      else if (why) skipped++;
      else fit.push(member);
    }
    if (!fit.length) throw new ToolRefusal("not_found", `Nobody to change: ${already ? `${plural(already, "member")} ${adding ? "already have it" : "don't have it"}` : "no member fits"}${skipped ? `, ${skipped} skipped (at or above you or ZARU, protected or quarantined)` : ""}.`);
    const chosen = fit.slice(0, input.limit);
    const more = fit.length > chosen.length ? `, the first ${chosen.length} of ${fit.length}` : "";
    const access = adding ? await openedBy(ctx, role, chosen) : { grants: false, lines: [] };
    return massStep(
      ctx,
      { role: role.id, action: input.action, ids: chosen.map((m) => m.id), bots: input.include_bots, skipped, already, notes: `${notes}${more}`, opens: roleOpens(ctx, role.id) },
      role,
      chosen,
      access,
    );
  },
  async recheck(prepared, ctx) {
    const bound = prepared.input;
    const role = roleStillHere(ctx, bound.role);
    checkRole(ctx, role, bound.action);
    const adding = bound.action === "add";
    const members = (await liveMembers(ctx, bound.ids)).filter((m) => m.roles.cache.has(role.id) !== adding && skipReason(ctx, m, bound.action, bound.bots) === null);
    if (!members.length) throw new ToolRefusal("drift", "None of those members need the change any more.");
    const opens = roleOpens(ctx, role.id);
    // the card's lines came from one member on the list: they are worked out again only when the role itself changed
    const access = opens === bound.opens || !adding ? { grants: prepared.effect?.grants ?? adding, lines: prepared.effect?.access ?? [] } : await openedBy(ctx, role, members);
    return massStep(ctx, { ...bound, ids: members.map((m) => m.id), opens }, role, members, access);
  },
  async execute({ input }, ctx) {
    const adding = input.action === "add";
    const result = await runMass(ctx, input.role, input.action, input.ids, auditReason(ctx.auditReason, `mass role ${input.action}`));
    // the timer of an earlier temporary role would take this one away again
    if (adding && result.doneIds.length) {
      await ctx.client.db
        .delete(tempRoles)
        .where(and(eq(tempRoles.guildId, ctx.guild.id), eq(tempRoles.roleId, input.role), inArray(tempRoles.userId, result.doneIds)))
        .catch((err: unknown) => ctx.log.warn({ err }, "the timers of temporary roles could not be cleared"));
    }
    const total = input.ids.length;
    const rest = total - result.done;
    const stopped = ctx.signal.aborted ? "stopped" : (result.firstError ?? "left, or changed in the meantime");
    const summary = `${adding ? "gave" : "took"} <@&${input.role}> ${adding ? "to" : "from"} ${rest ? `${result.done} of ${plural(total, "member")} (${rest} not changed: ${stopped})` : plural(total, "member")}`;
    return {
      ok: result.done > 0,
      summary: result.done > 0 ? summary : `nobody was changed: ${stopped}`,
      data: { changed: result.done, failed: result.failed, skipped: result.skipped },
      ...(result.done > 0
        ? {
            undo: {
              tool: "mass_role",
              data: { role: input.role, action: input.action, ids: result.doneIds },
              summary: `${adding ? "take" : "give"} <@&${input.role}> ${adding ? "from" : "back to"} the ${plural(result.done, "member")} it changed`,
              fidelity: "full" as const,
            },
          }
        : {}),
    };
  },
  async prepareUndo(data, ctx) {
    const plan = undoData(reverse, data);
    const row = await undoneRow(ctx);
    const role = roleStillHere(ctx, plan.role);
    const action: MassAction = plan.action === "add" ? "remove" : "add";
    requireRoleInReach(ctx, role);
    refuseQuarantine(ctx, role, null, false);
    // exactly the members it changed, and only those still the way it left them. "add" is the skip rule both ways: a
    // member protected since still loses the role ZARU gave them
    const changed = await changedSince(ctx, row, plan.ids);
    const members = (await liveMembers(ctx, plan.ids)).filter((m) => m.roles.cache.has(role.id) !== (action === "add") && !changed.has(m.id) && skipReason(ctx, m, "add", true) === null);
    if (!members.length) throw new ToolRefusal("drift", "None of those members are still the way ZARU left them.");
    const out = plan.ids.length - members.length;
    if (action === "add") requireGrantable(ctx, role, members[0]!);
    const danger = action === "add" && roleCarriesDanger(role);
    const ids = members.map((m) => m.id);
    return {
      input: { role: role.id, action, ids } as JsonValue,
      summary: `${action === "remove" ? "take" : "give"} <@&${role.id}> ${action === "remove" ? "from" : "back to"} ${someOf(ids)}`,
      risk: "low",
      targets: [targetOf(role), ...members.map(memberTarget)],
      count: members.length,
      ...(out ? { warnings: [`ℹ️ ${plural(out, "member")} left out: gone, changed since, quarantined, or at or above you or ZARU`] } : {}),
      effect: stepEffect({ restores: true, grants: danger, fanout: members.length }),
      velocity: [membersCharge(members), ...(danger ? [{ ...membersCharge(members), kind: "grant" as const }] : [])],
    };
  },
  async undo(prepared, ctx) {
    const plan = undoData(reverse, prepared.input);
    const result = await runMass(ctx, plan.role, plan.action, plan.ids, auditReason(ctx.auditReason, "undo of a mass role change"));
    const rest = plan.ids.length - result.done;
    return {
      ok: result.done > 0,
      summary: `${plan.action === "remove" ? "took" : "gave"} <@&${plan.role}> ${plan.action === "remove" ? "from" : "back to"} ${plural(result.done, "member")}${rest ? ` (${rest} not changed${result.firstError ? `: ${result.firstError}` : ""})` : ""}`,
    };
  },
  redact: (input) => ({ role: input.role, action: input.action, count: input.ids.length, first: input.ids.slice(0, 20), notes: input.notes }),
};

export const MASS_ROLE_TOOLS = [massRole];
