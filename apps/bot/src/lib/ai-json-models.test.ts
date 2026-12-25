import { afterEach, describe, expect, it, vi } from "vitest";

const fetchJson = vi.fn();
vi.mock("./feeds/http.js", () => ({ HttpError: class extends Error {}, fetchJson }));

/** askJson as loaded with these environment variables (the model names are read when the module loads) */
async function load(env: Record<string, string>) {
  vi.resetModules();
  for (const key of ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GEMINI_API_KEY", "AI_PROVIDER"]) vi.stubEnv(key, "");
  for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
  return (await import("./ai-json.js")).askJson;
}

afterEach(() => {
  vi.unstubAllEnvs();
  fetchJson.mockReset();
});

describe("askJson uses the configured fast model (ai-chat-18)", () => {
  it("Gemini: GEMINI_FAST_MODEL, not a hard-coded id", async () => {
    const askJson = await load({ GEMINI_API_KEY: "k", GEMINI_FAST_MODEL: "gemini-test-fast" });
    fetchJson.mockResolvedValue({ candidates: [{ content: { parts: [{ text: '{"ok":true}' }] } }] });
    expect(await askJson("sys", "user", { type: "object" }, 2000, { guildId: null })).toEqual({ ok: true });
    expect(fetchJson.mock.calls[0]![0]).toContain("/models/gemini-test-fast:generateContent");
  });

  it("OpenAI: OPENAI_FAST_MODEL, not a hard-coded id", async () => {
    const askJson = await load({ OPENAI_API_KEY: "k", OPENAI_FAST_MODEL: "gpt-test-mini" });
    fetchJson.mockResolvedValue({ choices: [{ message: { content: '{"ok":true}' } }] });
    expect(await askJson("sys", "user", { type: "object" }, 2000, { guildId: null })).toEqual({ ok: true });
    expect(JSON.parse(fetchJson.mock.calls[0]![1].body).model).toBe("gpt-test-mini");
  });
});
