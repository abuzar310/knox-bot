// Which messages reach ZARU's AI without its name in front: replies to its answers and mentions in the middle of a
// sentence. Everything else people write to each other must start nothing.
import { MessageReferenceType, MessageType, type GuildMember, type GuildTextBasedChannel, type Message } from "discord.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const ai = vi.hoisted(() => {
  process.env.LOG_LEVEL = "silent";
  return { ready: vi.fn(), start: vi.fn(), running: vi.fn(() => false) };
});
const music = vi.hoisted(() => vi.fn());
vi.mock("../../../lib/music-request.js", async (original) => ({ ...(await original<object>()), runMusicAsk: music }));
vi.mock("../../../lib/agent/entry.js", async (original) => ({ ...(await original<object>()), agentReady: ai.ready, startAgentTurn: ai.start, hasRunningTurn: ai.running }));

import { forgetAnswersForTests, rememberAnswer } from "../../../lib/agent/entry.js";
import { clearAgentRuntimeForTests, setAgentRuntime } from "../../../lib/agent/runtime.js";
import { aiPolicies } from "@knox/db";
import { forgetGovernance } from "../../../lib/agent/governance/policy-cache.js";
import { createWorld, nextId, plannedStep, waitingPlan, type World } from "../../../lib/agent/testing/fakes.js";
import { logger } from "../../../logger.js";
import { musicRequestEvent } from "../../music/events/requests.js";
import { agentContinueEvent } from "./agent-continue.js";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

let w: World;
let asker: GuildMember;
let other: GuildMember;

beforeEach(() => {
  w = createWorld();
  asker = w.members.member;
  other = w.members.vip;
  setAgentRuntime({ registry: {} as never, store: w.store });
  ai.ready.mockReturnValue(true);
  ai.start.mockResolvedValue("handled");
});
afterEach(() => {
  ai.ready.mockReset();
  ai.start.mockReset();
  music.mockReset();
  vi.restoreAllMocks();
  clearAgentRuntimeForTests();
  forgetAnswersForTests();
});

type Raw = Record<string, any>;
const raw = (authorId: string, content: string, over: Raw = {}): Raw => ({
  id: nextId(over.at),
  channel_id: w.channels.general.id,
  guild_id: w.guild.id,
  author: { id: authorId, username: `u${authorId.slice(-4)}`, discriminator: "0", avatar: null, bot: authorId === w.discord.botId },
  content,
  timestamp: new Date(over.at ?? Date.now()).toISOString(),
  edited_timestamp: null,
  tts: false,
  mention_everyone: false,
  mentions: [],
  mention_roles: [],
  attachments: [],
  embeds: [],
  components: [],
  pinned: false,
  type: MessageType.Default,
  flags: 0,
  ...over,
});
const add = (channel: GuildTextBasedChannel, row: Raw, cache = true): Message => (channel.messages as any)._add({ ...row, channel_id: channel.id }, cache);

/** something ZARU posted; `answers`: it is the AI's answer to this member, posted this long ago */
function zaruSaid(content: string, opts: { answers?: GuildMember; ago?: number; components?: Raw[]; cached?: boolean } = {}): Raw {
  const at = Date.now() - (opts.ago ?? MINUTE);
  const row = raw(w.discord.botId, content, { at, components: opts.components ?? [] });
  if (opts.cached !== false) add(w.channels.general, row);
  if (opts.answers) rememberAnswer(row.id, { turnId: "t1", guildId: w.guild.id, userId: opts.answers.id, at });
  return row;
}

type Said = { to?: Raw; over?: Raw; channel?: GuildTextBasedChannel };
async function say(member: GuildMember, content: string, { to, over = {}, channel = w.channels.general }: Said = {}): Promise<Message> {
  const reply = to
    ? { type: MessageType.Reply, message_reference: { type: MessageReferenceType.Default, message_id: to.id, channel_id: to.channel_id, guild_id: w.guild.id }, referenced_message: to, mentions: [to.author] }
    : {};
  const message = add(channel, raw(member.id, content, { ...reply, ...over }));
  w.rest.clear();
  ai.start.mockClear();
  await agentContinueEvent.execute(message as never);
  return message;
}
const started = (): string | null => (ai.start.mock.calls[0] ? `${ai.start.mock.calls[0][0].entry}: ${ai.start.mock.calls[0][0].text}` : null);
const reacted = () => w.rest.calls.some((c) => c.method === "PUT" && c.route.includes("/reactions/"));
const at = () => `<@${w.discord.botId}>`;

describe("replying to an answer", () => {
  it("continues the talk for the person who asked, for a day", async () => {
    const answer = zaruSaid("They pull.", { answers: asker });
    const message = await say(asker, "aur white holes?", { to: answer });
    expect(started()).toBe("reply: aur white holes?");
    expect(ai.start.mock.calls[0]![0]).toMatchObject({ client: w.client, private: false, source: { kind: "message" } });
    expect(ai.start.mock.calls[0]![0].source.message).toBe(message);

    await say(asker, "make it shorter", { to: zaruSaid("Long.", { answers: asker, ago: 23 * HOUR }) });
    expect(started()).toBe("reply: make it shorter");
    await say(asker, "make it shorter", { to: zaruSaid("Long.", { answers: asker, ago: 25 * HOUR }) });
    expect(started()).toBeNull();
  });

  it("lets others in for ten minutes, when they mean ZARU", async () => {
    const recent = zaruSaid("India won.", { answers: asker });
    for (const [text, expected] of [
      ["wait so who got potm", "reply: wait so who got potm"],
      ["kahan hua tha ye match", "reply: kahan hua tha ye match"],
      ["really?", "reply: really?"],
      ["zaru explain it simpler", null],
      ["ok zaru tell me more", "reply: ok zaru tell me more"],
      [`${at()} tell me more`, null],
      [`tell me more ${at()}`, "reply: tell me more ZARU"],
      ["nah score galat hai lol", null],
      ["haha told you", null],
    ] as const) {
      await say(other, text, { to: recent });
      // what starts with ZARU's name belongs to other handlers
      expect([text, started()]).toEqual([text, expected]);
    }
    const older = zaruSaid("India won.", { answers: asker, ago: 11 * MINUTE });
    await say(other, "who got potm?", { to: older });
    expect(started()).toBeNull();
    // a mention still reaches ZARU, as any mention does
    await say(other, `who got potm ${at()}`, { to: older });
    expect(started()).toBe("mention: who got potm ZARU");
  });

  it("ignores replies to anything else ZARU posted, and to other people", async () => {
    await say(asker, "nice, how?", { to: zaruSaid("GG, you reached level 5!") });
    expect(started()).toBeNull();
    const friend = raw(other.id, "who won?");
    add(w.channels.general, friend);
    await say(asker, "why?", { to: friend });
    expect(started()).toBeNull();
  });

  it("asks the store when the answer is from before a restart", async () => {
    const answer = zaruSaid("They pull.", { ago: 20 * MINUTE, cached: false });
    await w.store.turns.start({ id: "t9", guildId: w.guild.id, channelId: w.channels.general.id, userId: asker.id, mode: "answer", entry: "zaru_word", parentTurnId: null, question: "q" });
    await w.store.turns.linkMessages("t9", w.guild.id, w.channels.general.id, [answer.id]);
    await say(asker, "aur white holes?", { to: answer });
    expect(started()).toBe("reply: aur white holes?");
    await say(other, "haha told you", { to: answer });
    expect(started()).toBeNull();
  });

  it("looks in memory first", async () => {
    const lookup = vi.spyOn(w.store.turns, "byMessage");
    await say(asker, "aur white holes?", { to: zaruSaid("They pull.", { answers: asker }) });
    expect(lookup).not.toHaveBeenCalled();
    await say(asker, "nice, how?", { to: zaruSaid("Level up!") });
    expect(lookup).toHaveBeenCalledTimes(1);
  });

  it("starts nothing when the store is down, and says so in the log", async () => {
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
    vi.spyOn(w.store.turns, "byMessage").mockRejectedValue(new Error("the database is down"));
    await say(asker, "aur white holes?", { to: zaruSaid("They pull.") });
    expect(started()).toBeNull();
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("takes a bare picture for a question", async () => {
    const answer = zaruSaid("A cat.", { answers: asker });
    await say(asker, "", { to: answer, over: { attachments: [{ id: "1", filename: "b.png", size: 5, url: "https://cdn.discordapp.com/b.png", proxy_url: "https://cdn.discordapp.com/b.png", content_type: "image/png" }] } });
    expect(started()).toBe("reply: what is this?");
  });
});

describe("thanks", () => {
  it("gets a thumbs up from the asker, and starts nothing", async () => {
    const answer = zaruSaid("They pull.", { answers: asker });
    for (const text of ["thanks", "ty 🙏", "ok", "thankssss bhai", "👍", "https://tenor.com/view/thanks-gif-123"]) {
      await say(asker, text, { to: answer });
      expect([text, started(), reacted()]).toEqual([text, null, true]);
    }
    await say(asker, "", { to: answer, over: { sticker_items: [{ id: "1", name: "wave", format_type: 1 }] } });
    expect([started(), reacted()]).toEqual([null, true]);
  });

  it("from someone else gets nothing, unless it names ZARU", async () => {
    const answer = zaruSaid("They pull.", { answers: asker });
    await say(other, "thanks", { to: answer });
    expect([started(), reacted()]).toEqual([null, false]);
    await say(other, "thanks zaru", { to: answer });
    expect([started(), reacted()]).toEqual([null, true]);
  });
});

describe("a card that waits for approval", () => {
  const button = { type: 1, components: [{ type: 2, style: 3, label: "Approve", custom_id: "knox:ai:ok:abc" }] };
  const posts = () => w.discord.postsIn(w.channels.general.id).map((body) => body.content);

  it("is never approved with words", async () => {
    const card = zaruSaid("", { answers: asker, components: [button] });
    for (const text of ["yes", "ok", "approved, go ahead", "haan kar do", `yes ${at()}`]) {
      await say(asker, text, { to: card });
      expect([text, started(), posts().length]).toEqual([text, null, 1]);
      expect(posts()[0]).toMatch(/only the \*\*Approve\*\* button/);
    }
  });

  it("can be changed by the person who asked, and nobody else", async () => {
    const card = zaruSaid("", { answers: asker, components: [button] });
    await say(asker, "make it 1 day", { to: card });
    expect(started()).toBe("reply: make it 1 day");
    for (const text of ["make it 1 day?", "ok zaru make it 1 day", "yes approve krdo", `yes ${at()}`]) {
      await say(other, text, { to: card });
      expect([text, started(), posts()]).toEqual([text, null, []]);
    }
  });

  it("is an answer like any other once its button is gone", async () => {
    const card = zaruSaid("Done.", { answers: asker });
    await say(asker, "yes", { to: card });
    expect(posts()).toEqual([]);
  });
});

describe("a reply to a card whose plan waits", () => {
  const posts = () => w.discord.postsIn(w.channels.general.id).map((body) => body.content);
  /** the card as Discord sends it along with a reply */
  async function card(over: Parameters<typeof waitingPlan>[1] = {}) {
    const { plan, card: message } = await waitingPlan(w, { requesterId: asker.id, ...over });
    const [body] = w.discord.postsIn(w.channels.general.id).slice(-1);
    const row = raw(w.discord.botId, "", { id: message.id, components: body.components, embeds: body.embeds });
    rememberAnswer(message.id, { turnId: "another turn", guildId: w.guild.id, userId: asker.id, at: Date.now() });
    return { plan, row };
  }
  const statusOf = async (id: string) => (await w.store.plans.get(w.guild.id, id))!.status;

  it("cancels it with the words that say so, in English and Hinglish, without a turn", async () => {
    for (const text of ["cancel", "stop", "never mind", "nvm", "rehne do", "mat karo", "cancel it please"]) {
      const { plan, row } = await card();
      await say(asker, text, { to: row });
      expect([text, started(), await statusOf(plan.id), posts()]).toEqual([text, null, "cancelled", ["Cancelled. Nothing on the card ran."]]);
      // said once more there is nothing left to cancel, so it is a reply like any other
      await say(asker, text, { to: row });
      expect([text, started()]).toEqual([text, `reply: ${text}`]);
    }
  });

  it("says that only the button approves", async () => {
    const { plan, row } = await card();
    for (const text of ["yes", "ok", "approved, go ahead", "haan kar do"]) {
      await say(asker, text, { to: row });
      expect([text, started(), posts()]).toEqual([text, null, ["Words don't approve anything: only the **Approve** button on the card does."]]);
    }
    expect(await statusOf(plan.id)).toBe("pending");
  });

  it("goes on from the plan on its button for everything else", async () => {
    const { plan, row } = await card({ steps: [plannedStep(1), plannedStep(2)] });
    for (const text of ["make it 2 hours", "not the last one", "dusra wala hata do", "how long is that?"]) {
      const message = await say(asker, text, { to: row });
      expect([text, started()]).toEqual([text, `reply: ${text}`]);
      expect(ai.start.mock.calls[0]![0].source).toMatchObject({ kind: "continuation", editsPlan: plan.id, forceCard: true, parentTurnId: plan.turnId });
      expect(ai.start.mock.calls[0]![0].source.from).toBe(message);
    }
    expect(await statusOf(plan.id)).toBe("pending");
  });

  it("from somebody else changes nothing", async () => {
    const { plan, row } = await card();
    for (const text of ["cancel", "make it 2 hours", "yes", "zaru cancel that", "what is this?"]) {
      await say(other, text, { to: row });
      expect([text, started(), posts()]).toEqual([text, null, []]);
    }
    expect(await statusOf(plan.id)).toBe("pending");
  });

  it("to one from a private request points to the button, and still cancels", async () => {
    const { plan, row } = await card({ replyVisibility: "private", steps: [plannedStep(1), plannedStep(2)] });
    await say(asker, "make it 2 hours", { to: row });
    expect([started(), posts()]).toEqual([null, ["That card came from a private request. Use [Change...] on it, or ask again with /zaru."]]);
    await say(asker, "cancel", { to: row });
    expect(await statusOf(plan.id)).toBe("cancelled");
  });

  it("is an ordinary reply once the plan is over, also while the button still stands", async () => {
    const { row } = await card({ notAfter: new Date(Date.now() - 1_000) });
    await say(asker, "make it 2 hours", { to: row });
    expect(started()).toBe("reply: make it 2 hours");
    expect(ai.start.mock.calls[0]![0].source.kind).toBe("message");
  });

  it("starts an ordinary reply when nobody can say which plan it is", async () => {
    vi.spyOn(logger, "warn").mockImplementation(() => undefined);
    const { row } = await card();
    vi.spyOn(w.store.plans, "get").mockRejectedValue(new Error("the database is down"));
    await say(asker, "make it 2 hours", { to: row });
    expect(ai.start.mock.calls[0]![0].source.kind).toBe("message");
    await say(asker, "yes", { to: row });
    expect([started(), posts().length]).toEqual([null, 1]);
  });
});

describe("a mention", () => {
  it("counts anywhere in a sentence", async () => {
    await say(other, `guys raid aa gaya, ${at()} lockdown kar do`);
    expect(started()).toBe("mention: guys raid aa gaya, ZARU lockdown kar do");
    await say(other, `is this true <@!${w.discord.botId}>`);
    expect(started()).toBe("mention: is this true ZARU");
  });

  it("isn't the ping a reply brings with it", async () => {
    const post = zaruSaid("GG, you reached level 5!");
    const message = await say(asker, "nice, how?", { to: post });
    expect(message.mentions.users.has(w.discord.botId)).toBe(true);
    expect(started()).toBeNull();
  });

  it("isn't @everyone or a role", async () => {
    await say(other, "@everyone who is up?", { over: { mention_everyone: true } });
    expect(started()).toBeNull();
    await say(other, `<@&${w.roles.zaru.id}> who is up?`, { over: { mention_roles: [w.roles.zaru.id] } });
    expect(started()).toBeNull();
  });
});

describe("what other handlers answer", () => {
  it("is left to them, so nothing is answered twice", async () => {
    const answer = zaruSaid("They pull.", { answers: asker });
    for (const text of ["zaru, and white holes?", "?rank", `${at()} and white holes?`, "zaru"]) {
      await say(asker, text, { to: answer });
      expect([text, started()]).toEqual([text, null]);
    }
  });

  it("includes the AI channel, unless Community is off", async () => {
    w.settings.features.aiChatChannelId = w.channels.general.id;
    const answer = zaruSaid("They pull.", { answers: asker });
    await say(asker, "aur white holes?", { to: answer });
    expect(started()).toBeNull();
    w.settings.moduleFlags.community = false;
    await say(asker, "aur white holes?", { to: answer });
    expect(started()).toBe("reply: aur white holes?");
  });
});

describe("in the music request channel", () => {
  /** who acts on it, when both handlers see the message */
  const taken = async (text: string, to?: Raw): Promise<string[]> => {
    music.mockClear();
    const message = await say(asker, text, { to });
    await musicRequestEvent.execute(message as never);
    return [...(started() ? ["AI"] : []), ...(music.mock.calls.length ? ["music"] : [])];
  };

  it("a sentence is a song, and never a question as well", async () => {
    w.settings.features.musicChannelId = w.channels.general.id;
    const answer = zaruSaid("Arijit Singh sang it.", { answers: asker });
    expect(await taken("and the second best?", answer)).toEqual(["music"]);
    expect(await taken(`yo ${at()} who sang kesariya`)).toEqual(["music"]);
    // no song request while the module is off
    w.settings.moduleFlags.music = false;
    expect(await taken("and the second best?", answer)).toEqual(["AI"]);
    expect(await taken(`yo ${at()} who sang kesariya`)).toEqual(["AI"]);
  });

  it("other channels aren't touched", async () => {
    w.settings.features.musicChannelId = w.channels.staff.id;
    expect(await taken(`yo ${at()} who sang kesariya`)).toEqual(["AI"]);
  });
});

describe("what never starts a turn", () => {
  it("is a bot, a webhook, a system message, a forward, a DM or a reply from elsewhere", async () => {
    const answer = zaruSaid("They pull.", { answers: asker });
    await say(w.members.bot, "and white holes?", { to: answer, over: { author: { id: w.members.bot.id, username: "otherbot", discriminator: "0", avatar: null, bot: true } } });
    expect(started()).toBeNull();
    await say(asker, "and white holes?", { to: answer, over: { webhook_id: nextId() } });
    expect(started()).toBeNull();
    await say(asker, `look ${at()}`, { over: { type: MessageType.UserJoin } });
    expect(started()).toBeNull();
    await say(asker, "", { over: { message_reference: { type: MessageReferenceType.Forward, message_id: answer.id, channel_id: answer.channel_id } } });
    expect(started()).toBeNull();
    // an announcement ZARU made elsewhere, followed into this channel
    await say(asker, "and white holes?", { to: { ...answer, channel_id: w.channels.staff.id } });
    expect(started()).toBeNull();
    const dm = { author: { bot: false }, guild: null, member: null, content: `hi ${at()}`, client: w.client } as never;
    await agentContinueEvent.execute(dm);
    expect(started()).toBeNull();
  });

  it("is anything while the Admin module or the AI is off", async () => {
    const answer = zaruSaid("They pull.", { answers: asker });
    w.settings.moduleFlags.admin = false;
    await say(asker, "and white holes?", { to: answer });
    expect(started()).toBeNull();
    w.settings.moduleFlags.admin = true;
    ai.ready.mockReturnValue(false);
    await say(asker, "and white holes?", { to: answer });
    expect(started()).toBeNull();
  });
});

describe("a channel where plain replies get no answer", () => {
  const set = (policy: object): void => {
    w.db.rows.set(aiPolicies, [{ guildId: w.guild.id, policy, version: 1, ownerId: null, ownerTold: null, updatedBy: "1", updatedAt: new Date() }]);
    forgetGovernance(w.client, w.guild.id);
  };

  it("still answers whoever names ZARU, and every other channel", async () => {
    const answer = zaruSaid("Friday at nine.", { answers: asker });
    set({ noFollowUpChannelIds: [w.channels.category.id] });
    await say(asker, "and where?", { to: answer });
    expect([started(), reacted()]).toEqual([null, false]);
    await say(asker, "and where, zaru?", { to: answer });
    expect(started()).toBe("reply: and where, zaru?");
    await say(asker, `and where ${at()}?`, { to: answer });
    expect(started()).toMatch(/^reply: and where/);
    set({ noFollowUpChannelIds: [w.channels.staff.id] });
    await say(asker, "and where?", { to: answer });
    expect(started()).toBe("reply: and where?");
  });

  it("a reply to a waiting card starts nothing either, and cancels it as everywhere", async () => {
    const { plan, card } = await waitingPlan(w, { requesterId: asker.id });
    const [body] = w.discord.postsIn(w.channels.general.id).slice(-1);
    const row = raw(w.discord.botId, "", { id: card.id, components: body.components, embeds: body.embeds });
    set({ noFollowUpChannelIds: [w.channels.general.id] });
    await say(asker, "make it 2 hours", { to: row });
    expect([started(), w.discord.postsIn(w.channels.general.id)]).toEqual([null, []]);
    await say(asker, "cancel", { to: row });
    expect((await w.store.plans.get(w.guild.id, plan.id))!.status).toBe("cancelled");
  });

  it("'stop' to a turn that runs is heard there, also while nobody can read what is set", async () => {
    vi.spyOn(logger, "warn").mockImplementation(() => undefined);
    const answer = zaruSaid("Friday at nine.", { answers: asker });
    set({ noFollowUpChannelIds: [w.channels.general.id] });
    await say(asker, "stop", { to: answer });
    expect(started()).toBeNull();
    ai.running.mockReturnValue(true);
    await say(asker, "stop", { to: answer });
    expect(started()).toBe("reply: stop");
    w.db.failing.on = true;
    forgetGovernance(w.client, w.guild.id);
    await say(asker, "stop", { to: answer });
    expect(started()).toBe("reply: stop");
    ai.running.mockReturnValue(false);
  });

  it("stays quiet too while nobody can read what is set", async () => {
    vi.spyOn(logger, "warn").mockImplementation(() => undefined);
    const answer = zaruSaid("Friday at nine.", { answers: asker });
    w.db.failing.on = true;
    await say(asker, "and where?", { to: answer });
    expect(started()).toBeNull();
  });
});
