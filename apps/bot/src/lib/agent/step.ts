// One write, start to finish (design.md §1.5, §1.7). makeToolContext builds what a tool call receives from the live
// member, rank, mode and settings; prepareCall runs zod, the gate and prepare() and sets the step's risk from its
// consequence; executeStep is the one path for immediate steps, Approve and Undo: locks, a fresh check, velocity, a
// "running" ledger row, the write, the finished row. Nothing here ever throws to its caller except makeToolContext
// and defaultRecheck, whose refusals the callers turn into lines.
import { PermissionFlagsBits, type Guild, type GuildBasedChannel, type GuildMember, type GuildTextBasedChannel } from "discord.js";
import { PRIVATE_TEXT_TOOLS } from "@knox/config";
import { RANK_ORDER, hasMinRank } from "@knox/shared";
import type { KnoxClient } from "../../client.js";
import type { CommandOverrideRow, PermissionRoleRow } from "../../types.js";
import { SETTINGS_LOADING_REASON, isConfigUnknown, markConfigUnknown, overrideDecision } from "../../permissions/resolve.js";
import { logger } from "../../logger.js";
import { botPermissionLine, isDiscordPermissionError } from "../assistant/discord-perm.js";
import { isGainLine } from "./access-diff.js";
import { agentTag, alertOwner, beginAgentWrite } from "./audit.js";
import { STOPPED, bindActionId, withRequesterLock, withTargetLock } from "./batch.js";
import { ToolRefusal, type Candidate, type RefusalCode } from "./errors.js";
import { guildAiPolicy } from "./flags.js";
import { loadGovernance, peekGovernance } from "./governance/policy-cache.js";
import { actionsOff, agentRankOf, askerFrom, bindContextConfig, contextConfig, dragAboveLine, gateTool, loadSelfRolePanels, missingPermsLine } from "./gate.js";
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
  type TargetKind,
  type ToolContext,
  type ToolContextBase,
  type ToolOutcome,
  type UndoPlan,
  type VelocityCharge,
  type VelocityKind,
} from "./types.js";

const P = PermissionFlagsBits;

const MAX_LEDGER_IDS = 20;
const LEDGER_INPUT_MAX = 4 * 1024;
const SNIPPET_MAX = 200;
const LEDGER_TEXT_MAX = 500;
const UNDO_DATA_MAX = 64 * 1024;
const SNAPSHOT_MAX = 256 * 1024;

const TAINTED_ALARM = "I read other people's text in this conversation, so I won't switch off logs or protections now; ask for it again in a new message, without using reply.";
const CANT_RECORD = "I can't check my safety limits right now, so I won't do that; try again in a minute.";
const UNDO_GONE = "it was already undone, or its Undo has expired.";
/** before each further try at a ledger row the database didn't take */
const FINISH_RETRY_MS = [200, 1_000];

// ───────────────────────────────────────────────────────────── contexts

/** names created earlier in the turn or plan; "New Role", "@new role" and "new-role" are the same name */
export function createdRegistry(): CreatedRegistry {
  const ids = new Map<string, string>();
  return {
    get: (kind: CreatedKind, name: string) => ids.get(createdNameKey(kind, name)),
    set: (kind: CreatedKind, name: string, id: string) => {
      ids.set(createdNameKey(kind, name), id);
    },
    made: (id: string) => id !== "pending" && [...ids.values()].includes(id),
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
  /** "answer" where everyone gets answers only (/ask, the AI channel), staff too; it never gives more than the asker's rank */
  mode?: AgentMode;
}): Promise<ToolContextBase> {
  const { client, guild, channel, member } = input;
  const [config] = await Promise.all([client.guildConfig.get(guild.id), governanceFor(client, guild.id, false)]);
  const asker = askerFrom(member, agentRankOf(member, config.permissionRows), channel.id);
  return {
    client,
    guild,
    channel,
    asker: input.mode === "answer" ? { ...asker, mode: "answer" } : asker,
    // only the asker's own files ever reach a tool
    attachments: (input.attachments ?? []).filter((a) => a.authorId === member.id),
    askedAt: input.askedAt ?? Date.now(),
    replyVisibility: input.replyVisibility,
    turnId: input.turnId,
    instruction: input.instruction,
  };
}

/** how long an Undo waits for the server's AI settings: it runs without them too, but a co-owner's rank stands there */
const UNDO_WAITS_MS = 500;
const governanceFor = (client: KnoxClient, guildId: string, undo: boolean) => loadGovernance(client, guildId, undo ? UNDO_WAITS_MS : undefined);

/** an Undo works in every mode of the server */
function modeOf(member: GuildMember, rank: ToolContext["rank"], overrides: readonly CommandOverrideRow[], undo: boolean): AgentMode {
  if (!undo && actionsOff(member.guild)) return "answer";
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
  const undo = typeof opts.undoOf === "number";
  const [config] = await Promise.all([client.guildConfig.get(guild.id), governanceFor(client, guild.id, undo)]);
  const rows: readonly PermissionRoleRow[] = config.permissionRows;
  const overrides: readonly CommandOverrideRow[] = config.overrides;
  const rank = agentRankOf(member, rows);
  const mode = modeOf(member, rank, overrides, undo);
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
  bindContextConfig(ctx, { rows, overrides, governance: peekGovernance(client, guild.id) });
  // the sync self-grant check (requireGrantable) reads the self-role panels from a cache: fill it here
  if (mode === "agent") await loadSelfRolePanels(client, guild.id);
  return ctx;
}

/** the overrides this context was built with; unknown ones fail writes closed in gateTool */
function overridesOf(ctx: ToolContext): readonly CommandOverrideRow[] {
  return contextConfig(ctx)?.overrides ?? markConfigUnknown<CommandOverrideRow[]>([]);
}

// ───────────────────────────────────────────────────────────── risk and refusals

/** what the step does, to at least as many things as it counts; for a write that doesn't say: as many as it names or counts */
function effectOf(prepared: Prepared): StepEffect {
  const { effect, count = 0, targets } = prepared;
  return effect ? { ...effect, fanout: Math.max(effect.fanout, count) } : stepEffect({ fanout: Math.max(targets.length, count) });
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

type Failure = { code: RefusalCode | null; reason: string; candidates: Candidate[] };

const UNREACHABLE = "I can't reach something I need right now; try again in a minute.";

/** from the database's driver or the system, whose text is for the log only. Discord's codes are numbers, discord.js's own are CamelCase */
function isSystemError(err: unknown): boolean {
  const { name, code } = (err ?? {}) as { name?: unknown; code?: unknown };
  return name === "PostgresError" || (typeof code === "string" && /^[A-Z0-9_]+$/.test(code));
}

/** any error as a line the asker can read; a surprise is logged with its details */
function failureOf(err: unknown, tool: AnyAgentTool, prepared: Prepared | null, ctx: ToolContext): Failure {
  if (err instanceof ToolRefusal) return { code: err.code, reason: err.reason, candidates: [...err.candidates] };
  if (isDiscordPermissionError(err)) return { code: "bot_permission", reason: lackingLine(tool, prepared, ctx), candidates: [] };
  ctx.log.warn({ err, tool: tool.name }, "agent step failed");
  if (isSystemError(err)) return { code: null, reason: UNREACHABLE, candidates: [] };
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

/** where the calls of a private tool hold the person's own words; retention.ts clears the same ones from older rows */
const PRIVATE_KEYS = ["text", "notes", "when", "cut"];
/** a DM from the staff is in the mod log; the ledger has who got it and its length (dm.ts) */
const WORDLESS = new Set([...PRIVATE_TEXT_TOOLS, "dm_member"]);

/** what is stored of a call. Private words never are, not of a refused call either */
function inputFor(tool: AnyAgentTool, value: unknown): JsonValue {
  const kept = ledgerInput(value);
  if (!WORDLESS.has(tool.name)) return kept;
  if (!kept || typeof kept !== "object" || Array.isArray(kept)) return null;
  return Object.fromEntries(Object.entries(kept).filter(([key]) => !PRIVATE_KEYS.includes(key)));
}

function redacted(tool: AnyAgentTool, prepared: Prepared): JsonValue {
  try {
    return inputFor(tool, tool.redact ? tool.redact(prepared.input) : prepared.input);
  } catch {
    return inputFor(tool, prepared.input);
  }
}

function ledgerIds(ids: Iterable<string>): string[] {
  return [...new Set([...ids].filter(Boolean))].slice(0, MAX_LEDGER_IDS);
}

/** what a ledger row needs of a context: a refusal before there is one is on the record too */
type LedgerContext = Pick<ToolContext, "guild" | "asker" | "turnId" | "planId" | "step" | "approverId" | "undoOf" | "auditReason" | "store" | "log">;

function ledgerRow(tool: AnyAgentTool, ctx: LedgerContext, requesterId: string, input: JsonValue, prepared: Prepared | null) {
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
async function recordRefused(tool: AnyAgentTool, ctx: LedgerContext, requesterId: string, input: JsonValue, prepared: Prepared | null, error: string): Promise<number | null> {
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
): Promise<{ ok: true; prepared: Prepared; risk: RiskClass; rawInput: JsonValue } | { ok: false; error: string; candidates: Candidate[] }> {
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
    if (!invalid && tool.risk !== "read") await recordRefused(tool, ctx, ctx.member.id, inputFor(tool, rawInput), prepared, failure.reason);
    return { ok: false, error: failure.reason, candidates: failure.candidates };
  }
}

// ───────────────────────────────────────────────────────────── the fresh check

const FLAGS = ["grants", "lowers", "destroys", "punishes", "alarm"] as const satisfies ReadonlyArray<keyof StepEffect>;

/** how many things the step touches, whichever way its tool says so */
function sizeOf(prepared: Prepared): number {
  return Math.max(prepared.count ?? 0, prepared.effect?.fanout ?? 0, prepared.targets.length);
}

/** a thing an earlier step of the same plan was to create has its real id by now */
function realId(id: string, ctx: ToolContext): string {
  const pending = parsePendingTargetId(id);
  const made = pending ? ctx.created.get(pending.kind, pending.name) : undefined;
  return made && made !== "pending" ? made : id;
}

const MANY_OF: ReadonlySet<TargetKind> = new Set<TargetKind>(["member", "user", "message"]);

/**
 * What the step locks: its targets. A step on many people or messages leaves those out: it can take minutes, and must not
 * keep a ban or a timeout of one of them waiting
 */
function lockIds(prepared: Prepared, ctx: ToolContext): string[] {
  const { targets } = prepared;
  const many = targets.filter((t) => MANY_OF.has(t.kind)).length > 1;
  return targets.filter((t) => !many || !MANY_OF.has(t.kind)).map((t) => `${ctx.guild.id}:${realId(t.id, ctx)}`);
}

/** why the step is no longer the one that was prepared, or null: other targets, more of them, or more access given */
function targetDrift(stored: Prepared, fresh: Prepared, ctx: ToolContext, mayShrink: boolean): string | null {
  const before = new Set(stored.targets.map((t) => realId(t.id, ctx)));
  const now = new Set(fresh.targets.map((t) => realId(t.id, ctx)));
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
  // the lines name only some of what a big change gives; `gains` stands for all of it
  if (now.gains && now.gains !== was.gains) return "the access it gives isn't what the card showed";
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
  /** claim: this step takes the Undo itself, just before it runs, and gives it back if it fails; its data then comes from the action's row */
  undo?: { actionId: number; data: JsonValue; claim?: boolean };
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

/** Stop, or a pause of all AI calls to Discord */
function requireMayRun(ctx: ToolContext): void {
  if (ctx.signal.aborted) throw new ToolRefusal("limit", STOPPED);
  const paused = aiDiscordPausedUntil();
  if (paused) throw new ToolRefusal("limit", pausedLine(paused));
}

/** the same step's context from the live member, rank, mode, settings and overrides, once it is the step's turn */
async function contextNow(ctx: ToolContext): Promise<ToolContext> {
  try {
    return await makeToolContext(ctx, { ...ctx, actorId: ctx.member.id });
  } catch (err) {
    if (err instanceof ToolRefusal) throw err;
    ctx.log.warn({ err }, "could not read a step's live context");
    throw new ToolRefusal("settings_loading", SETTINGS_LOADING_REASON);
  }
}

/** as when Undo was pressed: the action is there, the presser may undo it and may use its own tool, not only the one that reverses it */
async function undoNow(undo: NonNullable<StepInput["undo"]>, tool: AnyAgentTool, ctx: ToolContext): Promise<NonNullable<StepInput["undo"]>> {
  const row = await ctx.store.actions.get(ctx.guild.id, undo.actionId);
  if (!row) throw new ToolRefusal("drift", "I can't find the action it would undo.");
  await requireMayUndo(ctx, row);
  const original = agentRuntime()?.registry.get(row.tool);
  if (!original) throw new ToolRefusal("unsupported", "ZARU can't undo that any more.");
  if (original !== tool) gateTool(original, ctx, overridesOf(ctx));
  if (!undo.claim) return undo;
  if (!row.undo || row.undoState !== "available") throw new ToolRefusal("drift", UNDO_GONE);
  return { ...undo, data: row.undo.data };
}

/**
 * A write, under its targets' locks (and the requester's lock while it is counted and recorded). Once it has them, all
 * from the live server: the hold check; the requester's rank, mode and permissions and the gate; a fresh check
 * (tool.recheck, defaultRecheck, or prepareUndo for an undo) whose targets must match and whose risk must not rise above
 * queuedRisk (low for an immediate step): a rise returns riskRose and runs nothing; an alarm step in a tainted turn or
 * plan is refused; checkVelocity with the fresh charges; the Undo claimed, when the step is to; a "running" ledger row;
 * execute (or undo); finish the row (with its snapshot); alertOwner after an alarm step. Refused after Stop and while
 * aiDiscordPausedUntil() is set. Never throws.
 */
export async function executeStep(input: StepInput): Promise<StepOutput> {
  return runStep(input, false);
}

async function runStep(input: StepInput, fromCard: boolean): Promise<StepOutput> {
  const { tool, requesterId } = input;
  let ctx = input.ctx;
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
    requireMayRun(ctx);

    return await withTargetLock(
      lockIds(input.prepared, ctx),
      async (): Promise<StepOutput> => {
        requireMayRun(ctx);
        // a held requester learns that first, before the fresh check asks Discord anything
        await checkVelocity(ctx, []);
        // the wait may have been long: who asks, and what they may do, is read again
        ctx = await contextNow(ctx);
        gateTool(tool, ctx, overridesOf(ctx));
        const undo = input.undo && (await undoNow(input.undo, tool, ctx));
        if (current.effect?.alarm && ctx.tainted()) throw new ToolRefusal("tainted", TAINTED_ALARM);
        const fresh = await freshCheck({ ...input, ctx, undo }, allowed);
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
        const { actionId, startedAt } = await withRequesterLock(
          ctx.guild.id,
          requesterId,
          async () => {
            requireMayRun(ctx);
            const startedAt = Date.now();
            await checkVelocity(ctx, fresh.velocity ?? []);
            if (!undo?.claim) return { startedAt, actionId: await recordRunning(tool, ctx, requesterId, fresh) };
            if (!(await ctx.store.actions.claimUndo(ctx.guild.id, undo.actionId, ctx.member.id))) throw new ToolRefusal("drift", UNDO_GONE);
            try {
              return { startedAt, actionId: await recordRunning(tool, ctx, requesterId, fresh) };
            } catch (err) {
              await finishClaimedUndo(ctx, undo.actionId, false, CANT_RECORD);
              throw err;
            }
          },
          ctx.signal,
        );
        const result = await runWrite({ tool, ctx, prepared: fresh, undo: !!undo, actionId, startedAt });
        if (undo?.claim) await finishClaimedUndo(ctx, undo.actionId, result.executed.ok, result.executed.ok ? (result.outcome?.summary ?? "undone") : result.executed.line);
        return result;
      },
      ctx.signal,
    );
  } catch (err) {
    return refuse(err).catch((inner: unknown): StepOutput => {
      logger.error({ err: inner, tool: tool.name }, "agent step failed while failing");
      return { executed: failedStep(ctx, tool.name, tool.name, "something went wrong", null), outcome: null, riskRose: false };
    });
  }
}

/** the claimed Undo is used up, or can be tried again */
async function finishClaimedUndo(ctx: ToolContext, actionId: number, ok: boolean, note: string): Promise<void> {
  await ctx.store.actions
    .finishUndo(ctx.guild.id, actionId, ok, cut(note, LEDGER_TEXT_MAX))
    .catch((err: unknown) => ctx.log.error({ err, actionId }, "could not finish an undo's state"));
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

/** the kinds a step does only to accounts its tool counted as fresh */
function freshKinds(charges: readonly VelocityCharge[]): Set<VelocityKind> {
  const fresh = new Set(charges.filter((c) => c.fresh > 0).map((c) => c.kind));
  for (const c of charges) if (c.established > 0) fresh.delete(c.kind);
  return fresh;
}

async function finishRow(ctx: ToolContext, tool: string, actionId: number, finish: Parameters<AgentStore["actions"]["finish"]>[2]): Promise<boolean> {
  for (let attempt = 0; ; attempt++) {
    try {
      await ctx.store.actions.finish(actionId, ctx.guild.id, finish);
      return true;
    } catch (err) {
      const wait = FINISH_RETRY_MS[attempt];
      if (wait === undefined) {
        ctx.log.error({ err, tool, actionId }, "could not finish an agent step's ledger row");
        return false;
      }
      await new Promise((resolve) => setTimeout(resolve, wait));
    }
  }
}

/** the ledger row of the step each context runs */
const runningRows = new WeakMap<ToolContext, number>();

/** for a tool's execute() and undo(): the ledger row of the step that runs with this context; null when there is none, or it couldn't be written */
export function actionIdOf(ctx: ToolContext): number | null {
  return runningRows.get(ctx) ?? null;
}

/** does it, finishes the row and alerts the owner after an alarm change; the write's own errors end here */
async function runWrite(input: { tool: AnyAgentTool; ctx: ToolContext; prepared: Prepared; undo: boolean; actionId: number | null; startedAt: number }): Promise<StepOutput> {
  const { tool, ctx, prepared, undo, actionId, startedAt } = input;
  let outcome: ToolOutcome | null = null;
  let error: string | null = null;
  /** the tool itself said no: nothing was changed */
  let declined = false;
  bindActionId(ctx, actionId);
  if (actionId !== null) runningRows.set(ctx, actionId);
  // anti-nuke counts the audit entries of this write, and only this write, against ctx.member
  const endWrite = beginAgentWrite(ctx.auditReason, prepared.targets.map((t) => t.id), { startedAt, freshOnly: freshKinds(prepared.velocity ?? []), ownUnused: undo && prepared.ownUnused === true });
  try {
    if (undo && !tool.undo) throw new ToolRefusal("unsupported", "That can't be undone.");
    outcome = undo ? await tool.undo!(prepared, ctx) : await tool.execute(prepared, ctx);
    if (!outcome.ok) error = outcome.summary;
  } catch (err) {
    declined = err instanceof ToolRefusal;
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
    if (!(await finishRow(ctx, tool.name, actionId, finish))) undoPlan = null;
  }
  const line = ok ? `✅ ${outcome!.summary}` : `❌ ${prepared.summary}: ${error}`;
  if (prepared.effect?.alarm && !declined) {
    const title = ok ? prepared.summary : `${prepared.summary} (it reported an error, so it may or may not have happened)`;
    await alertOwner(ctx.guild, ctx.settings, { title, askerId: ctx.member.id, lines: prepared.warnings ?? [], actionId }).catch((err: unknown) =>
      ctx.log.error({ err, tool: tool.name, actionId }, "could not alert the owner about an alarm change"),
    );
  }
  const access = ok ? (prepared.effect?.access ?? []) : [];
  return {
    executed: { step: ctx.step, tool: tool.name, summary: prepared.summary, ok, line, actionId, undoable: actionId !== null && undoPlan !== null, ...(access.length ? { access: [...access] } : {}), ...(ok && outcome?.personal ? { personal: true as const } : {}) },
    outcome,
    riskRose: false,
  };
}

// ───────────────────────────────────────────────────────────── Approve

/** Approve: the requester's live context, gateTool (live rank, mode, fresh overrides), then executeStep with the card's risk as queuedRisk (an undoOf step claims the undo just before it runs) */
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
      const reason = `${CHANGED_SINCE}: ${err instanceof ToolRefusal ? err.reason : SETTINGS_LOADING_REASON}`;
      if (!(err instanceof ToolRefusal)) logger.warn({ err, planId: input.planId }, "could not build an approved step's context");
      const without: LedgerContext = {
        guild: base.guild,
        asker: base.asker,
        turnId: base.turnId,
        planId: input.planId,
        step: step.step,
        approverId: input.approverId,
        undoOf: step.undoOf ?? null,
        auditReason: agentTag({ askerId: requesterId, approverId: input.approverId, planId: input.planId, turnId: base.turnId }),
        store,
        log: logger,
      };
      const actionId = await recordRefused(tool, without, requesterId, redacted(tool, step.prepared), step.prepared, reason);
      return { executed: failedStep(step, tool.name, summary, reason, actionId), outcome: null };
    }

    const undo = step.undoOf === undefined ? undefined : { actionId: step.undoOf, data: null, claim: true };
    const { executed, outcome } = await runStep({ tool, rawInput: step.rawInput, prepared: step.prepared, ctx, requesterId, queuedRisk: step.prepared.risk, undo }, true);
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
