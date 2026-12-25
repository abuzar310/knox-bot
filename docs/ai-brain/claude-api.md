# ZARU tool-use agent: Claude API rules for this codebase

Research for phase "agent design / claude-api". No repository file was changed. Date: 2026-12-24.

Scope: a manual tool-use agent loop for ZARU (apps/bot, discord.js 14, TypeScript ESM, Node 24 on the owner's Windows PC) on `@anthropic-ai/sdk` 1.20.0 through `client.beta.messages`, for `claude-opus-5-5`, `claude-sonnet-5-5` and `claude-haiku-5-5` (the owner runs plan/scan on Sonnet 5.5 and chat/moderation on Haiku 5.5; the code default is Opus 5.5).

## How to read the citations

| Tag | Source |
|---|---|
| `[SKILL]` | The claude-api skill's main instructions (loaded with the Skill tool; not a file on disk). |
| `[S/...]` | Skill reference files, path relative to the skill base. Read from `/tmp/claude-0/bundled-skills/2.1.358/63e9eca27e71faecd968806a457eb5c5/claude-api/` (the copy the Skill tool extracted). The task named the 2.1.346 bundle; the same paths exist there (agent-design.md and vision-coordinates.md are byte-identical, the rest are minor revisions). Short names: `ts-tool-use` = typescript/claude-api/tool-use.md, `ts-streaming` = typescript/claude-api/streaming.md, `ts-readme` = typescript/claude-api/README.md, `concepts` = shared/tool-use-concepts.md, `caching` = shared/prompt-caching.md, `migration` = shared/model-migration.md, `models` = shared/models.md, `platforms` = shared/platform-availability.md, `cost` = shared/cost-optimization.md, `agent` = shared/agent-design.md, `vision` = shared/vision-coordinates.md, `apiver` = shared/api-version-migration.md, `errors` = shared/error-codes.md. |
| `[L/...]` | Live docs fetched 2026-12-24 from `https://platform.claude.com/docs/en/<path>.md` (copies in `/tmp/claude-0/s/550976897017/scratchpad/livedocs/`). Short names: `schema-rules` = build-with-claude/structured-outputs/schema-rules, `so-earlier` = .../structured-outputs/earlier-models, `so-trouble` = .../structured-outputs/troubleshooting, `strict` = agents-and-tools/tool-use/strict-tool-use, `websearch` = .../web-search-tool, `webfetch` = .../web-fetch-tool, `server-tools` = .../server-tools, `handle-calls` = .../handle-tool-calls, `parallel` = .../parallel-tool-use, `define` = .../define-tools, `fgts` = .../fine-grained-tool-streaming, `tool-caching` = .../tool-use-with-prompt-caching, `tool-search` = .../tool-search-tool, `vision` = build-with-claude/vision, `pricing` = about-claude/pricing, `stop` = build-with-claude/handling-stop-reasons, `effort` = build-with-claude/effort, `thinking-cfg` = build-with-claude/thinking/reference/configuration, `progress` = build-with-claude/thinking/progress-updates, `caching-live` = build-with-claude/prompt-caching, `midsys` = build-with-claude/mid-conversation-system-messages, `prefix` = build-with-claude/preserved-thinking/prefix-checks, `refusals` = build-with-claude/refusals-and-fallback, `fb-models` = .../refusals-and-fallback/reference/fallback-models, `ssf` = .../server-side-fallback, `ssf-req` = .../server-side-fallback/requests, `ssf-resp` = .../server-side-fallback/responses, `refusal-pricing` = .../refusals-and-fallback/pricing, `stream-refusals` = test-and-evaluate/strengthen-guardrails/handle-streaming-refusals. |
| `[SDK/...]` | Installed SDK source, `apps/bot/node_modules/@anthropic-ai/sdk/src/` (resolves to `node_modules/.pnpm/@anthropic-ai+sdk@1.20.0_zod@3.25.76/...`). `beta-messages` = resources/beta/messages/messages.ts, `stream` = lib/BetaMessageStream.ts, `client` = client.ts, `beta` = resources/beta/beta.ts, `errors` = core/error.ts, `transform` = lib/transform-json-schema.ts. |

The full loop recipe below was type-checked with the repo's `tsc` against these typings (scratch project `/tmp/claude-0/s/550976897017/scratchpad/agent-design/recipe-check/`, `tsc` exit 0) and its pure helpers were smoke-tested offline (`smoke.ts`). Nothing was sent to the API.

---

## 0. Decisions in one screen

1. Manual loop on `client.beta.messages.stream()` + `finalMessage()`, not the beta tool runner: the docs recommend the manual loop for human approval, custom logging and conditional execution [S/concepts "Tool Runner vs Manual Loop"; S/ts-tool-use "Manual Agentic Loop"], and the TS tool runner runs over a message thread by default on clients that support threads [SDK/beta-messages `toolRunner` doc comment], on which server-side fallback "might skip a fallback model" [L/ssf "Considerations"]. Managed Agents is the skill's default for agents [SKILL "Agents default to Managed Agents"]; it is not used here because this task names the manual loop on `client.beta.messages` (naming the Messages API is one of the skill's listed exceptions), every ZARU tool must run inside the bot process that holds the Discord gateway session on the owner's PC (on Managed Agents they would still be custom tools answered by the bot), and Managed Agents adds session-runtime billing on top of tokens [SKILL same section].
2. `tool_choice: {type: "auto"}` always; steer from the prompt and tool descriptions; `strict: true` on action tools with flat, all-required schemas.
3. Leave `thinking` unset on Haiku 5.5 (adaptive), send `{type: "adaptive", display: "updates"}` with beta `thinking-display-updates-2026-08-18` on Opus/Sonnet 5.5 for status lines; set `output_config.effort` explicitly and pin it per route.
4. `fallbacks: "default"` + beta `server-side-fallback-2026-07-01` on Opus 5.5 and Sonnet 5.5 only; never on Haiku 5.5.
5. Server tools `web_search_20260318` and `web_fetch_20260318` declared on every request of a route (never toggled).
6. Cache: explicit breakpoint on the last stable system block + top-level automatic `cache_control` for the tail; append-only history.
7. Images as base64 bytes the bot already downloads, never Discord CDN URLs.
8. Validate every tool input with zod and enforce rank/permissions in code, whatever the model says.

---

## 1. The manual agent loop (TypeScript, SDK 1.20, `client.beta.messages`)

### 1.1 Request shape (verified against `MessageCreateParamsBase` [SDK/beta-messages ~L9565-9969])

| Field | Use in ZARU | Notes |
|---|---|---|
| `model` | `claude-opus-5-5` / `claude-sonnet-5-5` / `claude-haiku-5-5` | `Model` union lists all three (plus `(string & {})`). Keep existing IDs [SKILL "In existing code, keep the model ID"]. |
| `max_tokens` | 16,000 chat, 32,000 plan/scan | Covers thinking + text [L/thinking-cfg "Output limit"]. Non-streaming calls over 21,333 make the TS SDK throw unless a timeout is passed [L/thinking-cfg "Long requests"; SDK/client `calculateNonstreamingTimeout`]; streaming avoids it. A request with server tools can bill more output than `max_tokens` (several sampling iterations) [SDK/beta-messages `max_tokens` doc]. |
| `system` | `BetaTextBlockParam[]`, frozen per conversation | Explicit `cache_control` on the last stable block (section 5). |
| `messages` | `BetaMessageParam[]` = user / assistant / system | `role: "system"` messages (`BetaSystemMessageParam`: `content`, `clear_at`, `output_config.effort`) are allowed mid-conversation on all three models, no beta [L/midsys; SDK/beta-messages L7114]. Limit 100,000 messages. |
| `tools` | `BetaToolUnion[]` | Client tools (`BetaTool`) and server tools in one array, sorted deterministically. |
| `tool_choice` | `{type: "auto"}` | See 1.3. |
| `cache_control` (top level) | `{type: "ephemeral"}` | Automatic breakpoint on the last cacheable block [SDK/beta-messages L9685; S/caching]. |
| `output_config` | `{effort}` | `effort` low..max; `format` (JSON outputs) and `task_budget` also live here [SDK/beta-messages `BetaOutputConfig`]. |
| `thinking` | omit, or `{type: "adaptive", display: "updates"}` | `BetaThinkingConfigAdaptive` has `display` ("summarized" / "omitted" / "updates") and `block_binding` [SDK/beta-messages L7367]. |
| `fallbacks` | `"default"` (Opus/Sonnet 5.5) | `BetaFallbacksParam = Array<BetaFallbackParam> \| 'default'` [SDK/beta-messages L5607]. |
| `betas` | `server-side-fallback-2026-07-01`, `thinking-display-updates-2026-08-18` (both in the `AnthropicBeta` union) [SDK/beta L1260]. |
| `container` | last `response.container.id` | Needed once dynamic filtering (web tools) has created a container [S/concepts "Stop reasons for server-side tools"]. |
| `metadata.user_id` | optional hash of guild+user ID | Opaque ID only, no names/emails [SDK/beta-messages `BetaMetadata`]. |
| not available | `temperature`, `top_p`, `top_k` | Not in the 1.20 types; SDK 1.20 sends `anthropic-version: 2026-10-21` [SDK/client L1056], on which any of them is a 400 on every model [S/apiver change 1]. |

Also on 2026-10-21: a `document` block directly in an `assistant` message is a 400, and a `text` block with non-empty `citations` in a `user` message (directly or inside `search_result`/`tool_result`) is a 400 [S/apiver changes 2-3]. Never copy Claude's cited text into a user turn or tool result without dropping `citations`. Assistant prefill is a 400 on all three models [SKILL "Common Pitfalls"; S/migration Haiku 5.5 breaking change 3].

### 1.2 Tool definitions

`BetaTool` fields [SDK/beta-messages L7590]: `name` (must match `^[a-zA-Z0-9_-]{1,128}$` [L/define]), `description`, `input_schema` (`type: "object"`, `properties`, `required`), `strict`, `eager_input_streaming`, `input_examples`, `cache_control`, `defer_loading`, `allowed_callers`, `type?: "custom"`.

Rules:
- `strict: true` is a top-level field of the tool, not of `tool_choice`; the schema needs `additionalProperties: false` (every object) and `required` [SKILL "Tool Use Patterns"; L/strict "How it works"]. With strict, when `stop_reason` is `tool_use` the input follows the schema and the name is valid [L/strict "Guarantees"].
- Descriptions are "by far the most important factor": what it does, when to use and when not, each parameter, caveats; 3-4+ sentences [L/define "Best practices"]. Be prescriptive about when to call [S/concepts "Best practices for tool definitions"].
- Consolidate related operations into fewer tools with an `action` parameter; namespace names [L/define]. This also keeps the strict budget small (section 6).
- Ask for an explanation, not reasoning: a parameter asking for step-by-step reasoning can draw a `reasoning_extraction` refusal [L/define]; an audit-log `reason` is fine.
- `input_examples` must validate against the schema (the API usually 400s an invalid one), cost about 100-200 tokens each, and don't work on server tools [S/concepts "Tool Use Examples"].
- Return high-signal results: stable IDs, only the fields Claude needs [L/define].
- Server tools take no `input_schema`; don't put `strict` or `eager_input_streaming` on them [S/concepts "Eager input streaming"; L/ssf-resp: a strict server tool other than code execution plus a later-than-5.5 fallback entry is a 400].

### 1.3 `tool_choice`

- Opus 5.5 and Sonnet 5.5: `{type: "any"}` and `{type: "tool"}` return 400 `tool_choice: type "tool" and "any" are not supported for this model.`, also on `count_tokens` and Batches [S/concepts "Tool Choice Options"; S/migration Opus 5.5 BC2, Sonnet 5.5 BC2]. Use `auto` (default) or `none`; `disable_parallel_tool_use: true` with `auto` means at most one call [same].
- `auto` doesn't guarantee a call: check that one was made and re-prompt if needed [S/ts-tool-use "Tool Choice"].
- Haiku 5.5 accepts forced tool use, but the forced call skips thinking; prefer `auto` + prompt [S/migration Haiku 5.5 "Forced tool calls skip thinking"; L/fb-models]. Keep `auto` everywhere so a request is valid on every model.

### 1.4 The loop

Full file (type-checked, `tsc` exit 0): `/tmp/claude-0/s/550976897017/scratchpad/agent-design/recipe-check/zaru-agent-loop.ts`. The condensed core below also type-checks (`recipe-check/doclisting.ts`, with the full file's `TurnUi`, `TurnResult` and `textOf`):

```ts
import Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";

type BetaMessage = Anthropic.Beta.BetaMessage;
type BetaMessageParam = Anthropic.Beta.BetaMessageParam;
type BetaContentBlock = Anthropic.Beta.BetaContentBlock;
type BetaContentBlockParam = Anthropic.Beta.BetaContentBlockParam;
type BetaToolUnion = Anthropic.Beta.BetaToolUnion;
type BetaToolResultBlockParam = Anthropic.Beta.BetaToolResultBlockParam;
type BetaToolUseBlock = Anthropic.Beta.BetaToolUseBlock;
type BetaTextBlockParam = Anthropic.Beta.BetaTextBlockParam;
type Effort = "low" | "medium" | "high" | "xhigh" | "max";
type Rank = "member" | "moderator" | "admin" | "owner";
const RANK: Record<Rank, number> = { member: 0, moderator: 1, admin: 2, owner: 3 };

const client = new Anthropic({ maxRetries: 2 });

type ToolCtx = { guildId: string; askerId: string; askerRank: Rank };
type ClientTool = {
  def: Anthropic.Beta.BetaTool;   // what the API sees (frozen for the life of a conversation)
  input: z.ZodTypeAny;            // what the bot checks before running, strict or not
  sideEffects: boolean;           // run one at a time, in order; read-only tools run in parallel
  minRank: Rank;                  // enforced HERE, never left to the model
  run: (input: any, ctx: ToolCtx) => Promise<string | Array<BetaTextBlockParam>>;
};

// enum values can come back with different capitalisation on Claude 5.5 models
const lowerEnum = <T extends [string, ...string[]]>(values: T) =>
  z.preprocess((v) => (typeof v === "string" ? v.toLowerCase() : v), z.enum(values));

const timeoutMember: ClientTool = {
  def: {
    name: "timeout_member",
    description: "Time out (mute) one member for some minutes. Call it when a moderator or the owner asks to mute, timeout or silence someone. Never call it on your own initiative.",
    strict: true,                 // all params required, additionalProperties false: 0 optional, 0 union params
    eager_input_streaming: true,  // streaming request + client tool; input is then not validated server-side
    input_schema: {
      type: "object",
      properties: {
        member: { type: "string", description: "A mention like <@123>, a user ID, or the exact username" },
        minutes: { type: "integer", description: "1 to 40320 (28 days)" },
        reason: { type: "string", description: "Short audit-log reason; empty string when none was given" },
      },
      required: ["member", "minutes", "reason"],
      additionalProperties: false,
    },
  },
  input: z.object({ member: z.string().min(1), minutes: z.number().int().min(1).max(40_320), reason: z.string().max(400) }),
  sideEffects: true,
  minRank: "moderator",
  run: async (i: { member: string; minutes: number }) => `Timed out ${i.member} for ${i.minutes} minutes.`,
};
// ...lookupMember (non-strict, read-only) in the full file...
const registry = new Map<string, ClientTool>([timeoutMember /*, lookupMember, ... */].map((t) => [t.def.name, t]));

const SERVER_TOOLS: BetaToolUnion[] = [
  { type: "web_search_20260318", name: "web_search", max_uses: 3 },
  { type: "web_fetch_20260318", name: "web_fetch", max_uses: 2, max_content_tokens: 6_000,
    citations: { enabled: true }, url_sources: { client_tool_results: { type: "none" } } },
];
// deterministic order so the cached prefix is byte-identical on every request
const TOOLS: BetaToolUnion[] = [...[...registry.values()].map((t) => t.def).sort((a, b) => a.name.localeCompare(b.name)), ...SERVER_TOOLS];

type Route = { model: string; effort: Effort; maxTokens: number };
const offersServerFallback = (m: string) => /^claude-(opus-5-5|sonnet-5-5)$/.test(m);   // Haiku 5.5: none
const offersProgressUpdates = (m: string) => /^claude-(opus-5-5|sonnet-5-5)$/.test(m);  // not listed for Haiku 5.5

function buildParams(route: Route, system: BetaTextBlockParam[], messages: BetaMessageParam[], container?: string) {
  const fallbacks = offersServerFallback(route.model);
  const updates = offersProgressUpdates(route.model);
  const betas: Anthropic.Beta.AnthropicBeta[] = [];
  if (fallbacks) betas.push("server-side-fallback-2026-07-01");
  if (updates) betas.push("thinking-display-updates-2026-08-18");
  return {
    model: route.model,
    max_tokens: route.maxTokens,
    system,
    tools: TOOLS,
    tool_choice: { type: "auto" as const },
    messages,
    cache_control: { type: "ephemeral" as const },
    output_config: { effort: route.effort },
    ...(updates ? { thinking: { type: "adaptive" as const, display: "updates" as const } } : {}),
    ...(fallbacks ? { fallbacks: "default" as const } : {}),
    ...(container ? { container } : {}),
    ...(betas.length ? { betas } : {}),
  } satisfies Anthropic.Beta.Messages.MessageCreateParams;
}

// assistant content goes back unchanged, except the pre-fallback blocks the docs say to omit (1.7)
const KEEP_BEFORE_FALLBACK = new Set<string>(["text", "web_search_tool_result", "web_fetch_tool_result",
  "code_execution_tool_result", "bash_code_execution_tool_result", "text_editor_code_execution_tool_result", "fallback"]);
export function echoable(content: BetaContentBlock[]): BetaContentBlockParam[] {
  const boundary = content.map((b) => b.type as string).lastIndexOf("fallback");
  if (boundary < 0) return content as BetaContentBlockParam[];
  const answered = new Set(content.flatMap((b) => ("tool_use_id" in b ? [b.tool_use_id] : [])));
  return content.filter((b, i) => {
    if (i >= boundary) return true;
    if (b.type === "server_tool_use") return answered.has(b.id);
    return KEEP_BEFORE_FALLBACK.has(b.type);
  }) as BetaContentBlockParam[];
}

async function runOne(call: BetaToolUseBlock, ctx: ToolCtx): Promise<BetaToolResultBlockParam> {
  const fail = (content: string | BetaTextBlockParam[]): BetaToolResultBlockParam =>
    ({ type: "tool_result", tool_use_id: call.id, is_error: true, content });
  const tool = registry.get(call.name) ?? [...registry.values()].find((t) => t.def.name.toLowerCase() === call.name.toLowerCase());
  if (!tool) return fail(`Unknown tool "${call.name}". Tools: ${[...registry.keys()].join(", ")}`);
  const parsed = tool.input.safeParse(call.input);
  if (!parsed.success) return fail([
    { type: "text", text: JSON.stringify({ INVALID_JSON: JSON.stringify(call.input) }) },
    { type: "text", text: parsed.error.issues.map((i) => `${i.path.join(".") || "input"}: ${i.message}`).join("; ") },
  ]);
  if (RANK[ctx.askerRank] < RANK[tool.minRank]) return fail(`Not allowed: ${call.name} needs ${tool.minRank} or higher; the asker is ${ctx.askerRank}.`);
  try { return { type: "tool_result", tool_use_id: call.id, content: await tool.run(parsed.data, ctx) }; }
  catch (err) { return fail(`Failed: ${err instanceof Error ? err.message : String(err)}`); }
}

/** one tool_result per tool_use, all in ONE user message, in call order, nothing before them */
async function runTools(calls: BetaToolUseBlock[], ctx: ToolCtx): Promise<BetaToolResultBlockParam[]> {
  const done = new Map<string, BetaToolResultBlockParam>();
  const writes = calls.filter((c) => registry.get(c.name)?.sideEffects !== false);
  await Promise.all(calls.filter((c) => !writes.includes(c)).map(async (c) => done.set(c.id, await runOne(c, ctx))));
  for (const c of writes) done.set(c.id, await runOne(c, ctx));
  return calls.map((c) => done.get(c.id)!);
}

export async function runAgentTurn(opts: {
  route: Route; system: BetaTextBlockParam[]; history: BetaMessageParam[];
  user: BetaContentBlockParam[]; context: string; ctx: ToolCtx; ui: TurnUi; signal?: AbortSignal;
  canSpend: () => boolean; charge: (msg: BetaMessage) => void;
}): Promise<TurnResult> {
  const { history } = opts;
  const turnStart = history.length;
  if (opts.route.model === "claude-sonnet-5-5") {   // its fallback (Sonnet 5) can't take role:"system" messages
    history.push({ role: "user", content: [{ type: "text", text: `<context>\n${opts.context}\n</context>` }, ...opts.user] });
  } else {
    history.push({ role: "user", content: opts.user });
    history.push({ role: "system", content: opts.context });   // operator channel, after the cached prefix
  }
  let container: string | undefined;
  let pauses = 0, retries = 0;

  for (let step = 0; step < 12; step++) {
    if (!opts.canSpend()) { history.length = turnStart; return { kind: "failed", why: "daily AI budget reached" }; }
    const stream = client.beta.messages.stream(buildParams(opts.route, opts.system, history, container),
      { timeout: 180_000, signal: opts.signal });
    stream.on("text", (delta) => opts.ui.text(delta));
    stream.on("thinking", (_d, snapshot) => { if (snapshot) opts.ui.progress(snapshot); });

    let msg: BetaMessage;
    try {
      msg = await stream.finalMessage();        // rejects with a plain AnthropicError on unparseable tool JSON
      retries = 0;
    } catch (err) {
      if (err instanceof Anthropic.APIError || ++retries > 2) throw err;  // API errors (incl. abort) bubble up
      step--; continue;                         // re-issue: the broken turn was never appended
    }

    opts.charge(msg);
    if (msg.container?.id) container = msg.container.id;
    const content = echoable(msg.content);
    const calls = content.filter((b): b is BetaToolUseBlock => b.type === "tool_use");

    switch (msg.stop_reason) {
      case "tool_use":
        if (!calls.length) { history.length = turnStart; return { kind: "failed", why: "tool_use without a client call" }; }
        history.push({ role: "assistant", content });
        history.push({ role: "user", content: await runTools(calls, opts.ctx) });  // ONLY tool_result blocks
        continue;
      case "pause_turn":
        if (++pauses > 3) return { kind: "failed", why: "the web search kept pausing" };
        history.push({ role: "assistant", content });   // unchanged, no "continue" text
        continue;
      case "end_turn":
      case "stop_sequence":
        history.push({ role: "assistant", content });
        return { kind: "answer", text: textOf(content), truncated: false };
      case "max_tokens":
      case "model_context_window_exceeded":
        if (calls.length) { history.length = turnStart; return { kind: "failed", why: `cut off by ${msg.stop_reason}` }; }
        history.push({ role: "assistant", content });
        return { kind: "answer", text: textOf(content), truncated: true };
      case "refusal":
        history.length = turnStart;                     // a declined turn left in history keeps drawing refusals
        await opts.ui.replace("I can't help with that one.");
        return { kind: "refusal", category: msg.stop_details?.category ?? null };
      default:                                          // compaction, schema_enforcement_failed (5.6+), future values
        history.length = turnStart;
        return { kind: "failed", why: `stopped: ${String(msg.stop_reason)}` };
    }
  }
  return { kind: "failed", why: "too many steps" };
}
```

Why each piece is there:
- Loop on `tool_use` / `pause_turn`, run tools only at `tool_use`, append each turn's full `content`, match every `tool_result` by `tool_use_id` [S/concepts "Manual Agentic Loop"; S/ts-tool-use "Manual Agentic Loop", "Streaming Manual Loop"].
- `finalMessage()` instead of wrapping events in a Promise [S/ts-tool-use "Important"; S/ts-streaming "Best Practices"].
- A stream that delivers unparseable tool JSON rejects `finalMessage()` with `AnthropicError("Unable to parse tool parameter JSON from model...")` [SDK/stream `#toolInputParseError`, `content_block_stop` branch]; `APIError` (and its subclasses `APIUserAbortError`, `APIConnectionError`, `RateLimitError`, `OverloadedError`...) all extend `AnthropicError` [SDK/errors], so test `APIError` first and rethrow it; retry only the non-API error, with a cap [S/concepts "Eager input streaming" step 3; S/ts-tool-use].
- `maxRetries: 2` is the SDK default and the SDK already retries what can be retried; don't write a second retry loop for API errors [SKILL "Client config"]. Classify errors with the typed classes, not message text [S/ts-readme "Error Handling"; S/errors].
- Budget check before every request in the loop, not only per turn: one turn can be up to 12 requests.

### 1.5 Every `stop_reason` and what to do

SDK 1.20 `BetaStopReason` = `end_turn | max_tokens | stop_sequence | tool_use | pause_turn | compaction | refusal | model_context_window_exceeded` [SDK/beta-messages L7067]. The docs also define `server_timeout` (Resumable Messages beta only) and `schema_enforcement_failed` (models later than 5.5 only) [L/stop "Quick reference"]; they are not in the 1.20 union, so keep a `default` branch.

| stop_reason | Meaning | ZARU action | Source |
|---|---|---|---|
| `tool_use` | Claude called client tool(s) | Append content unchanged, run calls, reply with one `tool_result` per call. If a `server_tool_use` has no result block yet, it is pending: send only `tool_result` blocks (no text) and the same `tools`. | [L/stop; L/server-tools "Mixing server tools and client tools"; L/handle-calls] |
| `pause_turn` | Server-tool loop hit its iteration limit | Append content unchanged and resend; no "Continue" message; keep every paused response; cap resumes (e.g. 3); pass the last `container.id`. | [S/concepts "Stop reasons for server-side tools"; L/websearch "pause_turn"] |
| `end_turn` | Done | Post the answer. After a fallback an `end_turn` can still hold the refused model's call: never run it. | [S/ts-streaming tool-runner notes] |
| `stop_sequence` | A custom stop sequence fired | Treat as end (ZARU sets none today). | [L/stop] |
| `max_tokens` | Hit `max_tokens` (thinking counts) | Text only: post with a "cut off" note or raise the cap. With a `tool_use` present: never run it (a truncated input usually parses as a valid partial object); retry with more room or fail. | [S/concepts "Eager input streaming" step 2; S/migration Haiku 5.5 "Thinking counts toward max_tokens"] |
| `model_context_window_exceeded` | Response filled the 1M window | Treat as truncated; compact the conversation. | [L/stop] |
| `refusal` | Safety classifier declined (HTTP 200) | Branch on `stop_reason`, not `stop_details`; `category` can be null. Discard partial output (on a stream, edit the Discord message), drop the declined turn from history. `reasoning_extraction` needs a prompt change, not another model. | [S/migration Fable 5.1 "refusal stop reason"; L/refusals; L/stream-refusals] |
| `compaction` | Only with compaction's `pause_after_compaction` | Not used; default branch. | [S/concepts "Manual Agentic Loop"] |
| `schema_enforcement_failed` | 5.6+ only; Claude 5.5 models don't return it | Discard, run none of its calls. | [L/so-earlier "Responses"; L/so-trouble] |

`stop_details` is a `BetaRefusalStopDetails` only for refusals: `category` (`cyber | bio | frontier_llm | reasoning_extraction | general_harms | cryptanalysis | null`), `explanation`, `fallback_credit_token`, `fallback_has_prefill_claim`, `recommended_model` [SDK/beta-messages L6574]; null otherwise [SKILL "Stop details"].

Refusal billing: mid-response refusals bill input and output so far; before-output refusals bill for `bio`, `frontier_llm`, `reasoning_extraction`, not for `cyber`, `cryptanalysis`, `general_harms`, null; all count against rate limits [L/refusal-pricing]. Log refusals separately from errors [L/refusals "Best practices"].

### 1.6 `tool_result` rules

- One `tool_result` per `tool_use`, all in the next single `user` message, matched by `tool_use_id`; `tool_result` blocks first, any text after them [L/handle-calls "Important formatting requirements"; L/parallel "Execution semantics"]. Splitting results across messages trains Claude to stop calling tools in parallel [SKILL "Parallel tool use"].
- A failed, denied, skipped or invalid call still gets a result with `is_error: true` and a short explanation; never drop it [S/concepts "Handling Tool Results"; L/parallel]. Claude may call again, so cap retries [L/handle-calls "Handling errors with is_error"].
- If the assistant turn also has a pending server tool, the user message must contain only `tool_result` blocks; text after them ends the turn and gives a 400 naming the unresolved server tool [L/handle-calls note 3]. Keep the same `tools` array; dropping the waiting server tool gives a 400 [L/server-tools].
- Never send `tool_result` for server tools (`srvtoolu_...` IDs); their errors arrive inside their own result blocks [L/handle-calls "Handling results from server tools"; L/tool-search].
- `content` may be a string or `text` / `image` / `search_result` / `document` / `tool_reference` blocks [SDK/beta-messages L8021], so a tool can return an image (an avatar, an attachment) for Claude to look at.
- `status` ("running" etc.) is the async-tools feature; it can't be sent with `is_error` [SDK/beta-messages L8044]. Not needed for ZARU now.
- Untrusted content (other members' messages, fetched pages) stays inside `tool_result` blocks, never in `system` or plain user text [L/handle-calls warning; L/midsys "Not a place for untrusted content"].
- Invalid JSON from eager streaming: reply `is_error: true` with `{"INVALID_JSON": "<raw>"}` built with `JSON.stringify` [L/fgts "Handling invalid JSON"; S/concepts].

### 1.7 Passing assistant content back

- Append `response.content` as the assistant message, unchanged: `thinking` blocks with their `signature` (their text is empty under the default `display: "omitted"`; keep them anyway), `redacted_thinking`, `server_tool_use` + `web_search_tool_result` with `encrypted_content` (a missing or modified `encrypted_content` is a 400), `fallback` blocks, `tool_reference` blocks [SDK/beta-messages `BetaThinkingBlockParam` "passed back unmodified and in their original order"; L/websearch "Search results"; S/migration Haiku 5.5 "A serializer that skips empty blocks removes the thinking"; L/tool-search].
- Read blocks by `type`, never by position: a response can start with thinking blocks [S/migration Opus 5.5 BC1].
- Preserved thinking: each thinking block is bound to the model, the account and the conversation prefix (`system`, `tools`, every earlier message). Editing, reordering or removing earlier turns, deleting old tool results, rebuilding `system` or `tools`, or an image URL that serves different bytes invalidates every later block; on Opus 5.5, Sonnet 5.5 and Haiku 5.5 a failed check is a "possible 400 error" when `prefix_mismatch_behavior` is unset [S/migration Opus 5.5 BC3, Sonnet 5.5 BC3, Haiku 5.5 BC5; L/prefix]. Keep histories append-only; removing a leading or trailing run of thinking blocks, changing `max_tokens` / `effort` / `tool_choice` / `metadata`, and moving `cache_control` markers are safe [S/migration Fable 5.1 BC3 "What keeps later blocks valid"]. Recovery after a 400: strip all thinking blocks once and retry, or send `thinking.block_binding.prefix_mismatch_behavior: "drop_block"` with beta `thinking-binding-controls-2026-08-01` on that conversation (adaptive thinking only) [same; L/prefix].
- Removing secrets or personal data: still do it, then drop every thinking block after the first place it appeared [S/migration Fable 5.1 BC3 table].
- After a mid-output server-side fallback (streaming): before the last `fallback` block, omit `thinking`, `redacted_thinking`, `tool_use`, unpaired `server_tool_use` and unknown internal blocks; keep text, paired server-tool blocks and the `fallback` block in place; echo everything after it normally [S/migration Fable 5.1 "Echoing fallback turns back"; SDK/beta-messages `BetaFallbackBlockParam` doc]. `echoable()` does this; smoke-tested.
- Thinking blocks are account-bound: replay a conversation only through the same Anthropic account [S/migration Sonnet 5.5 BC3 "Account binding"].
- Who reads whose thinking: Opus 5.5 reads Sonnet 5.5 and Haiku 5.5 blocks (Claude API / Vertex); Sonnet 5.5 reads Haiku 5.5 blocks but not Opus 5.5; Haiku 5.5 reads neither. Unreadable blocks are dropped unbilled and the turn runs without that reasoning [S/migration Opus 5.5 BC3, Sonnet 5.5 BC3, Haiku 5.5 "Who reads its blocks"]. Caches are model-scoped [S/caching "Don't change tools or model mid-conversation"]. So: one model per conversation; escalate only upward (Haiku chat to Opus) or start a fresh sub-call with a summary.
- With `display: "updates"`, a stop at `max_tokens` soon after a tool call can end with a progress block whose text is exactly `This part of the response was interrupted before it finished.`; to continue, pass the turn back unchanged and add a user message (with a result for each `tool_use`) [S/migration Fable 5.1 "New API features" addition 3].

### 1.8 Parallel tool calls

On by default: one assistant message can hold several `tool_use` blocks [SKILL "Parallel tool use"]. Execution order is your choice: run independent read-only calls concurrently, side-effecting ones sequentially; if you stop on a failure, answer the skipped calls with `is_error: true` [L/parallel "Execution semantics"]. To reduce dependent calls in one batch, add to the system prompt: "Only batch tool calls that are independent of each other." [L/parallel "Troubleshooting"]. A web search called in the same group as a client tool waits until you send the client results [L/websearch "pause_turn"].

### 1.9 Authority, injection, confirmations

- Who is asking (Discord ID, rank from roles, channel) is decided by the bot. Enforce `minRank` and Discord permissions in `runOne`/`execute.ts`; the model's view is advisory. Members can write prompt-injection text that the model reads.
- Put that per-turn identity/context in a mid-conversation `role: "system"` message right after the user message: it carries operator authority and can't be spoofed by user text; it must follow a user message and be last or followed by an assistant turn; never `messages[0]` [L/midsys; S/caching "Mid-conversation system messages"]. Exception: on Sonnet 5.5 its server-side fallback model, Claude Sonnet 5, doesn't support `system` messages ("Each listed model must support system messages") [L/ssf-req "Other features"], so the recipe puts the context in the user turn there.
- Sonnet 5.5 and Haiku 5.5 resist injection through tool results and may ignore a system message placed right after a tool result; relay a user's mid-turn words as a `text` block after the last `tool_result` in the same user message (not when a server tool is pending) [L/midsys "Relay user input on Claude Sonnet 5.5 and Claude Haiku 5.5"; S/migration Sonnet 5.5 and Haiku 5.5 behavioral shifts].
- Destructive actions (ban, kick, delete channel, mass purge): gate in code. Either wait for the confirm button inside the tool (return the real outcome) or return `is_error: true` "declined by the moderator". Every call must still get a `tool_result`.

### 1.10 Prompting notes that change behaviour on these models

- Opus 5.5 and Sonnet 5.5 return notes written between tool calls as progress-update `thinking` blocks (empty under `omitted`); set `display: "updates"` to show them, or give the model a send-message tool declared from the first request [S/migration Opus 5.5 "Text between tool calls"; Sonnet 5.5 same].
- Sonnet 5.5 can be tool-shy in chat: remove "minimize tool calls" language; accept tool names that differ only in case or reply `is_error` with the exact name [S/migration Sonnet 5.5 "Behavioral shifts"].
- Haiku 5.5 with search: give today's date (in the per-turn context, not in the cached system prompt) plus the "which facts to search" paragraph; keep thinking on when a JSON format meets your own tools; check for empty replies at `xhigh`; at `low` it can stop early in long agent prompts [S/migration Haiku 5.5 "Behavioral shifts"].
- To get less thinking, lower effort; "don't think" instructions don't work and increase tag leakage [S/migration Opus 5.5 BC1, Haiku 5.5].

---

## 2. Per-model caveats

| | `claude-opus-5-5` | `claude-sonnet-5-5` | `claude-haiku-5-5` |
|---|---|---|---|
| Thinking | Always on. Omit `thinking` or send adaptive; `disabled` and `enabled` (budget) = 400 at every effort | Adaptive by default; `disabled` = 400; `{type: "between_tools"}` (this model only) turns off up-front thinking at effort high or below, with no other field in `thinking`, no per-message effort change | Adaptive by default; `disabled` accepted only at low/medium/high (400 at xhigh/max); `enabled` = 400 |
| Display default | `omitted` (empty thinking text) | `omitted` | `omitted` |
| `display: "updates"` (beta `thinking-display-updates-2026-08-18`) | Yes | Yes (adaptive only) | Not listed |
| Effort default | `medium` | `high` (levels recalibrated) | `medium` |
| Effort starting points | Start at `medium`; `low` for latency; xhigh/max only with measured gains | `medium` for agentic multistep tool use, `low`/`medium` for chat | `low` for chat and short tool tasks; `medium` default; `high` for strict instruction following |
| Forced `tool_choice` any/tool | 400 | 400 | Accepted, but skips thinking |
| Server-side `fallbacks` | `"default"` or list; permitted: `claude-opus-5`, `claude-opus-4-8`; `reasoning_extraction` not retried | `"default"` retries only `cyber` and `frontier_llm`, on `claude-sonnet-5`; permitted list: `claude-sonnet-5`; Sonnet 5 can't take `role: "system"` messages | None: `"default"` = refusal stands, a list = 400, no fallback credit; client retry pays full cache write |
| Refusal categories | cyber, bio, reasoning_extraction | cyber, bio, frontier_llm, reasoning_extraction, general_harms | cyber, bio, frontier_llm, general_harms |
| Web search / fetch `_20260318` | Yes | Yes | Yes |
| Strict / JSON schema limits | 20 strict tools, 24 optional params, 16 union params per request | same | same |
| Preserved-thinking check | Possible 400 | Possible 400 | Possible 400 |
| Mid-conversation `system` messages | Yes | Yes (see 1.9) | Yes (see 1.9) |
| Per-message effort (beta `mid-conversation-output-config-2026-07-01`) | Yes | Yes (adaptive only) | Yes (adaptive only) |
| Input / output price per MTok | $4 / $20 | $2 / $10 | $0.10 / $0.50 (prompt <= 100K); $0.50 / $2.50 (prompt > 100K) |
| 5m write / 1h write / cache read | $5 / $8 / $0.20 (0.05x) | $2.50 / $4 / $0.10 (0.05x) | $0.125 / $0.20 / $0.01 (0.1x); >100K: $0.625 / $1 / $0.05 |
| Batch in / out | $2 / $10 | $1 / $5 | $0.05 / $0.25 (>100K: $0.25 / $1.25) |
| Tool-use system prompt | 286 tokens | 286 | 286 (406 with any/tool) |
| Min cacheable prefix | 512 tokens | 512 | 512 |
| Context / max output | 1M / 128K | 1M / 128K | 1M / 128K |
| Vision tier | High-res (Claude 4.7 and later): 2,576 px, 4,784 visual tokens | same | same |
| Tokenizer | Same as Opus 5 | Same as Sonnet 5 | ~30% more tokens than Haiku 4.5 |
| Fast mode | `speed: "fast"`, $8 / $40 | No | No |
| Rate-limit pool | Shared with Opus 5.6 | Shared with Sonnet 5.6 | Own row |

Sources, row by row: thinking/disabled/between_tools [L/thinking-cfg "Thinking types by model"; S/migration Opus 5.5 BC1, Sonnet 5.5 BC1, Haiku 5.5]; display defaults and "updates" [L/thinking-cfg "Display defaults"; L/progress availability; S/platforms]; effort defaults and starting points [L/effort per-model sections; S/migration]; forced tool choice [S/concepts; L/fb-models "Settings to change"]; fallbacks and categories [L/fb-models "Permitted fallback models" and default routing; S/migration Opus 5.5 "Safeguards", Sonnet 5.5 "Safeguards and fallback", Haiku 5.5 "Safeguards"; L/ssf-req]; web tools [L/websearch and L/webfetch supportedModels; S/concepts "Dynamic Filtering"]; schema limits [L/so-earlier "Complexity limits"]; preserved thinking [L/prefix outcomes table]; mid-conversation messages and per-message effort [L/midsys availability; S/platforms]; prices [L/pricing "Model pricing", "Batch processing", "Long context pricing"; S/migration Opus 5.5 "Pricing", Sonnet 5.5 intro, Haiku 5.5 intro]; tool-use system prompt [L/pricing "Tool use pricing"]; cache minimum [L/caching-live "Minimum prompt length"; S/caching]; context/output [L/thinking-cfg "Output limit"; S/models]; vision [L/vision "Resolution and token cost"]; tokenizer [S/migration Opus 5.5 intro, Sonnet 5.5 intro, Haiku 5.5]; fast mode [SKILL "Fast Mode"; S/migration Opus 5.5]; rate limits [S/migration].

Fallback details that matter here:
- Fallback is opt-in and per request; send it on every request of the route; it doesn't cover model calls your tools make [L/ssf; L/ssf-req]. A refusal in a stream isn't retried while a tool-use block is open [L/ssf-resp "Tool use"]. A fallback model answers without the 5.5 model's thinking and with a cold cache [L/fb-models "Thinking blocks"; L/ssf-req "Prompt caching"]. A fallback model lacking your effort/thinking setting silently uses its default [L/ssf "Changed settings"]. Fallbacks can't be combined with Batches or a fallback-credit token [L/ssf "Conflicts"].
- With strict tools or a JSON schema on a 5.5 model, `"default"` skips models later than 5.5, so the refusal can stand; the permitted targets above are all 5.5 or earlier, so this doesn't bite [L/ssf-resp "Structured outputs and strict tool use"].
- Detect who answered with a `fallback_message` entry in `usage.iterations`; `fallback` blocks mark switch points; price each iteration at its own model (the current `callCostUsd` already does this) [S/ts-readme "Refusal Fallbacks"; S/migration Fable 5.1 "Billing"]. Sticky routing keeps a fallen-back conversation on the fallback model for about an hour [same].
- Current code: `offersFallbacks()` (HEAD 64bad71) already excludes Haiku 5.5. Its regex misses `claude-opus-5-6` / `claude-sonnet-5-6`, which do support fallbacks [L/ssf availability]; only relevant if the owner switches.

Option worth telling the owner about (not switching silently): Claude Opus 5.6 and Sonnet 5.6 cost the same as the 5.5 models; on models later than 5.5 the only explicit strict limit is 256 strict tools (no 20/24/16 limits), but they can stop with `schema_enforcement_failed`, reject nonstandard schema keywords such as `nullable` with a 400, enforce the history-editing check for every account, and Opus 5.6 needs 30-day data retention [S/models; L/schema-rules "Schema complexity limits"; S/concepts "Structured Outputs"; SKILL "Claude Opus 5.6"].

---

## 3. Server tools: web search and web fetch

### Type strings for these models

| Tool | Use | Other versions | Source |
|---|---|---|---|
| Web search | `{type: "web_search_20260318", name: "web_search"}` | `web_search_20250305` (basic), `web_search_20260209` (dynamic filtering) | [L/websearch; SDK/beta-messages `BetaWebSearchTool20260318`] |
| Web fetch | `{type: "web_fetch_20260318", name: "web_fetch"}` | `web_fetch_20250910` (basic), `_20260209` (dynamic filtering), `_20260309` (adds `use_cache`) | [L/webfetch; SDK/beta-messages `BetaWebFetchTool20260318`] |

`_20260209` and later have dynamic filtering (Claude writes code to filter results before they enter context) on Claude 4.6 and later models, so on all three; the API provisions code execution itself, so don't add a `code_execution` tool (if you do, use `code_execution_20260120` or later) [S/concepts "Dynamic Filtering"; L/server-tools "Dynamic filtering with code execution"]. On these versions `allowed_callers` defaults to `["code_execution_20260120"]`; `["direct"]` turns dynamic filtering off and is needed for ZDR [L/websearch; L/server-tools "ZDR and allowed_callers"]. Code execution used this way costs nothing beyond tokens [L/pricing "Code execution tool"]. Availability: Claude API, Claude Platform on AWS, Claude Models on Google Cloud (Anthropic managed); not Bedrock; Vertex has only basic web search [S/platforms].

### Parameters

Web search [L/websearch "Tool definition"; SDK/beta-messages L9151]:
- `max_uses`: cap per turn; failed searches count; over the cap a direct call returns `max_uses_exceeded`. A turn spans `pause_turn` resumes and tool-result-only follow-ups, which count toward it.
- `allowed_domains` or `blocked_domains` (not both; 400): bare domains, optional path, no scheme; subdomains included; wildcards only in the path; ASCII only; must be a subset of the organization's Console list [L/server-tools "Domain filtering"].
- `user_location`: `{type: "approximate", city, region, country (ISO 3166-1 alpha-2), timezone (IANA)}`.
- `response_inclusion`: `"full"` (default) or `"excluded"` (drop nested pairs consumed by a completed code run; `_20260318` only).
- `cache_control`, `defer_loading`, `strict` exist on the type; don't set `strict` (1.2).

Web fetch [L/webfetch "Tool definition"; SDK/beta-messages L8808]:
- `max_uses` (no default limit), `allowed_domains` / `blocked_domains` (fetch matches on domain only; a path entry never matches), `citations: {enabled}` (off by default), `max_content_tokens` (approximate, text only, not PDFs), `use_cache` (false = fresh fetch, slower), `response_inclusion`, `url_sources`.
- It can only fetch URLs that already appeared in user messages, client tool results or earlier search/fetch results; not URLs only in the system prompt or Claude's own output; URLs that look like they carry a credential are refused unless the credential is in the system prompt or user text; max URL length 250 [L/webfetch "URL validation", "Errors"]. Exfiltration warning: limit with `max_uses`, `allowed_domains`, and `url_sources: {client_tool_results: {type: "none"}}` [L/webfetch warning]. ZARU's tools return other members' messages, so set that `url_sources`.
- Supports text, HTML and PDF; a PDF is returned as base64 inside a `document` block [L/webfetch "How web fetch works"].

### Pricing

- Web search: $10 per 1,000 searches plus tokens; results count as input tokens in the turn and in later turns; a failed search isn't billed; `usage.server_tool_use.web_search_requests` counts them [L/websearch "Usage and pricing"; L/pricing "Web search tool"; SDK/beta-messages `BetaServerToolUsage`].
- Web fetch: no extra charge, tokens only (`web_fetch_requests` counts them) [L/webfetch "Usage and pricing"; L/pricing].
- Toggling a web tool on or off invalidates the system and messages caches and (on these models) earlier thinking blocks: declare both on every request of a route [L/tool-caching; S/caching "Invalidation hierarchy"].
- With caching on, the API adds its own 5-minute breakpoint after each server-tool result inside the request; those writes show under `ephemeral_5m_input_tokens` [L/tool-caching "Server tool results are cached automatically"; S/caching "Unexplained writes"].
- Token counting rejects server tools; measure from `usage` [S/cost 2.2].

### Response blocks and citations

- `server_tool_use` (`id` starts `srvtoolu_`) then `web_search_tool_result` / `web_fetch_tool_result` with `tool_use_id` [L/server-tools; L/websearch "Response"].
- Search `content` is an array of `web_search_result` `{url, title, page_age, encrypted_content}`, or one error object `{type: "web_search_tool_result_error", error_code}`: branch on array vs object before indexing [SKILL "Server-tool errors don't raise"; SDK/beta-messages `BetaWebSearchToolResultBlockContent`]. Codes: `too_many_requests`, `invalid_tool_input`, `max_uses_exceeded`, `query_too_long`, `request_too_large`, `unavailable`; an empty list is a search with no hits [L/websearch "Errors"].
- Fetch `content` is `web_fetch_result {url, retrieved_at, content: document}` or `web_fetch_tool_result_error {error_code}` (`invalid_tool_input`, `url_too_long`, `url_not_allowed`, `url_not_in_prior_context`, `url_not_accessible`, `too_many_requests`, `unsupported_content_type`, `content_too_large`, `max_uses_exceeded`, `unavailable`) [L/webfetch "Errors"; SDK/beta-messages `BetaWebFetchToolResultErrorCode`].
- Errors come back as HTTP 200; Claude usually works around them; never send `is_error` for server tools [L/handle-calls].
- Web search citations are always on: answer `text` blocks carry `citations` of type `web_search_result_location {url, title, cited_text (<= 150 chars), encrypted_index}`; these fields don't count as tokens; pass `encrypted_index` back unchanged in later turns [L/websearch "Citations"; SDK/beta-messages `BetaCitationsWebSearchResultLocation`].
- Web fetch citations (when enabled) are `char_location` (text) or `page_location` (PDF) with `document_index`, `document_title`, indices and `cited_text` [L/webfetch "Response"].
- Streaming: `citations_delta` events; `stream.on("citation", ...)` gives each one [SDK/stream `MessageStreamEvents`]. Server-tool result blocks arrive whole in one `content_block_start`, with a pause while the search runs [L/server-tools "Streaming server-tool events"; L/websearch "Streaming"].
- Display rule: "When displaying API outputs directly to end users, citations must be included to the original source" [L/websearch "Citations"]. Render numbered source links under the Discord answer.
- Haiku 5.5 searches more reliably with today's date and the which-facts paragraph (1.10).

---

## 4. Image input

- Formats: JPEG, PNG, GIF, WebP (`image/jpeg`, `image/png`, `image/gif`, `image/webp`); animated images use the first frame [L/vision "Supported formats"; SDK/beta-messages `BetaBase64ImageSource.media_type`]. Other formats (e.g. AVIF, which `assistant/image.ts` downloads) must be converted first.
- Sources: `{type: "base64", media_type, data}`, `{type: "url", url}`, `{type: "file", file_id}` (Files API, `client.files`, no beta) [L/vision "Send images to Claude"; SDK/beta-messages `BetaImageBlockParam`; SKILL "Document & File Input"]. Base64 strings: no newlines [SKILL].
- Limits on the Claude API: 10 MB per image (base64), 8000 x 8000 px; more than 20 image blocks in one request (including earlier turns and images inside `tool_result`) brings a stricter per-image limit, so keep each side <= 3,000 px or <= 20 images; up to 600 images per request on 1M-context models; 128 MB request size [L/vision "Request limits"].
- Cost: `ceil(width/28) x ceil(height/28)` visual tokens; Claude 4.7 and later (all three 5.5 models) are the high-resolution tier: long edge up to 2,576 px and up to 4,784 visual tokens; larger images are downscaled (or rejected with `transformations: {oversized_image: "error"}`) [L/vision "Resolution and token cost"; S/vision; SDK/beta-messages `BetaImageTransformationsParam`]. Examples: 1000x1000 = 1,296 tokens; 1920x1080 = 2,691; 3840x2160 caps at 4,784. Downscale to what the task needs (about 1280x720, about 1,200 tokens, is a safe default) [S/cost 2.2].
- Placement: images before the text that asks about them [L/vision tip; S/ts-readme "Vision"].
- For ZARU: send the bytes the bot already downloads (`downloadImage` caps size and checks addresses) as base64, or upload to the Files API once and reuse the `file_id`. Don't send Discord CDN URLs: they are signed and expire (a Discord detail), while a URL in an earlier turn is read again on later requests (preserved thinking binds "the bytes, not the URL string", so a URL that later serves different bytes, or fails, breaks the conversation), an org admin can turn URL images off (`organization_media_urls_disabled`), and switching an earlier block from `url` to base64 is itself a history edit [S/migration Fable 5.1 BC3 "What invalidates every later thinking block" and table row "Referencing an image/document by URL across turns"; L/vision "Turn off images and PDFs by URL"].
- Toggling images present/absent changes the messages cache [L/tool-caching]. Claude can't identify people in images [L/vision "Limitations"].

---

## 5. Prompt-caching layout

Render order is `tools` then `system` then `messages`; caching is a prefix match, so one changed byte invalidates everything after it [S/caching "The one invariant"]. Max 4 breakpoints [S/caching "API reference"].

```
tools        (frozen per deployment, sorted by name, web_search + web_fetch always present)
system[0]    persona + rules + tool policy (frozen)                -> cache_control {type:"ephemeral", ttl:"1h" or 5m}
system[1]    guild-stable facts (server name, rules, channel map)   -> cache_control {type:"ephemeral"}   (optional 2nd breakpoint)
messages     conversation history, append-only
  user       images first, then the question
  system     per-turn context: asker ID + rank, channel, current date/time   (Sonnet 5.5: text in the user turn)
  assistant / user(tool_result) ... rounds of this turn
top-level cache_control {type:"ephemeral"}  -> automatic breakpoint on the last block (the growing tail)
```

Rules behind it:
- One explicit breakpoint on the last stable system block plus top-level automatic caching is "the robust combination for agent loops" [S/caching "Automatic vs explicit breakpoints"; S/agent "Caching for Agents"; S/cost 2.1]. A breakpoint on the last system block caches tools and system together [S/caching "Placement patterns"]. Automatic and explicit markers compose; 400 if all 4 slots are explicit, or if an explicit marker on the last block has a different TTL from the top-level one [S/caching].
- Keep the system prompt frozen: no timestamps, user names, modes or flags in it; put per-turn context after the history as a `role: "system"` message (or text in the user turn) [S/caching "Architectural guidance", "Silent invalidators"]. Today's date belongs in the per-turn context, not the system prompt.
- Don't change tools, model, thinking or effort mid-conversation (pin per route); tool or model changes rebuild everything, thinking/effort changes always invalidate the messages cache and on some models more [S/caching "Invalidation hierarchy"; L/tool-caching]. Changing `tool_choice` invalidates only the messages cache [L/tool-caching].
- Minimum cacheable prefix: 512 tokens on Opus 5.5, Sonnet 5.5 and Haiku 5.5; shorter prefixes silently don't cache (`cache_creation_input_tokens: 0`) [L/caching-live "Minimum prompt length"; S/caching].
- TTL: 5-minute (write 1.25x) if requests sharing the prefix start less than 5 minutes apart; 1-hour (write 2x) for 5-60 minute gaps; reads refresh the timer; longer TTLs must come before shorter ones [S/caching "Choosing the TTL"; L/pricing "Prompt caching"]. A 1h marker on system with a 5m automatic tail is allowed.
- Reads: 0.05x input on Opus 5.5 and Sonnet 5.5, 0.1x on Haiku 5.5 [L/pricing]. Cache reads don't count toward input-token rate limits on most models [S/caching].
- Caches are per workspace and per model; Haiku chat and Sonnet plan never share [S/caching "API reference", "Invalidation hierarchy"].
- 20-block lookback: each breakpoint looks back at most 20 positions; runs of `tool_use` or `tool_result` blocks count as one position; ZARU's per-request additions (about 4) are fine [S/caching "20-block lookback window"].
- Parallel requests with the same prefix all pay full price until the first one starts streaming [S/caching "Concurrent-request timing"].
- Optional pre-warm at startup: non-streaming request with `max_tokens: 0`, the same thinking/effort, breakpoint on the system block and no top-level automatic caching (`prewarm()` in the recipe file); `max_tokens: 0` rejects `stream: true`, forced `tool_choice`, `output_config.format` [S/caching "Pre-warming the cache"].
- `defer_loading` tools can't carry `cache_control` (400) [L/tool-search].
- Verify with `usage.cache_read_input_tokens > 0` on the second identical request, after every prompt-assembly change; `input_tokens` is only the uncached remainder; optional `diagnostics: {previous_message_id}` names where two requests diverged [S/caching "Verifying cache hits"; SDK/beta-messages `diagnostics`].

---

## 6. Strict schemas: limits, "Schema is too complex", keeping schemas simple

### Limits for Claude 5.5 and earlier (all three models) [L/so-earlier "Complexity limits"]

| Limit | Value |
|---|---|
| Tools with `strict: true` per request | 20 (non-strict tools don't count) |
| Optional parameters (not in `required`) across all strict tool schemas and JSON output schemas | 24 |
| Parameters with union types (`anyOf` or type arrays such as `["string","null"]`) across all strict schemas | 16 |

Plus internal limits on compiled size, where optional params, unions, nested objects and tool count interact; exceeding them returns 400 `Schema is too complex for compilation.`, and compilation has a 180-second timeout [L/schema-rules "Schema complexity limits"]. "Each optional parameter roughly doubles a portion of the grammar's state space" [L/so-earlier].

Why PLAN_SCHEMA most likely failed: one JSON output schema with an `actions` array whose items hold an optional `args` object with 21 optional properties (22 optional params in all, a nested optional object inside an array) and an 82-value `type` enum. That is under the explicit 24 but, by the doc's own rule of thumb (each optional parameter roughly doubles part of the state space), far over the internal limits. (Counted from `apps/bot/src/lib/assistant/actions.ts` PLAN_SCHEMA.)

Deferred tools don't help on these models: for Claude 5.5 and earlier the strict grammar is built from the full tool list, deferred or not [L/tool-search; L/tool-caching "defer_loading and cache preservation"].

### Supported and unsupported JSON Schema [L/schema-rules; L/so-earlier "Schema rules"; S/concepts "JSON Schema Limitations"]

- Supported: object, array, string, integer, number, boolean, null; `enum`/`const` of primitives; `anyOf`, `allOf` (limited); `$ref`/`$defs`; `default`; `required`; `additionalProperties: false` (must be false on every object); string formats `date-time, time, date, duration, email, hostname, uri, ipv4, ipv6, uuid`; simple `pattern`; `minItems` 0 or 1.
- 400: recursive `$defs`, `oneOf` (use `anyOf`), `not`, `anyOf` beside `type`/`properties`, conflicting `allOf`, complex enum members, external `$ref`, `minimum`/`maximum`/`multipleOf`, other array constraints, `additionalProperties` not false.
- Accepted but not enforced: `minLength`/`maxLength`. Nonstandard keywords such as `nullable` are accepted on 5.5 models but 400 on later models: don't rely on them.
- `z.record()` / dict fields become an object with no keys and come back as `{}`: list keys or use an array of `{key, value}` [L/schema-rules "Objects with arbitrary keys"; S/concepts].
- 5.5 behaviour: enum values can differ in capitalisation (compare case-insensitively; avoid values differing only by case); Claude writes properties in schema order and may skip an optional property listed before a required one; enums stream in small pieces [L/so-earlier "Responses"].
- The SDK has `transformJSONSchema` (`@anthropic-ai/sdk/lib/transform-json-schema`): it sets `additionalProperties: false`, turns `oneOf` into `anyOf`, keeps supported formats and `minItems` 0/1, and moves other constraints into the description text [SDK/transform]. The Zod helpers (`betaZodTool`, `zodOutputFormat`) use it but import `zod/v4` (present in the installed zod 3.25.76).
- First use of a schema compiles it (latency); compiled grammars are cached 24 h; changing structure or the tool set recompiles, descriptions don't; compile-time exhaustion returns 429 `schema_compilation_rate_limit_exceeded` [L/so-earlier "Grammar compilation and caching"; L/schema-rules "Schema compilation"].

### Keeping ZARU's schemas inside the limits

1. One tool per action family instead of one plan schema: e.g. `members` (timeout, untimeout, kick, ban, unban, warn, nickname), `roles`, `channels`, `messages` (send, edit, delete, purge, pin), `server_settings`, `events_polls_giveaways`, `automod_rules`, `tags_autoresponses`, `reminders_schedules`, plus read-only lookups. Each takes an `action` enum (an enum isn't a union) [L/define "Consolidate related operations"]. 82 actions fit in about 12-16 tools, under 20 strict tools.
2. Make every property required; use documented sentinels (`""` for "no text", `0` for "no duration") instead of optional or nullable fields. Required + nullable is the documented way to avoid lost values, but each nullable property counts toward the 16-union limit on 5.5 [L/so-earlier "Property ordering"; L/so-trouble "A value is made up or missing"]. With sentinels, optional = 0 and union = 0.
3. Flat objects only; no nested optional objects, no arrays of objects with optional fields [L/so-trouble "The schema is too complex"].
4. If still too complex: mark only the action tools strict and keep lookups non-strict, or split across requests [L/so-trouble]. Validate with zod either way.
5. Keep enum lists short and the tool set frozen so the grammar compiles once per day.
6. Don't add a JSON output format to agent turns: its optional/union counts add to the tools' (limits are per request), and on Haiku 5.5 a JSON format plus own tools with thinking off can skip needed tool calls [L/so-earlier; S/migration Haiku 5.5 "Behavioral shifts"]. The final reply is plain text.
7. Keep JSON outputs (`output_config.format`) for single-shot jobs like moderation verdicts; check `stop_reason` before parsing and read the last `text` block [L/so-trouble].

---

## 7. Streaming to Discord, eager input streaming, input validation

### Streaming text with roughly one edit per second

- Stream every agent request: `client.beta.messages.stream(params, {timeout, signal})` returns a `BetaMessageStream`; events `text(delta, snapshot)`, `thinking(delta, snapshot)`, `citation`, `inputJson(partial, snapshot)`, `contentBlock`, `message`, `finalMessage`, `error`, `abort`, `end`; methods `finalMessage()`, `finalText()`, `abort()` [SDK/stream `MessageStreamEvents`; S/ts-streaming].
- `DiscordStreamer` in the recipe file buffers deltas and flushes at most once per `everyMs` (1,000 ms), edits only changed chunks, splits at 1,900 characters on a newline, chains edits so they never overlap, and shows progress notes as a `-#` subtext line until real text arrives. Discord-side facts (not from the Claude docs; check discord.js): a bot message holds at most 2,000 characters; discord.js queues 429s; a typing indicator lasts about 10 s, so call `channel.sendTyping()` while waiting for the first text.
- Expect silence before the first text: thinking runs first and `display: "omitted"` streams no thinking text [L/thinking-cfg "Display values"; SKILL "Thinking display"]. On Opus/Sonnet 5.5, `display: "updates"` streams progress notes as `thinking_delta` before each tool call: render a non-empty thinking block as a status line, nothing for an empty one, zero-or-more per response [S/migration Fable 5.1 addition 3; L/progress].
- Show tool activity yourself ("Timing out @x...") when a `tool_use` block starts (`contentBlock` / `streamEvent`), but act only after `finalMessage()` and `stop_reason === "tool_use"` [L/strict warning: run calls only if the stream ends with `message_stop` and `tool_use`; L/stream-refusals "Tool calls"].
- Refusals can arrive after text is on screen: the stream ends normally with `stop_reason: "refusal"` and `stop_details` on `message_delta`; replace the partial text and drop the declined turn [L/stream-refusals]. With server-side fallback, a pre-output refusal makes `message_start` name the fallback model; a mid-stream one keeps the partial, closes it with a `fallback` block and continues [L/ssf-resp; S/migration Fable 5.1 "Echoing fallback turns back"].
- Cancel with `stream.abort()` or an `AbortSignal` in request options; it rejects with `APIUserAbortError` [SDK/stream `abort()`; SDK/errors].
- Use `finalMessage()` for the complete message; don't rebuild it from events [S/ts-streaming "Best Practices"].
- Web citations: collect with `stream.on("citation")` or from the final `text` blocks; print sources as `<url>` links under the answer (angle brackets stop Discord previews; a Discord detail).

### `eager_input_streaming`

- What it does: by default the API buffers and validates each tool parameter before streaming it; `eager_input_streaming: true` on a tool streams fragments as generated, but the API then doesn't validate or coerce them, so partial JSON can be cut off at `max_tokens` or be invalid [S/concepts "Eager input streaming"; L/fgts].
- Default rule: set it on every user-defined tool in streaming requests; never on server tools (not a valid field), never on non-streaming requests (ignored); don't send the legacy `fine-grained-tool-streaming-2025-05-14` header (400 next to computer/browser toolsets) [SKILL "Defaults"; S/concepts; L/fgts]. Typed in 1.20 as `BetaTool.eager_input_streaming?: boolean | null` [SDK/beta-messages L7638].
- Then the client owns validation:
  1. Validate each parsed input against its schema (zod `safeParse`) before running; the SDK's tolerant partial-JSON parser can return a silently truncated object instead of throwing [S/concepts steps 1, 4].
  2. `tool_use` with `stop_reason: "max_tokens"`: don't run it; `refusal` can also cut a call: never run that turn's tools [S/concepts step 2].
  3. JSON the SDK can't parse at all rejects `finalMessage()` (or the `for await` loop) with a plain `AnthropicError`; catch only that, rethrow `APIError`s, re-issue the request, cap retries; there's no `tool_use_id` to answer in that case [S/concepts step 3; S/ts-tool-use; SDK/stream].
  4. When you hold the block and validation fails: `tool_result` with `is_error: true` and `{"INVALID_JSON": "<raw>"}` built with `JSON.stringify` [L/fgts "Handling invalid JSON"].
- Strict plus eager on 5.5 models: the docs' notes about how strict inputs stream with eager on (still checked, can arrive at once at the end) are written for models later than Claude 5.5 [L/so-earlier "Sections for later models only"; S/concepts]. For 5.5, treat eager inputs as unvalidated. Inference (not stated in the docs; verify): strict decoding follows the compiled grammar, so a strict tool's streamed JSON should be well-formed except when cut off; a non-strict tool with a long free-text parameter can lose text at an unescaped quote without failing validation. So: make posting tools (send/announce/embed text) strict, or leave eager off on non-strict tools whose text is posted verbatim.
- ZARU's action inputs are short (IDs, minutes, reasons), so eager streaming mostly matters for long message bodies; validation is required anyway.

---

## 8. Cost estimates for a typical agent turn

Assumptions (estimates, not measurements): tools + system prefix 7,000 tokens (about 15 tool definitions, the 286-token tool-use system prompt, web tool definitions, a 3,000-token system prompt); per-turn new input 1,500 tokens (context, recent chat excerpt, question); low/medium effort; output includes thinking. Prices from [L/pricing]; formula `input x in + output x out + cache writes x write + cache reads x read`, plus $0.01 per search. Real numbers must come from the ledger's logged `in / cacheRead / cacheWrite / out`.

| Scenario | Opus 5.5 | Sonnet 5.5 | Haiku 5.5 |
|---|---|---|---|
| S1 answer, 1 request, warm prefix (read 7,000; write 1,500; out 400) | $0.0169 | $0.0084 | $0.0005 |
| S1 with cold prefix (write 8,500; out 400) | $0.0505 | $0.0253 | $0.0013 |
| S2 moderator action, 3 requests (lookup, act, reply), warm (read 24,700; write 2,800; out 1,000) | $0.0389 | $0.0195 | $0.0011 |
| S2 with cold prefix | $0.0725 | $0.0363 | $0.0019 |
| S2 with no caching at all (input 27,500; out 1,000) | $0.1300 | $0.0650 | $0.0032 |
| S3 web answer, 2 searches, warm (read 22,000; write 11,500; out 800; 2 searches) | $0.0979 | $0.0590 | $0.0221 |
| S4 question about a 1920x1080 screenshot (+2,691 image tokens written), warm | $0.0304 | $0.0152 | $0.0008 |
| Each extra 1,000 output (thinking) tokens | +$0.020 | +$0.010 | +$0.0005 |

What the $5/day ceiling buys at those rates (whole budget, before AI_MODERATION_SHARE): S2 warm about 128 turns on Opus, 256 on Sonnet, 4,500 on Haiku; S3 about 51 / 84 / 226. On Haiku the $0.01 search fee is about 90% of a web answer, so `max_uses` matters more than tokens there. Caching cuts S2 by about 3x [S/cost 2.1: "the largest single lever"]. Effort is the next lever: at medium or higher, thinking can add several thousand output tokens per request [S/cost 2.6; L/effort].

Ledger gaps to close (the current `costUsd`/`callCostUsd` in `apps/bot/src/lib/claude.ts`):
- Add $0.01 x `usage.server_tool_use.web_search_requests` [L/pricing].
- Price `cache_creation.ephemeral_1h_input_tokens` at the 1h rate (2x input), not the 5m rate, if 1h TTL is used; server tools add 5m writes on their own [L/pricing; L/tool-caching].
- Haiku 5.5 prompts over 100,000 tokens (cache reads and writes included) use the $0.50 / $2.50 card, per request [L/pricing "Long context pricing"].
- `compaction` iteration entries are billed but excluded from top-level usage, if compaction is ever used [SDK/beta-messages `BetaUsage.iterations` doc].
- Charge every response in the loop (refusals mid-stream and truncations are billed) [L/refusal-pricing].
- `responseCostUsd()` in the recipe file shows the per-response formula; combine it with the existing per-iteration pricing for fallbacks.

---

## 9. Other features available on these models (optional)

- Task budgets (beta `task-budgets-2026-03-13`, `output_config.task_budget {type: "tokens", total >= 20000}`): advisory pacing for a whole loop, on Opus 5.5, Sonnet 5.5 and Haiku 5.5 [SKILL "Task Budgets"]. Keep the hard caps (steps, dollars) anyway.
- Per-message effort (beta `mid-conversation-output-config-2026-07-01`): change effort for later turns without a cache reset, adaptive thinking only [S/caching; L/effort].
- Turn-scoped reminders (`clear_at: "next_user_message"`, beta `mid-conversation-system-clear-at-2026-08-21`): never delete earlier copies; on Sonnet 5.5 don't send after every tool result [S/caching].
- Server-side compaction (beta `compact-2026-01-12`) or simple client-side compaction (replace the whole history with one summary message) for long channel conversations; keep-tail and background compaction break preserved thinking [S/migration Fable 5.1 BC3 table].
- Tool search with `defer_loading` (regex / BM25, `tool_search_tool_*_20251119`) pays once schemas pass about 10K tokens; it doesn't lift 5.5's strict limits [S/cost 2.2; L/tool-search].
- Message threads (beta): smaller requests in long loops; not with compaction; fallback can be skipped on a thread [SKILL "Message Threads"; L/ssf].

---

## 10. Open points to test before relying on them

1. Sonnet 5.5 with `fallbacks: "default"` and a `role: "system"` message in history: does the API skip the Sonnet 5 fallback or reject? The recipe avoids the case by putting context in the user turn.
2. Whether the 20-strict-tool limit counts deferred strict tools (the grammar is built from the full list, so assume yes).
3. Strict + `eager_input_streaming` behaviour on 5.5 models (section 7 inference).
4. Actual cache hit rates per route with ZARU's traffic gaps (decide 5m vs 1h TTL from start-to-start gaps).
5. Haiku 5.5 thinking blocks across a restart: fine as long as the same account replays them; verify persistence keeps empty-text thinking blocks with signatures.
