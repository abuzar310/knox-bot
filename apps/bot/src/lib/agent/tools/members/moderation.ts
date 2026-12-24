// Warn, timeout, kick and nickname tools (design.md §2.3). Every write runs through today's executors, so cases, DMs
// and the mod log stay the same; what is new is who may be a target, the card, and an exact Undo.
import type { GuildMember } from "discord.js";
import { and, eq, gt, gte } from "drizzle-orm";
import { z } from "zod";
import { modCases } from "@knox/db";
import { getCase, voidWarn } from "../../../../modules/moderation/lib/cases.js";
import { formatDuration } from "../../../../modules/moderation/lib/duration.js";
import { softbanMember } from "../../../../modules/moderation/lib/softban.js";
import type { Action } from "../../../assistant/actions.js";
import { runLegacyAction } from "../../../assistant/execute.js";
import { auditReason } from "../../audit.js";
import { ToolRefusal } from "../../errors.js";
import { checkPostText, commandFamily, requireMemberTarget } from "../../gate.js";
import { stepEffect } from "../../policy.js";
import { p, toolSchema } from "../../registry.js";
import { resolveMember, targetOf } from "../../resolve.js";
import { quoted } from "../../sanitize.js";
import { driftFields, fieldUndo, requireNoNewerAction, type FieldUndoData } from "../../undo-kit.js";
import type { AgentTool, JsonValue, Prepared, ToolContext, ToolOutcome } from "../../types.js";
import { messagesCharge, personOf, requireAction, timeoutEnd } from "./bulk-kit.js";
import { DMS_CLOSED } from "./dm.js";
import { MEMBER_REF, MODES, caseLine, caseNote, caseNumberIn, caseReason, charge, cleanReason, freshMember, isServerOwner, legacy, memberStillHere, plural, reasonRef, stamp, undoData, undoneRow, withReason } from "./shared.js";

const DAY_MS = 86_400_000;
const NICK_MAX = 32;
const MINUTES_MAX = 40_320;
/** Discord keeps a timeout's end to the millisecond; the clocks may differ a little */
const SAME_END_MS = 2_000;

const memberAndReason = z.object({ member: z.string(), reason: z.string() }).strict();
const CASE_REASON_REF = reasonRef("the case and the audit log");

/** a warn or timeout by today's executor, and what to add when the member's DMs are closed */
async function legacyTelling(ctx: ToolContext, action: Action): Promise<{ line: string; untold: string }> {
  const { line, told } = await runLegacyAction(ctx.client, ctx.guild, ctx.member, ctx.channel, action, { tag: ctx.auditReason, askedAt: ctx.askedAt, signal: ctx.signal });
  return { line, untold: told === false ? `; ${DMS_CLOSED}` : "" };
}

// ───────────────────────────────────────────────────────────── warn_member

type Punishment = "ban" | "kick" | "mute";
const PUNISHED: Record<Punishment, (minutes: number) => string> = {
  ban: () => "ban them",
  kick: () => "kick them",
  mute: (minutes) => `time them out for ${formatDuration(minutes * 60_000)}`,
};
const HARSHNESS: Record<Punishment, number> = { mute: 0, kick: 1, ban: 2 };
const AUTOMATIC: Record<Punishment, string> = { ban: "ban", kick: "kick", mute: "timeout" };

/** what the server's warn escalation does once this warn is in: the counting of applyWarnEscalation, one warn ahead */
async function escalationAhead(ctx: ToolContext, member: { id: string; bannable: boolean; kickable: boolean; moderatable: boolean }): Promise<{ count: number; action: Punishment | null }> {
  const mod = ctx.settings.moderation;
  if (!mod.warnEscalation) return { count: 0, action: null };
  const since = new Date(Date.now() - mod.warnWindowDays * DAY_MS);
  const rows = await ctx.client.db
    .select({ id: modCases.id })
    .from(modCases)
    .where(and(eq(modCases.guildId, ctx.guild.id), eq(modCases.targetId, member.id), eq(modCases.type, "warn"), eq(modCases.active, true), gte(modCases.createdAt, since)));
  const count = rows.length + 1;
  const reached: Punishment | null =
    mod.warnBanAt > 0 && count === mod.warnBanAt ? "ban" : mod.warnKickAt > 0 && count === mod.warnKickAt ? "kick" : mod.warnMuteAt > 0 && count === mod.warnMuteAt ? "mute" : null;
  const can = reached === "ban" ? member.bannable : reached === "kick" ? member.kickable : member.moderatable;
  return { count, action: reached && can ? reached : null };
}

const warnUndo = z.object({ member: z.string(), case: z.number() }).strict();

type WarnStep = { member: string; reason: string; escalates: Punishment | null };

async function warnStep(ctx: ToolContext, member: GuildMember, reason: string): Promise<Prepared<WarnStep>> {
  requireMemberTarget(ctx, member, { rule: "punish", protectedApplies: true });
  const mod = ctx.settings.moderation;
  const { count, action } = await escalationAhead(ctx, member);
  const will = action ? PUNISHED[action](mod.warnMuteMinutes) : null;
  return {
    input: { member: member.id, reason, escalates: action },
    summary: withReason(`warn <@${member.id}>${will ? `; ZARU will then ${will} automatically (${plural(count, "warn")} in ${mod.warnWindowDays} days)` : ""}`, reason),
    risk: action ? "confirm" : "low",
    targets: [targetOf(member)],
    // below a threshold a warn is a logged note its Undo voids, so it runs at once; it still counts as a punishment
    effect: stepEffect({ punishes: action !== null }),
    velocity: [charge(action === "ban" ? "ban" : action === "kick" ? "kick" : "punish", member)],
  };
}

const warnMember: AgentTool<z.infer<typeof memberAndReason>, WarnStep> = {
  name: "warn_member",
  group: "moderation",
  description:
    "Give a member a logged warning with a case number and a DM. The server's warn escalation may then time out, kick or ban them automatically; when this warn would reach such a threshold the step goes on the approval card and says so.",
  inputSchema: toolSchema({ member: p.str(MEMBER_REF), reason: p.str(reasonRef("the case and the DM")) }),
  input: memberAndReason,
  strict: true,
  modes: MODES,
  minRank: "mod",
  askerPerms: ["ModerateMembers"],
  botPerms: ["ModerateMembers"],
  risk: "low",
  commands: commandFamily("warn"),
  targetRule: "punish",
  async prepare(input, ctx) {
    return warnStep(ctx, await resolveMember(ctx, input.member, { exact: true }), cleanReason(input.reason));
  },
  async recheck(prepared, ctx) {
    const { member, reason, escalates } = prepared.input;
    const fresh = await warnStep(ctx, ctx.guild.members.cache.get(member) ?? (await memberStillHere(ctx, member)), reason);
    const now = fresh.input.escalates;
    // other warns came in meanwhile. From none to one the risk itself rises, and a new card asks
    if (escalates && now && HARSHNESS[now] > HARSHNESS[escalates]) throw new ToolRefusal("drift", `this warn would now ${PUNISHED[now](0)} automatically, not ${PUNISHED[escalates](ctx.settings.moderation.warnMuteMinutes)}.`);
    return fresh;
  },
  async execute({ input }, ctx) {
    const { line, untold } = await legacyTelling(ctx, { type: "warn", args: { member: input.member, reason: caseReason(ctx, input.reason) } });
    const caseNumber = caseNumberIn(line);
    // code-built: "· auto-muted for 10 min (3 warns)" or why it couldn't
    const after = (line.split(/case #\d+/)[1] ?? "").replace(/^[\s·]+/, "");
    const acted = after.startsWith("auto-");
    // the escalation says nothing when Discord refused it, and also when it worked but its case couldn't be written
    const unsure = input.escalates !== null && !after;
    const follows = unsure ? `I couldn't confirm the automatic ${AUTOMATIC[input.escalates!]}, so check them` : after;
    return {
      ok: true,
      summary: `warned <@${input.member}>${caseNote(caseNumber)}${follows ? `; ${follows}` : ""}${untold}`,
      data: { case: caseNumber, escalated: acted },
      cardLine: line,
      // once an automatic punishment followed, taking back the warn alone would only hide why it happened
      ...(caseNumber !== null && !acted && !unsure
        ? { undo: { tool: "warn_member", data: { member: input.member, case: caseNumber }, summary: `void the warn of <@${input.member}> (case #${caseNumber}); the DM stays sent`, fidelity: "partial" as const } }
        : {}),
    };
  },
  async prepareUndo(data, ctx) {
    const { member: id, case: caseNumber } = undoData(warnUndo, data);
    const row = await undoneRow(ctx);
    const member = await freshMember(ctx, id);
    if (member) requireMemberTarget(ctx, member, { rule: "affect", protectedApplies: false });
    const warn = await getCase(ctx.client.db, ctx.guild.id, caseNumber);
    if (!warn || warn.type !== "warn" || warn.targetId !== id) throw new ToolRefusal("drift", `Case #${caseNumber} isn't that warn any more.`);
    if (!warn.active) throw new ToolRefusal("drift", `Case #${caseNumber} was already voided.`);
    const newer = await ctx.client.db
      .select({ caseNumber: modCases.caseNumber })
      .from(modCases)
      .where(and(eq(modCases.guildId, ctx.guild.id), eq(modCases.targetId, id), gt(modCases.caseNumber, caseNumber)))
      .limit(1);
    if (newer.length) throw new ToolRefusal("drift", `Changed since: case #${newer[0]!.caseNumber} is newer, so the warn stays.`);
    await requireNoNewerAction(ctx, row, [id]);
    return {
      input: { member: id, case: caseNumber } as JsonValue,
      summary: `void the warn of <@${id}> (case #${caseNumber})`,
      risk: "low",
      targets: [member ? targetOf(member) : { kind: "user", id, label: id }],
      effect: stepEffect({ lowers: true, restores: true }),
    };
  },
  async undo(prepared, ctx) {
    const { member, case: caseNumber } = undoData(warnUndo, prepared.input);
    if (!(await voidWarn(ctx.client.db, ctx.guild.id, caseNumber, ctx.member.id))) return { ok: false, summary: `case #${caseNumber} was changed in the meantime` };
    return { ok: true, summary: `voided the warn of <@${member}> (case #${caseNumber}); it no longer counts` };
  },
};

// ───────────────────────────────────────────────────────────── timeouts

const sameEnd = (a: string, b: string | null): boolean => b !== null && Math.abs(Date.parse(a) - Date.parse(b)) <= SAME_END_MS;

const timeoutInput = z.object({ member: z.string(), minutes: z.number().int().min(1).max(MINUTES_MAX), reason: z.string() }).strict();
const timeoutUndo = z.object({ member: z.string(), until: z.string(), before: z.string().nullable(), case: z.number().nullable() }).strict();

const timeoutMember: AgentTool<z.infer<typeof timeoutInput>, { member: string; minutes: number; reason: string; before: string | null }> = {
  name: "timeout_member",
  group: "moderation",
  description:
    "Time out (mute) one member so they can't send messages, react or join voice for some minutes. Use it when staff ask to mute, timeout, shut up or silence someone. 28 days is Discord's limit: when they ask for longer, say so and ask whether they want 28 days or a quarantine (hours 0, until released); never shorten it silently. Always goes on the approval card. Use remove_timeout to end one early; use voice_action to mute someone only in voice.",
  inputSchema: toolSchema({ member: p.str(MEMBER_REF), minutes: p.int("1 to 40320 (28 days). 10 if the asker gave no length"), reason: p.str(CASE_REASON_REF) }),
  input: timeoutInput,
  strict: true,
  modes: MODES,
  minRank: "mod",
  askerPerms: ["ModerateMembers"],
  botPerms: ["ModerateMembers"],
  risk: "confirm",
  commands: commandFamily("mute"),
  targetRule: "punish",
  async prepare(input, ctx) {
    const member = await resolveMember(ctx, input.member, { exact: true });
    requireMemberTarget(ctx, member, { rule: "punish", protectedApplies: true, botNeeds: "moderate" });
    const reason = cleanReason(input.reason);
    const before = timeoutEnd(member);
    return {
      input: { member: member.id, minutes: input.minutes, reason, before: before === null ? null : new Date(before).toISOString() },
      summary: withReason(`time out <@${member.id}> for ${formatDuration(input.minutes * 60_000)}`, reason),
      risk: "confirm",
      targets: [targetOf(member)],
      ...(before === null ? {} : { warnings: [`They are already timed out until ${stamp(before)}; this replaces that.`] }),
      effect: stepEffect({ punishes: true }),
      velocity: [charge("punish", member)],
    };
  },
  async recheck(prepared, ctx) {
    const { member, minutes, reason, before } = prepared.input;
    const fresh = await timeoutMember.prepare({ member: `<@${member}>`, minutes, reason }, ctx);
    const now = fresh.input.before;
    if (now !== null && !sameEnd(now, before) && Date.parse(now) > Date.now() + minutes * 60_000 + SAME_END_MS) {
      throw new ToolRefusal("drift", `<@${member}> is timed out until ${stamp(Date.parse(now))} by now, and this would end it sooner.`);
    }
    return fresh;
  },
  async execute({ input }, ctx) {
    const started = Date.now();
    const { line, untold } = await legacyTelling(ctx, { type: "timeout", args: { member: input.member, minutes: input.minutes, reason: caseReason(ctx, input.reason) } });
    const caseNumber = caseNumberIn(line);
    const live = await freshMember(ctx, input.member).catch(() => null);
    const until = new Date((live && timeoutEnd(live)) ?? started + input.minutes * 60_000);
    return {
      ok: true,
      summary: `timed out <@${input.member}> until ${stamp(until)}${caseNote(caseNumber)}${untold}`,
      data: { case: caseNumber, until: until.toISOString() },
      cardLine: line,
      undo: {
        tool: "timeout_member",
        data: { member: input.member, until: until.toISOString(), before: input.before, case: caseNumber },
        summary: `end the timeout of <@${input.member}>`,
        fidelity: "full",
      },
    };
  },
  async prepareUndo(data, ctx) {
    const plan = undoData(timeoutUndo, data);
    const row = await undoneRow(ctx);
    const member = await memberStillHere(ctx, plan.member);
    requireMemberTarget(ctx, member, { rule: "affect", protectedApplies: false, botNeeds: "moderate" });
    const live = timeoutEnd(member);
    if (live === null) throw new ToolRefusal("drift", `<@${member.id}>'s timeout is already over.`);
    if (Math.abs(live - Date.parse(plan.until)) > SAME_END_MS) throw new ToolRefusal("drift", `Changed since: <@${member.id}>'s timeout now ends ${stamp(live)}, so I left it.`);
    await requireNoNewerAction(ctx, row, [member.id]);
    // an earlier timeout this one replaced comes back for the time it has left
    const back = plan.before !== null && Date.parse(plan.before) > Date.now() ? Date.parse(plan.before) : null;
    return {
      input: plan as JsonValue,
      summary: back === null ? `end the timeout of <@${member.id}>` : `put back <@${member.id}>'s earlier timeout, until ${stamp(back)}`,
      risk: "low",
      targets: [targetOf(member)],
      effect: stepEffect({ lowers: back === null || back < live, punishes: back !== null && back > live, restores: true }),
      ...(back !== null && back > live ? { velocity: [charge("punish", member)] } : {}),
    };
  },
  async undo(prepared, ctx) {
    const plan = undoData(timeoutUndo, prepared.input);
    const left = plan.before === null ? 0 : Date.parse(plan.before) - Date.now();
    if (left > 0) {
      const member = await memberStillHere(ctx, plan.member);
      await member.timeout(left, auditReason(ctx.auditReason, "undo: the earlier timeout is back"));
      if (plan.case !== null) {
        await ctx.client.db.update(modCases).set({ active: false }).where(and(eq(modCases.guildId, ctx.guild.id), eq(modCases.caseNumber, plan.case), eq(modCases.type, "mute")));
      }
      return { ok: true, summary: `put back <@${plan.member}>'s earlier timeout, until ${stamp(Date.parse(plan.before!))}` };
    }
    const { line } = await legacy(ctx, { type: "untimeout", args: { member: plan.member, reason: `Undo${plan.case === null ? "" : ` of case #${plan.case}`}` } }, "undo");
    return { ok: true, summary: `ended the timeout of <@${plan.member}>${caseNote(caseNumberIn(line))}`, cardLine: line };
  },
};

/** the newest mute case still open for this member, for the card */
async function openMuteCase(ctx: ToolContext, memberId: string): Promise<{ caseNumber: number; reason: string } | null> {
  const rows = await ctx.client.db
    .select()
    .from(modCases)
    .where(and(eq(modCases.guildId, ctx.guild.id), eq(modCases.targetId, memberId), eq(modCases.type, "mute"), eq(modCases.active, true)));
  return rows.sort((a, b) => b.caseNumber - a.caseNumber)[0] ?? null;
}

const reTimeout = z.object({ member: z.string(), until: z.string() }).strict();

const removeTimeout: AgentTool<z.infer<typeof memberAndReason>, { member: string; reason: string; until: string }> = {
  name: "remove_timeout",
  group: "moderation",
  description:
    "End a member's timeout early. It lifts a punishment, so it goes on the approval card, which shows the timeout's case. (Undoing ZARU's own timeout is undo_recent, not this.)",
  inputSchema: toolSchema({ member: p.str(MEMBER_REF), reason: p.str(CASE_REASON_REF) }),
  input: memberAndReason,
  strict: true,
  modes: MODES,
  minRank: "mod",
  askerPerms: ["ModerateMembers"],
  botPerms: ["ModerateMembers"],
  risk: "confirm",
  commands: commandFamily("mute"),
  targetRule: "affect",
  async prepare(input, ctx) {
    const member = await resolveMember(ctx, input.member, { exact: true });
    requireMemberTarget(ctx, member, { rule: "affect", protectedApplies: false, botNeeds: "moderate" });
    const until = timeoutEnd(member);
    if (until === null) throw new ToolRefusal("invalid", `<@${member.id}> isn't timed out.`);
    const reason = cleanReason(input.reason);
    const open = await openMuteCase(ctx, member.id).catch(() => null);
    return {
      input: { member: member.id, reason, until: new Date(until).toISOString() },
      summary: withReason(`end the timeout of <@${member.id}>, which runs until ${stamp(until)}${caseNote(open?.caseNumber ?? null)}`, reason),
      risk: "confirm",
      targets: [targetOf(member)],
      ...(open ? { warnings: [caseLine(open.caseNumber, open.reason)] } : {}),
      effect: stepEffect({ lowers: true }),
    };
  },
  async recheck(prepared, ctx) {
    const { member, reason, until } = prepared.input;
    const fresh = await removeTimeout.prepare({ member: `<@${member}>`, reason }, ctx);
    if (!sameEnd(fresh.input.until, until)) throw new ToolRefusal("drift", `<@${member}>'s timeout runs until ${stamp(Date.parse(fresh.input.until))} now, not ${stamp(Date.parse(until))}.`);
    return fresh;
  },
  async execute({ input }, ctx) {
    const { line } = await legacy(ctx, { type: "untimeout", args: { member: input.member, reason: caseReason(ctx, input.reason) } }, input.reason);
    const caseNumber = caseNumberIn(line);
    const left = Date.parse(input.until) - Date.now();
    return {
      ok: true,
      summary: `ended the timeout of <@${input.member}>${caseNote(caseNumber)}`,
      data: { case: caseNumber },
      cardLine: line,
      ...(left > 60_000
        ? { undo: { tool: "remove_timeout", data: { member: input.member, until: input.until }, summary: `time out <@${input.member}> again until ${stamp(Date.parse(input.until))}`, fidelity: "full" as const } }
        : {}),
    };
  },
  async prepareUndo(data, ctx) {
    const plan = undoData(reTimeout, data);
    const row = await undoneRow(ctx);
    const member = await memberStillHere(ctx, plan.member);
    requireMemberTarget(ctx, member, { rule: "punish", protectedApplies: true, botNeeds: "moderate" });
    if (Date.parse(plan.until) <= Date.now()) throw new ToolRefusal("drift", "That timeout would be over by now.");
    if (timeoutEnd(member) !== null) throw new ToolRefusal("drift", `Changed since: <@${member.id}> is timed out again.`);
    await requireNoNewerAction(ctx, row, [member.id]);
    return {
      input: plan as JsonValue,
      summary: `time out <@${member.id}> again until ${stamp(Date.parse(plan.until))}`,
      risk: "confirm",
      targets: [targetOf(member)],
      effect: stepEffect({ punishes: true, restores: true }),
      velocity: [charge("punish", member)],
    };
  },
  async undo(prepared, ctx) {
    const plan = undoData(reTimeout, prepared.input);
    const minutes = Math.min(MINUTES_MAX, Math.max(1, Math.round((Date.parse(plan.until) - Date.now()) / 60_000)));
    const { line } = await legacy(ctx, { type: "timeout", args: { member: plan.member, minutes, reason: "Undo: the timeout is back for the time it had left" } });
    return { ok: true, summary: `timed out <@${plan.member}> again for ${formatDuration(minutes * 60_000)}${caseNote(caseNumberIn(line))}`, cardLine: line };
  },
};

// ───────────────────────────────────────────────────────────── kick_member

// a card from before this version has no days
const kickInput = memberAndReason.extend({ delete_message_days: z.number().int().min(0).max(7).default(0) });

/** the ban behind a softban asks for more than the kick does */
function requireSoftban(ctx: ToolContext, member: GuildMember): void {
  requireAction(ctx, "ban");
  requireMemberTarget(ctx, member, { rule: "punish", protectedApplies: true, botNeeds: "ban" });
}

const kickMember: AgentTool<z.infer<typeof kickInput>, { member: string; reason: string; days: number }> = {
  name: "kick_member",
  group: "moderation",
  description:
    "Kick a member from the server; they can come back with an invite. Use it only when staff ask to kick or remove someone. Always goes on the approval card. Asked to softban, use delete_message_days 1 unless they say more.",
  inputSchema: toolSchema({ member: p.str(MEMBER_REF), reason: p.str(CASE_REASON_REF), delete_message_days: p.int("0 to 7: also delete their last days of messages (a softban). 0 for a plain kick") }),
  input: kickInput,
  strict: true,
  modes: MODES,
  minRank: "mod",
  askerPerms: ["KickMembers"],
  botPerms: ["KickMembers"],
  risk: "confirm",
  commands: commandFamily("kick"),
  targetRule: "punish",
  async prepare(input, ctx) {
    const member = await resolveMember(ctx, input.member, { exact: true });
    requireMemberTarget(ctx, member, { rule: "punish", protectedApplies: true, botNeeds: "kick" });
    const reason = cleanReason(input.reason);
    const days = input.delete_message_days;
    if (days) requireSoftban(ctx, member);
    return {
      input: { member: member.id, reason, days },
      summary: withReason(days ? `remove <@${member.id}> and delete their last ${days === 1 ? "day" : `${days} days`} of messages; they may rejoin` : `kick <@${member.id}>`, reason),
      risk: "confirm",
      targets: [targetOf(member)],
      irreversible: days ? "the deleted messages stay deleted, and they need an invite to come back" : "they can rejoin with an invite",
      effect: stepEffect({ punishes: true }),
      velocity: days ? [charge("ban", member), ...(await messagesCharge(ctx, [personOf(member)], days))] : [charge("kick", member)],
    };
  },
  async execute({ input }, ctx): Promise<ToolOutcome> {
    const reason = caseReason(ctx, input.reason);
    if (!input.days) {
      const { line } = await legacy(ctx, { type: "kick", args: { member: input.member, reason } });
      const caseNumber = caseNumberIn(line);
      return { ok: true, summary: `kicked <@${input.member}>${caseNote(caseNumber)}`, data: { case: caseNumber }, cardLine: line };
    }
    const member = await memberStillHere(ctx, input.member);
    requireSoftban(ctx, member);
    const { caseNumber, lifted } = await softbanMember(ctx.client.db, member, {
      moderator: ctx.member.user,
      reason,
      deleteDays: input.days,
      settings: ctx.settings,
      auditReason: auditReason(ctx.auditReason, reason),
    });
    const still = lifted ? "" : ". They are still banned: I couldn't lift the ban yet and keep trying every 10 minutes";
    return { ok: true, summary: `removed <@${input.member}> and deleted their last ${plural(input.days, "day")} of messages${caseNote(caseNumber)}${still}`, data: { case: caseNumber, lifted } };
  },
};

// ───────────────────────────────────────────────────────────── set_nickname

const nicknameInput = z.object({ member: z.string(), nickname: z.string() }).strict();
const nicknameUndo = z.object({
  target: z.object({ kind: z.literal("member"), id: z.string(), label: z.string() }),
  before: z.object({ nickname: z.string().nullable() }),
  after: z.object({ nickname: z.string().nullable() }),
});

function requireNicknameTarget(ctx: ToolContext, member: Awaited<ReturnType<typeof resolveMember>>): void {
  requireMemberTarget(ctx, member, { rule: "affect", allowSelf: true, protectedApplies: true, botNeeds: "manage" });
}

const setNickname: AgentTool<z.infer<typeof nicknameInput>, { member: string; nickname: string | null; before: string | null }> = {
  name: "set_nickname",
  group: "members",
  description: "Change a member's nickname, or reset it with an empty name. The asker may rename themselves.",
  inputSchema: toolSchema({ member: p.str(`${MEMBER_REF}; "me" for the asker`), nickname: p.str("The new nickname, up to 32 characters; empty string to reset it") }),
  input: nicknameInput,
  modes: MODES,
  minRank: "admin",
  askerPerms: ["ManageNicknames"],
  botPerms: ["ManageNicknames"],
  risk: "low",
  commands: [],
  targetRule: "affect",
  async prepare(input, ctx) {
    const member = await resolveMember(ctx, input.member, { exact: true, allowSelf: true });
    if (member.id === ctx.member.id && isServerOwner(ctx)) throw new ToolRefusal("owner", "Discord doesn't let bots rename the server owner; change it in your server profile.");
    requireNicknameTarget(ctx, member);
    const wanted = input.nickname.replace(/\s+/g, " ").trim();
    if (wanted.length > NICK_MAX) throw new ToolRefusal("invalid", `Nicknames are ${NICK_MAX} characters at most.`);
    const nickname = wanted ? checkPostText(ctx, wanted) : null;
    if (member.nickname === nickname) throw new ToolRefusal("invalid", nickname === null ? `<@${member.id}> has no nickname.` : `<@${member.id}> is already called that.`);
    return {
      input: { member: member.id, nickname, before: member.nickname },
      summary: nickname === null ? `reset the nickname of <@${member.id}>` : `rename <@${member.id}> to ${quoted(nickname)}`,
      risk: "low",
      targets: [targetOf(member)],
      effect: stepEffect({}),
    };
  },
  async execute({ input, targets }, ctx) {
    const { line } = await legacy(ctx, { type: "set_nickname", args: { member: input.member, ...(input.nickname === null ? {} : { name: input.nickname }) } });
    return {
      ok: true,
      summary: input.nickname === null ? `reset the nickname of <@${input.member}>` : `renamed <@${input.member}>`,
      cardLine: line,
      undo: fieldUndo("set_nickname", targets[0]!, { nickname: input.before }, { nickname: input.nickname }, `give <@${input.member}> the nickname they had`),
    };
  },
  async prepareUndo(data, ctx) {
    const plan = undoData(nicknameUndo, data);
    const row = await undoneRow(ctx);
    const member = await memberStillHere(ctx, plan.target.id);
    requireNicknameTarget(ctx, member);
    if (driftFields({ nickname: member.nickname }, plan as FieldUndoData).skipped.length) throw new ToolRefusal("drift", `Changed since: <@${member.id}> has another nickname now.`);
    await requireNoNewerAction(ctx, row, [member.id]);
    return {
      input: plan as JsonValue,
      summary: `give <@${member.id}> the nickname they had`,
      risk: "low",
      targets: [targetOf(member)],
      effect: stepEffect({ restores: true }),
    };
  },
  async undo(prepared: Prepared, ctx) {
    const plan = undoData(nicknameUndo, prepared.input);
    const member = await memberStillHere(ctx, plan.target.id);
    await member.setNickname(plan.before.nickname, auditReason(ctx.auditReason, "undo"));
    return { ok: true, summary: `gave <@${member.id}> the nickname they had` };
  },
};

export const MODERATION_TOOLS = [warnMember, timeoutMember, removeTimeout, kickMember, setNickname];
