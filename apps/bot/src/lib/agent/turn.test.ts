// The ways a turn starts besides a plain message: a press or form that goes on from something, the same question once
// more, several quick messages, a stronger model that may say no; and what is kept once the answer stands. What people
// write to ZARU is tested in entry.test.ts.
import { ActionRowBuilder, ButtonBuilder, ButtonStyle, MessageFlags, type GuildMember, type Message } from "discord.js";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const claude = vi.hoisted(() => {
  process.env.AI_SPEND_FILE = `${process.env.TMPDIR ?? process.env.TEMP ?? "/tmp"}/zaru-turn-${process.pid}.json`;
  process.env.LOG_LEVEL = "silent";
  delete process.env.AI_AGENT;
  return { request: vi.fn() };
});
/** what other parts of the bot may say about a turn */
const seams = vi.hoisted(() => ({ noFetch: false, thread: null as { id: string; messageIds: string[] } | null, streamed: [] as Array<{ question: string; deep: boolean }> }));
vi.mock("../claude.js", async (original) => ({ ...(await original<typeof import("../claude.js")>()), claudeToolRequest: claude.request }));
vi.mock("./context/content.js", async (original) => {
  const real = await original<typeof import("./context/content.js")>();
  return { ...real, buildTurnContent: async (input: never) => ({ ...(await real.buildTurnContent(input)), ...(seams.noFetch ? { noFetch: true } : {}) }) };
});
vi.mock("./ui/streamer.js", async (original) => {
  const real = await original<typeof import("./ui/streamer.js")>();
  const createStreamer: typeof real.createStreamer = (...args) => {
    const made = real.createStreamer(...args);
    seams.streamed.push(args[1]);
    return { ...made, finish: async (...end) => ({ ...(await made.finish(...end)), ...(seams.thread ? { thread: seams.thread } : {}) }) };
  };
  return { ...real, createStreamer };
});

import { aiMemberPrefs } from "@knox/db";
import { resetPrefsForTests } from "../ai-prefs.js";
import { chatOnCooldown } from "../assistant/chat.js";
import { logger } from "../../logger.js";
import { hands } from "./areas/hands.js";
import type { AgentArea, TurnEnd, TurnStart } from "./areas/types.js";
import { resetCapsForTests } from "./caps.js";
import type { Continuation, Rerun, TurnInteraction } from "./context/content.js";
import { forgetAnswersForTests, hasRunningTurn, knownAnswer, loadAgentTurn, startAgentTurn, stopRunningTurns, type AgentTurnInput, type TurnProfile } from "./entry.js";
import { AGENT_LIMITS } from "./flags.js";
import { createRegistry } from "./registry.js";
import { resetRestGuardForTests } from "./rest-guard.js";
import { clearAgentRuntimeForTests, setAgentRuntime } from "./runtime.js";
import { createWorld, nextId, plannedStep, waitingPlan, type FakePress, type World } from "./testing/fakes.js";
import { calls, message, says, scriptedClaude, toolUse, type ScriptedClaude, type ScriptedReply } from "./testing/fake-claude.js";
import { AGENT_TOOLS } from "./tools/index.js";
import { resetTurnsForTests } from "./turn.js";
import type { AnyAgentTool } from "./types.js";
import { HELD_NOTICE, resetLeakGuardForTests } from "./ui/leak-guard.js";
import { replyToCard, sendEditForm } from "./ui/plan-edit.js";
import { resetRunningForTests } from "./ui/running.js";
import { resetSchedulerForTests } from "./ui/scheduler.js";

const registry = createRegistry(AGENT_TOOLS as readonly AnyAgentTool[], { env: {} });
const QUESTION = "tell me about black holes";
const plugged = { ...hands };
let w: World;
let script: ScriptedClaude;

const answers = (...replies: ScriptedReply[]): void => {
  script = scriptedClaude(replies);
  claude.request.mockImplementation(script.request);
};

beforeAll(async () => void (await loadAgentTurn()), 60_000);
beforeEach(() => {
  vi.stubEnv("ANTHROPIC_API_KEY", "test");
  for (const name of ["AI_AGENT", "AI_PROVIDER", "GEMINI_API_KEY", "OPENAI_API_KEY", "AI_HOME_GUILDS", "AI_AGENT_GUILDS"]) vi.stubEnv(name, "");
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  w = createWorld();
  setAgentRuntime({ registry, store: w.store });
  Object.assign(seams, { noFetch: false, thread: null, streamed: [] });
  answers();
});
afterEach(() => {
  const { before, header, under, after } = plugged;
  Object.assign(hands, { before, header, under, after });
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  claude.request.mockReset();
  resetSchedulerForTests();
  resetLeakGuardForTests();
  resetRunningForTests();
  resetRestGuardForTests();
  resetCapsForTests();
  resetTurnsForTests();
  resetPrefsForTests();
  clearAgentRuntimeForTests();
  forgetAnswersForTests();
});

/** hooks of an area, for one test */
function plug(hooks: Partial<Omit<AgentArea, "name">>): AgentArea {
  return Object.assign(hands, hooks);
}

/** waits for this while time passes: posts and edits may wait for their turn */
async function done<T>(work: Promise<T>): Promise<T> {
  let over = false;
  const watched = work.finally(() => (over = true));
  watched.catch(() => undefined);
  for (let i = 0; i < 300 && !over; i++) await vi.advanceTimersByTimeAsync(500);
  return watched;
}
async function write(member: GuildMember, content: string, at = Date.now()): Promise<Message<true>> {
  const { general } = w.channels;
  return general.messages.fetch(w.home.addMessage(general.id, { authorId: member.id, content, at })) as Promise<Message<true>>;
}
type Over = Partial<AgentTurnInput>;
const run = (input: Pick<AgentTurnInput, "source" | "text"> & Over): Promise<"handled" | "legacy"> => startAgentTurn({ client: w.client, entry: "zaru_word", private: false, ...input });
/** a message to ZARU, answered to its end */
async function ask(member: GuildMember, text: string, over: Over = {}): Promise<Message<true>> {
  const message = await write(member, text);
  await done(run({ source: { kind: "message", message }, text, ...over }));
  return message;
}
const pause = () => vi.advanceTimersByTimeAsync(5_000);
/** ZARU's messages in #general as they stand, oldest first */
const said = async (): Promise<string[]> => (await w.channels.general.messages.fetch({ limit: 50 })).filter((m) => m.author.id === w.discord.botId).map((m) => m.content).reverse();
/** somebody deletes this message */
function remove(message: Message): void {
  message.channel.messages.cache.delete(message.id);
  w.rest.fail("GET", new RegExp(`/messages/${message.id}$`), 10008);
}
const newest = (): Message => w.channels.general.messages.cache.filter((m) => m.author.id === w.discord.botId).sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1)).last()!;
const turns = (member: GuildMember, mode: "agent" | "answer") => w.store.turns.recent(w.guild.id, { userId: member.id, mode, sinceMinutes: 60, limit: 10 });
const system = (n = 0): string => script.requests[n]!.system.map((block) => (typeof block === "string" ? block : block.text)).join("\n");
const toolNames = (n = 0): string[] => (script.requests[n]!.tools ?? []).map((tool) => ("name" in tool ? tool.name : ""));

// ───────────────────────────────────────────────────────────── one turn per person

describe("notes", () => {
  it("are used for the asker's answers, and not once they switched them off in /privacy", async () => {
    const { member } = w.members;
    await w.store.memories.add({ guildId: w.guild.id, scope: "self", subjectId: member.id, text: "main game is chess", authorId: member.id, audience: "staff", originTainted: false, sourceUrl: null });
    answers(says("They pull."), says("They pull."));
    await ask(member, QUESTION);
    expect(JSON.stringify(script.requests[0])).toContain("main game is chess");
    w.db.rows.set(aiMemberPrefs, [{ memory: false }]);
    resetPrefsForTests();
    await pause();
    await ask(member, "tell me about white holes");
    expect(script.requests).toHaveLength(2);
    expect(JSON.stringify(script.requests[1])).not.toContain("main game is chess");
    // switching off deletes nothing
    expect(await w.store.memories.count(w.guild.id, "self", member.id)).toBe(1);
  });
});

describe("two messages at once", () => {
  it("give one turn, and one line that it is still running", async () => {
    // an area that takes its time before it says that it has no answer
    const before = plug({ before: vi.fn(() => new Promise<null>((resolve) => setTimeout(() => resolve(null), 1_500))) }).before!;
    answers(says("They pull."), says("They pull."));
    claude.request.mockImplementation(async (...asked: Parameters<ScriptedClaude["request"]>) => {
      await new Promise((resolve) => setTimeout(resolve, 2_000));
      return script.request(...asked);
    });
    const both = [await write(w.members.mod, QUESTION), await write(w.members.mod, QUESTION)];
    await done(Promise.all(both.map((message) => run({ source: { kind: "message", message }, text: QUESTION }))));
    expect(script.requests).toHaveLength(1);
    expect((await said()).sort()).toEqual(["Still answering your last one…", "They pull."]);
    expect(before).toHaveBeenCalledTimes(2);
  });

  it("are both stopped by a word while an area still looks at them", async () => {
    plug({ before: () => new Promise((resolve) => setTimeout(() => resolve({ say: "It stands in the rules." }), 1_500)) });
    const { member, mod, vip } = w.members;
    const waiting = [member, member, vip].map(async (who) => ask(who, QUESTION, { noCooldown: true }));
    await vi.advanceTimersByTimeAsync(200);
    expect([member, vip, mod].map((who) => hasRunningTurn(w.guild.id, who.id))).toEqual([true, true, false]);
    await ask(member, "stop");
    await done(Promise.all(waiting));
    expect((await said()).sort()).toEqual(["It stands in the rules.", "Stopped.", "Stopped."]);
    expect(script.requests).toHaveLength(0);
    expect(hasRunningTurn(w.guild.id, member.id)).toBe(false);
    // the word was for those two only
    plug({ before: undefined });
    answers(says("They pull."));
    await ask(member, QUESTION, { noCooldown: true });
    expect((await said()).at(-1)).toBe("They pull.");
  });
});

// ───────────────────────────────────────────────────────────── what the areas add

describe("an area", () => {
  const button = (id: string) => new ActionRowBuilder<ButtonBuilder>().addComponents(new ButtonBuilder().setCustomId(id).setLabel("Go").setStyle(ButtonStyle.Secondary));
  const ids = (message: Message): string[] => message.components.flatMap((row) => ("components" in row ? [...row.components] : [])).map((part) => ("customId" in part ? String(part.customId) : ""));

  it("may answer with a line of code: nothing is asked, stored or counted", async () => {
    const before = vi.fn(async (_turn: TurnStart) => ({ say: "It stands in the rules.", rows: [button("knox:ai:x:1")] }));
    plug({ before });
    await ask(w.members.member, QUESTION);
    expect(await said()).toEqual(["It stands in the rules."]);
    expect(ids(newest())).toEqual(["knox:ai:x:1"]);
    expect(script.requests).toHaveLength(0);
    expect(await turns(w.members.member, "answer")).toEqual([]);
    expect(before.mock.calls[0]![0]).toMatchObject({ mode: "answer", entry: "zaru_word", text: QUESTION, private: false, channel: { id: w.channels.general.id }, asker: { userId: w.members.member.id } });
  });

  it("isn't asked before a greeting, a second message too soon, or a press that goes on from something", async () => {
    const before = vi.fn(async () => null);
    plug({ before });
    await ask(w.members.member, "hi");
    await ask(w.members.member, QUESTION);
    expect(before).not.toHaveBeenCalled();
    answers(says("Done."));
    const press = w.discord.pressButton({ member: w.members.mod, channel: w.channels.general, customId: "x" });
    const source: Continuation = { kind: "continuation", from: press.interaction as Continuation["from"], original: null, facts: [], earlier: { text: QUESTION, tainted: false }, parentTurnId: "firstturn", tainted: false, taintSources: [], sensitive: false, seenIds: [], attachments: [], forceCard: false, editsPlan: "oldplan123", askedAt: Date.now() };
    await done(run({ source, text: QUESTION }));
    expect(script.requests).toHaveLength(1);
    expect(before).not.toHaveBeenCalled();
  });

  it("puts its lines into the context, its buttons and small print under the answer, and hears which messages it became", async () => {
    const under = vi.fn(async (_turn: TurnEnd) => ({ rows: [button("knox:ai:x:2")], line: "2 more on this" }));
    const after = vi.fn(async (_turn: TurnEnd, _ids: readonly string[]) => undefined);
    plug({ header: async () => ["help channel: yes"], under, after });
    answers(says("They pull."));
    const question = await ask(w.members.member, QUESTION, { profile: { job: "deep", limits: AGENT_LIMITS.answer, allowed: async () => ({ go: "plain", line: "Think harder is back tomorrow." }) } });
    expect(system()).toContain("help channel: yes");
    expect(await said()).toEqual(["They pull.\n-# Think harder is back tomorrow. · 2 more on this"]);
    expect(ids(newest())).toEqual(["knox:ai:x:2"]);
    const [turn] = await turns(w.members.member, "answer");
    expect(under.mock.calls[0]![0]).toMatchObject({ turnId: turn!.id, parentTurnId: null, question: { id: question.id }, burst: [], rerun: null, deep: false, isPrivate: false, publicReply: true, held: false, result: { status: "answered", text: "They pull." } });
    expect(after.mock.calls).toEqual([[under.mock.calls[0]![0], [newest().id]]]);
  });

  it("is told when the words of an answer are not for everyone who reads along", async () => {
    const under = vi.fn(async (_turn: TurnEnd) => null);
    plug({ under });
    const from = (over: Partial<Continuation>, message: Message<true>): Continuation => ({ kind: "continuation", from: message, original: null, facts: [], earlier: null, parentTurnId: "firstturn", tainted: false, taintSources: [], sensitive: false, seenIds: [], attachments: [], forceCard: true, editsPlan: null, askedAt: Date.now(), ...over });
    const lock = () => calls(toolUse("lock_channel", { channel: `<#${w.channels.general.id}>`, locked: true, reason: "" }));
    const cases: Array<[Partial<Continuation>, ScriptedReply[], boolean]> = [
      [{}, [lock(), says("It is on the card.")], false],
      [{ tainted: true, taintSources: ["a message"] }, [lock(), says("It is on the card.")], true],
      // without a card such words stand in the open like any answer
      [{ tainted: true, taintSources: ["a message"] }, [says("Nothing to do.")], false],
      [{ sensitive: true }, [says("The second warning was for spam.")], true],
    ];
    for (const [over, script, held] of cases) {
      answers(...script);
      const message = await write(w.members.mod, "for an hour");
      await done(run({ source: from(over, message), text: "for an hour" }));
      expect([over, under.mock.lastCall![0].held]).toEqual([over, held]);
    }
  });

  it("that fails or hangs in every hook leaves the answer as it is", async () => {
    vi.spyOn(logger, "error").mockImplementation(() => undefined);
    const fails = (): never => {
      throw new Error("broken");
    };
    const hangs = () => new Promise<never>(() => undefined);
    for (const [member, broken] of [[w.members.member, fails], [w.members.vip, hangs]] as const) {
      plug({ before: broken, header: broken, under: broken, after: broken });
      answers(says("They pull."));
      await ask(member, QUESTION);
      expect((await said()).at(-1)).toBe("They pull.");
      expect(newest().components).toEqual([]);
      expect((await turns(member, "answer"))[0]).toMatchObject({ status: "answered" });
    }
  });
});

// ───────────────────────────────────────────────────────────── the stronger model

describe("a turn with a profile", () => {
  const limits = { ...AGENT_LIMITS.answer, maxReads: 33, maxTokens: 9_999 };
  const profile = (answer: Awaited<ReturnType<TurnProfile["allowed"]>>) => ({ job: "deep" as const, limits, allowed: vi.fn(async () => answer) });

  it("runs on that model with its own limits when it may, and with the members' tools", async () => {
    answers(says("They pull."));
    await ask(w.members.member, QUESTION, { profile: profile({ go: "deep" }) });
    expect(script.requests[0]).toMatchObject({ job: "deep", maxTokens: 9_999 });
    expect(system()).toContain("server lookups left for this answer 33");
    expect(system()).toContain("the asker asked you to think harder");
    const deep = toolNames();
    await pause();
    answers(says("They pull."));
    await ask(w.members.member, QUESTION);
    expect(script.requests[0]!.job).toBe("answer");
    expect(deep).toEqual(toolNames());
  });

  it("is an ordinary turn with a line under the answer when it may not", async () => {
    answers(says("They pull."));
    await ask(w.members.member, QUESTION, { profile: profile({ go: "plain", line: "Think harder is back tomorrow." }) });
    expect(script.requests[0]!.job).toBe("answer");
    expect(script.requests[0]!.maxTokens).toBe(AGENT_LIMITS.answer.maxTokens);
    expect(system()).not.toContain("think harder");
    expect(await said()).toEqual(["They pull.\n-# Think harder is back tomorrow."]);
    await pause();
    vi.spyOn(logger, "error").mockImplementation(() => undefined);
    answers(new Error("no answer"));
    await ask(w.members.member, QUESTION, { profile: profile({ go: "plain", line: "Think harder is back tomorrow." }) });
    expect((await said()).at(-1)).not.toContain("tomorrow");
  });

  it("does not begin when that is refused: the line is all there is, and the place is free again", async () => {
    const press = w.discord.pressButton({ member: w.members.member, channel: w.channels.general, customId: "x" });
    await done(run({ source: { kind: "interaction", interaction: press.interaction, attachment: null }, text: QUESTION, entry: "slash_ask", profile: profile({ refuse: "That's all for today." }) }));
    expect(press.seen()).toMatchObject([{ content: "That's all for today.", alone: true }]);
    expect(script.requests).toHaveLength(0);
    expect(await turns(w.members.member, "answer")).toEqual([]);
    answers(says("They pull."));
    await ask(w.members.member, QUESTION);
    expect(await said()).toEqual(["They pull."]);
  });

  it("says at once that it takes longer, and tells the streamer what was asked", async () => {
    answers(says("They pull."));
    const live: string[] = [];
    claude.request.mockImplementation(async (...asked: Parameters<ScriptedClaude["request"]>) => {
      await new Promise((resolve) => setTimeout(resolve, 30_000));
      live.push(...(await said()));
      return script.request(...asked);
    });
    await ask(w.members.member, QUESTION, { profile: profile({ go: "deep" }) });
    expect(live).toEqual(["-# Thinking harder…"]);
    expect(await said()).toEqual(["They pull."]);
    expect(seams.streamed).toMatchObject([{ question: QUESTION, deep: true }]);
  });

  it("leaves nothing behind when its question was removed while it worked", async () => {
    answers(says("They pull."));
    const message = await write(w.members.member, QUESTION);
    claude.request.mockImplementation(async (...asked: Parameters<ScriptedClaude["request"]>) => {
      await new Promise((resolve) => setTimeout(resolve, 5_000));
      expect(await said()).toEqual(["-# Thinking harder…"]);
      remove(message);
      return script.request(...asked);
    });
    await done(run({ source: { kind: "message", message }, text: QUESTION, profile: profile({ go: "deep" }) }));
    expect(await said()).toEqual([]);
    expect(await turns(w.members.member, "answer")).toMatchObject([{ status: "stopped" }]);
  });

  it("is only asked once the limits said yes, and never for a staff turn", async () => {
    vi.stubEnv("AI_MEMBER_DAILY_ANSWERS", "0");
    const asked = profile({ go: "deep" });
    await ask(w.members.member, QUESTION, { profile: asked });
    answers(says("Hello."));
    await ask(w.members.mod, "what changed here this week", { profile: asked });
    expect(script.requests[0]!.job).toBe("agent");
    expect(asked.allowed).not.toHaveBeenCalled();
  });
});

describe("a turn that may not read web pages", () => {
  it("can still search", async () => {
    answers(says("Hello."));
    await ask(w.members.member, QUESTION);
    expect(toolNames()).toEqual(expect.arrayContaining(["web_search", "web_fetch"]));
    await pause();
    seams.noFetch = true;
    answers(says("Hello."));
    await ask(w.members.member, QUESTION);
    expect(toolNames()).toContain("web_search");
    expect(toolNames()).not.toContain("web_fetch");
  });
});

// ───────────────────────────────────────────────────────────── afterwards

describe("an answer that goes on in a thread", () => {
  it("is continued from its messages there too", async () => {
    const thread = w.threads.open;
    seams.thread = { id: thread.id, messageIds: [nextId(), nextId()] };
    const link = vi.spyOn(w.store.turns, "linkMessages");
    answers(says("They pull."));
    await ask(w.members.member, QUESTION);
    const known = knownAnswer(newest().id)!;
    for (const id of seams.thread.messageIds) {
      expect(knownAnswer(id)).toEqual(known);
      expect(await w.store.turns.byMessage(w.guild.id, id)).toMatchObject({ id: known.turnId });
    }
    expect(link).toHaveBeenLastCalledWith(known.turnId, w.guild.id, thread.id, seams.thread.messageIds);
    expect(link).toHaveBeenCalledWith(known.turnId, w.guild.id, w.channels.general.id, [newest().id]);
  });
});

describe("the stored question", () => {
  it("carries the label of a button, which nobody can write", async () => {
    for (const [text, over] of [[QUESTION, { label: "again" }], [`[again] ${QUESTION}`, {}]] as const) {
      answers(says("They pull."));
      await ask(w.members.member, text, over);
      await pause();
    }
    expect((await turns(w.members.member, "answer")).map((row) => row.question).sort()).toEqual([` [again] ${QUESTION}`, `[again] ${QUESTION}`]);
  });

  it("says deep only where the stronger model answered", async () => {
    const deep = (allowed: Awaited<ReturnType<TurnProfile["allowed"]>>): Over => ({ label: "deep", profile: { job: "deep", limits: AGENT_LIMITS.answer, allowed: async () => allowed } });
    const plain = { go: "plain", line: "Think harder is back tomorrow." } as const;
    const rerun: Rerun = { kind: "deep", root: "firstturn", question: null, earlier: [], oldAnswer: "They push.", skip: [], tell: async () => undefined, done: async () => undefined };
    const cases: Array<[GuildMember, Over, string]> = [
      [w.members.member, deep({ go: "deep" }), `[deep] ${QUESTION}`],
      [w.members.vip, deep(plain), QUESTION],
      // still one more try at the same question
      [w.home.addMember({ username: "third", roles: [w.roles.member.id] }), { ...deep(plain), rerun }, `[again] ${QUESTION}`],
      [w.members.mod, deep({ go: "deep" }), QUESTION],
    ];
    for (const [who, over, stored] of cases) {
      answers(says("They pull."));
      await ask(who, QUESTION, over);
      expect((await turns(who, who === w.members.mod ? "agent" : "answer")).map((row) => row.question)).toEqual([stored]);
    }
    // the sweep asks no model at all
    const files = [1, 2, 3, 4].map((id) => ({ id: `${id}`, filename: "a.png", size: 1, url: "https://cdn.discordapp.com/a.png", proxy_url: "https://cdn.discordapp.com/a.png" }));
    const scam = { id: nextId(Date.now() - 60_000), channel_id: w.channels.general.id, author: { id: w.members.vip.id, username: "vipuser", discriminator: "0", avatar: null }, content: "@everyone", mention_everyone: true, timestamp: new Date(Date.now() - 60_000).toISOString(), mentions: [], mention_roles: [], attachments: files, embeds: [], pinned: false, type: 0 };
    w.rest.on("GET", new RegExp(`/channels/${w.channels.general.id}/messages$`), (call) => (call.query?.get("before") === scam.id ? [] : [scam]));
    await ask(w.members.admin, "remove the scam posts", deep({ go: "deep" }));
    expect((await turns(w.members.admin, "agent")).map((row) => row.question)).toEqual(["remove the scam posts"]);
  });
});

describe("several quick messages", () => {
  it("have had their pause already, and a file in any of them counts", async () => {
    const { member } = w.members;
    const picture = await write(member, "");
    picture.attachments.set("1", { id: "1", name: "a.txt", contentType: "text/plain", size: 100, url: "https://cdn.discordapp.com/attachments/1/1/a.txt" } as never);
    for (const over of [{ burst: [picture] }, { burst: [] }, { noCooldown: true }] as Over[]) {
      chatOnCooldown(w.channels.general.id, member.id);
      answers(says("Hello."));
      await ask(member, over.burst?.length ? "thanks" : QUESTION, over);
      expect(script.requests).toHaveLength(1);
    }
    chatOnCooldown(w.channels.general.id, member.id);
    answers(says("Hello."));
    await ask(member, QUESTION);
    expect(script.requests).toHaveLength(0);
  });

  it("get no answer when one of them was removed while Claude wrote", async () => {
    const first = await write(w.members.member, "ok so");
    const message = await write(w.members.member, QUESTION);
    answers(() => {
      remove(first);
      return says("They pull.");
    });
    await done(run({ source: { kind: "message", message }, text: `ok so\n${QUESTION}`, burst: [first] }));
    expect(script.requests).toHaveLength(1);
    expect(await said()).toEqual([]);
  });
});

// ───────────────────────────────────────────────────────────── a change to something that waits

describe("a continuation", () => {
  const from = (over: Pick<Continuation, "from"> & Partial<Continuation>): Continuation => ({
    kind: "continuation",
    original: null,
    facts: [],
    earlier: { text: "lock this channel", tainted: false },
    parentTurnId: "firstturn",
    tainted: false,
    taintSources: [],
    sensitive: false,
    seenIds: [],
    attachments: [],
    forceCard: true,
    editsPlan: null,
    askedAt: Date.now() - 1_000,
    ...over,
  });
  const lockIt = () => calls(toolUse("lock_channel", { channel: `<#${w.channels.general.id}>`, locked: true, reason: "" }));
  const plans = () => w.store.plans.recent(w.guild.id, { requesterId: w.members.mod.id, sinceMinutes: 60, limit: 5 });
  const form = async (ephemeral: boolean) => {
    const press = w.discord.sendForm({ member: w.members.mod, channel: w.channels.general, customId: "x", fields: { change: "x" } });
    await press.interaction.deferReply(ephemeral ? { flags: MessageFlags.Ephemeral } : {});
    press.interaction.ephemeral = ephemeral;
    return press;
  };

  it("from a form with a private reply is answered there, and its card stays in the channel", async () => {
    const press = await form(true);
    answers(lockIt(), says("Changed it."));
    await done(run({ source: from({ from: press.interaction, instruction: "lock this channel, for an hour" }), text: "for an hour", private: true, acknowledged: true }));
    expect(press.steps.filter((step) => step === "deferReply")).toHaveLength(1);
    expect(press.seen()).toMatchObject([{ content: "Changed it.", alone: true }]);
    expect(await plans()).toMatchObject([{ status: "pending", replyVisibility: "private", instruction: "lock this channel, for an hour", cardChannelId: w.channels.general.id }]);
    expect(await turns(w.members.mod, "agent")).toMatchObject([{ entry: "slash_zaru", question: "for an hour", parentTurnId: "firstturn" }]);
    expect(system()).toContain("reply: only the asker sees it");
  });

  it("from a message, or a form that answers in the open, is for everyone", async () => {
    answers(lockIt(), says("Changed it."));
    const message = await write(w.members.mod, "for an hour");
    // what the caller says about privacy is for commands: people can read along here
    await done(run({ source: from({ from: message }), text: "for an hour", private: true }));
    const press = await form(false);
    answers(lockIt(), says("Changed it."));
    await done(run({ source: from({ from: press.interaction }), text: "for an hour", private: true, acknowledged: true }));
    expect(press.seen()[0]).toMatchObject({ alone: false });
    expect((await plans()).map((plan) => plan.replyVisibility)).toEqual(["public", "public"]);
    expect((await turns(w.members.mod, "agent")).map((row) => row.entry)).toEqual(["reply", "reply"]);
    expect(w.rest.writes(/\/permissions\//)).toEqual([]);
  });

  it("puts its steps on a card only when it is told to", async () => {
    answers(lockIt(), says("Locked."));
    const message = await write(w.members.mod, "now");
    await done(run({ source: from({ from: message, forceCard: false }), text: "now" }));
    expect(await plans()).toEqual([]);
    expect(w.rest.writes(/\/permissions\//)).not.toEqual([]);
  });

  it("keeps what it goes on from away from people who may not know it", async () => {
    const message = await write(w.members.mod, "and the second one?");
    answers(says("The second warning was for spam."));
    await done(run({ source: from({ from: message, sensitive: true }), text: "and the second one?" }));
    expect(await said()).toEqual([HELD_NOTICE]);
    expect(await turns(w.members.mod, "agent")).toMatchObject([{ sensitive: true, answer: HELD_NOTICE }]);
  });

  it("is never small talk, a stop word or a sweep: its words go to Claude", async () => {
    for (const text of ["thanks", "hey", "stop", "remove the scam posts"]) {
      answers(says("Nothing to change."));
      const message = await write(w.members.mod, text);
      await done(run({ source: from({ from: message }), text }));
      expect([text, script.requests.length]).toEqual([text, 1]);
    }
  });

  it("counts times from the first request, and says so when that was a while ago", async () => {
    const askedAt = Date.now() - 10 * 60_000;
    answers(lockIt(), says("Changed it."));
    const message = await write(w.members.mod, "in 20 minutes instead");
    await done(run({ source: from({ from: message, askedAt }), text: "in 20 minutes instead" }));
    expect((await plans())[0]!.askedAt).toBe(askedAt);
    expect(system()).toContain(`The asker first asked for this at ${new Date(askedAt).toISOString().slice(0, 19)}Z`);
    expect(system()).not.toContain("while you were offline");
  });

  it("needs a reply of its own after a press: one that only updated its message is no source", async () => {
    const press = w.discord.pressButton({ member: w.members.mod, channel: w.channels.general, customId: "x" });
    await press.interaction.deferUpdate();
    await expect(run({ source: from({ from: press.interaction }), text: "x", acknowledged: true })).rejects.toThrow("a reply of its own");
    expect(script.requests).toHaveLength(0);
  });
});

// ───────────────────────────────────────────────────────────── a card that waits

describe("a card that waits", () => {
  const { mod, member } = { mod: () => w.members.mod, member: () => w.members.member };
  const timeout = (minutes: number, who = member().id) => toolUse("timeout_member", { member: who, minutes, reason: "" });
  const change = (card: string, what = "replace") => toolUse("change_card", { card, what });
  const plans = () => w.store.plans.recent(w.guild.id, { requesterId: mod().id, sinceMinutes: 60, limit: 20 });
  const waiting = async () => (await plans()).filter((plan) => plan.status === "pending" && plan.cardMessageId);
  const embedOf = async (id: string | null): Promise<string> => (await w.channels.general.messages.fetch({ message: id!, force: true })).embeds[0]!.description!;
  /** every word anyone in the channel can read */
  const readable = async (): Promise<string> => JSON.stringify((await w.channels.general.messages.fetch({ limit: 50, cache: false })).map((m) => [m.content, m.embeds.map((e) => e.toJSON())]));
  /** "zaru, timeout @x for an hour", with its card */
  async function firstCard() {
    answers(calls(timeout(60)), says("One tap and they are out for an hour."));
    await ask(mod(), `timeout <@${member().id}> for an hour`);
    const [plan] = await waiting();
    await pause();
    return plan!;
  }
  /** the turn a stored plan came from read nothing that others may not see */
  async function fromTurn(id: string) {
    await w.store.turns.start({ id, guildId: w.guild.id, channelId: w.channels.general.id, userId: mod().id, mode: "agent", entry: "zaru_word", parentTurnId: null, question: "q" });
    await w.store.turns.finish(id, w.guild.id, { status: "queued", answer: "", model: null, requests: 1, tools: [], webSearches: 0, costUsd: 0, tainted: false, sensitive: false, planId: null, ms: 1 });
  }

  it("gives way to the changed one, when the asker just talks on", async () => {
    const old = await firstCard();
    answers(calls(change(old.id)), calls(timeout(120)), says("Two hours instead."));
    await ask(mod(), "make it 2 hours");
    expect(system()).toContain(`card ${old.id}: timeout_member on ${member().id}`);
    const now = await waiting();
    expect(now).toMatchObject([{ steps: [{ rawInput: { minutes: 120 } }], instruction: `timeout <@${member().id}> for an hour / changed: make it 2 hours` }]);
    expect(now[0]!.id).not.toBe(old.id);
    expect(await embedOf(old.cardMessageId)).toBe("Replaced by the card below.");
    expect(await embedOf(now[0]!.cardMessageId)).toContain("Two hours instead.");
    expect(await readable()).not.toContain("still waits");
  });

  it("the same with a reply to it, and with the form", async () => {
    const old = await firstCard();
    const card = await w.channels.general.messages.fetch(old.cardMessageId!);
    answers(calls(timeout(120)), says("Two hours instead."));
    const message = await write(mod(), "make it 2 hours");
    expect(await done(replyToCard({ client: w.client, store: w.store, plan: old, card, message, words: "make it 2 hours" }))).toBe(true);
    expect(JSON.stringify(script.requests[0]!.messages)).toContain("timeout_member");
    const [second] = await waiting();
    expect([(await waiting()).length, await embedOf(old.cardMessageId)]).toEqual([1, "Replaced by the card below."]);
    expect(second!.steps[0]!.rawInput).toMatchObject({ minutes: 120 });

    await pause();
    answers(calls(timeout(180)), says("Three then."));
    const press = w.discord.sendForm({ member: mod(), message: await w.channels.general.messages.fetch({ message: second!.cardMessageId!, force: true }), customId: `knox:ai:em:${second!.id}`, fields: { words: "3 hours" } });
    // a card with one step has no such button, so this form can only be made up
    await done(sendEditForm(press.interaction as never, second!.id, w.client));
    expect(press.seen()).toMatchObject([{ alone: true, content: expect.stringContaining("only one step") }]);
    expect(script.requests).toHaveLength(0);
  });

  it("is changed from the form by words, in the open or alone as it was asked", async () => {
    for (const visibility of ["public", "private"] as const) {
      await fromTurn(`from${visibility}`);
      const { plan, card } = await waitingPlan(w, { turnId: `from${visibility}`, replyVisibility: visibility, steps: [plannedStep(1), plannedStep(2)] });
      answers(calls(timeout(120)), says("Changed as you said."));
      const press = w.discord.sendForm({ member: mod(), message: card, customId: `knox:ai:em:${plan.id}`, fields: { steps0: { type: 22, values: ["1", "2"] }, words: `time out <@${member().id}> instead` } });
      await done(sendEditForm(press.interaction as never, plan.id, w.client));
      const [next] = await waiting();
      expect([visibility, next!.replyVisibility, (await waiting()).length]).toEqual([visibility, visibility, 1]);
      expect(press.seen()[0]).toMatchObject({ alone: visibility === "private" });
      expect(await embedOf(plan.cardMessageId)).toBe("Replaced by the card below.");
      await w.store.plans.cancel(next!.id, w.guild.id, mod().id);
      await pause();
    }
  });

  it("stays as it is when the answer makes no new card, and the answer says so", async () => {
    const old = await firstCard();
    answers(calls(change(old.id)), says("For everyone, or only them?"));
    await ask(mod(), "make it longer");
    expect((await said()).at(-1)).toBe("For everyone, or only them?\n-# The card above still waits, unchanged.");
    expect(await waiting()).toMatchObject([{ id: old.id }]);
    // a reply that only asks something, too
    await pause();
    answers(says("It lasts an hour."));
    const card = await w.channels.general.messages.fetch({ message: old.cardMessageId!, force: true });
    await done(replyToCard({ client: w.client, store: w.store, plan: old, card, message: await write(mod(), "how long is that?"), words: "how long is that?" }));
    expect((await said()).at(-1)).toBe("It lasts an hour.\n-# The card above still waits, unchanged.");
    expect(await waiting()).toMatchObject([{ id: old.id }]);
  });

  it("that line stands apart from an answer that isn't for everyone", async () => {
    // nobody can say what the turn of this card had read
    const { plan } = await waitingPlan(w);
    answers(calls(change(plan.id)), says("The second warning was for spam."));
    await ask(mod(), "what was that for?");
    expect((await said()).slice(-2)).toEqual([HELD_NOTICE, "-# The card above still waits, unchanged."]);
  });

  it("that ran in the meantime isn't replaced: the change is dropped", async () => {
    const old = await firstCard();
    answers(calls(change(old.id)), calls(timeout(120)), says("Two hours instead."));
    const send = script.request;
    claude.request.mockImplementation(async (...asked: Parameters<ScriptedClaude["request"]>) => {
      // the asker presses Approve while Claude still writes the last word
      if (script.requests.length === 2) await w.store.plans.claim({ id: old.id, guildId: w.guild.id, userId: mod().id, cardMessageId: old.cardMessageId! });
      return send(...asked);
    });
    await ask(mod(), "make it 2 hours");
    expect((await said()).at(-1)).toContain("That card already ran or expired, so I dropped the change.");
    expect(await waiting()).toEqual([]);
    expect((await plans()).map((plan) => plan.status).sort()).toEqual(["cancelled", "running"]);
  });

  it("closes too when the new card can't be saved, so neither can be approved", async () => {
    const old = await firstCard();
    answers(calls(change(old.id)), calls(timeout(120)), says("Two hours instead."));
    vi.spyOn(w.store.plans, "setCard").mockRejectedValue(new Error("down"));
    await ask(mod(), "make it 2 hours");
    expect(await waiting()).toEqual([]);
    expect(await embedOf(old.cardMessageId)).toBe("Cancelled.");
  });

  it("is cancelled by words, when they were the asker's own", async () => {
    const old = await firstCard();
    answers(calls(change(old.id, "cancel")), says("Cancelled it."));
    await ask(mod(), "forget it");
    expect(await waiting()).toEqual([]);
    expect(await embedOf(old.cardMessageId)).toBe("Cancelled.");
    expect((await said()).at(-1)).toBe("Cancelled it.");
  });

  it("from a private request is never told or changed in the open", async () => {
    const steps = [plannedStep(1, { summary: "poke the secret thing" }, { rawInput: { id: "secret-input" } }), plannedStep(2)];
    const { plan, card } = await waitingPlan(w, { replyVisibility: "private", instruction: "the secret request", steps });
    // by a reply
    expect(await done(replyToCard({ client: w.client, store: w.store, plan, card, message: await write(mod(), "make it 2"), words: "make it 2" }))).toBe(true);
    expect((await said()).at(-1)).toBe("That card came from a private request. Use [Change...] on it, or ask again with /zaru.");
    // by talking on: Claude hears the same line, and none of the steps
    answers(calls(change(plan.id)), says("Ask again with /zaru."));
    await ask(mod(), "make it 2");
    const heard = JSON.stringify(script.requests.map((request) => request.messages));
    expect(heard).toContain("came from a private request");
    expect(heard).not.toMatch(/secret-input|secret request/);
    expect(await waiting()).toMatchObject([{ id: plan.id }]);
    // in a private answer it may
    await pause();
    const press = w.discord.pressButton({ member: mod(), channel: w.channels.general, customId: "x" });
    await press.interaction.deferReply({ flags: MessageFlags.Ephemeral });
    answers(calls(change(plan.id)), calls(timeout(120)), says("Changed."));
    await done(run({ source: { kind: "interaction", interaction: press.interaction, attachment: null }, text: `time out <@${member().id}> instead`, entry: "slash_zaru", private: true, acknowledged: true }));
    expect(await waiting()).toMatchObject([{ replyVisibility: "private", steps: [{ tool: "timeout_member" }] }]);
    expect(await embedOf(plan.cardMessageId)).toBe("Replaced by the card below.");
    // and cancelling tells nobody anything
    const [next] = await waiting();
    await pause();
    answers(calls(change(next!.id, "cancel")), says("Cancelled."));
    await ask(mod(), "cancel that card");
    expect(await waiting()).toEqual([]);
    expect((await said()).join("\n")).not.toContain("secret");
  });

  it("of a staff channel is changed there, also when a private answer elsewhere asks for it", async () => {
    const steps = [plannedStep(1, { summary: "poke the staff thing" }, { rawInput: { id: "staff-input" } })];
    const { plan } = await waitingPlan(w, { steps }, { channel: w.channels.staff });
    const press = w.discord.pressButton({ member: mod(), channel: w.channels.general, customId: "x" });
    await press.interaction.deferReply({ flags: MessageFlags.Ephemeral });
    answers(calls(change(plan.id)), says("Change it in that channel."));
    await done(run({ source: { kind: "interaction", interaction: press.interaction, attachment: null }, text: "make it 2", entry: "slash_zaru", private: true, acknowledged: true }));
    const heard = JSON.stringify(script.requests.map((request) => request.messages));
    expect(heard).toContain("change it there");
    expect(heard).not.toContain("staff-input");
    expect(await waiting()).toMatchObject([{ id: plan.id }]);
    expect(await readable()).not.toContain("staff thing");
  });

  it("in another channel hears of a newer card, and not where that one stands", async () => {
    const old = await firstCard();
    answers(calls(change(old.id)), calls(timeout(120)), says("Two hours instead."));
    const { staff } = w.channels;
    const message = (await staff.messages.fetch(w.home.addMessage(staff.id, { authorId: mod().id, content: "make it 2 hours", at: Date.now() }))) as Message<true>;
    await done(run({ source: { kind: "message", message }, text: "make it 2 hours" }));
    expect(await waiting()).toMatchObject([{ cardChannelId: staff.id, steps: [{ rawInput: { minutes: 120 } }] }]);
    expect(await embedOf(old.cardMessageId)).toBe("Replaced by a newer card.");
  });

  it("is named when a second card is about the same, and not when it is about something else", async () => {
    const old = await firstCard();
    const link = `https://discord.com/channels/${w.guild.id}/${w.channels.general.id}/${old.cardMessageId}`;
    // the same tool on somebody else
    answers(calls(timeout(30, w.members.vip.id)), says("Your tap decides."));
    await ask(mod(), `timeout <@${w.members.vip.id}> too`);
    const [second] = await waiting();
    const text = await embedOf(second!.cardMessageId);
    expect(text).toContain("Your earlier card (");
    expect(text).toContain(`<@${member().id}>`);
    expect(text).toContain(`still waits: ${link}. Press Cancel on it if you don't want both.`);
    expect(await waiting()).toHaveLength(2);
    // the same person, with another tool
    await w.store.plans.cancel(second!.id, w.guild.id, mod().id);
    await pause();
    answers(calls(toolUse("kick_member", { member: member().id, reason: "" })), says("Your tap decides."));
    await ask(mod(), `or kick <@${member().id}>`);
    expect(await embedOf((await waiting())[0]!.cardMessageId)).toContain(`still waits: ${link}`);
    // neither
    for (const plan of await waiting()) if (plan.id !== old.id) await w.store.plans.cancel(plan.id, w.guild.id, mod().id);
    await pause();
    answers(calls(toolUse("kick_member", { member: w.members.vip.id, reason: "" })), says("Your tap decides."));
    await ask(mod(), `kick <@${w.members.vip.id}>`);
    expect(await embedOf((await waiting())[0]!.cardMessageId)).not.toContain("earlier card");
  });

  it("is named without what it holds when it was asked for in private, and never to somebody else", async () => {
    const steps = [plannedStep(1, { summary: "poke the secret thing", targets: [{ kind: "member", id: member().id, label: "x" }] })];
    const { plan } = await waitingPlan(w, { replyVisibility: "private", steps });
    answers(calls(timeout(60)), says("Your tap decides."));
    await ask(mod(), `timeout <@${member().id}>`);
    const [mine] = (await waiting()).filter((one) => one.id !== plan.id);
    const text = await embedOf(mine!.cardMessageId);
    expect(text).toContain(`An earlier card of yours still waits: https://discord.com/channels/${w.guild.id}/${w.channels.general.id}/${plan.cardMessageId}.`);
    expect(text).not.toContain("secret");

    answers(calls(timeout(60)), says("Your tap decides."));
    await ask(w.members.mod2, `timeout <@${member().id}>`);
    const [theirs] = await w.store.plans.recent(w.guild.id, { requesterId: w.members.mod2.id, sinceMinutes: 60, limit: 1 });
    expect(await embedOf(theirs!.cardMessageId)).not.toContain("still waits");
  });
});

// ───────────────────────────────────────────────────────────── the same question once more

describe("a question asked again by a button", () => {
  type Again = { rerun: Rerun; told: string[]; stands: () => number };
  function again(question: Message | null, over: Partial<Rerun> = {}): Again {
    const told: string[] = [];
    const stood = vi.fn(async () => undefined);
    return { told, stands: () => stood.mock.calls.length, rerun: { kind: "again", root: "firstturn", question, earlier: [], oldAnswer: "They push.", skip: [], tell: async (line) => void told.push(line), done: stood, ...over } };
  }
  const press = (message: Message, a: Again, over: Over = {}) => done(run({ source: { kind: "message", message }, text: message.content, rerun: a.rerun, label: a.rerun.kind, ...over }));

  it("is a new answer to the question, whatever rank the presser has by now", async () => {
    const question = await write(w.members.mod, QUESTION, Date.now() - 20 * 60_000);
    const a = again(question);
    chatOnCooldown(w.channels.general.id, w.members.mod.id);
    answers(says("They pull."));
    await press(question, a, { entry: "catch_up" });
    expect(script.requests[0]!.job).toBe("answer");
    expect(system()).toContain("pressed Try again");
    expect(system()).not.toContain("while you were offline");
    expect([await said(), a.told, a.stands()]).toEqual([["They pull."], [], 1]);
    expect(await turns(w.members.mod, "answer")).toMatchObject([{ entry: "mention", question: `[again] ${QUESTION}`, parentTurnId: "firstturn" }]);
  });

  it("is answered in the press's own private reply when only the presser should see it", async () => {
    const question = await write(w.members.member, QUESTION);
    const a = again(question);
    const button = w.discord.pressButton({ member: w.members.member, channel: w.channels.general, customId: "x" });
    await button.interaction.deferReply({ flags: MessageFlags.Ephemeral });
    answers(says("They pull."));
    await done(run({ source: { kind: "interaction", interaction: button.interaction, attachment: null }, text: QUESTION, entry: "mention", acknowledged: true, rerun: a.rerun }));
    expect(button.seen()).toMatchObject([{ content: "They pull.", alone: true }]);
    expect([await said(), a.stands()]).toEqual([[], 1]);
  });

  it("tells only the presser why there is no new answer, and leaves the old one its buttons", async () => {
    vi.spyOn(logger, "error").mockImplementation(() => undefined);
    const { member, mod } = w.members;
    const refused = async (line: RegExp, over: Over = {}, who = member): Promise<void> => {
      const question = await write(who, QUESTION);
      const a = again(question);
      await press(question, a, over);
      expect(a.told).toEqual([expect.stringMatching(line)]);
      expect(a.stands()).toBe(0);
      expect(await said()).toEqual([]);
      expect(w.rest.calls.filter((c) => c.route.includes("/reactions/"))).toEqual([]);
    };

    await refused(/^No more today\.$/, { profile: { job: "deep", limits: AGENT_LIMITS.answer, allowed: async () => ({ refuse: "No more today." }) } });
    w.settings.moderation.raidMode = true;
    await refused(/locked down/);
    w.settings.moderation.raidMode = false;
    w.home.override("ask", "deny", { userId: w.members.vip.id });
    await refused(/can't ask ZARU's AI/, {}, w.members.vip);

    vi.stubEnv("AI_CHANNEL_ANSWERS_PER_MIN", "1");
    await refused(/faster than I can answer/);
    vi.stubEnv("AI_CHANNEL_ANSWERS_PER_MIN", "");

    vi.spyOn(w.store.turns, "start").mockRejectedValueOnce(new Error("the database is down"));
    await refused(/went wrong on my side/);

    answers("hang");
    const first = await write(mod, QUESTION);
    const going = run({ source: { kind: "message", message: first }, text: QUESTION });
    await vi.advanceTimersByTimeAsync(100);
    await refused(/Still answering your last one/, {}, mod);
    const down = stopRunningTurns(2_000);
    await done(Promise.all([going, down]));
    for (const m of await w.channels.general.messages.fetch({ limit: 50 })) if (m[1].author.id === w.discord.botId) await m[1].delete();
    await refused(/A restart interrupted this/);
  });

  it("says alone what kept Claude from answering, as long as nothing was shown", async () => {
    vi.spyOn(logger, "error").mockImplementation(() => undefined);
    const question = await write(w.members.member, QUESTION);
    const silent = again(question);
    answers(new Error("no answer"));
    await press(question, silent);
    expect([silent.told.length, silent.stands(), await said()]).toEqual([1, 0, []]);
    expect(await turns(w.members.member, "answer")).toMatchObject([{ status: "failed" }]);

    const begun = again(question);
    answers((req) => {
      req.onText?.("Black holes are places where ", "Black holes are places where ");
      return new Promise((_, reject) => setTimeout(() => reject(new Error("cut")), 3_000));
    });
    await press(question, begun);
    expect([begun.told, begun.stands()]).toEqual([[], 0]);
    expect(await said()).toHaveLength(1);
  });

  it("says alone what went wrong while only a status line stood there, and takes that line away", async () => {
    vi.spyOn(logger, "error").mockImplementation(() => undefined);
    const wait = () => new Promise((resolve) => setTimeout(resolve, 3_000));
    const search: ScriptedReply = async (req) => {
      req.onBlockStart?.({ type: "server_tool_use", name: "web_search" });
      await wait();
      expect(await said()).toEqual(["-# 🔎 Searching the web…"]);
      return new Error("cut");
    };
    const lookedUp: ScriptedReply = async (req) => {
      req.onText?.("Let me look. ", "Let me look. ");
      await wait();
      return calls(toolUse("server_info", {}));
    };
    const thenCut: ScriptedReply = async () => {
      await wait();
      expect((await said())[0]).toMatch(/^-# Let me look\.\n-# /);
      return new Error("cut");
    };
    const cases: Array<[ScriptedReply[], string | RegExp]> = [
      [[message([], { stop: "refusal" })], "I can't help with that one."],
      [[search], /went wrong on my side/],
      [[lookedUp, thenCut], /./],
    ];
    for (const [script, line] of cases) {
      const question = await write(w.members.member, QUESTION);
      const a = again(question);
      answers(...script);
      await press(question, a);
      expect(a.told).toEqual([expect.stringMatching(line)]);
      expect([a.stands(), await said()]).toEqual([0, []]);
    }

    // in the press's own reply that line stays for whoever tells the presser
    const question = await write(w.members.member, QUESTION);
    const a = again(question);
    const button = w.discord.pressButton({ member: w.members.member, channel: w.channels.general, customId: "x" });
    await button.interaction.deferReply({ flags: MessageFlags.Ephemeral });
    answers(async (req) => {
      req.onBlockStart?.({ type: "server_tool_use", name: "web_search" });
      await wait();
      return new Error("cut");
    });
    await done(run({ source: { kind: "interaction", interaction: button.interaction, attachment: null }, text: QUESTION, entry: "mention", acknowledged: true, rerun: a.rerun }));
    expect(a.told).toEqual([expect.stringMatching(/went wrong on my side/)]);
    expect(button.seen()).toMatchObject([{ content: "-# 🔎 Searching the web…", alone: true }]);
  });

  it("says that the question is gone, and answers nothing in the open", async () => {
    const question = await write(w.members.member, QUESTION);
    const a = again(question);
    answers(() => {
      w.channels.general.messages.cache.delete(question.id);
      w.rest.fail("GET", new RegExp(`/messages/${question.id}$`), 10008);
      return says("They pull.");
    });
    await press(question, a);
    expect([a.told, a.stands()]).toEqual([["Your question was deleted, so I can't answer it again."], 0]);
    expect(w.discord.postsIn(w.channels.general.id)).toEqual([]);

    const first = await write(w.members.vip, "ok so");
    const last = await write(w.members.vip, QUESTION);
    const both = again(last, { earlier: [first] });
    answers((req) => {
      req.onBlockStart?.({ type: "server_tool_use", name: "web_search" });
      remove(first);
      return says("They pull.");
    });
    await press(last, both);
    expect([both.told, both.stands(), await said()]).toEqual([["Your question was deleted, so I can't answer it again."], 0, []]);
  });

  it("gets a ready-made line like any question", async () => {
    const question = await write(w.members.member, "who made you");
    const a = again(question);
    await press(question, a);
    expect(script.requests).toHaveLength(0);
    expect([(await said()).length, a.stands()]).toEqual([1, 1]);
  });
});

// ───────────────────────────────────────────────────────────── a press that asks something new

describe("a press as the source of a turn", () => {
  const start = (press: FakePress<TurnInteraction>, over: Over = {}) => done(run({ source: { kind: "interaction", interaction: press.interaction, attachment: null }, text: QUESTION, entry: "slash_ask", ...over }));

  it.each(["pressButton", "pickFromMenu", "sendForm"] as const)("%s: gets a reply of its own, in the open or for one alone", async (how) => {
    for (const alone of [false, true]) {
      const press = w.discord[how]({ member: w.members.member, channel: w.channels.general, customId: "x", values: ["a"], fields: {} }) as FakePress<TurnInteraction>;
      answers(says("They pull."));
      await start(press, { private: alone });
      expect(press.seen()).toMatchObject([{ content: "They pull.", alone }]);
      expect(press.steps[0]).toBe("deferReply");
    }
  });
});
