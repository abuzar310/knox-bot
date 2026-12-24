// After a restart (design.md §1.9): what was running when the bot went down is marked failed, an undo that hung becomes
// available again, and each interrupted card says honestly which step may or may not have happened. Called once, at
// start-up, with the time this process started.
import type { KnoxClient } from "../../../client.js";
import { logger } from "../../../logger.js";
import { agentRuntime } from "../runtime.js";
import type { ActionRow, AgentStore, PlanRecord } from "../types.js";
import { cardColor, editMessage, findMessage, resultCard, withPlanCard, type StepView } from "./cards.js";
import { canUndoNow } from "./undo-runner.js";

const INTERRUPTED = "interrupted by a restart";

/** how far a mass step had got: it saves which ones it has done as it goes */
function progressOf(row: ActionRow | undefined, count: number | undefined): string {
  const n = row?.progressIds.length ?? 0;
  return n ? `: at least ${n}${count ? ` of ${count}` : ""} done before the restart` : "";
}

/** what the ledger knows about an interrupted plan: the steps that ended, the step it broke off in, what never ran */
export function interruptedCard(plan: PlanRecord, rows: readonly ActionRow[]): { note: string; results: StepView[]; undoable: boolean } {
  const byStep = new Map<number, ActionRow>();
  for (const row of [...rows].sort((a, b) => a.id - b.id)) byStep.set(row.step, row);
  const ended = (row: ActionRow | undefined): row is ActionRow => !!row && row.status !== "running" && row.error !== INTERRUPTED;
  const broken = plan.steps.find((step) => !ended(byStep.get(step.step)));

  const results: StepView[] = [];
  for (const step of plan.steps) {
    const row = byStep.get(step.step);
    if (ended(row) && (!broken || step.step < broken.step)) {
      const ok = row.status === "done" || row.status === "undo";
      results.push({ step: step.step, ok, line: ok ? `✅ ${step.prepared.summary}` : `❌ ${step.prepared.summary}: ${row.error ?? "it failed"}`, actionId: row.id });
    } else if (step === broken) {
      results.push({ step: step.step, ok: false, line: `❔ ${step.prepared.summary}${progressOf(row, step.prepared.count)}`, actionId: row?.id ?? null });
    } else {
      results.push({ step: step.step, ok: false, line: `⏭ ${step.prepared.summary}`, actionId: null, skipped: true });
    }
  }
  const failed = results.find((r) => !r.ok && !r.skipped && r.step !== broken?.step);
  const note = failed
    ? `Interrupted by a restart after step ${failed.step} failed; nothing after it ran.`
    : broken
      ? `Interrupted by a restart during step ${broken.step}: that step may or may not have happened, so check it before asking again; nothing after it ran.`
      : "Interrupted by a restart just after the last step: every step below ran.";
  if (failed) for (const r of results) if (r.step > failed.step) Object.assign(r, { ok: false, skipped: true });
  return { note, results, undoable: rows.some(canUndoNow) };
}

async function editInterrupted(client: KnoxClient, store: AgentStore, plan: PlanRecord): Promise<void> {
  const guild = client.guilds.cache.get(plan.guildId);
  if (!guild) return;
  const message = await findMessage(guild, plan.cardChannelId, plan.cardMessageId);
  if (!message) return;
  const rows = await store.actions.recent(plan.guildId, { planId: plan.id, limit: 100 });
  const card = resultCard(plan, { title: "Interrupted", ...interruptedCard(plan, rows), color: await cardColor(client, guild.id) });
  await editMessage(message, (now) => withPlanCard(now, plan.id, card));
}

/** the database may come up after the bot does: before each further try */
const RETRY_MS = [2_000, 10_000, 30_000, 60_000];

/** fails what a restart interrupted and edits the cards; how many plans, actions and undos there were */
export async function recoverAfterRestart(client: KnoxClient, startedAt: Date, waits: readonly number[] = RETRY_MS): Promise<{ plans: number; actions: number; undos: number }> {
  const runtime = agentRuntime();
  if (!runtime) return { plans: 0, actions: 0, undos: 0 };
  const { store } = runtime;
  // each on its own: one that fails must not leave the others hanging
  const attempt = async <T>(what: string, run: () => Promise<T>, otherwise: T, again: readonly number[] = waits): Promise<T> => {
    for (let tried = 0; ; tried++) {
      try {
        return await run();
      } catch (err) {
        const wait = again[tried];
        logger.error({ err, what, tryAgainInMs: wait }, "could not recover after a restart");
        if (wait === undefined) return otherwise;
        await new Promise((resolve) => setTimeout(resolve, wait));
      }
    }
  };
  const actions = await attempt("actions", () => store.actions.failInterrupted(startedAt), { actions: 0, undos: 0 });
  const plans = await attempt("plans", () => store.plans.failInterrupted(startedAt), [] as PlanRecord[]);
  await attempt("turns", () => store.turns.failInterrupted(startedAt), 0);
  for (const plan of plans) await attempt("a card", () => editInterrupted(client, store, plan), undefined, []);
  if (plans.length || actions.actions || actions.undos) logger.warn({ plans: plans.length, ...actions }, "a restart interrupted the AI: cards and ledger say so");
  return { plans: plans.length, ...actions };
}
