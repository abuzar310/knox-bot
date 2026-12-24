import { afterEach, describe, expect, it, vi } from "vitest";

const askClaude = vi.hoisted(() => vi.fn());
vi.mock("./claude.js", async (original) => ({ ...(await original<typeof import("./claude.js")>()), askClaude }));

import { classifyMessage, decideFromScores } from "./ai-moderation.js";

afterEach(() => void vi.unstubAllEnvs());

describe("decideFromScores", () => {
  it("removes severe categories whatever the score", () => {
    expect(decideFromScores({ "harassment/threatening": true }, { "harassment/threatening": 0.4 })).toMatchObject({ action: "remove", category: "harassment/threatening" });
    expect(decideFromScores({ "sexual/minors": true }, {})).toMatchObject({ action: "remove" });
  });
  it("removes strong categories only when the model is very sure", () => {
    expect(decideFromScores({ hate: true }, { hate: 0.9 })).toMatchObject({ action: "remove", category: "hate" });
    expect(decideFromScores({ hate: true }, { hate: 0.6 })).toMatchObject({ action: "flag", category: "hate" });
  });
  it("allows ordinary chat", () => {
    expect(decideFromScores({ harassment: false, hate: false }, { harassment: 0.02, hate: 0.01 })).toMatchObject({ action: "allow" });
  });
});

describe("a message checked by Claude", () => {
  it("is a call of the job moderation, for the server it was posted in", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "k");
    vi.stubEnv("AI_PROVIDER", "");
    askClaude.mockResolvedValue({ text: '{"action":"flag","category":"harassment","score":0.6}' });
    expect(await classifyMessage("111111111111111111", "a message to look at")).toEqual({ action: "flag", category: "harassment", score: 0.6 });
    expect(askClaude).toHaveBeenCalledWith(expect.objectContaining({ job: "moderation", guildId: "111111111111111111" }));
  });
});
