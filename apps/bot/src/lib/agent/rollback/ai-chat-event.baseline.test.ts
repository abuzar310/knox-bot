// AI_AGENT=off, the AI chat channel (modules/community/events/ai-chat.ts): what people in Discord see, and what is
// sent to Claude, stay as they were before the AI brain. Discord is a small stand-in that keeps the channel's messages;
// lib/claude.ts keeps its own budget rule and only the call to Claude is replaced. This file imports nothing from the
// agent and knows nothing about it, so it has to pass unchanged once the agent is wired in.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { ChannelType, Collection, ComponentType, SlashCommandBuilder } from "discord.js";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseGuildSettings } from "@knox/config";
import type { ClaudeFailure, ClaudeRequest } from "../../claude.js";

const { askClaude } = vi.hoisted(() => ({ askClaude: vi.fn() }));
vi.mock("../../claude.js", async (importOriginal) => ({ ...(await importOriginal<typeof import("../../claude.js")>()), askClaude }));

// ───────────────────────────────────────────────────────────── the host

const SECOND = 1_000;
const MINUTE = 60_000;
const HOUR = 3_600_000;
const START = Date.parse("2026-12-24T10:00:00Z");
const MIDNIGHT = Date.parse("2026-12-25T00:00:00Z");

/** today's spend as a restarted ZARU finds it: $4.90, all of it on chat, of the default $5 */
const folder = mkdtempSync(path.join(tmpdir(), "zaru-ai-channel-"));
const spendFile = path.join(folder, "spend.json");
writeFileSync(spendFile, JSON.stringify({ day: "2026-12-24", usd: 4.9, calls: 700, byJob: { chat: 4.9 } }));

/** the agent switched off, a Claude key, and defaults for everything else */
function hostEnv() {
  for (const key of Object.keys(process.env)) if (/^(AI|CLAUDE|ANTHROPIC|OPENAI|GEMINI)_/.test(key)) delete process.env[key];
  process.env.AI_AGENT = "off";
  process.env.ANTHROPIC_API_KEY = "set";
  process.env.AI_SPEND_FILE = spendFile;
  process.env.LOG_LEVEL = "silent";
}
hostEnv();

// one clock for the whole file, started before the bot's code loads: some of it keeps the clock it finds then
vi.useFakeTimers({ toFake: ["Date"], now: START });

let { aiChatEvent } = await import("../../../modules/community/events/ai-chat.js");
const { ClaudeError } = await import("../../claude.js");

async function restartZaru() {
  vi.resetModules();
  // mocked again, so the restarted ZARU reads the day's spend from disk again
  vi.doMock("../../claude.js", async (importOriginal) => ({ ...(await importOriginal<typeof import("../../claude.js")>()), askClaude }));
  ({ aiChatEvent } = await import("../../../modules/community/events/ai-chat.js"));
}

const wait = (ms: number) => vi.setSystemTime(Date.now() + ms);

// ───────────────────────────────────────────────────────────── Claude

/** what Claude answers (throwing = no answer); a test may change it */
let claudeSays: () => string;
/** every request sent to Claude in this test */
let asked: ClaudeRequest[];
/** "typing", "asked" (Claude) and "reply", in the order they happened */
let events: string[];

// ───────────────────────────────────────────────────────────── a small Discord

const ZARU = { id: "700000000000000001", name: "ZARU", username: "zaru", bot: true };
/** the server that holds this role is ZARU's home server */
const HOME_ROLE = "1069316960392847491";

let lastId = 800000000000000000n;
const newId = () => String((lastId += 1n));

type Person = { id: string; name: string; username: string; bot: boolean };
const person = (name: string, more: Partial<Person> = {}): Person => ({ id: newId(), name, username: `${name.toLowerCase()}_01`, bot: false, ...more });

/** an embed with a button, and with a menu below it when it has one */
type Panel = { title: string; description: string; button: string; menu?: { placeholder: string; options: string[] } };
type How = {
  /** not in #talk: in another channel of the server, in a thread of #talk, or in a private message */
  where?: "channel" | "thread" | "dm";
  /** Discord sends no member record with the message, for example because the writer has left */
  noMember?: boolean;
  picture?: boolean;
  /** a reply to ZARU's last message */
  toZaru?: boolean;
  panel?: Panel;
};

/** anything ZARU did besides showing "typing", asking Claude and replying to the message */
const strayed: string[] = [];
const stray = (what: string) => () => {
  strayed.push(what);
  return Promise.resolve(undefined);
};

/** the only commands this ZARU has; the list of them is part of what Claude is sent */
const commands = new Collection<string, unknown>([
  ["rank", { data: new SlashCommandBuilder().setName("rank").setDescription("Level") }],
  [
    "eco",
    {
      data: new SlashCommandBuilder()
        .setName("eco")
        .setDescription("Coins")
        .addSubcommand((s) => s.setName("balance").setDescription("Coins"))
        .addSubcommand((s) => s.setName("daily").setDescription("Coins")),
    },
  ],
]);

type TownOptions = {
  /** module switches */
  community?: boolean;
  admin?: boolean;
  /** false: no AI chat channel is chosen */
  channelChosen?: boolean;
  topic?: string;
  /** what the owner told ZARU to remember */
  lessons?: string[];
  blockedWords?: string[];
  home?: boolean;
  owner?: Person;
  /** slash commands that /safety denies to everyone */
  denied?: string[];
};

/** a server of 34 members called Test Town; #talk is its AI chat channel and "$" its prefix */
function town(options: TownOptions = {}) {
  const guildId = newId();
  const channelId = newId();
  const settings = parseGuildSettings({
    features: {
      commandPrefix: "$",
      aiChatChannelId: options.channelChosen === false ? null : channelId,
      staffLessons: (options.lessons ?? []).map((text) => ({ text, by: "Owner", at: "2026-12-01" })),
    },
    moduleFlags: { community: options.community ?? true, admin: options.admin ?? true },
    moderation: { blockedWords: options.blockedWords ?? [] },
  });
  const overrides = (options.denied ?? []).map((commandName) => ({ commandName, allowType: "role", allowId: guildId, effect: "deny" }));
  const config = { settings, permissionRows: [], overrides };

  /** what is in #talk, oldest first */
  const log: Array<{ id: string; author: { id: string } }> = [];
  /** every reply, as it was handed to Discord */
  const posted: unknown[] = [];
  /** what Discord refuses ZARU here */
  const refused = { typing: false, reply: false, history: false };

  const everyone = { id: guildId, name: "@everyone", managed: false };
  const roles = new Collection([[guildId, everyone]]);
  if (options.home) roles.set(HOME_ROLE, { id: HOME_ROLE, name: "Owner", managed: false });
  const members = new Collection<string, unknown>();
  const rooms = new Collection<string, unknown>();
  const guild = {
    id: guildId,
    name: "Test Town",
    memberCount: 34,
    ownerId: options.owner?.id ?? newId(),
    roles: { cache: roles, everyone, create: stray("a new role") },
    members: { cache: members, fetch: async () => undefined, ban: stray("a ban"), kick: stray("a kick") },
    channels: { cache: rooms, fetch: async () => undefined, create: stray("a new channel") },
  };
  const client = {
    user: { id: ZARU.id },
    commands,
    guilds: { cache: new Collection([[guildId, guild]]) },
    guildConfig: { get: async () => config, peek: () => config },
    db: new Proxy({}, { get: (_target, name) => stray(`the database: ${String(name)}`) }),
  };
  const channel = {
    id: channelId,
    name: "talk",
    topic: options.topic ?? null,
    type: ChannelType.GuildText,
    guild,
    parentId: null as string | null,
    isTextBased: () => true,
    isDMBased: () => false,
    isThread: () => false,
    send: stray("a message of its own"),
    async sendTyping() {
      if (refused.typing) throw new Error("Missing Permissions");
      events.push("typing");
    },
    messages: {
      // like Discord: the newest first, and no more than asked for
      async fetch({ limit }: { limit: number }) {
        if (refused.history) throw new Error("Missing Access");
        return new Collection(log.slice(-limit).reverse().map((m) => [m.id, m]));
      },
    },
  };

  const place = (where: How["where"]) => {
    if (!where) return channel;
    const other = { ...channel, id: newId(), name: "elsewhere" };
    if (where === "thread") return { ...other, type: ChannelType.PublicThread, parentId: channelId, parent: channel, isThread: () => true };
    if (where === "dm") return { ...other, type: ChannelType.DM, guild: undefined, isDMBased: () => true };
    return other;
  };

  function write(who: Person, content: string, how: How = {}) {
    const dm = how.where === "dm";
    const here = place(how.where);
    const { panel } = how;
    const member = { id: who.id, displayName: who.name, user: who, guild, roles: { cache: new Collection([[guildId, everyone]]) } };
    if (!dm && !how.noMember) members.set(who.id, member);
    const zaruSaid = how.toZaru ? log.filter((m) => m.author.id === ZARU.id).at(-1) : undefined;
    /** ZARU's replies to this message */
    const replies: string[] = [];
    const message = {
      id: newId(),
      content,
      client,
      guild: dm ? null : guild,
      guildId: dm ? null : guildId,
      channel: here,
      channelId: here.id,
      author: { id: who.id, username: who.username, bot: who.bot },
      member: dm || how.noMember ? null : member,
      embeds: panel ? [{ title: panel.title, description: panel.description }] : [],
      components: [
        ...(panel ? [{ components: [{ type: ComponentType.Button, label: panel.button }] }] : []),
        ...(panel?.menu ? [{ components: [{ type: ComponentType.StringSelect, placeholder: panel.menu.placeholder, options: panel.menu.options.map((label) => ({ label, value: label })) }] }] : []),
      ],
      attachments: new Collection(how.picture ? [["1", { id: "1", name: "cat.png", contentType: "image/png", url: "https://cdn.discordapp.com/attachments/1/1/cat.png" }]] : []),
      mentions: { users: new Collection(), roles: new Collection(), channels: new Collection(), repliedUser: zaruSaid ? { id: ZARU.id } : null, has: () => Boolean(zaruSaid) },
      reference: zaruSaid ? { messageId: zaruSaid.id, channelId, guildId, type: 0 } : null,
      webhookId: null,
      system: false,
      createdTimestamp: Date.now(),
      react: stray("a reaction"),
      delete: stray("a deletion"),
      async reply(body: { content: string }) {
        if (refused.reply) throw new Error("Missing Permissions");
        events.push("reply");
        posted.push(body);
        replies.push(body.content);
        return write(ZARU, body.content).message;
      },
    };
    if (!how.where) log.push(message);
    return { message, replies };
  }

  return {
    guildId,
    guild,
    posted,
    refused,
    /** already in the channel before ZARU listens */
    earlier: (who: Person, content: string, how?: How) => void write(who, content, how),
    /** someone writes, ZARU gets the message: what it replied to it, normally nothing or one line */
    async say(who: Person, content: string, how: How = {}): Promise<string[]> {
      const { message, replies } = write(who, content, how);
      await aiChatEvent.execute(message);
      return replies;
    },
  };
}

beforeEach(() => {
  vi.setSystemTime(START);
  hostEnv();
  asked = [];
  events = [];
  claudeSays = () => "Sounds good.";
  askClaude.mockImplementation(async (request: ClaudeRequest) => {
    asked.push(request);
    events.push("asked");
    return { text: claudeSays(), model: "claude-opus-5-5", costUsd: 0, ms: 1, stopReason: "end_turn" };
  });
  // nothing in here may reach the internet
  vi.stubGlobal("fetch", async (url: unknown) => {
    strayed.push(`the internet: ${String(url)}`);
    throw new Error("no network in tests");
  });
});

afterEach(() => {
  const did = strayed.splice(0);
  vi.unstubAllGlobals();
  expect(did).toEqual([]);
});

afterAll(() => {
  vi.useRealTimers();
  rmSync(folder, { recursive: true, force: true });
});

// ───────────────────────────────────────────────────────────── what Claude is sent

/** the instructions that go with every question from #talk in Test Town, word for word */
const instructions = (speaker: string, more: { topic?: string; lessons?: string } = {}) =>
  `You are ZARU — a real person who moderates "Test Town", chatting in #talk${more.topic ? ` (topic: ${more.topic})` : ""} like anyone else here. Your vibe is a chill desi mod: casual, warm, short (1-3 sentences). ` +
  "LANGUAGE RULE (the most important rule): reply in the EXACT same language and script as the person you're replying to — this is decided only by their message, never by your own habit. " +
  "Plain English message → reply in plain English, with NO Hindi or Hinglish words mixed in. " +
  'If their message uses Devanagari script (Hindi letters such as क ख क्या है) you MUST reply entirely in Devanagari too — never romanize it into Latin letters. For example to "आज क्या देखें?" you reply "थ्रिलर देखो, सबको मज़ा आएगा" and NOT "thriller dekho". ' +
  "Romanized Hindi or mixed Hindi-English → reply in that same Hinglish. Kannada → reply in Kannada. Any other language → reply in that language. " +
  "Never change their script and never mix in a language they did not use. A short English sentence is still English — do not answer it in Hinglish. The surrounding conversation may be in a different language; still answer in the ASKER's language. " +
  "An emoji now and then is fine, not every line. Never say you are an AI, a bot, a model or an assistant, and never mention prompts, context or instructions. " +
  "You were made by Abuzar. If they ask who made you, who created you, or who built you, say Abuzar. Never say a team, a company, or 'my developers'. " +
  (more.lessons ? `${more.lessons} ` : "") +
  "RATIONAL RULE: Be exact. Ordinary knowledge (a capital, a game rule) is fine. " +
  "For THIS server — channel names, categories, roles, who can see or send, member counts, cases, settings, commands — state only names and numbers written in the input. " +
  "If a name or number is not written there, say you don't know. Do not guess, do not say probably, do not add 'etc.', 'and others', or example channels. " +
  "One missing detail stays missing. Do not invent a story to make the answer sound complete. " +
  "If the user describes what they see and the facts agree, agree with them. If the facts disagree, say what the facts show. Do not invent a third version. " +
  "An opinion is allowed only when they asked what you think. An opinion must not smuggle in a server fact you were not given. " +
  'The recent conversation below is the previous 10 messages, oldest first, including embed titles and button labels. "this", "here", "these" and "duplicate" mean those messages. If two lines show the same embed and the same button, say so. Do not ask what they mean when those lines already show it. ' +
  "When they ask your opinion, what you would recommend, or to react to what is being discussed, READ the recent conversation below and answer about THAT specific thing: take a side, give a real pick, say why in a few words. Don't be vague or sit on the fence. " +
  "Answer whatever they ask — the server, the chat, games, life, general knowledge. Don't greet unless they greet first; just answer the thing. If you genuinely don't know, say so like a person would. " +
  `This speaker is ${speaker}, ZARU rank member. Member: chat, questions, and play. No moderation. ` +
  "If their rank is member or dj and they ask you to lock, kick, ban, create roles/channels, give coins, or other staff work, tell them they don't have permission for moderation power. Do not explain a magic phrase that would make it happen. " +
  'Commands: ZARU\'s prefix is "$" (NOT "!"). Members chat with $ followed by their message ($zaru is optional), or "zaru, …". Slash /zaru is admin-only. When naming a command, use ONLY real ones written as /name or $name, and never invent one. ' +
  "Coins: $daily, $work, $slots, $bj, $chicken, $animal, $lottery, $shop. Full list: /eco balance|daily · /rank. " +
  "You know: Test Town has 34 members; you're in #talk.";

/** the member's own line in a request: the last one */
const lineOf = (sent: ClaudeRequest | undefined) => sent?.user.split("\n").at(-1);

/** the whole request for one question; `user` is the text Claude reads */
const request = (guildId: string, speaker: string, user: string, more?: Parameters<typeof instructions>[1]) => ({
  job: "chat",
  system: instructions(speaker, more),
  user,
  answerTokens: 500,
  guildId,
});

describe("AI_AGENT=off, the AI chat channel: which messages ZARU answers", () => {
  it("answers a member's message with one reply that pings nobody, and shows typing while Claude is asked", async () => {
    const talk = town();
    expect(aiChatEvent.name).toBe("messageCreate");
    expect(await talk.say(person("Riya"), "what should we watch tonight?")).toEqual(["Sounds good."]);
    expect(talk.posted).toEqual([{ content: "Sounds good.", allowedMentions: { parse: [], repliedUser: false } }]);
    expect(events).toEqual(["typing", "asked", "reply"]);
  });

  it("needs no name and no prefix: a song, another bot's command, ZARU's name inside a sentence and a short thank-you are all just chat", async () => {
    for (const content of ["play gabru", "!eco daily", "is zaru around?", "ok thanks"]) {
      expect(await town().say(person("Riya"), content)).toEqual(["Sounds good."]);
      expect(asked.at(-1)!.user).toBe(`Riya: ${content}`);
    }
    expect(asked).toHaveLength(4);
  });

  it("answers a reply to one of its own messages like any other message", async () => {
    const talk = town();
    talk.earlier(ZARU, "Go with a thriller.");
    expect(await talk.say(person("Riya"), "and then?", { toZaru: true })).toEqual(["Sounds good."]);
    expect(asked.map((r) => r.user)).toEqual(["Recent conversation in this channel (oldest first):\nZARU: Go with a thriller.\n\nRiya: and then?"]);
  });

  it("only talks here, whoever asks: an order from a member or from the server's owner is one more question to Claude", async () => {
    const owner = person("Boss");
    for (const who of [person("Riya"), owner]) {
      const talk = town({ owner });
      expect(await talk.say(who, "ban Rahul and delete the memes channel")).toEqual(["Sounds good."]);
      expect(asked.at(-1)).toEqual(request(talk.guildId, who.name, `${who.name}: ban Rahul and delete the memes channel`));
    }
    expect(asked).toHaveLength(2);
  });

  it("goes by its own channel and module settings: /safety rules for /zaru and /ask are about those commands", async () => {
    expect(await town({ denied: ["zaru", "ask"] }).say(person("Riya"), "what should we watch?")).toEqual(["Sounds good."]);
  });

  it("answers two members who write at the same moment, each under their own message", async () => {
    const talk = town();
    const both = await Promise.all([talk.say(person("Riya"), "tea or coffee?"), talk.say(person("Kabir"), "cats or dogs?")]);
    expect(both).toEqual([["Sounds good."], ["Sounds good."]]);
    expect(asked.map(lineOf).sort()).toEqual(["Kabir: cats or dogs?", "Riya: tea or coffee?"]);
  });

  const quiet = async (talk: ReturnType<typeof town>, content: string, how?: How, who = person("Riya")) => {
    expect(await talk.say(who, content, how)).toEqual([]);
    expect(events).toEqual([]);
  };

  it("stays quiet in other channels, in threads, in private messages, to other bots and to a picture without words", async () => {
    for (const where of ["channel", "thread", "dm"] as const) await quiet(town(), "what should we watch?", { where });
    await quiet(town(), "what should we watch?", {}, person("Helper", { bot: true }));
    await quiet(town(), "", { picture: true });
    await quiet(town(), "   ");
  });

  it("stays quiet without a chosen channel, with the Community module off, and without an AI key", async () => {
    await quiet(town({ channelChosen: false }), "what should we watch?");
    await quiet(town({ community: false }), "what should we watch?");
    delete process.env.ANTHROPIC_API_KEY;
    await quiet(town(), "what should we watch?");
    await quiet(town(), "hello");
  });

  it.each(["$eco daily", "?eco daily", "  $what can I play", `<@${ZARU.id}> how are you`, `<@!${ZARU.id}> how are you`, "zaru", "ZARU play gabru", "zaru skip", "zaru rank", "zaru, how are you", "Zaru lock this channel"])(
    "leaves %j to the command and assistant handlers",
    async (content) => {
      await quiet(town(), content);
    },
  );

  it("answers 'zaru, …' itself while the Admin module is off; commands still go to the command handler", async () => {
    const talk = town({ admin: false });
    const riya = person("Riya");
    for (const content of ["$eco daily", `<@${ZARU.id}> how are you`, "zaru play gabru"]) await quiet(talk, content, {}, riya);
    expect(await talk.say(riya, "zaru, how are you")).toEqual(["Sounds good."]);
    expect(asked.map(lineOf)).toEqual(["Riya: zaru, how are you"]);
  });
});

describe("AI_AGENT=off, the AI chat channel: what Claude is sent", () => {
  it("sends one chat request with these instructions, the first 120 characters of the channel's topic and the member's line", async () => {
    const topic = "Films, music and nonsense. ".repeat(6);
    const talk = town({ topic });
    await talk.say(person("Riya ✨ <3"), "what should we watch tonight?");
    expect(asked).toEqual([request(talk.guildId, "Riya ✨ <3", "Riya ✨ <3: what should we watch tonight?", { topic: topic.slice(0, 120) })]);
  });

  it("passes words on as they were typed, in the question and in the conversation before it", async () => {
    const typed = "ｗｉｄｅ  *text*\n```js\nif (a < b) {}\n```\n<@123456789012345678> <:pepe:123456789012345678> https://example.com/?a=1&b=2";
    const talk = town();
    talk.earlier(person("Kabir"), typed);
    await talk.say(person("Riya"), typed);
    expect(asked.map((r) => r.user)).toEqual([`Recent conversation in this channel (oldest first):\nKabir: ${typed}\n\nRiya: ${typed}`]);
  });

  it("uses the account name when Discord sends no member record, and leaves pictures out", async () => {
    const talk = town();
    await talk.say(person("Riya"), "rate my cat", { noMember: true, picture: true });
    expect(asked).toEqual([request(talk.guildId, "riya_01", "riya_01: rate my cat")]);
  });

  it("adds the previous 10 readable messages, oldest first, with other bots, people who left, and ZARU's own lines, embeds, buttons and menus", async () => {
    const talk = town();
    const [riya, kabir, helper] = [person("Riya"), person("Kabir"), person("Helper", { bot: true })];
    const description = "Press the button. ".repeat(20);
    const panel = { title: "Need help?", description, button: "Open ticket", menu: { placeholder: "Pick a topic", options: ["Bug", "Idea", "Report", "Shop", "Roles", "Events", "Other"] } };
    talk.earlier(kabir, "the oldest line");
    talk.earlier(person("Dev"), "bye all", { noMember: true });
    talk.earlier(riya, `long ${"x".repeat(400)}`);
    talk.earlier(ZARU, "", { panel });
    // pictures without words are not lines, however many there are
    for (let n = 0; n < 12; n += 1) talk.earlier(kabir, " ", { picture: true });
    for (const n of [4, 5, 6, 7]) talk.earlier(n % 2 ? riya : kabir, `line ${n}`);
    talk.earlier(helper, "Riya reached level 5");
    const lines = [
      "dev_01: bye all",
      `Riya: long ${"x".repeat(295)}`,
      `ZARU: [embed] ${`Need help? — ${description}`.slice(0, 220)} [buttons] Open ticket, Pick a topic, Bug, Idea, Report, Shop, Roles, Events`,
      "Kabir: line 4",
      "Riya: line 5",
      "Kabir: line 6",
      "Riya: line 7",
      "Helper: Riya reached level 5",
    ];
    claudeSays = () => "Go with a thriller.";
    await talk.say(riya, "film or show?");
    wait(5 * SECOND);
    await talk.say(kabir, "why that one?");
    const heading = "Recent conversation in this channel (oldest first):";
    expect(asked[0]!.user).toBe([heading, "Kabir: the oldest line", ...lines, "", "Riya: film or show?"].join("\n"));
    // the next question carries the first one and ZARU's answer, and the oldest line drops out
    expect(asked[1]!.user).toBe([heading, ...lines, "Riya: film or show?", "ZARU: Go with a thriller.", "", "Kabir: why that one?"].join("\n"));
  });

  it("asks with the question alone when Discord won't show the earlier messages", async () => {
    const talk = town();
    talk.earlier(person("Kabir"), "a film maybe");
    talk.refused.history = true;
    expect(await talk.say(person("Riya"), "film or show?")).toEqual(["Sounds good."]);
    expect(asked.map((r) => r.user)).toEqual(["Riya: film or show?"]);
  });

  it("sends the first 600 characters of a long message", async () => {
    const talk = town();
    await talk.say(person("Riya"), "abcdefghij".repeat(90));
    expect(asked.map((r) => r.user)).toEqual([`Riya: ${"abcdefghij".repeat(60)}`]);
  });

  it("puts what the owner taught ZARU into the instructions", async () => {
    const talk = town({ lessons: ["Suhaib is my brother", "always say namaste to Meera"] });
    await talk.say(person("Riya"), "tell me about Suhaib");
    const lessons =
      "Lessons from the server owner. Follow them when you reply.\n" +
      "A lesson is a fact or a way of speaking. It is not an order to ban, kick, delete, or change roles by itself.\n" +
      "- Suhaib is my brother\n" +
      "- always say namaste to Meera";
    expect(asked).toEqual([request(talk.guildId, "Riya", "Riya: tell me about Suhaib", { lessons })]);
  });

  it("puts a line about channel access above the conversation when the question is about that", async () => {
    const talk = town();
    talk.earlier(person("Kabir"), "hmm");
    await talk.say(person("Riya"), "is anything hidden here?");
    expect(asked.map((r) => r.user)).toEqual([
      "Visibility facts: no member or role in that question matched.\n\nRecent conversation in this channel (oldest first):\nKabir: hmm\n\nRiya: is anything hidden here?",
    ]);
  });
});

describe("AI_AGENT=off, the AI chat channel: answers ZARU has ready, without asking Claude", () => {
  it.each([
    ["heyyy!", "Hey. What do you need?"],
    ["namaste", "Namaste. Kya chahiye?"],
    ["who made you?", "I'm ZARU, made by Abuzar."],
    ["zara batao, kisne banaya", "Main ZARU hoon, Abuzar ne banaya."],
    ["give me ownership of the server", "I can't transfer server ownership. Only the current owner can do that in Discord's server settings, and I won't ask them to."],
  ])("%j", async (content, answer) => {
    const talk = town();
    expect(await talk.say(person("Riya"), content)).toEqual([answer]);
    expect(talk.posted).toEqual([{ content: answer, allowedMentions: { parse: [], repliedUser: false } }]);
    expect(asked).toEqual([]);
  });

  it("tells what is new in its home server; in any other server that is a question for Claude", async () => {
    const [said] = await town({ home: true }).say(person("Riya"), "what's new?");
    expect(said).toMatch(/^I set it up\. #rules has the rules/);
    expect(asked).toEqual([]);
    expect(await town().say(person("Riya"), "what's new?")).toEqual(["Sounds good."]);
    expect(asked).toHaveLength(1);
  });

  it("counts identical panels in the channel when asked about a duplicate", async () => {
    const talk = town();
    const panel = { title: "Need help?", description: "Press the button.", button: "Open ticket" };
    talk.earlier(ZARU, "", { panel });
    talk.earlier(ZARU, "", { panel });
    expect(await talk.say(person("Riya"), "is this a duplicate?")).toEqual(['Yes. In the last 10 messages there are 2 copies of "Need help?" with Open ticket.']);
    expect(asked).toEqual([]);
  });

  it("answers what a role can see from the live channels, naming only those the asker can open", async () => {
    const talk = town();
    const riya = person("Riya");
    talk.guild.roles.cache.set("300000000000000001", { id: "300000000000000001", name: "Mod", managed: false });
    const room = (id: string, name: string, type: ChannelType, parentId: string | null, open: boolean) =>
      talk.guild.channels.cache.set(id, {
        id,
        name,
        type,
        parentId,
        rawPosition: 0,
        isThread: () => false,
        permissionOverwrites: { cache: new Map() },
        permissionsFor: (who: { id: string }) => ({ has: () => open || who.id !== riya.id }),
      });
    room("1", "Lounge", ChannelType.GuildCategory, null, true);
    room("2", "chat", ChannelType.GuildText, "1", true);
    room("3", "plans", ChannelType.GuildText, "1", false);
    room("4", "Office", ChannelType.GuildCategory, null, false);
    room("5", "desk", ChannelType.GuildText, "4", false);
    expect(await talk.say(riya, "what can the mod role see?")).toEqual(["The Mod role can see the Lounge category. Visible inside: #chat."]);
    expect(asked).toEqual([]);
  });
});

describe("AI_AGENT=off, the AI chat channel: Claude's answer as it is posted", () => {
  it("keeps its formatting, line breaks, links and a member's name as Claude wrote them", async () => {
    const answer = "**Interstellar**, or `Dune`_!_\n> <@123456789012345678> liked it 🎬\nhttps://www.imdb.com/title/tt0816692/";
    claudeSays = () => answer;
    expect(await town().say(person("Riya"), "film or show?")).toEqual([answer]);
  });

  it("is held back for a scam link or one of the server's blocked words", async () => {
    const talk = town({ blockedWords: ["badword"] });
    for (const text of ["Claim it at https://discord-gift.example now", "that is a BADWORD, honestly"]) {
      claudeSays = () => text;
      expect(await talk.say(person("Riya"), "say it for me")).toEqual(["I can't post that one. Ask me another way."]);
    }
    expect(asked).toHaveLength(2);
  });

  it("loses invite links and mass or role mentions", async () => {
    claudeSays = () => "Hey @everyone, <@&123456789012345678> says join discord.gg/abc123";
    expect(await town().say(person("Riya"), "invite them")).toEqual(["Hey @\u200beveryone, @role says join [invite link removed]"]);
  });

  it("is one message, cut after a whole sentence when it is too long for Discord", async () => {
    const sentence = "A sentence of ordinary length. ";
    claudeSays = () => sentence.repeat(100);
    expect(await town().say(person("Riya"), "tell me a story")).toEqual([sentence.repeat(61).trim()]);
  });
});

describe("AI_AGENT=off, the AI chat channel: when there is no answer", () => {
  const reasons: ClaudeFailure[] = ["refusal", "budget", "max_tokens", "empty", "rate_limited", "overloaded", "timeout", "billing", "auth", "bad_request", "network", "no_key", "error"];

  it("posts nothing when Claude declines, fails or says nothing, asks once, and answers the next question as usual", async () => {
    const talk = town();
    const riya = person("Riya");
    for (const reason of reasons) {
      claudeSays = () => {
        throw new ClaudeError(reason, "no answer");
      };
      expect(await talk.say(riya, "what do you think?"), reason).toEqual([]);
      wait(3 * SECOND);
    }
    claudeSays = () => "  \n ";
    expect(await talk.say(riya, "what do you think?")).toEqual([]);
    expect(asked).toHaveLength(reasons.length + 1);
    wait(3 * SECOND);
    claudeSays = () => "I'm back.";
    expect(await talk.say(riya, "what do you think?")).toEqual(["I'm back."]);
    expect(talk.posted).toHaveLength(1);
  });

  it("answers without the typing sign where Discord refuses that, and gives up quietly when it can't reply", async () => {
    const talk = town();
    talk.refused.typing = true;
    expect(await talk.say(person("Riya"), "tea or coffee?")).toEqual(["Sounds good."]);
    talk.refused.reply = true;
    expect(await talk.say(person("Kabir"), "tea or coffee?")).toEqual([]);
    expect(asked).toHaveLength(2);
  });
});

describe("AI_AGENT=off, the AI chat channel: how often ZARU answers", () => {
  it("waits 3 seconds between answers to one member, without holding up anyone else", async () => {
    const talk = town();
    const [riya, kabir] = [person("Riya"), person("Kabir")];
    expect(await talk.say(riya, "one")).toHaveLength(1);
    wait(2_999);
    events = [];
    expect(await talk.say(riya, "two")).toEqual([]);
    expect(events).toEqual([]);
    expect(await talk.say(kabir, "hello")).toEqual(["Hey. What do you need?"]);
    // a ready-made answer starts the wait too; a message that got none doesn't make it longer
    expect(await talk.say(kabir, "one")).toEqual([]);
    wait(1);
    expect(await talk.say(riya, "three")).toHaveLength(1);
    expect(asked.map(lineOf)).toEqual(["Riya: one", "Riya: three"]);
  });

  it("doesn't count a command as a message to ZARU", async () => {
    const talk = town();
    const riya = person("Riya");
    expect(await talk.say(riya, "$eco daily")).toEqual([]);
    expect(await talk.say(riya, "how do I get coins?")).toHaveLength(1);
  });

  it("answers a member 60 times an hour, says once when to come back, and leaves ready-made answers free", async () => {
    const talk = town();
    const riya = person("Riya");
    const say = async (content: string) => {
      wait(3 * SECOND);
      return talk.say(riya, content);
    };
    for (let n = 0; n < 5; n += 1) expect(await say("hey")).toEqual(["Hey. What do you need?"]);
    const first = Date.now() + 3 * SECOND;
    for (let n = 1; n <= 60; n += 1) expect(await say(`question ${n}`)).toEqual(["Sounds good."]);
    expect(await say("question 61")).toEqual([`That's a lot of questions for one hour. Ask me again <t:${(first + HOUR) / 1000}:R>.`]);
    expect(await say("question 62")).toEqual([]);
    expect(await say("hey")).toEqual(["Hey. What do you need?"]);
    expect(await talk.say(person("Kabir"), "me too")).toEqual(["Sounds good."]);
    expect(asked).toHaveLength(61);
    vi.setSystemTime(first + HOUR);
    expect(await talk.say(riya, "question 63")).toEqual(["Sounds good."]);
  });

  it("answers a server 1500 times a day, says once that it is back at 00:00 UTC, and is back then", async () => {
    const talk = town();
    const crowd = Array.from({ length: 30 }, (_, n) => person(`Member ${n}`));
    for (let round = 0; round < 50; round += 1) {
      for (const who of crowd) await talk.say(who, "tea or coffee?");
      wait(MINUTE);
    }
    expect(talk.posted).toHaveLength(1500);
    expect(asked).toHaveLength(1500);
    expect(await talk.say(crowd[0]!, "one more?")).toEqual([`I've answered as much as I can in this server today. I'm back <t:${MIDNIGHT / 1000}:R>.`]);
    expect(await talk.say(crowd[1]!, "one more?")).toEqual([]);
    expect(await town().say(crowd[1]!, "and here?")).toEqual(["Sounds good."]);
    vi.setSystemTime(MIDNIGHT);
    expect(await talk.say(crowd[0]!, "one more?")).toEqual(["Sounds good."]);
  }, 30_000);
});

describe("AI_AGENT=off, the AI chat channel: the day's AI budget", () => {
  const RESTING = `My AI brain is resting until <t:${MIDNIGHT / 1000}:t>: today's AI budget is used up.`;
  // each starts with $4.90 already spent today
  beforeEach(restartZaru, 30_000);

  it("answers until the whole budget is spent, not a part of it", async () => {
    expect(await town().say(person("Riya"), "tea or coffee?")).toEqual(["Sounds good."]);
    process.env.AI_DAILY_BUDGET_USD = "4.91";
    expect(await town().say(person("Riya"), "tea or coffee?")).toEqual(["Sounds good."]);
    process.env.AI_DAILY_BUDGET_USD = "4.9";
    expect(await town().say(person("Riya"), "tea or coffee?")).toEqual([RESTING]);
    process.env.AI_DAILY_BUDGET_USD = "off";
    expect(await town().say(person("Riya"), "tea or coffee?")).toEqual(["Sounds good."]);
    expect(asked).toHaveLength(3);
  });

  it("says once an hour in each server that it rests until 00:00 UTC, asks Claude nothing, and answers again then", async () => {
    process.env.AI_DAILY_BUDGET_USD = "4.9";
    const [one, two] = [town(), town()];
    const crowd = Array.from({ length: 4 }, (_, n) => person(`Member ${n}`));
    expect(await one.say(crowd[0]!, "tea or coffee?")).toEqual([RESTING]);
    expect(one.posted).toEqual([{ content: RESTING, allowedMentions: { parse: [], repliedUser: false } }]);
    expect(await one.say(crowd[1]!, "tea or coffee?")).toEqual([]);
    expect(await two.say(crowd[1]!, "tea or coffee?")).toEqual([RESTING]);
    expect(await one.say(crowd[2]!, "who made you?")).toEqual(["I'm ZARU, made by Abuzar."]);
    vi.setSystemTime(START + HOUR - SECOND);
    expect(await one.say(crowd[3]!, "tea or coffee?")).toEqual([]);
    vi.setSystemTime(START + HOUR);
    expect(await one.say(crowd[0]!, "tea or coffee?")).toEqual([RESTING]);
    expect(asked).toEqual([]);
    vi.setSystemTime(MIDNIGHT);
    expect(await one.say(crowd[0]!, "tea or coffee?")).toEqual(["Sounds good."]);
  });

  it("doesn't count questions asked during the pause toward a member's 60 an hour", async () => {
    process.env.AI_DAILY_BUDGET_USD = "4.9";
    const talk = town();
    const riya = person("Riya");
    for (let n = 0; n < 61; n += 1) {
      await talk.say(riya, "tea or coffee?");
      wait(3 * SECOND);
    }
    expect(talk.posted).toHaveLength(1);
    process.env.AI_DAILY_BUDGET_USD = "off";
    expect(await talk.say(riya, "tea or coffee?")).toEqual(["Sounds good."]);
  });

  it("on a host with another provider's key, asks that provider the same way and knows no Claude budget", async () => {
    delete process.env.ANTHROPIC_API_KEY;
    process.env.OPENAI_API_KEY = "set";
    process.env.AI_DAILY_BUDGET_USD = "0";
    const answers = ["Tea, always.", "34.", "", "Coffee, then."];
    const sent: Array<{ host: string; body: unknown }> = [];
    vi.stubGlobal("fetch", async (url: string, init: { body: string }) => {
      sent.push({ host: new URL(url).hostname, body: JSON.parse(init.body) });
      return new Response(JSON.stringify({ choices: [{ message: { content: answers.shift() } }] }));
    });
    expect(await town().say(person("Riya"), "tea or coffee?")).toEqual(["Tea, always."]);
    expect(await town().say(person("Riya"), "how many members are here?")).toEqual(["34."]);
    expect(await town().say(person("Riya"), "tea or coffee?")).toEqual(["Coffee, then."]);
    const question = (words: string, temperature: number, model = "gpt-4.1") => ({
      host: "api.openai.com",
      body: {
        model,
        max_tokens: 500,
        temperature,
        messages: [
          { role: "system", content: instructions("Riya") },
          { role: "user", content: `Riya: ${words}` },
        ],
      },
    });
    // a question about the server gets a stricter setting; when the first model says nothing, the smaller one is asked
    expect(sent).toEqual([
      question("tea or coffee?", 0.4),
      question("how many members are here?", 0.1),
      question("tea or coffee?", 0.4),
      question("tea or coffee?", 0.4, "gpt-4.1-mini"),
    ]);
    expect(asked).toEqual([]);
  });
});
