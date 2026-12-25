// Undo (design.md §1.9), from a button or from undo_recent. Each action is prepared again through core as the person
// who undoes it: they asked for it or outrank whoever did, it is still the way ZARU left it, and its own risk decides.
// A low reverse runs at once, newest first; a confirm one goes on a card for that person, with everything older after
// it, so the order stays. What can't be undone is named with its reason.
import { randomInt } from "node:crypto";
import { MessageFlags, type ButtonInteraction, type Guild, type GuildTextBasedChannel, type Message } from "discord.js";
import type { KnoxClient } from "../../../client.js";
import { logger } from "../../../logger.js";
import { postAuditLog } from "../audit.js";
import { ToolRefusal } from "../errors.js";
import { AGENT_LIMITS, agentCaps } from "../flags.js";
import { agentRankOf, outranksRank } from "../gate.js";
import { loadGovernance } from "../governance/policy-cache.js";
import { discordCode } from "../resolve.js";
import { agentRuntime } from "../runtime.js";
import { cut } from "../sanitize.js";
import { contextBaseFor, executeStep, prepareUndoStep } from "../step.js";
import { RISK_ORDER, type ActionRow, type AgentStore, type ExecutedStep, type PlanRecord, type PlannedStep, type RiskClass, type ToolContextBase } from "../types.js";
import { checkPlanVelocity } from "../velocity.js";
import { NO_PINGS, approvalCard, bindCard, cardColor, closedCard, editMessage, filesOf, findMessage, isPersonal, rowsOf, safeLine, tell, undoButtonId, withPlanCard, withUndone, withoutButtons } from "./cards.js";

const EXPIRED = "Undo has expired for this.";
const ALREADY = "That was already undone, or an undo is running.";
const NEEDS_CARD = "it needs your OK on a card now; ask for it again";
const CARD_FULL = `one card holds ${AGENT_LIMITS.agent.maxQueuedSteps} steps; undo the rest after this one`;
const NO_CARD_NOW = "I can't keep an approval card right now; try again in a minute";
const CARD_NOT_POSTED = "I couldn't post its card in this channel";
const TAINTED_ALARM = "it switches off or moves an alarm, and I read other people's text in this conversation; ask for it again in a new message, without using reply";
const INSTRUCTION_MAX = 500;

export type UndoReport = {
  /** `detail`: what its tool adds for people */
  undone: Array<{ action: ActionRow; line: string; detail?: string }>;
  skipped: Array<{ action: ActionRow; reason: string }>;
  /** what else belongs in the answer and on the card: "there may be older ones" */
  notes: string[];
  /** what waits for a tap: confirm-class reverses, and everything older than the first of them */
  card: { plan: PlanRecord; message: Message } | null;
};

type Prepared = Extract<Awaited<ReturnType<typeof prepareUndoStep>>, { ok: true }>;

const newestFirst = (actions: readonly ActionRow[]): ActionRow[] => [...new Map(actions.map((a) => [a.id, a])).values()].sort((a, b) => b.id - a.id);

export const canUndoNow = (action: ActionRow): boolean => action.undo !== null && action.undoState === "available" && (action.undoExpiresAt === null || action.undoExpiresAt.getTime() > Date.now());

const hasExpired = (action: ActionRow): boolean => action.undoState === "expired" || (action.undoState === "available" && !canUndoNow(action));

// ───────────────────────────────────────────────────────────── one reverse, now

/** why a step didn't work: its line without the mark and the summary in front */
function whyOf({ line, summary }: ExecutedStep): string {
  const head = `❌ ${summary}: `;
  return line.startsWith(head) ? line.slice(head.length) : line.replace(/^❌ /, "");
}

/** core takes the Undo itself, once nothing else speaks against it, and gives it back when it fails */
async function reverseNow(action: ActionRow, prep: Prepared, presserId: string, cleared: RiskClass): Promise<{ line: string; detail?: string } | { reason: string }> {
  const { data } = action.undo!;
  const { executed, outcome, riskRose } = await executeStep({ tool: prep.tool, rawInput: data, prepared: prep.prepared, ctx: prep.ctx, requesterId: presserId, queuedRisk: cleared, undo: { actionId: action.id, data, claim: true } });
  if (executed.ok) return { line: outcome?.summary ?? executed.summary, detail: outcome?.cardLine };
  return { reason: riskRose ? NEEDS_CARD : whyOf(executed) };
}

/**
 * The reason to give for an older action that can't be undone while a newer one here, which touched what its undo acts
 * on, still stands: that one goes first. The tool compares with what the newer one left behind, so its own "Changed
 * since" would read as if someone else had changed it. Any other reason stays, as it may have nothing to do with that
 */
export function orUndoFirst(reason: string, action: ActionRow, newer: readonly ActionRow[]): string {
  // core names the action it found; a tool that looked at the live state first doesn't
  const named = /^Changed since: a newer ZARU action \(#(\d+)\)/.exec(reason)?.[1];
  const ids = action.createdIds.length ? action.createdIds : action.targetIds;
  const covers = (row: ActionRow): boolean => ids.length > 0 && ids.every((id) => row.targetIds.includes(id) || row.progressIds.includes(id));
  const first = newer.find((row) => (named ? row.id === Number(named) : covers(row)));
  if (!first || !canUndoNow(action)) return reason;
  // what a delete took comes back under a new id, so this one has nothing left to act on
  if (first.undo?.tool === "restore_deleted" && first.tool !== "restore_deleted") return `action #${first.id} brings it back as it was right before the delete, with this change still in it; check it afterwards`;
  const newerStep = `a newer step here (action #${first.id}) touches the same thing`;
  if (/^Changed since\b/.test(reason)) return `${newerStep} and must be undone first; ask again after that`;
  return `${reason.replace(/\.$/, "")}; ${newerStep}, so this may change once that one is undone`;
}

// ───────────────────────────────────────────────────────────── the card for the others

/** 10 base36 characters, as every plan id */
function planId(): string {
  let id = "";
  for (let i = 0; i < 10; i++) id += randomInt(36).toString(36);
  return id;
}

/** how many steps from the front this person's limits allow: all of them, or the newest that fit, with the reason */
async function withinLimits(steps: readonly Prepared[]): Promise<{ count: number; reason: string | null }> {
  const ctx = steps[0]!.ctx;
  const fits = async (n: number): Promise<string | null> => {
    try {
      await checkPlanVelocity(ctx, steps.slice(0, n).flatMap((s) => s.prepared.velocity ?? []));
      return null;
    } catch (err) {
      if (err instanceof ToolRefusal) return err.reason;
      throw err;
    }
  };
  const reason = await fits(steps.length);
  if (reason === null) return { count: steps.length, reason: null };
  let [low, high] = [0, steps.length];
  while (high - low > 1) {
    const middle = (low + high) >> 1;
    if ((await fits(middle)) === null) low = middle;
    else high = middle;
  }
  return { count: low, reason };
}

const NAMES_ROOM = 420;
/** how many reasons a card or an answer gives before it only counts the rest */
const REASONS_MAX = 6;

/** as many of these as fit in `room`, and how many more there are; the first is always there */
export function listed(items: readonly string[], separator: string, room: number): string {
  let shown = Math.min(1, items.length);
  while (shown < items.length && items.slice(0, shown + 1).join(separator).length <= room) shown++;
  const more = items.length - shown;
  return `${items.slice(0, shown).join(separator)}${more ? ` and ${more} more` : ""}`;
}

/** What was left out, one line per reason, so that a long list of names never cuts the reason off. */
export function byReason(skipped: UndoReport["skipped"], max = REASONS_MAX, words: (summary: string) => string = (summary) => summary): string[] {
  const groups = new Map<string, string[]>();
  for (const { action, reason } of skipped) {
    const key = reason.replace(/\.$/, "");
    groups.set(key, [...(groups.get(key) ?? []), `${words(action.summary)} (action #${action.id})`]);
  }
  const all = [...groups];
  const shown = all.length > max ? all.slice(0, max - 1) : all;
  const lines = shown.map(([reason, names]) => (names.length === 1 ? `${names[0]}: ${reason}` : `${reason}: ${listed(names, ", ", NAMES_ROOM)}`));
  const more = all.slice(shown.length).reduce((sum, [, names]) => sum + names.length, 0);
  return more ? [...lines, `${more} more, for other reasons`] : lines;
}

/** Never throws: some reverses may have run already, and what happened to every action has to reach the presser. */
async function postUndoCard(
  queued: ReadonlyArray<{ action: ActionRow; prep: Prepared }>,
  report: UndoReport,
  input: { base: ToolContextBase; presserId: string; store: AgentStore; instruction: string; tainted: boolean },
): Promise<void> {
  const { base, presserId, store } = input;
  const max = AGENT_LIMITS.agent.maxQueuedSteps;
  const kept = queued.slice(0, max);
  const over: UndoReport["skipped"] = queued.slice(max).map(({ action }) => ({ action, reason: CARD_FULL }));
  let plan: PlanRecord | null = null;
  let message: Message | null = null;
  try {
    const { count, reason } = await withinLimits(kept.map((q) => q.prep));
    over.push(...kept.slice(count).map(({ action }) => ({ action, reason: reason ?? "it passes your limits" })));
    const onCard = kept.slice(0, count);
    if (!onCard.length) {
      report.skipped.push(...over);
      return;
    }

    // each step is the reverse of one action, undone in this order when the card is approved
    const firstConfirm = onCard.findIndex(({ prep }) => prep.prepared.risk === "confirm");
    const steps = onCard.map(({ action, prep }, i): PlannedStep => {
      const why = prep.prepared.risk === "confirm" ? "risk" : firstConfirm !== -1 && i > firstConfirm ? "after_queued" : "forced";
      return { step: i + 1, tool: prep.tool.name, rawInput: action.undo!.data, prepared: prep.prepared, why, undoOf: action.id };
    });
    plan = await store.plans.create({
      id: planId(),
      guildId: base.guild.id,
      channelId: base.channel.id,
      requesterId: presserId,
      turnId: base.turnId,
      instruction: cut(input.instruction, INSTRUCTION_MAX),
      steps,
      tainted: input.tainted,
      taintSources: [],
      askedAt: Date.now(),
      attachments: [],
      replyVisibility: "public",
      ttlMinutes: agentCaps().confirmTtlMinutes,
    });
    const left = byReason([...report.skipped, ...over]).map((group) => `Left out: ${group}`);
    const { embed, buttons, file } = approvalCard(plan, { color: await cardColor(base.client, base.guild.id), notes: [...left, ...report.notes], sendsFile: true });
    message = await base.channel.send({ embeds: [embed.setTitle("Undo these steps?")], components: rowsOf(buttons), ...filesOf(file), allowedMentions: NO_PINGS });
    if (!(await bindCard(store, plan, message))) throw new Error("the place of the card could not be stored");
    report.skipped.push(...over);
    report.card = { plan, message };
  } catch (err) {
    logger.warn({ err, planId: plan?.id }, "could not post an undo card");
    if (plan) await store.plans.cancel(plan.id, plan.guildId, presserId).catch(() => false);
    if (plan && message) await takeBack(message, plan.id);
    const reason = plan && !message ? CARD_NOT_POSTED : NO_CARD_NOW;
    for (const { action } of queued) report.skipped.push({ action, reason });
  }
}

/** a card nobody can approve goes away; when Discord keeps it, it loses its buttons */
async function takeBack(message: Message, plan: string): Promise<void> {
  try {
    await message.delete();
  } catch (err) {
    logger.debug({ err, planId: plan }, "could not delete an undo card");
    await editMessage(message, (now) => withPlanCard(now, plan, closedCard(plan, `${NO_CARD_NOW}.`)));
  }
}

// ───────────────────────────────────────────────────────────── a set of actions

/**
 * Undoes these actions for the presser, newest first. "run": low reverses run at once and the rest goes on a card;
 * "card": all of them go on one card (a time window, an alarm, or more than one step can show); "cleared": an
 * undo_recent step that may run, so everything up to `cleared` runs and nothing new goes on a card. Ids of another
 * guild are never here: the store looked them up with this one.
 */
export async function runUndo(input: {
  actions: readonly ActionRow[];
  base: ToolContextBase;
  presserId: string;
  store: AgentStore;
  signal: AbortSignal;
  mode: "run" | "card" | "cleared";
  cleared?: RiskClass;
  instruction: string;
  tainted?: boolean;
  /** actions found but not undoable, to be named with the others */
  leftOut?: UndoReport["skipped"];
  notes?: readonly string[];
}): Promise<UndoReport> {
  const { base, presserId, store, signal, mode } = input;
  const cleared = mode === "cleared" ? (input.cleared ?? "low") : "low";
  const report: UndoReport = { undone: [], skipped: [...(input.leftOut ?? [])], notes: [...(input.notes ?? [])], card: null };
  const queued: Array<{ action: ActionRow; prep: Prepared }> = [];
  for (const action of newestFirst(input.actions)) {
    if (signal.aborted) {
      report.skipped.push({ action, reason: "stopped before it ran" });
      continue;
    }
    const prep = await prepareUndoStep({ action, base, presserId, signal, store });
    if (!prep.ok) {
      report.skipped.push({ action, reason: orUndoFirst(prep.error, action, queued.map((q) => q.action)) });
      continue;
    }
    // core would refuse it on Approve, and with it everything after it on the card
    if (input.tainted && prep.prepared.effect?.alarm) {
      report.skipped.push({ action, reason: TAINTED_ALARM });
      continue;
    }
    const waits = RISK_ORDER[prep.prepared.risk] > RISK_ORDER[cleared];
    if (mode === "cleared" && waits) {
      report.skipped.push({ action, reason: NEEDS_CARD });
      continue;
    }
    if (mode === "card" || waits || queued.length) {
      queued.push({ action, prep });
      continue;
    }
    const result = await reverseNow(action, prep, presserId, cleared);
    if ("line" in result) report.undone.push({ action, ...result });
    else report.skipped.push({ action, reason: result.reason });
  }
  if (queued.length) await postUndoCard(queued, report, { base, presserId, store, instruction: input.instruction, tainted: input.tainted ?? false });
  return report;
}

/**
 * "undone: …; skipped: …", for the presser and for Claude: ids only, never a member's name. A long list ends in "and N more", so
 * what was skipped always follows. For Claude `words` is withoutTyped: a stored reason may be someone else's text
 */
export function reportLines(report: UndoReport, room = 900, words: (summary: string) => string = (summary) => summary): string[] {
  const lines: string[] = [];
  if (report.undone.length) lines.push(`↩️ Undone: ${listed(report.undone.map((u) => words(u.line.replace(/\.$/, ""))), "; ", room)}.`);
  if (report.card) {
    const n = report.card.plan.steps.length;
    lines.push(`${n} undo step${n === 1 ? " needs" : "s need"} an OK on a card for <@${report.card.plan.requesterId}>: ${report.card.message.url}`);
  }
  if (report.skipped.length) lines.push(`Skipped: ${byReason(report.skipped, REASONS_MAX, words).join("; ")}.`);
  return [...lines, ...report.notes];
}

// ───────────────────────────────────────────────────────────── who

/** the presser asked for it, owns the server, or their live rank is strictly higher; "unknown" when Discord can't say */
export async function mayActFor(guild: Guild, client: KnoxClient, presserId: string, requesterId: string): Promise<boolean | "unknown"> {
  if (presserId === requesterId || presserId === guild.ownerId) return true;
  try {
    // a co-owner's rank stands in the server's own AI settings; without them it counts as the rank below
    const [{ permissionRows }] = await Promise.all([client.guildConfig.get(guild.id), loadGovernance(client, guild.id)]);
    const presser = agentRankOf(await guild.members.fetch({ user: presserId, force: true }), permissionRows);
    const requester = await guild.members.fetch({ user: requesterId, force: true }).then(
      (member) => agentRankOf(member, permissionRows),
      (err: unknown) => {
        // someone who left has no rank here any more
        if (discordCode(err) === 10007) return "member" as const;
        throw err;
      },
    );
    return outranksRank(presser, requester);
  } catch (err) {
    logger.debug({ err, guildId: guild.id }, "could not compare ranks for an AI button");
    return "unknown";
  }
}

// ───────────────────────────────────────────────────────────── the cards those actions came from

/** the Done block an immediate action is in, for an undo that doesn't come from its own button; after a restart that block stays as it was */
const doneAt = new Map<number, Message>();
const DONE_KEPT = 200;

export function rememberDone(message: Message, actionIds: readonly number[]): void {
  for (const id of actionIds) if (!doneAt.has(id)) doneAt.set(id, message);
  for (const id of doneAt.keys()) if (doneAt.size > DONE_KEPT) doneAt.delete(id);
}

/** the same mark in the Done blocks of immediate actions, where this process knows them */
async function markDoneBlocks(guild: Guild, store: AgentStore, actions: readonly ActionRow[], by: string): Promise<void> {
  const blocks = new Map<string, { message: Message; turnId: string; steps: Set<number> }>();
  for (const action of actions) {
    const message = doneAt.get(action.id);
    if (!message || !action.turnId || action.planId) continue;
    doneAt.delete(action.id);
    const block = blocks.get(message.id) ?? { message, turnId: action.turnId, steps: new Set<number>() };
    blocks.set(message.id, block);
    block.steps.add(action.step);
  }
  for (const { message, turnId, steps } of blocks.values()) {
    const left = await actionsFor(store, guild.id, { kind: "t", id: turnId }).then(
      (rows) => rows.some(canUndoNow),
      () => true,
    );
    void editMessage(message, (now) => withUndone(now, { turnId }, steps, by, !left));
  }
}

/** "↩️ undone by <@x>" on the cards and Done blocks of these actions; the last one takes the Undo button away */
export async function markUndone(guild: Guild, store: AgentStore, actions: readonly ActionRow[], by: string): Promise<void> {
  await markDoneBlocks(guild, store, actions, by);
  const byPlan = new Map<string, Set<number>>();
  for (const action of actions) if (action.planId) byPlan.set(action.planId, (byPlan.get(action.planId) ?? new Set()).add(action.step));
  for (const [id, steps] of byPlan) {
    try {
      const plan = await store.plans.get(guild.id, id);
      const message = plan && (await findMessage(guild, plan.cardChannelId, plan.cardMessageId));
      if (!message) continue;
      const left = await store.actions.recent(guild.id, { planId: id, undoable: true, limit: 1 });
      void editMessage(message, (now) => withUndone(now, { planId: id }, steps, by, left.length === 0));
    } catch (err) {
      logger.debug({ err, planId: id }, "could not mark an undone step on its card");
    }
  }
}

// ───────────────────────────────────────────────────────────── the button

export type UndoScope = { kind: "a"; id: number } | { kind: "p" | "t"; id: string };

/** the actions behind an Undo button, looked up in this guild only */
async function actionsFor(store: AgentStore, guildId: string, scope: UndoScope): Promise<ActionRow[]> {
  if (scope.kind === "a") {
    const row = await store.actions.get(guildId, scope.id);
    return row ? [row] : [];
  }
  if (scope.kind === "p") return store.actions.recent(guildId, { planId: scope.id, limit: 100 });
  // a turn's own steps; the ones on its card have [Undo all] there
  return (await store.actions.recent(guildId, { turnId: scope.id, limit: 100 })).filter((row) => row.planId === null);
}

/** [Undo] and [Undo all] */
export async function pressUndo(interaction: ButtonInteraction<"cached">, client: KnoxClient, scope: UndoScope): Promise<void> {
  const runtime = agentRuntime();
  const { guild, user, message } = interaction;
  if (!runtime) return tell(interaction, "ZARU's AI is off right now, so this can't be undone from here.");
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const answer = (content: string) => interaction.editReply({ content: cut(content, 2_000), allowedMentions: NO_PINGS });
  const { store } = runtime;

  const rows = await actionsFor(store, guild.id, scope);
  const open = rows.filter(canUndoNow);
  if (!open.length) {
    const once = rows.filter((row) => row.undo !== null);
    void editMessage(message, (now) => withoutButtons(now, [interaction.customId]));
    await answer(once.some(hasExpired) || !rows.length ? EXPIRED : once.length ? ALREADY : "That can't be undone.");
    return;
  }

  const channel = interaction.channel ?? ((await guild.channels.fetch(interaction.channelId)) as GuildTextBasedChannel);
  const presser = await guild.members.fetch({ user: user.id, force: true });
  const turnId = open[0]!.turnId ?? "undo";
  const instruction = `undo ${open.length === 1 ? open[0]!.summary : `${open.length} steps`}`;
  const base = await contextBaseFor({ client, guild, channel, member: presser, turnId, instruction, replyVisibility: "private" });
  // what ran and can't be taken back is named too: "Undo all" sounds as if it were
  const leftOut = rows.filter((row) => row.status === "done" && (row.undo === null || hasExpired(row))).map((action) => ({ action, reason: action.undo === null ? "it can't be undone" : "its Undo has expired" }));
  const report = await runUndo({ actions: open, base, presserId: user.id, store, signal: new AbortController().signal, mode: "run", instruction, leftOut });
  if (scope.kind === "t") rememberDone(message, report.card?.plan.steps.flatMap((step) => step.undoOf ?? []) ?? []);

  const undone = report.undone.map((u) => u.action);
  if (undone.length) {
    const left = (await actionsFor(store, guild.id, scope).catch(() => rows)).some(canUndoNow);
    const steps = new Set(undone.map((a) => a.step));
    if (scope.kind === "p") void editMessage(message, (now) => withUndone(now, { planId: scope.id }, steps, user.id, !left));
    else if (undone[0]!.planId) void markUndone(guild, store, undone, user.id);
    else {
      void editMessage(message, (now) => withUndone(now, { turnId: undone[0]!.turnId ?? "" }, steps, user.id, !left, scope.kind === "a" ? undoButtonId("a", scope.id) : null));
      // pressed in a private reply: what the turn did for all to see is in the channel
      void markDoneBlocks(guild, store, undone.filter((action) => doneAt.get(action.id)?.id !== message.id), user.id);
    }
    await logUndo(guild, client, { presserId: user.id, turnId, report });
  }

  const reasons = new Set(report.skipped.filter((s) => !leftOut.includes(s)).map((s) => s.reason));
  const refusedAll = !undone.length && !report.card && reasons.size === 1;
  await answer(refusedAll ? asSentence([...reasons][0]!) : reportLines(report).map(safeLine).join("\n"));
}

const asSentence = (reason: string): string => `${reason.charAt(0).toUpperCase()}${reason.slice(1)}`;

/** one mod-log embed for one press */
async function logUndo(guild: Guild, client: KnoxClient, input: { presserId: string; turnId: string; report: UndoReport }): Promise<void> {
  try {
    const { settings } = await client.guildConfig.get(guild.id);
    const forStaff = ({ action }: { action: ActionRow }): boolean => !isPersonal(action.tool);
    const lines = [
      ...input.report.undone.filter(forStaff).map(({ action, line }) => `↩️ ${safeLine(line)} (action #${action.id}, asked by <@${action.requesterId}>)`),
      ...input.report.skipped.filter(forStaff).map(({ action, reason }) => `⏭ ${safeLine(action.summary)}: ${safeLine(reason)}`),
    ];
    if (!lines.length) return;
    await postAuditLog(guild, settings, { title: "undo", askerId: input.presserId, turnId: input.turnId, lines });
  } catch (err) {
    logger.debug({ err, guildId: guild.id }, "could not log an undo");
  }
}
