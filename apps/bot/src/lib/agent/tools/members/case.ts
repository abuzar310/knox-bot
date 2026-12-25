// manage_case (design-wave2.md §7.5): corrects a moderation case. A warn that was a mistake is marked void: it stays on
// record and no longer counts. Every change is a new line in the mod log; the case's own post stays as it was.
import { and, desc, eq, gt, inArray, isNull } from "drizzle-orm";
import { z } from "zod";
import { modCases } from "@knox/db";
import { hasMinRank } from "@knox/shared";
import { evidenceRefusal } from "../../../../modules/moderation/lib/audit-cases.js";
import { getCase, reasonEditRefusal, voidRefusal, voidWarn } from "../../../../modules/moderation/lib/cases.js";
import { logLine } from "../../../../modules/moderation/lib/modlog.js";
import { ToolRefusal } from "../../errors.js";
import { commandFamily, requireMemberTarget } from "../../gate.js";
import { stepEffect } from "../../policy.js";
import { lowerEnum, p, toolSchema } from "../../registry.js";
import { label } from "../../sanitize.js";
import type { AgentTool, JsonValue, Prepared, TargetRef, ToolContext, ToolOutcome } from "../../types.js";
import { MODES, caseLine, charge, freshMember, undoData } from "./shared.js";

const ACTIONS = ["edit_reason", "set_evidence", "void"] as const;
type CaseAction = (typeof ACTIONS)[number];
type Case = NonNullable<Awaited<ReturnType<typeof getCase>>>;

const TEXT_MAX: Record<CaseAction, number> = { edit_reason: 500, set_evidence: 1_000, void: 500 };
/** what a refusal says the asker wanted to do to the case */
const TO: Record<CaseAction, string> = { edit_reason: "change the reason on", set_evidence: "add evidence to", void: "void" };

const caseInput = z.object({ case: z.number().int().min(1).max(2_147_483_647), action: lowerEnum(ACTIONS), text: z.string() }).strict();
type CaseInput = z.infer<typeof caseInput>;

/** the case, when whoever acts now may change it: never one about themselves, and only their own unless they manage the server */
async function requireCase(ctx: ToolContext, number: number, action: CaseAction): Promise<Case> {
  const found = await getCase(ctx.client.db, ctx.guild.id, number);
  if (!found) throw new ToolRefusal("not_found", `There is no case #${number} here.`);
  if (found.targetId === ctx.member.id) throw new ToolRefusal("self", `Case #${number} is about you, so someone else has to do that.`);
  const managesServer = hasMinRank(ctx.rank, "admin") && ctx.member.permissions.has("ManageGuild");
  const refusal = evidenceRefusal(found, { userId: ctx.member.id, managesServer, botId: ctx.me.id }, TO[action]);
  if (refusal) throw new ToolRefusal("rank", refusal);
  return found;
}

/** not the member: correcting a case never stands in the way of undoing what the case is about */
const caseTarget = (number: number): TargetRef => ({ kind: "zaru_row", id: `case:${number}`, label: `case #${number}` });
const about = (found: Case): string => `case #${found.caseNumber} (${found.type === "mute" ? "timeout" : found.type} of <@${found.targetId}>)`;

/** a timeout or ban that came after this warn and still runs: voiding the warn doesn't end it */
async function stillPunished(ctx: ToolContext, warn: Case): Promise<number | null> {
  const rows = await ctx.client.db
    .select()
    .from(modCases)
    .where(and(eq(modCases.guildId, ctx.guild.id), eq(modCases.targetId, warn.targetId), inArray(modCases.type, ["mute", "ban"]), eq(modCases.active, true), gt(modCases.caseNumber, warn.caseNumber)))
    .orderBy(desc(modCases.caseNumber));
  const running = rows.find((row) => row.durationMs === null || row.createdAt.getTime() + row.durationMs > Date.now());
  return running?.caseNumber ?? null;
}

type Column = "reason" | "evidence";
const COLUMN: Record<CaseAction, Column> = { edit_reason: "reason", set_evidence: "evidence", void: "reason" };
const valueOf = (found: Case, column: Column): string | null => (column === "reason" ? found.reason : (found.evidence ?? null));

/** writes one column only while it still holds `from`, so nobody's change is lost unseen */
async function write(ctx: ToolContext, number: number, column: Column, from: string | null, to: string | null): Promise<boolean> {
  const field = modCases[column];
  const changed = await ctx.client.db
    .update(modCases)
    .set({ [column]: to })
    .where(and(eq(modCases.guildId, ctx.guild.id), eq(modCases.caseNumber, number), from === null ? isNull(field) : eq(field, from)))
    .returning({ id: modCases.id });
  return changed.length > 0;
}

const say = (ctx: ToolContext, title: string, text: string): Promise<void> => logLine(ctx.guild, ctx.settings, title, `${ctx.member.user.tag} ${text}`).catch((err: unknown) => ctx.log.warn({ err }, "a change to a case could not be logged"));

const changedMeanwhile = (number: number): ToolOutcome => ({ ok: false, summary: `case #${number} was changed in the meantime` });

const caseUndo = z.object({ case: z.number(), action: z.enum(ACTIONS), before: z.string().nullable(), after: z.string() }).strict();

const manageCase: AgentTool<CaseInput, CaseInput> = {
  name: "manage_case",
  group: "moderation",
  description:
    "Correct a moderation case: change its reason, set its evidence, or void a warn that was a mistake, so it no longer counts. Only the moderator who acted or an admin can, never on a case about the asker. To end a timeout or ban use remove_timeout or unban_user.",
  inputSchema: toolSchema({
    case: p.int("The case number"),
    action: p.str("What to do", ACTIONS),
    text: p.str("The new reason (up to 500 characters), the evidence (up to 1000), or why it is void"),
  }),
  input: caseInput,
  modes: MODES,
  minRank: "mod",
  askerPerms: ["ModerateMembers"],
  botPerms: [],
  risk: "low",
  commands: commandFamily("case"),
  targetRule: "affect",
  async prepare(input, ctx): Promise<Prepared<CaseInput>> {
    const { action } = input;
    const text = input.text.trim();
    const found = await requireCase(ctx, input.case, action);
    if (!text && action !== "void") throw new ToolRefusal("invalid", action === "edit_reason" ? "Say what the new reason is." : "Give a link or a short note.");
    if (text.length > TEXT_MAX[action]) throw new ToolRefusal("invalid", `That's ${text.length} characters; this takes ${TEXT_MAX[action]}.`);
    // the mod log posts it whole, so the card says how long it is and where its links lead
    const step = { input: { case: input.case, action, text }, risk: "low" as const, targets: [caseTarget(input.case)], ...(text ? { text } : {}) };
    if (action !== "void") {
      const refusal = action === "edit_reason" ? reasonEditRefusal(found, text) : null;
      if (refusal) throw new ToolRefusal("invalid", refusal);
      return { ...step, summary: `${action === "edit_reason" ? "change the reason" : found.evidence ? "replace the evidence" : "add evidence"} on ${about(found)}`, effect: stepEffect({}) };
    }
    const refusal = voidRefusal(found);
    if (refusal) throw new ToolRefusal("invalid", refusal);
    const member = await freshMember(ctx, found.targetId);
    if (member) requireMemberTarget(ctx, member, { rule: "affect", protectedApplies: false });
    const newer = await stillPunished(ctx, found);
    return {
      ...step,
      summary: `void ${about(found)}, so it no longer counts`,
      risk: "confirm",
      warnings: [caseLine(found.caseNumber, found.reason), ...(newer ? [`Voiding doesn't lift case #${newer}`] : [])],
      effect: stepEffect({ lowers: true }),
    };
  },
  async execute({ input }, ctx) {
    const { case: number, action, text } = input;
    if (action === "void") {
      const done = await voidWarn(ctx.client.db, ctx.guild.id, number, ctx.member.id);
      if (!done) return changedMeanwhile(number);
      await say(ctx, "Case voided", `voided case #${number}${text ? `: ${text}` : ""}`);
      return {
        ok: true,
        summary: `voided case #${number}; it no longer counts and still shows as void`,
        undo: { tool: "manage_case", data: { case: number, action, ...done }, summary: `make the warn of case #${number} count again`, fidelity: "full" },
      };
    }
    const found = await getCase(ctx.client.db, ctx.guild.id, number);
    const column = COLUMN[action];
    const before = found && valueOf(found, column);
    if (!found || !(await write(ctx, number, column, before, text))) return changedMeanwhile(number);
    await (action === "edit_reason" ? say(ctx, "Case edited", `changed the reason on case #${number} to: ${text}`) : say(ctx, "Evidence added", `added evidence to case #${number}: ${text}`));
    return {
      ok: true,
      summary: `${action === "edit_reason" ? "changed the reason" : found.evidence ? "replaced the evidence" : "added evidence"} on case #${number}`,
      undo: { tool: "manage_case", data: { case: number, action, before, after: text }, summary: `put back the old ${column} of case #${number}`, fidelity: "full" },
    };
  },
  async prepareUndo(data, ctx) {
    const plan = undoData(caseUndo, data);
    const found = await requireCase(ctx, plan.case, plan.action);
    const isVoid = plan.action === "void";
    if (valueOf(found, COLUMN[plan.action]) !== plan.after || (isVoid && found.active)) throw new ToolRefusal("drift", `Someone changed case #${plan.case} since.`);
    const step = { input: plan as JsonValue, risk: "low" as const, targets: [caseTarget(plan.case)] };
    if (!isVoid) return { ...step, summary: `put back the old ${COLUMN[plan.action]} of ${about(found)}`, effect: stepEffect({ restores: true }) };
    // it counts against them again: the rules of a new warn, and a card
    const member = await freshMember(ctx, found.targetId);
    if (member) requireMemberTarget(ctx, member, { rule: "punish", protectedApplies: true });
    return {
      ...step,
      summary: `make ${about(found)} count again`,
      warnings: [caseLine(found.caseNumber, plan.before)],
      effect: stepEffect({ punishes: true, restores: true }),
      velocity: [charge("punish", member)],
    };
  },
  async undo(prepared, ctx) {
    const plan = undoData(caseUndo, prepared.input);
    const { case: number, action, before, after } = plan;
    if (action === "void") {
      const back = await ctx.client.db
        .update(modCases)
        .set({ active: true, reason: before! })
        .where(and(eq(modCases.guildId, ctx.guild.id), eq(modCases.caseNumber, number), eq(modCases.reason, after), eq(modCases.active, false)))
        .returning({ id: modCases.id });
      if (!back.length) return changedMeanwhile(number);
      await say(ctx, "Case counts again", `took back the voiding of case #${number}`);
      return { ok: true, summary: `case #${number} counts again` };
    }
    const column = COLUMN[action];
    if (!(await write(ctx, number, column, after, before))) return changedMeanwhile(number);
    await say(ctx, "Case edited", `put back the old ${column} of case #${number}`);
    return { ok: true, summary: `put back the old ${column} of case #${number}` };
  },
  redact: ({ case: number, action, text }) => ({ case: number, action, text: label(text, 200) }),
};

export const CASE_TOOLS = [manageCase];
