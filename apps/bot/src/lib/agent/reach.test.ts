// Where the AI may read, whose messages it leaves out and when it isn't asked at all: the answers of reach.ts itself,
// and that every reader of messages goes by them.
import { Attachment, MessageReferenceType, type Message } from "discord.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const claude = vi.hoisted(() => {
  process.env.AI_SPEND_FILE = `${process.env.TMPDIR ?? process.env.TEMP ?? "/tmp"}/zaru-reach-${process.pid}.json`;
  process.env.LOG_LEVEL = "silent";
  return { ask: vi.fn() };
});
vi.mock("../claude.js", async (original) => ({ ...(await original<typeof import("../claude.js")>()), askClaude: claude.ask }));

import { logger } from "../../logger.js";
import { conversationalReply, loadRecentChat } from "../assistant/chat.js";
import { analyzeServer } from "../server-brain.js";
import type { ServerSnapshot } from "../server-scan.js";
import { buildTurnContent } from "./context/content.js";
import { readReplyChain } from "./context/reply-chain.js";
import { agentRankOf, askerFrom } from "./gate.js";
import { NOT_SHARED, aiAllowed, aiStaysOut, hiddenAuthors, resetReachForTests, setReach, type ReachRules } from "./reach.js";
import { contextBaseFor, createdRegistry, makeToolContext, prepareCall } from "./step.js";
import { contextFor, snowflake } from "./testing/fakes.js";
import { callAs, createReadWorld, everything, refusalAs, toolNamed, untrustedText, type ReadWorld } from "./tools/read/testing/fixture.js";
import type { AgentMode, ToolOutcome } from "./types.js";

let w: ReadWorld;
beforeEach(() => {
  w = createReadWorld();
  vi.stubEnv("ANTHROPIC_API_KEY", "test");
  for (const name of ["AI_PROVIDER", "GEMINI_API_KEY", "OPENAI_API_KEY"]) vi.stubEnv(name, "");
  claude.ask.mockReset().mockResolvedValue({ text: "ok" });
  vi.spyOn(logger, "warn").mockImplementation(() => undefined);
});
afterEach(() => {
  resetReachForTests();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const rules = (over: Partial<ReachRules> = {}): ReachRules => ({ aiAllowed: async () => true, aiStaysOut: async () => false, hiddenAuthors: async () => ({ has: () => false }), ...over });
/** these members don't share their messages. Like the real rules it answers for whoever is asked about, the asker too */
const hide = (...ids: string[]) => setReach(rules({ hiddenAuthors: async () => new Set(ids) }));
const close = (...ids: string[]) => setReach(rules({ aiStaysOut: async (channel) => ids.includes(channel.id) }));

describe("the three states", () => {
  const answers = async () => {
    const hidden = async (mode: AgentMode) => (await hiddenAuthors(w.guild, mode, w.members.mod.id)).has(w.members.vip.id);
    return { allowed: await aiAllowed(w.guild, "memberAnswers", w.channels.general), out: await aiStaysOut(w.channels.general), inAnswers: await hidden("answer"), inStaffTurns: await hidden("agent") };
  };
  const OPEN = { allowed: true, out: false, inAnswers: false, inStaffTurns: false };
  const CLOSED = { allowed: false, out: true, inAnswers: true, inStaffTurns: false };

  it("no rules anywhere: allowed, nowhere, nobody", async () => {
    expect(await answers()).toEqual(OPEN);
    expect(await aiAllowed(null, "staffAnswers", null)).toBe(true);
  });

  it("rules: what they say, for the server, channel and use they are asked about", async () => {
    const made = rules({ aiAllowed: vi.fn(async () => false), aiStaysOut: vi.fn(async () => true), hiddenAuthors: vi.fn(async () => new Set([w.members.vip.id])) });
    setReach(made);
    expect(await answers()).toEqual(CLOSED);
    expect(made.aiAllowed).toHaveBeenCalledWith(w.guild, "memberAnswers", w.channels.general);
    expect(made.aiStaysOut).toHaveBeenCalledWith(w.channels.general);
    // in a staff turn nobody is left out, so nothing is asked
    expect(vi.mocked(made.hiddenAuthors).mock.calls).toEqual([[w.guild, "answer"]]);
    setReach(rules());
    expect(await answers()).toEqual(OPEN);
    expect(await aiAllowed(null, "staffAnswers", null)).toBe(false);
  });

  it("rules that can't be read: closed", async () => {
    setReach(null);
    expect(await answers()).toEqual(CLOSED);
    expect((await hiddenAuthors(w.guild, "answer", w.members.mod.id)).has(w.discord.botId)).toBe(true);
  });

  it("a rule that throws, at once or later, or takes over two seconds: closed", async () => {
    const fails = (): never => {
      throw new Error("no settings");
    };
    setReach({ aiAllowed: fails, aiStaysOut: fails, hiddenAuthors: fails });
    expect(await answers()).toEqual(CLOSED);
    const later = async () => fails();
    setReach({ aiAllowed: later, aiStaysOut: later, hiddenAuthors: later });
    expect(await answers()).toEqual(CLOSED);
    vi.useFakeTimers();
    const hangs = () => new Promise<never>(() => undefined);
    setReach({ aiAllowed: hangs, aiStaysOut: hangs, hiddenAuthors: hangs });
    const from = Date.now();
    const asked = answers();
    await vi.advanceTimersByTimeAsync(6_100);
    expect(await asked).toEqual(CLOSED);
    expect(Date.now() - from).toBeLessThan(6_200);
  });

  it("never hide the asker's own lines from their answer", async () => {
    for (const made of [null, rules({ hiddenAuthors: async () => ({ has: () => true }) })]) {
      setReach(made);
      const hidden = await hiddenAuthors(w.guild, "answer", w.members.mod.id);
      expect([hidden.has(w.members.mod.id), hidden.has(w.members.vip.id)]).toEqual([false, true]);
    }
  });
});

// ───────────────────────────────────────────────────────────── who reads

const MINUTE = 60_000;
const PICTURE = { filename: "cat.png", url: "https://cdn.discordapp.com/attachments/1/1/cat.png", proxy_url: "", size: 2_048, content_type: "image/png" };
async function post(authorId: string, content: string, over: { to?: Message; minutesAgo?: number; picture?: boolean } = {}): Promise<Message> {
  const { general } = w.channels;
  const message = await general.messages.fetch(w.home.addMessage(general.id, { authorId, content, at: Date.now() - (over.minutesAgo ?? 5) * MINUTE }));
  if (over.to) message.reference = { messageId: over.to.id, channelId: over.to.channelId, guildId: over.to.guildId ?? undefined, type: MessageReferenceType.Default };
  if (over.picture) {
    const file = { id: snowflake(1), ...PICTURE };
    message.attachments.set(file.id, new (Attachment as unknown as new (data: unknown) => Attachment)(file));
  }
  return message;
}
const fetches = () => w.rest.calls.filter((call) => call.method === "GET" && /\/messages(\/|$)/.test(call.route));

/** what Claude would be given for this message, as one text */
async function given(message: Message, mode: AgentMode): Promise<string> {
  const member = message.member!;
  const rows = (await w.client.guildConfig.get(w.guild.id)).permissionRows;
  const asker = { ...askerFrom(member, agentRankOf(member, rows), message.channelId), mode };
  const built = await buildTurnContent({ client: w.client, asker, source: { kind: "message", message }, text: message.content, entry: "zaru_word", settings: w.settings, rows, store: w.store, searchesLeft: 5 });
  return [built.context.text, ...built.content.map((block) => (block.type === "text" ? block.text : `[${block.type}]`))].join("\n");
}

describe("the recent chat", () => {
  it("leaves out who doesn't share their messages, their pictures too, and keeps the asker's own lines", async () => {
    const { member, vip, mod } = w.members;
    const question = await post(member.id, "what was said?");
    const row = (authorId: string, content: string, minutesAgo: number, attachments: object[] = []) => ({ id: snowflake(minutesAgo, Date.now() - minutesAgo * MINUTE), channel_id: w.channels.general.id, author: { id: authorId, username: "someone", discriminator: "0", avatar: null }, timestamp: new Date().toISOString(), content, type: 0, attachments });
    const rows = [row(vip.id, "vip said this", 9), row(vip.id, "", 8, [{ ...PICTURE, id: snowflake(1) }]), row(mod.id, "mod said that", 7), row(member.id, "and I said so", 6)];
    w.rest.on("GET", /^\/channels\/\d+\/messages$/, () => [...rows].reverse());
    const all = await given(question, "answer");
    for (const line of ["vip said this", "[picture]", "mod said that", "and I said so"]) expect(all).toContain(line);
    hide(vip.id, member.id);
    const some = await given(question, "answer");
    for (const line of ["mod said that", "and I said so"]) expect(some).toContain(line);
    expect(some).not.toMatch(/vip said this|\[picture\]/);
    expect(some).not.toContain(vip.id);
  });

  it("is empty in a channel the AI stays out of, and nothing is fetched for it", async () => {
    await post(w.members.vip.id, "vip said this", { picture: true });
    const question = await post(w.members.member.id, "what was said?");
    close(w.channels.general.id);
    w.rest.clear();
    const all = await given(question, "answer");
    expect(all).toContain("what was said?");
    expect(all).not.toMatch(/vip said this|\[picture\]|recent_chat/);
    expect(await loadRecentChat(w.client, w.channels.general)).toEqual({ text: "", window: [] });
    expect(fetches()).toEqual([]);
    setReach(null);
    expect((await loadRecentChat(w.client, w.channels.general)).window).toEqual([]);
    close(w.channels.staff.id);
    expect((await loadRecentChat(w.client, w.channels.general)).text).toContain("vip said this");
  });
});

describe("the chat from before the AI", () => {
  const talk = (text: string) => conversationalReply({ client: w.client, guild: w.guild, channel: w.channels.general, speaker: "Plain", speakerId: w.members.member.id, alwaysAnswer: true, text, prefix: "?" });

  it("goes by the same rules", async () => {
    const { member, vip } = w.members;
    await post(vip.id, "vip said this", { minutesAgo: 9 });
    await post(member.id, "and I said so", { minutesAgo: 6 });
    expect(await talk("tell me about that")).toBe("ok");
    expect(JSON.stringify(claude.ask.mock.calls[0])).toContain("vip said this");
    hide(vip.id, member.id);
    await talk("tell me about that");
    expect(JSON.stringify(claude.ask.mock.calls[1])).not.toContain("vip said this");
    expect(JSON.stringify(claude.ask.mock.calls[1])).toContain("and I said so");
    close(w.channels.general.id);
    await talk("tell me about that");
    expect(JSON.stringify(claude.ask.mock.calls[2])).not.toMatch(/vip said this|and I said so/);
    // whether something stands there twice isn't known either
    await talk("is this a duplicate?");
    expect(claude.ask).toHaveBeenCalledTimes(4);
  });
});

describe("the reply chain", () => {
  const chain = (message: Message, mode: AgentMode, askerId = message.author.id) => readReplyChain({ message, channel: w.channels.general, askerId, botId: w.discord.botId, mode, store: w.store });

  it("names a message that isn't shared without its words and files, in answers only", async () => {
    const { mod, vip, member } = w.members;
    const first = await post(member.id, "where it began", { minutesAgo: 9 });
    const middle = await post(vip.id, "vip said this", { minutesAgo: 8, to: first });
    const last = await post(vip.id, "and then this", { minutesAgo: 7, to: middle, picture: true });
    const question = await post(mod.id, "what is this?", { to: last });
    hide(vip.id);
    const answer = await chain(question, "answer");
    expect(answer.replied).toEqual({ messageId: last.id, authorId: vip.id });
    expect(answer.repliedText).toMatchObject({ kind: "replied_message", text: NOT_SHARED, authorId: vip.id });
    expect(answer.hops.map((hop) => hop.text)).toEqual(["where it began", NOT_SHARED]);
    expect(answer.attachments).toEqual([]);
    // moderators read what they are asked to judge
    const staff = await chain(question, "agent");
    expect(staff.repliedText!.text).toContain("and then this");
    expect(staff.hops.map((hop) => hop.text)).toEqual(["where it began", "vip said this"]);
    expect(staff.attachments).toHaveLength(1);
    expect(await given(question, "answer")).not.toMatch(/vip said this|and then this|\[image\]/);
  });

  it("keeps the asker's own message, whatever they share with others", async () => {
    const { member } = w.members;
    const own = await post(member.id, "my own words", { minutesAgo: 8, picture: true });
    const question = await post(member.id, "and this?", { to: own });
    hide(member.id);
    const answer = await chain(question, "answer");
    expect(answer.hops).toMatchObject([{ kind: "asker", text: "my own words [picture]" }]);
    expect(answer.attachments).toHaveLength(1);
  });

  it("isn't read at all in a channel the AI stays out of, in both modes", async () => {
    const other = await post(w.members.vip.id, "vip said this", { picture: true });
    const question = await post(w.members.mod.id, "what is this?", { to: other });
    close(w.channels.general.id);
    w.channels.general.messages.cache.delete(other.id);
    w.rest.clear();
    for (const mode of ["answer", "agent"] as const) {
      expect(await chain(question, mode)).toEqual({ replied: { messageId: other.id, authorId: null }, repliedText: null, hops: [], parentTurnId: null, attachments: [], askedAbout: [] });
      expect(await given(question, mode)).not.toMatch(/vip said this|\[image\]/);
    }
    expect(fetches()).toEqual([]);
  });
});

describe("read_messages", () => {
  const read = { channel: "general", limit: 20, before: "", author: "" };
  const STAYS_OUT = /stays out of/;

  it("reads nothing where the AI stays out, for anyone", async () => {
    close(w.channels.general.id, w.places.lair.id);
    w.rest.clear();
    for (const who of [w.members.member, w.members.mod, w.members.owner]) expect(await refusalAs(w, who, "read_messages", read)).toMatch(STAYS_OUT);
    expect(fetches()).toEqual([]);
    // whoever can't open the place hears nothing about it, this included
    expect(await refusalAs(w, w.members.member, "read_messages", { ...read, channel: `<#${w.places.lair.id}>` })).not.toMatch(STAYS_OUT);
    close();
    expect((await callAs(w, w.members.member, "read_messages", read)).ok).toBe(true);
  });

  it("leaves out who doesn't share their messages, says how many, and names nobody", async () => {
    const { vip, member, mod } = w.members;
    const one = await post(vip.id, "vip said this", { minutesAgo: 9 });
    await post(vip.id, "and then this", { minutesAgo: 8 });
    await post(mod.id, "mod said that", { minutesAgo: 7 });
    hide(vip.id, member.id);
    const mine = await callAs(w, member, "read_messages", read);
    // the fixture's own line is the asker's
    expect(mine.data).toMatchObject({ count: 2, leftOut: 2 });
    expect(untrustedText(mine)).toContain("mod said that");
    expect(everything(mine)).not.toMatch(/vip said this|and then this/);
    expect(everything(mine)).not.toContain(vip.id);
    expect(mine.summary).toContain("2 messages left out: not shared with ZARU's AI.");
    expect(mine.summary).not.toContain("That is everything there");

    expect(await refusalAs(w, member, "read_messages", { ...read, author: `<@${vip.id}>` })).toContain("isn't shared with ZARU's AI");
    const linked = await callAs(w, member, "read_messages", { ...read, before: `https://discord.com/channels/${w.guild.id}/${w.channels.general.id}/${one.id}` });
    expect(linked.data).toMatchObject({ linkedMessage: "not shared" });
    expect(linked.summary).toContain("The message the link points to isn't shared with ZARU's AI.");

    const staff = await callAs(w, mod, "read_messages", read);
    expect(staff.data).toMatchObject({ count: 4 });
    expect(staff.data).not.toHaveProperty("leftOut");
    expect(untrustedText(staff)).toContain("vip said this");
  });
});

describe("search_messages", () => {
  const search = { query: "walnut", channel: "", author: "", has: "any", days: 0 };
  const hit = (channelId: string, content: string, authorId: string, minutesAgo: number) => ({ id: snowflake(minutesAgo, Date.now() - minutesAgo * MINUTE), channel_id: channelId, author: { id: authorId, username: "someone", discriminator: "0", avatar: null }, content, timestamp: new Date().toISOString(), edited_timestamp: null, tts: false, mention_everyone: false, mentions: [], mention_roles: [], attachments: [], embeds: [], pinned: false, type: 0 });
  const finds = (...hits: object[]) => w.rest.on("GET", /messages\/search$/, () => ({ total_results: 40, messages: hits.map((one) => [one]) }));
  const asked = () => w.rest.calls.filter((call) => call.route.endsWith("/messages/search")).at(-1)!.query!.getAll("channel_id");
  /** the same lookup in a turn that only answers */
  async function inAnswer(input: typeof search): Promise<ToolOutcome> {
    const { mod } = w.members;
    const ready = await prepareCall(toolNamed("search_messages"), input, await contextFor(w, mod));
    if (!ready.ok) throw new Error(ready.error);
    const base = await contextBaseFor({ client: w.client, guild: w.guild, channel: w.channels.general, member: mod, turnId: "t1", instruction: "x", replyVisibility: "public", mode: "answer" });
    const ctx = await makeToolContext(base, { actorId: mod.id, planId: null, approverId: null, step: 1, created: createdRegistry(), signal: new AbortController().signal, taint: () => undefined, tainted: () => false, progress: () => undefined, store: w.store });
    return toolNamed("search_messages").execute(ready.prepared, ctx);
  }

  it("neither asks for nor shows a channel the AI stays out of, and says so", async () => {
    const { general, staff } = w.channels;
    const { mod, owner, vip } = w.members;
    finds(hit(general.id, "open walnut", vip.id, 3), hit(staff.id, "closed walnut", mod.id, 4));
    expect((await callAs(w, mod, "search_messages", search)).data).toMatchObject({ count: 2, total: 40 });
    expect(asked()).toEqual(expect.arrayContaining([general.id, staff.id]));
    close(staff.id);
    for (const who of [mod, owner]) {
      const outcome = await callAs(w, who, "search_messages", search);
      expect(outcome.data).toMatchObject({ count: 1, total: null });
      expect(everything(outcome)).not.toContain("closed walnut");
      expect(everything(outcome)).not.toContain(staff.id);
      expect(outcome.summary).toContain("Channels that ZARU's AI stays out of were left out.");
      expect(asked()).not.toContain(staff.id);
    }
    expect(await refusalAs(w, mod, "search_messages", { ...search, channel: `<#${staff.id}>` })).toMatch(/stays out of/);
    setReach(null);
    expect(await refusalAs(w, mod, "search_messages", search)).toMatch(/stays out of every channel/);
  });

  it("doesn't look through the closed channel itself when Discord's search isn't ready", async () => {
    w.rest.on("GET", /messages\/search$/, () => ({ code: 110000, message: "Index not yet available", retry_after: 60 }));
    close(w.channels.general.id);
    expect(await refusalAs(w, w.members.mod, "search_messages", search)).toMatch(/stays out of/);
  });

  it("leaves out who doesn't share their messages in an answer, and nobody in a staff turn", async () => {
    const { general } = w.channels;
    const { mod, vip, member } = w.members;
    finds(hit(general.id, "vip walnut", vip.id, 3), hit(general.id, "my walnut", mod.id, 4), hit(general.id, "plain walnut", member.id, 5));
    hide(vip.id, mod.id);
    const answer = await inAnswer(search);
    expect(answer.data).toMatchObject({ count: 2, leftOut: 1, total: null });
    expect(untrustedText(answer)).toContain("my walnut");
    expect(everything(answer)).not.toContain("vip walnut");
    expect(everything(answer)).not.toContain(vip.id);
    expect(answer.summary).toContain("1 message left out: not shared with ZARU's AI.");
    await expect(inAnswer({ ...search, author: `<@${vip.id}>` })).rejects.toThrow("isn't shared with ZARU's AI");
    const staff = await callAs(w, mod, "search_messages", search);
    expect(staff.data).toMatchObject({ count: 3, total: 40 });
    expect(untrustedText(staff)).toContain("vip walnut");
    // the plain look through the channel goes by the same rule
    w.rest.on("GET", /messages\/search$/, () => ({ code: 110000, message: "Index not yet available", retry_after: 60 }));
    await post(vip.id, "vip walnut", { minutesAgo: 3 });
    const scanned = await inAnswer(search);
    expect(scanned.data).toMatchObject({ fallbackScan: true, leftOut: 1 });
    expect(everything(scanned)).not.toContain("vip walnut");
  });
});

describe("the server report", () => {
  const snapshot = () => ({ guildId: w.guild.id, name: "Home", memberCount: 3, createdDaysAgo: 1, systemChannelId: null, rulesChannelId: null, categories: [], channels: [], roles: [], bots: [], automodRules: [] }) as unknown as ServerSnapshot;

  it("does without the AI where it may not be asked", async () => {
    claude.ask.mockResolvedValue({ text: '{"summary":"A server.","channels":[],"staffRoleIds":[],"issues":[],"tidy":[]}' });
    expect((await analyzeServer(snapshot())).source).toBe("ai");
    const may = vi.fn(async () => true);
    setReach(rules({ aiAllowed: may }));
    expect((await analyzeServer(snapshot(), w.guild)).source).toBe("ai");
    expect(may).toHaveBeenCalledWith(w.guild, "staffAnswers", null);
    expect(claude.ask).toHaveBeenCalledTimes(2);
    may.mockResolvedValue(false);
    expect((await analyzeServer(snapshot(), w.guild)).source).not.toBe("ai");
    // no server to ask about, or no rules to read
    expect((await analyzeServer(snapshot())).source).not.toBe("ai");
    setReach(null);
    expect((await analyzeServer(snapshot(), w.guild)).source).not.toBe("ai");
    expect(claude.ask).toHaveBeenCalledTimes(2);
  });
});
