// Start-up of ZARU's AI (design.md §4.6, §6.8). index.ts imports this file only when AI_AGENT allows some kind of turn,
// and everything heavier is imported in here, inside one try: whatever is missing or broken is logged once, the runtime
// stays unset, and every entry point keeps answering the way it did before the AI brain. Only a database that doesn't
// answer yet is worth waiting for: the PC may start ZARU before its network is up.
import { sql } from "drizzle-orm";
import type { KnoxClient } from "../../client.js";
import { logger } from "../../logger.js";
import { loadAgentTurn } from "./entry.js";
import { agentEnabledFor, agentFlag } from "./flags.js";
import { agentRuntime, setAgentRuntime } from "./runtime.js";
import type { AnyAgentTool } from "./types.js";

const PROBE_MS = 15_000;
/** after a table check without an answer: how long to wait before the next one, and the last of these from then on */
const PROBE_AGAIN_MS = [2_000, 10_000, 30_000, 60_000, 300_000];
/** Postgres's "undefined_table" */
const NO_TABLE = "42P01";

/** one table of each migration the AI needs, oldest first */
const PROBED = ["ai_turns", "ai_policies"] as const;

class TablesMissing extends Error {}

/** the AI's tables are there and the database answers; throws a line that says what to do */
async function probeTables(client: KnoxClient): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const silent = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`no answer in ${PROBE_MS / 1000} s`)), PROBE_MS);
  });
  let asked: string | undefined;
  const ask = async () => {
    for (const table of PROBED) {
      asked = table;
      await client.db.execute(sql`select 1 from ${sql.identifier(table)} limit 0`);
    }
  };
  try {
    await Promise.race([ask(), silent]);
  } catch (err) {
    const codes = [err, (err as Error).cause].map((e) => (e as { code?: unknown } | undefined)?.code);
    if (codes.includes(NO_TABLE)) throw new TablesMissing(`the AI's table ${asked} is missing: run pnpm db:migrate`, { cause: err });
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
    const { initAreas } = await import("./areas/index.js");
    await initAreas(client);
    return true;
  } catch (err) {
    logger.error({ err }, "ZARU's AI could not start: the assistant and chat work as they did before it");
    return false;
  }
}

/** once, when the AI is ready: whatever was running before `startedAt` was cut off by a restart, and says so. Then the areas start */
export async function recoverAgent(client: KnoxClient, startedAt: Date): Promise<void> {
  if (!agentRuntime()) return;
  try {
    const { recoverAfterRestart } = await import("./ui/recover.js");
    await recoverAfterRestart(client, startedAt);
  } finally {
    const { startAreas } = await import("./areas/index.js");
    await startAreas(client);
  }
}
