// One write, start to finish (design.md §1.5, §1.7). makeToolContext builds what a tool call receives from the live
// member, rank, mode and settings; prepareCall runs zod, the gate and prepare() and sets the step's risk from its
// consequence; executeStep is the one path for immediate steps, Approve and Undo: locks, a fresh check, velocity, a
// "running" ledger row, the write, the finished row. Nothing here ever throws to its caller except makeToolContext
// and defaultRecheck, whose refusals the callers turn into lines.
import { PermissionFlagsBits, type Guild, type GuildBasedChannel, type GuildMember, type GuildTextBasedChannel } from "discord.js";
import { RANK_ORDER, hasMinRank } from "@knox/shared";
import type { KnoxClient } from "../../client.js";
import type { CommandOverrideRow, PermissionRoleRow } from "../../types.js";
import { SETTINGS_LOADING_REASON, isConfigUnknown, markConfigUnknown, overrideDecision } from "../../permissions/resolve.js";
import { logger } from "../../logger.js";
import { botPermissionLine, isDiscordPermissionError } from "../assistant/discord-perm.js";
import { isGainLine } from "./access-diff.js";
import { agentTag, alertOwner, beginAgentWrite } from "./audit.js";
import { bindActionId, withRequesterLock, withTargetLock } from "./batch.js";
import { ToolRefusal, type RefusalCode } from "./errors.js";
import { guildAiPolicy } from "./flags.js";
import { agentRankOf, askerFrom, bindContextConfig, contextConfig, dragAboveLine, gateTool, loadSelfRolePanels, missingPermsLine } from "./gate.js";
import { riskForEffect, stepEffect } from "./policy.js";
import { maxRisk } from "./registry.js";
import { createdNameKey, discordCode, parsePendingTargetId } from "./resolve.js";
import { aiDiscordPausedUntil, pausedLine } from "./rest-guard.js";
import { agentRuntime } from "./runtime.js";
import { cut } from "./sanitize.js";
import { checkVelocity } from "./velocity.js";
import {
  RISK_ORDER,
  type ActionRow,
  type AgentMode,
  type AgentStore,
  type AnyAgentTool,
  type AttachmentRef,
  type CreatedKind,
  type CreatedRegistry,
  type ExecutedStep,
  type JsonValue,
  type PermissionKey,
  type PlannedStep,
  type Prepared,
  type RiskClass,
  type StepEffect,
  type ToolContext,
  type ToolContextBase,
  type ToolOutcome,
  type UndoPlan,
} from "./types.js";

const P = PermissionFlagsBits;

const MAX_LEDGER_IDS = 20;
const LEDGER_INPUT_MAX = 4 * 1024;
const SNIPPET_MAX = 200;
const LEDGER_TEXT_MAX = 500;
const UNDO_DATA_MAX = 64 * 1024;
const SNAPSHOT_MAX = 256 * 1024;

const TAINTED_ALARM = "I read other people's text in this conversation, so I won't switch off logs or protections now; ask again in a new message.";
const CANT_RECORD = "I can't check my safety limits right now, so I won't do that; try again in a minute.";
const STOPPED = "Stopped before this step ran.";

// ───────────────────────────────────────────────────────────── contexts

/** names created earlier in the turn or plan; "New Role", "@new role" and "new-role" are the same name */
export function createdRegistry(): CreatedRegistry {
  const ids = new Map<string, string>();
  return {
    get: (kind: CreatedKind, name: string) => ids.get(createdNameKey(kind, name)),
    set: (kind: CreatedKind, name: string, id: string) => {
      ids.set(createdNameKey(kind, name), id);
    },
  };
}

/** rebuilds the turn-level context for Approve, Undo and restarts */
export async function contextBaseFor(input: {
  client: KnoxClient;
  guild: Guild;
  channel: GuildTextBasedChannel;
  member: GuildMember;
  turnId: string;
  instruction: string;
  replyVisibility: "public" | "private";
  attachments?: readonly AttachmentRef[];
  askedAt?: number;
}): Promise<ToolContextBase> {
  const { client, guild, channel, member } = input;
  const config = await client.guildConfig.get(guild.id);
  return {
    client,
    guild,
    channel,
    asker: askerFrom(member, agentRankOf(member, config.permissionRows), channel.id),
    // only the asker's own files ever reach a tool
    attachments: (input.attachments ?? []).filter((a) => a.authorId === member.id),
    askedAt: input.askedAt ?? Date.now(),
    replyVisibility: input.replyVisibility,
    turnId: input.turnId,
    instruction: input.instruction,
  };
}

function modeOf(member: GuildMember, rank: ToolContext["rank"], overrides: readonly CommandOverrideRow[]): AgentMode {
  if (!hasMinRank(rank, "mod") || !guildAiPolicy(member.guild).agent) return "answer";
  if (member.id === member.guild.ownerId) return "agent";
  return overrideDecision(member, "zaru", overrides as CommandOverrideRow[]) === "deny" ? "answer" : "agent";
}

/** live member, live agent rank and mode, settings, overrides, audit reason, a child logger; seenIds defaults to null (no seen-id check) */
export async function makeToolContext(
  base: ToolContextBase,
  opts: {
    actorId: string;
    planId: string | null;
    approverId: string | null;
    undoOf?: number | null;
    step: number;
    created: CreatedRegistry;
    signal: AbortSignal;
    taint: (source: string) => void;
    tainted: () => boolean;
    progress: (line: string) => void;
    store: AgentStore;
    seenIds?: ReadonlySet<string> | null;
  },
): Promise<ToolContext> {
  const { client, guild } = base;
  let member: GuildMember;
  try {
    member = await guild.members.fetch(opts.actorId);
  } catch (err) {
    if (discordCode(err) === 10007) throw new ToolRefusal("rank", `<@${opts.actorId}> isn't on this server any more, so I can't act for them.`);
    throw new ToolRefusal("rank", `I couldn't check what <@${opts.actorId}> may do right now; try again in a moment.`);
  }
  const me = guild.members.me ?? (await guild.members.fetchMe());
  const config = await client.guildConfig.get(guild.id);
  const rows: readonly PermissionRoleRow[] = config.permissionRows;
  const overrides: readonly CommandOverrideRow[] = config.overrides;
  const rank = agentRankOf(member, rows);
  const mode = modeOf(member, rank, overrides);
  const ctx: ToolContext = {
    ...base,
    member,
    rank,
    mode,
    me,
    settings: config.settings,
    degraded: !!config.degraded || isConfigUnknown(config.permissionRows) || isConfigUnknown(config.overrides),
    auditReason: agentTag({ askerId: member.id, approverId: opts.approverId, planId: opts.planId, turnId: base.turnId }),
    planId: opts.planId,
    approverId: opts.approverId,
    undoOf: opts.undoOf ?? null,
    step: opts.step,
    created: opts.created,
    taint: opts.taint,
    tainted: opts.tainted,
    seenIds: opts.seenIds ?? null,
    progress: opts.progress,
    signal: opts.signal,
    store: opts.store,
    log: logger.child({ turnId: base.turnId, planId: opts.planId, step: opts.step }),
  };
  bindContextConfig(ctx, { rows, overrides });
  // the sync self-grant check (requireGrantable) reads the self-role panels from a cache: fill it here
  if (mode === "agent") await loadSelfRolePanels(client, guild.id);
  return ctx;
}

/** the overrides this context was built with; unknown ones fail writes closed in gateTool */
function overridesOf(ctx: ToolContext): readonly CommandOverrideRow[] {
  return contextConfig(ctx)?.overrides ?? markConfigUnknown<CommandOverrideRow[]>([]);
}

// ───────────────────────────────────────────────────────────── risk and refusals

/** what the step does, or for a write that doesn't say: as many things as it names or counts */
function effectOf(prepared: Prepared): StepEffect {
  return prepared.effect ?? stepEffect({ fanout: Math.max(prepared.targets.length, prepared.count ?? 0) });
}

/**
 * The step's risk: the tool's base, what prepare() raised it to, and the floor its consequence sets (§2.0). An Undo has
 * its own risk: the tool's base ("a timeout always needs a card") is about doing it, not about putting it back; one
 * that doesn't say what it does waits for a card, since it may ban someone again or give power back.
 */
function stepRisk(tool: AnyAgentTool, prepared: Prepared, reversing: boolean): RiskClass {
  if (reversing && !prepared.effect) return maxRisk("confirm", prepared.risk);
  const own = maxRisk(reversing ? "low" : tool.risk, prepared.risk);
  if (own === "read" && !prepared.effect) return "read";
  return maxRisk(own, riskForEffect(effectOf(prepared)));
}

function withRisk(tool: AnyAgentTool, prepared: Prepared, reversing: boolean): Prepared {
  return { ...prepared, risk: stepRisk(tool, prepared, reversing) };
}

/** Q10: what ZARU lacks now for a write Discord refused: a server permission, one in the step's channels, or its role's place */
function lackingLine(tool: AnyAgentTool, prepared: Prepared | null, ctx: ToolContext): string {
  const server = ctx.me.permissions.missing([...tool.botPerms]) as PermissionKey[];
  if (server.length) return missingPermsLine("bot", server, "server");
  const needs = [...new Set<PermissionKey>(["ViewChannel", ...tool.botPerms, ...tool.askerPerms])];
  for (const target of prepared?.targets ?? []) {
    const channelId = target.channelId ?? (["channel", "category", "thread"].includes(target.kind) ? target.id : null);
    const channel: GuildBasedChannel | undefined = channelId ? ctx.guild.channels.cache.get(channelId) : undefined;
    if (channel) {
      const held = channel.permissionsFor(ctx.me);
      const missing = needs.filter((key) => !held?.has(P[key]));
      if (missing.length) return missingPermsLine("bot", missing, channel);
    }
    const role = target.kind === "role" ? ctx.guild.roles.cache.get(target.id) : target.kind === "member" ? ctx.guild.members.cache.get(target.id)?.roles.highest : undefined;
    if (role && role.id !== ctx.guild.id && ctx.me.roles.highest.comparePositionTo(role) <= 0) {
      return `<@&${role.id}> is at or above ZARU's top role. ${dragAboveLine(role)}`.trim();
    }
  }
  return "Discord refused: ZARU is missing a permission there that it had when I checked.";
}

type Failure = { code: RefusalCode | null; reason: string; candidates: Array<{ id: string; label: string }> };

/** any error as a line the asker can read; a surprise is logged with its details */
function failureOf(err: unknown, tool: AnyAgentTool, prepared: Prepared | null, ctx: ToolContext): Failure {
  if (err instanceof ToolRefusal) return { code: err.code, reason: err.reason, candidates: err.candidates.map((c) => ({ id: c.id, label: c.label })) };
  if (isDiscordPermissionError(err)) return { code: "bot_permission", reason: lackingLine(tool, prepared, ctx), candidates: [] };
  ctx.log.warn({ err, tool: tool.name }, "agent step failed");
  return { code: null, reason: cut(botPermissionLine(err).replace(/\s+/g, " "), 300) || "failed", candidates: [] };
}

/** strings cut to snippets, long lists cut, the whole at most 4 KB: what the ledger keeps of an input */
function ledgerInput(value: unknown): JsonValue {
  const clip = (v: unknown, depth: number): JsonValue => {
    if (typeof v === "string") return cut(v, SNIPPET_MAX);
    if (typeof v === "number") return Number.isFinite(v) ? v : null;
    if (typeof v === "boolean" || v === null) return v;
    if (depth > 6 || typeof v !== "object") return null;
    if (Array.isArray(v)) return v.slice(0, 50).map((x) => clip(x, depth + 1));
    return Object.fromEntries(Object.entries(v).filter(([, x]) => x !== undefined).map(([k, x]) => [k, clip(x, depth + 1)]));
  };
  const clipped = clip(value, 0);
  const text = JSON.stringify(clipped);
  return text.length <= LEDGER_INPUT_MAX ? clipped : { cut: cut(text, LEDGER_INPUT_MAX - 100) };
}

function redacted(tool: AnyAgentTool, prepared: Prepared): JsonValue {
  try {
    return ledgerInput(tool.redact ? tool.redact(prepared.input) : prepared.input);
  } catch {
    return ledgerInput(prepared.input);
  }
}

function ledgerIds(ids: Iterable<string>): string[] {
  return [...new Set([...ids].filter(Boolean))].slice(0, MAX_LEDGER_IDS);
}

function ledgerRow(tool: AnyAgentTool, ctx: ToolContext, requesterId: string, input: JsonValue, prepared: Prepared | null) {
  return {
    guildId: ctx.guild.id,
    channelId: ctx.asker.channelId,
    turnId: ctx.turnId,
    planId: ctx.planId,
    step: ctx.step,
    tool: tool.name,
    requesterId,
    approverId: ctx.approverId,
    input,
    summary: cut(prepared?.summary ?? tool.name, LEDGER_TEXT_MAX),
    risk: prepared?.risk ?? tool.risk,
    resultSummary: null,
    undo: null,
    auditReason: ctx.auditReason,
    undoesActionId: ctx.undoOf,
    targetIds: ledgerIds((prepared?.targets ?? []).map((t) => t.id)),
    createdIds: [] as string[],
  };
}

/** a refused write is on the record too; recording it may fail without changing the answer */
async function recordRefused(tool: AnyAgentTool, ctx: ToolContext, requesterId: string, input: JsonValue, prepared: Prepared | null, error: string): Promise<number | null> {
  try {
    return await ctx.store.actions.record({ ...ledgerRow(tool, ctx, requesterId, input, prepared), status: "refused", error: cut(error, LEDGER_TEXT_MAX) });
  } catch (err) {
    ctx.log.error({ err, tool: tool.name }, "could not record a refused agent step");
    return null;
  }
}

// ───────────────────────────────────────────────────────────── prepare

function zodProblems(issues: ReadonlyArray<{ path: ReadonlyArray<string | number>; message: string }>): string {
  return cut(`That input isn't valid: ${issues.slice(0, 5).map((i) => (i.path.length ? `${i.path.join(".")}: ${i.message}` : i.message)).join("; ")}`, 600);
}

/** zod, then the tool's own prepare(), then the risk floor; throws refusals */
async function freshPrepare(tool: AnyAgentTool, rawInput: unknown, ctx: ToolContext): Promise<Prepared> {
  const parsed = tool.input.safeParse(rawInput);
  if (!parsed.success) throw new ToolRefusal("invalid", zodProblems(parsed.error.issues));
  return withRisk(tool, await tool.prepare(parsed.data, ctx), false);
}

/** zod → gateTool → prepare → risk = maxRisk(tool.risk, prepared.risk, riskForEffect(effect)) → an alarm step in a tainted turn is refused ("tainted") */
export async function prepareCall(
  tool: AnyAgentTool,
  rawInput: unknown,
  ctx: ToolContext,
): Promise<{ ok: true; prepared: Prepared; risk: RiskClass; rawInput: JsonValue } | { ok: false; error: string; candidates: Array<{ id: string; label: string }> }> {
  let prepared: Prepared | null = null;
  let invalid = false;
  try {
    const parsed = tool.input.safeParse(rawInput);
    if (!parsed.success) {
      invalid = true;
      throw new ToolRefusal("invalid", zodProblems(parsed.error.issues));
    }
    gateTool(tool, ctx, overridesOf(ctx));
    prepared = withRisk(tool, await tool.prepare(parsed.data, ctx), false);
    if (prepared.effect?.alarm && ctx.tainted()) throw new ToolRefusal("tainted", TAINTED_ALARM);
    return { ok: true, prepared, risk: prepared.risk, rawInput: (rawInput ?? null) as JsonValue };
  } catch (err) {
    const failure = failureOf(err, tool, prepared, ctx);
    // a malformed call is the model's typo, not something a person was refused
    if (!invalid && tool.risk !== "read") await recordRefused(tool, ctx, ctx.member.id, ledgerInput(rawInput), prepared, failure.reason);
    return { ok: false, error: failure.reason, candidates: failure.candidates };
  }
}

// ───────────────────────────────────────────────────────────── the fresh check

const FLAGS = ["grants", "lowers", "destroys", "punishes", "alarm"] as const satisfies ReadonlyArray<keyof StepEffect>;

/** how many things the step touches, whichever way its tool says so */
function sizeOf(prepared: Prepared): number {
  return Math.max(prepared.count ?? 0, prepared.effect?.fanout ?? 0, prepared.targets.length);
}

/** why the step is no longer the one that was prepared, or null: other targets, more of them, or more access given */
function targetDrift(stored: Prepared, fresh: Prepared, ctx: ToolContext, mayShrink: boolean): string | null {
  const real = (id: string) => {
    // a thing an earlier step of the same plan was to create: by now it has its real id
    const pending = parsePendingTargetId(id);
    const made = pending ? ctx.created.get(pending.kind, pending.name) : undefined;
    return made && made !== "pending" ? made : id;
  };
  const before = new Set(stored.targets.map((t) => real(t.id)));
  const now = new Set(fresh.targets.map((t) => real(t.id)));
  if ([...now].some((id) => !before.has(id))) return "it would act on something else now";
  if (!mayShrink && now.size !== before.size) return "what it acts on changed";
  if (sizeOf(fresh) > sizeOf(stored)) return `it would touch ${sizeOf(fresh)} now, not ${sizeOf(stored)}`;
  return null;
}

function accessDrift(stored: Prepared, fresh: Prepared): string | null {
  const [was, now] = [effectOf(stored), effectOf(fresh)];
  if (FLAGS.some((flag) => now[flag] && !was[flag]) || (was.restores && !now.restores && now.lowers)) return "it would do more than the card showed";
  const shown = new Set(was.access);
  if (now.access.some((line) => (isGainLine(line) || /more changes\)$/.test(line)) && !shown.has(line))) return "it would give more access than the card showed";
  return null;
}

function drift(what: string): ToolRefusal {
  return new ToolRefusal("drift", `${what}.`);
}

/** prepare the stored raw input again and compare target ids, count and risk; refuses with "drift" when they differ */
export async function defaultRecheck(tool: AnyAgentTool, rawInput: JsonValue, stored: Prepared, ctx: ToolContext): Promise<Prepared> {
  const fresh = await freshPrepare(tool, rawInput, ctx);
  const moved = targetDrift(stored, fresh, ctx, false);
  if (moved) throw drift(moved);
  if (RISK_ORDER[fresh.risk] > RISK_ORDER[stored.risk]) throw drift("it is riskier now than when it was prepared");
  const grown = accessDrift(stored, fresh);
  if (grown) throw drift(grown);
  return fresh;
}

type StepInput = {
  tool: AnyAgentTool;
  rawInput: JsonValue;
  prepared: Prepared;
  ctx: ToolContext;
  requesterId: string;
  queuedRisk?: RiskClass;
  undo?: { actionId: number; data: JsonValue };
};
type StepOutput = { executed: ExecutedStep; outcome: ToolOutcome | null; riskRose: boolean };

/** the step as the live server would have it now, or null when its risk rose above what it was cleared for */
async function freshCheck(input: StepInput, allowed: RiskClass): Promise<Prepared | null> {
  const { tool, rawInput, prepared, ctx, undo } = input;
  let fresh: Prepared;
  if (undo) {
    if (!tool.prepareUndo) throw new ToolRefusal("unsupported", "That can't be undone.");
    fresh = withRisk(tool, await tool.prepareUndo(undo.data, ctx), true);
  } else if (tool.recheck) {
    fresh = withRisk(tool, await tool.recheck(prepared, ctx), false);
  } else {
    fresh = await freshPrepare(tool, rawInput, ctx);
  }
  // bound lists may only get shorter: a message deleted or a member gone since is one less to touch
  const moved = targetDrift(prepared, fresh, ctx, !!undo || !!tool.recheck);
  if (moved) throw drift(moved);
  if (RISK_ORDER[fresh.risk] > RISK_ORDER[allowed]) return null;
  const grown = accessDrift(prepared, fresh);
  if (grown) throw drift(grown);
  return fresh;
}

// ───────────────────────────────────────────────────────────── execute

/** refusals that say something about the card's step, not about limits, brakes or loading settings */
const ABOUT_THE_CARD: ReadonlySet<RefusalCode | null> = new Set<RefusalCode | null>([
  "not_found", "ambiguous", "rank", "asker_permission", "bot_permission", "hierarchy", "protected", "owner", "self", "invalid", "mfa", "unsupported", "drift", "disabled", "blocked_text",
]);
export const CHANGED_SINCE = "changed since the card was made";

function failedStep(ctx: ToolContext | { step: number }, tool: string, summary: string, reason: string, actionId: number | null): ExecutedStep {
  return { step: ctx.step, tool, summary, ok: false, line: `❌ ${summary}: ${reason}`, actionId, undoable: false };
}

function jsonSize(value: JsonValue): number {
  try {
    return Buffer.byteLength(JSON.stringify(value) ?? "", "utf8");
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

/** an undo or snapshot too big for the ledger, or not plain JSON, is left out and logged: the step itself happened */
function storableUndo(undo: UndoPlan | undefined, ctx: ToolContext, tool: string): UndoPlan | null {
  if (!undo || ctx.undoOf !== null) return null;
  if (jsonSize(undo.data) <= UNDO_DATA_MAX) return undo;
  ctx.log.warn({ tool }, "undo data is too big or not JSON: this step can't be undone");
  return null;
}

function storableSnapshot(snapshot: JsonValue | undefined, ctx: ToolContext, tool: string): JsonValue | null {
  if (snapshot === undefined || snapshot === null) return null;
  if (jsonSize(snapshot) <= SNAPSHOT_MAX) return snapshot;
  ctx.log.warn({ tool }, "snapshot is too big or not JSON: not kept");
  return null;
}

/**
 * A write, under its targets' locks (and the requester's lock while it is counted and recorded): the hold check; a fresh check (tool.recheck, defaultRecheck,
 * or prepareUndo for an undo) whose targets must match and whose risk must not rise above queuedRisk (low for an
 * immediate step): a rise returns riskRose and runs nothing; an alarm step in a tainted turn or plan is refused;
 * checkVelocity with the fresh charges; a "running" ledger row; execute (or undo); finish the row (with its snapshot);
 * alertOwner after an alarm step. Refused while aiDiscordPausedUntil() is set. Never throws.
 */
export async function executeStep(input: StepInput): Promise<StepOutput> {
  return runStep(input, false);
}

async function runStep(input: StepInput, fromCard: boolean): Promise<StepOutput> {
  const { tool, ctx, requesterId } = input;
  const allowed = input.queuedRisk ?? "low";
  let current = input.prepared;

  const refuse = async (err: unknown): Promise<StepOutput> => {
    const failure = failureOf(err, tool, current, ctx);
    const reason = fromCard && ABOUT_THE_CARD.has(failure.code) ? `${CHANGED_SINCE}: ${failure.reason}` : failure.reason;
    const actionId = await recordRefused(tool, ctx, requesterId, redacted(tool, current), current, reason);
    return { executed: failedStep(ctx, tool.name, current.summary, reason, actionId), outcome: null, riskRose: false };
  };

  try {
    // velocity and holds count ctx.member: running for one person and recording another would hide who did it
    if (requesterId !== ctx.member.id) {
      ctx.log.error({ tool: tool.name, requesterId, actorId: ctx.member.id }, "agent step context belongs to someone else");
      throw new ToolRefusal("unsupported", "I mixed up who asked for this, so I didn't run it.");
    }
    if (ctx.signal.aborted) throw new ToolRefusal("limit", STOPPED);
    const paused = aiDiscordPausedUntil();
    if (paused) throw new ToolRefusal("limit", pausedLine(paused));

    return await withTargetLock(
      input.prepared.targets.map((t) => t.id),
      async (): Promise<StepOutput> => {
        if (ctx.signal.aborted) throw new ToolRefusal("limit", STOPPED);
        // a held requester learns that first, before the fresh check asks Discord anything
        await checkVelocity(ctx, []);
        if (current.effect?.alarm && ctx.tainted()) throw new ToolRefusal("tainted", TAINTED_ALARM);
        const fresh = await freshCheck(input, allowed);
        if (!fresh) {
          if (fromCard) throw drift("it is riskier now than the card showed");
          return {
            executed: { step: ctx.step, tool: tool.name, summary: current.summary, ok: false, line: `⏳ ${current.summary}: this needs a tap on a card first`, actionId: null, undoable: false },
            outcome: null,
            riskRose: true,
          };
        }
        current = fresh;
        if (fresh.effect?.alarm && ctx.tainted()) throw new ToolRefusal("tainted", TAINTED_ALARM);

        // the requester's steps are counted one at a time; the lock ends before the write, so a long mass job
        // never keeps the same person's ban or lockdown waiting (§4.3)
        const actionId = await withRequesterLock(ctx.guild.id, requesterId, async () => {
          await checkVelocity(ctx, fresh.velocity ?? []);
          return recordRunning(tool, ctx, requesterId, fresh);
        });
        return runWrite(input, fresh, actionId);
      },
    );
  } catch (err) {
    return refuse(err).catch((inner: unknown): StepOutput => {
      logger.error({ err: inner, tool: tool.name }, "agent step failed while failing");
      return { executed: failedStep(ctx, tool.name, tool.name, "something went wrong", null), outcome: null, riskRose: false };
    });
  }
}

/** the "running" row, before the write. Without it an uncounted step still runs (no Undo); a counted one doesn't */
async function recordRunning(tool: AnyAgentTool, ctx: ToolContext, requesterId: string, prepared: Prepared): Promise<number | null> {
  try {
    return await ctx.store.actions.record({ ...ledgerRow(tool, ctx, requesterId, redacted(tool, prepared), prepared), status: "running", error: null });
  } catch (err) {
    ctx.log.error({ err, tool: tool.name }, "could not record an agent step before it ran");
    if (prepared.velocity?.length && requesterId !== ctx.guild.ownerId) throw new ToolRefusal("limit", CANT_RECORD);
    return null;
  }
}

/** does it, finishes the row and alerts the owner after an alarm change; the write's own errors end here */
async function runWrite(input: StepInput, prepared: Prepared, actionId: number | null): Promise<StepOutput> {
  const { tool, ctx, undo } = input;
  let outcome: ToolOutcome | null = null;
  let error: string | null = null;
  bindActionId(ctx, actionId);
  // anti-nuke counts the audit entries of this write, and only this write, against ctx.member
  const endWrite = beginAgentWrite(ctx.auditReason, prepared.targets.map((t) => t.id));
  try {
    if (undo && !tool.undo) throw new ToolRefusal("unsupported", "That can't be undone.");
    outcome = undo ? await tool.undo!(prepared, ctx) : await tool.execute(prepared, ctx);
    if (!outcome.ok) error = outcome.summary;
  } catch (err) {
    error = failureOf(err, tool, prepared, ctx).reason;
  } finally {
    endWrite((outcome?.created ?? []).map((c) => c.id));
  }
  const ok = error === null;
  for (const made of outcome?.created ?? []) ctx.created.set(made.kind, made.name, made.id);

  // a mass step that stopped half-way still offers to undo what it did
  let undoPlan = storableUndo(outcome?.undo, ctx, tool.name);
  if (actionId !== null) {
    const finish = {
      status: ok ? ("done" as const) : ("failed" as const),
      error: ok ? null : cut(error!, LEDGER_TEXT_MAX),
      resultSummary: outcome ? cut([outcome.summary, ...(outcome.logLines ?? [])].join(" · "), LEDGER_TEXT_MAX) : null,
      undo: undoPlan,
      createdIds: ledgerIds((outcome?.created ?? []).map((c) => c.id)),
      snapshot: storableSnapshot(outcome?.snapshot, ctx, tool.name),
    };
    try {
      await ctx.store.actions.finish(actionId, ctx.guild.id, finish);
    } catch (err) {
      ctx.log.error({ err, tool: tool.name, actionId }, "could not finish an agent step's ledger row");
      undoPlan = null;
    }
  }
  const line = ok ? `✅ ${outcome!.summary}` : `❌ ${prepared.summary}: ${error}`;
  if (ok && prepared.effect?.alarm) {
    await alertOwner(ctx.guild, ctx.settings, { title: prepared.summary, askerId: ctx.member.id, lines: [], actionId }).catch((err: unknown) =>
      ctx.log.error({ err, tool: tool.name, actionId }, "could not alert the owner about an alarm change"),
    );
  }
  return {
    executed: { step: ctx.step, tool: tool.name, summary: prepared.summary, ok, line, actionId, undoable: actionId !== null && undoPlan !== null },
    outcome,
    riskRose: false,
  };
}

// ───────────────────────────────────────────────────────────── Approve

/** Approve: the requester's live context, gateTool (live rank, mode, fresh overrides), then executeStep with the card's risk as queuedRisk (an undoOf step claims the undo first) */
export async function recheckAndExecute(input: {
  tool: AnyAgentTool;
  step: PlannedStep;
  base: ToolContextBase;
  requesterId: string;
  approverId: string;
  planId: string;
  created: CreatedRegistry;
  signal: AbortSignal;
  progress: (line: string) => void;
  store: AgentStore;
}): Promise<{ executed: ExecutedStep; outcome: ToolOutcome | null }> {
  const { tool, step, base, requesterId, store } = input;
  const summary = step.prepared.summary;
  try {
    // a plan can become tainted after this step joined it. A plan that can't be read counts as tainted: that only
    // stops alarm changes
    const plan = await store.plans.get(base.guild.id, input.planId).catch(() => null);
    const tainted = plan ? plan.tainted : true;
    let ctx: ToolContext;
    try {
      ctx = await makeToolContext(base, {
        actorId: requesterId,
        planId: input.planId,
        approverId: input.approverId,
        undoOf: step.undoOf ?? null,
        step: step.step,
        created: input.created,
        signal: input.signal,
        taint: () => undefined,
        tainted: () => tainted,
        progress: input.progress,
        store,
        seenIds: null,
      });
    } catch (err) {
      const reason = err instanceof ToolRefusal ? err.reason : SETTINGS_LOADING_REASON;
      if (!(err instanceof ToolRefusal)) logger.warn({ err, planId: input.planId }, "could not build an approved step's context");
      return { executed: failedStep(step, tool.name, summary, `${CHANGED_SINCE}: ${reason}`, null), outcome: null };
    }

    const refused = async (err: unknown) => {
      const failure = failureOf(err, tool, step.prepared, ctx);
      const reason = ABOUT_THE_CARD.has(failure.code) ? `${CHANGED_SINCE}: ${failure.reason}` : failure.reason;
      const actionId = await recordRefused(tool, ctx, requesterId, redacted(tool, step.prepared), step.prepared, reason);
      return { executed: failedStep(ctx, tool.name, summary, reason, actionId), outcome: null };
    };

    try {
      gateTool(tool, ctx, overridesOf(ctx));
    } catch (err) {
      return await refused(err);
    }

    const run = { tool, rawInput: step.rawInput, prepared: step.prepared, ctx, requesterId, queuedRisk: step.prepared.risk };
    if (step.undoOf === undefined) {
      const { executed, outcome } = await runStep(run, true);
      return { executed, outcome };
    }

    let action: ActionRow | null;
    try {
      const row = await store.actions.get(base.guild.id, step.undoOf);
      if (!row) throw new ToolRefusal("drift", "I can't find the action it would undo.");
      await requireMayUndo(ctx, row);
      // as when Undo was pressed: the presser may use the action's own tool too, not only the one that reverses it
      const original = agentRuntime()?.registry.get(row.tool);
      if (!original) throw new ToolRefusal("unsupported", "ZARU can't undo that any more.");
      if (original !== tool) gateTool(original, ctx, overridesOf(ctx));
      // a claimed undo can't be offered again: check the brakes that have nothing to do with it first
      if (ctx.signal.aborted) throw new ToolRefusal("limit", STOPPED);
      const paused = aiDiscordPausedUntil();
      if (paused) throw new ToolRefusal("limit", pausedLine(paused));
      await checkVelocity(ctx, []);
      action = await store.actions.claimUndo(base.guild.id, step.undoOf, ctx.member.id);
      if (!action?.undo) throw new ToolRefusal("drift", "it was already undone, or its Undo has expired.");
    } catch (err) {
      return await refused(err);
    }
    const { executed, outcome } = await runStep({ ...run, undo: { actionId: action.id, data: action.undo.data } }, true);
    await store.actions
      .finishUndo(base.guild.id, action.id, executed.ok, cut(executed.ok ? (outcome?.summary ?? "undone") : executed.line, LEDGER_TEXT_MAX))
      .catch((err: unknown) => ctx.log.error({ err, actionId: action.id }, "could not finish an undo's state"));
    return { executed, outcome };
  } catch (err) {
    logger.error({ err, planId: input.planId, tool: tool.name }, "approved step failed");
    return { executed: failedStep(step, tool.name, summary, "something went wrong, so it didn't run", null), outcome: null };
  }
}

// ───────────────────────────────────────────────────────────── Undo

/** the presser asked for the action, or their live rank is strictly higher than the requester's (§1.9) */
async function requireMayUndo(ctx: ToolContext, action: ActionRow): Promise<void> {
  if (action.requesterId === ctx.member.id || ctx.member.id === ctx.guild.ownerId) return;
  let rank: ToolContext["rank"] = "member";
  try {
    rank = agentRankOf(await ctx.guild.members.fetch(action.requesterId), contextConfig(ctx)?.rows ?? []);
  } catch (err) {
    // someone who left has no rank here; any other answer means we don't know
    if (discordCode(err) !== 10007) throw new ToolRefusal("rank", "I can't check who asked for that right now; try again in a moment.");
  }
  if (RANK_ORDER[ctx.rank] <= RANK_ORDER[rank]) throw new ToolRefusal("rank", `Only <@${action.requesterId}>, or someone of higher rank, can undo that.`);
}

/** Undo: the presser's live context, gateTool for the action's tool, prepareUndo (drift and its own risk) */
export async function prepareUndoStep(input: {
  action: ActionRow;
  base: ToolContextBase;
  presserId: string;
  signal: AbortSignal;
  store: AgentStore;
}): Promise<{ ok: true; tool: AnyAgentTool; prepared: Prepared; ctx: ToolContext } | { ok: false; error: string }> {
  const { action, base, store } = input;
  try {
    if (action.guildId !== base.guild.id) return { ok: false, error: "That action isn't from this server." };
    if (!action.undo) return { ok: false, error: "That can't be undone." };
    if (action.undoState !== "available") return { ok: false, error: action.undoState === "expired" ? "Undo has expired for this." : "That was already undone, or an undo is running." };
    if (action.undoExpiresAt && action.undoExpiresAt.getTime() <= Date.now()) return { ok: false, error: "Undo has expired for this." };
    const registry = agentRuntime()?.registry;
    const tool = registry?.get(action.undo.tool);
    const original = registry?.get(action.tool);
    if (!tool?.prepareUndo || !tool.undo || !original) return { ok: false, error: "ZARU can't undo that any more." };
    const ctx = await makeToolContext(base, {
      actorId: input.presserId,
      planId: null,
      approverId: null,
      undoOf: action.id,
      step: 1,
      created: createdRegistry(),
      signal: input.signal,
      taint: () => undefined,
      tainted: () => false,
      progress: () => undefined,
      store,
      seenIds: null,
    });
    try {
      await requireMayUndo(ctx, action);
      gateTool(original, ctx, overridesOf(ctx));
      if (tool !== original) gateTool(tool, ctx, overridesOf(ctx));
      return { ok: true, tool, prepared: withRisk(tool, await tool.prepareUndo(action.undo.data, ctx), true), ctx };
    } catch (err) {
      return { ok: false, error: failureOf(err, tool, null, ctx).reason };
    }
  } catch (err) {
    if (err instanceof ToolRefusal) return { ok: false, error: err.reason };
    logger.warn({ err, actionId: action.id }, "could not prepare an undo");
    return { ok: false, error: "I couldn't check that right now; try again in a moment." };
  }
}
