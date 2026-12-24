// The contract every agent package codes against (design.md §1.6). Owned by the core package.
// Change it only through a design update: tools, data, brain, cards and wiring are built in parallel against it.
import type Anthropic from "@anthropic-ai/sdk";
import type { Guild, GuildMember, GuildTextBasedChannel, PermissionFlagsBits } from "discord.js";
import type { Logger } from "pino";
import type { ZodType, ZodTypeDef } from "zod";
import type { KnoxRank } from "@knox/shared";
import type { GuildSettings } from "@knox/config";
import type { KnoxClient } from "../../client.js";

// ───────────────────────────────────────────────────────────── basics

export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };
export type JsonObject = { [key: string]: JsonValue };

/** a Discord permission flag name, e.g. "BanMembers" (PermissionFlagsBits keys) */
export type PermissionKey = keyof typeof PermissionFlagsBits;

/** "agent": staff (live agent rank mod, admin or owner) acting on the server. "answer": everyone else, questions only. */
export type AgentMode = "agent" | "answer";

/**
 * read: changes nothing. low: raises a protection, restores a recorded state, or makes one reversible change; runs at
 * once. confirm: grants power or access, lowers a protection, destroys, punishes or touches several targets; queued
 * for the asker's one-tap card. Decided by code (tool, prepare and the step's effect), never by the model.
 */
export type RiskClass = "read" | "low" | "confirm";

export const RISK_ORDER: Record<RiskClass, number> = { read: 0, low: 1, confirm: 2 };

export type ToolGroup =
  | "lookup" // server, channel, role, member, message, audit-log reads
  | "knowledge" // FAQ, rules, commands, memory, reminders (self)
  | "channels"
  | "threads"
  | "roles"
  | "members"
  | "moderation"
  | "voice"
  | "messages"
  | "events"
  | "server"
  | "security"
  | "automod"
  | "expressions"
  | "invites"
  | "webhooks"
  | "zaru"
  | "undo";

/** how the turn started (design.md §1.1) */
export type TurnEntry = "mention" | "zaru_word" | "prefix" | "reply" | "slash_zaru" | "slash_ask" | "ai_channel" | "catch_up";

/**
 * Who a member target may be (core requireMemberTarget, design.md §1.2 check 11).
 * punish: never the guild owner, ZARU or another bot, never the asker, never a member at or above the asker; protected roles refused.
 * affect: never the guild owner, ZARU or another bot, never a member at or above the asker; the asker only where the tool allows self.
 * self_only: only the asker. none: the tool targets no member.
 */
export type TargetRule = "punish" | "affect" | "self_only" | "none";

// ───────────────────────────────────────────────────────────── authority

/** who is asking, decided by code from the Discord member; a snapshot for prompts and records */
export type Asker = {
  guildId: string;
  /** where the turn was asked: a channel or a thread id */
  channelId: string;
  userId: string;
  /** the asker's @username, sanitized: only they can change it (staff can set a nickname), so it may sit in the trusted context */
  username: string;
  /** agent rank: the guild owner, the owner's staff mapping and real Discord powers, never a guess from a role name */
  rank: KnoxRank;
  /** "agent" iff rank is mod, admin or owner */
  mode: AgentMode;
  isGuildOwner: boolean;
  /** highest first, at most 12, sanitized labels (prompt only) */
  roleNames: string[];
};

// ───────────────────────────────────────────────────────────── tool schemas (strict-compatible subset)

/** every property required, additionalProperties false, no unions, no numeric/length keywords (ranges go in descriptions) */
export type ToolSchemaProp =
  | { type: "string"; description: string; enum?: readonly string[] }
  | { type: "integer"; description: string }
  | { type: "number"; description: string }
  | { type: "boolean"; description: string }
  | { type: "array"; description: string; items: { type: "string"; enum?: readonly string[] } };

export type ToolInputSchema = {
  type: "object";
  properties: Record<string, ToolSchemaProp>;
  /** must list every key of properties */
  required: readonly string[];
  additionalProperties: false;
};

// ───────────────────────────────────────────────────────────── targets, prepared steps, outcomes

export type TargetKind =
  | "member"
  | "user"
  | "role"
  | "channel"
  | "category"
  | "thread"
  | "message"
  | "emoji"
  | "sticker"
  | "event"
  | "invite"
  | "webhook"
  | "automod_rule"
  | "setting"
  | "zaru_row";

/**
 * A resolved target: always an id the guild owns. `label` is human-facing only (cards, mod log), already escaped by
 * core: a person's @username (Discord restricts its characters), a role's or channel's name. Never sent to the model.
 */
export type TargetRef = { kind: TargetKind; id: string; label: string; channelId?: string };

export type CreatedKind = "channel" | "category" | "role" | "thread" | "message" | "emoji" | "sticker" | "invite" | "webhook" | "event" | "automod_rule";

/** the requester's rolling counts (design.md §4.3); "channel" and "role" count creates and deletes, *_delete only deletes, "thread" only threads started */
export type VelocityKind = "ban" | "kick" | "punish" | "channel" | "channel_delete" | "thread" | "role" | "role_delete" | "webhook" | "messages" | "grant" | "members" | "dm";

/** what one step adds to those counts; fresh = joined under 24 h ago with no roles, or a non-member account under 30 days old */
export type VelocityCharge = { kind: VelocityKind; established: number; fresh: number };

/**
 * What a write does, worked out by code from the live server before any card (design.md §2.0 "Consequences and risk").
 * Core's riskForEffect turns it into the step's lowest risk: raising a protection runs at once; a grant, an unrestored
 * lowering, a delete, a punishment or more than one target waits for the asker's card.
 */
export type StepEffect = {
  /** someone gains a dangerous permission, or sight of a staff-only channel or a private thread, judged against what they hold now; or an overwrite edit shows a channel to someone who couldn't see it. For a restore, only a dangerous permission coming back counts: the recorded state already gave the rest */
  grants: boolean;
  /** a protection gets weaker: @everyone or a role gains a permission it lacked; a lock, lockdown, raid mode, pause, timeout, ban, quarantine or voice mute is lifted; a protection, log, log channel or module is switched off or moved; verification or the content filter goes down; blocked words go */
  lowers: boolean;
  /** a protection gets stronger: a lock, lockdown, raid mode, a pause, slowmode or verification up, a channel's access taken from @everyone or a role, a permission taken from @everyone, a protection switched on */
  raises: boolean;
  /** something is deleted */
  destroys: boolean;
  /** an action against one member: timeout, kick, ban, voice mute, deafen or disconnect, quarantine, a role or a channel permission taken from them */
  punishes: boolean;
  /** members, channels, roles or messages the step touches */
  fanout: number;
  /** the lowering only puts back a state ZARU or /lock recorded (unlock from a lock record, reopen from ZARU's own restrict, an Undo of ZARU's own change), drift-checked */
  restores: boolean;
  /** switches off or moves an alarm (the moderation or community module, a log, a log channel, modmail, a protection switch): refused in a tainted turn or plan; the guild owner gets a DM */
  alarm: boolean;
  /** code-built, human-facing lines for the card (≤ 8): "<@&1> gain View in <#2> and <#3> (and 2 more)", "@everyone can now send messages in <#4>" */
  access: string[];
  /** AccessDiff.gains beside AccessDiff.lines: a card whose step would now give anything else than when it was made is refused, also where the lines leave it out */
  gains?: string;
};

/**
 * What prepare() decided: the exact step that runs now or after Approve. JSON only (P extends JsonValue): bitfields as
 * decimal strings, times as ISO strings, null instead of undefined, type aliases rather than interfaces.
 */
export type Prepared<P extends JsonValue = JsonValue> = {
  /** the input with every target resolved to ids, plus anything bound at preview time (e.g. the exact message ids) */
  input: P;
  /** model-facing and code-built: "time out <@123> for 60 min". People as <@id>, roles <@&id>, channels <#id>; never a member-controlled name */
  summary: string;
  /** may only raise the tool's base risk, never lower it */
  risk: RiskClass;
  targets: TargetRef[];
  /** for mass steps: how many members/messages/channels it touches (shown on the card) */
  count?: number;
  /** what cannot be undone, in plain words (shown on the card) */
  irreversible?: string;
  /** names this step will create, so later queued steps in the same plan can refer to them */
  creates?: Array<{ kind: CreatedKind; name: string }>;
  /** posting steps: the exact text that will be posted (the card shows its first 300 characters and its length) */
  text?: string;
  /** card warnings: "sends staff logs where 412 non-staff members can read them" */
  warnings?: string[];
  /** an Undo that only takes away what ZARU itself made and nobody has used since: neither the limits here nor anti-nuke count it */
  ownUnused?: true;
  /** counted by core before execute (design.md §4.3); required for every punishing, deleting, creating or granting step */
  velocity?: VelocityCharge[];
  /** what the step does (design.md §2.0); core's riskForEffect sets the floor of `risk`. Every write sets it (core stepEffect); reads leave it out */
  effect?: StepEffect;
};

/** text written by someone other than the asker or ZARU's code; the loop wraps it in <untrusted> and taints the turn */
export type UntrustedText = {
  source:
    | "message"
    | "search"
    | "audit_reason"
    | "ban_reason"
    | "case"
    | "names"
    | "fact"
    | "memory"
    | "faq"
    | "zaru_answer"
    | "web"
    | "attachment"
    | "embed"
    | "forum_post"
    | "other";
  text: string;
  authorId?: string;
  channelId?: string;
  messageId?: string;
  url?: string;
};

/** every source an <untrusted> block can name: a tool's, or one the turn's own context adds, which no tool returns */
export type UntrustedSource = UntrustedText["source"] | "replied_message" | "reply_chain" | "recent_chat";

export type ImageInput = {
  mediaType: "image/jpeg" | "image/png" | "image/gif" | "image/webp";
  /** base64 of bytes downloaded safely (never a Discord CDN URL: they expire) */
  base64: string;
  note: string;
};

/** how to reverse what one execute() did; stored in the ledger (ai_actions.undo) */
export type UndoPlan = {
  /** the tool whose prepareUndo()/undo() reverse it (normally the same tool) */
  tool: string;
  /** ids, before-values and the after-state ZARU set (the drift check); JSON only, ≤ 64 KB */
  data: JsonValue;
  /** "set the slowmode in <#1> back to 0 s" */
  summary: string;
  /** full: restores exactly. partial: e.g. unban, but the deleted messages stay deleted */
  fidelity: "full" | "partial";
  /** how long the Undo stays offered; default AI_UNDO_HOURS (24) */
  ttlHours?: number;
};

export type ToolOutcome = {
  ok: boolean;
  /** 1-3 code-built sentences the model reads: things as <#id>, <@id>, <@&id>; never member-controlled names */
  summary: string;
  /** lean structured data for the model: ids, numbers, enums. Never raw Discord objects or member-controlled text. */
  data?: JsonValue;
  /** others' text inside this result (names included): wrapped as untrusted and taints the turn */
  untrusted?: UntrustedText[];
  /** pictures for Claude to look at; in agent mode any image taints the turn */
  images?: ImageInput[];
  /** staff-only content. Agent mode: undefined counts as true (a read is sensitive unless it says false). */
  sensitive?: boolean;
  /** undo_recent: it took back only the asker's own notes and reminders, which are nobody else's business */
  personal?: boolean;
  /** channels whose content this result carries: the turn becomes sensitive when the reply channel's audience is wider (audienceCovers) */
  sourceChannelIds?: string[];
  /** how to reverse this; omitted for reads and irreversible steps */
  undo?: UndoPlan;
  /** what this call created, so later steps and undo can find it */
  created?: Array<{ kind: CreatedKind; name: string; id: string }>;
  /** extra lines for the mod log (case numbers, counts) */
  logLines?: string[];
  /** human-facing detail for the card or Done block (e.g. the legacy executor's line); escaped by cards, never sent to the model */
  cardLine?: string;
  /** deletes only: what was removed, captured just before (a channel's settings and overwrites, a role's permissions and holders); kept on the ledger row for wave 2's restore, never sent to the model; JSON, ≤ 256 KB */
  snapshot?: JsonValue;
};

// ───────────────────────────────────────────────────────────── tool context

export type AttachmentRef = {
  url: string;
  name: string;
  contentType: string | null;
  size: number;
  /** who posted it: only the asker's own attachments may be uploaded by tools */
  authorId: string;
  messageId: string;
};

/** names created earlier in the turn or plan → ids; "pending" while a queued step will create it */
export interface CreatedRegistry {
  get(kind: CreatedKind, name: string): string | "pending" | undefined;
  set(kind: CreatedKind, name: string, id: string | "pending"): void;
  /** an earlier step of this turn or card made the thing with this id */
  made(id: string): boolean;
}

/** the parts of a ToolContext that are fixed for a whole turn (built by wiring, rebuilt from the plan for Approve) */
export type ToolContextBase = {
  client: KnoxClient;
  guild: Guild;
  /** the channel or thread the request was made in ("here") */
  channel: GuildTextBasedChannel;
  asker: Asker;
  /** the asker's own attachments (icon, emoji, post tools); others' never reach a tool */
  attachments: readonly AttachmentRef[];
  /** when the request was made, from Discord's snowflake: bulk deletes never touch later messages */
  askedAt: number;
  /** private = an ephemeral slash reply or a DM; read tools may show the asker's own private details */
  replyVisibility: "public" | "private";
  turnId: string;
  /** the asker's words, for the ledger and the card */
  instruction: string;
};

/** what every tool call receives; built fresh for each call by makeToolContext (core) */
export type ToolContext = ToolContextBase & {
  /** the person whose authority this call uses (the asker, the requester at Approve, the presser for Undo), fetched live */
  member: GuildMember;
  /** that person's live agent rank (gate check 4 uses this, never asker.rank) */
  rank: KnoxRank;
  /** that person's live mode: "agent" iff rank ≥ mod and /safety does not deny "zaru" */
  mode: AgentMode;
  /** ZARU's own member in this guild */
  me: GuildMember;
  /** settings at call time; a degraded (stand-in) config refuses every write */
  settings: GuildSettings;
  degraded: boolean;
  /** agentTag() (≤ 80 chars, starts with the asker's id): pass it as `reason` on every REST write, or auditReason(ctx.auditReason, reason) when the step has a reason */
  auditReason: string;
  planId: string | null;
  approverId: string | null;
  /** set while running the reverse of an earlier action */
  undoOf: number | null;
  /** 1-based step number inside the turn or plan */
  step: number;
  created: CreatedRegistry;
  /** call when the tool read text from someone other than the asker (outcome.untrusted does it automatically) */
  taint(source: string): void;
  /** whether the turn has read others' text so far (my_memory records it on the row) */
  tainted(): boolean;
  /** ids this turn saw in trusted places (the context, the asker's words, code-built tool data, candidates): core's resolvers refuse a raw id or mention outside it (design.md §4.1). null at Approve, Undo and in jobs, where the ids were checked when the card was made */
  seenIds: ReadonlySet<string> | null;
  /** a live progress line for long steps ("Gave <@&1> to 120/500 members"); the UI shows at most one edit a second */
  progress(line: string): void;
  /** aborts on Stop and at the turn's or plan's deadline */
  signal: AbortSignal;
  store: AgentStore;
  log: Logger;
};

// ───────────────────────────────────────────────────────────── the tool

/**
 * One capability Claude can call. I = what the model sends (validated by `input`), P = the resolved, JSON-only input
 * that prepare() binds and execute() runs. Order for a write: core gate (mode, rank, overrides, askerPerms, botPerms,
 * 2FA) → prepare (targets, channel permissions, hierarchy, grants, posted text, risk) → run now, or queue on a card →
 * on Approve: core re-gate with the live requester → recheck → velocity → execute → ledger → audit log.
 */
export interface AgentTool<I = any, P extends JsonValue = JsonValue> {
  /** ^[a-z][a-z0-9_]{2,63}$, unique */
  name: string;
  group: ToolGroup;
  /** what Claude sees: what it does, when to use it and when not, each parameter's meaning, caveats */
  description: string;
  inputSchema: ToolInputSchema;
  /** always run on the model's input (Input is unknown, so z.preprocess works); lower-cases enums; ranges live here */
  input: ZodType<I, ZodTypeDef, unknown>;
  /** request strict decoding; the registry may drop it to stay under the per-request strict budget */
  strict?: boolean;
  modes: readonly AgentMode[];
  minRank: KnoxRank;
  /** checked server-wide on the asker by the core before prepare (owner and Administrator pass); channel-scoped permissions are checked in prepare */
  askerPerms: readonly PermissionKey[];
  /** checked server-wide on ZARU by the core before prepare */
  botPerms: readonly PermissionKey[];
  /** base risk; prepare() and the step's effect (riskForEffect) may raise it. In agent mode every write also waits for a card when the turn is tainted. */
  risk: RiskClass;
  /** the slash commands whose /safety access deny blocks this tool: its whole family (design.md §1.2 check 3) */
  commands: readonly string[];
  /** who a member target may be; requireMemberTarget enforces it */
  targetRule: TargetRule;
  /** gated by server 2FA; defaults to true when askerPerms holds an MFA permission. Set it when the MFA permission is channel-scoped. */
  mfa?: boolean;
  /** prepare() binds exact ids a second prepare() would not reproduce (message ids, member lists): recheck is then required */
  bindsIds?: boolean;
  /** short live status while it runs (shown only where model text may be shown); core uses a generic line elsewhere */
  status?(input: I): string;
  /** resolve targets and run every target-level check; throw ToolRefusal with a reason the asker can read */
  prepare(input: I, ctx: ToolContext): Promise<Prepared<P>>;
  /** bound-id tools: re-validate the stored ids at Approve. Others get core's defaultRecheck (prepare the raw input again, compare targets, count, risk). */
  recheck?(prepared: Prepared<P>, ctx: ToolContext): Promise<Prepared<P>>;
  /** do it, passing ctx.auditReason as the reason on every Discord write */
  execute(prepared: Prepared<P>, ctx: ToolContext): Promise<ToolOutcome>;
  /** build the reversing step from UndoPlan.data: refuse with "drift" when the live state is no longer what ZARU set; its risk decides run-now or card */
  prepareUndo?(data: JsonValue, ctx: ToolContext): Promise<Prepared>;
  /** run the reversing step prepareUndo built */
  undo?(prepared: Prepared, ctx: ToolContext): Promise<ToolOutcome>;
  /** what ai_actions.input keeps: ids and at most a 200-character snippet (default: P cut to 4 KB) */
  redact?(input: P): JsonValue;
}

/** any tool, for arrays and the registry */
export type AnyAgentTool = AgentTool<any, any>;

// ───────────────────────────────────────────────────────────── registry and toolsets

export type WebToolOptions = { search: boolean; fetch: boolean };

export type ToolSet = {
  mode: AgentMode;
  rank: KnoxRank;
  /** sorted by name */
  tools: readonly AnyAgentTool[];
  byName: ReadonlyMap<string, AnyAgentTool>;
  /** what the API receives: client tools (sorted) then web_search / web_fetch; frozen for the whole turn */
  api: Anthropic.Beta.BetaToolUnion[];
  web: WebToolOptions;
};

export interface ToolRegistry {
  all(): readonly AnyAgentTool[];
  /** exact name first, then case-insensitive */
  get(name: string): AnyAgentTool | undefined;
  /** the tools a mode + rank may see; identical inputs give byte-identical `api` (prompt caching) */
  toolset(mode: AgentMode, rank: KnoxRank, web: WebToolOptions, flags: ApiFlags): ToolSet;
}

// ───────────────────────────────────────────────────────────── executed and queued steps

export type ExecutedStep = {
  step: number;
  tool: string;
  summary: string;
  ok: boolean;
  /** "✅ timed out <@1> for 60 min · case #12" / "❌ …: they outrank you" (code-built) */
  line: string;
  /** ai_actions row, null if recording failed */
  actionId: number | null;
  undoable: boolean;
  /** who gained or lost what: its effect's access lines, on a step that worked and had any */
  access?: string[];
  /** as in ToolOutcome */
  personal?: true;
};

/** why a step waits for the card: its risk, the turn read others' text, an earlier step already waits, or the turn forces cards */
export type QueueReason = "risk" | "tainted" | "after_queued" | "forced";

export type PlannedStep = {
  step: number;
  tool: string;
  /** what the model sent, validated; core's defaultRecheck prepares it again at Approve */
  rawInput: JsonValue;
  /** what prepare() decided when the card was made */
  prepared: Prepared;
  why: QueueReason;
  /** set when this step reverses an earlier action (an undo whose reverse needs a tap) */
  undoOf?: number;
};

export type PlanStatus = "pending" | "running" | "done" | "failed" | "cancelled" | "expired";

export type StepResult = { step: number; ok: boolean; line: string; actionId: number | null; skipped?: boolean };

export type PlanRecord = {
  id: string;
  guildId: string;
  channelId: string;
  requesterId: string;
  turnId: string;
  instruction: string;
  steps: PlannedStep[];
  tainted: boolean;
  /** "messages by <@123> in <#456>", "a web page (example.com)" */
  taintSources: string[];
  status: PlanStatus;
  cardChannelId: string | null;
  cardMessageId: string | null;
  askedAt: number;
  /** the asker's own attachments only (icon, emoji, post tools) */
  attachments: AttachmentRef[];
  replyVisibility: "public" | "private";
  createdAt: Date;
  /** set by the database clock: created_at + AI_CONFIRM_TTL_MIN */
  expiresAt: Date;
  decidedBy: string | null;
  decidedAt: Date | null;
  results: StepResult[];
};

export type NewPlan = Omit<PlanRecord, "status" | "cardChannelId" | "cardMessageId" | "decidedBy" | "decidedAt" | "results" | "createdAt" | "expiresAt"> & {
  ttlMinutes: number;
  /** the plan ends at this time at the latest: one the database gave, like the expiresAt of the card it replaces */
  notAfter?: Date;
};

// ───────────────────────────────────────────────────────────── ledger, turns, memory, velocity (implemented by the data package)

export type ActionStatus = "running" | "done" | "failed" | "refused" | "undo";
export type UndoState = "none" | "available" | "running" | "done" | "failed" | "expired";

export type NewActionRow = {
  guildId: string;
  channelId: string;
  turnId: string | null;
  planId: string | null;
  step: number;
  tool: string;
  requesterId: string;
  approverId: string | null;
  /** tool.redact(input): ids and ≤ 200-char snippets, never whole message bodies */
  input: JsonValue;
  summary: string;
  risk: RiskClass;
  status: ActionStatus;
  error: string | null;
  resultSummary: string | null;
  undo: UndoPlan | null;
  auditReason: string;
  /** for status "undo": the row this one reversed */
  undoesActionId?: number | null;
  /** member, role, channel and message ids the step acted on (≤ 20): drift and "a newer action touched it" checks */
  targetIds: string[];
  /** ids the step created (≤ 20): "may ZARU edit or delete this post" and delete-created undo */
  createdIds: string[];
};

export type ActionRow = NewActionRow & {
  id: number;
  undoState: UndoState;
  undoExpiresAt: Date | null;
  undoneBy: string | null;
  undoneAt: Date | null;
  undoNote: string | null;
  /** mass steps: ids done so far, saved every chunk */
  progressIds: string[];
  /** what a delete removed, captured just before it (ToolOutcome.snapshot); null otherwise */
  snapshot: JsonValue | null;
  createdAt: Date;
};

export type ActionFinish = {
  status: "done" | "failed";
  error: string | null;
  resultSummary: string | null;
  undo: UndoPlan | null;
  createdIds: string[];
  /** ToolOutcome.snapshot of a delete, else null */
  snapshot: JsonValue | null;
};

export type TurnStatus = "answered" | "queued" | "refused" | "failed" | "budget" | "limited" | "stopped";

export type NewTurn = {
  id: string;
  guildId: string;
  channelId: string;
  userId: string;
  mode: AgentMode;
  entry: TurnEntry;
  parentTurnId: string | null;
  /** first 300 chars of the asker's words */
  question: string;
};

export type TurnFinish = {
  status: TurnStatus;
  /** first 500 chars of the posted answer */
  answer: string;
  model: string | null;
  requests: number;
  tools: string[];
  webSearches: number;
  costUsd: number;
  tainted: boolean;
  sensitive: boolean;
  planId: string | null;
  ms: number;
};

/**
 * A running turn has no status yet and counts as tainted when another turn continues it; one a restart cut off reads
 * back as failed, tainted and sensitive
 */
export type TurnRow = NewTurn & Partial<TurnFinish> & { createdAt: Date };

/** a turn that was running when the process ended, and the messages it had posted by then */
export type CutOffTurn = { id: string; guildId: string; mode: AgentMode; messages: Array<{ channelId: string; messageId: string }> };

export type MemoryScope = "self" | "server";
export type MemoryAudience = "public" | "staff";

export type MemoryRow = {
  id: number;
  guildId: string;
  scope: MemoryScope;
  /** the member a "self" memory is about; null for server facts */
  subjectId: string | null;
  text: string;
  authorId: string;
  /** server facts: who may be told (answer mode reads "public" only); ignored for self memories, which only their subject's turns see */
  audience: MemoryAudience;
  /** saved by a turn that had read others' text: shown as untrusted in answers, left out of agent turns */
  originTainted: boolean;
  sourceMessageId: string | null;
  createdAt: Date;
  lastUsedAt: Date | null;
};

export type NewMemory = Omit<MemoryRow, "id" | "createdAt" | "lastUsedAt">;

export type HoldRow = { id: number; guildId: string; userId: string; reason: string; createdAt: Date; liftedBy: string | null; liftedAt: Date | null };

export interface AgentStore {
  turns: {
    start(row: NewTurn): Promise<void>;
    finish(id: string, guildId: string, patch: TurnFinish): Promise<void>;
    /** the Discord messages that carry a turn's answer, so a reply to any of them continues the conversation */
    linkMessages(turnId: string, guildId: string, channelId: string, messageIds: string[]): Promise<void>;
    byMessage(guildId: string, messageId: string): Promise<TurnRow | null>;
    get(guildId: string, id: string): Promise<TurnRow | null>;
    /** one person's finished turns of the last `sinceMinutes`, newest first */
    recent(guildId: string, filter: { userId: string; mode: AgentMode; sinceMinutes: number; limit: number }): Promise<TurnRow[]>;
    /** UTC day counts for caps */
    countToday(guildId: string, userId: string, mode: AgentMode): Promise<{ turns: number; searchTurns: number }>;
    /** UTC day totals for the guild */
    guildToday(guildId: string): Promise<{ costUsd: number; webSearches: number }>;
    /** turns with no status that started before `before` (a restart) become "failed", count as tainted and sensitive, and are returned (to edit their messages) */
    failInterrupted(before: Date): Promise<CutOffTurn[]>;
  };
  plans: {
    create(plan: NewPlan): Promise<PlanRecord>;
    setCard(id: string, guildId: string, channelId: string, messageId: string): Promise<void>;
    /** atomic pending → running: this guild, the requester, pressed on the card's own message, before expiresAt (database clock); null otherwise */
    claim(input: { id: string; guildId: string; userId: string; cardMessageId: string }): Promise<PlanRecord | null>;
    finish(id: string, guildId: string, status: "done" | "failed", results: StepResult[]): Promise<void>;
    /** pending → cancelled, only for the requester */
    cancel(id: string, guildId: string, userId: string): Promise<boolean>;
    get(guildId: string, id: string): Promise<PlanRecord | null>;
    /** one person's plans made in the last `sinceMinutes`, newest first; a pending one past expiresAt (database clock) comes back as "expired" */
    recent(guildId: string, filter: { requesterId: string; sinceMinutes: number; limit: number }): Promise<PlanRecord[]>;
    /** pending plans past expiresAt (database clock) become "expired" and are returned (to edit their cards) */
    expireDue(): Promise<PlanRecord[]>;
    /** running plans claimed before `before` (a restart) become "failed" with "interrupted by a restart" and are returned */
    failInterrupted(before: Date): Promise<PlanRecord[]>;
  };
  actions: {
    /** writes first record a "running" row, then finish() it */
    record(row: NewActionRow): Promise<number>;
    /** running → done/failed; sets undoState "available" and undoExpiresAt when patch.undo is set */
    finish(id: number, guildId: string, patch: ActionFinish): Promise<void>;
    progress(id: number, guildId: string, doneIds: string[]): Promise<void>;
    get(guildId: string, id: number): Promise<ActionRow | null>;
    recent(guildId: string, filter: { requesterId?: string; channelId?: string; planId?: string; turnId?: string; undoable?: boolean; sinceHours?: number; limit: number }): Promise<ActionRow[]>;
    /**
     * The newest row in this guild after `afterId` that changed one of `ids` (drift: someone acted on it since): its
     * targetIds or progressIds meet them, and it is done, an undo, or a failed step that did part of its work (it kept an
     * Undo, or has progressIds). Rows that undo `afterId` itself don't count
     */
    newerTouching(guildId: string, afterId: number, ids: readonly string[]): Promise<ActionRow | null>;
    /** the done row whose createdIds hold this id (a message, channel, role, invite… ZARU created for someone) */
    creatorOf(guildId: string, createdId: string): Promise<ActionRow | null>;
    /** atomic available → running in this guild, only while undoExpiresAt is in the future (database clock); undoneAt becomes the time of the claim */
    claimUndo(guildId: string, id: number, by: string): Promise<ActionRow | null>;
    /** running → done (undoneAt is now); one that didn't work goes back to available, or to expired past undoExpiresAt, without undoneBy and undoneAt. The note stays either way */
    finishUndo(guildId: string, id: number, ok: boolean, note: string): Promise<void>;
    /** after a restart: running rows created before `before` become failed; undos claimed before `before` and still running go back to available, or to expired past undoExpiresAt, without undoneBy and undoneAt */
    failInterrupted(before: Date): Promise<{ actions: number; undos: number }>;
  };
  memories: {
    add(row: NewMemory): Promise<MemoryRow>;
    list(guildId: string, scope: MemoryScope, subjectId: string | null, opts: { limit: number; audience?: MemoryAudience }): Promise<MemoryRow[]>;
    /** only a row of this guild, scope and subject */
    remove(guildId: string, scope: MemoryScope, subjectId: string | null, id: number): Promise<MemoryRow | null>;
    count(guildId: string, scope: MemoryScope, subjectId: string | null): Promise<number>;
    touch(guildId: string, ids: number[]): Promise<void>;
  };
  velocity: {
    record(row: { guildId: string; requesterId: string; charges: readonly VelocityCharge[]; actionId: number | null }): Promise<void>;
    /** sums since `since`, by kind. `since` is a moment on the bot's clock: the store moves it to its own, so a difference between the two never makes a window longer or shorter */
    sum(guildId: string, requesterId: string, since: Date): Promise<Partial<Record<VelocityKind, { established: number; fresh: number }>>>;
  };
  holds: {
    /** the requester's unlifted hold, if any: every agent write by them is refused until the guild owner lifts it */
    active(guildId: string, userId: string): Promise<HoldRow | null>;
    add(row: { guildId: string; userId: string; reason: string }): Promise<HoldRow>;
    lift(guildId: string, id: number, by: string): Promise<boolean>;
  };
}

/** set once at start-up by wiring (core: setAgentRuntime / agentRuntime) */
export type AgentRuntime = { registry: ToolRegistry; store: AgentStore };

// ───────────────────────────────────────────────────────────── the turn (brain package)

/** a per-turn snapshot of claude.ts's per-process API fallbacks; every request of a turn uses the same one */
export type ApiFlags = { strict: boolean; web: boolean; fallbacks: boolean };

export type TurnLimits = {
  /** Messages API requests in one turn (each loop iteration is one request) */
  maxRequests: number;
  wallClockMs: number;
  /** max_tokens per request (thinking + answer) */
  maxTokens: number;
  /** one retry, with this max_tokens, of a request cut off while calling a tool */
  maxTokensRetry: number;
  /** write steps that may run immediately in one turn */
  maxImmediateWrites: number;
  /** steps one card may hold */
  maxQueuedSteps: number;
  /** dollars one turn may spend, checked between requests */
  maxUsd: number;
  /** estimated tokens of client tool results one turn may add; later reads get "too much read already" */
  maxToolResultTokens: number;
  /** Discord read calls one turn may make */
  maxReads: number;
  /** the SDK's streamIdleTimeout per request */
  streamIdleMs: number;
};

/** what the live Discord message does while a turn runs (cards package: DiscordStreamer) */
export interface TurnUi {
  /** the answer so far: the text blocks of the current request, joined (a cumulative snapshot) */
  text(snapshot: string): void;
  /** a short status line: "🔎 Searching the web…", "Reading a channel…" */
  status(line: string): void;
  /** the request ended in tool_use: the text so far was a preamble (hidden in public agent replies, else shown as status) */
  demoteText(): void;
  /** the turn now holds staff-only or narrower-audience content: stop showing model text live; the final text goes through the leak guard */
  sensitive(): void;
  /** the turn ends with this text instead of an answer (a refusal): words shown so far make room for it at once. finish() still follows */
  replace(text: string): Promise<void>;
}

export type TurnSpec = {
  base: ToolContextBase;
  entry: TurnEntry;
  /** [0] the frozen mode prompt (cache_control), [1] this turn's <zaru_context> (trusted, after the breakpoint) */
  system: Anthropic.Beta.BetaTextBlockParam[];
  /** the one user message: <notes>, images, <request>, <conversation>, <untrusted …> blocks */
  content: Anthropic.Beta.BetaContentBlockParam[];
  /** the content already holds others' text (a replied-to message, recent chat, an image, a ZARU answer to someone else) */
  tainted: boolean;
  taintSources: string[];
  /** the turn goes on from something that not everyone in the channel may know: it is held back like an answer that read it itself */
  sensitive?: boolean;
  /** random per turn; every <untrusted n="…"> block and its closing tag carry it */
  nonce: string;
  /** ids seen in trusted places at turn start (BuiltContent.seenIds); the loop adds the ids every tool result carries in code-built fields */
  seenIds: readonly string[];
  toolset: ToolSet;
  limits: TurnLimits;
  flags: ApiFlags;
  ui: TurnUi;
  signal: AbortSignal;
  store: AgentStore;
  /** queue every write for a card (catch-up replays, @ZARU mid-sentence, a change to a waiting card) */
  forceCard?: boolean;
  /** the waiting plan this turn changes; it comes back in TurnResult, so that a new card can take the old one's place */
  editsPlan?: string | null;
  /** a member without staff rank can read the reply: agent turns never stream model text there */
  publicReply: boolean;
};

export type TurnUsage = {
  model: string | null;
  requests: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  webSearches: number;
  costUsd: number;
  ms: number;
};

export type TurnResult = {
  status: TurnStatus;
  /** the final text, already checked by checkReply (scam links, blocked words, invites, mass mentions, masked links) */
  text: string;
  /** web sources Claude cited, at most 3 */
  sources: Array<{ url: string; title: string }>;
  /** queued steps, already stored; wiring posts the card. Null when the turn did not end normally. */
  plan: PlanRecord | null;
  /** the waiting plan this turn was asked to change (TurnSpec.editsPlan) */
  editsPlan?: string;
  executed: ExecutedStep[];
  /** queued steps dropped because the turn did not end with end_turn */
  discarded: number;
  tainted: boolean;
  sensitive: boolean;
  toolsUsed: string[];
  usage: TurnUsage;
  /** for logs: why a failed/refused/limited turn ended */
  why?: string;
};
