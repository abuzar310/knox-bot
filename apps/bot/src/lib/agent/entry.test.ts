// Every way of talking to ZARU, from the message to what people see: which of them reach the AI, in which mode, and
// what happens when it is off, not started, resting or not allowed. Messages go through the bot's own handlers; Discord
// and the store are stand-ins, and Claude answers from a script.
import path from "node:path";
import { ChannelType, MessageFlags, MessageReferenceType, MessageType, type ChatInputCommandInteraction, type GuildMember, type GuildTextBasedChannel, type Message } from "discord.js";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const claude = vi.hoisted(() => {
  process.env.AI_SPEND_FILE = `${process.env.TMPDIR ?? process.env.TEMP ?? "/tmp"}/zaru-entry-${process.pid}.json`;
  process.env.LOG_LEVEL = "silent";
  // some terminals set it for their own use
  delete process.env.AI_AGENT;
  return { request: vi.fn(), ask: vi.fn() };
});
vi.mock("../claude.js", async (original) => ({ ...(await original<typeof import("../claude.js")>()), claudeToolRequest: claude.request, askClaude: claude.ask }));
// settings are saved in the world's own config instead of the database
vi.mock("../../config/save-settings.js", async (original) => ({ ...(await original<object>()), persistGuildSettings: (await import("./tools/content/testing/settings.js")).saveInPlace }));

import { guardAcks } from "../../interactions/ack-guard.js";
import { aiPolicies } from "@knox/db";
import { loadModules } from "../../load/modules.js";
import { logger } from "../../logger.js";
import { agentContinueEvent } from "../../modules/admin/events/agent-continue.js";
import { assistantEvent } from "../../modules/admin/events/assistant.js";
import { aiChatEvent } from "../../modules/community/events/ai-chat.js";
import { SETTINGS_LOADING_REASON, markConfigUnknown } from "../../permissions/resolve.js";
import type { KnoxCommand } from "../../types.js";
import { runPending } from "../assistant/run.js";
import { NO_MOD_POWER } from "../assistant/discord-perm.js";
import { catchUpRecentPrefix, handlePrefixMessage } from "../prefix-message.js";
import { routeZaruSentence, sentenceForAi } from "../prefix-zaru.js";
import { resetCapsForTests } from "./caps.js";
import {
  agentReady,
  forgetAnswersForTests,
  hasRunningTurn,
  isQuestion,
  isStop,
  isThanks,
  knownAnswer,
  labelled,
  loadAgentTurn,
  rememberAnswer,
  startAgentTurn,
  stopRunningTurns,
  withoutLabel,
  type AgentTurnInput,
} from "./entry.js";
import { guildAiPolicy } from "./flags.js";
import { control } from "./areas/control.js";
import { forgetGovernance } from "./governance/policy-cache.js";
import { resetReachForTests, setReach } from "./reach.js";
import { createRegistry } from "./registry.js";
import { resetRestGuardForTests } from "./rest-guard.js";
import { clearAgentRuntimeForTests, setAgentRuntime } from "./runtime.js";
import { createWorld, nextId, type World } from "./testing/fakes.js";
import { calls, says, scriptedClaude, toolResults, toolUse, type ScriptedClaude, type ScriptedReply } from "./testing/fake-claude.js";
import { AGENT_TOOLS } from "./tools/index.js";
import { resetTurnsForTests } from "./turn.js";
import type { AnyAgentTool, TurnEntry } from "./types.js";
import { HELD_NOTICE, resetLeakGuardForTests } from "./ui/leak-guard.js";
import { registerRunningPlan, resetRunningForTests } from "./ui/running.js";
import { resetSchedulerForTests } from "./ui/scheduler.js";

const registry = createRegistry(AGENT_TOOLS as readonly AnyAgentTool[], { env: {} });
let commands: KnoxCommand[] = [];
let w: World;
let script: ScriptedClaude;

/** what Claude answers to this turn's requests, in order */
const answers = (...replies: ScriptedReply[]): void => {
  script = scriptedClaude(replies);
  claude.request.mockImplementation(script.request);
};

beforeAll(async () => {
  commands = (await loadModules(path.join(import.meta.dirname, "../../modules"))).flatMap((mod) => mod.commands);
  await loadAgentTurn();
}, 60_000);

beforeEach(() => {
  vi.stubEnv("ANTHROPIC_API_KEY", "test");
  for (const name of ["AI_AGENT", "AI_PROVIDER", "GEMINI_API_KEY", "OPENAI_API_KEY", "AI_HOME_GUILDS", "AI_AGENT_GUILDS"]) vi.stubEnv(name, "");
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  w = createWorld();
  for (const command of commands) w.client.commands.set(command.data.name, command);
  setAgentRuntime({ registry, store: w.store });
  claude.ask.mockResolvedValue({ text: "from the chat before" });
  answers();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  claude.request.mockReset();
  claude.ask.mockReset();
  resetSchedulerForTests();
  resetLeakGuardForTests();
  resetRunningForTests();
  resetRestGuardForTests();
  resetCapsForTests();
  resetTurnsForTests();
  clearAgentRuntimeForTests();
  forgetAnswersForTests();
});

// ───────────────────────────────────────────────────────────── helpers

/** waits for this while time passes: posts and edits may wait for their turn */
async function done<T>(work: Promise<T>): Promise<T> {
  let over = false;
  const watched = work.finally(() => (over = true));
  watched.catch(() => undefined);
  for (let i = 0; i < 300 && !over; i++) await vi.advanceTimersByTimeAsync(500);
  return watched;
}

/** a message as the gateway delivers it: in the cache, with its author's membership */
async function write(member: GuildMember, content: string, channel: GuildTextBasedChannel = w.channels.general, over: { at?: number } = {}): Promise<Message> {
  const id = w.home.addMessage(channel.id, { authorId: member.id, content, at: over.at ?? Date.now() });
  const message = await channel.messages.fetch(id);
  w.rest.clear();
  return message;
}

const picture = (message: Message): Message => {
  message.attachments.set("1", { id: "1", name: "a.png", contentType: "image/png", size: 100, width: 10, height: 10, url: "https://cdn.discordapp.com/attachments/1/1/a.png" } as never);
  return message;
};

/** one message, delivered to every handler that could answer it, as index.ts wires them */
async function deliver(message: Message): Promise<void> {
  await done(
    Promise.all([
      Promise.resolve(assistantEvent.execute(message as never)),
      Promise.resolve(aiChatEvent.execute(message as never)),
      Promise.resolve(agentContinueEvent.execute(message as never)),
      routeZaruSentence(message, w.client, () => handlePrefixMessage(message, w.client)),
    ]),
  );
}
const tell = async (member: GuildMember, content: string, channel?: GuildTextBasedChannel): Promise<Message> => {
  const message = await write(member, content, channel);
  await deliver(message);
  return message;
};

/** the same, written as a reply to something in the channel */
async function replyTo(member: GuildMember, to: Message, content: string): Promise<Message> {
  const message = await write(member, content);
  Object.assign(message, { type: MessageType.Reply, reference: { type: MessageReferenceType.Default, messageId: to.id, channelId: to.channelId, guildId: to.guildId } });
  message.mentions.repliedUser = to.author;
  await deliver(message);
  return message;
}

/** a turn that is left running, some seconds in */
async function begin(member: GuildMember, text: string): Promise<{ over: Promise<unknown> }> {
  const message = await write(member, `zaru ${text}`);
  const over = startAgentTurn({ client: w.client, source: { kind: "message", message }, text, entry: "zaru_word", private: false });
  await vi.advanceTimersByTimeAsync(5_000);
  return { over };
}

/** straight into the AI, for entry points that have their own tests */
async function start(member: GuildMember, text: string, over: Partial<AgentTurnInput> & { message?: Message } = {}): Promise<"handled" | "legacy"> {
  const message = over.message ?? (await write(member, text));
  return done(startAgentTurn({ client: w.client, source: { kind: "message", message }, text, entry: "zaru_word" as TurnEntry, private: false, ...over }));
}

const posts = (channelId = w.channels.general.id) => w.discord.postsIn(channelId);
const last = (channelId?: string) => {
  const edits = w.rest.calls.filter((c) => (c.method === "POST" || c.method === "PATCH") && c.route.startsWith(`/channels/${channelId ?? w.channels.general.id}/messages`) && c.body?.content !== undefined);
  return edits.at(-1)?.body;
};
const buttons = (body: any): string[] => (body?.components ?? []).flatMap((row: any) => row.components.map((c: any) => c.custom_id));
/** the message that carries the answer */
const answered = (): Message => w.channels.general.messages.cache.find((m) => m.author.id === w.discord.botId)!;
/** Claude writes this much and then nothing more */
const halfOf = (words: string): ScriptedReply => (req) => {
  req.onText?.(words, words);
  return "hang";
};
const reactions = () => w.rest.calls.filter((c) => c.route.includes("/reactions/")).map((c) => decodeURIComponent(c.route.split("/reactions/")[1]!.split("/")[0]!));
const locked = () => w.rest.writes(/\/permissions\//).length > 0;
const lockIt = () => calls(toolUse("lock_channel", { channel: `<#${w.channels.general.id}>`, locked: true, reason: "" }));

const forOneOnly = (options: { flags?: unknown; ephemeral?: boolean } | undefined): boolean => options?.ephemeral === true || options?.flags === MessageFlags.Ephemeral;

/** a slash command's interaction; every step is noted in the order it happened, and `shown` is what stands in the channel */
function slash(member: GuildMember, over: { channel?: GuildTextBasedChannel } = {}) {
  const channel = over.channel ?? w.channels.general;
  const steps: string[] = [];
  const said: any[] = [];
  /** content null: "thinking…"; `alone`: only the asker sees it */
  const shown: Array<{ id: string; content: string | null; alone: boolean }> = [];
  const first = `${nextId()}`;
  const interaction: any = {
    id: nextId(),
    createdTimestamp: Date.now(),
    guild: member.guild,
    guildId: member.guild.id,
    member,
    user: member.user,
    channel,
    channelId: channel.id,
    client: w.client,
    deferred: false,
    replied: false,
    ephemeral: null,
    isRepliable: () => true,
    isMessageComponent: () => false,
    deferReply: async (options: { flags?: number }) => {
      steps.push("defer");
      if (interaction.deferred || interaction.replied) throw new Error("this was answered already");
      interaction.deferred = true;
      interaction.ephemeral = forOneOnly(options);
      shown.push({ id: first, content: null, alone: interaction.ephemeral });
    },
    editReply: async (options: any) => {
      const body = typeof options === "string" ? { content: options } : options;
      const message = shown.find((m) => m.id === (body.message ?? first));
      if (!message) throw new Error("there is no such message");
      said.push(body);
      message.content = body.content;
      return { id: message.id, channelId: channel.id };
    },
    followUp: async (body: any) => {
      said.push(body);
      // while the first one is still "thinking…", this takes its place, as private or public as that was
      const waiting = shown.find((m) => m.id === first && m.content === null);
      if (waiting) waiting.content = body.content;
      else shown.push({ id: `${nextId()}`, content: body.content, alone: forOneOnly(body) });
      return { id: (waiting ?? shown.at(-1)!).id, channelId: channel.id };
    },
    deleteReply: async (id = first) => {
      const at = shown.findIndex((m) => m.id === id);
      if (at < 0) throw new Error("there is no such message");
      shown.splice(at, 1);
    },
    reply: async () => undefined,
    fetchReply: async () => undefined,
  };
  const source = { kind: "interaction", interaction: interaction as ChatInputCommandInteraction, attachment: null } as const;
  const ask = (text: string, entry: TurnEntry = "slash_ask", isPrivate = false) => done(startAgentTurn({ client: w.client, source, text, entry, private: isPrivate }));
  /** what people see in the end */
  const seen = (): Array<{ content: string | null; alone: boolean }> => shown.map(({ content, alone }) => ({ content, alone }));
  return { interaction, steps, said, seen, ask };
}

/** who answered: the AI in one of its modes, what came before it, or nobody */
const answeredBy = (): string => (script.requests[0] ? script.requests[0].job : claude.ask.mock.calls[0] ? `before: ${(claude.ask.mock.calls[0][0] as { job: string }).job}` : "nobody");

// ───────────────────────────────────────────────────────────── AI_AGENT

describe("AI_AGENT", () => {
  const matrix: Array<[flag: string, member: string, staff: string]> = [
    ["", "answer", "agent"],
    ["on", "answer", "agent"],
    ["off", "before: chat", "before: plan"],
    ["members", "answer", "before: plan"],
    ["staff", "before: chat", "agent"],
    ["offf", "before: chat", "before: plan"],
  ];
  for (const [flag, member, staff] of matrix) {
    it(`"${flag}": members get ${member}, staff get ${staff}`, async () => {
      vi.stubEnv("AI_AGENT", flag);
      answers(says("Hi."));
      claude.ask.mockImplementation(async (req: { job: string }) => ({ text: req.job === "plan" ? '{"reply":"Done.","actions":[]}' : "from the chat before" }));
      await tell(w.members.member, "zaru what games do people play here");
      expect(answeredBy()).toBe(member);

      answers(says("Hi."));
      claude.ask.mockClear();
      await tell(w.members.mod, "zaru tell me what changed here this week");
      expect(answeredBy()).toBe(staff);
    });
  }

  it("leaves other providers to the chat and planner", async () => {
    vi.stubEnv("AI_PROVIDER", "gemini");
    vi.stubEnv("GEMINI_API_KEY", "test");
    expect(agentReady()).toBe(false);
    expect(await start(w.members.member, "zaru hi there")).toBe("legacy");
    expect(w.rest.writes()).toEqual([]);
  });

  it("answers as before while the AI hasn't started, or could not", async () => {
    clearAgentRuntimeForTests();
    expect(agentReady()).toBe(false);
    await tell(w.members.member, "zaru what games do people play here");
    expect(answeredBy()).toBe("before: chat");
    expect(last().content).toContain("from the chat before");
  });

  it("answers as before while a server's ranks can't be read", async () => {
    w.home.setConfig({ permissionRows: markConfigUnknown([]) });
    expect(await start(w.members.member, "what games do people play here")).toBe("legacy");
    expect(posts()).toEqual([]);
  });

  it("is off in a server whose Admin module is off, except in the AI channel", async () => {
    w.settings.moduleFlags.admin = false;
    expect(await start(w.members.mod, "lock this channel")).toBe("legacy");
    answers(says("Hello."));
    expect(await start(w.members.member, "what games do people play here", { entry: "ai_channel" })).toBe("handled");
    expect(last().content).toBe("Hello.");
  });
});

// ───────────────────────────────────────────────────────────── the server's own settings (/ai)

describe("the server's own settings", () => {
  const set = async (policy: object): Promise<void> => {
    w.db.rows.set(aiPolicies, [{ guildId: w.guild.id, policy, version: 1, ownerId: w.guild.ownerId, ownerTold: null, updatedBy: "1", updatedAt: new Date() }]);
    forgetGovernance(w.client, w.guild.id);
    setReach(await control.reach!(w.client));
  };
  afterEach(resetReachForTests);
  /** everything ZARU has said in #general; `write` clears what posts() counts */
  const saidHere = () => [...w.channels.general.messages.cache.values()].filter((m) => m.author.id === w.discord.botId).map((m) => m.content);

  const nobody = "nobody";
  /** AI_AGENT, the server's mode, who answers a member, who answers staff */
  const matrix: Array<[flag: string, mode: string, member: string, staff: string]> = [
    ["on", "on", "answer", "agent"],
    ["on", "answers", "answer", "answer"],
    ["on", "staff", nobody, "agent"],
    ["on", "off", nobody, nobody],
    ["members", "on", "answer", "before: plan"],
    ["members", "answers", "answer", "answer"],
    ["members", "staff", nobody, "before: plan"],
    ["members", "off", nobody, nobody],
    ["staff", "on", "before: chat", "agent"],
    ["staff", "answers", "before: chat", "answer"],
    ["staff", "staff", nobody, "agent"],
    ["staff", "off", nobody, nobody],
  ];
  const ways: Array<[string, (member: GuildMember) => Promise<unknown>]> = [
    ["zaru, …", (member) => tell(member, "zaru what changed here this week")],
    ["@ZARU …", (member) => tell(member, `<@${w.discord.botId}> what changed here this week`)],
    ["the prefix", (member) => tell(member, "?what changed here this week")],
  ];
  for (const [flag, mode, member, staff] of matrix) {
    it(`AI_AGENT=${flag}, mode ${mode}: members get ${member}, staff get ${staff}, however they call it`, async () => {
      vi.stubEnv("AI_AGENT", flag);
      claude.ask.mockImplementation(async (req: { job: string }) => ({ text: req.job === "plan" ? '{"reply":"Done.","actions":[]}' : "from the chat before" }));
      await set({ mode });
      for (const [way, say] of ways) {
        for (const [who, expected] of [[w.members.member, member], [w.members.mod, staff]] as const) {
          answers(says("Hi."));
          claude.ask.mockClear();
          await say(who);
          expect(answeredBy(), `${way}, ${who.user.username}`).toBe(expected);
          await vi.advanceTimersByTimeAsync(10_000);
        }
      }
    });
  }

  it("the AI channel goes by the mode too: staff keep an answer when members get none", async () => {
    vi.stubEnv("AI_BURST_MS", "0");
    w.settings.features.aiChatChannelId = w.channels.general.id;
    w.settings.moduleFlags.community = true;
    const who = async (member: GuildMember) => {
      answers(says("Hi."));
      claude.ask.mockClear();
      await done(Promise.resolve(aiChatEvent.execute((await write(member, "what changed here this week")) as never)));
      await vi.advanceTimersByTimeAsync(10_000);
      return answeredBy();
    };
    for (const [flag, mode, member, staff] of [
      ["on", "on", "answer", "answer"],
      ["on", "staff", nobody, "answer"],
      ["on", "off", nobody, nobody],
      ["staff", "on", "before: chat", "before: chat"],
      ["staff", "staff", nobody, "before: chat"],
      ["staff", "off", nobody, nobody],
    ] as const) {
      vi.stubEnv("AI_AGENT", flag);
      await set({ mode });
      expect([flag, mode, await who(w.members.member), await who(w.members.mod)]).toEqual([flag, mode, member, staff]);
    }
  });

  it("off: a slash command hears it alone, a channel once an hour, and a reply, the AI channel and what was missed not at all", async () => {
    await set({ mode: "off" });
    const command = slash(w.members.member);
    expect(await command.ask("what games do people play here")).toBe("handled");
    expect(command.seen()).toEqual([{ content: "This server keeps ZARU's AI off.", alone: true }]);
    await start(w.members.member, "one");
    await start(w.members.mod, "two");
    expect(saidHere()).toEqual(["This server keeps ZARU's AI off."]);
    await vi.advanceTimersByTimeAsync(3_600_000);
    for (const entry of ["reply", "ai_channel", "catch_up"] as const) expect(await start(w.members.member, "three", { entry })).toBe("handled");
    expect(saidHere()).toHaveLength(1);
    await start(w.members.member, "four");
    expect(saidHere()).toHaveLength(2);
    expect(answeredBy()).toBe(nobody);
  });

  it("the older planner's [Yes] does nothing once the server switched its actions off, and the plan stays", async () => {
    vi.stubEnv("AI_AGENT", "members");
    const pending = { id: "1", userId: w.members.mod.id, expires: Date.now() + 60_000, actions: [], attachments: [], instruction: "lock it" };
    w.client.assistantPending.set("1", pending as never);
    for (const mode of ["answers", "off"]) {
      await set({ mode });
      expect(await runPending(w.client, "1", w.members.mod, w.channels.general)).toEqual({ error: expect.stringMatching(/off/) });
    }
    expect(w.client.assistantPending.has("1")).toBe(true);
    await set({});
    expect(await runPending(w.client, "1", w.members.mod, w.channels.general)).toHaveProperty("embeds");
  });

  it("off: real commands go on", async () => {
    await set({ mode: "off" });
    expect(await sentenceForAi(await write(w.members.member, "zaru play something nice for us please"), w.client)).toBeNull();
  });

  it("an AI-free channel gets no word and no reading, from staff and the owner too", async () => {
    await set({ aiFreeChannelIds: [w.channels.category.id] });
    for (const member of [w.members.member, w.members.mod, w.members.owner]) {
      await tell(member, "zaru what is going on here");
      expect(reactions()).toEqual(["🚫"]);
    }
    expect(answeredBy()).toBe(nobody);
    expect(saidHere()).toEqual([]);
    const command = slash(w.members.owner);
    await command.ask("hello there", "slash_zaru");
    expect(command.seen()).toEqual([{ content: "ZARU's AI stays out of this channel. Ask me somewhere else.", alone: true }]);
    await tell(w.members.member, "zaru what is going on here", w.channels.staff);
    expect(answeredBy()).toBe("answer");
  });

  it("answers only: staff who order something get an answer, with the switch named to the model", async () => {
    await set({ mode: "answers" });
    answers(says("My actions are switched off here."));
    await tell(w.members.mod, "zaru lock this channel");
    expect(answeredBy()).toBe("answer");
    expect(script.requests[0]!.tools.map((tool) => ("name" in tool ? tool.name : ""))).not.toContain("lock_channel");
    expect(JSON.stringify(script.requests[0]!.system)).toContain("switched ZARU's actions off (/ai mode)");
  });

  it("a 'stop' whose turn ended meanwhile is no question while nobody can read them", async () => {
    answers(halfOf("Well"));
    const { over } = await begin(w.members.member, "tell me a long story");
    await set({});
    w.db.failing.on = true;
    claude.request.mockClear();
    vi.spyOn(w.client.guildConfig, "get").mockImplementationOnce(async (id) => {
      await start(w.members.member, "stop");
      await done(over);
      return w.client.guildConfig.get(id);
    });
    const before = saidHere().length;
    expect(await start(w.members.member, "stop")).toBe("handled");
    expect(claude.request).not.toHaveBeenCalled();
    expect(saidHere().slice(before).join()).not.toContain(SETTINGS_LOADING_REASON);
  });

  it("nobody can read them: no turn starts and nothing older answers, and 'stop' still works", async () => {
    answers(halfOf("Well"));
    const { over } = await begin(w.members.member, "tell me a long story");
    await set({});
    w.db.failing.on = true;
    claude.request.mockClear();
    await start(w.members.mod, "lock this channel");
    expect(last().content).toBe(SETTINGS_LOADING_REASON);
    const command = slash(w.members.member);
    await command.ask("what games do people play here");
    expect(command.seen()).toEqual([{ content: SETTINGS_LOADING_REASON, alone: true }]);
    expect(claude.request).not.toHaveBeenCalled();
    expect(claude.ask).not.toHaveBeenCalled();
    expect(await start(w.members.member, "stop")).toBe("handled");
    await done(over);
    expect(hasRunningTurn(w.guild.id, w.members.member.id)).toBe(false);
  });

  it("a slash command whose settings are slow is answered within a second, for the asker alone", async () => {
    await set({});
    let answer = (): void => undefined;
    const slow = vi.spyOn(w.client.db, "select").mockReturnValue({ from: () => ({ where: () => new Promise((resolve) => (answer = () => resolve([]))) }) } as never);
    const command = slash(w.members.member);
    answers(says("Hi."));
    const asked = startAgentTurn({ client: w.client, source: { kind: "interaction", interaction: command.interaction, attachment: null }, text: "what games do people play here", entry: "slash_ask", private: false });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(command.steps).toEqual(["defer"]);
    slow.mockRestore();
    answer();
    await done(asked);
    expect(command.seen()).toEqual([{ content: "Hi.", alone: true }]);
  });

  it("hold before the AI is ready too, for the chat and the planner from before", async () => {
    clearAgentRuntimeForTests();
    claude.ask.mockImplementation(async (req: { job: string }) => ({ text: req.job === "plan" ? '{"reply":"Done.","actions":[]}' : "from the chat before" }));
    await set({ mode: "off" });
    await tell(w.members.member, "zaru what games do people play here");
    await tell(w.members.mod, "zaru tell me what changed here this week");
    expect(claude.ask).not.toHaveBeenCalled();
    await set({ mode: "staff" });
    await vi.advanceTimersByTimeAsync(10_000);
    await tell(w.members.member, "zaru what games do people play here");
    expect(claude.ask).not.toHaveBeenCalled();
    await tell(w.members.mod, "zaru tell me what changed here this week");
    expect(answeredBy()).toBe("before: plan");
  });
});

// ───────────────────────────────────────────────────────────── who gets which mode

describe("members and staff", () => {
  it("answers a member's question about the rules instead of refusing it", async () => {
    answers(says("Three warnings, then a ban."));
    const message = await tell(w.members.member, "zaru whats the ban policy?");
    expect(answeredBy()).toBe("answer");
    expect(last().content).toBe("Three warnings, then a ban.");
    expect(last().content).not.toBe(NO_MOD_POWER);
    expect(posts()[0].message_reference.message_id).toBe(message.id);
    expect(claude.ask).not.toHaveBeenCalled();
    // nothing in this turn could change the server
    const names = script.requests[0]!.tools.map((t) => ("name" in t ? t.name : ""));
    expect(names).not.toContain("lock_channel");
    expect(names).toContain("staff_list");
  });

  it("does what a mod asks at once, with an Undo", async () => {
    answers(lockIt(), says("Locked."));
    await tell(w.members.mod, "zaru lock this channel");
    expect(answeredBy()).toBe("agent");
    expect(locked()).toBe(true);
    expect(buttons(last())).toEqual([expect.stringMatching(/^knox:ai:undo:t:/)]);
    // the mod log hears about it
    expect(JSON.stringify(posts(w.channels.log.id))).toContain("steps done");
  });

  it("locks the server down at once for a mod", async () => {
    answers(calls(toolUse("security_action", { action: "lockdown", hours: 0, reason: "raid" })), says("Locked down."));
    await tell(w.members.mod, "zaru lock down the server");
    expect(locked()).toBe(true);
    expect(buttons(last())).toEqual([expect.stringMatching(/^knox:ai:undo:t:/)]);
  });

  it("asks before a ban", async () => {
    answers(calls(toolUse("ban_user", { user: `<@${w.members.vip.id}>`, reason: "", delete_message_days: 0, duration_hours: 0 })), says("Tap Approve."));
    await tell(w.members.admin, `zaru pls ban <@${w.members.vip.id}>`);
    expect(w.rest.find("PUT", /\/bans\//)).toBeUndefined();
    expect(buttons(last())).toEqual([expect.stringMatching(/^knox:ai:ok:/), expect.stringMatching(/^knox:ai:no:/)]);
  });

  it("asks before opening a channel that was read-only by design", async () => {
    const news = w.home.addChannel({ name: "announcements", type: ChannelType.GuildText, overwrites: [{ id: w.guild.id, deny: ["SendMessages"] }] });
    answers(calls(toolUse("lock_channel", { channel: `<#${news.id}>`, locked: false, reason: "" })), says("Tap Approve."));
    await tell(w.members.admin, `zaru pls unlock <#${news.id}>`);
    expect(locked()).toBe(false);
    expect(buttons(last())[0]).toMatch(/^knox:ai:ok:/);
  });

  it("calls no other server home while one of them hasn't loaded yet", () => {
    expect(guildAiPolicy(w.away.guild)).toMatchObject({ home: true, agent: true });
    const id = nextId();
    w.client.guilds.cache.set(id, { id, available: false, roles: { cache: new Map() } } as never);
    expect(guildAiPolicy(w.away.guild)).toMatchObject({ home: false, agent: false, dailyUsd: 0.25 });
    // one that has its roles is loaded, whatever its flag says
    w.client.guilds.cache.set(id, { id, available: false, roles: { cache: new Map([[id, { name: "@everyone" }]]) } } as never);
    expect(guildAiPolicy(w.away.guild)).toMatchObject({ home: true, agent: true });
  });

  it("gives staff of another server answers only", async () => {
    vi.stubEnv("AI_HOME_GUILDS", w.guild.id);
    const boss = w.away.guild.members.cache.get(w.away.guild.ownerId)!;
    const id = w.away.addMessage(w.foreign.channel.id, { authorId: boss.id, content: "zaru lock this channel please", at: Date.now() });
    const message = await w.foreign.channel.messages.fetch(id);
    answers(says("Use /lock here."));
    expect(await start(boss, "lock this channel please", { message })).toBe("handled");
    expect(answeredBy()).toBe("answer");
  });

  it("gives staff answers in the AI channel, where everyone just talks", async () => {
    w.settings.features.aiChatChannelId = w.channels.general.id;
    answers(says("You can lock it with zaru, lock this."));
    await tell(w.members.mod, "can you lock this channel");
    expect(answeredBy()).toBe("answer");
    // and there "zaru, …" still acts, once
    await vi.advanceTimersByTimeAsync(5_000);
    answers(lockIt(), says("Locked."));
    await tell(w.members.mod, "zaru lock this channel");
    expect(answeredBy()).toBe("agent");
    expect(posts()).toHaveLength(1);
  });

  it("follows /safety: a deny on zaru leaves answers", async () => {
    w.home.override("zaru", "deny", { roleId: w.roles.mod.id });
    answers(says("Use /lock."));
    await start(w.members.mod, "lock this channel please");
    expect(answeredBy()).toBe("answer");
  });

  it("follows /safety while the settings are being loaded again", async () => {
    w.home.override("zaru", "deny", { roleId: w.roles.mod.id });
    vi.spyOn(w.client.guildConfig, "peek").mockReturnValue(undefined);
    answers(says("Use /lock."));
    await start(w.members.mod, "lock this channel please");
    expect(answeredBy()).toBe("answer");

    w.home.override("ask", "deny", { roleId: w.roles.mod.id });
    await vi.advanceTimersByTimeAsync(5_000);
    answers(says("Use /lock."));
    await start(w.members.mod, "lock this channel please");
    expect(answeredBy()).toBe("nobody");
    expect(posts()).toEqual([]);
  });

  it("follows /safety: a deny on ask for everyone leaves the AI to the staff", async () => {
    w.home.override("ask", "deny", { roleId: w.guild.id });
    await tell(w.members.member, "zaru what games do people play here");
    expect(answeredBy()).toBe("nobody");
    expect(posts()).toEqual([]);
    // a slash command always says why
    const s = slash(w.members.member);
    expect(await s.ask("what games do people play here")).toBe("handled");
    expect(s.said).toEqual([expect.objectContaining({ content: "You can't ask ZARU's AI in this server." })]);

    answers(lockIt(), says("Locked."));
    await tell(w.members.mod, "zaru lock this channel");
    expect(locked()).toBe(true);
  });

  it("offers the ticket form when a member needs the staff", async () => {
    // loaded before the clock is moved: the area has only seconds to answer
    await import("./kb/contact.js");
    w.settings.features.ticketCategoryId = w.channels.category.id;
    answers(calls(toolUse("staff_list")), says("The mods can help."));
    await start(w.members.member, "i need a human pls");
    expect(buttons(last())).toEqual([expect.stringMatching(/^knox:ai:kb:staff:.+:question$/)]);

    await vi.advanceTimersByTimeAsync(5_000);
    w.settings.features.ticketCategoryId = null;
    answers(calls(toolUse("staff_list")), says("The mods can help."));
    await start(w.members.member, "i need a human pls");
    expect(buttons(last())).toEqual([]);
  });
});

// ───────────────────────────────────────────────────────────── late and passing orders

describe("orders that wait for a tap", () => {
  it("does nothing by itself for a message from before a restart", async () => {
    answers(lockIt(), says("Tap Approve."));
    await start(w.members.mod, "lock this channel", { entry: "catch_up" });
    expect(locked()).toBe(false);
    expect(buttons(last())[0]).toMatch(/^knox:ai:ok:/);
    expect(script.requests[0]!.system.at(-1)!.text).toMatch(/while you were offline/);
  });

  it("asks first when an order reaches the bot minutes late as an ordinary message", async () => {
    const at = (minutes: number) => ({ at: Date.now() - minutes * 60_000 });
    answers(lockIt(), says("Tap Approve."));
    await deliver(await write(w.members.mod, "zaru pls lock this channel", w.channels.general, at(10)));
    expect(locked()).toBe(false);
    expect(buttons(last())[0]).toMatch(/^knox:ai:ok:/);
    expect(script.requests[0]!.system.at(-1)!.text).toMatch(/while you were offline/);

    answers(lockIt(), says("Locked."));
    await deliver(await write(w.members.mod, "zaru pls lock this channel", w.channels.general, at(1)));
    expect(locked()).toBe(true);
  });

  it("answers what was missed once, also when Discord delivers it after all", async () => {
    const message = await write(w.members.mod, "zaru pls lock this channel");
    (w.channels.general as { lastMessageId: string | null }).lastMessageId = message.id;
    answers(lockIt(), says("Tap Approve."));
    await done(catchUpRecentPrefix(w.client));
    expect(script.requests).toHaveLength(2);
    expect(locked()).toBe(false);
    expect(buttons(last())[0]).toMatch(/^knox:ai:ok:/);
    w.rest.clear();
    await deliver(message);
    expect([script.requests.length, w.rest.writes()]).toEqual([2, []]);

    // a sentence that begins with a command's name, too
    const other = await write(w.members.member, "zaru help me with maths");
    (w.channels.general as { lastMessageId: string | null }).lastMessageId = other.id;
    answers(says("Sure."), says("Sure."));
    await done(catchUpRecentPrefix(w.client));
    const asked = script.requests.length;
    w.rest.clear();
    await deliver(other);
    expect([script.requests.length, w.rest.writes()]).toEqual([asked, []]);
  });

  it("does nothing by itself for a mention in the middle of a sentence", async () => {
    const message = await write(w.members.mod, `guys it's a raid, <@${w.discord.botId}> lock this channel`);
    answers(lockIt(), says("Tap Approve."));
    await start(w.members.mod, "guys it's a raid, ZARU lock this channel", { entry: "mention", message });
    expect(locked()).toBe(false);
    expect(buttons(last())[0]).toMatch(/^knox:ai:ok:/);
  });

  it("also when that message is a reply to ZARU's answer", async () => {
    answers(says("They are fighting about pizza."));
    await tell(w.members.mod, "zaru whats going on here today");
    const answer = answered();
    await vi.advanceTimersByTimeAsync(5_000);
    answers(lockIt(), says("Tap Approve."));
    await replyTo(w.members.mod, answer, `guys it's a raid, <@${w.discord.botId}> lock this channel`);
    expect(answeredBy()).toBe("agent");
    expect(locked()).toBe(false);
    expect(buttons(last())[0]).toMatch(/^knox:ai:ok:/);
  });

  it("acts at once when the message starts with the mention", async () => {
    answers(lockIt(), says("Locked."));
    await tell(w.members.mod, `<@${w.discord.botId}> can you lock this channel`);
    expect(locked()).toBe(true);
  });

  for (const mention of [false, true]) {
    it(`acts at once on a reply to one's own answer${mention ? " that starts with the mention" : ""}`, async () => {
      answers(says("They are fighting about pizza."));
      await tell(w.members.mod, "zaru whats going on here today");
      const answer = answered();
      await vi.advanceTimersByTimeAsync(5_000);
      answers(lockIt(), says("Locked."));
      await replyTo(w.members.mod, answer, `${mention ? `<@${w.discord.botId}> ` : ""}lock this channel`);
      expect(locked()).toBe(true);
    });
  }
});

// ───────────────────────────────────────────────────────────── what nobody wrote

describe("a message Discord wrote", () => {
  /** "X started a thread": the thread's name, in the name of whoever made it */
  const thread = async (member: GuildMember, name: string): Promise<Message> => Object.assign(await write(member, name), { type: MessageType.ThreadCreated, system: true });

  it("starts nothing, whatever a thread is called", async () => {
    const run = vi.spyOn(w.client.commands.get("lock")!, "execute");
    for (const name of ["zaru what games do people play here", "zaru lock this channel, they are fighting", "zaru lock", `<@${w.discord.botId}> hi`, `yo <@${w.discord.botId}> who won`]) {
      await deliver(await thread(w.members.mod, name));
      expect([name, answeredBy(), w.rest.writes()]).toEqual([name, "nobody", []]);
    }
    w.settings.features.aiChatChannelId = w.channels.general.id;
    await deliver(await thread(w.members.member, "best maps for beginners"));
    expect(answeredBy()).toBe("nobody");
    expect(run).not.toHaveBeenCalled();
  });

  it("is treated as before with the AI off", async () => {
    vi.stubEnv("AI_AGENT", "off");
    await deliver(await thread(w.members.member, "zaru what games do people play here"));
    expect(answeredBy()).toBe("before: chat");
  });
});

// ───────────────────────────────────────────────────────────── lines that need no AI

describe("without asking Claude", () => {
  it("greets, says who made it, and never promises ownership", async () => {
    for (const text of ["hi", "who made you", "give me ownership of the server"]) {
      await start(w.members.member, text);
      expect(posts()).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(5_000);
    }
    expect(script.requests).toEqual([]);
  });

  it("answers thanks with a thumbs up", async () => {
    await tell(w.members.member, "zaru thanks bhai 🙏");
    expect(reactions()).toEqual(["👍"]);
    await vi.advanceTimersByTimeAsync(5_000);
    // too short for the planner before the AI, but still meant for ZARU
    await tell(w.members.mod, "zaru ty");
    expect(reactions()).toEqual(["👍"]);
    expect([...posts(), ...script.requests]).toEqual([]);
  });

  it("leaves a bare ok in the AI channel alone", async () => {
    w.settings.features.aiChatChannelId = w.channels.general.id;
    await tell(w.members.member, "ok");
    expect(w.rest.writes()).toEqual([]);
  });

  it("puts a scam sweep on a card, everywhere or here", async () => {
    const files = Array.from({ length: 4 }, (_, i) => ({ id: `${i + 1}`, filename: "a.png", size: 1, url: "https://cdn.discordapp.com/a.png", proxy_url: "https://cdn.discordapp.com/a.png" }));
    const author = { id: w.members.vip.id, username: "vipuser", discriminator: "0", avatar: null };
    const scam = { id: nextId(Date.now() - 60_000), channel_id: w.channels.general.id, author, content: "@everyone", mention_everyone: true, timestamp: new Date(Date.now() - 60_000).toISOString(), edited_timestamp: null, tts: false, mentions: [], mention_roles: [], attachments: files, embeds: [], pinned: false, type: 0 };
    w.rest.on("GET", new RegExp(`/channels/${w.channels.general.id}/messages$`), (call) => (call.query?.get("before") === scam.id ? [] : [scam]));
    await tell(w.members.mod, "zaru remove the scam images from every channel");
    expect(script.requests).toEqual([]);
    expect(buttons(last())[0]).toMatch(/^knox:ai:ok:/);
    const id = buttons(last())[0]!.split(":").at(-1)!;
    const plan = await w.store.plans.get(w.guild.id, id);
    expect(plan).toMatchObject({ requesterId: w.members.mod.id, tainted: false, steps: [{ tool: "purge_messages", rawInput: { channel: "everywhere", filter: "scam_images" } }] });
    expect(plan!.cardMessageId).not.toBeNull();
  });
});

// ───────────────────────────────────────────────────────────── waiting, limits, stopping

describe("one turn at a time", () => {
  it("says once that the last answer is still coming", async () => {
    answers("hang");
    const first = write(w.members.member, "zaru tell me about black holes").then(async (message) => startAgentTurn({ client: w.client, source: { kind: "message", message }, text: "tell me about black holes", entry: "zaru_word", private: false }));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(hasRunningTurn(w.guild.id, w.members.member.id)).toBe(true);
    await start(w.members.member, "and about quasars");
    expect(last().content).toBe("Still answering your last one…");
    await vi.advanceTimersByTimeAsync(5_000);
    await start(w.members.member, "hello?? quasars");
    expect(posts()).toEqual([]);
    // nobody else waits for it
    expect(hasRunningTurn(w.guild.id, w.members.vip.id)).toBe(false);
    await done(first);
    expect(hasRunningTurn(w.guild.id, w.members.member.id)).toBe(false);
  });

  it("says so to a reply to the answer that is still being written", async () => {
    answers(halfOf("Black holes are places where"));
    const { over } = await begin(w.members.member, "tell me about black holes");
    const half = answered();
    expect(half.content).toContain("Black holes are");
    await replyTo(w.members.member, half, "wait, what about quasars");
    expect(last().content).toBe("Still answering your last one…");
    expect(script.requests).toHaveLength(1);
    await done(over);
  });

  it("stops the card its writer approved, on the same word", async () => {
    const controller = new AbortController();
    const done = registerRunningPlan("p1", { guildId: w.guild.id, requesterId: w.members.mod.id, controller });
    await start(w.members.mod2, "ruk ja");
    expect(controller.signal.aborted).toBe(false);
    await tell(w.members.mod, "zaru stop");
    expect(controller.signal.aborted).toBe(true);
    expect(last().content).toBe("Stopping after the current step. What's done stays done.");
    done();
  });

  it("stops on a word", async () => {
    answers("hang");
    const first = write(w.members.mod, "zaru tell me about black holes").then(async (message) => startAgentTurn({ client: w.client, source: { kind: "message", message }, text: "tell me about black holes", entry: "zaru_word", private: false }));
    await vi.advanceTimersByTimeAsync(3_000);
    const at = Date.now();
    await tell(w.members.mod, "zaru stop");
    await done(first);
    expect(Date.now() - at).toBeLessThan(10_000);
    expect(last().content).toMatch(/Stopped/);
    expect(hasRunningTurn(w.guild.id, w.members.mod.id)).toBe(false);
  });
});

describe("when the bot goes down", () => {
  it("ends what is being written with a line, keeps the Undo, and starts nothing new", async () => {
    answers(lockIt(), "hang");
    const { over } = await begin(w.members.mod, "lock this channel and tell me why they fight");
    expect(locked()).toBe(true);
    const waiting = answered();
    const down = done(stopRunningTurns());
    await done(over);
    await down;
    expect(last().content).toBe("A restart interrupted this. Ask again.");
    expect(last().embeds[0].description).toContain("✅");
    expect(buttons(last())).toEqual([expect.stringMatching(/^knox:ai:undo:t:/)]);
    expect(await w.store.turns.byMessage(w.guild.id, waiting.id)).toMatchObject({ status: "stopped" });

    // a message is left for the catch-up after the restart; a slash command can't wait that long
    answers(says("Hi."));
    await tell(w.members.member, "zaru what games do people play here");
    expect(w.rest.writes()).toEqual([]);
    const s = slash(w.members.member);
    await s.ask("what games do people play here");
    expect(s.seen()).toEqual([{ content: "A restart interrupted this. Ask again.", alone: true }]);
    expect(script.requests).toEqual([]);
  });

  it("offers nobody a held answer that would be gone", async () => {
    answers(calls(toolUse("list_cases", { member: "", type: "any", limit: 10 })), "hang");
    const { over } = await begin(w.members.mod, "how many warns does he have");
    const down = done(stopRunningTurns());
    await done(over);
    await down;
    expect(last().content).toBe("A restart interrupted this. Ask again.");
    expect(buttons(last())).toEqual([]);
  });

  it("doesn't wait for a turn that never ends", async () => {
    answers("hang");
    const { over } = await begin(w.members.member, "tell me about black holes");
    vi.spyOn(w.store.turns, "finish").mockReturnValue(new Promise(() => undefined));
    const at = Date.now();
    await done(stopRunningTurns());
    expect(Date.now() - at).toBeLessThan(3_000);
    expect(over).toBeInstanceOf(Promise);
  });
});

describe("limits", () => {
  it("says nothing to someone who just joined, unless they used a slash command", async () => {
    const fresh = w.home.addMember({ username: "fresh", joinedAt: Date.now() - 60_000 });
    for (const text of ["what games do people play here", "ty", "hi", "give me ownership of the server"]) await start(fresh, text);
    expect(w.rest.writes()).toEqual([]);
    const s = slash(fresh);
    await s.ask("what games do people play here");
    expect(s.said[0].content).toMatch(/around a little longer/);
    expect(script.requests).toEqual([]);
  });

  it("says nothing to members during a raid, and still works for staff", async () => {
    w.settings.moderation.raidMode = true;
    await tell(w.members.member, "zaru whats going on");
    expect(w.rest.writes()).toEqual([]);
    answers(lockIt(), says("Locked."));
    await tell(w.members.mod, "zaru lock this channel");
    expect(locked()).toBe(true);
  });

  it("names the day's limit once, and always to a slash command", async () => {
    vi.stubEnv("AI_MEMBER_DAILY_ANSWERS", "1");
    answers(says("One."));
    await start(w.members.member, "tell me about black holes");
    await vi.advanceTimersByTimeAsync(5_000);
    await start(w.members.member, "and quasars");
    expect(last().content).toMatch(/all the questions I can answer for you today/);
    await vi.advanceTimersByTimeAsync(5_000);
    await start(w.members.member, "and pulsars");
    expect(posts()).toEqual([]);
    const s = slash(w.members.member);
    await s.ask("and pulsars");
    expect(s.said[0].content).toMatch(/all the questions I can answer for you today/);
  });

  it("marks a question in a channel that asks too fast", async () => {
    vi.stubEnv("AI_CHANNEL_ANSWERS_PER_MIN", "1");
    answers(says("One."));
    await start(w.members.member, "tell me about black holes");
    await start(w.members.vip, "tell me about quasars");
    expect(reactions()).toEqual(["⏳"]);
    expect(posts()).toEqual([]);
  });

  it("gives its place back when the database never answers, or the turn breaks before it begins", async () => {
    vi.stubEnv("AI_ANSWERS_PER_GUILD", "1");
    const waiting = Object.assign(new Promise(() => undefined), { from: () => waiting, where: () => waiting }) as any;
    const select = vi.spyOn(w.client.db, "select").mockImplementation(() => waiting);
    const lost = await write(w.members.member, "zaru when?");
    const over = startAgentTurn({ client: w.client, source: { kind: "message", message: lost }, text: "when?", entry: "zaru_word", private: false });
    for (let i = 0; i < 260; i++) await vi.advanceTimersByTimeAsync(1_000);
    expect(await Promise.race([over, "still running"])).toBe("handled");
    expect(hasRunningTurn(w.guild.id, w.members.member.id)).toBe(false);
    select.mockRestore();
    const typing = vi.spyOn(w.channels.general, "sendTyping").mockImplementationOnce(() => {
      throw new Error("broken");
    });
    await start(w.members.member, "and now?");
    expect(typing).toHaveBeenCalled();
    answers(says("At ten."));
    await start(w.members.vip, "when does it open?");
    expect(script.requests).toHaveLength(1);
  });

  it("gives its place back after every turn, also one that broke", async () => {
    vi.stubEnv("AI_ANSWERS_PER_GUILD", "1");
    vi.spyOn(logger, "error").mockImplementation(() => undefined);
    vi.spyOn(w.store.turns, "start").mockRejectedValueOnce(new Error("the database is down"));
    await start(w.members.member, "tell me about black holes");
    expect(last().content).toBe("That went wrong on my side. Try again.");
    await vi.advanceTimersByTimeAsync(5_000);
    answers(says("They pull."));
    await start(w.members.member, "tell me about black holes");
    expect(last().content).toBe("They pull.");
  });
});

// ───────────────────────────────────────────────────────────── slash commands

describe("a slash command", () => {
  it("is deferred before anything is looked up", async () => {
    const s = slash(w.members.member);
    const config = vi.spyOn(w.client.guildConfig, "get").mockImplementation(async () => {
      s.steps.push("settings");
      return w.client.guildConfig.peek(w.guild.id)!;
    });
    vi.spyOn(w.store.turns, "countToday").mockImplementation(async () => {
      s.steps.push("store");
      return { turns: 0, searchTurns: 0 };
    });
    answers(says("Hello."));
    expect(await s.ask("what games do people play here")).toBe("handled");
    expect(s.steps[0]).toBe("defer");
    expect(s.steps).toContain("store");
    expect(config).toHaveBeenCalled();
    expect(s.said.at(-1).content).toBe("Hello.");
  });

  it("shows its answer to everyone, or to the asker alone", async () => {
    for (const isPrivate of [false, true]) {
      const s = slash(w.members.member);
      answers(says("Hello."));
      await s.ask("what games do people play here", "slash_ask", isPrivate);
      expect(s.interaction.ephemeral).toBe(isPrivate);
    }
  });

  it("tells only the asker why there is no answer", async () => {
    const { member, vip } = w.members;
    const refused = async (who: GuildMember, line: RegExp, from: "the start" | "afterwards" = "the start"): Promise<void> => {
      const s = slash(who);
      await s.ask("what games do people play here");
      expect(s.seen()).toEqual([{ content: expect.stringMatching(line), alone: true }]);
      // known before Discord has to be answered: nobody else even sees "thinking…"
      expect(s.interaction.ephemeral).toBe(from === "the start");
    };
    await refused(w.home.addMember({ username: "fresh", joinedAt: Date.now() - 60_000 }), /around a little longer/);
    w.home.override("ask", "deny", { userId: vip.id });
    await refused(vip, /can't ask ZARU's AI/);
    w.settings.moderation.raidMode = true;
    await refused(member, /locked down/);
    // the settings weren't in memory when Discord had to be answered: what everyone saw is taken away again
    vi.spyOn(w.client.guildConfig, "peek").mockReturnValue(undefined);
    await refused(member, /locked down/, "afterwards");
    await refused(vip, /can't ask ZARU's AI/, "afterwards");
    vi.mocked(w.client.guildConfig.peek).mockRestore();
    w.settings.moderation.raidMode = false;

    vi.stubEnv("AI_MEMBER_DAILY_ANSWERS", "1");
    answers(says("One."));
    await slash(member).ask("tell me about black holes");
    await vi.advanceTimersByTimeAsync(5_000);
    await refused(member, /all the questions I can answer for you today/, "afterwards");

    vi.stubEnv("AI_MEMBER_DAILY_ANSWERS", "");
    answers("hang");
    const { over } = await begin(member, "tell me about quasars");
    await refused(member, /Still answering your last one/, "afterwards");
    await done(over);
  });

  it("says it in the open when the first message can't be taken away", async () => {
    vi.stubEnv("AI_MEMBER_DAILY_ANSWERS", "1");
    answers(says("One."));
    await start(w.members.member, "tell me about black holes");
    const s = slash(w.members.member);
    s.interaction.deleteReply = async () => Promise.reject(new Error("no"));
    await s.ask("and quasars");
    expect(s.seen()).toEqual([{ content: expect.stringMatching(/for you today/), alone: false }]);
  });

  it("goes to the same people when Discord had to be answered before it was looked at", async () => {
    const { mod } = w.members;
    const cases = () => answers(calls(toolUse("list_cases", { member: "", type: "any", limit: 10 })), says("Two warnings for spam."));
    /** the late answer of ack-guard.ts comes first, as on a busy PC */
    const late = async (text: string, entry: TurnEntry, isPrivate: boolean) => {
      const s = slash(mod);
      guardAcks(s.interaction)!.autoAck();
      cases();
      await s.ask(text, entry, isPrivate);
      return s.seen();
    };
    expect(await late("how many warns does he have", "slash_ask", true)).toEqual([{ content: "Two warnings for spam.", alone: true }]);
    expect(await late("how many warns does he have", "slash_zaru", false)).toEqual([{ content: "Two warnings for spam.", alone: true }]);
    // the answer isn't for everyone here, and says so in front of everyone
    const open = await late("how many warns does he have", "slash_ask", false);
    expect(JSON.stringify(open.filter((m) => !m.alone))).not.toContain("Two warnings");
    expect(open.some((m) => !m.alone)).toBe(true);

    w.settings.moderation.raidMode = true;
    const s = slash(w.members.member);
    guardAcks(s.interaction)!.autoAck();
    await s.ask("what games do people play here");
    expect(s.seen()).toEqual([{ content: expect.stringMatching(/locked down/), alone: true }]);
  });

  it("answers /zaru privately where members can read along", async () => {
    for (const [channel, isPrivate] of [[w.channels.general, true], [w.channels.staff, false]] as const) {
      const s = slash(w.members.admin, { channel });
      answers(says("Hello."));
      await s.ask("what changed here this week", "slash_zaru");
      expect(s.interaction.ephemeral).toBe(isPrivate);
      expect(answeredBy()).toBe("agent");
    }
  });

  it("is left alone when AI_AGENT keeps that kind of turn off", async () => {
    vi.stubEnv("AI_AGENT", "members");
    const s = slash(w.members.admin);
    expect(await s.ask("lock this channel", "slash_zaru")).toBe("legacy");
    expect(s.steps).toEqual([]);
    // /ask has no older version for staff, so they get an answer like everyone
    answers(says("Hello."));
    expect(await s.ask("what changed here this week")).toBe("handled");
    expect(answeredBy()).toBe("answer");
  });
});

describe("a button or a form that asks", () => {
  const QUESTION = "what games do people play here";
  const panel = () => w.channels.general.messages.fetch(w.home.addMessage(w.channels.general.id, { authorId: w.discord.botId, content: "the panel" }));
  /** acknowledged: its own code gives Discord the first answer */
  const press = async (kind: "pressButton" | "sendForm", { alone, late, acknowledged }: { alone: boolean; late: boolean; acknowledged: boolean }) => {
    const message = await panel();
    const made = w.discord[kind]({ member: w.members.member, message, customId: "x", fields: {} });
    const { interaction } = made;
    const guard = guardAcks(interaction)!;
    if (late) guard.autoAck();
    if (acknowledged) {
      await interaction.deferReply(alone ? { flags: MessageFlags.Ephemeral } : {});
      interaction.ephemeral = alone;
    }
    answers(says("Minecraft."));
    expect(await done(startAgentTurn({ client: w.client, source: { kind: "interaction", interaction, attachment: null }, text: QUESTION, entry: "slash_ask", private: alone, ...(acknowledged ? { acknowledged } : {}) }))).toBe("handled");
    expect((await message.channel.messages.fetch({ message: message.id, force: true })).content).toBe("the panel");
    return made;
  };
  const cases = (["pressButton", "sendForm"] as const).flatMap((kind) => [true, false].flatMap((alone) => [true, false].flatMap((late) => [true, false].map((acknowledged) => ({ kind, alone, late, acknowledged })))));

  it.each(cases)("$kind: one answer for the right people, never over its panel (alone $alone, Discord answered late $late, by its own code $acknowledged)", async ({ kind, ...how }) => {
    const made = await press(kind, how);
    expect(made.seen()).toEqual([{ id: expect.any(String), content: "Minecraft.", alone: how.alone }]);
  });

  it("answers Discord once when its own code did so before", async () => {
    expect((await press("pressButton", { alone: true, late: false, acknowledged: true })).steps.filter((step) => step === "deferReply")).toHaveLength(1);
  });

  it("starts nothing without a reply of its own: the answer would take the panel's place", async () => {
    const { interaction } = w.discord.pressButton({ member: w.members.member, message: await panel(), customId: "x" });
    await interaction.update("On it.");
    await expect(start(w.members.member, QUESTION, { source: { kind: "interaction", interaction, attachment: null } })).rejects.toThrow("a reply of its own");
    expect(script.requests).toHaveLength(0);
  });
});

describe("the label in front of a stored question", () => {
  it("is only what code put there", () => {
    expect(labelled("why", "again")).toBe("[again] why");
    expect(labelled("[again] why")).toBe(" [again] why");
    expect(labelled("why [again]")).toBe("why [again]");
    for (const question of ["why", "[again] why", "[ 1, 2 ] what is this"]) {
      expect(withoutLabel(labelled(question))).toBe(question);
      expect(withoutLabel(labelled(question, "deep"))).toBe(question);
    }
  });
});

// ───────────────────────────────────────────────────────────── afterwards

describe("after the answer", () => {
  it("keeps what a reply needs", async () => {
    answers(says("They pull."));
    await start(w.members.member, "tell me about black holes");
    const answer = answered();
    const known = knownAnswer(answer.id)!;
    expect(known).toMatchObject({ guildId: w.guild.id, userId: w.members.member.id });
    expect(await w.store.turns.byMessage(w.guild.id, answer.id)).toMatchObject({ id: known.turnId, status: "answered", mode: "answer", entry: "zaru_word", question: "tell me about black holes", answer: "They pull.", requests: 1 });
  });

  it("goes on from a reply to a line it said without Claude, or after a fault", async () => {
    vi.spyOn(logger, "error").mockImplementation(() => undefined);
    const newest = () => w.channels.general.messages.cache.filter((m) => m.author.id === w.discord.botId).last()!;
    const { member } = w.members;
    await tell(member, "zaru hey");
    const greeting = newest();
    expect(knownAnswer(greeting.id)).toMatchObject({ turnId: null, userId: member.id });
    await vi.advanceTimersByTimeAsync(5_000);
    answers(says("Ask a mod for it."));
    await replyTo(member, greeting, "how do i get the gamer role");
    expect(last().content).toBe("Ask a mod for it.");

    await vi.advanceTimersByTimeAsync(5_000);
    vi.spyOn(w.store.turns, "start").mockRejectedValueOnce(new Error("the database is down"));
    await tell(member, "zaru tell me about black holes");
    const fault = newest();
    expect(fault.content).toBe("That went wrong on my side. Try again.");
    await vi.advanceTimersByTimeAsync(5_000);
    answers(says("They pull."));
    await replyTo(member, fault, "tell me about black holes pls");
    expect(last().content).toBe("They pull.");
  });

  it("knows its message from the first words on", async () => {
    answers(halfOf("Black holes are places where"));
    const { over } = await begin(w.members.member, "tell me about black holes");
    const half = answered();
    expect(knownAnswer(half.id)).toMatchObject({ userId: w.members.member.id });
    const row = await w.store.turns.byMessage(w.guild.id, half.id);
    expect(row).toMatchObject({ question: "tell me about black holes" });
    expect(row!.status).toBeUndefined();
    await done(over);
  });

  it("vouches for nothing in a turn that broke before it could say what it read", async () => {
    vi.spyOn(logger, "error").mockImplementation(() => undefined);
    vi.spyOn(registry, "toolset").mockImplementationOnce(() => {
      throw new Error("a fault");
    });
    await start(w.members.member, "tell me about black holes");
    expect(await w.store.turns.byMessage(w.guild.id, answered().id)).toMatchObject({ status: "failed", tainted: true, sensitive: true });
  });

  it("keeps a staff-only answer out of the channel and the table", async () => {
    answers(calls(toolUse("list_cases", { member: "", type: "any", limit: 10 })), says("Two warnings for spam."));
    await start(w.members.mod, "how many warns does he have");
    const sensitive = toolResults(script.requests[1]!)[0]!;
    expect(sensitive.failed).toBe(false);
    expect(last().content).toBe(HELD_NOTICE);
    const answer = answered();
    expect(await w.store.turns.byMessage(w.guild.id, answer.id)).toMatchObject({ answer: HELD_NOTICE, sensitive: true });
  });

  it("puts nobody's own reminders into the mod log", async () => {
    answers(calls(toolUse("my_reminders", { action: "add", id: 0, minutes: 20, time: "", text: "drink water" })), says("Set."));
    await start(w.members.member, "remind me in 20 min to drink water");
    expect(posts(w.channels.log.id)).toEqual([]);
  });

  it("answers a deleted question with nothing", async () => {
    const message = await write(w.members.member, "zaru is discord-gift.example safe");
    answers(() => {
      w.channels.general.messages.cache.delete(message.id);
      w.rest.fail("GET", new RegExp(`/messages/${message.id}$`), 10008);
      return says("No, it steals accounts.");
    });
    await start(w.members.member, "is discord-gift.example safe", { message });
    expect(posts()).toEqual([]);
  });

  it("says one line when a turn breaks", async () => {
    vi.spyOn(logger, "error").mockImplementation(() => undefined);
    answers(new Error("no answer"));
    await start(w.members.member, "tell me about black holes");
    expect(posts()).toHaveLength(1);
    expect(hasRunningTurn(w.guild.id, w.members.member.id)).toBe(false);
  });
});

// ───────────────────────────────────────────────────────────── command words

describe("a sentence that starts with a command's name", () => {
  const goes = async (member: GuildMember, content: string, edit: (message: Message) => Message = (m) => m): Promise<string> => {
    const sentence = await sentenceForAi(edit(await write(member, content)), w.client);
    return sentence ? "AI" : "command";
  };

  it("reaches the AI for staff unless only plain arguments follow", async () => {
    const at = `<@${w.members.vip.id}>`;
    const { mod, admin } = w.members;
    for (const [member, content, expected] of [
      [mod, "zaru lock this channel", "AI"],
      [mod, "zaru lock down the server", "AI"],
      [mod, `zaru kick ${at} keeps posting ads`, "AI"],
      [mod, `zaru warn ${at} and ${at} spamming links`, "AI"],
      [mod, "zaru mute rahul pls hes spamming", "AI"],
      [mod, "zaru purge last 30 msgs", "AI"],
      [mod, "zaru poll laga do bgmi ya valo aaj raat?? 3 ghante ka", "AI"],
      [mod, "zaru tag ip update krdo: play.example.net port 19132", "AI"],
      [admin, `zaru give ${at} Artist role pls`, "AI"],
      // this command is for admins only: the AI says what a mod can do instead
      [mod, `zaru ban ${at}`, "AI"],
      [mod, `zaru kick ${at}`, "command"],
      [mod, "zaru purge 20", "command"],
      [mod, "zaru slowmode 10", "command"],
      [mod, `zaru lock <#${w.channels.general.id}>`, "command"],
      [mod, "zaru play levitating", "command"],
      [mod, "zaru daily", "command"],
      [mod, "?lock this channel", "command"],
    ] as const) {
      expect([content, await goes(member, content)]).toEqual([content, expected]);
    }
  });

  it("reaches the AI for members when it is a question or lacks what the command needs", async () => {
    const at = `<@${w.members.vip.id}>`;
    const mention = `<@${w.discord.botId}>`;
    for (const [content, expected] of [
      ["zaru poll kaise banate h", "AI"],
      ["zaru rank kya hota h", "AI"],
      ["zaru help me with maths", "AI"],
      ["zaru ban kaise hota h", "AI"],
      ["zaru mute him", "AI"],
      ["zaru ask what is 2+2", "AI"],
      [`${mention}, daily kab milta h`, "AI"],
      ["zaru daily do", "command"],
      ["zaru stop the song pls", "command"],
      ["zaru slots 100", "command"],
      [`zaru rank ${at}`, "command"],
      ["zaru fun 8ball will i win?", "command"],
      ["zaru confess post i love pizza", "command"],
      ["zaru play kya baat hai", "command"],
      [`zaru ban ${at} he keeps spamming gifs`, "command"],
      ["zaru ask private:true hello there", "command"],
      ["?rank kya hota h", "command"],
      ["zaru", "command"],
      ["just talking about zaru", "command"],
    ] as const) {
      expect([content, await goes(w.members.member, content)]).toEqual([content, expected]);
    }
  });

  it("knows a picture from a song", async () => {
    expect(await goes(w.members.mod, "zaru add this as an emoji", picture)).toBe("AI");
    expect(await goes(w.members.mod, "zaru add <:kek:123456789012345678> to the server")).toBe("AI");
    expect(await goes(w.members.member, `<@${w.discord.botId}>`, picture)).toBe("AI");
    expect(await goes(w.members.member, "zaru play kesariya")).toBe("command");
  });

  it("stays a command when the AI is off, not allowed, or not for this person", async () => {
    w.home.override("ask", "deny", { userId: w.members.member.id });
    expect(await goes(w.members.member, "zaru rank kya hota h")).toBe("command");
    vi.stubEnv("AI_AGENT", "members");
    expect(await goes(w.members.mod, "zaru lock this channel")).toBe("command");
    vi.stubEnv("AI_AGENT", "off");
    expect(await goes(w.members.vip, "zaru rank kya hota h")).toBe("command");
  });

  it("runs the command when the sentence can't be told", async () => {
    vi.spyOn(logger, "warn").mockImplementation(() => undefined);
    vi.spyOn(w.client.guildConfig, "get").mockRejectedValue(new Error("the database is down"));
    const run = vi.fn();
    await routeZaruSentence(await write(w.members.mod, "zaru lock this channel"), w.client, run);
    expect(run).toHaveBeenCalledTimes(1);
  });
});

// ───────────────────────────────────────────────────────────── words

describe("short messages", () => {
  it("knows thanks from everything else", () => {
    for (const text of ["ty", "thankssss", "thanks bhai", "ty 🙏", "ok", "okay thanks a lot", "shukriya", "theek hai", "👍", "thx zaru", "lmao"]) expect([text, isThanks(text)]).toEqual([text, true]);
    for (const text of ["", "thanks but who won", "ok now ban him", "no", "bhai", "ok?? 9 baje", "🤔?", "nice try, lock it"]) expect([text, isThanks(text)]).toEqual([text, false]);
  });

  it("knows a question, in English and Hinglish", () => {
    for (const text of ["who won?", "wait so who got potm", "kon sa player", "kitna score tha", "bhai kab h", "can you explain", "explain it", "matlab kya", "really? 😂", "zaru kidhar"]) expect([text, isQuestion(text)]).toEqual([text, true]);
    for (const text of ["score galat hai", "lol he said why", "can we play", "haha same", ""]) expect([text, isQuestion(text)]).toEqual([text, false]);
  });

  it("knows a stop word", () => {
    for (const text of ["stop", "Stop!", "ruk ja", "pls stop", "cancel that", "bas karo"]) expect([text, isStop(text)]).toEqual([text, true]);
    for (const text of ["stop the music", "stopwatch", "", "don't stop"]) expect([text, isStop(text)]).toEqual([text, false]);
  });

  it("remembers the last thousand answers", () => {
    for (let i = 0; i < 1_005; i++) rememberAnswer(`m${i}`, { turnId: "t", guildId: "g", userId: "u", at: i });
    expect(knownAnswer("m4")).toBeNull();
    expect(knownAnswer("m5")).not.toBeNull();
    expect(knownAnswer("m1004")).not.toBeNull();
  });
});
