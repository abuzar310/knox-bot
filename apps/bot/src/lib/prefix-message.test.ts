import { beforeEach, describe, expect, it, vi } from "vitest";
import { Collection } from "discord.js";
import type { KnoxClient } from "../client.js";

vi.mock("./prefix-zaru.js", () => ({ handlePrefixZaruChat: vi.fn(async () => undefined), prefixGamesHint: vi.fn(() => ({})), sentenceForAi: vi.fn(async () => null) }));
vi.mock("./agent/entry.js", () => ({ agentReady: vi.fn(() => false) }));
vi.mock("./assistant/run.js", () => ({ mayCommand: vi.fn(async () => false) }));
vi.mock("./music-request.js", () => ({ runMusicAsk: vi.fn(async () => false) }));
vi.mock("../interactions/command-dispatch.js", () => ({ executeChatCommand: vi.fn(async () => undefined) }));
vi.mock("../modules/admin/events/assistant.js", () => ({
  // the assistant's own reading of "zaru, …" (modules/admin/events/assistant.ts)
  extractInstruction: (content: string) => content.trim().match(/^zaru[,:!]?\s+(.+)$/is)?.[1]?.trim() || null,
}));

const { catchUpRecentPrefix, handlePrefixMessage, noteLiveMessage, prefixRouterTakes } = await import("./prefix-message.js");
const { handlePrefixZaruChat, sentenceForAi } = await import("./prefix-zaru.js");
const { agentReady } = await import("./agent/entry.js");
const { executeChatCommand } = await import("../interactions/command-dispatch.js");
const chat = vi.mocked(handlePrefixZaruChat);

const snowflake = (ms: number) => ((BigInt(ms) - 1420070400000n) << 22n).toString();
let seq = 0;

function setup(texts: string[], admin = true) {
  const cached = { settings: { features: { commandPrefix: "!" }, moduleFlags: { admin }, embedColor: "#000000" }, permissionRows: [] };
  const guild: Record<string, unknown> = { id: "g1", members: { fetch: async () => undefined } };
  const base = Date.now() - 60_000;
  const messages = texts.map((content) => {
    seq += 1;
    const at = base + seq;
    return {
      id: snowflake(at),
      content,
      createdTimestamp: at,
      author: { id: "u1", bot: false },
      webhookId: null,
      guild,
      member: {},
      reference: null,
      reply: vi.fn(async () => undefined),
    };
  });
  const channel = {
    id: "c1",
    isTextBased: () => true,
    isDMBased: () => false,
    isThread: () => false,
    lastMessageId: messages.at(-1)!.id,
    messages: { fetch: async () => new Collection(messages.map((m) => [m.id, m])) },
  };
  guild.channels = { cache: new Collection([["c1", channel]]) };
  const client = {
    user: { id: "bot" },
    guilds: { cache: new Collection([["g1", guild]]) },
    guildConfig: { peek: () => cached, get: vi.fn(async () => cached) },
    commands: new Collection(),
  } as unknown as KnoxClient;
  return { client, messages };
}

beforeEach(() => chat.mockClear());

describe("catch-up after a reconnect", () => {
  it("replays a command the gateway never delivered, once", async () => {
    const { client } = setup(["!what can I play"]);
    await catchUpRecentPrefix(client);
    expect(chat).toHaveBeenCalledTimes(1);
    expect(chat.mock.calls[0]![2]).toBe("what can I play");
    await catchUpRecentPrefix(client);
    expect(chat).toHaveBeenCalledTimes(1);
  });

  it("never replays a message delivered live, even while it is still being planned (core-6)", async () => {
    const { client, messages } = setup(["!create a channel for memes"]);
    noteLiveMessage(messages[0]!.id);
    await catchUpRecentPrefix(client);
    expect(chat).not.toHaveBeenCalled();
  });

  it("skips what ZARU ignores live: 'zaru hi' and anything with the Admin module off (ai-chat-19)", async () => {
    await catchUpRecentPrefix(setup(["zaru hi"]).client);
    await catchUpRecentPrefix(setup(["zaru, how are you"], false).client);
    expect(chat).not.toHaveBeenCalled();
    await catchUpRecentPrefix(setup(["zaru, how are you"]).client);
    expect(chat).toHaveBeenCalledTimes(1);
    expect(chat.mock.calls[0]![2]).toBe("how are you");
  });

  it("gives the AI a missed sentence that starts with a command's name, as it does live", async () => {
    const { client } = setup(["zaru lock this channel, they are fighting"]);
    client.commands.set("lock", { data: { name: "lock", toJSON: () => ({}) } } as never);
    vi.mocked(sentenceForAi).mockResolvedValueOnce({ text: "lock this channel, they are fighting", entry: "zaru_word" });
    await catchUpRecentPrefix(client);
    expect(chat.mock.calls.map((call) => call[2])).toEqual(["lock this channel, they are fighting"]);
    expect(executeChatCommand).not.toHaveBeenCalled();
  });

  it("leaves what Discord wrote alone while the AI is on, as it does live", async () => {
    const thread = () => {
      const { client, messages } = setup(["zaru, what is this thread about"]);
      Object.assign(messages[0]!, { system: true });
      return client;
    };
    vi.mocked(agentReady).mockReturnValueOnce(true);
    await catchUpRecentPrefix(thread());
    expect(chat).not.toHaveBeenCalled();
    // with AI_AGENT=off it is answered as before
    await catchUpRecentPrefix(thread());
    expect(chat).toHaveBeenCalledTimes(1);
  });

  it("a message the catch-up already ran is not run again when the gateway delivers it late", async () => {
    const { client, messages } = setup(["!tell me a joke"]);
    await catchUpRecentPrefix(client);
    expect(chat).toHaveBeenCalledTimes(1);
    await handlePrefixMessage(messages[0] as never, client);
    expect(chat).toHaveBeenCalledTimes(1);
  });
});

describe("prefixRouterTakes (ai-chat-7)", () => {
  it("covers the custom prefix, the ever-present ?, a mention and a bare zaru", () => {
    const { client } = setup(["x"]);
    expect(prefixRouterTakes("!help", "!", client)).toBe(true);
    expect(prefixRouterTakes("?help", "!", client)).toBe(true);
    expect(prefixRouterTakes("<@bot> help", "!", client)).toBe(true);
    expect(prefixRouterTakes("zaru", "!", client)).toBe(true);
    expect(prefixRouterTakes("what's the server about?", "!", client)).toBe(false);
  });
});
