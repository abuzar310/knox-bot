// /ask: what reaches the AI, who sees the answer, and what happens when the AI has none.
import { ApplicationCommandOptionType, ChannelType, MessageFlags, type GuildMember, type GuildTextBasedChannel } from "discord.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const ai = vi.hoisted(() => {
  process.env.LOG_LEVEL = "silent";
  delete process.env.AI_AGENT;
  return { start: vi.fn(), chat: vi.fn() };
});
vi.mock("../../../lib/agent/entry.js", async (original) => ({ ...(await original<object>()), startAgentTurn: ai.start }));
vi.mock("../../../lib/assistant/chat.js", async (original) => ({ ...(await original<object>()), conversationalReply: ai.chat }));

import { clearAgentRuntimeForTests, setAgentRuntime } from "../../../lib/agent/runtime.js";
import { createWorld, type World } from "../../../lib/agent/testing/fakes.js";
import { handlePrefixMessage } from "../../../lib/prefix-message.js";
import adminModule from "../index.js";
import { askCommand } from "./ask.js";

let w: World;
beforeEach(() => {
  w = createWorld();
  w.client.commands.set("ask", askCommand);
  w.client.modules.set("admin", adminModule);
  ai.start.mockResolvedValue("handled");
  ai.chat.mockResolvedValue("from the chat before");
});
afterEach(() => {
  ai.start.mockReset();
  ai.chat.mockReset();
  vi.restoreAllMocks();
});

type Given = { question?: string; image?: unknown; private?: boolean; deep?: boolean; member?: GuildMember; channel?: GuildTextBasedChannel };
function use(given: Given = {}) {
  const member = given.member ?? w.members.member;
  const channel = given.channel ?? w.channels.general;
  const steps: Array<[string, any]> = [];
  const interaction: any = {
    guild: w.guild,
    guildId: w.guild.id,
    channel,
    channelId: channel.id,
    member,
    user: member.user,
    memberPermissions: channel.permissionsFor(member),
    deferred: false,
    replied: false,
    options: { getString: () => given.question ?? "who made discord", getAttachment: () => given.image ?? null, getBoolean: (name: string) => (name === "deep" ? given.deep : given.private) ?? null },
    deferReply: async (o: unknown) => {
      steps.push(["defer", o]);
      interaction.deferred = true;
    },
    editReply: async (o: unknown) => void steps.push(["edit", o]),
  };
  return { interaction, steps, run: async () => askCommand.execute(interaction, { client: w.client } as never) };
}
const started = () => ai.start.mock.calls[0]![0];

describe("/ask", () => {
  it("is a command for every member, with a question, a picture and a private answer", () => {
    const json = askCommand.data.toJSON();
    expect(askCommand).toMatchObject({ moduleId: "admin", guildOnly: true, requiredRank: "member" });
    expect(json.default_member_permissions ?? null).toBeNull();
    expect(json.options!.map((o) => [o.name, o.type, o.required ?? false])).toEqual([
      ["question", ApplicationCommandOptionType.String, true],
      ["file", ApplicationCommandOptionType.Attachment, false],
      ["private", ApplicationCommandOptionType.Boolean, false],
      ["deep", ApplicationCommandOptionType.Boolean, false],
    ]);
    expect(adminModule.commands).toContain(askCommand);
  });

  it("hands the question and the picture to the AI", async () => {
    const image = { id: "1" };
    const a = use({ image });
    await a.run();
    expect(started()).toMatchObject({ client: w.client, text: "who made discord", entry: "slash_ask", private: false, source: { kind: "interaction", attachment: image } });
    expect(started().source.interaction).toBe(a.interaction);
    // the AI defers and answers by itself
    expect(a.steps).toEqual([]);
  });

  it("asks the stronger model with deep:True, and is answered the normal way past its limits", async () => {
    await use().run();
    expect(started().profile).toBeUndefined();
    ai.start.mockClear();
    await use({ deep: true }).run();
    // the AI isn't running in this world: nothing of it is loaded, and the chat from before may answer
    expect(started()).not.toHaveProperty("profile");
    setAgentRuntime({ registry: {} as never, store: w.store });
    vi.stubEnv("ANTHROPIC_API_KEY", "test");
    vi.stubEnv("AI_DEEP_DAILY_USD", "0");
    try {
      ai.start.mockClear();
      await use({ deep: true, private: true }).run();
      expect(started()).toMatchObject({ label: "deep", private: true, profile: { job: "deep" } });
      expect(await started().profile.allowed()).toEqual({ go: "plain", line: "Answered the normal way: Think harder isn't available right now." });
    } finally {
      clearAgentRuntimeForTests();
      vi.unstubAllEnvs();
    }
  });

  it("answers in private when asked to, and where the member could not have written", async () => {
    const news = w.home.addChannel({ name: "news", type: ChannelType.GuildAnnouncement }) as GuildTextBasedChannel;
    const readOnly = w.home.addChannel({ name: "info", overwrites: [{ id: w.guild.id, deny: ["SendMessages"] }] }) as GuildTextBasedChannel;
    const rules = w.home.addChannel({ name: "rules" }) as GuildTextBasedChannel;
    w.guild.rulesChannelId = rules.id;
    const underRules = w.home.addThread({ name: "why", parentId: rules.id });
    const everyone = w.guild.roles.everyone;
    w.home.setPerms(everyone.id, ["ViewChannel", "SendMessages", "SendMessagesInThreads", "ReadMessageHistory"]);
    const cases: Array<[string, Given, boolean]> = [
      ["a normal channel", {}, false],
      ["private:true", { private: true }, true],
      ["an announcement channel", { channel: news }, true],
      ["a read-only channel", { channel: readOnly }, true],
      ["the rules", { channel: rules }, true],
      ["a thread under the rules", { channel: underRules }, true],
      ["a thread", { channel: w.threads.open }, false],
    ];
    for (const [what, given, expected] of cases) {
      ai.start.mockClear();
      await use(given).run();
      expect([what, started().private]).toEqual([what, expected]);
    }
    // threads have a permission of their own
    w.home.setPerms(everyone.id, ["ViewChannel", "SendMessages", "ReadMessageHistory"]);
    ai.start.mockClear();
    await use({ channel: w.threads.open }).run();
    expect(started().private).toBe(true);
  });

  it("answers as the chat did while the AI can't, after deferring", async () => {
    ai.start.mockResolvedValue("legacy");
    const a = use({ private: true });
    const settings = vi.spyOn(w.client.guildConfig, "get").mockImplementation(async (id) => {
      a.steps.push(["settings", null]);
      return w.client.guildConfig.peek(id)!;
    });
    await a.run();
    expect(a.steps).toEqual([["defer", { flags: MessageFlags.Ephemeral }], ["settings", null], ["edit", { content: "from the chat before", allowedMentions: { parse: [] } }]]);
    expect(settings).toHaveBeenCalled();
    expect(ai.chat).toHaveBeenCalledWith(expect.objectContaining({ alwaysAnswer: true, text: "who made discord", speakerId: w.members.member.id }));
  });

  it("never leaves the asker waiting when there is no answer at all", async () => {
    ai.start.mockResolvedValue("legacy");
    ai.chat.mockResolvedValue(null);
    const a = use();
    await a.run();
    expect(a.steps.at(-1)).toEqual(["edit", expect.objectContaining({ content: expect.stringMatching(/can't answer that right now/) })]);
  });

  describe("typed as ?ask", () => {
    const type = async (content: string) => {
      const id = w.home.addMessage(w.channels.general.id, { authorId: w.members.member.id, content, at: Date.now() });
      const message = await w.channels.general.messages.fetch(id);
      w.rest.clear();
      await handlePrefixMessage(message, w.client);
      return message;
    };
    const posts = () => w.discord.postsIn(w.channels.general.id).map((body) => body.content);

    it("is answered like any other message", async () => {
      const message = await type("?ask who made discord");
      expect(started()).toMatchObject({ text: "who made discord", entry: "prefix", private: false, source: { kind: "message" } });
      expect(started().source.message.id).toBe(message.id);
      expect(posts()).toEqual([]);
      ai.start.mockClear();
      await type("?ask true or false: the earth is flat");
      expect(started().text).toBe("true or false: the earth is flat");
    });

    it("says that only the slash command can answer in private", async () => {
      await type("?ask private:true who made discord");
      expect(ai.start).not.toHaveBeenCalled();
      expect(posts()).toEqual([expect.stringMatching(/`\/ask private:True`/)]);
    });

    it("falls back to the chat", async () => {
      ai.start.mockResolvedValue("legacy");
      await type("?ask who made discord");
      expect(posts()).toEqual(["from the chat before"]);
    });
  });
});

describe("with AI_AGENT=off", () => {
  it("there is no /ask and no /ai, and nothing listens for replies", async () => {
    vi.stubEnv("AI_AGENT", "off");
    vi.resetModules();
    const { default: before } = (await import("../index.js")) as { default: typeof adminModule };
    vi.unstubAllEnvs();
    expect(before.commands.map((command) => command.data.name)).toEqual(["set-rank-role", "safety", "zaru"]);
    expect(before.events).toHaveLength(1);
    expect(adminModule.commands.map((command) => command.data.name)).toEqual(["set-rank-role", "safety", "zaru", "ask", "ai"]);
    expect(adminModule.events).toHaveLength(2);
  });
});
