// Quick messages in the AI channel, from the event handler to the answer: what becomes one question, what waits, and
// what never does.
import type { GuildMember, Message } from "discord.js";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const claude = vi.hoisted(() => {
  process.env.AI_SPEND_FILE = `${process.env.TMPDIR ?? process.env.TEMP ?? "/tmp"}/zaru-burst-${process.pid}.json`;
  process.env.LOG_LEVEL = "silent";
  delete process.env.AI_AGENT;
  return { request: vi.fn(), old: vi.fn() };
});
vi.mock("../claude.js", async (original) => ({ ...(await original<typeof import("../claude.js")>()), claudeToolRequest: claude.request }));
vi.mock("../assistant/chat.js", async (original) => ({ ...(await original<typeof import("../assistant/chat.js")>()), conversationalReply: claude.old }));

import { aiChatEvent } from "../../modules/community/events/ai-chat.js";
import { resetBurstsForTests } from "./burst.js";
import { resetCapsForTests } from "./caps.js";
import { forgetAnswersForTests, loadAgentTurn } from "./entry.js";
import { createRegistry } from "./registry.js";
import { resetRestGuardForTests } from "./rest-guard.js";
import { clearAgentRuntimeForTests, setAgentRuntime } from "./runtime.js";
import { scriptedClaude, says, type ScriptedClaude, type ScriptedReply } from "./testing/fake-claude.js";
import { createWorld, type World } from "./testing/fakes.js";
import { AGENT_TOOLS } from "./tools/index.js";
import { resetTurnsForTests } from "./turn.js";
import type { AnyAgentTool } from "./types.js";
import { resetSchedulerForTests } from "./ui/scheduler.js";

const registry = createRegistry(AGENT_TOOLS as readonly AnyAgentTool[], { env: {} });
let w: World;
let script: ScriptedClaude;
const answers = (...replies: ScriptedReply[]): void => {
  script = scriptedClaude(replies);
  claude.request.mockImplementation(script.request);
};

beforeAll(async () => void (await loadAgentTurn()), 60_000);
beforeEach(() => {
  vi.stubEnv("ANTHROPIC_API_KEY", "test");
  for (const name of ["AI_AGENT", "AI_PROVIDER", "GEMINI_API_KEY", "OPENAI_API_KEY", "AI_HOME_GUILDS", "AI_AGENT_GUILDS", "AI_BURST_MS"]) vi.stubEnv(name, "");
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  w = createWorld();
  w.settings.features.aiChatChannelId = w.channels.general.id;
  setAgentRuntime({ registry, store: w.store });
  claude.old.mockResolvedValue("from the chat before");
  answers(says("One."), says("Two."), says("Three."));
});
afterEach(() => {
  resetBurstsForTests();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  claude.request.mockReset();
  claude.old.mockReset();
  resetSchedulerForTests();
  resetRestGuardForTests();
  resetCapsForTests();
  resetTurnsForTests();
  clearAgentRuntimeForTests();
  forgetAnswersForTests();
});

/** somebody writes, and the gateway brings it; `file`: with an attachment */
async function write(member: GuildMember, content: string, file?: string): Promise<Message> {
  const { general } = w.channels;
  const message = await general.messages.fetch(w.home.addMessage(general.id, { authorId: member.id, content: content || " ", at: Date.now() }));
  if (!content) message.content = "";
  if (file) message.attachments.set("1", { id: "1", name: file, contentType: "video/mp4", size: 100, url: "https://cdn.discordapp.com/attachments/1/1/a.mp4" } as never);
  void Promise.resolve(aiChatEvent.execute(message as never));
  await vi.advanceTimersByTimeAsync(0);
  return message;
}
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);
/** the asker's words in each request */
const asked = (): string[] => script.requests.map((req) => /<request from="<@\d+>">([\s\S]*)<\/request>/.exec(JSON.parse(JSON.stringify(req.messages)).at(-1).content.at(-1).text)![1]!);
/** ZARU's messages as they stand in the end */
const standing = async () => (await w.channels.general.messages.fetch({ limit: 50 })).filter((m) => m.author.id === w.discord.botId).map((m) => m.content).reverse();
const replies = () => w.discord.postsIn(w.channels.general.id).map((body) => ({ content: body.content, to: body.message_reference?.message_id }));

describe("messages one after the other", () => {
  it("are one question, answered under the last one", async () => {
    await write(w.members.member, "hey");
    await pass(500);
    await write(w.members.member, "which laptop is good");
    await pass(500);
    const last = await write(w.members.member, "for college under 60k");
    expect(script.requests).toHaveLength(0);
    await pass(3_000);
    expect(asked()).toEqual(["hey\nwhich laptop is good\nfor college under 60k"]);
    expect(replies().map(({ to }) => to)).toEqual([last.id]);
    expect(await standing()).toEqual(["One."]);
    expect(await w.store.turns.countToday(w.guild.id, w.members.member.id, "answer")).toMatchObject({ turns: 1 });
  });

  it("keep their end when they are too long together: the oldest goes", async () => {
    const [a, b, c] = ["a", "b", "c"].map((letter) => `${letter.repeat(1_890)} end`);
    for (const text of [a!, b!, c!]) await write(w.members.member, text);
    await pass(3_000);
    expect(asked()).toEqual([`${b}\n${c}`]);
  });

  it("of two people stay two questions", async () => {
    await write(w.members.member, "what is a black hole");
    await write(w.members.vip, "what is a white dwarf");
    await write(w.members.member, "and how big");
    await pass(3_000);
    expect(asked().sort()).toEqual(["what is a black hole\nand how big", "what is a white dwarf"]);
  });

  it("wait four seconds in all, and not at all once there are five", async () => {
    for (let i = 0; i < 4; i++) {
      await write(w.members.member, `line ${i}`);
      await pass(1_100);
    }
    await pass(0);
    expect(asked()).toEqual(["line 0\nline 1\nline 2\nline 3"]);
    for (let i = 0; i < 5; i++) await write(w.members.vip, `word ${i}`);
    await pass(10);
    expect(asked()[1]).toBe("word 0\nword 1\nword 2\nword 3\nword 4");
  });

  it("that say thank you or hello get what one such message gets", async () => {
    await write(w.members.member, "hi");
    await pass(2_000);
    expect(script.requests).toHaveLength(0);
    expect(replies()).toHaveLength(1);
  });
});

describe("a message that was deleted while the others waited", () => {
  const remove = (message: Message): void => {
    message.channel.messages.cache.delete(message.id);
    w.rest.fail("GET", new RegExp(`/messages/${message.id}$`), 10008);
  };

  it("is left out", async () => {
    const gone = await write(w.members.member, "something rude");
    await write(w.members.member, "which laptop is good");
    remove(gone);
    await pass(3_000);
    expect(asked()).toEqual(["which laptop is good"]);
  });

  it("leaves nothing to answer when it was the only one", async () => {
    remove(await write(w.members.member, "something rude"));
    await pass(3_000);
    expect([script.requests.length, replies()]).toEqual([0, []]);
  });
});

describe("a file without words", () => {
  it("belongs to the messages around it, and says nothing alone", async () => {
    await write(w.members.member, "", "clip.mp4");
    await pass(5_000);
    expect(script.requests).toHaveLength(0);
    await write(w.members.member, "what is this song");
    await write(w.members.member, "", "clip.mp4");
    await pass(3_000);
    expect(asked()).toEqual(["what is this song"]);
    expect(JSON.stringify(script.requests[0]!.messages)).toContain("clip.mp4");
  });

  it("makes thanks a question", async () => {
    await write(w.members.member, "thanks");
    await write(w.members.member, "", "clip.mp4");
    await pass(3_000);
    expect(asked()).toEqual(["thanks"]);
  });
});

describe("while an answer is on its way, or just came", () => {
  it("new messages are collected and answered together, instead of a line that it still runs", async () => {
    answers({ after: 6_000, reply: says("One.") }, says("Two."));
    await write(w.members.member, "what is a black hole");
    await pass(2_000);
    await write(w.members.member, "and a white dwarf");
    await pass(1_500);
    await write(w.members.member, "and a quasar");
    await pass(1_500);
    expect(script.requests).toHaveLength(1);
    await pass(8_000);
    expect(asked()).toEqual(["what is a black hole", "and a white dwarf\nand a quasar"]);
    expect(await standing()).toEqual(["One.", "Two."]);
  });

  it("only the newest five of them count", async () => {
    answers({ after: 9_000, reply: says("One.") }, says("Two."));
    await write(w.members.member, "first question");
    await pass(1_500);
    for (let i = 0; i < 7; i++) await write(w.members.member, `line ${i}`);
    await pass(15_000);
    expect(asked()[1]).toBe("line 2\nline 3\nline 4\nline 5\nline 6");
  });

  it("a second question right after the first waits for the pause between two answers and isn't lost", async () => {
    await write(w.members.member, "what is a black hole");
    await pass(1_300);
    expect(script.requests).toHaveLength(1);
    await write(w.members.member, "and a white dwarf");
    await pass(1_300);
    expect(script.requests).toHaveLength(1);
    await pass(2_500);
    expect(asked()).toEqual(["what is a black hole", "and a white dwarf"]);
  });
});

describe("a stop word", () => {
  it("stops the running answer at once, and drops what was collected", async () => {
    answers({ after: 20_000, reply: says("One.") }, says("Two."));
    await write(w.members.member, "what is a black hole");
    await pass(2_000);
    await write(w.members.member, "and a white dwarf");
    await write(w.members.member, "stop");
    await pass(100);
    expect(script.requests[0]!.signal.aborted).toBe(true);
    await pass(10_000);
    expect(script.requests).toHaveLength(1);
  });

  it("takes back what only waits", async () => {
    await write(w.members.member, "what is a black hole");
    await write(w.members.member, "stop");
    await pass(5_000);
    expect([script.requests.length, replies()]).toEqual([0, []]);
    await write(w.members.member, "what is a quasar");
    await pass(3_000);
    expect(asked()).toEqual(["what is a quasar"]);
  });
});

describe("nothing waits", () => {
  it("when the owner switched it off", async () => {
    vi.stubEnv("AI_BURST_MS", "0");
    await write(w.members.member, "what is a black hole");
    await write(w.members.member, "", "clip.mp4");
    await pass(0);
    expect(asked()).toEqual(["what is a black hole"]);
  });

  it.each(["off", "staff"])("with AI_AGENT=%s: the chat from before answers", async (flag) => {
    vi.stubEnv("AI_AGENT", flag);
    await write(w.members.member, "what is a black hole");
    await pass(0);
    expect(script.requests).toHaveLength(0);
    expect(claude.old).toHaveBeenCalledWith(expect.objectContaining({ text: "what is a black hole" }));
    await write(w.members.vip, "", "clip.mp4");
    await pass(0);
    expect(claude.old).toHaveBeenCalledTimes(1);
  });
});

it("the chat from before gets the last message when the AI steps back during the wait", async () => {
  await write(w.members.member, "hey");
  await write(w.members.member, "which laptop is good");
  vi.stubEnv("AI_AGENT", "staff");
  await pass(3_000);
  expect(claude.old).toHaveBeenCalledTimes(1);
  expect(claude.old).toHaveBeenCalledWith(expect.objectContaining({ text: "which laptop is good" }));
});
