// undo_recent (design.md §2.7): "undo that". It reverses only what ZARU's AI recorded, through the same path as the
// Undo button. prepare() binds the action ids, so what a card showed is what Approve undoes.
import { z } from "zod";
import { isGainLine } from "../access-diff.js";
import { ToolRefusal } from "../errors.js";
import { stepEffect } from "../policy.js";
import { lowerEnum, maxRisk, p, toolSchema } from "../registry.js";
import { resolveUser } from "../resolve.js";
import { cut, label, withoutTyped } from "../sanitize.js";
import { prepareUndoStep } from "../step.js";
import type { ActionRow, AgentTool, AnyAgentTool, Prepared, RiskClass, StepEffect, TargetRef, ToolContext } from "../types.js";
import { cutLine, isPersonal } from "./cards.js";
import { byReason, canUndoNow, listed, markUndone, mayActFor, orUndoFirst, reportLines, runUndo, type UndoReport } from "./undo-runner.js";

const NAME = "undo_recent";
const SCOPES = ["last", "turn", "action", "window"] as const;
type Input = { scope: (typeof SCOPES)[number]; action_id: number; requester: string; hours: number };
/** actions found but not undoable now, to be named in the result */
type LeftOut = Array<{ id: number; reason: string }>;
/** `ownCard`: the step only posts a card, with one step per action, since one line can't show them all */
type Bound = { scope: "last" | "turn" | "action"; actionIds: number[]; leftOut: LeftOut; ownCard: boolean } | { scope: "window"; requesterId: string; hours: number };

const NOTHING = "There's nothing left to undo: it was undone already, can't be undone, or its Undo has expired (24 hours).";
/** the newest rows of one person a window looks at; a card holds 25 steps */
const WINDOW_ROWS = 100;
const OLDER_ONES = "There may be older ones; ask again after this card.";
const OLDER_NOT_LOOKED_AT = `I only looked at the newest ${WINDOW_ROWS} records for what can't be undone; there may be older ones.`;

/** What one step on a card shows even when the card is full. Several reverses past this get a card of their own */
const SUMMARY_FITS = 300;
const WARNINGS_FIT = 8;
const LASTING_FITS = 160;
/** what the card shows of a step's access lines and warnings at most */
const ACCESS_MAX = 8;
const WARNINGS_MAX = 10;
const SUMMARY_MAX = 900;
/** what a finished step says about each of the things it undid, before "and N more" */
const UNDONE_ROOM = 300;

const input = z
  .object({ scope: lowerEnum(SCOPES), action_id: z.number().int().min(0), requester: z.string().max(100), hours: z.number().int() })
  .strict()
  .superRefine((value, issues) => {
    if (value.scope === "action" && value.action_id < 1) issues.addIssue({ code: "custom", path: ["action_id"], message: "scope action needs the action's id from recent_actions" });
    if (value.scope === "window" && (value.hours < 1 || value.hours > 24)) issues.addIssue({ code: "custom", path: ["hours"], message: "hours must be 1 to 24" });
  });

async function actionsFor(scope: Exclude<Input["scope"], "window">, actionId: number, ctx: ToolContext): Promise<ActionRow[]> {
  const guildId = ctx.guild.id;
  if (scope === "action") {
    const row = await ctx.store.actions.get(guildId, actionId);
    if (!row) throw new ToolRefusal("not_found", `I can't find action #${actionId} on this server. recent_actions lists them.`);
    return [row];
  }
  const [last] = await ctx.store.actions.recent(guildId, { requesterId: ctx.member.id, undoable: true, limit: 1 });
  if (!last) throw new ToolRefusal("not_found", NOTHING);
  if (scope === "last" || !last.turnId) return [last];
  return ctx.store.actions.recent(guildId, { requesterId: ctx.member.id, turnId: last.turnId, undoable: true, limit: 50 });
}

/** the stored ids again, in this server only */
async function boundActions(ids: readonly number[], ctx: ToolContext): Promise<ActionRow[]> {
  const rows = await Promise.all(ids.map((id) => ctx.store.actions.get(ctx.guild.id, id)));
  return rows.filter((row): row is ActionRow => row !== null);
}

const MORE_CHANGES = /^\(and (\d+) more changes\)$/;

/** every access line, or the first ones (gains before the rest) and how many more there are, in the words core looks for when it compares a step with its card */
function accessOf(effects: readonly StepEffect[]): string[] {
  const lines = effects.flatMap((effect) => effect.access);
  const all = [...new Set(lines.filter((line) => !MORE_CHANGES.test(line)))];
  const cutBefore = lines.reduce((sum, line) => sum + Number(MORE_CHANGES.exec(line)?.[1] ?? 0), 0);
  if (!cutBefore && all.length <= ACCESS_MAX) return all;
  const shown = [...all.filter(isGainLine), ...all.filter((line) => !isGainLine(line))].slice(0, ACCESS_MAX - 1);
  return [...shown, `(and ${cutBefore + all.length - shown.length} more changes)`];
}

type Reverse = { action: ActionRow; prepared: Prepared };

/**
 * What all of them give, each beside its action. Core refuses a step whose `gains` differ from its card's; one reverse
 * less gives nothing more, so what the card `showed` then stays as it was
 */
function gainsOf(steps: readonly Reverse[], showed: string | undefined): string {
  const gains = steps.flatMap(({ action, prepared }) => (prepared.effect?.gains ? [`${action.id}:${prepared.effect.gains}`] : []));
  const known = new Set(showed?.split("\n"));
  return showed && gains.every((one) => known.has(one)) ? showed : gains.join("\n");
}

/** the reverses together: whatever one of them does, the step does. Each runs on its own, so they don't add up to a mass step */
function effectOf(steps: readonly Reverse[], showed: StepEffect | undefined): StepEffect {
  // a reverse without an effect counts as a grant, as in core
  const effects = steps.map(({ prepared }) => prepared.effect ?? stepEffect({ grants: true }));
  const any = (key: "grants" | "lowers" | "raises" | "destroys" | "punishes" | "alarm") => effects.some((effect) => effect[key]);
  const lowering = effects.filter((effect) => effect.lowers);
  return stepEffect({
    grants: any("grants"),
    lowers: any("lowers"),
    raises: any("raises"),
    destroys: any("destroys"),
    punishes: any("punishes"),
    alarm: any("alarm"),
    fanout: Math.max(1, ...effects.map((effect) => effect.fanout)),
    restores: lowering.length > 0 && lowering.every((effect) => effect.restores),
    access: accessOf(effects),
    gains: gainsOf(steps, showed?.gains),
  });
}

/** whether one step on a card can show all these reverses: every summary, access line, warning and text to be posted */
function fitsOneStep(steps: readonly Prepared[], effect: StepEffect, leftOut: number): boolean {
  if (steps.length === 1) return true;
  return (
    steps.map((step) => step.summary).join("; ").length <= SUMMARY_FITS &&
    steps.map((step) => step.irreversible ?? "").join("; ").length <= LASTING_FITS &&
    !effect.access.some((line) => MORE_CHANGES.test(line)) &&
    steps.flatMap((step) => step.warnings ?? []).length + leftOut <= WARNINGS_FIT &&
    steps.every((step) => !step.text && (step.count ?? 0) <= 1)
  );
}

const rowTargets = (actions: readonly ActionRow[]): TargetRef[] => actions.map((action) => ({ kind: "zaru_row", id: `action:${action.id}`, label: `action #${action.id}` }));

/** the step that only posts a card: nothing is undone before that card is approved */
function ownCardStep(scope: "last" | "turn" | "action", actions: readonly ActionRow[]): Prepared<Bound> {
  if (!actions.some(canUndoNow)) throw new ToolRefusal("drift", NOTHING);
  return {
    input: { scope, actionIds: actions.map((action) => action.id), leftOut: [], ownCard: true },
    summary: `post one card for undoing ${actions.length} step${actions.length === 1 ? "" : "s"}, newest first`,
    risk: "low",
    targets: rowTargets(actions),
    effect: stepEffect({}),
  };
}

/**
 * What the undo would do now, from the live server. Its targets are the ledger rows: the step locks its targets while
 * it runs, and each reverse locks its own members, channels and roles inside it. The reverses are counted one by one
 * against the presser's limits when they run, so this step carries no charges of its own.
 * The first time, several reverses that need an OK and don't fit one step go on a card of their own instead, and so
 * does one that switches off an alarm: there it is a step of its own, and the owner hears of it once. A step that is
 * `bound` already stays what its card showed.
 */
async function prepareReverses(scope: "last" | "turn" | "action", found: readonly ActionRow[], ctx: ToolContext, bound: { leftOut: LeftOut; effect: StepEffect | undefined } | null = null): Promise<Prepared<Bound>> {
  const actions = [...found].sort((a, b) => b.id - a.id);
  const steps: Reverse[] = [];
  const refused: Array<{ action: ActionRow; reason: string }> = [];
  for (const action of actions) {
    const step = await prepareUndoStep({ action, base: ctx, presserId: ctx.member.id, signal: ctx.signal, store: ctx.store });
    if (step.ok) steps.push({ action, prepared: step.prepared });
    else refused.push({ action, reason: orUndoFirst(step.error, action, steps.map((s) => s.action)) });
  }
  if (!steps.length) throw new ToolRefusal("drift", refused[0]?.reason ?? NOTHING);
  const reverses = steps.map((s) => s.prepared);
  const risk = reverses.reduce<RiskClass>((highest, reverse) => maxRisk(highest, reverse.risk), "low");
  const effect = effectOf(steps, bound?.effect);
  const leftOut = byReason(refused).map((line) => `Not undone: ${line}`);
  const waits = risk === "confirm" || ctx.tainted();
  // an alarm step in a tainted turn is refused right here by core, not only once its card is approved
  const refusedHere = effect.alarm && ctx.tainted();
  if (!bound && waits && !refusedHere && (effect.alarm || !fitsOneStep(reverses, effect, leftOut.length))) return ownCardStep(scope, actions);

  const lasting = reverses.map((reverse) => reverse.irreversible).filter((line): line is string => !!line);
  const own = reverses.flatMap((reverse) => reverse.warnings ?? []);
  const room = WARNINGS_MAX - leftOut.length;
  const warnings = own.length > room ? [...own.slice(0, room - 1), `and ${own.length - room + 1} more warnings`] : own;
  const [only] = reverses.length === 1 ? reverses : [];
  return {
    input: { scope, actionIds: steps.map(({ action }) => action.id), leftOut: [...(bound?.leftOut ?? []), ...refused.map(({ action, reason }) => ({ id: action.id, reason }))], ownCard: false },
    summary: only ? cut(`undo: ${only.summary}`, SUMMARY_MAX) : `undo: ${listed(reverses.map((reverse) => cutLine(reverse.summary, SUMMARY_FITS)), "; ", SUMMARY_FITS)}`,
    risk,
    targets: rowTargets(steps.map(({ action }) => action)),
    ...(only?.text ? { text: only.text } : {}),
    ...(lasting.length ? { irreversible: cut(lasting.join("; "), 300) } : {}),
    warnings: [...warnings, ...leftOut],
    effect,
  };
}

/** a window of someone's actions: that person, or someone of strictly higher rank */
async function prepareWindow(requesterId: string, hours: number, who: string, ctx: ToolContext): Promise<Prepared<Bound>> {
  const may = await mayActFor(ctx.guild, ctx.client, ctx.member.id, requesterId);
  if (may === "unknown") throw new ToolRefusal("rank", `I can't check <@${requesterId}>'s rank right now; try again in a moment.`);
  if (!may) throw new ToolRefusal("rank", `Only <@${requesterId}>, or someone of higher rank, can undo that.`);
  const { open } = await windowActions(requesterId, hours, ctx);
  if (!open.length) throw new ToolRefusal("not_found", `<@${requesterId}> asked for nothing in the last ${hours} hour${hours === 1 ? "" : "s"} that can still be undone.`);
  return {
    input: { scope: "window", requesterId, hours },
    summary: `post one card that undoes what <@${requesterId}> asked me for in the last ${hours} hour${hours === 1 ? "" : "s"}, newest first`,
    risk: "low",
    // a record, not the person: undoing something done to them must not find this step as a newer action on them
    targets: [{ kind: "zaru_row", id: `window:${requesterId}`, label: who }],
    effect: stepEffect({}),
  };
}

/** what one person asked for in a time window: what can be undone, and what can't, with the reason */
async function windowActions(requesterId: string, hours: number, ctx: ToolContext): Promise<{ open: ActionRow[]; leftOut: UndoReport["skipped"]; notes: string[] }> {
  const filter = { requesterId, sinceHours: hours, limit: WINDOW_ROWS };
  // asked for on their own: refused calls and undo records would push older ones out of the newest rows
  const open = await ctx.store.actions.recent(ctx.guild.id, { ...filter, undoable: true });
  const rows = await ctx.store.actions.recent(ctx.guild.id, filter);
  const listedAlready = new Set(open.map((row) => row.id));
  return {
    open,
    leftOut: rows
      .filter((row) => row.tool !== NAME && row.undoesActionId == null && !listedAlready.has(row.id))
      .filter((row) => !canUndoNow(row) && (row.status === "done" || row.undo !== null) && row.undoState !== "done" && row.undoState !== "running")
      .map((action) => ({ action, reason: action.undo === null ? "it can't be undone" : action.undoState === "failed" ? "an earlier undo of it failed" : "its Undo has expired" })),
    notes: open.length >= WINDOW_ROWS ? [OLDER_ONES] : rows.length >= WINDOW_ROWS ? [OLDER_NOT_LOOKED_AT] : [],
  };
}

const undoRecent: AgentTool<Input, Bound> = {
  name: NAME,
  group: "undo",
  description:
    "Undo ZARU's own recorded actions: last (the asker's latest undoable action), turn (everything from the asker's last request), action (one id from recent_actions), or window (everything one requester asked for in the last N hours, on one card, newest first: the clean-up after someone's account was misused). It only works while Undo is still offered (24 hours), by the person who asked for the action or someone of higher rank, with the permissions the action needed. Things Discord can't restore (deleted messages, kicks) can't be undone.",
  inputSchema: toolSchema({
    scope: p.str("last, turn, action or window", SCOPES),
    action_id: p.int("the action's number from recent_actions; 0 unless scope is action"),
    requester: p.str('window only: whose requests to undo, as a mention, id or @username; "" for the asker'),
    hours: p.int("window only: how many hours back, 1 to 24; 0 otherwise"),
  }),
  input,
  strict: true,
  modes: ["agent"],
  minRank: "mod",
  askerPerms: [],
  botPerms: [],
  risk: "low",
  commands: [],
  targetRule: "none",
  bindsIds: true,
  status: () => "↩️ Checking what can be undone…",

  async prepare({ scope, action_id, requester, hours }, ctx) {
    if (scope !== "window") return prepareReverses(scope, await actionsFor(scope, action_id, ctx), ctx);
    if (!requester.trim()) return prepareWindow(ctx.member.id, hours, label(`@${ctx.member.user.username}`, 40), ctx);
    const who = await resolveUser(ctx, requester);
    return prepareWindow(who.id, hours, who.label, ctx);
  },

  /** the stored ids again, never "the last action" anew: an earlier step of the plan may have become that */
  async recheck(prepared, ctx) {
    const bound = prepared.input;
    if (bound.scope === "window") return prepareWindow(bound.requesterId, bound.hours, prepared.targets[0]?.label ?? "", ctx);
    const rows = await boundActions(bound.actionIds, ctx);
    return bound.ownCard ? ownCardStep(bound.scope, rows) : prepareReverses(bound.scope, rows, ctx, { leftOut: bound.leftOut, effect: prepared.effect });
  },

  async execute(prepared, ctx) {
    const bound = prepared.input;
    const common = { base: ctx, presserId: ctx.member.id, store: ctx.store, signal: ctx.signal, tainted: ctx.tainted() };
    let report: UndoReport;
    if (bound.scope === "window") {
      const { open, leftOut, notes } = await windowActions(bound.requesterId, bound.hours, ctx);
      const instruction = `undo what <@${bound.requesterId}> asked for in the last ${bound.hours} h`;
      report = await runUndo({ ...common, actions: open, leftOut, notes, mode: "card", instruction });
    } else if (bound.ownCard) {
      const n = bound.actionIds.length;
      report = await runUndo({ ...common, actions: await boundActions(bound.actionIds, ctx), mode: "card", instruction: `undo ${n} step${n === 1 ? "" : "s"}` });
    } else {
      const reasons = new Map(bound.leftOut.map(({ id, reason }) => [id, reason]));
      const others = await boundActions([...reasons.keys()], ctx);
      const actions = await boundActions(bound.actionIds, ctx);
      // no card said what stays: an older one may be harmless to undo once the newer ones are, so each is tried in its turn
      const atOnce = ctx.planId === null && prepared.risk === "low";
      const leftOut = atOnce ? [] : others.map((action) => ({ action, reason: reasons.get(action.id)! }));
      report = await runUndo({ ...common, actions: atOnce ? [...actions, ...others] : actions, leftOut, mode: "cleared", cleared: prepared.risk, instruction: prepared.summary });
      await markUndone(ctx.guild, ctx.store, report.undone.map((u) => u.action), ctx.member.id);
    }
    const personal = report.undone.length > 0 && !report.card && [...report.undone, ...report.skipped].every(({ action }) => isPersonal(action.tool));
    const details = report.undone.flatMap(({ detail }) => detail ?? []);
    return { ok: report.undone.length > 0 || report.card !== null, personal, summary: cut(reportLines(report, UNDONE_ROOM, withoutTyped).join(" ") || NOTHING, 1_800), ...(details.length ? { cardLine: details.join("\n") } : {}), sensitive: false };
  },
};

export const UNDO_TOOLS: readonly AnyAgentTool[] = [undoRecent];
