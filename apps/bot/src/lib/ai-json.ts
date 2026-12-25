// One structured question to whichever AI key the host has (Claude, OpenAI or Gemini), answered as JSON.
// Claude goes through ./claude.ts (official SDK, structured outputs, cost ceiling); the others are plain HTTP.
import { HttpError, fetchJson } from "./feeds/http.js";
import { aiProvider } from "./ai-moderation.js";
import { ClaudeError, askClaude } from "./claude.js";
import { logger } from "../logger.js";

export type JsonSchema = Record<string, unknown>;

type GeminiPart = { text?: string; thought?: boolean };

/** the spoken JSON, skipping a thought part that would otherwise swallow the object */
export function geminiAnswerText(parts: GeminiPart[] | undefined): string {
  const list = parts ?? [];
  const spoken = list.filter((part) => part.thought !== true && part.text);
  const use = spoken.length ? spoken : list;
  return use.map((part) => part.text ?? "").join("");
}

/** first complete object, so a second JSON blob or a trailing note does not break the parse */
export function extractJson(raw: string): unknown {
  const text = raw.trim().replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/, "");
  const start = text.indexOf("{");
  if (start < 0) throw new Error("no JSON object in the answer");
  let depth = 0;
  let inString = false;
  let escape = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escape) escape = false;
      else if (ch === "\\") escape = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return JSON.parse(text.slice(start, i + 1));
    }
  }
  throw new Error("no JSON object in the answer");
}

export type AskOptions = {
  /**
   * false = JSON mode without Gemini's constrained decoding, the schema goes in as text instead. The lite model fills a
   * schema of many optional properties badly (it skips the ones ordered before the one it "thinks of" first and pads the
   * rest with empty values); given worked examples it writes the same JSON correctly on its own.
   */
  enforceSchema?: boolean;
  /** what Claude is asked for: planning staff instructions (default) or reading a whole server */
  job?: "plan" | "scan";
  /** the server the question is about; null only when it belongs to none */
  guildId: string | null;
};

/** worth one more try after a short pause: rate limit, overload, a dropped connection, or our own timeout */
function transient(err: unknown) {
  if (err instanceof HttpError) return err.status === 429 || err.status === 500 || err.status === 503 || err.status === 504;
  if (err instanceof Error) return err.name === "TimeoutError" || err.name === "AbortError" || /fetch failed|socket|ECONNRESET|other side closed/i.test(err.message);
  return false;
}

const schemaText = (schema: JsonSchema) => JSON.stringify(schema, (key, value: unknown) => (key === "propertyOrdering" ? undefined : value));

/** which model each provider uses: "chat" is the stronger one ZARU talks with, "fast" the cheap one for moderation and planning */
export type ModelTier = "chat" | "fast";
const CHAT_MODELS = {
  // gemini-3-flash-preview: ~3x faster than flash-lite and more capable, reliable on the free key (tested 2026-11-18)
  gemini: process.env.GEMINI_CHAT_MODEL || "gemini-3-flash-preview",
  openai: process.env.OPENAI_CHAT_MODEL || "gpt-4.1",
} as const;
const FAST_MODELS = {
  gemini: process.env.GEMINI_FAST_MODEL || "gemini-flash-lite-latest",
  openai: process.env.OPENAI_FAST_MODEL || "gpt-4.1-mini",
} as const;
/** Gemini and OpenAI only: Claude's model and effort per job are chosen in claude.ts */
function modelFor(provider: "gemini" | "openai", tier: ModelTier): string {
  return (tier === "chat" ? CHAT_MODELS : FAST_MODELS)[provider];
}

/** Gemini 2.5 and 3+ "think" before answering, which spends the token budget; a chat reply wants the budget for words */
const isThinkingGemini = (model: string) => /gemini-(?:2\.5|[3-9])/.test(model);

/**
 * a plain conversational answer from whichever AI key the host has; null when none is set or the call fails.
 * temperature reaches Gemini and OpenAI only: current Claude models reject sampling parameters.
 */
export async function askText(system: string, user: string, maxTokens = 500, temperature = 0.7, tier: ModelTier = "fast", guildId: string | null): Promise<string | null> {
  const provider = aiProvider();
  if (!provider) return null;
  if (provider === "anthropic") {
    try {
      return (await askClaude({ job: "chat", system, user, answerTokens: maxTokens, guildId })).text;
    } catch {
      return null; // claude.ts has logged why
    }
  }

  const run = async (model: string): Promise<string> => {
    if (provider === "gemini") {
      const generationConfig: Record<string, unknown> = { maxOutputTokens: maxTokens, temperature };
      // without this a thinking model burns the budget on thought and returns a half-finished reply or nothing
      if (isThinkingGemini(model)) generationConfig.thinkingConfig = { thinkingBudget: 0 };
      const res = await fetchJson<{ candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }> }>(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-goog-api-key": process.env.GEMINI_API_KEY ?? "" },
        body: JSON.stringify({ systemInstruction: { parts: [{ text: system }] }, contents: [{ role: "user", parts: [{ text: user }] }], generationConfig }),
        timeoutMs: 60_000,
      });
      return res.candidates?.[0]?.content?.parts?.map((p) => p.text ?? "").join("").trim() ?? "";
    }
    const res = await fetchJson<{ choices?: Array<{ message?: { content?: string } }> }>("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${process.env.OPENAI_API_KEY}` },
      body: JSON.stringify({ model, max_tokens: maxTokens, temperature, messages: [{ role: "system", content: system }, { role: "user", content: user }] }),
      timeoutMs: 45_000,
    });
    return res.choices?.[0]?.message?.content?.trim() ?? "";
  };

  // one call to a model, with a single retry on a passing error; null on a real failure or an empty reply
  const attempt = async (model: string): Promise<string | null> => {
    const started = Date.now();
    try {
      const text = await run(model);
      logger.info({ provider, model, tier, ms: Date.now() - started, empty: !text }, "ai text");
      return text || null;
    } catch (err) {
      if (!transient(err)) {
        logger.warn({ err, provider, model }, "ai text failed");
        return null;
      }
      await new Promise((r) => setTimeout(r, 2_000));
      try {
        const text = await run(model);
        return text || null;
      } catch (e) {
        logger.warn({ err: e, provider, model }, "ai text failed after retry");
        return null;
      }
    }
  };

  const chatModel = modelFor(provider, tier);
  const answer = await attempt(chatModel);
  if (answer) return answer;
  // the chat model failed or said nothing: fall back to the cheap model, so this is never worse than before the split
  const fastModel = modelFor(provider, "fast");
  if (tier === "chat" && fastModel !== chatModel) {
    logger.info({ provider, from: chatModel, to: fastModel }, "chat model gave nothing; falling back to fast");
    return attempt(fastModel);
  }
  return null;
}

/** null when no provider is configured or the call failed; callers fall back to rules */
export async function askJson<T>(system: string, user: string, schema: JsonSchema, maxTokens = 2000, options: AskOptions): Promise<T | null> {
  const provider = aiProvider();
  if (!provider) return null;
  const { enforceSchema: enforce = true, job = "plan", guildId = null } = options ?? {};
  try {
    if (provider === "gemini") {
      // the fast model (GEMINI_FAST_MODEL, default the lite one) is the fastest this key has (a few seconds to ~20 s
      // depending on Google's load); the standard "thinking" model took minutes and is often overloaded (it also
      // rejects a thinking-off flag, so none is sent)
      const model = modelFor("gemini", "fast");
      const ask = () =>
        fetchJson<{ candidates?: Array<{ finishReason?: string; content?: { parts?: GeminiPart[] } }> }>(
          `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
          {
            method: "POST",
            headers: { "content-type": "application/json", "x-goog-api-key": process.env.GEMINI_API_KEY ?? "" },
            body: JSON.stringify({
              systemInstruction: { parts: [{ text: enforce ? system : `${system}\nAnswer with one JSON object matching this schema: ${schemaText(schema)}` }] },
              contents: [{ role: "user", parts: [{ text: user }] }],
              generationConfig: { responseMimeType: "application/json", ...(enforce ? { responseSchema: schema } : {}), maxOutputTokens: maxTokens, temperature: 0.2 },
            }),
            timeoutMs: 60_000,
          },
        );
      let res: Awaited<ReturnType<typeof ask>>;
      try {
        res = await ask();
      } catch (err) {
        // the free tier answers 429/503 or drops the connection now and then; one more try usually goes through
        if (!transient(err)) throw err;
        logger.debug({ err }, "gemini call failed once; retrying");
        await new Promise((resolve) => setTimeout(resolve, 3_000));
        res = await ask();
      }
      const read = (body: Awaited<ReturnType<typeof ask>>) => {
        const text = geminiAnswerText(body.candidates?.[0]?.content?.parts);
        try {
          return extractJson(text) as T;
        } catch (err) {
          logger.warn(
            { err, finishReason: body.candidates?.[0]?.finishReason, chars: text.length, snippet: text.slice(0, 180).replace(/\s+/g, " ") },
            "gemini json parse failed",
          );
          throw err;
        }
      };
      try {
        return read(res);
      } catch {
        // a second object used to break the parse; one more call usually comes back as a single object
        await new Promise((resolve) => setTimeout(resolve, 1_000));
        return read(await ask());
      }
    }
    if (provider === "openai") {
      const res = await fetchJson<{ choices?: Array<{ message?: { content?: string } }> }>("https://api.openai.com/v1/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${process.env.OPENAI_API_KEY}` },
        body: JSON.stringify({
          model: modelFor("openai", "fast"),
          response_format: { type: "json_object" },
          max_tokens: maxTokens,
          temperature: 0.2,
          messages: [
            { role: "system", content: `${system}\nAnswer with JSON matching this schema: ${schemaText(schema)}` },
            { role: "user", content: user },
          ],
        }),
        timeoutMs: 45_000,
      });
      return extractJson(res.choices?.[0]?.message?.content ?? "") as T;
    }
    // Claude: structured outputs guarantee one object matching the schema; the system prompt is the same on every
    // call, so it is cached
    const answer = await askClaude({ job, system, stableSystem: true, user, answerTokens: maxTokens, schema, guildId });
    return extractJson(answer.text) as T;
  } catch (err) {
    // claude.ts has already logged a Claude failure with its reason
    if (err instanceof ClaudeError) logger.debug({ reason: err.reason, provider }, "ai json question failed; using rules instead");
    else logger.warn({ err, provider }, "ai json question failed; using rules instead");
    return null;
  }
}
