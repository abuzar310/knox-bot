// The way of a message through a help channel, on the made-up server, with a scripted judge.
import { ChannelType, type GuildMember, type GuildTextBasedChannel, type Message } from "discord.js";
import { kbSettingsSchema, type KbSettings } from "@knox/config";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { resetCapsForTests } from "../caps.js";
import { forgetAnswersForTests, loadAgentTurn } from "../entry.js";
import { resetReachForTests, setReach } from "../reach.js";
import { createRegistry } from "../registry.js";
import { clearAgentRuntimeForTests, setAgentRuntime } from "../runtime.js";
import { createWorld, type World } from "../testing/fakes.js";
import { resetContactForTests } from "./contact.js";
import { deskIdle, isHelpQuestion, onHelpMessage, resetDeskForTests } from "./desk.js";
import type { Judgement } from "./prompts.js";
import { setKbRuntime } from "./runtime.js";
import { withMemory } from "./search.js";
import { createMemoryKb } from "./testing/memory-kb.js";
import type { KbEntry, KbStore, NewKbEntry } from "./types.js";

type Asked = { system: string; user: string; schema: any; guildId: string };
const claude = vi.hoisted(() => ({ ask: vi.fn() }));
vi.mock("../../claude.js", async (original) => ({ ...(await original<typeof import("../../claude.js")>()), blockedFor: () => null, askClaude: claude.ask }));

beforeAll(async () => void (await loadAgentTurn()), 60_000);
let w: World;
let store: KbStore;
let help: GuildTextBasedChannel;
let member: GuildMember;

/** what the judge says, one after another; the last one stays */
function judge(...says: Array<Partial<Judgement> | ((asked: Asked) => Partial<Judgement> | Promise<Partial<Judgement>>)>): void {
  let i = 0;
  claude.ask.mockImplementation(async (asked: Asked) => {
    const next = says[Math.min(i++, says.length - 1)]!;
    const said = typeof next === "function" ? await next(asked) : next;
    return { text: JSON.stringify({ verdict: "quiet", entries: [], answer: "", gist: "", ...said }), costUsd: 0.001 };
  });
}
const settings = async (over: Partial<KbSettings> = {}, mode: "answer" | "watch" = "answer", id = help.id) =>
  store.settings.save(w.guild.id, kbSettingsSchema.parse({ helpChannels: [{ id, mode, since: new Date().toISOString() }], ...over }), "1");
const save = (over: Partial<NewKbEntry> & { body: string }): Promise<KbEntry> =>
  store.add({ guildId: w.guild.id, question: "", audience: "public", authorId: "1", savedBy: "1", originTainted: false, sourceChannelId: null, sourceMessageId: null, validUntil: null, ...over });

const write = async (content: string, who: GuildMember = member, channel: GuildTextBasedChannel = help, id?: string): Promise<Message<true>> => {
  const made = w.home.addMessage(channel.id, { authorId: who.id, content, ...(id ? { id } : {}) });
  return (await channel.messages.fetch(made)) as Message<true>;
};
/** written, and everything that follows from it is over */
const said = async (content: string, who: GuildMember = member, channel: GuildTextBasedChannel = help): Promise<Message<true>> => {
  const message = await write(content, who, channel);
  await onHelpMessage(message);
  await settle();
  return message;
};
const settle = async () => {
  await vi.advanceTimersByTimeAsync(20_000);
  await deskIdle();
};
const later = (ms: number) => vi.setSystemTime(Date.now() + ms);
const posts = (channel: GuildTextBasedChannel = help) => w.discord.postsIn(channel.id);
const buttonsOf = (post: any): string[] => (post.components ?? []).flatMap((row: any) => row.components.map((one: any) => one.custom_id));
const questions = () => store.questions.since(w.guild.id, 30);

beforeEach(async () => {
  // six in the morning (UTC), so that a test that lets hours pass stays within one day
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"], now: Math.floor(Date.now() / 86_400_000) * 86_400_000 + 6 * 3_600_000 });
  vi.stubEnv("AI_AGENT", "");
  vi.stubEnv("ANTHROPIC_API_KEY", "test");
  w = createWorld();
  help = w.home.addChannel({ name: "help" }) as GuildTextBasedChannel;
  member = w.members.member;
  store = withMemory(createMemoryKb());
  setKbRuntime({ store, queuePhrasings: () => undefined });
  setAgentRuntime({ registry: createRegistry([]), store: w.store });
  w.settings.features.ticketCategoryId = w.channels.category.id;
  await settings();
  judge({});
});
afterEach(() => {
  resetDeskForTests();
  forgetAnswersForTests();
  resetContactForTests();
  resetCapsForTests();
  clearAgentRuntimeForTests();
  setKbRuntime(null);
  resetReachForTests();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

describe("an answer", () => {
  it("is posted from the saved entry, names it last, pings nobody and counts as an answer", async () => {
    const source = w.home.addMessage(help.id, { authorId: w.members.mod.id, content: "x" });
    const entry = await save({ question: "How do I get verified?", body: "Restart Discord, then press the button in <#1> again.".replace("1", w.channels.general.id), sourceChannelId: help.id, sourceMessageId: source });
    judge({ verdict: "answer", entries: [entry.id], answer: `Discord band karke phir kholo, phir <#${w.channels.general.id}> mein button dabao.`, gist: "verification button does nothing" });
    const question = await said("bhai verify ho hi nahi raha, button dabaya");
    const [post] = posts();
    expect(post.content.split("\n").at(-1)).toBe(`-# From: [How do I get verified?](https://discord.com/channels/${w.guild.id}/${help.id}/${source}) · AI answer`);
    expect(post.content).toContain("Discord band karke");
    expect(post.message_reference.message_id).toBe(question.id);
    expect(post.allowed_mentions).toMatchObject({ parse: [] });
    const [row] = await questions();
    expect(row).toMatchObject({ outcome: "answered", posted: true, entryIds: [entry.id], messageId: question.id, userId: member.id, gist: "verification button does nothing" });
    expect(row!.replyMessageId).toBeTruthy();
    expect(buttonsOf(post)).toEqual([`knox:ai:kb:ok:${row!.id}`, `knox:ai:kb:no:${row!.id}`]);
    expect((await store.get(w.guild.id, entry.id))!.uses).toBe(1);
    expect(await w.store.turns.get(w.guild.id, row!.turnId!)).toMatchObject({ entry: "ai_channel", mode: "answer", userId: member.id });
    expect((await w.store.turns.guildToday(w.guild.id)).costUsd).toBeCloseTo(0.001);
  });

  it("shows the judge no link and no address, and posts them whole", async () => {
    const entry = await save({ question: "What is the server IP?", body: "Join play.example.net or 10.20.30.40 with the form https://forms.example.com/join" });
    judge(({ user }) => {
      expect(user).not.toMatch(/example\.|10\.20/);
      return { verdict: "answer", entries: [entry.id], answer: "Join {L1} or {L2}. Form: {L3}" };
    });
    await said("what is the server ip?");
    expect(posts()[0].content).toContain("Join play.example.net or 10.20.30.40. Form: https://forms.example.com/join");
  });

  it("is the entry's own words when the judge said more than stands there", async () => {
    const entry = await save({ question: "When is movie night?", body: "Friday at 21:00" });
    for (const answer of ["Friday at 22:30", "Friday at 21:00, see https://evil.example/x", `Ask <@${w.members.mod.id}>`, "Friday {L4}"]) {
      judge({ verdict: "answer", entries: [entry.id], answer });
      await said("when is movie night?");
      expect(posts().at(-1).content, answer).toBe("From the server's saved answers:\n> Friday at 21:00\n-# From: When is movie night? · saved answer");
      later(61_000);
    }
  });

  it("uses only entries the judge was given", async () => {
    const secret = await save({ question: "Where are the staff keys?", body: "Under the mat", audience: "staff" });
    const ended = await save({ question: "Where is the old key?", body: "Gone", validUntil: new Date(Date.now() - 1) });
    await save({ question: "Where do I find keys?", body: "In the shop" });
    judge(({ user }) => {
      expect(user).not.toMatch(/staff keys|Under the mat|old key/);
      return { verdict: "answer", entries: [secret.id, ended.id, 999], answer: "Under the mat" };
    });
    await said("where are the keys?");
    expect(claude.ask).toHaveBeenCalled();
    expect(posts()[0].content).toMatch(/^I don't have a saved answer for that\./);
  });

  it("looks once more by the titles, and only at those it was shown", async () => {
    const secret = await save({ question: "Staff rota", body: "Mods on Monday", audience: "staff" });
    const entry = await save({ question: "Boost perks", body: "You get the pink role" });
    judge({ verdict: "look", entries: [secret.id, entry.id] }, ({ user, schema }) => {
      expect(user).toContain("You get the pink role");
      expect(user).not.toMatch(/Mods on Monday|Titles of/);
      expect(schema.properties.verdict.enum).not.toContain("look");
      return { verdict: "answer", entries: [entry.id], answer: "You get the pink role." };
    });
    await said("nitro diya to kya milega mujhe?");
    expect(claude.ask).toHaveBeenCalledTimes(2);
    expect(posts()[0].content).toMatch(/^You get the pink role\.\n-# From: Boost perks/);
    expect((await w.store.turns.guildToday(w.guild.id)).costUsd).toBeCloseTo(0.002);
  });

  it("isn't posted when its text may not be posted any more", async () => {
    const entry = await save({ question: "Where is the shop?", body: "At pineapple street" });
    w.settings.moderation.blockedWords = ["pineapple"];
    judge({ verdict: "answer", entries: [entry.id], answer: "At pineapple street" });
    await said("where is the shop?");
    expect(posts()).toEqual([]);
    expect(await questions()).toMatchObject([{ outcome: "unanswered", posted: false }]);
  });
});

describe("what isn't answered", () => {
  it("gets the line with a way to staff once in half an hour, with one ping in ten minutes", async () => {
    await save({ question: "Rules?", body: "Be kind" });
    await settings({ helperRoleId: w.roles.mod.id });
    judge({ verdict: "no_answer", gist: "how to get the winner role" });
    await said("when does the winner get the role?");
    const [row] = await questions();
    expect(posts()[0]).toMatchObject({ content: `I don't have a saved answer for that. <@&${w.roles.mod.id}>`, allowed_mentions: { parse: [], roles: [w.roles.mod.id] } });
    expect(buttonsOf(posts()[0])).toEqual([`knox:ai:kb:staff:q-${row!.id}:question`]);
    later(61_000);
    await said("when does the loser get the role?");
    expect(posts()).toHaveLength(1);
    expect((await questions())[0]).toMatchObject({ outcome: "unanswered", posted: false });
    await said("when does the second get the role?", w.members.vip);
    expect(posts()[1].content).toBe("I don't have a saved answer for that.");
  });

  it("is left alone when it is chat, and that takes nobody's place", async () => {
    await save({ question: "Rules?", body: "Be kind" });
    judge({ verdict: "quiet" });
    for (let i = 0; i < 10; i++) {
      await said("what is your favourite game mode?", i % 2 ? w.members.vip : member);
      later(61_000);
    }
    expect(claude.ask).toHaveBeenCalledTimes(10);
    expect(posts()).toEqual([]);
    expect(await questions()).toEqual([]);
    expect((await w.store.turns.guildToday(w.guild.id)).answers ?? 0).toBe(0);
  });

  it("goes to a person when the judge says so", async () => {
    await save({ question: "Rules?", body: "Be kind" });
    judge({ verdict: "person" });
    await said("why does he keep threatening me in dms?");
    expect(posts()[0].content).toBe("Staff can help with that. They see it only when you send it.");
    expect(await questions()).toMatchObject([{ outcome: "to_staff", posted: true }]);
  });

  it("asks no Claude while nothing is saved, and only keeps the question", async () => {
    await save({ question: "Staff rota", body: "x", audience: "staff" });
    await said("how do I get verified?");
    expect(claude.ask).not.toHaveBeenCalled();
    expect(posts()).toEqual([]);
    expect(await questions()).toMatchObject([{ outcome: "unanswered", posted: false, question: "how do I get verified?" }]);
  });
});

describe("what always goes to a person", () => {
  it("gets its line and button without Claude", async () => {
    await save({ question: "Rules?", body: "Be kind" });
    const people = [w.members.member, w.members.vip, ...["a1", "a2", "a3", "a4"].map((username) => w.home.addMember({ username }))];
    const lines = ["unban me please", "refund please", "mera ban hatao", "someone is harassing me", "my account got hacked", "koi gaali de raha hai"];
    for (const [i, line] of lines.entries()) await said(line, people[i]);
    expect(claude.ask).not.toHaveBeenCalled();
    expect(posts()).toHaveLength(6);
    expect(posts()[0].content).toBe("Staff handle appeals themselves, so I won't answer this one. They see it only when you send it.");
    expect(posts().every((post) => buttonsOf(post)[0]!.startsWith("knox:ai:kb:staff:q-"))).toBe(true);
    expect(await questions()).toHaveLength(6);
  });

  it("is said once to one person, and at most six times a minute in a channel", async () => {
    for (let i = 0; i < 20; i++) await onHelpMessage(await write("unban me please"));
    await settle();
    expect(posts()).toHaveLength(1);
    later(120_000);
    const people = Array.from({ length: 20 }, (_, i) => w.home.addMember({ username: `someone${i}` }));
    for (const who of people) await onHelpMessage(await write("unban me please", who));
    await settle();
    expect(posts()).toHaveLength(7);
  });

  it("doesn't use up the half hour of someone who saw no line", async () => {
    const people = Array.from({ length: 7 }, (_, i) => w.home.addMember({ username: `late${i}` }));
    for (const who of people) await onHelpMessage(await write("my account got hacked", who));
    await settle();
    expect(posts()).toHaveLength(6);
    later(120_000);
    await said("my account got hacked", people[6]);
    expect(posts()).toHaveLength(7);
  });

  it("is quiet where nobody could be reached", async () => {
    w.settings.features.ticketCategoryId = null;
    await said("unban me please");
    expect(posts()).toEqual([]);
    expect(await questions()).toMatchObject([{ outcome: "to_staff", posted: false }]);
  });
});

describe("where it stays out", () => {
  const nothing = async (why: string) => {
    expect(claude.ask, why).not.toHaveBeenCalled();
    expect(posts(), why).toEqual([]);
    expect(await questions(), why).toEqual([]);
  };
  beforeEach(async () => {
    await save({ question: "How do I get verified?", body: "Press the button" });
    judge({ verdict: "no_answer" });
  });

  it("other channels, threads of a text channel, staff, bots", async () => {
    await said("how do I get verified?", member, w.channels.general);
    await settings({}, "answer", w.channels.general.id);
    await said("how do I get verified?", member, w.threads.open);
    await settings();
    await said("how do I get verified?", w.members.mod);
    await said("how do I get verified?", w.members.bot);
    await nothing("not here");
  });

  it("a switched-off module or AI, a refusal, unknown settings, an AI-free channel, a raid", async () => {
    const ask = () => said("unban me please").then(() => later(61_000));
    w.settings.moduleFlags.community = false;
    await ask();
    w.settings.moduleFlags.community = true;
    vi.stubEnv("AI_AGENT", "staff");
    await ask();
    vi.stubEnv("AI_AGENT", "");
    vi.stubEnv("AI_HOME_GUILDS", w.away.guild.id);
    await ask();
    vi.stubEnv("AI_HOME_GUILDS", "");
    w.home.setConfig({ degraded: true } as never);
    await ask();
    w.home.setConfig({ degraded: false } as never);
    setReach({ aiAllowed: async () => true, aiStaysOut: async () => true, hiddenAuthors: async () => ({ has: () => false }) } as never);
    await ask();
    setReach(null as never);
    await ask();
    resetReachForTests();
    w.settings.moderation.raidMode = true;
    await ask();
    await nothing("may not");
    w.settings.moderation.raidModeUntil = new Date(Date.now() - 1).toISOString();
    await ask();
    expect(posts()).toHaveLength(1);
  });

  it("a /safety refusal to ask", async () => {
    w.home.override("ask", "deny", { userId: member.id });
    await said("unban me please");
    await nothing("refused");
  });

  it("what is said to somebody else, or is a command", async () => {
    w.client.autoResponses.set(w.guild.id, [{ id: 1, guildId: w.guild.id, trigger: "verified", response: "see pins", matchType: "contains", enabled: true }] as never);
    await said("how do I get verified?");
    w.client.autoResponses.clear();
    const toFriend = await write(`<@${w.members.vip.id}> how do I get verified?`);
    toFriend.mentions.users.set(w.members.vip.id, w.members.vip.user);
    await onHelpMessage(toFriend);
    await settle();
    await said(`<@${w.client.user!.id}> how do I get verified?`);
    await said("zaru how do I get verified?");
    await nothing("not for the desk");
  });

  it("stores and asks nothing for someone who switched the AI off for their messages, but still shows the way to staff", async () => {
    setReach({ aiAllowed: async () => true, aiStaysOut: async () => false, hiddenAuthors: async () => ({ has: (id: string) => id === member.id }) } as never);
    await said("how do I get verified?");
    await nothing("hidden");
    later(61_000);
    await said("unban me please");
    expect(buttonsOf(posts()[0])[0]).toMatch(/^knox:ai:kb:staff:p-/);
    expect(await questions()).toEqual([]);
  });
});

describe("without the judge", () => {
  it("a clear match is quoted for a new member, three times an hour; anything else isn't answered", async () => {
    await save({ question: "How do I get verified?", body: "Press the button" });
    const fresh = w.home.addMember({ username: "fresh", joinedAt: Date.now() });
    for (let i = 0; i < 4; i++) {
      await said("how do I get verified?", fresh);
      later(61_000);
    }
    await said("how do trades work?", w.home.addMember({ username: "fresh2", joinedAt: Date.now() }));
    expect(claude.ask).not.toHaveBeenCalled();
    expect(posts().map((post) => post.content.split("\n")[0])).toEqual(Array(3).fill("From the server's saved answers:"));
  });

  it("ends after 200 judged messages a day", async () => {
    await save({ question: "Rules?", body: "Be kind" });
    judge({ verdict: "quiet" });
    for (let i = 0; i < 203; i++) await said("what is your favourite mode?", w.home.addMember({ username: `p${i}` }));
    expect(claude.ask).toHaveBeenCalledTimes(200);
  });

  it("says nothing when Claude fails, and the next message is a fresh try", async () => {
    await save({ question: "Rules?", body: "Be kind" });
    claude.ask.mockRejectedValue(new Error("down"));
    await said("what are the rules?");
    expect(posts()).toEqual([]);
    judge({ verdict: "no_answer" });
    later(61_000);
    await said("what are the rules?");
    expect(posts()).toHaveLength(1);
  });
});

describe("one question", () => {
  it("is what somebody writes in a row", async () => {
    await save({ question: "Rules?", body: "Be kind" });
    for (const line of ["hi", "i need help", "verify is not working"]) await onHelpMessage(await write(line));
    await settle();
    expect(claude.ask).toHaveBeenCalledTimes(1);
    expect((claude.ask.mock.calls[0]![0] as Asked).user).toContain("hi\ni need help\nverify is not working");
  });

  it("goes with its message, also while the judge thinks", async () => {
    const entry = await save({ question: "Rules?", body: "Be kind" });
    let id = "";
    judge(async () => {
      await store.messagesGone(w.guild.id, [id]);
      await help.messages.delete(id);
      return { verdict: "answer", entries: [entry.id], answer: "Be kind" };
    });
    const message = await write("what are the rules?");
    id = message.id;
    await onHelpMessage(message);
    await settle();
    expect(posts()).toEqual([]);
    expect(await questions()).toEqual([]);
  });

  it("keeps only the words of the message it is stored for, so nothing of a deleted one stays", async () => {
    await settings({}, "watch");
    const lines = [];
    for (const line of ["my mail is someone at example", "verify button is not working since yesterday"]) lines.push(await write(line));
    for (const line of lines) await onHelpMessage(line);
    await settle();
    expect(await questions()).toMatchObject([{ messageId: lines[1]!.id, question: "verify button is not working since yesterday" }]);
  });

  it("has a mark typed by a member taken out", async () => {
    await save({ question: "Server ip?", body: "play.example.net" });
    judge(({ user }) => {
      expect(user.split("Saved entries")[0]).not.toContain("{L1}");
      return { verdict: "quiet" };
    });
    await said("what is {L1} server ip?");
    expect(claude.ask).toHaveBeenCalled();
  });

  it("knows a question from chat", () => {
    for (const yes of ["how do i verify", "verify not working", "button nahi ho raha", "verify ho hi nhi raha", "where is the shop?", "वेरिफाई कैसे करें", "role kaise milega"]) expect(isHelpQuestion(yes, false), yes).toBe(true);
    for (const no of ["hi", "lol", "good morning everyone", "gg wp", "ok?"]) expect(isHelpQuestion(no, false), no).toBe(false);
  });
});

describe("what changes while the judge thinks", () => {
  it("counts: a raid, the mode, the entry", async () => {
    const entry = await save({ question: "Rules?", body: "Be kind" });
    for (const change of [
      async () => void (w.settings.moderation.raidMode = true),
      async () => settings({}, "watch"),
      async () => void (await store.edit(w.guild.id, entry.id, { audience: "staff" }, (await store.get(w.guild.id, entry.id))!.updatedAt)),
    ]) {
      w.settings.moderation.raidMode = false;
      await settings();
      judge(async () => {
        await change();
        return { verdict: "answer", entries: [entry.id], answer: "Be kind" };
      });
      await said("what are the rules?");
      later(61_000);
    }
    expect(claude.ask).toHaveBeenCalledTimes(3);
    expect(posts()).toEqual([]);
  });
});

describe("a watched channel", () => {
  it("posts nothing at all and only notes what would have been said", async () => {
    const entry = await save({ question: "How do I get verified?", body: "Press the button" });
    await settings({}, "watch");
    judge({ verdict: "answer", entries: [entry.id], answer: "Press the button" }, { verdict: "no_answer" });
    await said("how do I get verified?");
    await said("how do trades work?", w.members.vip);
    await said("unban me please", w.home.addMember({ username: "another" }));
    expect(posts()).toEqual([]);
    expect((await questions()).map(({ outcome, posted }) => [outcome, posted])).toEqual([["to_staff", false], ["unanswered", false], ["answered", false]]);
    expect((await store.get(w.guild.id, entry.id))!.uses).toBe(0);
  });
});

describe("a forum", () => {
  let forum: ReturnType<World["home"]["addChannel"]>;
  let post: GuildTextBasedChannel;
  beforeEach(async () => {
    forum = w.home.addChannel({ name: "questions", type: ChannelType.GuildForum });
    post = w.home.addThread({ name: "how do i get verified", parentId: forum.id, ownerId: member.id });
    await settings({}, "answer", forum.id);
    const entry = await save({ question: "How do I get verified?", body: "Press the button" });
    judge({ verdict: "answer", entries: [entry.id], answer: "Press the button" });
  });

  it("asks with the post's title, and knows the reply of staff in it", async () => {
    await onHelpMessage(await write("see title", member, post, post.id));
    await settle();
    expect((claude.ask.mock.calls[0]![0] as Asked).user).toContain("how do i get verified\nsee title");
    expect(posts(post)).toHaveLength(1);
    const reply = await said("Try the app instead", w.members.mod, post);
    expect(await questions()).toMatchObject([{ messageId: post.id, staffReplyId: reply.id, staffReplyBy: w.members.mod.id }]);
  });

  it("answers its author until a person has, and nobody else in it", async () => {
    await said("what about the button?", member, post);
    expect(posts(post)).toHaveLength(1);
    later(61_000);
    await said("i had that too", w.members.vip, post);
    await said("and what now?", member, post);
    expect(posts(post)).toHaveLength(1);
    expect(claude.ask).toHaveBeenCalledTimes(1);
  });

  it("is one channel for the limits: one ping, and one question a minute from each member", async () => {
    await settings({ helperRoleId: w.roles.mod.id }, "answer", forum.id);
    judge({ verdict: "no_answer" });
    const openPost = async (who: GuildMember) => {
      const thread = w.home.addThread({ name: "how do trades work", parentId: forum.id, ownerId: who.id });
      await onHelpMessage(await write("see title", who, thread, thread.id));
      return thread;
    };
    const threads = [];
    for (const who of [member, member, member, w.members.vip]) threads.push(await openPost(who));
    await settle();
    expect(claude.ask).toHaveBeenCalledTimes(2);
    const said = threads.flatMap((thread) => posts(thread));
    expect(said).toHaveLength(2);
    expect(said.filter((one) => one.content.includes("<@&"))).toHaveLength(1);
  });
});
