// Approve and Cancel (design.md §1.9). A press claims the plan once, atomically: only the person who asked, in this
// server, on the card's own message, before it expires. Then the plan's total is checked against that person's limits,
// and the steps run one at a time through core's live re-check. The first failure ends it; the card shows what ran.
import type { ButtonInteraction, Guild, GuildTextBasedChannel, Message } from "discord.js";
import type { KnoxClient } from "../../../client.js";
import { logger } from "../../../logger.js";
import { postAuditLog } from "../audit.js";
import { guildJobBusy, withGuildJob } from "../batch.js";
import { ToolRefusal } from "../errors.js";
import { agentFlag } from "../flags.js";
import { aiDiscordPausedUntil, pausedLine } from "../rest-guard.js";
import { agentRuntime } from "../runtime.js";
import { contextBaseFor, createdRegistry, makeToolContext, recheckAndExecute } from "../step.js";
import type { ActionRow, AgentRuntime, PlanRecord, StepResult, ToolContextBase, ToolRegistry } from "../types.js";
import { checkPlanVelocity } from "../velocity.js";
import { cardColor, closedCard, editMessage, isPersonal, progressCard, resultCard, safeLine, tell, withPlanCard, type StepView } from "./cards.js";
import { registerRunningPlan, runningPlansOf } from "./running.js";
import { markUndone } from "./undo-runner.js";

/** a mass job of a few hundred members takes minutes; nothing an approved plan does takes this long */
const PLAN_DEADLINE_MS = 30 * 60_000;

export const CARD_GONE = "This card has expired or already ran.";
export const AI_OFF = "ZARU's AI is off right now, so this button does nothing. Try again later.";
const NO_STAFF_WORK = "ZARU's AI does no staff work right now, so this card can't be approved.";
const NOT_ITS_CARD = "This isn't that plan's own card, so it can't be approved from here.";
const NOT_READY = "I'm still setting this card up. Press it again in a moment.";
const ALREADY_RUNNING = "It's already running.";
const RESTARTING = "I'm restarting. Press it again in a minute.";
const WAITING_FOR_JOB = "Waiting for another big job in this server to finish…";

const editCard = (message: Message, planId: string, card: Parameters<typeof withPlanCard>[2], final = true): Promise<boolean> => editMessage(message, (now) => withPlanCard(now, planId, card), final);

/** who may press Approve or Cancel, and what to say to the others; null when the plan may still be decided here */
async function whyNot(interaction: ButtonInteraction<"cached">, runtime: AgentRuntime, plan: PlanRecord | null, planId: string, verb: "approve" | "cancel"): Promise<string | null> {
  const { message } = interaction;
  if (plan && plan.requesterId !== interaction.user.id) return `Only <@${plan.requesterId}> can ${verb} this.`;
  if (plan?.cardMessageId && plan.cardMessageId !== message.id) return NOT_ITS_CARD;
  if (plan?.status === "running") return ALREADY_RUNNING;
  if (plan?.status === "pending" && plan.expiresAt.getTime() > Date.now()) return plan.cardMessageId ? null : NOT_READY;

  // over: the buttons go, and a card that never ran says why. A finished plan keeps the result it shows
  if (!plan || plan.status === "pending" || plan.status === "expired" || plan.status === "cancelled") {
    const color = await cardColor(interaction.client as unknown as KnoxClient, interaction.guild.id);
    void editCard(message, planId, closedCard(planId, plan?.status === "cancelled" ? "Cancelled." : "Expired. Ask again.", color));
  } else {
    const last = await runtime.store.actions.recent(interaction.guild.id, { planId, undoable: true, limit: 1 }).catch(() => []);
    const results = plan.results.filter((r) => r.step > 0);
    if (results.length) void editCard(message, planId, finishedCard(plan, results, last.length > 0, null, await cardColor(interaction.client as unknown as KnoxClient, interaction.guild.id)));
  }
  return CARD_GONE;
}

/** plans under way, to the last edit of their card */
const runs = new Set<Promise<void>>();
/** why a plan stopped when the bot goes down; from then on none starts */
const GOING_DOWN = "the bot is going down";
let closing = false;

/** the bot is going down: every plan ends after the item it is on, and says so on its card */
export async function stopAllPlans(): Promise<void> {
  closing = true;
  for (const plan of runningPlansOf()) plan.controller.abort(GOING_DOWN);
  await Promise.all(runs);
}

export function resetPlansForTests(): void {
  runs.clear();
  closing = false;
}

/** only takes ZARU's changes back, or only concerns the member who asked: neither is staff work */
const noStaffWork = (plan: PlanRecord): boolean => plan.steps.every((step) => step.undoOf !== undefined || isPersonal(step.tool));

/** Approve: claims the plan and runs it */
export async function approvePlan(interaction: ButtonInteraction<"cached">, client: KnoxClient, planId: string): Promise<void> {
  const runtime = agentRuntime();
  if (!runtime) return tell(interaction, AI_OFF);
  if (closing) return tell(interaction, RESTARTING);
  const { guild, message, user } = interaction;
  await interaction.deferUpdate();
  // no step could run now, and a claimed card is used up: it keeps waiting
  const paused = aiDiscordPausedUntil();
  if (paused) return tell(interaction, pausedLine(paused));
  // a card can be older than the switch
  if (agentFlag() === "members") {
    const plan = await runtime.store.plans.get(guild.id, planId);
    if (plan && !noStaffWork(plan)) return tell(interaction, NO_STAFF_WORK);
  }

  const claimed = await runtime.store.plans.claim({ id: planId, guildId: guild.id, userId: user.id, cardMessageId: message.id });
  if (!claimed) {
    const plan = await runtime.store.plans.get(guild.id, planId);
    const why = await whyNot(interaction, runtime, plan, planId, "approve");
    return tell(interaction, why ?? NOT_READY);
  }
  const run = runPlan({ client, guild, runtime, plan: claimed, message, approverId: user.id });
  runs.add(run);
  await run.finally(() => runs.delete(run));
}

/** Cancel: the person who asked, on the card's own message */
export async function cancelPlan(interaction: ButtonInteraction<"cached">, client: KnoxClient, planId: string): Promise<void> {
  const runtime = agentRuntime();
  if (!runtime) return tell(interaction, AI_OFF);
  const { guild, message, user } = interaction;
  await interaction.deferUpdate();

  const plan = await runtime.store.plans.get(guild.id, planId);
  const why = await whyNot(interaction, runtime, plan, planId, "cancel");
  if (why && why !== NOT_READY) return tell(interaction, why);
  // between the look and this, someone may have approved it: the store decides
  if (!(await runtime.store.plans.cancel(planId, guild.id, user.id))) return tell(interaction, CARD_GONE);
  await editCard(message, planId, closedCard(planId, "Cancelled.", await cardColor(client, guild.id)));
}

// ───────────────────────────────────────────────────────────── running it

function titleFor(plan: PlanRecord, results: readonly StepView[]): string {
  const failed = results.find((r) => !r.ok && !r.skipped);
  if (!failed) return results.some((r) => r.skipped) ? "Not done" : "Done";
  return plan.steps.length > 1 && results.some((r) => r.ok) ? `Stopped at step ${failed.step}` : "Not done";
}

function finishedCard(plan: PlanRecord, results: readonly StepView[], undoable: boolean, note: string | null, color?: string) {
  return resultCard(plan, { title: titleFor(plan, results), note, results, undoable, color });
}

/** the channel the request was made in; the card's own channel when that one is gone */
async function channelOf(guild: Guild, plan: PlanRecord, message: Message): Promise<GuildTextBasedChannel> {
  const asked = guild.channels.cache.get(plan.channelId) ?? (await guild.channels.fetch(plan.channelId).catch(() => null));
  return (asked?.isTextBased() ? asked : message.channel) as GuildTextBasedChannel;
}

/**
 * Mass steps, the ones that bind a list of ids, run one job at a time per server. A plan without one never waits behind
 * them, however many things it touches: a lockdown of every channel has to start now
 */
function isMass(plan: PlanRecord, registry: ToolRegistry): boolean {
  return plan.steps.some((step) => registry.get(step.tool)?.bindsIds === true);
}

/** a claimed plan, from the whole-plan limit check to the result card. Never throws */
export async function runPlan(input: { client: KnoxClient; guild: Guild; runtime: AgentRuntime; plan: PlanRecord; message: Message; approverId: string }): Promise<void> {
  const { client, guild, runtime, plan, message, approverId } = input;
  const { store, registry } = runtime;
  const stop = new AbortController();
  const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(PLAN_DEADLINE_MS)]);
  const done = registerRunningPlan(plan.id, { guildId: guild.id, requesterId: plan.requesterId, controller: stop });
  // claimed just before the bot began to go down
  if (closing) stop.abort(GOING_DOWN);
  const results: StepView[] = [];
  const logLines: string[] = [];
  let undoable = false;
  let note: string | null = null;
  let color: string | undefined;

  const skipRest = (): void => {
    for (const step of plan.steps) {
      if (!results.some((r) => r.step === step.step)) results.push({ step: step.step, ok: false, line: `⏭ ${step.prepared.summary}`, actionId: null, skipped: true });
    }
  };

  try {
    color = await cardColor(client, guild.id);
    const show = (current: number | null, line?: string): void => {
      void editCard(message, plan.id, progressCard(plan, { results, current, note: line ?? null, color }), false);
    };

    let base: ToolContextBase;
    try {
      const member = await guild.members.fetch({ user: plan.requesterId, force: true });
      base = await contextBaseFor({
        client,
        guild,
        channel: await channelOf(guild, plan, message),
        member,
        turnId: plan.turnId,
        instruction: plan.instruction,
        replyVisibility: plan.replyVisibility,
        attachments: plan.attachments,
        askedAt: plan.askedAt,
      });
      // the whole plan against this person's limits, before step 1 (§4.3)
      const ctx = await makeToolContext(base, {
        actorId: plan.requesterId,
        planId: plan.id,
        approverId,
        step: 1,
        created: createdRegistry(),
        signal,
        taint: () => undefined,
        tainted: () => plan.tainted,
        progress: () => undefined,
        store,
        seenIds: null,
      });
      await checkPlanVelocity(ctx, plan.steps.flatMap((step) => step.prepared.velocity ?? []));
    } catch (err) {
      const reason = err instanceof ToolRefusal ? err.reason : "I couldn't check who asked for this right now; ask again in a moment.";
      if (!(err instanceof ToolRefusal)) logger.warn({ err, planId: plan.id }, "could not check an approved plan before it ran");
      note = `❌ Nothing ran. ${reason}`;
      skipRest();
      return;
    }

    const created = createdRegistry();
    const run = async (): Promise<void> => {
      for (const step of plan.steps) {
        if (signal.aborted) return;
        show(step.step);
        const tool = registry.get(step.tool);
        if (!tool) {
          results.push({ step: step.step, ok: false, line: `❌ ${step.prepared.summary}: ZARU can't do that any more.`, actionId: null });
          return;
        }
        const { executed, outcome } = await recheckAndExecute({ tool, step, base, requesterId: plan.requesterId, approverId, planId: plan.id, created, signal, progress: (line) => show(step.step, line), store });
        results.push({ step: step.step, ok: executed.ok, line: executed.line, actionId: executed.actionId, detail: outcome?.cardLine ?? null });
        if (!isPersonal(step.tool)) logLines.push(executed.line, ...(outcome?.logLines ?? []));
        undoable ||= executed.undoable;
        if (!executed.ok) return;
      }
    };
    if (isMass(plan, registry)) {
      if (guildJobBusy(guild.id)) show(null, WAITING_FOR_JOB);
      let started = false;
      const job = withGuildJob(guild.id, () => {
        started = true;
        return run();
      });
      job.catch(() => undefined);
      // Stop also works while it waits: the job then finds the stop and does nothing
      const halted = new Promise<void>((resolve) => {
        const halt = () => (started ? undefined : resolve());
        if (signal.aborted) halt();
        else signal.addEventListener("abort", halt, { once: true });
      });
      await Promise.race([job, halted]);
    } else {
      await run();
    }

    const failed = results.find((r) => !r.ok);
    const stoppedBy = stoppedByOf(stop.signal);
    if (results.length === plan.steps.length) {
      // a mass step ends early and still counts as done
      if (stoppedBy) note = `<@${stoppedBy}> pressed Stop. What was done stays done.`;
    } else {
      if (stoppedBy) note = `Stopped by <@${stoppedBy}>. What was done stays done; the rest didn't run.`;
      else if (stop.signal.reason === GOING_DOWN) note = "A restart stopped this. What was done stays done; the rest didn't run.";
      else if (signal.aborted) note = "This took too long, so I stopped. What was done stays done; the rest didn't run.";
      else if (failed) note = `Step ${failed.step} didn't work, so the steps after it didn't run.`;
    }
    skipRest();
  } catch (err) {
    logger.error({ err, planId: plan.id, guildId: guild.id }, "an approved plan broke off");
    note = "Something went wrong on my side, so I stopped here. Check the last step before asking again.";
    skipRest();
  } finally {
    done();
    const stopped = signal.aborted && results.some((r) => r.skipped);
    await close({ ...input, results, logLines, undoable, note, stopped, down: stop.signal.reason === GOING_DOWN, color }).catch((err: unknown) => logger.error({ err, planId: plan.id }, "could not close an approved plan"));
  }
}

/** an undo card that ran: the cards of the actions it reversed say so */
async function markReversed(guild: Guild, runtime: AgentRuntime, plan: PlanRecord, results: readonly StepView[], by: string): Promise<void> {
  const ids = plan.steps.filter((step) => step.undoOf !== undefined && results.some((r) => r.step === step.step && r.ok)).map((step) => step.undoOf!);
  if (!ids.length) return;
  const rows = await Promise.all(ids.map((id) => runtime.store.actions.get(guild.id, id)));
  await markUndone(guild, runtime.store, rows.filter((row): row is ActionRow => row !== null), by);
}

/** Stop aborts with the id of whoever pressed it */
export function stopReason(userId: string): string {
  return `stopped by ${userId}`;
}
function stoppedByOf(signal: AbortSignal): string | null {
  return signal.aborted ? (/^stopped by (\d{17,20})$/.exec(String(signal.reason))?.[1] ?? null) : null;
}

/** the plan's row, the mod log and the result card */
async function close(input: {
  guild: Guild;
  client: KnoxClient;
  runtime: AgentRuntime;
  plan: PlanRecord;
  message: Message;
  approverId: string;
  results: StepView[];
  logLines: string[];
  undoable: boolean;
  note: string | null;
  stopped: boolean;
  down: boolean;
  color?: string;
}): Promise<void> {
  const { guild, client, runtime, plan, message, approverId, results, note, color } = input;
  const ok = results.every((r) => r.ok);
  const stored: StepResult[] = results.map(({ step, ok: worked, line, actionId, skipped }) => ({ step, ok: worked, line, actionId, ...(skipped ? { skipped } : {}) }));
  const title = input.stopped ? "Stopped" : titleFor(plan, results);
  const card = resultCard({ ...plan, decidedBy: approverId }, { title, note, results, undoable: input.undoable, color });

  const log = (): Promise<void> =>
    client.guildConfig
      .get(guild.id)
      .then(({ settings }) =>
        postAuditLog(guild, settings, {
          title: ok ? "approved steps" : "approved steps, not all done",
          askerId: plan.requesterId,
          approverId,
          planId: plan.id,
          turnId: plan.turnId,
          lines: [...input.logLines.map(safeLine), ...(note ? [safeLine(note)] : [])],
        }),
      )
      .catch((err: unknown) => logger.debug({ err, planId: plan.id }, "could not log an approved plan"));

  // the card first: when its edit doesn't get through any more, the plan stays "running" and the next start closes the card
  if (input.down && !(await editCard(message, plan.id, card))) return;
  await runtime.store.plans.finish(plan.id, guild.id, ok ? "done" : "failed", stored).catch((err: unknown) => logger.error({ err, planId: plan.id }, "could not store how an approved plan ended"));
  await Promise.all([
    input.down ? undefined : editCard(message, plan.id, card),
    markReversed(guild, runtime, plan, results, approverId).catch((err: unknown) => logger.debug({ err, planId: plan.id }, "could not mark undone steps")),
    ...(plan.steps.every((step) => isPersonal(step.tool)) ? [] : [log()]),
  ]);
}
