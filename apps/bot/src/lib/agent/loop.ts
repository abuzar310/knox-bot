// One turn of the AI brain (design.md §1.4): ask Claude, run the tools it calls, give the results back, until it
// answers. Code decides everything that matters here: what may run now and what waits for the asker's card, when the
// turn has read other people's words (taint), when the answer may not be shown to the whole channel (sensitive), which
// ids and links the turn really saw, and when it has gone on long enough. Never throws for anything the model or the
// API does; a turn that ends any other way than with an answer queues nothing.
import type Anthropic from "@anthropic-ai/sdk";
import type { GuildBasedChannel } from "discord.js";
import { logger } from "../../logger.js";
import { ClaudeError, answerText, claudeOnlyBusy, claudePausedUntil, claudeToolRequest, type ClaudeToolResponse, type Spent, type ToolJob } from "../claude.js";
import { logLine } from "../../modules/moderation/lib/modlog.js";
import { aiReadSlot } from "./batch.js";
import { noteRefusedAnswer } from "./caps.js";
import { ALREADY_CHANGING, CANCELLED_CARD, CHANGE_CARD, NEW_MESSAGE, PRESS_CANCEL, cancelCard, cardIdOf, changedInstruction, gone, newPlanId, seenOn, stepsAsCalls, waitingCard, wasSensitive, type ChangeCardInput } from "./change-card.js";
import { SET_LANGUAGE, isEnglishSentence, otherLanguage } from "./context/language.js";
import { ToolRefusal, type Candidate } from "./errors.js";
import { AGENT_EXTRA_LIMITS, agentCaps } from "./flags.js";
import { audienceCovers } from "./gate.js";
import { checkAnswer, citedSources, collectUrls, rememberUrls, type Source } from "./output.js";
import { jsonRoundTripProblems } from "./registry.js";
import { agentRuntime } from "./runtime.js";
import { cleanText, cut, oneLine, stripTrustedTags, untrustedBlock } from "./sanitize.js";
import { createdRegistry, executeStep, makeToolContext, prepareCall } from "./step.js";
import type {
  AgentMode,
  AnyAgentTool,
  ApiFlags,
  ExecutedStep,
  ImageInput,
  JsonValue,
  PlannedStep,
  PlanRecord,
  Prepared,
  QueueReason,
  ToolContext,
  ToolGroup,
  ToolOutcome,
  TurnResult,
  TurnSpec,
  TurnStatus,
  TurnUsage,
  UntrustedText,
} from "./types.js";
import { checkPlanVelocity } from "./velocity.js";

type Message = Anthropic.Beta.BetaMessage;
type Block = Anthropic.Beta.BetaContentBlock;
type BlockParam = Anthropic.Beta.BetaContentBlockParam;
type ToolUse = Anthropic.Beta.BetaToolUseBlock;
type ToolResult = Anthropic.Beta.BetaToolResultBlockParam;
type ResultPart = Anthropic.Beta.BetaTextBlockParam | Anthropic.Beta.BetaImageBlockParam;

const TOO_LONG = "That took too long, so I stopped. Ask me again, or for a smaller part of it.";
const API_LIMIT = "I hit an API limit; ask again.";
const WENT_WRONG = "Something went wrong on my side. Ask me again.";
const REFUSED = "I can't help with that one.";
const TOO_MUCH_READ = "too much read already: answer with what you have, and say what you couldn't check";
const TOO_MANY_STEPS = "too many steps; ask for fewer at a time";
/** most taint sources a card can name */
const MAX_SOURCES = 10;
/** the most text one tool result gives the model */
const RESULT_TEXT_MAX = 24_000;
/** the old steps of a card that is being changed, some with a long text */
const OLD_STEPS_MAX = 16_000;
/** untrusted text that people posted in a channel */
const WRITTEN = new Set<UntrustedText["source"]>(["message", "search", "attachment", "embed", "forum_post"]);
/** how long a stopped request may take to say what it had cost */
const SETTLE_MS = 1_000;
/** what a picture is counted as, in tokens */
const IMAGE_TOKENS = 1_600;

// ───────────────────────────────────────────────────────────── reading Claude's answer

const KEEP_BEFORE_FALLBACK = new Set<string>([
  "text",
  "web_search_tool_result",
  "web_fetch_tool_result",
  "code_execution_tool_result",
  "bash_code_execution_tool_result",
  "text_editor_code_execution_tool_result",
  "fallback",
]);

/**
 * The assistant content as it goes back to the API: unchanged, except that after a server-side fallback the blocks of
 * the model that declined (its thinking, its calls) are left out, as the API asks.
 */
export function echoable(content: readonly Block[]): BlockParam[] {
  const boundary = content.map((b) => b.type as string).lastIndexOf("fallback");
  if (boundary < 0) return content as unknown as BlockParam[];
  const answered = new Set(content.flatMap((b) => ("tool_use_id" in b ? [b.tool_use_id] : [])));
  return content.filter((b, i) => {
    if (i >= boundary) return true;
    if (b.type === "server_tool_use") return answered.has(b.id);
    return KEEP_BEFORE_FALLBACK.has(b.type);
  }) as unknown as BlockParam[];
}

/** names and numbers: what a sentence says, whatever language stands around them */
const factsIn = (sentence: string) => (sentence.replace(/^\P{L}*\p{L}+/u, "").match(/\p{Lu}[\p{L}\p{N}-]{2,}|\d[\d,.]*\d|\d{2,}/gu) ?? []).map((fact) => fact.toLowerCase());

/**
 * Sometimes a sentence of ZARU's own is followed at once by the page's sentence it was made from, as a cited block of its
 * own. It begins right behind the last letter, and its names and numbers were all just said.
 */
export function isPageEcho(said: string, block: { text: string; citations?: readonly unknown[] | null }): boolean {
  if (!block.citations?.length || block.text.length < 50 || !/[\p{L}\p{N}.!?।)%]$/u.test(said) || !/^\p{Lu}/u.test(block.text)) return false;
  const facts = factsIn(block.text);
  const paragraph = said.slice(said.lastIndexOf("\n") + 1).toLowerCase();
  return facts.length >= 2 && facts.filter((fact) => paragraph.includes(fact)).length >= facts.length * 0.7;
}

/** the words of one message, joined as they were while it streamed, without what the pages say a second time */
function textOf(content: readonly Block[]): string {
  const said = answerText();
  let text = "";
  for (const block of content) {
    said.block(block.type);
    if (block.type !== "text") continue;
    if (!isPageEcho(text, block)) text = said.add(block.text);
    // the echo often holds the full stop that the sentence before it was still missing
    else if (/[\p{L}\p{N})%]$/u.test(text)) text = said.add(".");
  }
  return text;
}

const WRITTEN_CALL = /(?:<(?:antml:)?function_calls>\s*)?<(?:antml:)?invoke name="([\w-]+)"\s*>[\s\S]*?(?:<\/(?:antml:)?invoke>(?:\s*<\/(?:antml:)?function_calls>)?|$)/g;

/** without a call of ZARU's own tools that Claude wrote out as text instead of making it: it did nothing, and nobody should read it */
export function withoutWrittenCalls(text: string, names: readonly string[]): string {
  if (!text.includes("invoke name=")) return text;
  return text.replace(WRITTEN_CALL, (all, name: string) => (names.includes(name) ? "" : all)).trim();
}

/** the names of ZARU's own tools as plain words: "`staff_list`" means nothing to who reads the answer. Code and links stay as they are */
export function plainToolNames(text: string, names: readonly string[]): string {
  const own = names.filter((name) => name.includes("_") && text.includes(name));
  if (!own.length) return text;
  const name = new RegExp(`(?<![\\w/.@#-])(\`?)(${own.join("|")})\\1(?![\\w/(=-])`, "g");
  return text
    .split(/(```[\s\S]*?(?:```|$))/)
    .map((part) => (part.startsWith("```") ? part : part.replace(name, (_all, _tick, found: string) => found.replaceAll("_", " "))))
    .join("");
}

function hostName(url: string): string {
  try {
    return oneLine(new URL(url).hostname.replace(/^www\./, ""), 80);
  } catch {
    return "";
  }
}

// ───────────────────────────────────────────────────────────── words for people

const GROUP_STATUS: Record<ToolGroup, string> = {
  lookup: "🔎 Looking things up…",
  knowledge: "🔎 Looking things up…",
  channels: "🛠️ Working on channels…",
  threads: "🛠️ Working on threads…",
  roles: "🛠️ Working on roles…",
  members: "👤 Working on members…",
  moderation: "🛡️ Moderating…",
  voice: "🔊 Working in voice…",
  messages: "💬 Working on messages…",
  events: "📅 Working on events…",
  server: "🛠️ Working on the server…",
  security: "🛡️ Working on security…",
  automod: "🛡️ Working on AutoMod…",
  expressions: "🛠️ Working on emojis and stickers…",
  invites: "🛠️ Working on invites…",
  webhooks: "🛠️ Working on webhooks…",
  zaru: "⚙️ Working on my settings…",
  undo: "↩️ Undoing…",
};

/** "messages by <@1> in <#2>": what the card shows as the reason a tainted turn needs a tap; ids only, never the text */
export function taintSourceOf(u: UntrustedText): string {
  const by = u.authorId ? ` by <@${u.authorId}>` : "";
  const where = u.channelId ? ` in <#${u.channelId}>` : "";
  switch (u.source) {
    case "message":
    case "search":
      return `messages${by}${where}`;
    case "names":
      return "names people chose";
    case "audit_reason":
      return "reasons in the audit log";
    case "ban_reason":
      return "ban reasons";
    case "case":
      return "notes on moderation cases";
    case "fact":
      return `a saved server fact${by}`;
    case "memory":
      return "a saved note";
    case "faq":
      return `a FAQ entry${by}`;
    case "zaru_answer":
      return "an earlier answer of mine";
    case "web": {
      const host = u.url ? hostName(u.url) : "";
      return host ? `a web page (${host})` : "a web page";
    }
    case "attachment":
      return `a file${by}${where}`;
    case "embed":
      return `an embed${by}${where}`;
    case "forum_post":
      return `a forum post${by}${where}`;
    case "other":
      return `text other people wrote${where}`;
  }
}

/** edit distance, for "did you mean" */
function distance(a: string, b: string): number {
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) next[j] = Math.min(row[j]! + 1, next[j - 1]! + 1, row[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    row = next;
  }
  return row[b.length]!;
}

function closestNames(name: string, names: readonly string[]): string[] {
  const wanted = name.toLowerCase().slice(0, 64);
  const words = new Set(wanted.split(/[_\W]+/).filter((w) => w.length > 2));
  const score = (candidate: string) => distance(wanted, candidate) - 4 * candidate.split("_").filter((w) => words.has(w)).length;
  return [...names].sort((a, b) => score(a) - score(b) || (a < b ? -1 : 1)).slice(0, 3);
}

// ───────────────────────────────────────────────────────────── the turn

type Ending = {
  status: TurnStatus;
  text: string;
  /** "it took too long": why nothing was queued, when steps were waiting */
  because?: string;
  why?: string;
  sources?: Source[];
  plan?: PlanRecord | null;
};

/** one turn; `job` picks the model and the part of the budget, and is the turn's mode when left out; `request` and `now` are replaced in tests */
export async function runTurn(spec: TurnSpec, deps: { job?: ToolJob; request?: typeof claudeToolRequest; now?: () => number } = {}): Promise<TurnResult> {
  const job = deps.job ?? spec.toolset.mode;
  // a stronger model for a member's answer, never more tools
  if (job === "deep" && spec.toolset.mode !== "answer") throw new Error("the job deep runs with the members' tools only");
  const turn = new Turn(spec, job, deps.request ?? claudeToolRequest, deps.now ?? Date.now);
  return turn.run();
}

/** `earlier` changes the powers of a role that `later` gives to a person or takes from one: by the time that runs, its card would no longer be true */
function changesPowersOf(earlier: Prepared, later: Prepared): boolean {
  if (!earlier.effect?.lowers && !earlier.effect?.grants) return false;
  const onPerson = (step: Prepared) => step.targets.some((target) => target.kind === "member" || target.kind === "user");
  if (onPerson(earlier) || !onPerson(later)) return false;
  return later.targets.some((target) => target.kind === "role" && earlier.targets.some((changed) => changed.kind === "role" && changed.id === target.id));
}

class Turn {
  /** changing a waiting card adds what that card had to it: its request and the asker's files */
  private base: TurnSpec["base"];
  private readonly mode: AgentMode;
  private readonly started: number;
  private readonly messages: Anthropic.Beta.BetaMessageParam[];

  // one signal for every request and tool: the Stop button and the turn's own deadline
  private readonly deadline = new AbortController();
  private readonly signal: AbortSignal;
  private stoppedBy: "stop" | "deadline" | null = null;

  private readonly taints = new Set<string>();
  private tainted: boolean;
  private sensitive: boolean;
  private readonly seenIds: Set<string>;
  private readonly seenUrls = new Set<string>();
  private readonly fetched: Source[] = [];

  private readonly created = createdRegistry();
  private readonly queued: PlannedStep[] = [];
  private readonly executed: ExecutedStep[] = [];
  private readonly toolsUsed = new Set<string>();
  /** every write goes on the card, also a harmless one: this turn changes or closes a card */
  private forceCard: boolean;
  /** the waiting card this turn changes; it is closed when the new one stands (turn.ts) */
  private editsPlan: string | null;
  private immediate = 0;
  private reads = 0;
  private resultTokens = 0;

  private flags: ApiFlags;
  private container: string | undefined;
  /** the current request's text so far, kept when the turn is stopped */
  private partial = "";
  private readonly usage: TurnUsage = { model: null, requests: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, webSearches: 0, costUsd: 0, ms: 0 };

  constructor(
    private readonly spec: TurnSpec,
    private readonly job: ToolJob,
    private readonly request: typeof claudeToolRequest,
    private readonly now: () => number,
  ) {
    this.base = spec.base;
    this.mode = spec.toolset.mode;
    this.started = now();
    this.flags = spec.flags;
    this.messages = [{ role: "user", content: spec.content }];
    this.signal = AbortSignal.any([spec.signal, this.deadline.signal]);
    this.tainted = spec.tainted;
    this.sensitive = spec.sensitive ?? false;
    this.forceCard = spec.forceCard ?? false;
    this.editsPlan = spec.editsPlan ?? null;
    for (const source of spec.taintSources) this.taints.add(source);
    this.seenIds = new Set(spec.seenIds);
    // the asker's own links: their words, and whatever else in the message isn't inside an untrusted block
    rememberUrls(this.seenUrls, ...collectUrls(this.base.instruction));
    const blocks = new RegExp(`<untrusted n="${spec.nonce}"[\\s\\S]*?</untrusted n="${spec.nonce}">`, "g");
    for (const block of spec.content) if (block.type === "text") rememberUrls(this.seenUrls, ...collectUrls(block.text.replace(blocks, "")));
  }

  async run(): Promise<TurnResult> {
    const onStop = () => void (this.stoppedBy ??= "stop");
    if (this.spec.signal.aborted) onStop();
    else this.spec.signal.addEventListener("abort", onStop, { once: true });
    const timer = setTimeout(() => {
      this.stoppedBy ??= "deadline";
      this.deadline.abort();
    }, this.spec.limits.wallClockMs);
    // before the first word is written
    if (this.sensitive) this.ui(() => this.spec.ui.sensitive());
    try {
      let ending: Ending;
      try {
        ending = await this.loop();
      } catch (err) {
        logger.error({ err, turnId: this.base.turnId, guildId: this.base.guild.id }, "agent turn failed unexpectedly");
        ending = this.stopEnding() ?? { status: "failed", text: WENT_WRONG, because: "something went wrong", why: err instanceof Error ? err.message : String(err) };
      }
      return await this.finish(ending);
    } finally {
      clearTimeout(timer);
      this.spec.signal.removeEventListener("abort", onStop);
    }
  }

  // ─────────────────────────────────────────────── requests

  private async loop(): Promise<Ending> {
    const { limits } = this.spec;
    let maxTokens = limits.maxTokens;
    let cutRetried = false;
    let askedAgain = false;
    let pauses = 0;

    for (;;) {
      const stopped = this.stopEnding() ?? this.overBudget();
      if (stopped) return stopped;

      let response: ClaudeToolResponse;
      try {
        response = await this.ask(maxTokens);
      } catch (err) {
        return this.requestFailed(err);
      }
      const message = response.message;
      // server tools ran inside the request: what they brought back is other people's text
      this.noteWebResults(message.content);
      const content = echoable(message.content);
      const calls = (content as readonly { type: string }[]).filter((b): b is ToolUse => b.type === "tool_use");
      if (this.signal.aborted) return this.stopEnding()!;

      switch (message.stop_reason) {
        case "tool_use": {
          this.ui(() => this.spec.ui.demoteText());
          if (!calls.length) return { status: "failed", text: WENT_WRONG, because: "something went wrong", why: "tool_use without a client call" };
          this.messages.push({ role: "assistant", content });
          this.partial = "";
          const results = await this.runCalls(calls);
          // only the results, all of them, in call order: anything else in this message would break a waiting server tool
          this.messages.push({ role: "user", content: results });
          maxTokens = limits.maxTokens;
          continue;
        }
        case "pause_turn":
          if (++pauses > AGENT_EXTRA_LIMITS[this.mode].pauseTurnResumes) {
            return { status: "failed", text: "The web search kept stalling. Ask me again in a moment.", because: "the web search kept stalling", why: "pause_turn limit" };
          }
          this.messages.push({ role: "assistant", content });
          continue;
        case "end_turn":
        case "stop_sequence": {
          const missing = askedAgain ? null : this.whatIsMissing(textOf(message.content).trim());
          if (!missing) return this.answered(message);
          askedAgain = true;
          this.ui(() => this.spec.ui.demoteText());
          // a message without words, or with nothing but thoughts, can't be sent back
          const kept = (content as readonly Block[]).filter((b) => b.type !== "text" || b.text.trim());
          if (kept.some((b) => !b.type.endsWith("thinking"))) this.messages.push({ role: "assistant", content: kept as typeof content });
          this.messages.push({ role: "user", content: `From ZARU's code, not from the asker: ${missing} Don't mention this note.` });
          continue;
        }
        case "max_tokens":
        case "model_context_window_exceeded": {
          const text = textOf(message.content).trim();
          // a call that was cut off may still look complete, so it never runs
          if (calls.length || !text) {
            if (cutRetried) return { status: "failed", text: "My answer got cut off. Ask for a smaller part of it.", because: "my answer was cut off", why: `cut off (${message.stop_reason})` };
            cutRetried = true;
            maxTokens = limits.maxTokensRetry;
            this.ui(() => this.spec.ui.demoteText());
            continue;
          }
          return { status: "answered", text: `${text}\n(cut short)`, because: "my answer was cut off", why: `cut short (${message.stop_reason})`, sources: citedSources(message.content, this.fetched) };
        }
        case "refusal": {
          await this.replace(REFUSED);
          return { status: "refused", text: REFUSED, because: "I couldn't help with that request", why: `refusal (${message.stop_details?.category ?? "no category"})` };
        }
        default:
          return { status: "failed", text: WENT_WRONG, because: "something went wrong", why: `stopped: ${String(message.stop_reason)}` };
      }
    }
  }

  private async ask(maxTokens: number): Promise<ClaudeToolResponse> {
    const { spec, base } = this;
    this.partial = "";
    const first = this.usage.requests === 0;
    this.usage.requests++;
    const sent = this.request({
      job: this.job,
      system: spec.system,
      tools: spec.toolset.api,
      messages: [...this.messages],
      maxTokens,
      flags: this.flags,
      // nothing depends on the exact tools before the first answer; afterwards a dropped part would break its thinking blocks
      ladder: first,
      signal: this.signal,
      streamIdleMs: spec.limits.streamIdleMs,
      container: this.container,
      guildId: base.guild.id,
      turnId: base.turnId,
      onText: (_delta, soFar) => {
        this.partial = this.plain(soFar);
        if (this.mayShowText()) this.ui(() => spec.ui.text(this.partial));
      },
      onThinking: (snapshot) => {
        const note = oneLine(snapshot, 200);
        if (note && this.mayShowText()) this.ui(() => spec.ui.status(note));
      },
      onBlockStart: (block) => {
        if (block.type !== "server_tool_use") return;
        if (block.name === "web_search") this.ui(() => spec.ui.status("🔎 Searching the web…"));
        else if (block.name === "web_fetch") this.ui(() => spec.ui.status("📄 Reading a page…"));
      },
    });
    let response: ClaudeToolResponse;
    try {
      response = await this.untilStopped(sent);
    } catch (err) {
      await this.countSpent(sent);
      throw err;
    }
    // what the API accepted for the first request holds for the rest of the turn
    this.flags = response.flags;
    if (response.message.container?.id) this.container = response.message.container.id;
    const used = response.message.usage;
    this.usage.model = response.model;
    this.usage.inputTokens += used.input_tokens;
    this.usage.outputTokens += used.output_tokens;
    this.usage.cacheReadTokens += used.cache_read_input_tokens ?? 0;
    this.usage.cacheWriteTokens += used.cache_creation_input_tokens ?? 0;
    this.usage.webSearches += response.webSearches;
    this.usage.costUsd += response.costUsd;
    return response;
  }

  /** a request that gave no answer still counts for what it cost; a stopped one gets a moment to say so */
  private async countSpent(sent: Promise<ClaudeToolResponse>): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const spent = await Promise.race([
      sent.then((response): Spent => response, (err: unknown) => (err instanceof ClaudeError ? err.spent : undefined)),
      new Promise<undefined>((resolve) => (timer = setTimeout(() => resolve(undefined), SETTLE_MS))),
    ]);
    clearTimeout(timer);
    if (!spent) return;
    this.usage.costUsd += spent.costUsd;
    this.usage.webSearches += spent.webSearches;
  }

  private overBudget(): Ending | null {
    const { limits } = this.spec;
    if (this.usage.requests === 0) return null;
    if (this.usage.requests >= limits.maxRequests) {
      return { status: "limited", text: "That needs more steps than I can take in one go. Ask me for a smaller part of it.", because: "it needed too many steps", why: `request cap (${limits.maxRequests})` };
    }
    if (this.usage.costUsd >= limits.maxUsd) {
      return { status: "limited", text: "That used up what I may spend on one request. Ask me for a smaller part of it.", because: "it used up what I may spend on one request", why: `dollar ceiling ($${limits.maxUsd})` };
    }
    // over the limit further reads are refused, so Claude can still answer from what it has; well past it the turn ends
    if (this.resultTokens >= limits.maxToolResultTokens * 1.5) {
      return { status: "limited", text: "That's more than I can read in one go. Ask me about a smaller part of it.", because: "there was too much to read", why: `tool results (${this.resultTokens} tokens)` };
    }
    return null;
  }

  private requestFailed(err: unknown): Ending {
    const stopped = this.stopEnding();
    if (stopped) return stopped;
    const failure = err instanceof ClaudeError ? err : null;
    if (!failure) logger.error({ err, turnId: this.base.turnId }, "agent request failed unexpectedly");
    const why = failure ? `${failure.reason}: ${cut(failure.message, 300)}` : err instanceof Error ? err.message : String(err);
    const because = "something went wrong";
    switch (failure?.reason) {
      case "budget": {
        if (claudeOnlyBusy(this.job)) return { status: "failed", text: "I'm busy with other questions right now. Ask me again in a minute.", because: "I was busy with other questions", why };
        const until = claudePausedUntil(this.job) ?? this.now() + 60_000;
        // deep rests before ordinary answers do: as long as the day has room for those, asking again helps
        if (this.job === "deep" && claudeOnlyBusy("answer")) {
          return { status: "budget", text: `Think harder is resting until <t:${Math.ceil(until / 1000)}:t>. Try again still works.`, because: "Think harder is resting", why };
        }
        return { status: "budget", text: `AI rests until <t:${Math.ceil(until / 1000)}:t>: today's AI budget is used up.`, because: "today's AI budget is used up", why };
      }
      case "no_key":
      case "auth":
      case "billing":
        return { status: "failed", text: "My AI isn't available right now. The server owner can check the bot's log.", because, why };
      case "rate_limited":
      case "overloaded":
      case "timeout":
      case "network":
        return { status: "failed", text: "Claude is too busy right now. Ask me again in a minute.", because: "Claude was too busy", why };
      default:
        return { status: "failed", text: this.usage.requests > 1 ? API_LIMIT : WENT_WRONG, because, why };
    }
  }

  /** resolves with the work, or rejects as soon as the turn is stopped, whatever the work does with the signal */
  private untilStopped<T>(work: Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const onAbort = () => reject(new ToolRefusal("limit", "Stopped."));
      if (this.signal.aborted) onAbort();
      else this.signal.addEventListener("abort", onAbort, { once: true });
      work.then(resolve, reject).finally(() => this.signal.removeEventListener("abort", onAbort));
    });
  }

  private stopEnding(): Ending | null {
    if (!this.signal.aborted) return null;
    if (this.stoppedBy === "deadline") return { status: "failed", text: TOO_LONG, because: "it took too long", why: "took too long" };
    const partial = this.partial.trim();
    return { status: "stopped", text: partial ? `${partial} (stopped)` : "Stopped.", because: "you stopped me", why: "stopped" };
  }

  // ─────────────────────────────────────────────── what the turn has seen

  private taint(source: string): void {
    this.tainted = true;
    if (this.taints.size < MAX_SOURCES) this.taints.add(cut(source, 200));
  }

  private seeIds(value: unknown): void {
    const text = typeof value === "string" ? value : JSON.stringify(value ?? null);
    for (const match of text.matchAll(/(?<!\d)\d{17,20}(?!\d)/g)) this.seenIds.add(match[0]);
  }

  private seePrepared(prepared: Prepared): void {
    for (const target of prepared.targets) {
      this.seeIds(target.id);
      if (target.channelId) this.seeIds(target.channelId);
    }
  }

  private noteWebResults(content: readonly Block[]): void {
    for (const block of content) {
      if (block.type === "server_tool_use") this.toolsUsed.add(block.name);
      else if (block.type === "web_search_tool_result") {
        // an error is one object, a result is a list
        if (!Array.isArray(block.content) || !block.content.length) continue;
        this.taint("a web page");
        rememberUrls(this.seenUrls, ...block.content.map((hit) => hit.url));
      } else if (block.type === "web_fetch_tool_result") {
        if (block.content.type !== "web_fetch_result") continue;
        const host = hostName(block.content.url);
        this.taint(host ? `a web page (${host})` : "a web page");
        rememberUrls(this.seenUrls, block.content.url);
        this.fetched.push({ url: block.content.url, title: block.content.content.title ?? "" });
      } else if (block.type === "code_execution_tool_result" || block.type === "bash_code_execution_tool_result") {
        // the web tools filter their hits with code: its output is web text too
        this.taint("a web page");
      } else if (block.type === "text") {
        for (const citation of block.citations ?? []) if (citation.type === "web_search_result_location") rememberUrls(this.seenUrls, citation.url);
      }
    }
  }

  /** staff text never streams where a member could read along, and nothing streams once the turn holds something narrower than the channel */
  private mayShowText(): boolean {
    return (!this.sensitive || this.base.replyVisibility === "private") && !(this.mode === "agent" && this.spec.publicReply);
  }

  private judgeAudience(outcome: Pick<ToolOutcome, "sensitive" | "sourceChannelIds" | "untrusted" | "images">, isRead: boolean): void {
    if (this.sensitive || this.base.replyVisibility === "private") return;
    // staff-only unless it says otherwise; a write's result is only what its Done line says anyway
    const staffOnly = outcome.sensitive ?? (this.mode === "agent" && isRead);
    const wrote = whatWasWritten(outcome);
    const narrower = (outcome.sourceChannelIds ?? []).some((id) => {
      const source: GuildBasedChannel | undefined = this.base.guild.channels.cache.get(id);
      return !source || !audienceCovers(source, this.base.channel, wrote(id) ? "messages" : "place");
    });
    if (!narrower && !(staffOnly && this.spec.publicReply)) return;
    this.sensitive = true;
    this.ui(() => this.spec.ui.sensitive());
  }

  // ─────────────────────────────────────────────── the message on Discord

  /** the live message is a courtesy: a failed edit never ends the turn */
  private ui(show: () => void): void {
    try {
      show();
    } catch (err) {
      logger.debug({ err, turnId: this.base.turnId }, "agent live status failed");
    }
  }

  private async replace(text: string): Promise<void> {
    try {
      await this.spec.ui.replace(text);
    } catch (err) {
      logger.debug({ err, turnId: this.base.turnId }, "agent live message could not be replaced");
    }
  }

  private showTool(tool: AnyAgentTool, input: unknown): void {
    let line = GROUP_STATUS[tool.group];
    // a tool's own line may repeat what the model typed: only where the model's text may be shown
    if (tool.status && this.mayShowText()) {
      try {
        line = oneLine(tool.status(input), 200) || line;
      } catch {
        // the general line will do
      }
    }
    this.ui(() => this.spec.ui.status(line));
  }

  private progress(line: string): void {
    if (this.mayShowText()) return this.ui(() => this.spec.ui.status(oneLine(line, 200)));
    const count = /\d+\s*\/\s*\d+/.exec(line)?.[0];
    this.ui(() => this.spec.ui.status(count ? `Working… (${count})` : "Working…"));
  }

  // ─────────────────────────────────────────────── tool calls

  private toolNamed(name: string): AnyAgentTool | undefined {
    const { byName, tools } = this.spec.toolset;
    const wanted = String(name).trim().toLowerCase();
    return byName.get(name) ?? tools.find((tool) => tool.name.toLowerCase() === wanted);
  }

  private async runCalls(calls: readonly ToolUse[]): Promise<ToolResult[]> {
    const results = new Map<string, ToolResult>();
    const settle = (call: ToolUse, parts: string | ResultPart[], failed = false) => {
      const content = typeof parts === "string" ? withoutTags(parts) || "Done." : parts;
      this.resultTokens += estimateTokens(content);
      results.set(call.id, { type: "tool_result", tool_use_id: call.id, content, ...(failed ? { is_error: true } : {}) });
    };

    const reads: Array<{ call: ToolUse; tool: AnyAgentTool; input: unknown }> = [];
    const writes: typeof reads = [];
    const changes: typeof reads = [];
    for (const call of calls) {
      const tool = this.toolNamed(call.name);
      if (!tool) {
        const elsewhere = agentRuntime()?.registry.get(call.name);
        settle(
          call,
          elsewhere
            ? `${elsewhere.name} is not available to you: it needs a ZARU ${elsewhere.minRank}, and this asker isn't one. Tell them so.`
            : `There is no tool called "${oneLine(call.name, 64)}". The closest are: ${closestNames(call.name, this.spec.toolset.tools.map((t) => t.name)).join(", ") || "none"}.`,
          true,
        );
        continue;
      }
      this.toolsUsed.add(tool.name);
      const parsed = tool.input.safeParse(call.input);
      if (!parsed.success) {
        settle(
          call,
          [
            { type: "text", text: JSON.stringify({ INVALID_JSON: cut(dataText(call.input), 2_000) }) },
            { type: "text", text: withoutTags(`Fix the input and call ${tool.name} again: ${parsed.error.issues.slice(0, 8).map((i) => `${i.path.join(".") || "input"}: ${i.message}`).join("; ")}`) },
          ],
          true,
        );
        continue;
      }
      (tool.name === CHANGE_CARD ? changes : tool.risk === "read" ? reads : writes).push({ call, tool, input: parsed.data });
    }

    // before everything else of this answer: whatever Claude calls next to it belongs on the changed card
    for (const { call, tool, input } of changes) {
      const [parts, failed] = await this.changeCard(tool, input as ChangeCardInput);
      settle(call, parts, failed);
    }
    // reads first and side by side; the writes then see everything those brought back
    let next = 0;
    const worker = async () => {
      while (next < reads.length) {
        const { call, tool, input } = reads[next++]!;
        const [parts, failed] = await this.runRead(call, tool, input);
        settle(call, parts, failed);
      }
    };
    await Promise.all(Array.from({ length: Math.min(reads.length, AGENT_EXTRA_LIMITS[this.mode].parallelReads) }, worker));
    for (const { call, tool, input } of writes) {
      const [parts, failed] = await this.runWrite(call, tool, input);
      settle(call, parts, failed);
    }
    return calls.map((call) => results.get(call.id)!);
  }

  /** `lookup`: the step only reads, so it may start from any id; what it finds counts as seen, and only then may a step that changes something name it */
  private async context(step: number, lookup = false): Promise<ToolContext> {
    const ctx = await makeToolContext(this.base, {
      actorId: this.base.asker.userId,
      planId: null,
      approverId: null,
      step,
      created: this.created,
      signal: this.signal,
      taint: (source) => this.taint(source),
      tainted: () => this.tainted,
      progress: (line) => this.progress(line),
      store: this.spec.store,
      seenIds: lookup ? null : this.seenIds,
    });
    // ctx.mode is what the person may do now, ctx.asker.mode what they count as in this turn: staff who ask in an answer
    // turn (/ask, the AI chat channel) get what members get. Set on the object itself: core keeps its settings by it
    if (this.mode === "answer") ctx.asker = { ...ctx.asker, mode: "answer" };
    return ctx;
  }

  /** a refusal as the model reads it; what a name could have meant are other people's names */
  private refused(tool: AnyAgentTool, reason: string, candidates: readonly Candidate[]): [ResultPart[], boolean] {
    const parts: ResultPart[] = [{ type: "text", text: withoutTags(reason) }];
    if (candidates.length) {
      const names: UntrustedText = { source: "names", text: candidates.map((c) => `${c.id} = ${oneLine(c.label, 120)}${c.detail ? ` (${oneLine(c.detail, 120)})` : ""}`).join("\n") };
      parts.push({ type: "text", text: untrustedBlock(names, this.spec.nonce) });
      this.taint(taintSourceOf(names));
      for (const candidate of candidates) this.seeIds(candidate.id);
    }
    if (candidates.length || tool.risk === "read") {
      // naming a channel here tells as much as finding it would, and so does what stands in one ("Several giveaways are
      // running in <#id>"); a self-only tool offers the asker's own notes
      const channels = this.base.guild.channels.cache;
      const places = [...candidates.map((candidate) => candidate.id), ...[...reason.matchAll(/<#(\d{17,20})>/g)].map((match) => match[1]!)].filter((id) => channels.has(id));
      this.judgeAudience({ sensitive: !!candidates.length && tool.targetRule === "self_only", sourceChannelIds: places }, true);
    }
    return [parts, true];
  }

  private fromError(err: unknown, tool: AnyAgentTool): [ResultPart[] | string, boolean] {
    if (err instanceof ToolRefusal) return this.refused(tool, err.reason, err.candidates);
    logger.warn({ err, tool: tool.name, turnId: this.base.turnId }, "agent tool failed");
    return [`${tool.name} failed on my side. Try another way, or tell the asker it didn't work.`, true];
  }

  /** what a finished tool gives the model, and what the turn learns from it */
  private take(outcome: ToolOutcome, isRead: boolean): [ResultPart[], boolean] {
    const parts: ResultPart[] = [];
    const data = dataText(outcome.data);
    this.seeIds(outcome.summary);
    if (data) this.seeIds(outcome.data);
    for (const made of outcome.created ?? []) this.seeIds(made.id);
    rememberUrls(this.seenUrls, ...collectUrls(outcome.summary), ...collectDataUrls(outcome.data));
    parts.push({ type: "text", text: cut([withoutTags(outcome.summary), data].filter(Boolean).join("\n") || (outcome.ok ? "Done." : "It didn't work."), RESULT_TEXT_MAX) });
    let room = RESULT_TEXT_MAX;
    for (const piece of outcome.untrusted ?? []) {
      this.taint(taintSourceOf(piece));
      if (room <= 0) continue;
      const block = untrustedBlock({ ...piece, text: cut(piece.text, room) }, this.spec.nonce);
      room -= block.length;
      parts.push({ type: "text", text: block });
    }
    for (const image of outcome.images ?? []) {
      parts.push(...imageParts(image));
      // a screenshot carries other people's words; answers have no writes to protect
      if (this.mode === "agent") this.taint("a picture");
    }
    this.judgeAudience(outcome, isRead);
    return [parts, !outcome.ok];
  }

  private async runRead(call: ToolUse, tool: AnyAgentTool, input: unknown): Promise<[ResultPart[] | string, boolean]> {
    const { limits } = this.spec;
    if (this.signal.aborted) return ["Stopped before this ran.", true];
    // FAQ, commands, notes and reminders are ZARU's own data; only the rest asks Discord
    const asksDiscord = tool.group !== "knowledge";
    if (this.resultTokens >= limits.maxToolResultTokens || (asksDiscord && this.reads >= limits.maxReads)) return [TOO_MUCH_READ, true];
    if (asksDiscord) this.reads++;
    this.showTool(tool, input);
    try {
      return await this.untilStopped(
        (async (): Promise<[ResultPart[] | string, boolean]> => {
          if (asksDiscord) await aiReadSlot(this.signal);
          const ctx = await this.context(this.executed.length + 1, true);
          const prepared = await prepareCall(tool, call.input, ctx);
          if (!prepared.ok) return this.refused(tool, prepared.error, prepared.candidates);
          if (prepared.risk !== "read") {
            logger.error({ tool: tool.name, risk: prepared.risk }, "a read tool prepared a write: it did not run");
            return [`${tool.name} can't do that.`, true];
          }
          const outcome = await tool.execute(prepared.prepared, ctx);
          this.seePrepared(prepared.prepared);
          return this.take(outcome, true);
        })(),
      );
    } catch (err) {
      return this.fromError(err, tool);
    }
  }

  private queueReason(prepared: Prepared): QueueReason | null {
    // members' only writes are their own reminders and notes; there is no card in answer mode
    if (this.mode === "answer") return null;
    if (prepared.risk === "confirm") return "risk";
    if (this.tainted) return "tainted";
    if (this.queued.length) return "after_queued";
    if (this.forceCard || this.immediate >= this.spec.limits.maxImmediateWrites) return "forced";
    return null;
  }

  private async runWrite(call: ToolUse, tool: AnyAgentTool, input: unknown): Promise<[ResultPart[] | string, boolean]> {
    if (this.signal.aborted) return ["Stopped before this ran.", true];
    this.showTool(tool, input);
    try {
      // as the Done lines count: a lookup or a refused call leaves no gap
      const step = this.executed.length + 1;
      // nothing has changed yet, so Stop and the deadline needn't wait for Discord here; a step that runs is never left half-way
      const ctx = await this.untilStopped(this.context(step));
      const prepared = await this.untilStopped(prepareCall(tool, call.input, ctx));
      if (!prepared.ok) return this.refused(tool, prepared.error, prepared.candidates);
      this.seePrepared(prepared.prepared);
      if (changesNothing(prepared.prepared)) return await this.look(tool, prepared.prepared, ctx);

      const why = this.queueReason(prepared.prepared);
      if (why) return this.queue(tool, prepared.rawInput, prepared.prepared, why, ctx);
      if (this.mode === "answer" && (prepared.risk === "confirm" || this.immediate >= this.spec.limits.maxImmediateWrites)) {
        return [prepared.risk === "confirm" ? `${tool.name} is not available to you.` : TOO_MANY_STEPS, true];
      }

      this.immediate++;
      const result = await executeStep({ tool, rawInput: prepared.rawInput, prepared: prepared.prepared, ctx, requesterId: ctx.member.id });
      if (result.riskRose) {
        this.immediate--;
        if (this.mode === "answer") return [`${tool.name} is not available to you.`, true];
        // something changed since it was prepared (a second warning at the same moment): the card shows the step as it is now
        const again = await this.untilStopped(prepareCall(tool, call.input, ctx));
        if (!again.ok) return this.refused(tool, again.error, again.candidates);
        this.seePrepared(again.prepared);
        return this.queue(tool, again.rawInput, { ...again.prepared, risk: "confirm" }, "risk", ctx);
      }
      this.executed.push(result.executed);
      if (!result.outcome) return [result.executed.line.replace(/^❌\s*/u, "Not done: "), true];
      const [parts, failed] = this.take(result.outcome, false);
      return [parts, failed || !result.executed.ok];
    } catch (err) {
      return this.fromError(err, tool);
    }
  }

  /**
   * change_card is part of the turn, not a step: every write that follows waits on one new card, and replacing takes over
   * what the old one was made from. Nothing on a card ever runs from here.
   */
  private async changeCard(tool: AnyAgentTool, input: ChangeCardInput): Promise<[ResultPart[] | string, boolean]> {
    if (this.signal.aborted) return ["Stopped before this ran.", true];
    const { spec } = this;
    const { store, nonce } = spec;
    try {
      // words of others may have asked for it: the button is the asker's own
      if (input.what === "cancel" && this.tainted) return [PRESS_CANCEL, true];
      if (input.what === "replace") {
        if (this.editsPlan && this.editsPlan === cardIdOf(input)) return [ALREADY_CHANGING, false];
        if (this.editsPlan || this.executed.length || this.queued.length) return [NEW_MESSAGE, true];
      }
      const plan = await this.untilStopped(waitingCard(this.base, store, input));
      if (input.what === "cancel") {
        if (!(await cancelCard(store, this.base.guild, plan))) throw gone();
        if (this.editsPlan === plan.id) this.editsPlan = null;
        // only a tap approves: what this answer does instead stands on a card too
        this.forceCard = true;
        return [CANCELLED_CARD, false];
      }
      const sensitive = await this.untilStopped(wasSensitive(store, plan));
      this.editsPlan = plan.id;
      this.forceCard = true;
      if (sensitive && !this.sensitive) {
        this.sensitive = true;
        this.ui(() => spec.ui.sensitive());
      }
      const files = plan.attachments.filter((file) => file.authorId === this.base.asker.userId && !this.base.attachments.some((known) => known.url === file.url));
      const first = this.base.attachments.length + 1;
      this.base = { ...this.base, instruction: changedInstruction(plan.instruction, this.base.instruction), attachments: [...this.base.attachments, ...files] };
      for (const id of seenOn(plan)) this.seenIds.add(id);
      const parts: ResultPart[] = [
        { type: "text", text: `Card ${plan.id} is being changed. Nothing on it runs by itself: now call the tools for every step the new card should have, the unchanged ones too. Its steps:` },
      ];
      const steps = stepsAsCalls(plan, OLD_STEPS_MAX);
      if (plan.tainted) {
        const text: UntrustedText = { source: "zaru_answer", text: steps };
        for (const source of plan.taintSources.length ? plan.taintSources : [taintSourceOf(text)]) this.taint(source);
        parts.push({ type: "text", text: untrustedBlock(text, nonce) });
      } else {
        rememberUrls(this.seenUrls, ...collectUrls(steps));
        parts.push({ type: "text", text: withoutTags(steps) });
      }
      if (files.length) parts.push({ type: "text", text: `Files a step can still use: ${files.map((file, i) => `attachment ${first + i} "${oneLine(file.name, 60)}"`).join(", ")}` });
      return [parts, false];
    } catch (err) {
      return this.fromError(err, tool);
    }
  }

  /** the list action of a tool that can also write: a lookup, so it needs no card, no ledger row and no Done line */
  private async look(tool: AnyAgentTool, prepared: Prepared, ctx: ToolContext): Promise<[ResultPart[] | string, boolean]> {
    if (this.resultTokens >= this.spec.limits.maxToolResultTokens) return [TOO_MUCH_READ, true];
    return this.take(await this.untilStopped(tool.execute(prepared, ctx)), true);
  }

  private queue(tool: AnyAgentTool, rawInput: JsonValue, prepared: Prepared, why: QueueReason, ctx: ToolContext): [string, boolean] {
    if (this.queued.length >= this.spec.limits.maxQueuedSteps) return [TOO_MANY_STEPS, true];
    // the plan is stored as JSON and read back at Approve: a step that wouldn't survive that must not reach a card
    const lossy = [...jsonRoundTripProblems(prepared), ...jsonRoundTripProblems(rawInput, "input")];
    if (lossy.length) {
      ctx.log.error({ tool: tool.name, problems: lossy.slice(0, 5) }, "agent step can't be stored on a card");
      return [`${tool.name} failed on my side, so it isn't on the card. Tell the asker it didn't work.`, true];
    }
    const sooner = this.queued.find((earlier) => changesPowersOf(earlier.prepared, prepared));
    if (sooner) return [`Not on the card: step ${sooner.step} changes what that role may do, so who gets or loses it has to be judged after that. Tell the asker to approve the card first and then ask for this again.`, true];
    const step = this.queued.length + 1;
    // everyone in the channel reads the card: a place some of them can't open is on it by id only (the asker still sees its name)
    const targets = prepared.targets.map((target) => {
      const place = this.base.guild.channels.cache.get(target.id);
      return place && !audienceCovers(place, this.base.channel) ? { ...target, label: target.id } : target;
    });
    this.queued.push({ step, tool: tool.name, rawInput, prepared: { ...prepared, targets }, why });
    // later steps of this plan may name what this one will create
    for (const made of prepared.creates ?? []) if (!this.created.get(made.kind, made.name)) this.created.set(made.kind, made.name, "pending");
    return [`Queued as step ${step} for <@${this.base.asker.userId}>'s approval: ${prepared.summary}. It has NOT run yet.`, false];
  }

  // ─────────────────────────────────────────────── the end

  /**
   * A cited sentence tends to come in the page's English, also in a Hindi answer. When it did, Claude writes the answer
   * once more in its own words. Whatever goes wrong with that, the first answer stands.
   */
  private async inOwnWords(message: Message): Promise<string | null> {
    const { maxRequests, maxUsd, maxTokens } = this.spec.limits;
    const language = otherLanguage(this.base.instruction);
    if (!language || this.spec.system.some(({ text }) => text.includes(SET_LANGUAGE)) || !message.content.some((b) => b.type === "text" && b.citations?.length && isEnglishSentence(b.text))) return null;
    if (this.usage.requests + 1 >= maxRequests || this.usage.costUsd > maxUsd / 2 || this.stopEnding()) return null;
    this.ui(() => this.spec.ui.demoteText());
    this.messages.push({ role: "assistant", content: echoable(message.content) }, { role: "user", content: `From ZARU's code, not from the asker: parts of that answer are English sentences copied from web pages. Write the same answer again, all of it in ${language}, as short as before, in sentences of your own. Names, numbers and dates stay. Don't search again and don't mention this note.` });
    try {
      const { message: again } = await this.ask(maxTokens);
      this.noteWebResults(again.content);
      return (again.stop_reason === "end_turn" && textOf(again.content).trim()) || null;
    } catch (err) {
      logger.warn({ err, turnId: this.base.turnId }, "an answer could not be put into the asker's language");
      return null;
    }
  }

  /** why this can't be the answer yet, once in a turn and while there is room for one more request */
  private whatIsMissing(text: string): string | null {
    if (this.usage.requests >= this.spec.limits.maxRequests) return null;
    if (withoutWrittenCalls(text, this.toolNames()) !== text) return "a tool call stands in that answer as plain text, so nothing happened. If what the asker wants needs that tool, call it; then write the whole answer again without that text.";
    // after a step that ran or waits, the result or the card says enough
    if (!text && !this.queued.length && !this.executed.length) return "you wrote no answer. Write it now.";
    return null;
  }

  private toolNames(): string[] {
    return this.spec.toolset.api.flatMap((tool) => ("name" in tool ? [tool.name] : []));
  }

  /** a name the asker wrote themselves is a word of theirs */
  private plain(text: string): string {
    const asked = this.base.instruction;
    const names = this.toolNames();
    return plainToolNames(withoutWrittenCalls(text, names), names.filter((name) => !asked.includes(name)));
  }

  private async answered(message: Message): Promise<Ending> {
    let text = textOf(message.content).trim();
    const sources = citedSources(message.content, this.fetched);
    if (text && !this.queued.length) {
      text = (await this.inOwnWords(message)) ?? text;
      if (this.signal.aborted) return this.stopEnding()!;
    }
    text = this.plain(text);
    if (this.queued.length) return this.storePlan(text, sources);
    if (text) return { status: "answered", text, sources };
    if (this.executed.length) return { status: "answered", text: this.executed.every((step) => step.ok) ? "Done." : "See what happened below.", sources };
    return { status: "failed", text: "I couldn't come up with an answer. Ask me another way.", why: "no text" };
  }

  /** the queued steps become one card, unless together they pass the asker's limits */
  private async storePlan(text: string, sources: Source[]): Promise<Ending> {
    const { base, spec } = this;
    try {
      const ctx = await this.context(0);
      await checkPlanVelocity(ctx, this.queued.flatMap((step) => step.prepared.velocity ?? []));
      const plan = await spec.store.plans.create({
        id: newPlanId(),
        guildId: base.guild.id,
        channelId: base.channel.id,
        requesterId: base.asker.userId,
        turnId: base.turnId,
        instruction: cut(base.instruction, 500),
        steps: this.queued,
        tainted: this.tainted,
        taintSources: [...this.taints],
        askedAt: base.askedAt,
        attachments: base.attachments.filter((file) => file.authorId === base.asker.userId),
        replyVisibility: base.replyVisibility,
        ttlMinutes: agentCaps().confirmTtlMinutes,
      });
      return { status: "queued", text: text || "This needs your OK first: check the card.", sources, plan };
    } catch (err) {
      // Claude's text says the steps are waiting, which is no longer true: only the reason is posted
      if (err instanceof ToolRefusal) return { status: "limited", text: `Nothing was queued. ${err.reason}`, why: `plan refused (${err.code}): ${err.reason}` };
      logger.error({ err, turnId: base.turnId }, "could not store an agent plan");
      return { status: "failed", text: "Nothing was queued: I couldn't save the steps. Ask me again.", why: "plan not stored" };
    }
  }

  private async finish(ending: Ending): Promise<TurnResult> {
    const { base, spec } = this;
    const plan = ending.plan ?? null;
    const discarded = plan ? 0 : this.queued.length;
    let text = ending.text;
    if (discarded && ending.because) text = `${text}\nNothing was queued because ${ending.because}.`;

    const sources = ending.sources ?? [];
    let blockedWords: readonly string[] = [];
    try {
      const { settings } = await base.client.guildConfig.get(base.guild.id);
      blockedWords = settings.moderation.blockedWords;
      if (ending.status === "refused" && this.mode === "answer" && noteRefusedAnswer(base.guild.id, base.asker.userId)) {
        await logLine(base.guild, settings, "🤖 AI answers paused", `<@${base.asker.userId}> asked for things ZARU's AI won't help with 5 times in an hour, last in <#${base.channel.id}>. It won't answer them for an hour.`);
      }
    } catch (err) {
      logger.warn({ err, guildId: base.guild.id }, "agent answer checked without the server's blocked words: settings could not be read");
    }
    const checked = checkAnswer(text, { seenUrls: this.seenUrls, blockedWords, sources, roleName: (id) => base.guild.roles.cache.get(id)?.name });

    this.usage.ms = this.now() - this.started;
    const reasons: Partial<Record<QueueReason, number>> = {};
    for (const step of this.queued) reasons[step.why] = (reasons[step.why] ?? 0) + 1;
    logger.info(
      {
        turnId: base.turnId,
        guildId: base.guild.id,
        channelId: base.channel.id,
        userId: base.asker.userId,
        rank: base.asker.rank,
        mode: this.mode,
        entry: spec.entry,
        status: ending.status,
        why: ending.why,
        model: this.usage.model,
        requests: this.usage.requests,
        tools: [...this.toolsUsed],
        reads: this.reads,
        searches: this.usage.webSearches,
        in: this.usage.inputTokens,
        out: this.usage.outputTokens,
        cacheRead: this.usage.cacheReadTokens,
        cacheWrite: this.usage.cacheWriteTokens,
        costUsd: Number(this.usage.costUsd.toFixed(5)),
        ms: this.usage.ms,
        stepsRun: this.executed.length,
        stepsFailed: this.executed.filter((step) => !step.ok).length,
        stepsQueued: this.queued.length,
        queueReasons: reasons,
        discarded,
        planId: plan?.id,
        tainted: this.tainted,
        sensitive: this.sensitive,
        held: checked.held ?? undefined,
        changed: checked.changed.length ? checked.changed : undefined,
      },
      "claude agent",
    );

    return {
      status: ending.status,
      text: checked.text,
      sources: checked.held ? [] : sources,
      plan,
      ...(this.editsPlan ? { editsPlan: this.editsPlan } : {}),
      executed: this.executed,
      discarded,
      tainted: this.tainted,
      sensitive: this.sensitive,
      toolsUsed: [...this.toolsUsed],
      usage: { ...this.usage },
      ...(ending.why ? { why: ending.why } : {}),
    };
  }
}

// ───────────────────────────────────────────────────────────── small helpers

function estimateTokens(content: string | readonly ResultPart[]): number {
  if (typeof content === "string") return Math.ceil(content.length / 4);
  return content.reduce((sum, part) => sum + (part.type === "text" ? Math.ceil(part.text.length / 4) : IMAGE_TOKENS), 0);
}

function imageParts(image: ImageInput): ResultPart[] {
  const picture: ResultPart = { type: "image", source: { type: "base64", media_type: image.mediaType, data: image.base64 } };
  const note = oneLine(image.note, 200);
  return note ? [{ type: "text", text: note }, picture] : [picture];
}

/** the tools clean what they return themselves; this takes out any of ZARU's own context tags that still got through */
function withoutTags(text: string): string {
  // judged without characters nobody sees, which could hide a tag; a text without one stays exactly as it was
  const clean = cleanText(text, Infinity);
  const safe = stripTrustedTags(clean);
  return safe === clean ? text : safe;
}

/** a tool's data as the model reads it, every text in it cleaned before JSON escapes its line breaks */
function dataText(data: unknown): string {
  if (data === undefined) return "";
  return withoutTags(JSON.stringify(data, (_key, value: unknown) => (typeof value === "string" ? withoutTags(value) : value)) ?? "");
}

/** whether a result carries what was written in a channel, and not only the channel's name */
function whatWasWritten(outcome: Pick<ToolOutcome, "untrusted" | "images">): (channelId: string) => boolean {
  const pieces = outcome.untrusted ?? [];
  // a search names its channels in the text, a picture names none: then every source counts
  const all = !!outcome.images?.length || pieces.some((piece) => WRITTEN.has(piece.source));
  const named = new Set(pieces.map((piece) => piece.channelId));
  return (channelId) => all || named.has(channelId);
}

/** a step that touches nothing, whatever its tool could do otherwise */
function changesNothing({ risk, effect, targets, count, creates, velocity, irreversible, text }: Prepared): boolean {
  if (risk !== "low" || !effect || effect.fanout !== 0 || targets.length || count || creates?.length || velocity?.length || irreversible || text) return false;
  return ![effect.grants, effect.lowers, effect.raises, effect.destroys, effect.punishes, effect.restores, effect.alarm].some(Boolean) && !effect.access.length;
}

/** web addresses anywhere in a tool's code-built data */
function collectDataUrls(value: JsonValue | undefined): string[] {
  if (value === undefined || value === null) return [];
  if (typeof value === "string") return collectUrls(value);
  if (typeof value !== "object") return [];
  return Object.values(value).flatMap((inner) => collectDataUrls(inner as JsonValue));
}
