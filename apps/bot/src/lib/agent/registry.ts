// The tool registry (design.md §1.7 "createRegistry", §2.0 "Schemas", §2.2 server tools, §2.8). It checks every
// definition, drops (in production) or throws on (in tests and CI) a bad one, and builds the toolset a mode and rank
// may see: the same arguments always return the same frozen array, so the cached prompt prefix stays byte-identical.
import type Anthropic from "@anthropic-ai/sdk";
import { PermissionFlagsBits } from "discord.js";
import { z } from "zod";
import type { Logger } from "pino";
import { KNOX_RANKS, hasMinRank, type KnoxRank } from "@knox/shared";
import { logger as rootLogger } from "../../logger.js";
import { AGENT_EXTRA_LIMITS, agentCaps, webEnabled } from "./flags.js";
import {
  RISK_ORDER,
  type AgentMode,
  type AgentTool,
  type AnyAgentTool,
  type ApiFlags,
  type JsonValue,
  type RiskClass,
  type ToolContext,
  type ToolGroup,
  type ToolInputSchema,
  type ToolOutcome,
  type ToolRegistry,
  type ToolSchemaProp,
  type ToolSet,
  type WebToolOptions,
} from "./types.js";

type Env = Record<string, string | undefined>;

/**
 * How many tools of one request ask for strict decoding. The API allows 20 on these models, but it also refuses a request
 * whose strict schemas compile to too much together, and doesn't say how much that is. ZARU checks every input itself, so
 * only the steps that hit someone or can't be put back need it
 */
export const STRICT_BUDGET = 8;
/** a strict tool has few arguments and no lists: they may come in any order, so each one more about doubles what is compiled */
export const STRICT_MAX_ARGUMENTS = 6;

/** which tools keep strict decoding first when a toolset has more strict tools than the budget allows */
export const STRICT_PRIORITY: readonly string[] = [
  "ban_user",
  "kick_member",
  "timeout_member",
  "purge_messages",
  "member_role",
  "delete_channel",
  "delete_role",
  "voice_action",
  "remove_timeout",
  "warn_member",
  "lock_channel",
  "edit_channel",
  "create_channel",
  "send_message",
  "server_setting",
  "security_action",
  "undo_recent",
  "my_reminders",
  "my_memory",
];

export const TOOL_GROUPS: readonly ToolGroup[] = [
  "lookup",
  "knowledge",
  "channels",
  "threads",
  "roles",
  "members",
  "moderation",
  "voice",
  "messages",
  "events",
  "server",
  "security",
  "automod",
  "expressions",
  "invites",
  "webhooks",
  "zaru",
  "undo",
];

/** enums may hold at most this many values (bigger ones make strict schemas too complex) */
export const MAX_ENUM_VALUES = 40;

const NAME = /^[a-z][a-z0-9_]{2,63}$/;
const PROP_NAME = /^[a-zA-Z0-9_]{1,64}$/;
const COMMAND_NAME = /^[a-z][a-z0-9_-]{0,31}$/;
const MODES: readonly AgentMode[] = ["agent", "answer"];
const RISKS: readonly RiskClass[] = ["read", "low", "confirm"];
const TARGET_RULES = ["punish", "affect", "self_only", "none"];
const PERMISSION_KEYS = new Set(Object.keys(PermissionFlagsBits));
const PROBE_KEY = "__zaru_unknown_argument__";

// ───────────────────────────────────────────────────────────── small helpers other packages use

export function maxRisk(a: RiskClass, b: RiskClass): RiskClass {
  return RISK_ORDER[a] >= RISK_ORDER[b] ? a : b;
}

/** zod enum that lower-cases and trims first (5.5 models can change capitalisation) */
export function lowerEnum<const T extends readonly [string, ...string[]]>(values: T): z.ZodType<T[number], z.ZodTypeDef, unknown> {
  const inner = z.enum(values as unknown as [T[number], ...T[number][]]);
  return z.preprocess((value) => (typeof value === "string" ? value.trim().toLowerCase() : value), inner) as unknown as z.ZodType<T[number], z.ZodTypeDef, unknown>;
}

/** builds a strict-compatible schema: every key required, additionalProperties false */
export function toolSchema(props: Record<string, ToolSchemaProp>): ToolInputSchema {
  return { type: "object", properties: props, required: Object.keys(props), additionalProperties: false };
}

export const p = {
  str(description: string, values?: readonly string[]): ToolSchemaProp {
    return values ? { type: "string", description, enum: [...values] } : { type: "string", description };
  },
  int(description: string): ToolSchemaProp {
    return { type: "integer", description };
  },
  num(description: string): ToolSchemaProp {
    return { type: "number", description };
  },
  bool(description: string): ToolSchemaProp {
    return { type: "boolean", description };
  },
  strs(description: string, values?: readonly string[]): ToolSchemaProp {
    return values ? { type: "array", description, items: { type: "string", enum: [...values] } } : { type: "array", description, items: { type: "string" } };
  },
};

/** read-only tool shorthand: prepare() returns {input, summary, risk:"read", targets:[]} and execute() calls run() */
export function readTool<I extends JsonValue>(
  def: Omit<AgentTool<I, I>, "risk" | "prepare" | "recheck" | "execute" | "prepareUndo" | "undo" | "redact" | "bindsIds" | "targetRule" | "commands"> & {
    commands?: readonly string[];
    run(input: I, ctx: ToolContext): Promise<ToolOutcome>;
  },
): AgentTool<I, I> {
  const { run, commands, ...rest } = def;
  return {
    ...rest,
    commands: commands ?? [],
    risk: "read",
    targetRule: "none",
    async prepare(input: I) {
      return { input, summary: `look up (${def.name})`, risk: "read", targets: [] };
    },
    execute(prepared, ctx) {
      return run(prepared.input, ctx);
    },
  };
}

/**
 * What a JSON round trip would lose or change (a plan is stored and read back before Approve): undefined, bigints,
 * dates, NaN, class instances. Empty when prepare()'s result survives. For tool tests.
 */
export function jsonRoundTripProblems(value: unknown, path = "$"): string[] {
  if (value === null || typeof value === "string" || typeof value === "boolean") return [];
  if (typeof value === "number") return Number.isFinite(value) ? [] : [`${path} is ${value}`];
  if (Array.isArray(value)) return value.flatMap((v, i) => jsonRoundTripProblems(v, `${path}[${i}]`));
  if (typeof value !== "object") return [`${path} is ${typeof value}`];
  const proto = Object.getPrototypeOf(value) as unknown;
  if (proto !== Object.prototype && proto !== null) return [`${path} is a ${(value as object).constructor?.name ?? "class instance"}`];
  return Object.entries(value).flatMap(([k, v]) => jsonRoundTripProblems(v, `${path}.${k}`));
}

// ───────────────────────────────────────────────────────────── validation

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function enumProblems(where: string, values: unknown): string[] {
  if (!Array.isArray(values)) return [`${where}: enum must be an array of strings`];
  const problems: string[] = [];
  if (values.length === 0) problems.push(`${where}: enum is empty`);
  if (values.length > MAX_ENUM_VALUES) problems.push(`${where}: enum has ${values.length} values (at most ${MAX_ENUM_VALUES})`);
  if (values.some((v) => typeof v !== "string" || v === "")) problems.push(`${where}: every enum value must be a non-empty string`);
  if (new Set(values).size !== values.length) problems.push(`${where}: enum values repeat`);
  return problems;
}

const ALLOWED_KEYS: Record<string, readonly string[]> = {
  string: ["type", "description", "enum"],
  integer: ["type", "description"],
  number: ["type", "description"],
  boolean: ["type", "description"],
  array: ["type", "description", "items"],
};

/** the strict-compatible subset (§2.0): objects with every property required, no unions, no numeric or length keywords */
function schemaProblems(schema: unknown): string[] {
  if (!isPlainObject(schema)) return ["inputSchema must be an object"];
  const problems: string[] = [];
  for (const key of Object.keys(schema)) {
    if (!["type", "properties", "required", "additionalProperties"].includes(key)) problems.push(`inputSchema has an unsupported key "${key}"`);
  }
  if (schema.type !== "object") problems.push('inputSchema.type must be "object"');
  if (schema.additionalProperties !== false) problems.push("inputSchema.additionalProperties must be false");
  const props = schema.properties;
  if (!isPlainObject(props)) return [...problems, "inputSchema.properties must be an object"];
  const required = schema.required;
  if (!Array.isArray(required)) problems.push("inputSchema.required must list every property");
  else {
    const keys = Object.keys(props);
    const missing = keys.filter((k) => !required.includes(k));
    const extra = required.filter((k) => typeof k !== "string" || !keys.includes(k));
    if (missing.length) problems.push(`inputSchema.required is missing ${missing.join(", ")} (every property is required)`);
    if (extra.length) problems.push(`inputSchema.required names unknown properties ${extra.join(", ")}`);
    if (new Set(required).size !== required.length) problems.push("inputSchema.required repeats a property");
  }
  for (const [name, raw] of Object.entries(props)) {
    const where = `property "${name}"`;
    if (!PROP_NAME.test(name)) problems.push(`${where}: name must match ${PROP_NAME.source}`);
    if (!isPlainObject(raw)) {
      problems.push(`${where}: must be an object`);
      continue;
    }
    const type = raw.type;
    if (typeof type !== "string" || !(type in ALLOWED_KEYS)) {
      problems.push(`${where}: type must be one of string, integer, number, boolean, array (no unions)`);
      continue;
    }
    for (const key of Object.keys(raw)) {
      if (!ALLOWED_KEYS[type]!.includes(key)) problems.push(`${where}: "${key}" is not allowed (ranges and lengths go in the description and in zod)`);
    }
    if (typeof raw.description !== "string" || !raw.description.trim()) problems.push(`${where}: description is empty`);
    if (type === "string" && raw.enum !== undefined) problems.push(...enumProblems(where, raw.enum));
    if (type === "array") {
      const items = raw.items;
      if (!isPlainObject(items) || items.type !== "string") problems.push(`${where}: items must be {type: "string"}`);
      else {
        for (const key of Object.keys(items)) if (key !== "type" && key !== "enum") problems.push(`${where}: items."${key}" is not allowed`);
        if (items.enum !== undefined) problems.push(...enumProblems(`${where} items`, items.enum));
      }
    }
  }
  return problems;
}

/** a value of each declared type, so the probe below fails only on what it is meant to find */
function sampleInput(schema: ToolInputSchema): Record<string, unknown> {
  const sample: Record<string, unknown> = {};
  for (const [name, prop] of Object.entries(schema.properties)) {
    if (prop.type === "string") sample[name] = prop.enum?.[0] ?? "x";
    else if (prop.type === "integer" || prop.type === "number") sample[name] = 1;
    else if (prop.type === "boolean") sample[name] = false;
    else sample[name] = [];
  }
  return sample;
}

type ParseResult = { success: true } | { success: false; error: { issues: Array<{ code: string; path: Array<string | number>; keys?: string[] }> } };

function parseSafely(tool: AnyAgentTool, value: unknown): ParseResult | "threw" {
  try {
    return tool.input.safeParse(value) as ParseResult;
  } catch {
    return "threw";
  }
}

/** problems with a definition: bad name, schema not strict-compatible, required ≠ properties, enum > 40 values, bindsIds without recheck, prepareUndo without undo… */
export function validateToolDefinition(tool: AnyAgentTool): string[] {
  const problems: string[] = [];
  const t = tool as Partial<AnyAgentTool> & Record<string, unknown>;
  if (typeof t.name !== "string" || !NAME.test(t.name)) problems.push(`name "${String(t.name)}" must match ${NAME.source}`);
  if (!TOOL_GROUPS.includes(t.group as ToolGroup)) problems.push(`group "${String(t.group)}" is not a tool group`);
  if (typeof t.description !== "string" || !t.description.trim()) problems.push("description is empty");
  else if (t.description.length > 4096) problems.push("description is over 4096 characters");
  if (!Array.isArray(t.modes) || t.modes.length === 0 || t.modes.some((m) => !MODES.includes(m))) problems.push("modes must list agent and/or answer");
  else if (new Set(t.modes).size !== t.modes.length) problems.push("modes repeat");
  if (!KNOX_RANKS.includes(t.minRank as KnoxRank)) problems.push(`minRank "${String(t.minRank)}" is not a rank`);
  if (!RISKS.includes(t.risk as RiskClass)) problems.push(`risk "${String(t.risk)}" must be read, low or confirm`);
  if (!TARGET_RULES.includes(t.targetRule as string)) problems.push(`targetRule "${String(t.targetRule)}" must be punish, affect, self_only or none`);
  if (!Array.isArray(t.commands) || t.commands.some((c) => typeof c !== "string" || !COMMAND_NAME.test(c))) problems.push("commands must be an array of slash command names");
  for (const field of ["askerPerms", "botPerms"] as const) {
    const perms = t[field];
    if (!Array.isArray(perms)) problems.push(`${field} must be an array of permission names`);
    else for (const perm of perms) if (!PERMISSION_KEYS.has(perm)) problems.push(`${field}: "${String(perm)}" is not a Discord permission`);
  }
  if (typeof t.prepare !== "function") problems.push("prepare() is missing");
  if (typeof t.execute !== "function") problems.push("execute() is missing");
  if (t.bindsIds && typeof t.recheck !== "function") problems.push("bindsIds needs recheck(): the ids it binds must be re-validated at Approve");
  if ((typeof t.prepareUndo === "function") !== (typeof t.undo === "function")) problems.push("prepareUndo() and undo() come together");
  if (t.strict !== undefined && typeof t.strict !== "boolean") problems.push("strict must be a boolean");
  if (t.strict === true) {
    const args = Object.values((t.inputSchema as Partial<ToolInputSchema> | undefined)?.properties ?? {});
    if (args.length > STRICT_MAX_ARGUMENTS || args.some((arg) => arg?.type === "array")) problems.push(`a strict tool has at most ${STRICT_MAX_ARGUMENTS} arguments and no lists`);
  }
  // members' toolsets hold no server-changing tools: the only writes answer mode may have are the asker's own (§4.7)
  if (Array.isArray(t.modes) && t.modes.includes("answer") && t.risk !== "read" && t.targetRule !== "self_only") {
    problems.push("a tool answer mode can use may only write the asker's own data (targetRule self_only)");
  }
  const schemaIssues = schemaProblems(t.inputSchema);
  problems.push(...schemaIssues);
  const input = t.input as { safeParse?: unknown } | undefined;
  if (!input || typeof input.safeParse !== "function") {
    problems.push("input must be a zod schema");
    return problems;
  }
  if (schemaIssues.length) return problems;
  const schema = t.inputSchema as ToolInputSchema;
  const sample = sampleInput(schema);
  // the zod object and the JSON schema must describe the same arguments
  const plain = parseSafely(tool, sample);
  if (plain === "threw") {
    problems.push("input must validate synchronously (no async refinements)");
    return problems;
  }
  if (!plain.success) {
    for (const issue of plain.error.issues) {
      if (issue.code === "unrecognized_keys") problems.push(`inputSchema declares ${(issue.keys ?? []).join(", ")} but input rejects it`);
      const key = issue.path[0];
      if (typeof key === "string" && !(key in schema.properties)) problems.push(`input expects "${key}", which inputSchema doesn't declare`);
    }
  }
  // RA11: an argument the tool doesn't have (a dry_run, a confirmed) must be an error, never silently ignored
  const probe = parseSafely(tool, { ...sample, [PROBE_KEY]: true });
  if (probe === "threw") problems.push("input must validate synchronously (no async refinements)");
  else if (probe.success) problems.push("input accepts an unknown argument: make every input object .strict()");
  else if (!probe.error.issues.some((issue) => issue.code === "unrecognized_keys")) problems.push("input doesn't refuse unknown arguments: make every input object .strict()");
  return problems;
}

// ───────────────────────────────────────────────────────────── registry and toolsets

function deepFreeze<T>(value: T): T {
  if (typeof value === "object" && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const inner of Object.values(value as Record<string, unknown>)) deepFreeze(inner);
  }
  return value;
}

function clientToolParam(tool: AnyAgentTool, strict: boolean): Anthropic.Beta.BetaTool {
  const schema = JSON.parse(JSON.stringify(tool.inputSchema)) as Anthropic.Beta.BetaTool.InputSchema;
  return strict ? { name: tool.name, description: tool.description, input_schema: schema, strict: true } : { name: tool.name, description: tool.description, input_schema: schema };
}

/** "direct": Claude calls the web itself, not from code it writes, so it reads the results as they came and each call counts towards max_uses */
function webTools(mode: AgentMode, web: WebToolOptions, env: Env): Anthropic.Beta.BetaToolUnion[] {
  const caps = agentCaps(env);
  const limits = AGENT_EXTRA_LIMITS[mode];
  const tools: Anthropic.Beta.BetaToolUnion[] = [];
  if (web.search) {
    tools.push({
      type: "web_search_20260318",
      name: "web_search",
      allowed_callers: ["direct"],
      max_uses: limits.webSearchMaxUses,
      user_location: { type: "approximate", country: caps.searchCountry, timezone: caps.searchTimezone },
    });
  }
  if (web.fetch) {
    tools.push({
      type: "web_fetch_20260318",
      name: "web_fetch",
      allowed_callers: ["direct"],
      max_uses: limits.webFetchMaxUses,
      max_content_tokens: 6_000,
      citations: { enabled: true },
      // the asker's own pasted links stay fetchable; links that only came from messages tools read never are (§2.2)
      url_sources: { user_input: { type: "all" }, client_tool_results: { type: "none" }, server_tool_results: { type: "all" } },
    });
  }
  return tools;
}

/** onInvalid "throw" in tests and CI; "drop" in production: the bad tool is left out and logged at error */
export function createRegistry(tools: readonly AnyAgentTool[], opts: { strictBudget?: number; env?: Env; onInvalid?: "throw" | "drop"; log?: Logger } = {}): ToolRegistry {
  const env = opts.env ?? process.env;
  const log = opts.log ?? rootLogger;
  const budget = Math.max(0, Math.min(opts.strictBudget ?? STRICT_BUDGET, STRICT_BUDGET));
  const onInvalid = opts.onInvalid ?? "throw";

  const seen = new Set<string>();
  for (const tool of tools) {
    if (seen.has(tool.name)) throw new Error(`two agent tools are called "${tool.name}"`);
    seen.add(tool.name);
  }

  const valid: AnyAgentTool[] = [];
  for (const tool of tools) {
    const problems = validateToolDefinition(tool);
    if (!problems.length) {
      valid.push(tool);
      continue;
    }
    if (onInvalid === "throw") throw new Error(`agent tool "${String(tool.name)}" is invalid:\n- ${problems.join("\n- ")}`);
    log.error({ tool: tool.name, problems }, "agent tool definition is invalid: left out of every toolset");
  }
  valid.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const all = Object.freeze([...valid]);
  const byExact = new Map(valid.map((t) => [t.name, t]));
  const byLower = new Map(valid.map((t) => [t.name.toLowerCase(), t]));
  const memo = new Map<string, ToolSet>();

  return {
    all: () => all,
    get(name: string) {
      return byExact.get(name) ?? byLower.get(String(name).trim().toLowerCase());
    },
    toolset(mode: AgentMode, rank: KnoxRank, web: WebToolOptions, flags: ApiFlags): ToolSet {
      const key = [mode, rank, web.search ? 1 : 0, web.fetch ? 1 : 0, flags.strict ? 1 : 0, flags.web ? 1 : 0, flags.fallbacks ? 1 : 0].join("|");
      const hit = memo.get(key);
      if (hit) return hit;

      const chosen = valid.filter((t) => t.modes.includes(mode) && hasMinRank(rank, t.minRank) && (mode === "agent" || t.risk === "read" || t.targetRule === "self_only"));
      const strictAllowed = flags.strict && agentCaps(env).strictTools;
      const strictNames = new Set<string>();
      if (strictAllowed) {
        const wanted = chosen.filter((t) => t.strict === true);
        const priority = (name: string) => {
          const index = STRICT_PRIORITY.indexOf(name);
          return index < 0 ? STRICT_PRIORITY.length : index;
        };
        wanted.sort((a, b) => priority(a.name) - priority(b.name) || (a.name < b.name ? -1 : 1));
        for (const t of wanted.slice(0, budget)) strictNames.add(t.name);
      }
      const webOn = flags.web && webEnabled(env);
      const webOptions: WebToolOptions = { search: webOn && web.search, fetch: webOn && web.fetch };
      const api = deepFreeze([...chosen.map((t) => clientToolParam(t, strictNames.has(t.name))), ...webTools(mode, webOptions, env)]) as Anthropic.Beta.BetaToolUnion[];
      const set: ToolSet = Object.freeze({
        mode,
        rank,
        tools: Object.freeze([...chosen]),
        byName: new Map(chosen.map((t) => [t.name, t])),
        api,
        web: Object.freeze(webOptions),
      }) as ToolSet;
      memo.set(key, set);
      return set;
    },
  };
}

/** the tools of a toolset that are sent with strict decoding (tests and the token-budget check) */
export function strictToolNames(set: ToolSet): string[] {
  return set.api.flatMap((t) => ("strict" in t && t.strict === true ? [t.name] : []));
}
