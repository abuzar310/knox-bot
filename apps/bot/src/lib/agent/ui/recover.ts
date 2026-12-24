// After a restart (design.md §1.9): what was running when the bot went down is marked failed, an undo that hung becomes
// available again, and each interrupted card or answer says honestly which step may or may not have happened. Called
// once, at start-up, with the time this process started.
import type { Message } from "discord.js";
import type { KnoxClient } from "../../../client.js";
import { logger } from "../../../logger.js";
import { agentRuntime } from "../runtime.js";
import { INTERRUPTED as ASK_AGAIN } from "../turn.js";
import type { ActionRow, AgentMode, AgentStore, CutOffTurn, PlanRecord } from "../types.js";
import { NO_PINGS, cardColor, doneBlock, editMessage, findMessage, resultCard, rowsOf, stopButtonId, withPlanCard, type StepView } from "./cards.js";
import { canUndoNow } from "./undo-runner.js";

const INTERRUPTED = "interrupted by a restart";

/** "undo": a step that took an earlier one back */
const worked = ({ status }: ActionRow): boolean => status === "done" || status === "undo";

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
      const ok = worked(row);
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

/** a staff turn's live message has its Stop button until the answer or card takes its place; an answer's has no buttons and no embeds yet */
function unfinished(message: Message, mode: AgentMode, stopId: string): boolean {
  if (mode === "agent") return message.components.some((row) => "components" in row && row.components.some((c) => "customId" in c && c.customId === stopId));
  return !message.components.length && !message.embeds.some((embed) => embed.data.type === "rich");
}

function lineOf(row: ActionRow): string {
  if (worked(row)) return `✅ ${row.summary}`;
  // nobody knows how far the one that was running had got
  return row.error === INTERRUPTED ? `❔ ${row.summary}: this may or may not have happened, so check it before asking again` : `❌ ${row.summary}: ${row.error ?? "it failed"}`;
}

/** the messages of a cut-off turn say so, and what the turn had already done, with its Undo; nothing else would ever finish them */
async function closeCutOff(client: KnoxClient, store: AgentStore, { id: turnId, guildId, mode, messages }: CutOffTurn): Promise<void> {
  const guild = client.guilds.cache.get(guildId);
  if (!guild) return;
  for (const { channelId, messageId } of messages) {
    const message = await findMessage(guild, channelId, messageId);
    if (!message || !unfinished(message, mode, stopButtonId("t", turnId))) continue;
    // what a card did is on the card
    const rows = (await store.actions.recent(guildId, { turnId, limit: 50 })).filter((row) => row.planId === null).reverse();
    const steps = rows.map((row) => ({ step: row.step, tool: row.tool, summary: row.summary, ok: worked(row), line: lineOf(row), actionId: row.id, undoable: canUndoNow(row) }));
    const done = doneBlock(steps, { turnId, color: await cardColor(client, guildId) });
    await editMessage(message, ({ content }) => {
      // status lines go; the part of an answer that was written stays
      const written = content.split("\n").every((line) => line.startsWith("-# ")) ? "" : content.replace(/\n-# …$/, "");
      return { content: written ? `${written}\n-# ${ASK_AGAIN}` : ASK_AGAIN, embeds: done ? [done.embed] : [], components: rowsOf(done?.buttons ?? []), allowedMentions: NO_PINGS };
    });
  }
}

/** the database may come up after the bot does: before each further try */
const RETRY_MS = [2_000, 10_000, 30_000, 60_000];

/** fails what a restart interrupted and edits the cards and answers; how many plans, actions and undos there were */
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
  const turns = await attempt("turns", () => store.turns.failInterrupted(startedAt), [] as CutOffTurn[]);
  for (const plan of plans) await attempt("a card", () => editInterrupted(client, store, plan), undefined, []);
  for (const turn of turns) await attempt("an answer", () => closeCutOff(client, store, turn), undefined, []);
  if (plans.length || actions.actions || actions.undos) logger.warn({ plans: plans.length, ...actions }, "a restart interrupted the AI: cards and ledger say so");
  return { plans: plans.length, ...actions };
}
