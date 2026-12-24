// Claude for tests: scripted answers for the loop (scriptedClaude), and a stand-in for the SDK's stream
// (fakeStream) for the tests of claude.ts itself. Neither needs a key or a network.
import type Anthropic from "@anthropic-ai/sdk";
import { ClaudeError, answerText, webSearchCostUsd, type ClaudeToolRequest, type ClaudeToolResponse, type claudeToolRequest } from "../../claude.js";

export type BetaMessage = Anthropic.Beta.BetaMessage;
export type BetaBlock = Anthropic.Beta.BetaContentBlock;
export type BetaUsage = Anthropic.Beta.BetaUsage;

let made = 0;
const nextId = (prefix: string) => `${prefix}_${String(++made).padStart(6, "0")}`;

// ───────────────────────────────────────────────────────────── blocks

export type Citation = { url: string; title?: string | null; text?: string };

/** a text block, with web citations when given */
export function text(value: string, citations: Citation[] = []): BetaBlock {
  return {
    type: "text",
    text: value,
    citations: citations.length
      ? citations.map((c) => ({ type: "web_search_result_location" as const, url: c.url, title: c.title ?? null, cited_text: c.text ?? value.slice(0, 50), encrypted_index: "e" }))
      : null,
  } as BetaBlock;
}

/** a call of one of ZARU's tools */
export function toolUse(name: string, input: unknown = {}, id = nextId("toolu")): BetaBlock & { type: "tool_use" } {
  return { type: "tool_use", id, name, input } as BetaBlock & { type: "tool_use" };
}

export function thinking(value = "", signature = "sig"): BetaBlock {
  return { type: "thinking", thinking: value, signature } as BetaBlock;
}

export function fallbackBlock(): BetaBlock {
  return { type: "fallback", from: { model: "claude-sonnet-5-5" }, to: { model: "claude-sonnet-5" } } as unknown as BetaBlock;
}

/** a web search as it comes back: the call and its hits */
export function webSearch(query: string, hits: Array<{ url: string; title?: string }>, id = nextId("srvtoolu")): BetaBlock[] {
  return [
    { type: "server_tool_use", id, name: "web_search", input: { query } },
    {
      type: "web_search_tool_result",
      tool_use_id: id,
      content: hits.map((hit) => ({ type: "web_search_result", url: hit.url, title: hit.title ?? hit.url, page_age: null, encrypted_content: "x" })),
    },
  ] as unknown as BetaBlock[];
}

/** a web search the API could not run: HTTP 200 with an error inside the result */
export function webSearchError(code = "unavailable", id = nextId("srvtoolu")): BetaBlock[] {
  return [
    { type: "server_tool_use", id, name: "web_search", input: { query: "x" } },
    { type: "web_search_tool_result", tool_use_id: id, content: { type: "web_search_tool_result_error", error_code: code } },
  ] as unknown as BetaBlock[];
}

/** a fetched page */
export function webFetch(url: string, page: { title?: string; text?: string } = {}, id = nextId("srvtoolu")): BetaBlock[] {
  return [
    { type: "server_tool_use", id, name: "web_fetch", input: { url } },
    {
      type: "web_fetch_tool_result",
      tool_use_id: id,
      content: {
        type: "web_fetch_result",
        url,
        retrieved_at: null,
        content: { type: "document", title: page.title ?? null, citations: { enabled: true }, source: { type: "text", media_type: "text/plain", data: page.text ?? "page" } },
      },
    },
  ] as unknown as BetaBlock[];
}

// ───────────────────────────────────────────────────────────── messages

export type MessageOptions = {
  stop?: BetaMessage["stop_reason"];
  model?: string;
  usage?: Partial<BetaUsage>;
  webSearches?: number;
  container?: string;
  category?: string;
};

export function usage(over: Partial<BetaUsage> = {}, webSearches = 0): BetaUsage {
  return {
    cache_creation: null,
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: 0,
    input_tokens: 100,
    output_tokens: 20,
    iterations: null,
    server_tool_use: webSearches ? { web_search_requests: webSearches, web_fetch_requests: 0 } : null,
    ...over,
  } as unknown as BetaUsage;
}

/** one whole answer; the stop reason follows from the blocks unless given */
export function message(content: BetaBlock[], opts: MessageOptions = {}): BetaMessage {
  return {
    id: nextId("msg"),
    type: "message",
    role: "assistant",
    model: opts.model ?? "claude-sonnet-5-5",
    content,
    stop_reason: opts.stop ?? (content.some((b) => b.type === "tool_use") ? "tool_use" : "end_turn"),
    stop_sequence: null,
    stop_details: opts.category ? { type: "refusal", category: opts.category, explanation: null } : null,
    container: opts.container ? { id: opts.container, expires_at: "2099-01-01T00:00:00Z" } : null,
    context_management: null,
    usage: usage(opts.usage, opts.webSearches ?? 0),
  } as unknown as BetaMessage;
}

/** an answer in words */
export const says = (value: string, opts: MessageOptions = {}): BetaMessage => message([text(value)], opts);
/** an answer that calls tools */
export const calls = (...blocks: BetaBlock[]): BetaMessage => message(blocks, { stop: "tool_use" });

// ───────────────────────────────────────────────────────────── the loop's request function

/** "hang": says nothing until the turn is stopped; a number of ms: answers after that long (use fake timers) */
export type ScriptedReply = BetaMessage | Error | "hang" | { after: number; reply: BetaMessage } | ((req: ClaudeToolRequest) => ScriptedReply | Promise<ScriptedReply>);

export type CapturedRequest = Omit<ClaudeToolRequest, "signal" | "onText" | "onThinking" | "onBlockStart"> & { signal: AbortSignal };

export type ScriptedClaude = {
  request: typeof claudeToolRequest;
  /** every request as it was sent, copied, so a later change to the history can't hide */
  requests: CapturedRequest[];
  /** answers nobody asked for yet */
  left: () => number;
};

/** answers the turn's requests in order; one request too many fails the test loudly */
export function scriptedClaude(replies: ScriptedReply[], opts: { costUsd?: number } = {}): ScriptedClaude {
  const queue = [...replies];
  const requests: CapturedRequest[] = [];

  const request = async (req: ClaudeToolRequest): Promise<ClaudeToolResponse> => {
    const { signal, onText, onThinking, onBlockStart, ...rest } = req;
    requests.push({ ...structuredClone(rest), signal });
    const stopped = () => new ClaudeError("error", "the request was stopped");
    if (signal.aborted) throw stopped();
    if (!queue.length) throw new Error(`the script has no answer for request ${requests.length}`);

    let reply: ScriptedReply = queue.shift()!;
    while (typeof reply === "function") reply = await reply(req);
    if (reply instanceof Error) throw reply;
    if (reply === "hang" || "after" in reply) {
      const wait = reply === "hang" ? null : reply;
      await new Promise<void>((resolve, reject) => {
        signal.addEventListener("abort", () => reject(stopped()), { once: true });
        if (wait) setTimeout(resolve, wait.after);
      });
      reply = wait!.reply;
    }

    const said = answerText();
    for (const block of reply.content) {
      said.block(block.type);
      onBlockStart?.("name" in block && typeof block.name === "string" ? { type: block.type, name: block.name } : { type: block.type });
      if (block.type === "thinking" && block.thinking) onThinking?.(block.thinking);
      if (block.type !== "text") continue;
      // two deltas a block, as a real stream has several
      const half = Math.ceil(block.text.length / 2);
      for (const delta of [block.text.slice(0, half), block.text.slice(half)]) {
        const soFar = delta && said.add(delta);
        if (soFar) onText?.(delta, soFar);
      }
    }
    const webSearches = reply.usage.server_tool_use?.web_search_requests ?? 0;
    return {
      message: reply,
      model: reply.model,
      costUsd: (opts.costUsd ?? 0.001) + webSearchCostUsd(webSearches),
      ms: 1,
      webSearches,
      fellBack: false,
      flags: { ...req.flags },
    };
  };
  return { request, requests, left: () => queue.length };
}

/** the tool results of the last user message of a request, by call id */
export function toolResults(req: Pick<ClaudeToolRequest, "messages">): Array<{ id: string; text: string; failed: boolean; images: number }> {
  const last = req.messages.at(-1);
  if (!last || last.role !== "user" || typeof last.content === "string") return [];
  return last.content.flatMap((block) => {
    if (block.type !== "tool_result") return [];
    const parts = typeof block.content === "string" ? [{ type: "text" as const, text: block.content }] : (block.content ?? []);
    return [
      {
        id: block.tool_use_id,
        text: parts.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n"),
        failed: block.is_error === true,
        images: parts.filter((part) => part.type === "image").length,
      },
    ];
  });
}

// ───────────────────────────────────────────────────────────── the SDK's stream

type Listener = (...args: never[]) => void;

export type FakeStream = {
  on(event: string, listener: Listener): FakeStream;
  finalMessage(): Promise<BetaMessage>;
  currentMessage: BetaMessage | undefined;
};

/**
 * What client.beta.messages.stream() returns, as far as claude.ts uses it: the events of one answer, then the answer.
 * An Error in place of the answer rejects; `partial` is what had arrived by then. "hang" waits for the signal.
 */
export function fakeStream(outcome: BetaMessage | Error | "hang", opts: { signal?: AbortSignal; aborted?: () => Error; partial?: BetaMessage } = {}): FakeStream {
  const listeners = new Map<string, Listener[]>();
  const emit = (event: string, ...args: unknown[]) => {
    for (const listener of listeners.get(event) ?? []) (listener as (...a: unknown[]) => void)(...args);
  };
  const play = (shown: BetaMessage) => {
    for (const [index, block] of shown.content.entries()) {
      emit("streamEvent", { type: "content_block_start", index, content_block: block }, shown);
      if (block.type === "text") {
        const half = Math.ceil(block.text.length / 2);
        // the SDK's snapshot is this block's text only
        emit("text", block.text.slice(0, half), block.text.slice(0, half));
        if (block.text.length > half) emit("text", block.text.slice(half), block.text);
      } else if (block.type === "thinking" && block.thinking) emit("thinking", block.thinking, block.thinking);
      else if (block.type === "tool_use") emit("inputJson", JSON.stringify(block.input), block.input);
    }
  };
  const stream: FakeStream = {
    currentMessage: undefined,
    on(event, listener) {
      listeners.set(event, [...(listeners.get(event) ?? []), listener]);
      return stream;
    },
    async finalMessage() {
      await Promise.resolve();
      if (outcome === "hang") {
        if (opts.partial) {
          stream.currentMessage = opts.partial;
          play(opts.partial);
        }
        await new Promise<never>((_resolve, reject) => {
          const stop = () => reject(opts.aborted?.() ?? new Error("aborted"));
          if (opts.signal?.aborted) stop();
          else opts.signal?.addEventListener("abort", stop, { once: true });
        });
      }
      if (outcome instanceof Error) {
        if (opts.partial) {
          stream.currentMessage = opts.partial;
          play(opts.partial);
        }
        throw outcome;
      }
      const whole = outcome as BetaMessage;
      stream.currentMessage = whole;
      play(whole);
      return whole;
    },
  };
  return stream;
}
