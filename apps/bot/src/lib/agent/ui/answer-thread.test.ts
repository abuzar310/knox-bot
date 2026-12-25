// A long public answer goes on in a thread: when it does, what stands where, and that nothing of the answer is lost
// when there can be no thread.
import { ActionRowBuilder, ButtonBuilder, ButtonStyle, ChannelType, type Message, type TextChannel } from "discord.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { logger } from "../../../logger.js";
import { HELD_BACK } from "../../assistant/chat.js";
import { goId, parseGo } from "../more/kinds.js";
import { createRegistry } from "../registry.js";
import { clearAgentRuntimeForTests, setAgentRuntime } from "../runtime.js";
import { createWorld, discordError, type World } from "../testing/fakes.js";
import type { ExecutedStep, TurnResult } from "../types.js";
import { REST_BELOW, resetAnswerThreadsForTests } from "./answer-thread.js";
import { ticketButton } from "./cards.js";
import { HELD_NOTICE, resetLeakGuardForTests } from "./leak-guard.js";
import { resetSchedulerForTests } from "./scheduler.js";
import { CUT_SHORT, createStreamer, type FinishOptions, type StreamTarget } from "./streamer.js";

vi.hoisted(() => void (process.env.LOG_LEVEL = "silent"));

const TURN = "turn12345678";
const SENTENCE = "A sentence of some length. ";
/** an answer of about this many messages */
const pages = (n: number): string => SENTENCE.repeat(Math.floor((1_800 * n) / SENTENCE.length)).trim();

let w: World;
let question: Message;
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  w = createWorld();
  question = await ask(w.channels.general as TextChannel);
  setAgentRuntime({ registry: createRegistry([], { env: {} }), store: w.store });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  resetSchedulerForTests();
  resetLeakGuardForTests();
  resetAnswerThreadsForTests();
  clearAgentRuntimeForTests();
});

const ask = async (channel: TextChannel): Promise<Message> => channel.messages.fetch(w.home.addMessage(channel.id, { authorId: w.members.member.id, content: "zaru, how does a jet engine work" }));
async function done<T>(work: Promise<T>): Promise<T> {
  let over = false;
  const watched = work.finally(() => (over = true));
  watched.catch(() => undefined);
  for (let i = 0; i < 100 && !over; i++) await vi.advanceTimersByTimeAsync(500);
  return watched;
}
type Opts = Partial<Parameters<typeof createStreamer>[1]>;
const result = (text: string, over: Partial<TurnResult> = {}): TurnResult => ({ status: "answered", text, sources: [], plan: null, executed: [], discarded: 0, tainted: false, sensitive: false, toolsUsed: [], usage: { model: "m", requests: 1, inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, webSearches: 0, costUsd: 0, ms: 1 }, ...over });
const finish = (text: string, opts: Opts & { over?: Partial<TurnResult>; extras?: FinishOptions["extras"]; target?: StreamTarget } = {}) => {
  const { over, extras, target = { kind: "reply", message: question }, ...rest } = opts;
  const streamer = createStreamer(target, { turnId: TURN, askerId: w.members.member.id, question: "how does a jet engine work", mode: "answer", deep: false, publicReply: true, showStop: false, blockedWords: [], ...rest });
  return done(streamer.finish(result(text, over), { color: "#112233", extras }));
};
/** what stands in a channel or thread, oldest first */
const standing = async (channelId = w.channels.general.id): Promise<any[]> => {
  const call = (await (w.client.rest as any).request({ method: "GET", fullRoute: `/channels/${channelId}/messages`, query: new URLSearchParams({ limit: "50" }) })) as any[];
  return call.reverse().filter((m) => m.author.id === w.discord.botId);
};
const opened = () => w.rest.calls.filter((c) => c.method === "POST" && c.route.endsWith("/threads"));
const buttons = (message: any): string[] => (message.components ?? []).flatMap((row: any) => row.components.map((c: any) => c.custom_id));
const again = () => new ActionRowBuilder<ButtonBuilder>().addComponents(new ButtonBuilder().setCustomId(goId("again", TURN, { at: "message", id: question.id, first: null, up: false, alone: false })).setLabel("Try again").setStyle(ButtonStyle.Secondary));
/** the words, without the small print */
const words = (messages: any[]): string => messages.map((m) => m.content.split("\n").filter((line: string) => !line.startsWith("-# ")).join("\n")).join(" ").replace(/\s+/g, " ").trim();

describe("a long public answer", () => {
  it("has its first page in the channel and the rest in a thread, whole", async () => {
    const text = pages(5);
    const out = await finish(text, { extras: { rows: [new ActionRowBuilder<ButtonBuilder>().addComponents(ticketButton()), again()] } });
    const here = await standing();
    expect(here).toHaveLength(1);
    expect(here[0].content.endsWith(`\n${REST_BELOW}`)).toBe(true);
    expect(buttons(here[0])).toEqual([]);
    expect(opened().map((c) => c.body)).toMatchObject([{ name: "how does a jet engine work", auto_archive_duration: 60 }]);
    const there = await standing(out.thread!.id);
    expect(words([...here, ...there])).toBe(text);
    expect(out).toMatchObject({ messageIds: [here[0].id], thread: { messageIds: there.map((m) => m.id) } });
    // the buttons stand where the answer ends, and know that the question is one level up
    expect(there.slice(0, -1).flatMap(buttons)).toEqual([]);
    const [ticket, go] = buttons(there.at(-1));
    expect(ticket).toBe("knox:ticket:open");
    expect(parseGo(go!.split(":").slice(3))).toMatchObject({ kind: "again", where: { id: question.id, up: true } });
    for (const message of [...here, ...there]) expect(message.content.length).toBeLessThanOrEqual(1_900);
  });

  it.each([1, 2])("of %i messages needs none", async (n) => {
    const out = await finish(pages(n) + " End.");
    expect(out.thread).toBeUndefined();
    expect(opened()).toEqual([]);
  });

  it("that is very long ends in a file", async () => {
    const out = await finish(pages(9));
    expect(out.thread!.messageIds).toHaveLength(5);
    expect((await standing(out.thread!.id)).at(-1).content).toContain("The rest is in the file.");
  });

  it("from a slash command does the same, and the message counts as its answer", async () => {
    const press = w.discord.pressButton({ member: w.members.member, channel: w.channels.general, customId: "x" });
    await press.interaction.deferReply();
    const out = await finish(pages(4), { target: { kind: "interaction", interaction: press.interaction, ephemeral: false } });
    expect(press.seen()).toMatchObject([{ content: expect.stringContaining(REST_BELOW), alone: false }]);
    expect(out.messageIds).toEqual([press.seen()[0]!.id]);
    expect((await standing(out.thread!.id)).length).toBeGreaterThan(1);
  });

  it("keeps what was done, with its Undo, in the channel", async () => {
    const executed: ExecutedStep[] = [{ step: 1, tool: "t", summary: "s", ok: true, line: "✅ done", actionId: 4, undoable: true }];
    const out = await finish(pages(4), { over: { executed } });
    const [head] = await standing();
    expect(head.embeds).toHaveLength(1);
    expect(buttons(head).some((id) => id.startsWith("knox:ai:undo:"))).toBe(true);
    expect((await standing(out.thread!.id)).every((m) => !m.embeds.length)).toBe(true);
  });
});

describe("the title of the thread", () => {
  it.each([
    ["a blocked word", { question: "why is walnut bad", blockedWords: ["walnut"] }],
    ["a scam link's words or none at all", { question: "https://discord-nitro-free.example/claim" }],
    ["an invite", { question: "is discord.gg/abc ok" }],
    ["a ping", { question: "what about @everyone" }],
  ])("is a plain one for a question with %s", async (_what, opts) => {
    await finish(pages(4), opts);
    expect(opened().map((c) => c.body.name)).toEqual(["ZARU's answer"]);
  });
});

describe("no thread is opened", () => {
  const usual = async (out: Awaited<ReturnType<typeof finish>>, channelId = w.channels.general.id): Promise<void> => {
    const here = await standing(channelId);
    expect(here.map((m) => m.content.includes(CUT_SHORT))).toEqual([false, true]);
    expect(here.some((m) => m.content.includes(REST_BELOW))).toBe(false);
    expect(out).toMatchObject({ messageIds: here.map((m) => m.id) });
    expect(out.thread).toBeUndefined();
  };

  it("when the owner switched them off, or ZARU may not", async () => {
    vi.stubEnv("AI_ANSWER_THREADS", "off");
    await usual(await finish(pages(5), { extras: { rows: [again()] } }));
    expect(buttons((await standing()).at(-1))).toHaveLength(1);
    expect(opened()).toEqual([]);
  });

  it.each(["CreatePublicThreads", "SendMessagesInThreads"] as const)("without the permission %s", async (perm) => {
    w.home.setOverwrites(w.channels.general.id, [{ id: w.roles.zaru.id, deny: [perm] }]);
    await usual(await finish(pages(5)));
    expect(opened()).toEqual([]);
  });

  it("in a thread, or in the chat of a voice channel", async () => {
    const voice = w.home.addChannel({ name: "Talk", type: ChannelType.GuildVoice }) as unknown as TextChannel;
    for (const channel of [w.threads.open as unknown as TextChannel, voice]) {
      const message = await ask(channel);
      await usual(await finish(pages(5), { target: { kind: "reply", message } }), channel.id);
    }
    expect(opened()).toEqual([]);
  });

  it("where only staff read, for one person alone, or for words that not everyone may know", async () => {
    await finish(pages(3), { publicReply: false });
    const press = w.discord.pressButton({ member: w.members.member, channel: w.channels.general, customId: "x" });
    await finish(pages(3), { target: { kind: "interaction", interaction: press.interaction, ephemeral: true } });
    await finish(pages(3), { over: { sensitive: true } });
    expect((await standing()).at(-1).content).toBe(HELD_NOTICE);
    expect(opened()).toEqual([]);
  });

  it("when one page of the answer may not be posted: then none is", async () => {
    await finish(`${pages(4)} walnut ${pages(1)}`, { blockedWords: ["walnut"] });
    expect((await standing()).map((m) => m.content)).toEqual([HELD_BACK]);
    expect(opened()).toEqual([]);
  });

  it("when Discord refuses it, or when it breaks half-way: the answer stands in the channel instead", async () => {
    vi.spyOn(logger, "warn").mockImplementation(() => undefined);
    w.rest.fail("POST", /\/threads$/, 160006);
    await usual(await finish(pages(5)));

    const other = w.home.addChannel({ name: "other" }) as TextChannel;
    w.rest.on("POST", /^\/channels\/(\d+)\/messages\/\d+\/threads$/, (call, match) => {
      const thread = w.home.addThread({ name: call.body.name, parentId: match[1]! });
      let sent = 0;
      w.rest.on("POST", new RegExp(`^/channels/${thread.id}/messages$`), (inner) => {
        if (++sent > 1) throw discordError(50013);
        return { id: "900000000000000001", channel_id: thread.id, author: { id: w.discord.botId, username: "ZARU", discriminator: "0", avatar: null }, content: inner.body.content, timestamp: new Date().toISOString(), attachments: [], embeds: [], mentions: [], mention_roles: [], type: 0 };
      });
      return w.home.raw.channels.get(thread.id);
    });
    await usual(await finish(pages(5), { target: { kind: "reply", message: await ask(other) } }), other.id);
    const deleted = (route: RegExp) => w.rest.calls.filter((c) => c.method === "DELETE" && route.test(c.route)).length;
    expect(deleted(/^\/channels\/\d+$/)).toBe(1);

    // it may not delete threads: its own words in there go one by one
    const third = w.home.addChannel({ name: "third" }) as TextChannel;
    w.rest.fail("DELETE", /^\/channels\/\d+$/, 50013);
    w.rest.on("DELETE", /\/messages\/900000000000000001$/, () => undefined);
    await usual(await finish(pages(5), { target: { kind: "reply", message: await ask(third) } }), third.id);
    expect(deleted(/\/messages\/900000000000000001$/)).toBe(1);
  });

  it("after six in an hour in one channel, and after twenty in a day in a server", async () => {
    const text = pages(4);
    const at = async (channel: TextChannel, times: number) => {
      for (let i = 0; i < times; i++) await finish(text, { target: { kind: "reply", message: await ask(channel) } });
      return opened().length;
    };
    const rooms = [1, 2, 3].map((n) => w.home.addChannel({ name: `room-${n}` }) as TextChannel);
    expect(await at(w.channels.general as TextChannel, 7)).toBe(6);
    expect(await at(rooms[0]!, 1)).toBe(7);
    vi.setSystemTime(Date.now() + 61 * 60_000);
    expect(await at(w.channels.general as TextChannel, 7)).toBe(13);
    expect(await at(rooms[1]!, 6)).toBe(19);
    expect(await at(rooms[2]!, 3)).toBe(20);
    vi.setSystemTime(Date.now() + 24 * 60 * 60_000);
    expect(await at(rooms[2]!, 1)).toBe(21);
  }, 30_000);
});
