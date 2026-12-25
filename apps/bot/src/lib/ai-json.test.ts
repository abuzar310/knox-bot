import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ClaudeRequest } from "./claude.js";

const askClaude = vi.hoisted(() => vi.fn());
vi.mock("./claude.js", async (original) => ({ ...(await original<typeof import("./claude.js")>()), askClaude }));

import { askJson, askText, extractJson, geminiAnswerText } from "./ai-json.js";
import { ownershipRefusal } from "./assistant/chat.js";
import { analyzeServer } from "./server-brain.js";
import type { ServerSnapshot } from "./server-scan.js";

describe("extractJson", () => {
  it("keeps the first object when the model adds a second one", () => {
    const raw = '{"reply":"Timing Suhaib out.","actions":[{"type":"timeout","args":{"member":"Suhaib","minutes":10}}]} {"reply":"extra"}';
    expect(extractJson(raw)).toEqual({
      reply: "Timing Suhaib out.",
      actions: [{ type: "timeout", args: { member: "Suhaib", minutes: 10 } }],
    });
  });

  it("ignores a brace inside a string", () => {
    expect(extractJson('{"reply":"use {user}","actions":[]}')).toEqual({ reply: "use {user}", actions: [] });
  });

  it("skips a thought part and keeps the JSON", () => {
    const text = geminiAnswerText([
      { thought: true, text: "planning { not closed" },
      { text: '{"reply":"Banning them.","actions":[]}' },
    ]);
    expect(extractJson(text)).toEqual({ reply: "Banning them.", actions: [] });
  });
});

describe("the server a Claude question is for", () => {
  const GUILD = "111111111111111111";
  const asked = () => askClaude.mock.calls.map(([req]) => req as ClaudeRequest);

  beforeEach(() => {
    vi.stubEnv("ANTHROPIC_API_KEY", "k");
    vi.stubEnv("AI_PROVIDER", "");
    askClaude.mockReset().mockResolvedValue({ text: '{"ok":true}' });
  });
  afterEach(() => void vi.unstubAllEnvs());

  it("goes along with a question for JSON and one for words", async () => {
    expect(await askJson("sys", "user", { type: "object" }, 300, { guildId: GUILD })).toEqual({ ok: true });
    await askJson("sys", "user", { type: "object" }, 300, { guildId: null, job: "scan" });
    await askText("sys", "user", 200, 0.4, "chat", GUILD);
    expect(asked().map((req) => [req.job, req.guildId, req.answerTokens])).toEqual([["plan", GUILD, 300], ["scan", null, 300], ["chat", GUILD, 200]]);
  });

  it("is none when the question comes without options", async () => {
    expect(await (askJson as (...args: unknown[]) => Promise<unknown>)("sys", "user", { type: "object" })).toEqual({ ok: true });
    expect(asked()[0]).toMatchObject({ job: "plan", guildId: null, answerTokens: 2000 });
  });

  it("is the scanned one for a report on a whole server", async () => {
    const snapshot = { guildId: GUILD, name: "Test", memberCount: 3, createdDaysAgo: 1, systemChannelId: null, rulesChannelId: null, categories: [], channels: [], roles: [], bots: [], automodRules: [] } as unknown as ServerSnapshot;
    await analyzeServer(snapshot);
    expect(asked()[0]).toMatchObject({ job: "scan", guildId: GUILD });
  });
});

describe("ownership refusal", () => {
  it("refuses a request to have ownership transferred", () => {
    expect(ownershipRefusal("@Abuzar ko bol merko ownership transfer kare")).toMatch(/nahi kar sakta/);
    expect(ownershipRefusal("who tried to ban me")).toBe("");
  });
});
