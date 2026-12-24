// One tool, run from a form or a button instead of by Claude (design-wave2.md §3.4): the same gate, prepare, limits,
// ledger, mod log and Undo as in a turn, with the live rights of whoever sent it. What would wait on a card there waits
// here for a second press under the exact text.
import { randomInt } from "node:crypto";
import type { Guild, GuildTextBasedChannel } from "discord.js";
import type { KnoxClient } from "../../client.js";
import { logger } from "../../logger.js";
import { moduleOffMessage } from "../../permissions/resolve.js";
import { postAuditLog } from "./audit.js";
import { ToolRefusal } from "./errors.js";
import { agentEnabledFor } from "./flags.js";
import { agentRuntime } from "./runtime.js";
import { contextBaseFor, createdRegistry, executeStep, makeToolContext, prepareCall } from "./step.js";
import type { ExecutedStep, JsonValue, Prepared, ToolContext, ToolOutcome } from "./types.js";

export type FormRun = {
  client: KnoxClient;
  guild: Guild;
  channel: GuildTextBasedChannel;
  /** whose rights count, read live now and again at the second press */
  presserId: string;
  tool: string;
  input: JsonValue;
  /**
   * others: the form was filled in with somebody else's words (a message, a member's question, an entry that is marked).
   * Then it counts like a turn that read them, and always waits for the second press
   */
  origin: "own" | "others";
  /** what the form was, for the ledger */
  instruction: string;
  /** what the tool has to know about the form, before it prepares */
  bind?: (ctx: ToolContext) => void;
};

export type FormResult =
  | { state: "refused"; line: string }
  /** nothing ran: show `prepared.text` and its warnings, then run() or forget it */
  | { state: "waits"; prepared: Prepared; run(): Promise<Exclude<FormResult, { state: "waits" }>> }
  | { state: "done"; executed: ExecutedStep; outcome: ToolOutcome | null };

const AI_OFF = "ZARU's AI is off right now.";
const FAILED = "Something went wrong on my side. Try again in a moment.";

function newId(): string {
  let id = "";
  for (let i = 0; i < 12; i++) id += randomInt(36).toString(36);
  return id;
}

export async function runToolFor(run: FormRun): Promise<FormResult> {
  const { client, guild, channel, presserId, origin } = run;
  const runtime = agentRuntime();
  const tool = runtime?.registry.get(run.tool);
  if (!runtime || !tool || !agentEnabledFor("agent")) return { state: "refused", line: AI_OFF };
  const { store } = runtime;
  const turnId = newId();

  const contextNow = async (): Promise<ToolContext> => {
    const { settings } = await client.guildConfig.get(guild.id);
    if (!settings.moduleFlags.admin) throw new ToolRefusal("disabled", moduleOffMessage(settings, "admin"));
    const member = await guild.members.fetch(presserId).catch(() => null);
    if (!member) throw new ToolRefusal("rank", "I couldn't check what you may do right now; try again in a moment.");
    const base = await contextBaseFor({ client, guild, channel, member, turnId, instruction: run.instruction, replyVisibility: "private" });
    const ctx = await makeToolContext(base, {
      actorId: presserId,
      planId: null,
      approverId: null,
      step: 1,
      created: createdRegistry(),
      signal: new AbortController().signal,
      taint: () => undefined,
      tainted: () => origin === "others",
      progress: () => undefined,
      store,
      seenIds: null,
    });
    run.bind?.(ctx);
    return ctx;
  };
  const execute = async (ctx: ToolContext, prepared: Prepared): Promise<Exclude<FormResult, { state: "waits" }> | { state: "rose" }> => {
    const { executed, outcome, riskRose } = await executeStep({ tool, rawInput: run.input, prepared, ctx, requesterId: presserId, queuedRisk: prepared.risk });
    if (riskRose) return { state: "rose" };
    await postAuditLog(guild, ctx.settings, { title: "steps done", askerId: presserId, turnId, lines: [executed.line] });
    return { state: "done", executed, outcome };
  };
  const guarded = async <T>(work: () => Promise<T>): Promise<T | { state: "refused"; line: string }> => {
    try {
      return await work();
    } catch (err) {
      if (!(err instanceof ToolRefusal)) logger.error({ err, guildId: guild.id, tool: run.tool }, "a form could not run its tool");
      return { state: "refused", line: err instanceof ToolRefusal ? err.reason : FAILED };
    }
  };

  return guarded(async (): Promise<FormResult> => {
    const ctx = await contextNow();
    const call = await prepareCall(tool, run.input, ctx);
    if (!call.ok) return { state: "refused", line: call.error };
    const { prepared } = call;
    if (origin === "own" && prepared.risk !== "confirm") {
      const done = await execute(ctx, prepared);
      if (done.state !== "rose") return done;
      return { state: "refused", line: "That changed while I was at it. Send it again." };
    }
    let used = false;
    return {
      state: "waits",
      prepared,
      run: () =>
        guarded(async () => {
          if (used) return { state: "refused" as const, line: "That already ran." };
          used = true;
          const done = await execute(await contextNow(), prepared);
          return done.state === "rose" ? { state: "refused" as const, line: "That is riskier now than when you saw it. Send it again." } : done;
        }),
    };
  });
}
