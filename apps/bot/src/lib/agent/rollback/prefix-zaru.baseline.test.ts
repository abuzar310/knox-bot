// What people get with AI_AGENT=off when they talk to ZARU with the prefix, an @mention or its name: which messages it
// answers, who gets the chat and who gets the planner, every word it posts back, and what is sent to Claude. The
// messages go through the bot's own MessageCreate handlers, and only the call to Claude is replaced, so this file
// holds for whatever sits behind those handlers. Entry point: lib/prefix-zaru.ts (reached from lib/prefix-message.ts
// and modules/admin/events/assistant.ts).
import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChannelType, Collection, Events, PermissionFlagsBits as P, PermissionsBitField, SlashCommandBuilder } from "discord.js";
import { guildSettingsSchema, type GuildSettings } from "@knox/config";
import type { KnoxRank } from "@knox/shared";
import type { KnoxClient } from "../../../client.js";
import type { ClaudeAnswer, ClaudeRequest } from "../../claude.js";

const claude = vi.hoisted(() => {
  process.env.AI_AGENT = "off";
  process.env.LOG_LEVEL = "silent";
  for (const key of ["OPENAI_API_KEY", "GEMINI_API_KEY", "AI_PROVIDER"]) delete process.env[key];
  // only its presence matters: it makes Claude the provider, and no request leaves this file
  process.env.ANTHROPIC_API_KEY = "test";
  const network = vi.fn(async () => {
    throw new Error("no network in this test");
  });
  vi.stubGlobal("fetch", network);
  return { ask: vi.fn<(req: ClaudeRequest) => Promise<ClaudeAnswer>>(), pausedUntil: vi.fn<(job: string) => number | null>(), network };
});

vi.mock("../../claude.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../claude.js")>()),
  askClaude: claude.ask,
  claudePausedUntil: claude.pausedUntil,
}));

const { ClaudeError } = await import("../../claude.js");
const { clearAgentRuntimeForTests, setAgentRuntime } = await import("../runtime.js");
const { catchUpRecentPrefix, noteLiveMessage } = await import("../../prefix-message.js");
const { stampStandIn } = await import("../../../config/settings-origin.js");
const { handleAssistantButton } = await import("../../../interactions/assistant-buttons.js");
const { default: adminModule } = await import("../../../modules/admin/index.js");
const { prefixMessageEvent } = await import("../../../modules/core/events/prefix.js");
const { aiChatEvent } = await import("../../../modules/community/events/ai-chat.js");

// ---------------------------------------------------------------- Claude

const answers = (text: string) => claude.ask.mockImplementation(async () => ({ text, model: "claude-test", costUsd: 0, ms: 1, stopReason: "end_turn" }));
type Step = { type: string; args: Record<string, unknown> };
/** the planner's answer: a sentence, and the steps it wants to take */
const plans = (reply: string, actions: Step[] = []) => answers(JSON.stringify({ reply, actions }));
/** every question Claude was asked, in order */
const asked = () => claude.ask.mock.calls.map(([req]) => req);
const digest = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 16);

beforeEach(() => {
  claude.ask.mockReset();
  claude.pausedUntil.mockReset().mockReturnValue(null);
  answers("Sure thing.");
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  clearAgentRuntimeForTests();
  expect(claude.network).not.toHaveBeenCalled();
});

// ---------------------------------------------------------------- a small Discord server

const DISCORD_EPOCH = 1420070400000;
let made = 0;
/** a new Discord id made now; new ids in every test keep cooldowns and hourly counts apart */
const newId = () => String((BigInt(Date.now() - DISCORD_EPOCH) << 22n) + BigInt((made += 1)));

const BOT_ID = "1400000000000000001";
const ZARU = `<@${BOT_ID}>`;
const quiet = { parse: [], repliedUser: false };
const noPing = { repliedUser: false };

/** what people see: replies, channel messages, private messages and reactions, as Discord gets them */
type Seen = { how: "reply" | "send" | "dm" | "react"; body: any };
const asSent = (body: unknown) => JSON.parse(JSON.stringify(typeof body === "string" ? { content: body } : body));

type FakeRole = { id: string; name: string; position: number; managed: boolean; members: Collection<string, unknown>; comparePositionTo(other: { position: number }): number };
type FakeMember = ReturnType<ReturnType<typeof discordServer>["join"]>;

const ping = { moduleId: "core", data: new SlashCommandBuilder().setName("ping").setDescription("Is ZARU awake"), execute: async (interaction: any) => interaction.reply("Pong") };
const warn = {
  moduleId: "moderation",
  requiredRank: "mod",
  data: new SlashCommandBuilder()
    .setName("warn")
    .setDescription("Warn a member")
    .addUserOption((o) => o.setName("user").setDescription("Member").setRequired(true))
    .addStringOption((o) => o.setName("reason").setDescription("Reason")),
  execute: vi.fn(),
};
const purge = {
  moduleId: "moderation",
  requiredRank: "mod",
  data: new SlashCommandBuilder()
    .setName("purge")
    .setDescription("Delete messages")
    .addIntegerOption((o) => o.setName("amount").setDescription("How many").setRequired(true)),
  execute: vi.fn(),
};
const COMMANDS = "/ping · /purge · /warn";

/** a database with nothing in it: every query answers an empty list */
const emptyDb: unknown = new Proxy(() => undefined, { get: (_target, key) => (key === "then" ? (done: (rows: unknown[]) => void) => done([]) : () => emptyDb) });

function discordServer(options: { prefix?: string; settings?: (settings: GuildSettings) => void } = {}) {
  const settings = guildSettingsSchema.parse({});
  settings.features.commandPrefix = options.prefix ?? "?";
  options.settings?.(settings);

  const guildId = newId();
  const seen: Seen[] = [];
  const typing = vi.fn(async () => undefined);
  const posts: any[] = [];
  const cached = { settings, permissionRows: [] as { rank: KnoxRank; roleId: string }[], overrides: [] as { commandName: string; allowType: "role" | "user"; allowId: string; effect: "allow" | "deny" }[], degraded: false };

  const addRole = (name: string, id = newId()): FakeRole => {
    const role: FakeRole = { id, name, position: roles.size, managed: false, members: new Collection(), comparePositionTo: (other) => role.position - other.position };
    roles.set(id, role);
    return role;
  };
  const roles = new Collection<string, FakeRole>();
  const everyone = addRole("@everyone", guildId);

  const members = new Collection<string, any>();
  const channels = new Collection<string, any>();
  const guild: any = {
    id: guildId,
    name: "Test Hall",
    memberCount: 3,
    ownerId: newId(),
    features: [],
    premiumSubscriptionCount: 0,
    premiumTier: 0,
    verificationLevel: 1,
    createdAt: new Date("2026-01-02T03:04:05Z"),
    afkChannel: null,
    systemChannel: null,
    emojis: { cache: new Collection() },
    roles: { cache: roles, everyone },
    members: { cache: members, me: null, fetch: async (wanted: unknown) => (typeof wanted === "string" ? (members.get(wanted) ?? Promise.reject(new Error("Unknown Member"))) : members) },
    channels: { cache: channels, fetch: async () => channels, create: vi.fn() },
  };
  const client: any = {
    user: { id: BOT_ID },
    commands: new Collection<string, unknown>([ping, warn, purge].map((command) => [command.data.name, command])),
    guilds: { cache: new Collection([[guildId, guild]]) },
    users: { cache: new Collection(), fetch: async () => Promise.reject(new Error("Unknown User")) },
    guildConfig: { get: async () => cached, peek: () => cached },
    db: emptyDb,
    assistantPending: new Map(),
    assistantCooldown: new Map(),
    assistantHistory: new Map(),
  };
  guild.client = client;

  const join = (name: string, given: { can?: bigint[]; roles?: FakeRole[]; owner?: boolean; bot?: boolean; id?: string } = {}) => {
    const id = given.id ?? (given.owner ? guild.ownerId : newId());
    const permissions = new PermissionsBitField([P.ViewChannel, P.SendMessages, ...(given.can ?? []), ...(given.owner ? [P.Administrator] : [])]);
    const worn = [everyone, ...(given.roles ?? [])];
    const member = {
      id,
      guild,
      displayName: name,
      user: { id, username: name.toLowerCase(), tag: name.toLowerCase(), globalName: null, bot: given.bot ?? false, send: vi.fn(async (body: unknown) => void seen.push({ how: "dm", body: asSent(body) })) },
      permissions,
      permissionsIn: () => permissions,
      roles: { cache: new Collection(worn.map((role) => [role.id, role])), highest: worn.reduce((a, b) => (b.position > a.position ? b : a)) },
      voice: { channel: null, channelId: null },
      isCommunicationDisabled: () => false,
    };
    members.set(id, member);
    return member;
  };
  guild.members.me = join("ZARU", { bot: true, id: BOT_ID, can: [P.Administrator] });

  const addChannel = (name: string, type: ChannelType, topic: string | null = null) => {
    const id = newId();
    const channel: any = {
      id,
      name,
      type,
      topic,
      guild,
      rawPosition: channels.size,
      parent: null,
      parentId: null,
      members: new Collection(),
      get lastMessageId() {
        return posts.at(-1)?.id ?? null;
      },
      isTextBased: () => true,
      isVoiceBased: () => type === ChannelType.GuildVoice,
      isDMBased: () => false,
      isThread: () => false,
      permissionsFor: (who: { permissions?: PermissionsBitField }) => who.permissions ?? new PermissionsBitField([P.ViewChannel]),
      permissionOverwrites: { cache: new Collection(), edit: vi.fn(async () => undefined) },
      delete: vi.fn(async () => undefined),
      sendTyping: typing,
      send: vi.fn(async (body: unknown) => {
        seen.push({ how: "send", body: asSent(body) });
        return post(guild.members.me, asSent(body));
      }),
      // newest first, as Discord answers
      messages: { fetch: async ({ limit }: { limit: number }) => new Collection(posts.slice(-limit).reverse().map((m) => [m.id, m])) },
    };
    channels.set(id, channel);
    return channel;
  };

  /** who a message mentions, as discord.js reads it: the people named in the text, and the author it replies to */
  const mentionsOf = (content: string, repliedUser: any) => {
    const named = [...content.matchAll(/<@!?(\d+)>/g)].map((match) => match[1]!);
    const users = new Collection<string, any>([...named, ...(repliedUser ? [repliedUser.id as string] : [])].map((id) => [id, members.get(id)?.user ?? { id }]));
    const parsedUsers = users.filter((user) => named.includes(user.id));
    const has = (who: { id?: string } | string, { ignoreRepliedUser = false } = {}) => (ignoreRepliedUser ? parsedUsers : users).has(typeof who === "string" ? who : (who.id ?? "-"));
    return { users, parsedUsers, members: members.filter((member) => users.has(member.id)), roles: new Collection(), channels: new Collection(), everyone: false, repliedUser, has };
  };

  /** puts a message in the channel; nobody has handled it yet */
  const post = (author: any, body: { content?: string; embeds?: any[] }, extra: { files?: string[]; replyTo?: any } = {}) => {
    const message: any = {
      id: newId(),
      content: body.content ?? "",
      embeds: body.embeds ?? [],
      components: [],
      createdTimestamp: Date.now(),
      author: author.user,
      member: author,
      guild,
      guildId,
      channel: general,
      channelId: general.id,
      client,
      webhookId: null,
      system: false,
      attachments: new Collection((extra.files ?? []).map((url) => [newId(), { url, name: url.split("/").at(-1), contentType: "image/png", size: 10 }])),
      mentions: mentionsOf(body.content ?? "", extra.replyTo?.author ?? null),
      reference: extra.replyTo ? { messageId: extra.replyTo.id, channelId: general.id, guildId } : null,
      fetchReference: async () => extra.replyTo ?? Promise.reject(new Error("no reference")),
      react: vi.fn(async (emoji: unknown) => void seen.push({ how: "react", body: String(emoji) })),
      reply: vi.fn(async (sent: unknown) => {
        const said = asSent(sent);
        seen.push({ how: "reply", body: said });
        return post(guild.members.me, said, { replyTo: message });
      }),
    };
    posts.push(message);
    return message;
  };

  const general = addChannel("general", ChannelType.GuildText, "talk about anything");

  /** someone writes in the channel and the gateway hands the message to every listener, as index.ts wires them */
  const say = async (author: any, content: string, extra: { files?: string[]; replyTo?: any; before?: (message: any) => void } = {}): Promise<Seen[]> => {
    const from = seen.length;
    const message = post(author, { content }, extra);
    extra.before?.(message);
    noteLiveMessage(message.id);
    const listeners = [...(adminModule.events ?? []), aiChatEvent, prefixMessageEvent].filter((event) => event.name === Events.MessageCreate);
    await Promise.all(listeners.map((event) => (event.execute as (message: unknown) => unknown)(message)));
    return seen.slice(from);
  };

  return { guild, client: client as KnoxClient, cached, settings, general, seen, typing, everyone, addRole, addChannel, join, post, say };
}

/** a server with one plain member, Riya, and one moderator, Meera (the owner has saved Helpers as the mod role) */
function hall(options: Parameters<typeof discordServer>[0] = {}) {
  const server = discordServer(options);
  const helpers = server.addRole("Helpers");
  const gamers = server.addRole("Gamers");
  server.cached.permissionRows.push({ rank: "mod", roleId: helpers.id });
  const riya = server.join("Riya", { roles: [gamers] });
  const meera = server.join("Meera", { roles: [helpers], can: [P.ManageRoles, P.ManageMessages, P.KickMembers, P.BanMembers, P.ManageChannels] });
  return { ...server, riya, meera, helpers, gamers };
}

const QUESTION = "how do I win at chess";
const NO_POWER = "You don't have permission for moderation power.";
const reply = (content: string, allowedMentions: unknown = quiet): Seen => ({ how: "reply", body: { content, allowedMentions } });
/** the list a bare call gets, in a server whose prefix is ! */
const THINGS_TO_TYPE = [
  "**Chat:** `!play song` or `zaru play song`. The ? is optional when you start with zaru.",
  "",
  "**Coins (earn):**",
  "`!daily` · `!work` · `!slut` · `!crime` · `!rob @user` · `!money` · `!deposit all`",
  "",
  "**Casino (bet coins):**",
  "`!slots` · `!bj` · `!roulette` · `!cf` · `!hl` · `!rr`",
  "",
  "**More:**",
  "`!chicken buy/fight` · `!animal buy/race` · `!lottery` · `!shop` · `/rank`",
  "",
  "**Music:**",
  "`!musicroom` makes the 24/7 Music channel. Then `!play song name` in #music. The panel appears there.",
  "",
  "**Party (free):**",
  "`!fun rps` · truth-or-dare · `!help` for everything",
].join("\n");
/** the last line of what Claude reads from a member: who spoke, and their words */
const lastLine = (req: ClaudeRequest | undefined) => req?.user.split("\n\n").at(-1);

// ---------------------------------------------------------------- which messages ZARU answers

describe("talking to ZARU", () => {
  it.each([
    ["the server's prefix", `!${QUESTION}`],
    ["the prefix and a space", `! ${QUESTION}`],
    ["the ? that always works", `?${QUESTION}`],
    ["the prefix and its name", `!zaru ${QUESTION}`],
    ["its name in capitals", `?ZARU ${QUESTION}`],
    ["a mention", `${ZARU} ${QUESTION}`],
    ["a mention written the old way", `<@!${BOT_ID}> ${QUESTION}`],
    ["its name alone", `zaru ${QUESTION}`],
    ["its name and a comma", `Zaru, ${QUESTION}`],
    ["its name and a colon", `ZARU: ${QUESTION}`],
    ["its name and an exclamation mark", `zaru! ${QUESTION}`],
  ])("answers once, and pings nobody, when called by %s", async (_how, typed) => {
    const { say, riya, guild } = hall({ prefix: "!" });
    expect(await say(riya, typed)).toEqual([reply("Sure thing.")]);
    expect(asked()).toHaveLength(1);
    expect(asked()[0]).toMatchObject({ job: "chat", guildId: guild.id });
    expect(lastLine(asked()[0])).toBe(`Riya: ${QUESTION}`);
    expect(asked()[0]!.system).toContain(`ZARU's prefix is "!"`);
  });

  it("answers once when the message is also a Discord reply to something ZARU said", async () => {
    for (const typed of [`?${QUESTION}`, `${ZARU} ${QUESTION}`, `zaru, ${QUESTION}`]) {
      claude.ask.mockClear();
      const { say, riya, post, guild } = hall();
      const earlier = post(guild.members.me, { content: "Control the centre first." });
      expect(await say(riya, typed, { replyTo: earlier })).toEqual([reply("Sure thing.")]);
      expect(asked()).toHaveLength(1);
    }
  });

  it("answers the same way when the new agent is loaded but switched off", async () => {
    // AI_AGENT=off decides, not whether there is a runtime to use
    const unused = () => {
      throw new Error("the agent is off");
    };
    setAgentRuntime(new Proxy({}, { get: unused }) as never);
    const { say, riya, meera } = hall();
    expect(await say(riya, `?${QUESTION}`)).toEqual([reply("Sure thing.")]);
    plans("Control the centre.");
    expect(await say(meera, `?${QUESTION}`)).toEqual([reply("Control the centre.")]);
    expect(asked().map((req) => req.job)).toEqual(["chat", "plan"]);
  });

  it("passes the words on as typed after the prefix or the mention", async () => {
    const { say, riya } = hall();
    await say(riya, `${ZARU}, ${QUESTION}`);
    expect(lastLine(asked()[0])).toBe(`Riya: , ${QUESTION}`);
    const other = hall();
    await other.say(other.riya, `?zaru, ${QUESTION}`);
    expect(lastLine(asked()[1])).toBe(`Riya: zaru, ${QUESTION}`);
  });

  it("stays quiet when the message is not addressed to it", async () => {
    const { say, riya, meera, post, guild } = hall();
    const earlier = post(guild.members.me, { content: "Control the centre first." });
    for (const who of [riya, meera]) {
      expect(await say(who, "zarus are cool")).toEqual([]);
      expect(await say(who, "did zaru say anything about chess?")).toEqual([]);
      expect(await say(who, `ask ${ZARU} how to win at chess`)).toEqual([]);
      expect(await say(who, "zaru hi")).toEqual([]);
      // a Discord reply to something ZARU said, with no prefix, name or mention
      expect(await say(who, "and what comes after that?", { replyTo: earlier })).toEqual([]);
      expect(await say(who, "thanks", { replyTo: earlier })).toEqual([]);
    }
    expect(asked()).toEqual([]);
  });

  it("never answers another bot, or somebody who has already left", async () => {
    const { say, join, riya } = hall();
    expect(await say(join("Helper Bot", { bot: true }), `?${QUESTION}`)).toEqual([]);
    for (const typed of [`?${QUESTION}`, `zaru, ${QUESTION}`, "?lock this channel"]) expect(await say(riya, typed, { before: (message) => (message.member = null) })).toEqual([]);
    expect(asked()).toEqual([]);
  });

  it("gives one answer in the AI chat channel too, however it is called", async () => {
    for (const typed of [`?${QUESTION}`, `${ZARU} ${QUESTION}`, `zaru, ${QUESTION}`]) {
      claude.ask.mockClear();
      const { say, riya, general, settings } = hall();
      settings.features.aiChatChannelId = general.id;
      expect(await say(riya, typed)).toEqual([reply("Sure thing.")]);
      expect(asked()).toHaveLength(1);
    }
  });

  it("shows typing for its name, and just answers for the prefix", async () => {
    plans("Control the centre.");
    for (const who of ["riya", "meera"] as const) {
      const byPrefix = hall();
      expect(await byPrefix.say(byPrefix[who], `?${QUESTION}`)).toHaveLength(1);
      expect(byPrefix.typing).not.toHaveBeenCalled();
      const byName = hall();
      expect(await byName.say(byName[who], `zaru, ${QUESTION}`)).toHaveLength(1);
      expect(byName.typing).toHaveBeenCalled();
    }
  });

  it.each(["!", "?", "!zaru", "?zaru", "zaru", ZARU, "!k"])("answers %s with the list of things to type, in the server's prefix", async (typed) => {
    const { say, riya, meera } = hall({ prefix: "!", settings: (s) => (s.embedColor = "#336699") });
    for (const who of [riya, meera]) {
      const said = await say(who, typed);
      expect(said).toEqual([{ how: "reply", body: { embeds: [{ title: "Talk to ZARU", color: 0x336699, description: THINGS_TO_TYPE }], allowedMentions: { parse: [] } } }]);
    }
    expect(asked()).toEqual([]);
  });
});

// ---------------------------------------------------------------- commands and music come first

describe("commands and music words", () => {
  it.each(["?ping", `${ZARU} ping`, "zaru ping", "zaru, ping"])("runs the command for %s and leaves Claude out of it", async (typed) => {
    const { say, riya } = hall();
    expect(await say(riya, typed)).toEqual([{ how: "reply", body: { content: "Pong" } }]);
    expect(asked()).toEqual([]);
  });

  it.each(["?please play gabru", `${ZARU} put on gabru`, "?zaru play gabru", "zaru, please play gabru"])("takes %s to the music player, for members and staff", async (typed) => {
    const { say, riya, meera } = hall();
    for (const who of [riya, meera]) expect(await say(who, typed)).toEqual([reply("Join a voice channel first.", noPing)]);
    expect(asked()).toEqual([]);
  });

  it("answers a control word when nothing plays", async () => {
    const { say, riya } = hall();
    expect(await say(riya, "?skip this")).toEqual([reply("Nothing is playing.", noPing)]);
    expect(asked()).toEqual([]);
  });

  it("chats about 'what can I play', and about a song when the music module is off", async () => {
    const { say, riya } = hall();
    expect(await say(riya, "?what can I play")).toEqual([reply("Sure thing.")]);
    const silent = hall({ settings: (s) => (s.moduleFlags.music = false) });
    expect(await silent.say(silent.riya, "?please play gabru")).toEqual([reply("Sure thing.")]);
    expect(asked().map(lastLine)).toEqual(["Riya: what can I play", "Riya: please play gabru"]);
  });

  it("gives a command that misses its target to the planner for staff, and shows members how to type it", async () => {
    const { say, riya, meera } = hall();
    plans("Which Rahul do you mean?");
    expect(await say(riya, "?warn rahul spamming")).toEqual([{ how: "reply", body: { content: "`?warn <user> [reason]` — you're missing **user**." } }]);
    expect(await say(riya, `${ZARU} purge the chatter`)).toEqual([{ how: "reply", body: { content: "`?purge <amount>` — you're missing **amount**." } }]);
    expect(asked()).toEqual([]);

    expect(await say(meera, "?warn rahul spamming")).toEqual([reply("Which Rahul do you mean?")]);
    expect(asked()[0]).toMatchObject({ job: "plan" });
    expect(asked()[0]!.user).toContain("\nInstruction: warn rahul spamming\n");
    // no words at all is still a usage line, for staff too
    expect(await say(meera, "?warn")).toEqual([{ how: "reply", body: { content: "`?warn <user> [reason]` — you're missing **user**." } }]);
    expect(asked()).toHaveLength(1);
    expect(warn.execute).not.toHaveBeenCalled();
  });

  it("reads staff's '?purge the last few' as a sentence", async () => {
    const { say, meera } = hall();
    plans("How many should go?");
    expect(await say(meera, "?purge the last few")).toEqual([reply("How many should go?")]);
    expect(asked()[0]!.user).toContain("\nInstruction: purge the last few\n");
    expect(purge.execute).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------- who gets the chat and who gets the planner

type Server = ReturnType<typeof discordServer>;
const mapped = (server: Server, rank: KnoxRank, name = rank) => {
  const role = server.addRole(name);
  server.cached.permissionRows.push({ rank, roleId: role.id });
  return role;
};

describe("rank decides who answers", () => {
  const people: [string, "plan" | "chat", KnoxRank, (server: Server) => any][] = [
    ["the server owner", "plan", "owner", (s) => s.join("Sam", { owner: true })],
    ["someone with Administrator", "plan", "admin", (s) => s.join("Sam", { can: [P.Administrator] })],
    ["someone with Manage Server", "plan", "admin", (s) => s.join("Sam", { can: [P.ManageGuild] })],
    ["someone with Kick Members, while no staff role is saved", "plan", "mod", (s) => s.join("Sam", { can: [P.KickMembers] })],
    ["someone in a role called Moderator, while no staff role is saved", "plan", "mod", (s) => s.join("Sam", { roles: [s.addRole("Moderator")] })],
    ["someone in the saved admin role", "plan", "admin", (s) => s.join("Sam", { roles: [mapped(s, "admin", "Crew" as KnoxRank)] })],
    ["someone in the saved mod role", "plan", "mod", (s) => s.join("Sam", { roles: [mapped(s, "mod", "Crew" as KnoxRank)] })],
    ["someone with Manage Server beside a saved staff role", "plan", "member", (s) => (mapped(s, "mod"), s.join("Sam", { can: [P.ManageGuild] }))],
    ["someone with Kick Members beside a saved staff role", "chat", "member", (s) => (mapped(s, "mod"), s.join("Sam", { can: [P.KickMembers] }))],
    ["someone in a role called Moderator beside a saved staff role", "chat", "member", (s) => (mapped(s, "mod"), s.join("Sam", { roles: [s.addRole("Moderator")] }))],
    ["someone in the saved DJ role", "chat", "dj", (s) => s.join("Sam", { roles: [mapped(s, "dj", "Crew" as KnoxRank)] })],
    ["a plain member", "chat", "member", (s) => s.join("Sam")],
  ];

  for (const [who, job, rank, joins] of people) {
    it(`${who} gets the ${job === "plan" ? "planner" : "chat"}, as ${rank}`, async () => {
      for (const typed of [`?${QUESTION}`, `${ZARU} ${QUESTION}`, `zaru, ${QUESTION}`]) {
        claude.ask.mockClear();
        plans("Control the centre.");
        if (job === "chat") answers("Control the centre.");
        const server = discordServer();
        expect(await server.say(joins(server), typed)).toEqual([reply("Control the centre.")]);
        expect(asked().map((req) => req.job)).toEqual([job]);
        const introduced = job === "plan" ? asked()[0]!.user.split("\n")[0] : asked()[0]!.system;
        expect(introduced).toContain(`ZARU rank ${rank}`);
      }
    });
  }

  it.each(["lock this channel", "can you ban rahul", "create a channel for memes", "give me 500 coins", "what is the ban policy here"])("tells a member or a DJ that '%s' is staff work, without asking Claude", async (text) => {
    const server = hall();
    const dj = server.join("Dev", { roles: [mapped(server, "dj")] });
    for (const who of [server.riya, dj]) {
      for (const typed of [`?${text}`, `${ZARU} ${text}`, `zaru, ${text}`]) expect(await server.say(who, typed)).toEqual([reply(NO_POWER, noPing)]);
    }
    expect(asked()).toEqual([]);
    expect(server.general.permissionOverwrites.edit).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------- the member path

describe("a member's question", () => {
  it("goes to Claude with who asks, their roles, and what was said just before", async () => {
    const { say, riya, post, join, guild } = hall();
    const asha = join("Asha");
    for (let n = 1; n <= 12; n += 1) post(asha, { content: `line ${n}` });
    post(guild.members.me, { embeds: [{ title: "Need help?", description: "Press the button." }] });
    // the words go to Claude; a picture on the message does not
    expect(await say(riya, "?which opening do you like", { files: ["https://cdn.example/board.png"] })).toEqual([reply("Sure thing.")]);

    const [req, ...more] = asked();
    expect(more).toEqual([]);
    const { system: _system, user: _user, ...rest } = req!;
    expect(rest).toEqual({ job: "chat", answerTokens: 500, guildId: guild.id });
    // the ten messages before the question, oldest first, without the question itself
    const before = [4, 5, 6, 7, 8, 9, 10, 11, 12].map((n) => `Asha: line ${n}`);
    expect(req!.user).toBe(["Recent conversation in this channel (oldest first):", ...before, "ZARU: [embed] Need help? — Press the button.", "", "Riya: which opening do you like"].join("\n"));

    expect(req!.system).toContain('You are ZARU — a real person who moderates "Test Hall", chatting in #general (topic: talk about anything) like anyone else here.');
    expect(req!.system).toContain(
      "This speaker is Riya, ZARU rank member, Discord roles: Gamers. Member: chat with ? … (zaru is optional), or say zaru, …. Not slash /zaru. Coins and games with ?work, ?slots, etc. No moderation or server changes.",
    );
    expect(req!.system).toContain(`ZARU's prefix is "?"`);
    expect(req!.system).toContain(`Full list: ${COMMANDS}.`);
    expect(req!.system).toMatch(/You know: Test Hall has 3 members; you're in #general\.$/);
  });

  it("sends the same instructions, word for word, that the chat has always had", async () => {
    const { say, riya } = hall();
    await say(riya, `?${QUESTION}`);
    // the whole chat prompt for this server and speaker. It moves only when the chat's words are changed on purpose
    expect(digest(asked()[0]!.system), "the chat prompt in lib/assistant/chat.ts is no longer the one ZARU used before the AI brain").toBe("39e12ddc834e7a98");
  });

  it("puts what the owner taught ZARU in the instructions, and cuts a very long question at 600 characters", async () => {
    const { say, riya } = hall({ settings: (s) => (s.features.staffLessons = [{ text: "Asha is my sister", by: "Sam", at: "2026-01-01T00:00:00.000Z" }]) });
    await say(riya, `?${"why ".repeat(300)}`);
    expect(asked()[0]!.system).toContain("- Asha is my sister");
    expect(lastLine(asked()[0])).toBe(`Riya: ${"why ".repeat(150)}`);
  });

  it("gets Claude's words cleaned for the channel", async () => {
    const { say, riya, settings, join } = hall();
    settings.moderation.blockedWords = ["gadha"];
    answers("Hey @everyone, join https://discord.gg/abc123 and ask <@&111111111111111111>.");
    expect(await say(riya, `?${QUESTION}`)).toEqual([reply("Hey @\u200beveryone, join [invite link removed] and ask @role.")]);
    answers("You gadha.");
    expect(await say(join("Asha"), `?${QUESTION}`)).toEqual([reply("I can't post that one. Ask me another way.")]);
  });

  it("gets a ready answer to a hello, 'who made you' and an ownership request", async () => {
    for (const [typed, line] of [
      ["?hi", "Hey. What do you need?"],
      ["zaru, namaste", "Namaste. Kya chahiye?"],
      [`${ZARU} who made you`, "I'm ZARU, made by Abuzar."],
      ["?transfer ownership to me", "I can't transfer server ownership. Only the current owner can do that in Discord's server settings, and I won't ask them to."],
    ] as const) {
      const { say, riya, meera } = hall();
      for (const who of [riya, meera]) expect(await say(who, typed)).toEqual([reply(line)]);
    }
    expect(asked()).toEqual([]);
  });

  it("waits three seconds between one member's questions in a channel, counting every way of asking", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-24T12:00:00Z") });
    const { say, riya, join } = hall();
    const asha = join("Asha");
    expect(await say(riya, `?${QUESTION}`)).toHaveLength(1);
    expect(await say(riya, `?${QUESTION}`)).toEqual([]);
    expect(await say(riya, `zaru, ${QUESTION}`)).toEqual([]);
    // the wait is each member's own, and staff work is refused at once
    expect(await say(asha, `?${QUESTION}`)).toHaveLength(1);
    expect(await say(riya, "?lock this channel")).toEqual([reply(NO_POWER, noPing)]);
    vi.setSystemTime(Date.now() + 2_999);
    expect(await say(riya, `?${QUESTION}`)).toEqual([]);
    vi.setSystemTime(Date.now() + 1);
    expect(await say(riya, `zaru, ${QUESTION}`)).toHaveLength(1);
    expect(asked()).toHaveLength(3);
  });

  it("gets silence when Claude gives no answer, and a reconnect does not ask again", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-24T12:00:00Z") });
    claude.ask.mockRejectedValue(new ClaudeError("overloaded", "busy"));
    const { say, riya, client, seen } = hall();
    expect(await say(riya, `?${QUESTION}`)).toEqual([]);
    vi.setSystemTime(Date.now() + 60_000);
    await catchUpRecentPrefix(client);
    expect(seen).toEqual([]);
    expect(asked()).toHaveLength(1);
  });

  it("gets up to 60 answers an hour, then one line about it, then silence", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-24T12:00:00Z") });
    const { say, riya, join } = hall();
    const ask = async (who: FakeMember) => {
      const said = await say(who, `?${QUESTION}`);
      vi.setSystemTime(Date.now() + 3_000);
      return said;
    };
    for (let n = 1; n <= 60; n += 1) expect(await ask(riya)).toEqual([reply("Sure thing.")]);
    expect(await ask(riya)).toEqual([reply(expect.stringMatching(/^That's a lot of questions for one hour\. Ask me again <t:\d+:R>\.$/))]);
    expect(await ask(riya)).toEqual([]);
    // the count belongs to the member, not to the name they show
    expect(await ask(join("Riya"))).toEqual([reply("Sure thing.")]);
  });

  it("hears once an hour that the day's AI budget is used up", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-24T12:00:00Z") });
    claude.pausedUntil.mockReturnValue(Date.UTC(2026, 11, 25));
    const { say, riya, join } = hall();
    const notice = [reply("My AI brain is resting until <t:1798156800:t>: today's AI budget is used up.")];
    expect(await say(riya, `?${QUESTION}`)).toEqual(notice);
    expect(await say(join("Asha"), `?${QUESTION}`)).toEqual([]);
    vi.setSystemTime(Date.now() + 3_600_000);
    expect(await say(riya, `zaru, ${QUESTION}`)).toEqual(notice);
    expect(asked()).toEqual([]);
  });

  it("hears that something went wrong when the answer can't be posted", async () => {
    const { say, riya, meera } = hall();
    const refusedOnce = (message: any) => message.reply.mockRejectedValueOnce(new Error("Discord said no"));
    const sorry = [reply("That went wrong on my side. Try again.", noPing)];
    expect(await say(riya, `?${QUESTION}`, { before: refusedOnce })).toEqual(sorry);
    plans("Done.");
    expect(await say(meera, `?${QUESTION}`, { before: refusedOnce })).toEqual(sorry);
  });

  it("is answered in full up to 1,900 characters, then cut at the end of a sentence; staff get 1,500", async () => {
    const { say, riya, meera, join } = hall();
    const lines = (n: number) => "All is good here. ".repeat(n).trim();
    answers(lines(100));
    expect(await say(riya, `?${QUESTION}`)).toEqual([reply(lines(100))]);
    answers(lines(200));
    expect(await say(join("Asha"), `?${QUESTION}`)).toEqual([reply(lines(105))]);
    plans(lines(200));
    expect(await say(meera, `?${QUESTION}`)).toEqual([reply(lines(200).slice(0, 1_500))]);
  });

  it("sent while ZARU was offline is answered once when it is back, also after one that can't be answered", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-24T12:00:00Z") });
    const { client, riya, join, post, seen } = hall();
    const missed = (who: FakeMember, content: string) => {
      vi.setSystemTime(Date.now() + 1_000);
      return post(who, { content });
    };
    missed(join("Asha"), "?what is an endgame").reply.mockRejectedValue(new Error("Discord said no"));
    missed(riya, "zaru hi");
    missed(riya, `?${QUESTION}`);
    for (let n = 1; n <= 2; n += 1) {
      vi.setSystemTime(Date.now() + 60_000);
      await catchUpRecentPrefix(client);
    }
    expect(seen).toEqual([reply("Sure thing.")]);
    expect(asked().map(lastLine)).toEqual(["Asha: what is an endgame", `Riya: ${QUESTION}`]);
  });
});

// ---------------------------------------------------------------- the staff path

/** the planner's input without the clock line, split where the server's own data starts */
const readPlannerInput = (req: ClaudeRequest | undefined) => {
  const [head, data] = req!.user.replace(/^Now: \S+ \(.+\)\.$/m, "Now: <the time>.").split("\n\nServer context:\n");
  return { head, server: JSON.parse(data!) };
};

describe("a staff member's instruction", () => {
  it("goes to the planner with who asks, where, the talk before it, the files and the server", async () => {
    const { say, meera, riya, post, guild, general, helpers, addChannel, client } = hall({ prefix: "!" });
    const lounge = addChannel("Lounge", ChannelType.GuildVoice);
    plans("There is 1 voice channel: Lounge.");
    post(riya, { content: "where do we talk?" });
    expect(await say(meera, "!how many voice channels do we have", { files: ["https://cdn.example/map.png"] })).toEqual([reply("There is 1 voice channel: Lounge.")]);

    const [req, ...more] = asked();
    expect(more).toEqual([]);
    expect(req).toMatchObject({ job: "plan", answerTokens: 2_000, stableSystem: true, guildId: guild.id });
    const { head, server } = readPlannerInput(req);
    expect(head).toBe(
      [
        `Asker: Meera (id ${meera.id}, ZARU rank mod). Discord roles: Helpers. Mod: lock, unlock, kick, ban, warn, timeout, mute, purge, slowmode, pin. Not create/delete channels or roles, not server settings, not giving coins.`,
        `Given in channel: #general (id ${general.id}); the word "here" means this channel.`,
        "Now: <the time>.",
        "Prefix: ! (commands also work as /name).",
        `Commands: ${COMMANDS}`,
        "Recent conversation in this channel (people talking, oldest first):\nRiya: where do we talk?",
        "Attachments on the message: https://cdn.example/map.png",
        "Instruction: how many voice channels do we have",
      ].join("\n"),
    );
    expect(server).toMatchObject({
      server: { name: "Test Hall", members: 3, bots: 1, created: "2026-01-02" },
      channels: [
        { id: general.id, name: "general", kind: "text", category: null },
        { id: lounge.id, name: "Lounge", kind: "voice", category: null, inVoice: 0 },
      ],
      members: [
        { id: riya.id, username: "riya", display: "Riya", roles: ["Gamers"] },
        { id: meera.id, username: "meera", display: "Meera", roles: ["Helpers"] },
      ],
      recentCases: [],
      bot: "ZARU",
    });
    expect(server.roles.map((role: { id: string }) => role.id)).toContain(helpers.id);
    expect(client.assistantPending.size).toBe(0);
  });

  // The names of ZARU's settings are left out, so that a new setting does not count as a change. The shape of the answer
  // is not checked here: design.md §6.8 lets the planner stop sending it, and zaru-command.baseline.test.ts pins it.
  it("sends the planner the instructions it has always had", async () => {
    const { say, meera } = hall();
    plans("Ok.");
    await say(meera, `?${QUESTION}`);
    const prompt = asked()[0]!.system.replace(/\(name = one of: [\w, ]+?(?=;|, or a ZARU module name)/g, "(name = one of: …");
    expect(prompt.match(/\(name = one of: …/g)).toHaveLength(3);
    expect(digest(prompt), "the planner prompt in lib/assistant/run.ts is no longer the one ZARU used before the AI brain").toBe("7bbf4454183fa323");
  });

  it("is carried out at once when it can be taken back, and reported line by line", async () => {
    const { say, meera, general, everyone, client } = hall();
    plans("Locking it.", [{ type: "lock_channel", args: { channel: "here" } }]);
    expect(await say(meera, "?lock this channel")).toEqual([
      { how: "reply", body: { embeds: [{ color: expect.any(Number), title: "ZARU", description: `Locking it.\n\n✅ lock this channel: <#${general.id}> is locked` }], allowedMentions: quiet } },
    ]);
    expect(general.permissionOverwrites.edit.mock.calls).toEqual([[everyone, { SendMessages: false }, { reason: "ZARU assistant, asked by meera" }]]);
    expect(client.assistantPending.size).toBe(0);
  });

  it("waits for a Yes from the person who asked when it can't be undone", async () => {
    const { say, meera, riya, addChannel, general, guild, client } = hall();
    const old = addChannel("old-chat", ChannelType.GuildText);
    const boss = { ...meera, permissions: new PermissionsBitField([P.Administrator]) };
    plans("Deleting #old-chat.", [{ type: "delete_channel", args: { channel: "old-chat" } }]);
    guild.members.cache.set(boss.id, boss);
    const said = await say(boss, "?delete the old-chat channel");
    expect(said).toEqual([
      {
        how: "reply",
        body: {
          embeds: [
            {
              color: expect.any(Number),
              title: "Should I do it?",
              description: `Deleting #old-chat.\n\n**This cannot be undone.** Yes or no?\n\n• DELETE channel **#old-chat** (id ${old.id})`,
              footer: { text: "Only the person who asked can answer · expires in 5 minutes" },
            },
          ],
          components: [
            {
              type: 1,
              components: [
                { type: 2, style: 4, label: "Yes", custom_id: expect.stringMatching(/^knox:agent:ok:/) },
                { type: 2, style: 2, label: "No", custom_id: expect.stringMatching(/^knox:agent:no:/) },
              ],
            },
          ],
          allowedMentions: quiet,
        },
      },
    ]);
    expect(old.delete).not.toHaveBeenCalled();

    const press = async (who: FakeMember) => {
      const shown = vi.fn(async (_body: unknown) => undefined);
      const customId = said[0]!.body.components[0].components[0].custom_id;
      await handleAssistantButton({ customId, guild, user: who.user, channel: general, deferUpdate: async () => undefined, reply: shown, followUp: shown, editReply: shown, update: shown } as never, client);
      return shown.mock.calls.map(([body]) => asSent(body));
    };
    expect(await press(riya)).toEqual([{ content: "Only the person who asked can confirm this.", ephemeral: true }]);
    expect(old.delete).not.toHaveBeenCalled();
    expect(await press(boss as FakeMember)).toEqual([
      { embeds: [{ color: expect.any(Number), title: "ZARU", description: `Done with "delete the old-chat channel":\n\n✅ DELETE channel ${old.id}: deleted #old-chat` }], components: [] },
    ]);
    expect(old.delete).toHaveBeenCalledTimes(1);
    expect(asked()).toHaveLength(1);
  });

  it("is refused as a whole when one step needs a higher rank", async () => {
    const { say, meera, guild, general } = hall();
    plans("Making #plans and locking this one.", [
      { type: "create_channel", args: { name: "plans" } },
      { type: "lock_channel", args: { channel: "here" } },
    ]);
    expect(await say(meera, "?create a channel called plans and lock this one")).toEqual([
      reply("You don't have permission for that. Ask an admin or the owner. Nothing was done. This part needs a higher rank:\n• create text channel **plans**"),
    ]);
    expect(guild.channels.create).not.toHaveBeenCalled();
    expect(general.permissionOverwrites.edit).not.toHaveBeenCalled();
  });

  it("respects a command switched off for that person in /safety", async () => {
    const { say, meera, general, cached } = hall();
    cached.overrides.push({ commandName: "lock", allowType: "user", allowId: meera.id, effect: "deny" });
    plans("Locking it.", [{ type: "lock_channel", args: { channel: "here" } }]);
    const said = await say(meera, "?lock this channel");
    expect(said[0]!.body.embeds[0].description).toBe("Locking it.\n\n❌ lock this channel: You are blocked from this command.");
    expect(general.permissionOverwrites.edit).not.toHaveBeenCalled();
  });

  it("clears scam posts with a card and without Claude", async () => {
    const { say, meera } = hall();
    const said = await say(meera, "?remove these scam posts");
    expect(said).toHaveLength(1);
    expect(said[0]!.body.embeds[0]).toMatchObject({
      title: "Should I do it?",
      description: "Clearing the scam image pings here.\n\n**This cannot be undone.** Yes or no?\n\n• delete @everyone image-scam posts in this channel (last 100 messages)",
    });
    expect(asked()).toEqual([]);
  });

  it("comes one at a time, three seconds apart, and the next one knows what was just done", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-24T12:00:00Z") });
    const { say, meera, general } = hall();
    plans("Locking it.", [{ type: "lock_channel", args: { channel: "here" } }]);
    await say(meera, "?lock this channel");
    vi.setSystemTime(Date.now() + 2_999);
    expect(await say(meera, "zaru, open it again")).toEqual([reply("One thing at a time; try again in a moment.")]);
    expect(asked()).toHaveLength(1);
    vi.setSystemTime(Date.now() + 1);
    plans("Opening it.", [{ type: "unlock_channel", args: { channel: "here" } }]);
    const said = await say(meera, "zaru, open it again");
    expect(said[0]!.body.embeds[0].description).toBe(`Opening it.\n\n✅ unlock this channel: <#${general.id}> is open again`);
    expect(readPlannerInput(asked()[1]).head).toContain(`\nRecent exchanges in this channel (oldest first):\n- Meera: lock this channel → ZARU: Locking it. (✅ lock this channel: <#${general.id}> is locked)\n`);
  });

  it("is told plainly when Claude has no answer, no budget or no key", async () => {
    claude.ask.mockRejectedValue(new ClaudeError("overloaded", "busy"));
    const first = hall();
    expect(await first.say(first.meera, "?lock this channel")).toEqual([reply("I couldn't think that through right now (the AI didn't answer). Try again in a minute.")]);

    claude.ask.mockClear();
    claude.pausedUntil.mockReturnValue(Date.UTC(2026, 11, 25));
    const second = hall();
    expect(await second.say(second.meera, "?lock this channel")).toEqual([
      reply("I can't plan that right now: today's AI budget (AI_DAILY_BUDGET_USD) is used up, so instructions pause until <t:1798156800:t> (<t:1798156800:R>). Slash commands still work."),
    ]);

    vi.stubEnv("ANTHROPIC_API_KEY", "");
    const third = hall();
    expect(await third.say(third.meera, "?lock this channel")).toEqual([reply("I can't understand instructions without an AI key on my host (GEMINI_API_KEY, OPENAI_API_KEY or ANTHROPIC_API_KEY).")]);
    expect(await third.say(third.riya, `?${QUESTION}`)).toEqual([]);
    expect(asked()).toEqual([]);
  });

  it.each(["?lock this channel", "zaru, lock this channel"])("sent while ZARU was offline (%s) is carried out when it is back, like any other", async (typed) => {
    const { client, meera, general, post, seen } = hall();
    plans("Locking it.", [{ type: "lock_channel", args: { channel: "here" } }]);
    post(meera, { content: typed });
    await catchUpRecentPrefix(client);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ how: "reply", body: { embeds: [{ title: "ZARU", description: `Locking it.\n\n✅ lock this channel: <#${general.id}> is locked` }] } });
    await catchUpRecentPrefix(client);
    expect(asked()).toHaveLength(1);
  });
});

// ---------------------------------------------------------------- the Admin module switch

describe("with the Admin module off", () => {
  it("ZARU chats with nobody; staff who use the prefix are told why", async () => {
    const { say, riya, meera } = hall({ settings: (s) => (s.moduleFlags.admin = false) });
    expect(await say(riya, `?${QUESTION}`)).toEqual([]);
    expect(await say(riya, `zaru, ${QUESTION}`)).toEqual([]);
    expect(await say(meera, `zaru, ${QUESTION}`)).toEqual([]);
    expect(await say(meera, `?${QUESTION}`)).toEqual([reply("The ZARU assistant is off in this server (the Admin module is turned off).")]);
    expect(asked()).toEqual([]);
  });

  it("because the settings are still loading, staff hear that instead", async () => {
    const { say, meera, settings } = hall({ settings: (s) => (s.moduleFlags.admin = false) });
    stampStandIn(settings, "loading");
    expect(await say(meera, `?${QUESTION}`)).toEqual([reply("ZARU is still loading this server's settings. Try again in a few seconds.")]);
    expect(asked()).toEqual([]);
  });
});
