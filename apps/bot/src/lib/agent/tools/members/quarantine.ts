// quarantine_member and release_member (design.md §2.3): the same functions /quarantine uses, always with the person
// asking (or pressing Undo) as the moderator, never ZARU, so the releaser's own rank decides which roles may come back.
import { and, eq } from "drizzle-orm";
import type { GuildMember } from "discord.js";
import { z } from "zod";
import { modCases, quarantines } from "@knox/db";
import { hasMinRank, type KnoxRank } from "@knox/shared";
import { formatDuration } from "../../../../modules/moderation/lib/duration.js";
import { MAX_QUARANTINE_MS, rolesAboveReleaser } from "../../../../modules/moderation/lib/quarantine-kit.js";
import { QuarantineError, ReleaseRefused, getQuarantineConfig, quarantineMember, quarantineRefusal, releaseMember } from "../../../../modules/moderation/lib/quarantine.js";
import { auditReason } from "../../audit.js";
import { ToolRefusal } from "../../errors.js";
import { commandFamily, requireMemberTarget } from "../../gate.js";
import { stepEffect } from "../../policy.js";
import { p, toolSchema } from "../../registry.js";
import { resolveMember, resolveUser, targetOf } from "../../resolve.js";
import { requireNoNewerAction } from "../../undo-kit.js";
import type { AgentTool, JsonValue, Prepared, StepEffect, TargetRef, ToolContext, ToolOutcome } from "../../types.js";
import { MEMBER_REF, MODES, caseLine, caseNote, caseReason, charge, cleanReason, fingerprint, freshMember, isServerOwner, mappedRank, memberStillHere, mentions, roleCarriesDanger, stamp, undoData, undoneRow, withReason } from "./shared.js";

const HOUR_MS = 3_600_000;
const NOT_SET_UP = "Quarantine isn't set up here yet: an admin runs /quarantine setup first.";

type Held = { id: number; roleIds: string[]; caseNumber: number | null; until: Date | null };

/** the member's running quarantine, with the roles it keeps for them */
async function heldRecord(ctx: ToolContext, userId: string): Promise<Held | null> {
  const [row] = await ctx.client.db
    .select()
    .from(quarantines)
    .where(and(eq(quarantines.guildId, ctx.guild.id), eq(quarantines.userId, userId)))
    .limit(1);
  return row ? { id: row.id, roleIds: row.roleIds, caseNumber: row.caseNumber, until: row.until } : null;
}

/** letting them out gives every kept role back, so the releaser must outrank each of them; and what that gives */
function releaseEffect(ctx: ToolContext, userId: string, record: Held, member: GuildMember | null, restores: boolean): StepEffect {
  const roles = record.roleIds.flatMap((id) => ctx.guild.roles.cache.get(id) ?? []);
  // also for someone who left: the record is what keeps them quarantined when they return
  const top = isServerOwner(ctx) ? Number.POSITIVE_INFINITY : ctx.member.roles.highest.position;
  const above = rolesAboveReleaser(record.roleIds, (id) => ctx.guild.roles.cache.get(id)?.position ?? null, top);
  if (above.length) throw new ToolRefusal("hierarchy", `Releasing <@${userId}> gives back ${mentions(above, "@&")}, at or above your own top role. Someone higher has to release them.`);
  const back = member ? roles.filter((role) => !role.managed && role.editable) : [];
  return stepEffect({
    lowers: true,
    restores,
    grants: back.some((role) => roleCarriesDanger(role) || hasMinRank((mappedRank(ctx, role.id) ?? "member") as KnoxRank, "mod")),
    access: back.length ? [`<@${userId}> will gain back ${mentions(back.map((r) => r.id), "@&", 10)}`] : [],
    // the line names ten of them and none of their permissions
    gains: fingerprint(back.map((r) => `${r.id}:${r.permissions.bitfield}`).sort()),
  });
}

/** roles with dangerous permissions that come back count as one grant, however many they are: counted one by one, a few of them would be more than one release may give */
const powersBack = (effect: StepEffect, member: GuildMember | null): Pick<Prepared, "velocity"> => (effect.grants ? { velocity: [charge("grant", member)] } : {});

async function runRelease(ctx: ToolContext, userId: string, reason: string): Promise<ToolOutcome> {
  try {
    const result = await releaseMember(ctx.client, ctx.guild, userId, { moderator: ctx.member.user, reason, settings: ctx.settings, auditReason: auditReason(ctx.auditReason, reason) });
    if (!result.ok) return { ok: false, summary: `<@${userId}> isn't quarantined any more` };
    const lost = result.lost.length ? `; ${result.lost.length} of their roles couldn't come back` : "";
    return {
      ok: true,
      summary: `released <@${userId}> from quarantine${caseNote(result.caseNumber)}${result.left ? "; they had left the server" : ""}${lost}`,
      data: { case: result.caseNumber },
      ...(result.lost.length ? { cardLine: `Not given back: ${result.lost.join(", ")}` } : {}),
    };
  } catch (err) {
    if (err instanceof ReleaseRefused) throw new ToolRefusal("hierarchy", err.message);
    if (err instanceof QuarantineError) throw new ToolRefusal("bot_permission", err.message);
    throw err;
  }
}

async function runQuarantine(ctx: ToolContext, member: GuildMember, reason: string, ms: number | null) {
  try {
    return await quarantineMember(ctx.client, ctx.guild, member, { moderator: ctx.member.user, reason, ms, settings: ctx.settings, auditReason: auditReason(ctx.auditReason, reason) });
  } catch (err) {
    if (err instanceof QuarantineError) throw new ToolRefusal("bot_permission", err.message.replace(/`/g, ""));
    throw err;
  }
}

/** the checks before anyone goes into quarantine, by the tool or by undoing a release */
async function requireQuarantinable(ctx: ToolContext, member: GuildMember): Promise<void> {
  requireMemberTarget(ctx, member, { rule: "punish", protectedApplies: true, botNeeds: "manage" });
  const refusal = quarantineRefusal(ctx.member, member, ctx.settings);
  if (refusal) throw new ToolRefusal("hierarchy", refusal);
  if (!(await getQuarantineConfig(ctx.client, ctx.guild.id))) throw new ToolRefusal("unsupported", NOT_SET_UP);
}

// ───────────────────────────────────────────────────────────── quarantine_member

const quarantineInput = z.object({ member: z.string(), reason: z.string(), hours: z.number().int().min(0).max(8_760) }).strict();
const releaseBack = z.object({ member: z.string(), case: z.number() }).strict();
/** `running`: the quarantine this one gives a new end */
type QuarantineStep = { member: string; reason: string; ms: number | null; running: { case: number | null; until: string | null } | null };

const quarantineTool: AgentTool<z.infer<typeof quarantineInput>, QuarantineStep> = {
  name: "quarantine_member",
  group: "moderation",
  description:
    "Quarantine a member: ZARU stores and removes their roles and hides the server except the appeal channel. hours 0 means until released. Goes on the approval card.",
  inputSchema: toolSchema({ member: p.str(MEMBER_REF), reason: p.str("Short reason for the case and the DM; empty string if none was given"), hours: p.int("0 to 8760; 0 = until released. ZARU ends a timed quarantine after 28 days at the latest") }),
  input: quarantineInput,
  modes: MODES,
  minRank: "mod",
  askerPerms: ["ModerateMembers"],
  botPerms: ["ModerateMembers", "ManageRoles"],
  risk: "confirm",
  commands: commandFamily("quarantine"),
  targetRule: "punish",
  async prepare(input, ctx) {
    const member = await resolveMember(ctx, input.member, { exact: true });
    await requireQuarantinable(ctx, member);
    const reason = cleanReason(input.reason);
    const ms = input.hours === 0 ? null : Math.min(input.hours * HOUR_MS, MAX_QUARANTINE_MS);
    const held = await heldRecord(ctx, member.id);
    // the new end gives the kept roles back by timer, so setting it takes the same rank as releasing them now
    if (held) releaseEffect(ctx, member.id, held, member, false);
    return {
      input: { member: member.id, reason, ms, running: held && { case: held.caseNumber, until: held.until?.toISOString() ?? null } },
      summary: withReason(`quarantine <@${member.id}> ${ms === null ? "until someone releases them" : `for ${formatDuration(ms)}`}`, reason),
      risk: "confirm",
      targets: [targetOf(member)],
      ...(held ? { warnings: [`They are already quarantined${caseNote(held.caseNumber)}; this sets a new end and a new case.`] } : {}),
      effect: stepEffect({ punishes: true }),
      velocity: [charge("punish", member)],
    };
  },
  async recheck(prepared, ctx) {
    const { member, reason, ms, running } = prepared.input;
    const fresh = await quarantineTool.prepare({ member: `<@${member}>`, reason, hours: ms === null ? 0 : ms / HOUR_MS }, ctx);
    const now = fresh.input.running;
    if (now && ms !== null && now.case !== running?.case && (now.until === null || Date.parse(now.until) > Date.now() + ms)) {
      throw new ToolRefusal("drift", `<@${member}> is quarantined ${now.until === null ? "until someone releases them" : `until ${stamp(Date.parse(now.until))}`} by now${caseNote(now.case)}, and this would end it sooner.`);
    }
    return fresh;
  },
  async execute({ input }, ctx) {
    const member = await memberStillHere(ctx, input.member);
    const result = await runQuarantine(ctx, member, caseReason(ctx, input.reason), input.ms);
    const until = result.until ? ` until ${stamp(result.until)}` : "";
    const sees = result.stillSees.length ? `; they can still see ${mentions(result.stillSees, "#")}` : "";
    return {
      ok: true,
      summary: `quarantined <@${input.member}>${until}${caseNote(result.caseNumber)}${result.told ? "" : "; their DMs are closed, so they weren't told"}${sees}`,
      data: { case: result.caseNumber, until: result.until?.toISOString() ?? null },
      // changing a running quarantine has no simple reverse
      ...(input.running
        ? {}
        : { undo: { tool: "quarantine_member", data: { member: input.member, case: result.caseNumber }, summary: `release <@${input.member}> from quarantine`, fidelity: "full" as const } }),
    };
  },
  async prepareUndo(data, ctx) {
    const plan = undoData(releaseBack, data);
    const row = await undoneRow(ctx);
    const record = await heldRecord(ctx, plan.member);
    if (!record || record.caseNumber !== plan.case) throw new ToolRefusal("drift", `Changed since: that quarantine of <@${plan.member}> isn't the running one any more.`);
    const member = await freshMember(ctx, plan.member);
    if (member) requireMemberTarget(ctx, member, { rule: "affect", protectedApplies: false, botNeeds: "manage" });
    await requireNoNewerAction(ctx, row, [plan.member]);
    const effect = releaseEffect(ctx, plan.member, record, member, true);
    return {
      input: plan as JsonValue,
      summary: `release <@${plan.member}> from quarantine${caseNote(plan.case)}`,
      risk: "low",
      targets: [member ? targetOf(member) : { kind: "user", id: plan.member, label: plan.member }],
      effect,
      ...powersBack(effect, member),
    };
  },
  undo: (prepared, ctx) => {
    const plan = undoData(releaseBack, prepared.input);
    return runRelease(ctx, plan.member, `Undo of case #${plan.case}`);
  },
};

// ───────────────────────────────────────────────────────────── release_member

const releaseInput = z.object({ member: z.string(), reason: z.string() }).strict();
const again = z.object({ member: z.string(), reason: z.string(), until: z.string().nullable() }).strict();

const releaseTool: AgentTool<z.infer<typeof releaseInput>, { member: string; reason: string; caseReason: string; until: string | null }> = {
  name: "release_member",
  group: "moderation",
  description: "Lift a quarantine; the member gets their roles back. It lifts a punishment, so it goes on the approval card, which lists the roles that come back.",
  inputSchema: toolSchema({ member: p.str(MEMBER_REF), reason: p.str("Short reason for the case; empty string if none was given") }),
  input: releaseInput,
  modes: MODES,
  minRank: "mod",
  askerPerms: ["ModerateMembers"],
  botPerms: ["ModerateMembers", "ManageRoles"],
  risk: "confirm",
  commands: commandFamily("quarantine"),
  targetRule: "affect",
  async prepare(input, ctx) {
    const who = await resolveUser(ctx, input.member);
    if (who.member) requireMemberTarget(ctx, who.member, { rule: "affect", protectedApplies: false, botNeeds: "manage" });
    const record = await heldRecord(ctx, who.id);
    if (!record) throw new ToolRefusal("invalid", `<@${who.id}> isn't quarantined.`);
    const reason = cleanReason(input.reason);
    const [held] = record.caseNumber === null ? [] : await ctx.client.db.select().from(modCases).where(and(eq(modCases.guildId, ctx.guild.id), eq(modCases.caseNumber, record.caseNumber))).limit(1);
    const target: TargetRef = who.member ? targetOf(who.member) : { kind: "user", id: who.id, label: who.label };
    const effect = releaseEffect(ctx, who.id, record, who.member, false);
    return {
      input: { member: who.id, reason, caseReason: cleanReason(held?.reason ?? ""), until: record.until?.toISOString() ?? null },
      summary: withReason(`release <@${who.id}> from quarantine${caseNote(record.caseNumber)}`, reason),
      risk: "confirm",
      targets: [target],
      ...(held ? { warnings: [caseLine(held.caseNumber, held.reason)] } : {}),
      effect,
      ...powersBack(effect, who.member),
    };
  },
  async execute({ input }, ctx) {
    const outcome = await runRelease(ctx, input.member, caseReason(ctx, input.reason));
    if (outcome.ok) {
      outcome.undo = {
        tool: "release_member",
        data: { member: input.member, reason: input.caseReason, until: input.until },
        summary: `quarantine <@${input.member}> again`,
        fidelity: "full",
      };
    }
    return outcome;
  },
  async prepareUndo(data, ctx) {
    const plan = undoData(again, data);
    const row = await undoneRow(ctx);
    if (plan.until !== null && Date.parse(plan.until) <= Date.now()) throw new ToolRefusal("drift", "That quarantine would be over by now.");
    const member = await memberStillHere(ctx, plan.member);
    await requireQuarantinable(ctx, member);
    if (await heldRecord(ctx, plan.member)) throw new ToolRefusal("drift", `Changed since: <@${plan.member}> is quarantined again.`);
    await requireNoNewerAction(ctx, row, [plan.member]);
    return {
      input: plan as JsonValue,
      summary: `quarantine <@${plan.member}> again${plan.until === null ? "" : ` until ${stamp(Date.parse(plan.until))}`}`,
      risk: "confirm",
      targets: [targetOf(member)],
      effect: stepEffect({ punishes: true, restores: true }),
      velocity: [charge("punish", member)],
    };
  },
  async undo(prepared, ctx) {
    const plan = undoData(again, prepared.input);
    const member = await memberStillHere(ctx, plan.member);
    const result = await runQuarantine(ctx, member, plan.reason || "Undo: the quarantine is back", plan.until === null ? null : Math.max(1_000, Date.parse(plan.until) - Date.now()));
    return { ok: true, summary: `quarantined <@${plan.member}> again${caseNote(result.caseNumber)}` };
  },
};

export const QUARANTINE_TOOLS = [quarantineTool, releaseTool];
