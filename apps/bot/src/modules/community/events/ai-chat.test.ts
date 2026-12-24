import { afterEach, describe, expect, it, vi } from "vitest";

const ai = vi.hoisted(() => {
  process.env.LOG_LEVEL = "silent";
  return { ready: true, start: vi.fn(async () => "handled"), join: vi.fn(async () => "handled"), old: vi.fn(async () => null) };
});
vi.mock("../../../lib/agent/entry.js", async (original) => ({ ...(await original<object>()), agentReady: () => ai.ready, startAgentTurn: ai.start }));
vi.mock("../../../lib/agent/burst.js", () => ({ joinBurst: ai.join }));
vi.mock("../../../lib/assistant/chat.js", async (original) => ({ ...(await original<object>()), conversationalReply: ai.old }));

import { createWorld } from "../../../lib/agent/testing/fakes.js";
import { aiChatEvent, onCooldown } from "./ai-chat.js";

describe("AI chat channel cooldown (ai-chat-20)", () => {
  it("holds a member for 3 s, then lets them talk again", () => {
    const map = new Map<string, number>();
    const t = 1_800_000_000_000;
    expect(onCooldown("c:u", t, map)).toBe(false);
    expect(onCooldown("c:u", t + 1_000, map)).toBe(true);
    expect(onCooldown("c:u", t + 3_000, map)).toBe(false);
  });

  it("drops cooldowns that ran out instead of keeping everyone who ever spoke", () => {
    const map = new Map<string, number>();
    const t = 1_800_000_000_000;
    for (let n = 0; n < 250; n += 1) onCooldown(`c:${n}`, t, map);
    expect(onCooldown("c:late", t + 10_000, map)).toBe(false);
    expect(map.size).toBe(1);
  });
});

describe("a message in the AI channel", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    for (const mock of [ai.start, ai.join, ai.old]) mock.mockClear();
    ai.ready = true;
  });
  async function write(content: string, { file = false, channel = "ai" as "ai" | "other" } = {}) {
    vi.stubEnv("ANTHROPIC_API_KEY", "test");
    const w = createWorld();
    w.settings.features.aiChatChannelId = channel === "ai" ? w.channels.general.id : w.channels.staff.id;
    const message = await w.channels.general.messages.fetch(w.home.addMessage(w.channels.general.id, { authorId: w.members.member.id, content }));
    if (!content.trim()) message.content = "";
    if (file) message.attachments.set("1", { id: "1", name: "a.png" } as never);
    await aiChatEvent.execute(message as never);
    return [ai.join, ai.start, ai.old].map((mock) => mock.mock.calls.length);
  }

  it("waits with others of the same person, a picture without words too", async () => {
    expect(await write("which laptop")).toEqual([1, 0, 0]);
    expect(await write(" ", { file: true })).toEqual([2, 0, 0]);
  });

  it("is answered on its own when waiting is switched off or answers are not the new AI's", async () => {
    vi.stubEnv("AI_BURST_MS", "0");
    expect(await write("which laptop")).toEqual([0, 1, 0]);
    vi.stubEnv("AI_BURST_MS", "");
    vi.stubEnv("AI_AGENT", "staff");
    expect(await write("which laptop")).toEqual([0, 2, 0]);
  });

  it("goes to the chat from before while the AI isn't there, and a picture without words to nobody", async () => {
    ai.ready = false;
    expect(await write("which laptop")).toEqual([0, 0, 1]);
    expect(await write(" ", { file: true })).toEqual([0, 0, 1]);
  });

  it("never waits when it is for somebody else: another channel, a command, an order", async () => {
    expect(await write("which laptop", { channel: "other" })).toEqual([0, 0, 0]);
    for (const other of ["?help", "zaru, lock this channel", " "]) expect(await write(other)).toEqual([0, 0, 0]);
  });
});
