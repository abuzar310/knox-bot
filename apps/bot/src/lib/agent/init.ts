// Start-up of ZARU's AI (design.md §4.6, §6.8). index.ts imports this file only when AI_AGENT allows some kind of turn,
// and everything heavier is imported in here, inside one try: whatever is missing or broken is logged once, the runtime
// stays unset, and every entry point keeps answering the way it did before the AI brain. Only a database that doesn't
// answer yet is worth waiting for: the PC may start ZARU before its network is up.
import { and, eq, isNull, lt, sql } from "drizzle-orm";
import type { Message } from "discord.js";
import type { KnoxClient } from "../../client.js";
import { logger } from "../../logger.js";
import { loadAgentTurn } from "./entry.js";
import { agentEnabledFor, agentFlag } from "./flags.js";
import { agentRuntime, setAgentRuntime } from "./runtime.js";
import type { ActionRow, AgentMode, AgentRuntime, AnyAgentTool } from "./types.js";

const PROBE_MS = 15_000;
/** after a table check without an answer: how long to wait before the next one, and the last of these from then on */
const PROBE_AGAIN_MS = [2_000, 10_000, 30_000, 60_000, 300_000];
/** Postgres's "undefined_table" */
const NO_TABLE = "42P01";

class TablesMissing extends Error {}

/** the AI's tables are there and the database answers; throws a line that says what to do */
async function probeTables(client: KnoxClient): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const silent = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`no answer in ${PROBE_MS / 1000} s`)), PROBE_MS);
  });
  try {
    await Promise.race([client.db.execute(sql`select 1 from ai_turns limit 0`), silent]);
  } catch (err) {
    const codes = [err, (err as Error).cause].map((e) => (e as { code?: unknown } | undefined)?.code);
    if (codes.includes(NO_TABLE)) throw new TablesMissing("AI tables missing: run pnpm db:migrate", { cause: err });
    throw new Error("the database did not answer, so the AI could not check its tables", { cause: err });
  } finally {
    clearTimeout(timer);
  }
}

/** the same, for as long as the database doesn't answer; one line in the log says so. Missing tables end it: only an update or a migration brings them */
async function waitForTables(client: KnoxClient, waits: readonly number[]): Promise<void> {
  for (let tried = 0; ; tried++) {
    try {
      return await probeTables(client);
    } catch (err) {
      const wait = waits[Math.min(tried, waits.length - 1)];
      if (err instanceof TablesMissing || wait === undefined) throw err;
      if (!tried) logger.error({ err }, "ZARU's AI starts once the database answers: until then the assistant and chat work as they did before it");
      await new Promise((resolve) => setTimeout(resolve, wait));
    }
  }
}

/** true once the AI is ready, however long the database takes; false when it is switched off or could not start. Call it when the migrations have run */
export async function initAgentRuntime(client: KnoxClient, waits: readonly number[] = PROBE_AGAIN_MS): Promise<boolean> {
  if (!agentEnabledFor("answer") && !agentEnabledFor("agent")) return false;
  try {
    const [{ createRegistry }, { AGENT_TOOLS }, { createDbStore }, { watchInvalidRequests }] = await Promise.all([
      import("./registry.js"),
      import("./tools/index.js"),
      import("./store-db.js"),
      import("./rest-guard.js"),
    ]);
    // the live bot goes on without a broken tool, and the log names it; a test stops there
    const registry = createRegistry(AGENT_TOOLS as readonly AnyAgentTool[], { onInvalid: process.env.NODE_ENV === "test" ? "throw" : "drop" });
    if (!registry.all().length) throw new Error("no usable AI tool");
    const store = createDbStore(client.db);
    await loadAgentTurn();
    await waitForTables(client, waits);
    watchInvalidRequests(client);
    setAgentRuntime({ registry, store });
    logger.info({ mode: agentFlag(), tools: registry.all().length }, "ZARU's AI is ready");
    return true;
  } catch (err) {
    logger.error({ err }, "ZARU's AI could not start: the assistant and chat work as they did before it");
    return false;
  }
}

// ───────────────────────────────────────────────────────────── what the last run left open

type CutOff = { turnId: string; mode: string; guildId: string; channelId: string; messageId: string };

/** the messages of turns that were still running when the process ended */
async function cutOffAnswers(client: KnoxClient, startedAt: Date): Promise<CutOff[]> {
  const { aiTurnMessages, aiTurns } = (await import("./store-db.js")).agentTables;
  // stored times are the database's, and this PC may be fast or slow
  const before = sql`now() - ${Date.now() - startedAt.getTime()}::float8 * interval '1 millisecond'`;
  return client.db
    .select({ turnId: aiTurns.id, mode: aiTurns.mode, guildId: aiTurns.guildId, channelId: aiTurnMessages.channelId, messageId: aiTurnMessages.messageId })
    .from(aiTurns)
    .innerJoin(aiTurnMessages, eq(aiTurnMessages.turnId, aiTurns.id))
    .where(and(isNull(aiTurns.status), lt(aiTurns.createdAt, before)));
}

/** the message of a cut-off turn says so, and what the turn had already done, with its Undo; nothing else would ever finish it */
async function closeCutOff(client: KnoxClient, { store }: AgentRuntime, cutOff: CutOff): Promise<void> {
  const [{ INTERRUPTED }, cards, { canUndoNow }] = await Promise.all([loadAgentTurn(), import("./ui/cards.js"), import("./ui/undo-runner.js")]);
  const { turnId, guildId } = cutOff;
  const guild = client.guilds.cache.get(guildId);
  const message = guild && (await cards.findMessage(guild, cutOff.channelId, cutOff.messageId));
  if (!message || !unfinished(message, cutOff.mode as AgentMode, cards.stopButtonId("t", turnId))) return;

  const rows = (await store.actions.recent(guildId, { turnId, limit: 50 })).filter((row) => row.planId === null);
  const steps = rows.reverse().map((row) => ({ step: row.step, tool: row.tool, summary: row.summary, ok: worked(row), line: lineOf(row), actionId: row.id, undoable: canUndoNow(row) }));
  const done = cards.doneBlock(steps, { turnId, color: await cards.cardColor(client, guildId) });
  await cards.editMessage(message, ({ content }) => {
    // status lines go; the part of an answer that was written stays
    const written = content.split("\n").every((line) => line.startsWith("-# ")) ? "" : content.replace(/\n-# …$/, "");
    return { content: written ? `${written}\n-# ${INTERRUPTED}` : INTERRUPTED, embeds: done ? [done.embed] : [], components: cards.rowsOf(done?.buttons ?? []), allowedMentions: cards.NO_PINGS };
  });
}

/** a staff turn's live message has its Stop button until the answer or card takes its place; an answer's has no buttons and no embeds yet */
function unfinished(message: Message, mode: AgentMode, stopId: string): boolean {
  if (mode === "agent") return message.components.some((row) => "components" in row && row.components.some((c) => "customId" in c && c.customId === stopId));
  return !message.components.length && !message.embeds.some((embed) => embed.data.type === "rich");
}

/** "undo": a step that took an earlier one back */
const worked = ({ status }: ActionRow): boolean => status === "done" || status === "undo";

function lineOf(row: ActionRow): string {
  if (worked(row)) return `✅ ${row.summary}`;
  // failInterrupted has closed what was still running, and nobody knows how far that got
  return row.error === "interrupted by a restart" ? `❔ ${row.summary}: this may or may not have happened, so check it before asking again` : `❌ ${row.summary}: ${row.error ?? "it failed"}`;
}

/** once, when the AI is ready: whatever was running before `startedAt` was cut off by a restart, and says so */
export async function recoverAgent(client: KnoxClient, startedAt: Date): Promise<void> {
  const runtime = agentRuntime();
  if (!runtime) return;
  // looked up first: recoverAfterRestart marks these turns as over
  const cutOff = await cutOffAnswers(client, startedAt).catch((err: unknown) => {
    logger.warn({ err }, "answers a restart cut off could not be looked up");
    return [];
  });
  const { recoverAfterRestart } = await import("./ui/recover.js");
  await recoverAfterRestart(client, startedAt);
  for (const answer of cutOff) await closeCutOff(client, runtime, answer).catch((err: unknown) => logger.warn({ err, turnId: answer.turnId }, "an answer a restart cut off could not be closed"));
}
