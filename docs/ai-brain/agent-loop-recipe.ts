// Reference recipe for ZARU's tool-use agent loop on @anthropic-ai/sdk 1.20.0 (client.beta.messages).
// Research artifact: type-checked against the installed SDK typings, not wired into the bot.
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

const client = new Anthropic({ maxRetries: 2 }); // reads ANTHROPIC_API_KEY

// ------------------------------------------------------------------ client tools
type ToolCtx = { guildId: string; askerId: string; askerRank: Rank };
type ClientTool = {
  def: Anthropic.Beta.BetaTool; // what the API sees (frozen for the life of a conversation)
  input: z.ZodTypeAny; // what the bot checks before running, strict or not
  sideEffects: boolean; // run one at a time, in order; read-only tools run in parallel
  minRank: Rank; // enforced HERE, never left to the model
  run: (input: any, ctx: ToolCtx) => Promise<string | Array<BetaTextBlockParam>>;
};

// enum values can come back with different capitalisation on Claude 5.5 models: compare case-insensitively
const lowerEnum = <T extends [string, ...string[]]>(values: T) =>
  z.preprocess((v) => (typeof v === "string" ? v.toLowerCase() : v), z.enum(values));

const timeoutMember: ClientTool = {
  def: {
    name: "timeout_member",
    description:
      "Time out (mute) one member for some minutes. Call it when a moderator or the owner asks to mute, timeout or silence someone. Never call it on your own initiative.",
    strict: true, // all params required, additionalProperties false: 0 optional, 0 union params
    eager_input_streaming: true, // streaming request + client tool (skill default); input is then unvalidated server-side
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

const lookupMember: ClientTool = {
  def: {
    name: "lookup_member",
    description: "Find a member and return their ID, roles, join date and recent warnings. Call it before acting on a member you can't identify exactly.",
    // not strict: read-only, cheap to get wrong, keeps the strict budget (20 tools / 24 optional / 16 union) for actions
    input_schema: {
      type: "object",
      properties: { query: { type: "string", description: "Mention, ID or (part of) a username" }, detail: { type: "string", enum: ["brief", "full"] } },
      required: ["query", "detail"],
      additionalProperties: false,
    },
  },
  input: z.object({ query: z.string().min(1), detail: lowerEnum(["brief", "full"]) }),
  sideEffects: false,
  minRank: "member",
  run: async (i: { query: string }) => `member ${i.query}: id 123, roles [Member], joined 2026-01-02, warnings 0`,
};

const registry = new Map<string, ClientTool>([timeoutMember, lookupMember].map((t) => [t.def.name, t]));

// server tools: run on Anthropic's side, results come back in the same response; no strict, no eager_input_streaming
const SERVER_TOOLS: BetaToolUnion[] = [
  { type: "web_search_20260318", name: "web_search", max_uses: 3 },
  {
    type: "web_fetch_20260318",
    name: "web_fetch",
    max_uses: 2,
    max_content_tokens: 6_000,
    citations: { enabled: true },
    // Discord messages read through client tools are attacker-controlled: don't let their links become fetchable
    url_sources: { client_tool_results: { type: "none" } },
  },
];

// deterministic order (sorted by name) so the cached prefix is byte-identical on every request
const TOOLS: BetaToolUnion[] = [...[...registry.values()].map((t) => t.def).sort((a, b) => a.name.localeCompare(b.name)), ...SERVER_TOOLS];

// ------------------------------------------------------------------ request
type Route = { model: string; effort: Effort; maxTokens: number };
const offersServerFallback = (model: string) => /^claude-(opus-5-5|sonnet-5-5)$/.test(model); // Haiku 5.5: none
const offersProgressUpdates = (model: string) => /^claude-(opus-5-5|sonnet-5-5)$/.test(model); // not listed for Haiku 5.5

function buildParams(route: Route, system: BetaTextBlockParam[], messages: BetaMessageParam[], container?: string) {
  const fallbacks = offersServerFallback(route.model);
  const updates = offersProgressUpdates(route.model);
  const betas: Anthropic.Beta.AnthropicBeta[] = [];
  if (fallbacks) betas.push("server-side-fallback-2026-07-01");
  if (updates) betas.push("thinking-display-updates-2026-08-18");
  return {
    model: route.model,
    max_tokens: route.maxTokens, // covers thinking + text; streamed, so no SDK 21,333 cap
    system, // frozen; last block carries the explicit cache breakpoint
    tools: TOOLS,
    tool_choice: { type: "auto" as const }, // any/tool = 400 on Opus 5.5 and Sonnet 5.5
    messages,
    cache_control: { type: "ephemeral" as const }, // automatic breakpoint for the growing tail
    output_config: { effort: route.effort }, // pinned per route: changing it mid-conversation breaks the cache
    ...(updates ? { thinking: { type: "adaptive" as const, display: "updates" as const } } : {}), // Haiku: omit = adaptive
    ...(fallbacks ? { fallbacks: "default" as const } : {}),
    ...(container ? { container } : {}), // web tools' dynamic filtering runs in a container: keep reusing its id
    ...(betas.length ? { betas } : {}),
  } satisfies Anthropic.Beta.Messages.MessageCreateParams;
}

// ------------------------------------------------------------------ echoing a turn back
const KEEP_BEFORE_FALLBACK = new Set<string>(["text", "web_search_tool_result", "web_fetch_tool_result", "code_execution_tool_result", "bash_code_execution_tool_result", "text_editor_code_execution_tool_result", "fallback"]);

/**
 * The assistant content to send back: unchanged (thinking blocks with signatures, encrypted search results,
 * fallback blocks...), except that after a mid-output fallback the blocks before the last `fallback` block that the
 * docs say to omit (thinking, redacted_thinking, tool_use, unpaired server_tool_use, unknown internal types) go.
 */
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

// ------------------------------------------------------------------ tools
async function runOne(call: BetaToolUseBlock, ctx: ToolCtx): Promise<BetaToolResultBlockParam> {
  const fail = (content: string | BetaTextBlockParam[]): BetaToolResultBlockParam => ({ type: "tool_result", tool_use_id: call.id, is_error: true, content });
  const tool = registry.get(call.name) ?? [...registry.values()].find((t) => t.def.name.toLowerCase() === call.name.toLowerCase());
  if (!tool) return fail(`Unknown tool "${call.name}". Tools: ${[...registry.keys()].join(", ")}`);
  const parsed = tool.input.safeParse(call.input);
  if (!parsed.success) {
    return fail([
      { type: "text", text: JSON.stringify({ INVALID_JSON: JSON.stringify(call.input) }) },
      { type: "text", text: parsed.error.issues.map((i) => `${i.path.join(".") || "input"}: ${i.message}`).join("; ") },
    ]);
  }
  if (RANK[ctx.askerRank] < RANK[tool.minRank]) return fail(`Not allowed: ${call.name} needs ${tool.minRank} or higher; the asker is ${ctx.askerRank}.`);
  try {
    return { type: "tool_result", tool_use_id: call.id, content: await tool.run(parsed.data, ctx) };
  } catch (err) {
    return fail(`Failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** one tool_result per tool_use, all in ONE user message, in call order, with no text before them */
async function runTools(calls: BetaToolUseBlock[], ctx: ToolCtx): Promise<BetaToolResultBlockParam[]> {
  const done = new Map<string, BetaToolResultBlockParam>();
  const writes = calls.filter((c) => registry.get(c.name)?.sideEffects !== false);
  await Promise.all(calls.filter((c) => !writes.includes(c)).map(async (c) => done.set(c.id, await runOne(c, ctx))));
  for (const c of writes) done.set(c.id, await runOne(c, ctx)); // side effects: sequential, in order
  return calls.map((c) => done.get(c.id)!);
}

// ------------------------------------------------------------------ the loop
export type TurnUi = { text(delta: string): void; progress(note: string): void; replace(text: string): Promise<void> };
export type TurnResult =
  | { kind: "answer"; text: string; truncated: boolean }
  | { kind: "refusal"; category: string | null }
  | { kind: "failed"; why: string };

const MAX_STEPS = 12; // model requests per user turn
const MAX_PAUSES = 3; // pause_turn resumes per user turn
const MAX_STREAM_RETRIES = 2; // consecutive unparseable-tool-JSON / dropped-stream retries

export async function runAgentTurn(opts: {
  route: Route;
  system: BetaTextBlockParam[]; // frozen for the conversation
  history: BetaMessageParam[]; // append-only, persisted per conversation
  user: BetaContentBlockParam[]; // images first, then the text
  context: string; // asker identity/rank, channel, time: operator channel (see design notes for Sonnet 5.5)
  ctx: ToolCtx;
  ui: TurnUi;
  signal?: AbortSignal;
  /** SpendLedger hooks: checked before EVERY request of the loop, charged after every response */
  canSpend: () => boolean;
  charge: (msg: BetaMessage) => void;
}): Promise<TurnResult> {
  const { history } = opts;
  const turnStart = history.length;
  // Per-turn context goes after the cached prefix. As a role:"system" message it carries operator authority; but Claude
  // Sonnet 5.5's only server-side fallback (Claude Sonnet 5) can't take system messages, so there it rides in the user turn.
  if (opts.route.model === "claude-sonnet-5-5") {
    history.push({ role: "user", content: [{ type: "text", text: `<context>\n${opts.context}\n</context>` }, ...opts.user] });
  } else {
    history.push({ role: "user", content: opts.user });
    history.push({ role: "system", content: opts.context }); // must follow a user message; next is the assistant turn
  }
  let container: string | undefined;
  let pauses = 0;
  let retries = 0;

  for (let step = 0; step < MAX_STEPS; step++) {
    if (!opts.canSpend()) {
      history.length = turnStart; // the turn is unfinished: don't leave a dangling tool round behind
      return { kind: "failed", why: "daily AI budget reached" };
    }
    const stream = client.beta.messages.stream(buildParams(opts.route, opts.system, history, container), { timeout: 180_000, signal: opts.signal });
    stream.on("text", (delta) => opts.ui.text(delta));
    stream.on("thinking", (_delta, snapshot) => {
      if (snapshot) opts.ui.progress(snapshot); // non-empty only with display "updates"/"summarized"
    });

    let msg: BetaMessage;
    try {
      msg = await stream.finalMessage(); // rejects with AnthropicError when a tool input is unparseable
      retries = 0;
    } catch (err) {
      if (err instanceof Anthropic.APIError || ++retries > MAX_STREAM_RETRIES) throw err; // API errors (incl. abort) are not retried here
      step--; // re-issue the same request: the broken turn was never appended
      continue;
    }

    opts.charge(msg); // every response costs, refusals and truncations included
    if (msg.container?.id) container = msg.container.id;
    const content = echoable(msg.content);
    const calls = content.filter((b): b is BetaToolUseBlock => b.type === "tool_use");

    switch (msg.stop_reason) {
      case "tool_use": {
        if (!calls.length) {
          history.length = turnStart; // tool_use always carries a client call; anything else is unexpected
          return { kind: "failed", why: "tool_use without a client tool call" };
        }
        history.push({ role: "assistant", content });
        // a server tool called in the same group as a client tool is still pending: send ONLY tool_result blocks
        history.push({ role: "user", content: await runTools(calls, opts.ctx) });
        continue;
      }
      case "pause_turn": {
        if (++pauses > MAX_PAUSES) return { kind: "failed", why: "the web search kept pausing" };
        history.push({ role: "assistant", content }); // unchanged; no "continue" text
        continue;
      }
      case "end_turn":
      case "stop_sequence": {
        history.push({ role: "assistant", content }); // after a fallback this may still hold an un-run call: never run it
        return { kind: "answer", text: textOf(content), truncated: false };
      }
      case "max_tokens":
      case "model_context_window_exceeded": {
        if (calls.length) {
          history.length = turnStart; // a cut-off call parses as a valid partial object: never run it
          return { kind: "failed", why: `cut off by ${msg.stop_reason} while writing a tool call` };
        }
        history.push({ role: "assistant", content });
        return { kind: "answer", text: textOf(content), truncated: true };
      }
      case "refusal": {
        history.length = turnStart; // a declined turn left in history keeps triggering refusals
        await opts.ui.replace("I can't help with that one.");
        return { kind: "refusal", category: msg.stop_details?.category ?? null };
      }
      default: {
        // "compaction" (only with pause_after_compaction), "schema_enforcement_failed" (Claude 5.6+), future values
        history.length = turnStart;
        return { kind: "failed", why: `stopped: ${String(msg.stop_reason)}` };
      }
    }
  }
  return { kind: "failed", why: "too many steps" };
}

function textOf(content: BetaContentBlockParam[]): string {
  return content
    .filter((b): b is BetaTextBlockParam => b.type === "text")
    .map((b) => b.text)
    .join("")
    .trim();
}

// ------------------------------------------------------------------ Discord: ~1 edit per second
type EditableMessage = { edit(content: string): Promise<unknown> };
type SendableChannel = { send(content: string): Promise<EditableMessage> };

export class DiscordStreamer implements TurnUi {
  private buffer = "";
  private status = "";
  private sent: Array<{ msg: EditableMessage; shown: string }> = [];
  private timer: ReturnType<typeof setTimeout> | null = null;
  private chain: Promise<void> = Promise.resolve();
  constructor(private readonly channel: SendableChannel, private readonly everyMs = 1_000, private readonly max = 1_900) {}

  text(delta: string) {
    this.buffer += delta;
    this.status = "";
    this.schedule();
  }
  progress(note: string) {
    this.status = note.slice(-200);
    this.schedule();
  }
  async replace(text: string) {
    this.buffer = text;
    this.status = "";
    await this.flush();
  }
  /** call after the turn: a last edit with the final text */
  flush(): Promise<void> {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.chain = this.chain.then(() => this.render()).catch(() => undefined);
    return this.chain;
  }
  private schedule() {
    this.timer ??= setTimeout(() => void this.flush(), this.everyMs);
  }
  private async render() {
    const body = this.buffer || (this.status ? `-# ${this.status}` : "");
    const parts = chunk(body, this.max);
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i]!;
      const have = this.sent[i];
      if (!have) this.sent.push({ msg: await this.channel.send(part), shown: part });
      else if (have.shown !== part) {
        await have.msg.edit(part);
        have.shown = part;
      }
    }
  }
}

/** Discord caps a message at 2,000 characters: split at a newline, else hard */
export function chunk(text: string, max: number): string[] {
  const out: string[] = [];
  let rest = text;
  while (rest.length > max) {
    const cut = rest.lastIndexOf("\n", max) > max / 2 ? rest.lastIndexOf("\n", max) : max;
    out.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\n/, "");
  }
  if (rest) out.push(rest);
  return out;
}

// ------------------------------------------------------------------ cost of one response (add to callCostUsd)
type Card = { input: number; output: number; write5m: number; write1h: number; read: number };
const CARDS: Record<string, Card> = {
  "claude-opus-5-5": { input: 4, output: 20, write5m: 5, write1h: 8, read: 0.2 },
  "claude-sonnet-5-5": { input: 2, output: 10, write5m: 2.5, write1h: 4, read: 0.1 },
  "claude-haiku-5-5": { input: 0.1, output: 0.5, write5m: 0.125, write1h: 0.2, read: 0.01 },
  "claude-haiku-5-5>100k": { input: 0.5, output: 2.5, write5m: 0.625, write1h: 1, read: 0.05 },
};

export function responseCostUsd(model: string, u: Anthropic.Beta.BetaUsage): number {
  const prompt = u.input_tokens + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0);
  const card = CARDS[model === "claude-haiku-5-5" && prompt > 100_000 ? "claude-haiku-5-5>100k" : model] ?? CARDS["claude-opus-5-5"]!;
  const w1h = u.cache_creation?.ephemeral_1h_input_tokens ?? 0;
  const w5m = (u.cache_creation_input_tokens ?? 0) - w1h;
  const searches = u.server_tool_use?.web_search_requests ?? 0;
  return (u.input_tokens * card.input + u.output_tokens * card.output + w5m * card.write5m + w1h * card.write1h + (u.cache_read_input_tokens ?? 0) * card.read) / 1e6 + searches * 0.01;
}

// ------------------------------------------------------------------ images (vision): base64 from bytes the bot downloaded
export function imageBlock(bytes: Buffer, mediaType: "image/jpeg" | "image/png" | "image/gif" | "image/webp"): BetaContentBlockParam {
  return { type: "image", source: { type: "base64", media_type: mediaType, data: bytes.toString("base64") } };
}

// ------------------------------------------------------------------ cache pre-warm at startup (non-streaming; max_tokens 0)
export async function prewarm(route: Route, system: BetaTextBlockParam[]) {
  const params = buildParams(route, system, [{ role: "user", content: "warmup" }]);
  const { cache_control: _auto, ...rest } = params; // no automatic breakpoint: it would key on the placeholder
  return client.beta.messages.create({ ...rest, max_tokens: 0 });
}
