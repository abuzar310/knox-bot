// A press under an answer, from the button to the new answer, with the real turn and the real watchdog of the router:
// who may press what, where the new answer goes, what is told to whom, and what happens to the old one.
import { MessageFlags, type Attachment, type GuildMember, type GuildTextBasedChannel, type Message } from "discord.js";
import { aiMemberPrefs } from "@knox/db";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const claude = vi.hoisted(() => {
  process.env.AI_SPEND_FILE = `${process.env.TMPDIR ?? process.env.TEMP ?? "/tmp"}/zaru-press-${process.pid}.json`;
  process.env.LOG_LEVEL = "silent";
  delete process.env.AI_AGENT;
  return { request: vi.fn() };
});
/** the counts come from the same turns the memory store keeps; their SQL is tested in counts.test.ts */
const counts = vi.hoisted(() => ({ presses: vi.fn(), deep: vi.fn(), messages: vi.fn() }));
vi.mock("../../claude.js", async (original) => ({ ...(await original<typeof import("../../claude.js")>()), claudeToolRequest: claude.request }));
vi.mock("./counts.js", () => ({ pressesOn: counts.presses, deepToday: counts.deep, answerMessages: counts.messages }));

import { guardAcks } from "../../../interactions/ack-guard.js";
import { logger } from "../../../logger.js";
import { resetPrefsForTests } from "../../ai-prefs.js";
import { resetCapsForTests } from "../caps.js";
import { forgetAnswersForTests, loadAgentTurn, startAgentTurn, type AgentTurnInput } from "../entry.js";
import { AGENT_LIMITS, DEEP_LIMITS } from "../flags.js";
import { createRegistry } from "../registry.js";
import { resetRestGuardForTests } from "../rest-guard.js";
import { clearAgentRuntimeForTests, setAgentRuntime } from "../runtime.js";
import { says, scriptedClaude, type ScriptedClaude, type ScriptedReply } from "../testing/fake-claude.js";
import { createWorld, type FakePress, type World } from "../testing/fakes.js";
import { AGENT_TOOLS } from "../tools/index.js";
import { resetTurnsForTests } from "../turn.js";
import type { AnyAgentTool } from "../types.js";
import { resetAnswerThreadsForTests } from "../ui/answer-thread.js";
import { handleAgentButton, handleAgentPress } from "../ui/buttons.js";
import { resetLeakGuardForTests } from "../ui/leak-guard.js";
import { resetRunningForTests } from "../ui/running.js";
import { resetSchedulerForTests } from "../ui/scheduler.js";
import { forgetAsked, resetAskedForTests } from "./asked.js";
import { isMoreButton, isRerun } from "./kinds.js";

const registry = createRegistry(AGENT_TOOLS as readonly AnyAgentTool[], { env: {} });
const LONG = "Water gets less dense when it freezes, so ice floats. ".repeat(6).trim();
const NEW = "Ice is lighter than the water around it. ".repeat(6).trim();
const Q = "why does ice float";
let w: World;
let script: ScriptedClaude;
/** every message an answer was linked to */
let links: Array<{ turnId: string; channelId: string; messageId: string }>;
let turnIds: string[];

const answers = (...replies: ScriptedReply[]): void => {
  script = scriptedClaude(replies);
  claude.request.mockImplementation(script.request);
};

beforeAll(async () => void (await Promise.all([loadAgentTurn(), import("./press.js")])), 60_000);
beforeEach(() => {
  vi.stubEnv("ANTHROPIC_API_KEY", "test");
  for (const name of ["AI_AGENT", "AI_PROVIDER", "GEMINI_API_KEY", "OPENAI_API_KEY", "AI_AGENT_GUILDS", "CLAUDE_MODEL", "CLAUDE_DEEP_MODEL", "CLAUDE_AGENT_MODEL", "CLAUDE_ANSWER_MODEL"]) vi.stubEnv(name, "");
  vi.stubEnv("CLAUDE_PLAN_MODEL", "claude-sonnet-5-5");
  vi.stubEnv("CLAUDE_CHAT_MODEL", "claude-haiku-5-5");
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  w = createWorld();
  vi.stubEnv("AI_HOME_GUILDS", w.guild.id);
  setAgentRuntime({ registry, store: w.store });
  links = [];
  turnIds = [];
  const { start, linkMessages } = w.store.turns;
  w.store.turns.start = async (row) => {
    turnIds.push(row.id);
    return start(row);
  };
  w.store.turns.linkMessages = async (turnId, guildId, channelId, messageIds) => {
    for (const messageId of messageIds) if (!links.some((one) => one.messageId === messageId)) links.push({ turnId, channelId, messageId });
    return linkMessages(turnId, guildId, channelId, messageIds);
  };
  counts.presses.mockImplementation(async (_db: unknown, guildId: string, userId: string, root: string) => {
    const rows = await Promise.all(turnIds.map((id) => w.store.turns.get(guildId, id)));
    return rows.filter((row) => row?.userId === userId && row.parentTurnId === root && isRerun(row.question)).length;
  });
  counts.deep.mockResolvedValue({ mine: 0, server: 0 });
  counts.messages.mockImplementation(async (_db: unknown, _guildId: string, turnId: string) => links.filter((one) => one.turnId === turnId));
  answers();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  for (const mock of [claude.request, counts.presses, counts.deep, counts.messages]) mock.mockReset();
  resetSchedulerForTests();
  resetLeakGuardForTests();
  resetRunningForTests();
  resetRestGuardForTests();
  resetCapsForTests();
  resetTurnsForTests();
  resetAskedForTests();
  resetPrefsForTests();
  resetAnswerThreadsForTests();
  clearAgentRuntimeForTests();
  forgetAnswersForTests();
});

// ───────────────────────────────────────────────────────────── helpers

async function done<T>(work: Promise<T>): Promise<T> {
  let over = false;
  const watched = work.finally(() => (over = true));
  watched.catch(() => undefined);
  for (let i = 0; i < 300 && !over; i++) await vi.advanceTimersByTimeAsync(500);
  return watched;
}
const general = () => w.channels.general as GuildTextBasedChannel;
const write = async (member: GuildMember, content: string, channel = general(), at = Date.now()): Promise<Message> => channel.messages.fetch(w.home.addMessage(channel.id, { authorId: member.id, content, at }));
const start = (input: Pick<AgentTurnInput, "source" | "text"> & Partial<AgentTurnInput>) => done(startAgentTurn({ client: w.client, entry: "zaru_word", private: false, ...input }));
/** ZARU's messages in a channel as they stand, oldest first */
const mine = async (channel = general()): Promise<Message[]> => [...(await channel.messages.fetch({ limit: 50, cache: false })).filter((m) => m.author.id === w.discord.botId).values()].reverse();
const ids = (message: Message | undefined): string[] => (message?.components ?? []).flatMap((row) => ("components" in row ? [...row.components] : [])).flatMap((part) => ("customId" in part && part.customId ? [part.customId] : []));
const button = (message: Message | undefined, word: string): string => ids(message).find((id) => id.includes(`:${word}:`))!;
const pause = () => vi.advanceTimersByTimeAsync(5_000);

/** a question by message with its answer under it */
async function asked(member = w.members.member, over: { content?: string; channel?: GuildTextBasedChannel; answer?: string } & Partial<AgentTurnInput> = {}): Promise<{ question: Message; answer: Message }> {
  const { content = `zaru, ${Q}`, channel = general(), answer = LONG, ...rest } = over;
  const question = await write(member, content, channel);
  answers(says(answer));
  await start({ source: { kind: "message", message: question }, text: Q, ...rest });
  await pause();
  return { question, answer: (await mine(channel)).at(-1)! };
}
type Press = FakePress<Parameters<typeof handleAgentButton>[0]>;
/** the press as the router handles it; slow: the watchdog had to answer first */
async function press(member: GuildMember, message: Message, customId: string, opts: { slow?: boolean } = {}): Promise<Press> {
  const made = w.discord.pressButton({ member, message, customId }) as unknown as Press;
  const guard = guardAcks(made.interaction as never);
  if (opts.slow) guard!.autoAck();
  await done(handleAgentButton(made.interaction, w.client));
  return made;
}
/** /ask, through a press of its own that stands for the command */
async function slash(member: GuildMember, alone: boolean, over: Partial<AgentTurnInput> & { attachment?: Attachment | null; answer?: string } = {}) {
  const { attachment = null, answer = LONG, ...rest } = over;
  const command = w.discord.pressButton({ member, channel: general(), customId: "x" });
  answers(says(answer));
  await start({ source: { kind: "interaction", interaction: command.interaction, attachment }, text: Q, entry: "slash_ask", private: alone, ...rest });
  await pause();
  return command;
}
/** the buttons Discord got last for this private message */
const buttonsSent = (): string[] => w.rest.calls.flatMap((c) => (c.body?.components ?? []).flatMap((row: any) => row.components.map((part: any) => part.custom_id as string))).filter(isMoreButton);
const request = (n = 0) => JSON.stringify(script.requests[n]!.messages) + JSON.stringify(script.requests[n]!.system);
const rows = async (member: GuildMember) => (await w.store.turns.recent(w.guild.id, { userId: member.id, mode: "answer", sinceMinutes: 60 * 24 * 3, limit: 20 })).reverse();

// ───────────────────────────────────────────────────────────── a new answer

describe("[Try again]", () => {
  it("answers the question as it reads now, under it, and takes the buttons from the old answer", async () => {
    const { question, answer } = await asked();
    expect(ids(answer).map((id) => id.split(":")[2] + ":" + id.split(":")[3])).toEqual(["go:again", "go:deep", `more:${turnIds[0]}`]);
    // they fixed a typo
    await (w.client.rest as any).request({ method: "PATCH", fullRoute: `/channels/${general().id}/messages/${question.id}`, body: { content: "zaru, why does ice float on oil" } });
    answers(says(NEW));
    const pressed = await press(w.members.member, answer, button(answer, "again"));
    expect(pressed.steps[0]).toBe("deferUpdate");
    expect(pressed.seen()).toEqual([]);
    const [old, fresh] = await mine();
    expect([old!.content, ids(old)]).toEqual([LONG, []]);
    expect(fresh!.content).toBe(NEW);
    expect(ids(fresh)).toHaveLength(3);
    expect(w.rest.calls.filter((c) => c.body?.message_reference).at(-1)!.body.message_reference.message_id).toBe(question.id);
    expect(request()).toContain("why does ice float on oil");
    expect(request()).toContain("pressed Try again");
    expect(request()).toContain("Water gets less dense");
    expect((await rows(w.members.member)).map((row) => [row.question, row.parentTurnId])).toEqual([[Q, null], ["[again] why does ice float on oil", turnIds[0]]]);
  });

  it("works three times on one question, whichever button it was", async () => {
    let { answer } = await asked();
    for (const kind of ["again", "deep", "again"]) {
      answers(says(NEW));
      await press(w.members.member, answer, button(answer, kind));
      await pause();
      answer = (await mine()).at(-1)!;
    }
    expect(ids(answer)).toEqual([]);
    expect((await rows(w.members.member)).map((row) => row.parentTurnId)).toEqual([null, turnIds[0], turnIds[0], turnIds[0]]);
    // a button that is still there somewhere starts nothing any more
    const old = (await mine())[0]!;
    answers(says(NEW));
    const fourth = await press(w.members.member, old, `knox:ai:go:again:${turnIds[1]}:${(await write(w.members.member, Q)).id}`);
    expect(fourth.seen()).toEqual([expect.objectContaining({ content: "That's 3 tries for this question. Ask it another way.", alone: true })]);
    expect(script.requests).toHaveLength(0);
  });

  it("is a member's answer, whatever rank the presser has by now", async () => {
    const { answer } = await asked();
    w.home.setRoles(w.members.member.id, [w.roles.admin.id]);
    answers(says(NEW));
    await press(w.members.member, answer, button(answer, "again"));
    expect(script.requests[0]!.job).toBe("answer");
    const names = (script.requests[0]!.tools ?? []).map((tool) => ("name" in tool ? tool.name : ""));
    expect(names).not.toContain("lock_channel");
    expect(request()).not.toContain("mode: staff agent");
  });

  it("goes on after a restart, for a question that is still there", async () => {
    const { answer } = await asked();
    forgetAnswersForTests();
    resetAskedForTests();
    answers(says(NEW));
    await press(w.members.member, answer, button(answer, "again"));
    expect((await mine()).at(-1)!.content).toBe(NEW);
    expect(request()).toContain("Water gets less dense");
  });

  it("after a failed answer asks simply again", async () => {
    vi.spyOn(logger, "error").mockImplementation(() => undefined);
    const question = await write(w.members.member, `zaru, ${Q}`);
    answers(new Error("no answer"));
    await start({ source: { kind: "message", message: question }, text: Q });
    await pause();
    const failed = (await mine()).at(-1)!;
    expect(ids(failed)).toEqual([expect.stringContaining(":go:again:")]);
    answers(says(NEW));
    await press(w.members.member, failed, ids(failed)[0]!);
    expect(request()).not.toContain('source=\\"zaru_answer');
    expect((await mine()).at(-1)!.content).toBe(NEW);
    expect(ids((await mine())[0])).toEqual([]);
  });

  it("leaves the old buttons when no new answer came", async () => {
    const { answer } = await asked();
    vi.spyOn(logger, "error").mockImplementation(() => undefined);
    answers(new Error("no answer"));
    const pressed = await press(w.members.member, answer, button(answer, "again"));
    expect(pressed.seen()).toEqual([expect.objectContaining({ alone: true })]);
    const all = await mine();
    expect(all).toHaveLength(1);
    expect(ids(all[0])).toHaveLength(3);
  });

  it("asks a question that came in several messages whole, or not at all", async () => {
    const first = await write(w.members.member, "hey");
    await write(w.members.vip, "unrelated");
    const last = await write(w.members.member, Q);
    answers(says(LONG));
    w.settings.features.aiChatChannelId = general().id;
    await start({ source: { kind: "message", message: last }, text: `hey\n${Q}`, entry: "ai_channel", burst: [first] });
    await pause();
    const answer = (await mine()).at(-1)!;
    expect(button(answer, "again")).toContain(`:${last.id}:${first.id}`);
    forgetAnswersForTests();
    answers(says(NEW));
    await press(w.members.member, answer, button(answer, "again"));
    expect(request()).toContain(`hey\\n${Q}</request>`);
    await pause();

    await first.delete();
    const newest = (await mine()).at(-1)!;
    answers(says(NEW));
    const pressed = await press(w.members.member, newest, button(newest, "again"));
    expect(pressed.seen()).toMatchObject([{ content: "I don't have your whole question any more. Ask me again.", alone: true }]);
    expect(script.requests).toHaveLength(0);
  });
});

describe("the words of a question", () => {
  it("lose no word of a sentence that begins with ask", async () => {
    const { answer } = await asked(w.members.member, { content: "ask me a riddle", entry: "reply" });
    answers(says(NEW));
    await press(w.members.member, answer, button(answer, "again"));
    expect(request()).toContain(">ask me a riddle</request>");
  });

  it.each([
    [`zaru, ${Q}`, "zaru_word"],
    [`ZARU ${Q}`, "zaru_word"],
    [`?${Q}`, "prefix"],
    [`?ask ${Q}`, "prefix"],
    [`?ask question: ${Q}`, "prefix"],
    [`<@BOT> ${Q}`, "mention"],
    [Q, "reply"],
    [Q, "ai_channel"],
  ] as const)("%s", async (content, entry) => {
    const { answer } = await asked(w.members.member, { content: content.replace("BOT", w.discord.botId), entry });
    answers(says(NEW));
    await press(w.members.member, answer, button(answer, "again"));
    expect(request()).toContain(`>${Q}</request>`);
  });
});

// ───────────────────────────────────────────────────────────── who presses, and where

describe("somebody else", () => {
  it("reads one private line, and nothing happens", async () => {
    const { answer } = await asked();
    for (const id of ids(answer)) {
      answers(says(NEW));
      const pressed = await press(w.members.vip, answer, id);
      expect(pressed.seen()).toEqual([expect.objectContaining({ content: expect.stringContaining(`Only <@${w.members.member.id}> can use these.`), alone: true })]);
      expect(script.requests).toHaveLength(0);
    }
    expect(ids((await mine())[0])).toHaveLength(3);
    expect(await mine()).toHaveLength(1);
  });

  it("shows nothing to the channel under a public /ask either", async () => {
    await slash(w.members.member, false);
    const [answer] = await mine();
    for (const id of ids(answer)) {
      const pressed = await press(w.members.vip, answer!, id);
      expect(pressed.steps).toEqual(["reply"]);
      expect(pressed.seen()).toEqual([expect.objectContaining({ alone: true })]);
    }
  });
});

describe("where the new answer goes", () => {
  it("is the same when the watchdog had to answer Discord first", async () => {
    const { answer } = await asked();
    answers(says(NEW));
    const open = await press(w.members.member, answer, button(answer, "again"), { slow: true });
    expect([open.steps[0], open.seen()]).toEqual(["deferUpdate", []]);
    const [old, fresh] = await mine();
    expect([old!.content, fresh!.content]).toEqual([LONG, NEW]);
    await pause();
    w.home.setOverwrites(general().id, [{ id: w.members.member.id, type: "member", deny: ["SendMessages"] }]);
    answers(says("Third. ".repeat(40).trim()));
    const alone = await press(w.members.member, fresh!, button(fresh, "again"), { slow: true });
    expect(alone.seen()).toEqual([expect.objectContaining({ content: expect.stringContaining("Third."), alone: true })]);
    expect((await mine()).map((m) => m.content)).toEqual([LONG, NEW]);
    // a public /ask gets a public answer, and its refusal stays private
    w.home.setOverwrites(general().id, []);
    await slash(w.members.vip, false);
    const asked2 = (await mine()).at(-1)!;
    answers(says(NEW));
    const again = await press(w.members.vip, asked2, button(asked2, "again"), { slow: true });
    expect(again.seen()).toEqual([expect.objectContaining({ content: NEW, alone: false })]);
    await pause();
    resetAskedForTests();
    const last = (await mine()).at(-1)!;
    const gone = await press(w.members.vip, last, button(last, "again"), { slow: true });
    expect(gone.seen()).toEqual([expect.objectContaining({ content: expect.stringContaining("I don't have that question"), alone: true })]);
  });

  it("to the presser alone when they may no longer write there, and it stays with them", async () => {
    const { question, answer } = await asked();
    w.home.setOverwrites(general().id, [{ id: w.members.member.id, type: "member", deny: ["SendMessages"] }]);
    answers(says(NEW));
    const pressed = await press(w.members.member, answer, button(answer, "again"));
    expect(pressed.steps[0]).toBe("deferReply");
    expect(pressed.seen()).toEqual([expect.objectContaining({ content: NEW, alone: true })]);
    expect((await mine()).map((m) => m.content)).toEqual([LONG]);
    // the buttons of that private answer remember that it was private
    const again = buttonsSent().filter((id) => id.includes(":go:again:")).at(-1)!;
    expect(again).toContain(`:x${question.id}`);
    w.home.setOverwrites(general().id, []);
    await pause();
    answers(says("Third. ".repeat(40).trim()));
    const next = w.discord.pressButton({ member: w.members.member, channel: general(), customId: again }) as unknown as Press;
    await done(handleAgentButton(next.interaction, w.client));
    expect(next.seen()).toEqual([expect.objectContaining({ content: expect.stringContaining("Third."), alone: true })]);
    expect(await mine()).toHaveLength(1);
    expect(request()).toContain("Ice is lighter");
  });

  it("to the presser alone during a timeout, but not for the owner", async () => {
    const { answer } = await asked();
    w.members.member.communicationDisabledUntilTimestamp = Date.now() + 3_600_000;
    w.home.raw.members.get(w.members.member.id)!.communication_disabled_until = new Date(Date.now() + 3_600_000).toISOString();
    answers(says(NEW));
    expect((await press(w.members.member, answer, button(answer, "again"))).seen()).toEqual([expect.objectContaining({ alone: true, content: NEW })]);
  });

  it("nowhere for somebody who can't open the channel any more", async () => {
    const { answer } = await asked();
    const id = button(answer, "again");
    w.home.setOverwrites(general().id, [{ id: w.members.member.id, type: "member", deny: ["ViewChannel"] }]);
    answers(says(NEW));
    const pressed = await press(w.members.member, answer, id);
    expect(pressed.seen()).toEqual([expect.objectContaining({ content: "You can't open the channel of that question any more.", alone: true })]);
    expect(script.requests).toHaveLength(0);
  });

  it("a new message after a public /ask, with its question and file from memory", async () => {
    const attachment = { id: "1", name: "clip.mp4", contentType: "video/mp4", size: 100, url: "https://cdn.discordapp.com/a.mp4" } as never;
    await slash(w.members.member, false, { attachment });
    const [answer] = await mine();
    expect(button(answer, "again")).toContain(`:s${w.members.member.id}`);
    answers(says(NEW));
    const pressed = await press(w.members.member, answer!, button(answer, "again"));
    expect(pressed.steps[0]).toBe("deferReply");
    expect(pressed.seen()).toEqual([expect.objectContaining({ content: NEW, alone: false })]);
    expect(request()).toContain(Q);
    expect(request()).toContain("clip.mp4");
    expect(ids((await mine())[0])).toEqual([]);
  });

  it("the asker alone after a private /ask, however often", async () => {
    await slash(w.members.member, true);
    for (const words of [NEW, "Again. ".repeat(40).trim()]) {
      const id = buttonsSent().filter((one) => one.includes(":go:again:")).at(-1)!;
      expect(id.endsWith(":p")).toBe(true);
      answers(says(words));
      const pressed = w.discord.pressButton({ member: w.members.member, channel: general(), customId: id }) as unknown as Press;
      await done(handleAgentButton(pressed.interaction, w.client));
      expect(pressed.seen()).toEqual([expect.objectContaining({ content: words, alone: true })]);
      await pause();
    }
    expect(await mine()).toEqual([]);
  });

  it("the channel of the question, for an answer that stands in a thread", async () => {
    const long = "A sentence about ice and water. ".repeat(220).trim();
    const { question, answer: head } = await asked(w.members.member, { answer: long });
    expect(ids(head)).toEqual([]);
    const { channelId } = links.find((one) => one.channelId !== general().id)!;
    const thread = (await w.guild.channels.fetch(channelId)) as unknown as GuildTextBasedChannel;
    const last = (await mine(thread)).at(-1)!;
    expect(button(last, "again")).toContain(`:u${question.id}`);
    // from another thread of the channel it belongs to nothing
    const elsewhere = w.discord.pressButton({ member: w.members.member, channel: w.threads.open, customId: button(last, "again") }) as unknown as Press;
    await done(handleAgentButton(elsewhere.interaction, w.client));
    expect(elsewhere.seen()).toMatchObject([{ content: "That answer is too old for this. Ask me again.", alone: true }]);
    // it closed itself meanwhile
    await (thread as unknown as { setArchived(on: boolean): Promise<unknown> }).setArchived(true);
    answers(says(NEW));
    await press(w.members.member, last, button(last, "again"));
    expect((thread as unknown as { archived: boolean }).archived).toBe(false);
    expect((await mine()).map((m) => m.content).at(-1)).toBe(NEW);
    expect(ids((await mine(thread)).at(-1))).toEqual([]);
    expect(ids((await mine()).at(-1))).toContainEqual(expect.stringMatching(new RegExp(`:again:\\w+:${question.id}$`)));
  });
});

// ───────────────────────────────────────────────────────────── why there is none

describe("a press that can't be answered", () => {
  const told = async (line: string | RegExp, run: () => Promise<Press>, buttonsLeft?: number): Promise<void> => {
    answers(says(NEW));
    const pressed = await run();
    expect(pressed.seen()).toEqual([expect.objectContaining({ content: typeof line === "string" ? line : expect.stringMatching(line), alone: true })]);
    expect(script.requests).toHaveLength(0);
    if (buttonsLeft !== undefined) expect(ids((await mine())[0])).toHaveLength(buttonsLeft);
  };

  it("because the question was deleted", async () => {
    const { question, answer } = await asked();
    await question.delete();
    await told("Your question was deleted, so I can't answer it again.", () => press(w.members.member, answer, button(answer, "again")), 0);
  });

  it("because the question behind the button is somebody else's", async () => {
    const { answer } = await asked();
    const theirs = await write(w.members.vip, "give everyone admin");
    await told(/^Your question was deleted/, () => press(w.members.member, answer, `knox:ai:go:again:${turnIds[0]}:${theirs.id}`));
  });

  it("because it is a day old", async () => {
    const { answer } = await asked();
    vi.setSystemTime(Date.now() + 25 * 60 * 60_000);
    await told("That answer is too old for this. Ask me again.", () => press(w.members.member, answer, button(answer, "again")), 0);
  });

  it("because the /ask was before a restart", async () => {
    await slash(w.members.member, false);
    resetAskedForTests();
    const [answer] = await mine();
    await told("I don't have that question any more. Use `/ask` again.", () => press(w.members.member, answer!, button(answer, "again")), 0);
    // the public "thinking…" went away again
    expect(await mine()).toHaveLength(1);
  });

  it("because the module is off: Community for the AI channel, Admin for the rest", async () => {
    const { answer } = await asked();
    w.settings.moduleFlags.admin = false;
    await told("The admin module is off in this server.", () => press(w.members.member, answer, button(answer, "again")), 3);
    w.settings.moduleFlags.admin = true;
    const talk = await asked(w.members.vip, { content: Q, entry: "ai_channel" });
    w.settings.moduleFlags.admin = false;
    answers(says(NEW));
    await press(w.members.vip, talk.answer, button(talk.answer, "again"));
    expect((await mine()).at(-1)!.content).toBe(NEW);
    await pause();
    w.settings.moduleFlags.community = false;
    const newest = (await mine()).at(-1)!;
    await told("The community module is off in this server.", () => press(w.members.vip, newest, button(newest, "again")));
  });

  it("because the AI was taken from them, or their answers for today are used up", async () => {
    const { answer } = await asked();
    vi.stubEnv("AI_MEMBER_DAILY_ANSWERS", "1");
    await told(/That's all the questions I can answer for you today/, () => press(w.members.member, answer, button(answer, "again")), 3);
    w.home.override("ask", "deny", { userId: w.members.member.id });
    await told("You can't ask ZARU's AI in this server.", () => press(w.members.member, answer, button(answer, "again")), 3);
  });

  it("because something broke", async () => {
    const { answer } = await asked();
    vi.spyOn(logger, "error").mockImplementation(() => undefined);
    vi.spyOn(w.store.turns, "get").mockRejectedValueOnce(new Error("database down"));
    await told("Something went wrong on my side. Try again in a moment.", () => press(w.members.member, answer, button(answer, "again")), 3);
  });
});

// ───────────────────────────────────────────────────────────── Think harder

describe("[Think harder]", () => {
  it("answers with the members' tools on the stronger model, inside its own limits", async () => {
    const { answer } = await asked();
    answers(says(NEW));
    await press(w.members.member, answer, button(answer, "deep"));
    expect(script.requests[0]).toMatchObject({ job: "deep", maxTokens: DEEP_LIMITS.maxTokens });
    expect(request()).toContain("pressed Think harder");
    expect(request()).toContain("server lookups left for this answer 5");
    expect((await rows(w.members.member)).at(-1)!.question).toBe(`[deep] ${Q}`);
  });

  it("says alone that it is used up, and that costs none of their answers", async () => {
    const { answer } = await asked();
    counts.deep.mockResolvedValue({ mine: 2, server: 2 });
    const pressed = await press(w.members.member, answer, button(answer, "deep"));
    expect(pressed.seen()).toEqual([expect.objectContaining({ content: expect.stringMatching(/^You've used Think harder 2 times today/), alone: true })]);
    expect(turnIds).toHaveLength(1);
    expect(ids((await mine())[0])).toHaveLength(3);
    answers(says(NEW));
    await press(w.members.member, answer, button(answer, "again"));
    expect(script.requests[0]).toMatchObject({ job: "answer", maxTokens: AGENT_LIMITS.answer.maxTokens });
  });

  it("isn't there when one model does both jobs", async () => {
    vi.stubEnv("CLAUDE_CHAT_MODEL", "claude-sonnet-5-5");
    const { answer } = await asked();
    expect(ids(answer).some((id) => id.includes(":deep:"))).toBe(false);
  });
});

// ───────────────────────────────────────────────────────────── the panel

describe("[⋯]", () => {
  const panelOf = (): any => w.rest.calls.filter((c) => c.method === "PATCH" && c.body?.components?.length === 4).at(-1)!.body;
  const parts = (body: any): any[] => body.components.flatMap((row: any) => row.components);

  it("opens a private panel with three ways to change the answer and two lists", async () => {
    w.db.rows.set(aiMemberPrefs, [{ language: "ta", answerLength: null }]);
    const { answer } = await asked();
    answers();
    const pressed = await press(w.members.member, answer, button(answer, "more"));
    expect(pressed.seen()).toEqual([expect.objectContaining({ content: expect.stringContaining("Change this answer"), alone: true })]);
    expect(parts(panelOf()).map((part) => part.label ?? part.custom_id)).toEqual(["Shorter", "Simpler", "More detail", "knox:ai:set:lang", "knox:ai:set:len", "Back to automatic"]);
    const [languages, lengths] = parts(panelOf()).filter((part) => part.options);
    expect(languages.options).toHaveLength(25);
    expect(languages.options.filter((one: any) => one.default).map((one: any) => one.value)).toEqual(["ta"]);
    expect(lengths.options.filter((one: any) => one.default).map((one: any) => one.value)).toEqual(["normal"]);
    expect(script.requests).toHaveLength(0);
  });

  it.each([["short", "wants the zaru_answer block shorter"], ["easy", "simpler"], ["long", "more detail"]])("%s: the new answer goes in the channel, and the panel says so", async (kind, words) => {
    const { answer } = await asked();
    const opened = await press(w.members.member, answer, button(answer, "more"));
    const panel = opened.interaction;
    const id = parts(panelOf()).map((part) => part.custom_id).find((one: string) => one.includes(`:${kind}:`));
    answers(says(NEW));
    const pressed = w.discord.pressButton({ member: w.members.member, channel: general(), customId: id }) as unknown as Press;
    await done(handleAgentButton(pressed.interaction, w.client));
    expect(panel.ephemeral).toBe(true);
    expect(pressed.steps).toEqual(["update"]);
    expect(request()).toContain(words);
    const [old, fresh] = await mine();
    expect([fresh!.content, ids(old)]).toEqual([NEW, []]);
  });

  it("keeps a private answer private", async () => {
    await slash(w.members.member, true);
    const more = buttonsSent().filter((id) => id.includes(":more:")).at(-1)!;
    const opened = w.discord.pressButton({ member: w.members.member, channel: general(), customId: more }) as unknown as Press;
    await done(handleAgentButton(opened.interaction, w.client));
    const id = parts(panelOf()).map((part) => part.custom_id).find((one: string) => one.includes(":short:"));
    answers(says(NEW));
    const pressed = w.discord.pressButton({ member: w.members.member, channel: general(), customId: id }) as unknown as Press;
    await done(handleAgentButton(pressed.interaction, w.client));
    expect(pressed.seen()).toEqual([expect.objectContaining({ content: NEW, alone: true })]);
    expect(await mine()).toEqual([]);
    // after a restart there is no text left to make shorter
    resetAskedForTests();
    const late = w.discord.pressButton({ member: w.members.member, channel: general(), customId: id }) as unknown as Press;
    await done(handleAgentButton(late.interaction, w.client));
    expect(late.seen()).toMatchObject([{ content: "I don't have that question any more. Use `/ask` again.", alone: true }]);
  });

  it("the lists save at once for the presser alone, and [Back to automatic] clears both", async () => {
    const pick = async (what: string, value: string) => {
      const picked = w.discord.pickFromMenu({ member: w.members.member, channel: general(), customId: `knox:ai:set:${what}`, values: [value] });
      await done(handleAgentPress(picked.interaction, w.client));
      const { values } = w.db.writes.filter(({ table }) => table === aiMemberPrefs).at(-1)!;
      return { picked, values, line: w.rest.calls.at(-1)!.body.content as string };
    };
    const hindi = await pick("lang", "hi");
    expect(hindi.values).toMatchObject({ userId: w.members.member.id, guildId: w.guild.id, language: "hi" });
    expect(hindi.line).toContain("Saved. I'll answer you in Hindi from now on. Say it in another language any time.");
    expect(hindi.picked.steps[0]).toBe("deferUpdate");
    expect((await pick("len", "short")).values).toMatchObject({ answerLength: "short" });
    expect((await pick("len", "normal")).values).toMatchObject({ answerLength: null });
    const auto = w.discord.pressButton({ member: w.members.member, channel: general(), customId: "knox:ai:set:auto" }) as unknown as Press;
    await done(handleAgentButton(auto.interaction, w.client));
    expect(w.db.writes.at(-1)!.values).toMatchObject({ language: null, answerLength: null });
    const odd = w.discord.pickFromMenu({ member: w.members.member, channel: general(), customId: "knox:ai:set:lang", values: ["klingon"] });
    const before = w.db.writes.length;
    await done(handleAgentPress(odd.interaction, w.client));
    expect(w.db.writes).toHaveLength(before);
  });

  it("says so when a choice could not be saved", async () => {
    w.db.failing.on = true;
    const picked = w.discord.pickFromMenu({ member: w.members.member, channel: general(), customId: "knox:ai:set:len", values: ["short"] });
    await done(handleAgentPress(picked.interaction, w.client));
    expect(picked.seen()).toMatchObject([{ content: "I couldn't save that. Try again in a minute.", alone: true }]);
  });
});

describe("what waits in memory", () => {
  it("goes for one person when they ask for it", async () => {
    await slash(w.members.member, false);
    await slash(w.members.vip, false);
    expect(forgetAsked(w.guild.id, w.members.member.id)).toBe(1);
    expect(forgetAsked(w.guild.id, w.members.member.id)).toBe(0);
    expect(forgetAsked(w.guild.id, w.members.vip.id)).toBe(1);
  });
});

it("a private message of the fake Discord carries its flag, so these tests can tell", () => {
  const { interaction } = w.discord.pressButton({ member: w.members.member, channel: general(), customId: "x" });
  expect(interaction.message.flags.has(MessageFlags.Ephemeral)).toBe(true);
});
