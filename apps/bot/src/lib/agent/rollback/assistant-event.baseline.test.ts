// What ZARU does with "zaru, …" messages when AI_AGENT=off: the planner for staff and the chat for everyone else.
// Every message goes through the Admin module's own message handlers as Discord would deliver it. The tests look only
// at what people see (posts, typing, server changes) and at what is asked of Claude, so they hold for as long as
// AI_AGENT=off means "as before". Discord's REST, the database and Claude are stand-ins; nothing leaves the process.
import { createHash } from "node:crypto";
import { ChannelType, ClientUser, DiscordAPIError, Events, PermissionFlagsBits, type Message } from "discord.js";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  // before the bot's modules load: they read the environment, and one keeps a reference to Date.now
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
  Object.assign(process.env, { AI_AGENT: "off", LOG_LEVEL: "silent", ANTHROPIC_API_KEY: "placeholder", AI_PROVIDER: "", OPENAI_API_KEY: "", GEMINI_API_KEY: "" });
});

vi.mock("../../claude.js", async (original) => ({
  ...(await original<typeof import("../../claude.js")>()),
  askClaude: vi.fn(),
  claudePausedUntil: vi.fn(),
}));

import { parseGuildSettings, type GuildSettings } from "@knox/config";
import { DEFAULT_MODULE_FLAGS, type KnoxRank } from "@knox/shared";
import { KnoxClient } from "../../../client.js";
import adminModule from "../../../modules/admin/index.js";
import { OWNER_ROLE_ID } from "../../assistant/owner-mod.js";
import { ClaudeError, askClaude, claudePausedUntil, type ClaudeRequest } from "../../claude.js";
import { catchUpRecentPrefix } from "../../prefix-message.js";

type Raw = Record<string, any>;
type Perm = keyof typeof PermissionFlagsBits;

const NOW = Date.UTC(2026, 0, 5, 12, 0, 0);
const DISCORD_EPOCH = 1420070400000;
const REFUSAL = "You don't have permission for moderation power.";
const BUSY = "One thing at a time; try again in a moment.";

let serial = 0;
/** a new Discord id made now; ids are never reused, so no test meets another one's pauses */
const newId = () => ((BigInt(Date.now() - DISCORD_EPOCH) << 22n) + BigInt(++serial)).toString();
const bits = (...perms: Perm[]) => perms.reduce((sum, p) => sum | PermissionFlagsBits[p], 0n).toString();
const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms);
/** a long text as its length and a short code: when a check on it fails, the wording Claude gets has changed */
const fingerprint = (text: string) => `${text.length}:${createHash("sha256").update(text).digest("hex").slice(0, 16)}`;

// ───────────────────────────────────────────────────────────── Claude

const claude = vi.mocked(askClaude);
const pausedUntil = vi.mocked(claudePausedUntil);
let chatAnswer = "";
let planAnswer: Raw = {};
/** everything asked of Claude so far */
const asked = (): ClaudeRequest[] => claude.mock.calls.map(([req]) => req);
const lastAsked = () => asked().at(-1)!;
const slowmode = { type: "set_slowmode", args: { channel: "here", seconds: 10 } };
const plan = (reply: string, ...actions: Raw[]) => {
  planAnswer = { reply, actions };
};

// ───────────────────────────────────────────────────────────── a server

type Post = { channelId: string; body: Raw };
type SayOptions = { channelId?: string; attachments?: Raw[]; raw?: Raw; deliver?: boolean };

/**
 * One server, #general (with a topic) and #lounge, and a role for each kind of person. Everyone goes by a nickname that
 * is not their account name. `staffList` maps the Admin, Mod and DJ roles to ZARU ranks, as /setup or the dashboard would.
 */
function createServer(opts: { staffList?: boolean; settings?: Raw } = {}) {
  const client = new KnoxClient();
  const internals = client as any;
  const botId = newId();
  const user = (id: string, username: string, bot = false): Raw => ({ id, username, global_name: null, discriminator: "0", avatar: null, bot, public_flags: 0 });
  internals.user = Reflect.construct(ClientUser, [client, user(botId, "ZARU", true)]);
  client.users.cache.set(botId, internals.user);
  for (const name of ["rank", "help"]) client.commands.set(name, { data: { name, toJSON: () => ({ name }) }, moduleId: "test", execute: async () => undefined } as never);

  const guildId = newId();
  const role = (name: string, position: number, ...perms: Perm[]): Raw => ({ id: newId(), name, permissions: bits(...perms), position, color: 0, colors: { primary_color: 0 }, hoist: false, managed: false, mentionable: false, flags: 0 });
  const roles = {
    regular: role("Regular", 1),
    dj: role("Music Crew", 2),
    kicker: role("Bouncer", 3, "KickMembers"),
    moderator: role("Moderator", 4),
    mod: role("Mod Team", 5, "KickMembers", "BanMembers", "ModerateMembers", "ManageMessages", "ManageChannels"),
    manager: role("Manager", 6, "ManageGuild"),
    admin: role("Admin Team", 7, "ManageGuild", "ManageChannels", "ManageRoles", "ManageMessages"),
    boss: role("Boss", 8, "Administrator"),
    zaru: role("ZARU", 9, "Administrator"),
  };
  const everyone = { ...role("@everyone", 0, "ViewChannel", "SendMessages", "ReadMessageHistory"), id: guildId };
  const ownerId = newId();
  const people = {
    owner: { id: ownerId, name: "Olive", roles: [] as Raw[] },
    boss: { id: newId(), name: "Bruno", roles: [roles.boss] },
    admin: { id: newId(), name: "Asha", roles: [roles.admin] },
    manager: { id: newId(), name: "Manu", roles: [roles.manager] },
    mod: { id: newId(), name: "Mina", roles: [roles.mod] },
    moderator: { id: newId(), name: "Moe", roles: [roles.moderator] },
    kicker: { id: newId(), name: "Kofi", roles: [roles.kicker] },
    dj: { id: newId(), name: "Dia", roles: [roles.dj] },
    member: { id: newId(), name: "Priya", roles: [roles.regular] },
    friend: { id: newId(), name: "Dev", roles: [roles.regular] },
  };
  const channel = (name: string, position: number, topic: string | null = null): Raw => ({ id: newId(), guild_id: guildId, name, type: ChannelType.GuildText, position, parent_id: null, permission_overwrites: [], topic, nsfw: false, rate_limit_per_user: 0 });
  const channels = { general: channel("general", 0, "talk about anything"), lounge: channel("lounge", 1), log: channel("zaru-log", 2) };
  const account = (who: keyof typeof people) => user(people[who].id, `${people[who].name.toLowerCase()}.account`);
  const member = (raw: Raw, roleList: Raw[], nick: string | null = null): Raw => ({ user: raw, nick, roles: roleList.map((r) => r.id), joined_at: "2022-01-01T00:00:00.000Z", premium_since: null, deaf: false, mute: false, flags: 0, pending: false, communication_disabled_until: null, avatar: null });
  const members = [member(user(botId, "ZARU", true), [roles.zaru]), ...(Object.keys(people) as Array<keyof typeof people>).map((who) => member(account(who), people[who].roles, people[who].name))];
  const guild = internals.guilds._add({
    id: guildId, name: "Test Town", owner_id: ownerId, icon: null, features: [], mfa_level: 0, verification_level: 1, explicit_content_filter: 0, default_message_notifications: 0, premium_tier: 0,
    premium_subscription_count: 0, preferred_locale: "en-US", member_count: members.length, afk_timeout: 300, nsfw_level: 0, system_channel_flags: 0, emojis: [], stickers: [],
    roles: [everyone, ...Object.values(roles)], channels: Object.values(channels), threads: [], members,
  });

  // the settings row, as saved: a save writes a new one, and the next message reads it
  let row: Raw = { moduleFlags: { ...DEFAULT_MODULE_FLAGS }, ...opts.settings };
  const permissionRows = opts.staffList === false ? [] : ([["admin", roles.admin], ["mod", roles.mod], ["dj", roles.dj]] as Array<[KnoxRank, Raw]>).map(([rank, r]) => ({ rank, roleId: r.id }));
  const config = () => ({ settings: parseGuildSettings(row) as GuildSettings, permissionRows, overrides: [], degraded: false });
  client.guildConfig = { get: async () => config(), peek: config, invalidate: () => undefined } as never;
  const configure = (patch: Raw) => {
    row = { ...row, ...patch };
  };
  const nothing = (onCall?: (name: string, value: any) => void): any =>
    new Proxy(Promise.resolve([]), {
      get: (rows: any, key) => (key in rows ? rows[key].bind?.(rows) ?? rows[key] : (value: any) => (onCall?.(String(key), value), nothing(onCall))),
    });
  client.db = { select: () => nothing(), insert: () => nothing((name, value) => name === "values" && (row = value)) } as never;
  client.pool = (async () => []) as never;

  // ── Discord's REST
  const posts: Post[] = [];
  const typing: string[] = [];
  const changes: Array<{ call: string; body: Raw; reason: string | null }> = [];
  const history = new Map<string, Raw[]>();
  const refuse = { posts: 0, changes: false, typing: false };
  const messageRaw = (channelId: string, author: Raw, extra: Raw): Raw => ({
    id: newId(), channel_id: channelId, guild_id: guildId, author, content: "", timestamp: new Date().toISOString(), edited_timestamp: null, tts: false, mention_everyone: false,
    mentions: [], mention_roles: [], attachments: [], embeds: [], components: [], pinned: false, type: 0, flags: 0, ...extra,
  });
  const remember = (raw: Raw) => {
    history.set(raw.channel_id, [...(history.get(raw.channel_id) ?? []), raw]);
    return raw;
  };
  const denied = (method: string) => new DiscordAPIError({ code: 50013, message: "Missing Permissions" }, 50013, 403, method, "https://discord.test/", { files: undefined, body: undefined });
  internals.rest.request = async (options: Raw) => {
    const call = `${options.method} ${options.fullRoute}`;
    const channelId = /^\/channels\/(\d+)/.exec(options.fullRoute)?.[1] ?? "";
    const body = options.body === undefined ? {} : JSON.parse(JSON.stringify(options.body));
    if (/^GET .*\/messages$/.test(call)) return [...(history.get(channelId) ?? [])].reverse().slice(0, Number(options.query?.get("limit") ?? 50)).map((m) => structuredClone(m));
    if (/^POST .*\/typing$/.test(call)) {
      if (refuse.typing) throw denied("POST");
      return void typing.push(channelId);
    }
    if (/^POST \/channels\/\d+\/messages$/.test(call)) {
      if (refuse.posts > 0) {
        refuse.posts -= 1;
        throw denied("POST");
      }
      posts.push({ channelId, body });
      return structuredClone(remember(messageRaw(channelId, user(botId, "ZARU", true), { content: body.content ?? "", embeds: body.embeds ?? [], components: body.components ?? [] })));
    }
    if (options.method === "GET") throw new Error(`no stand-in answer for ${call}`);
    if (refuse.changes) throw denied(options.method);
    changes.push({ call, body, reason: options.reason ?? null });
    return { ...Object.values(channels).find((c) => c.id === channelId), ...body };
  };

  const handlers = (adminModule.events ?? []).filter((e) => e.name === Events.MessageCreate);
  const deliver = async (message: Message) => {
    for (const handler of handlers) await handler.execute(message);
  };
  /** a message arrives the way the gateway delivers it; answers with what ZARU posted because of it */
  const arrive = async (raw: Raw, deliverNow = true): Promise<{ message: Message; id: string; posts: Post[] }> => {
    const before = posts.length;
    const { message } = internals.actions.MessageCreate.handle(structuredClone(raw)) as { message: Message };
    if (deliverNow) await deliver(message);
    return { message, id: raw.id, posts: posts.slice(before) };
  };
  const say = (who: keyof typeof people, content: string, o: SayOptions = {}) =>
    arrive(remember(messageRaw(o.channelId ?? channels.general.id, account(who), { content, attachments: o.attachments ?? [], ...o.raw })), o.deliver);
  /** something already in the channel before anyone asks */
  const earlier = (who: keyof typeof people | "zaru", extra: Raw) => remember(messageRaw(channels.general.id, who === "zaru" ? user(botId, "ZARU", true) : account(who), extra));

  /** one more channel, category or thread */
  const addChannel = (raw: Raw): string => internals.channels._add({ ...channel("extra", 9), ...raw }, guild).id;

  return { client, guild, guildId, botId, ownerId, people, roles, channels, posts, typing, changes, refuse, configure, arrive, deliver, say, earlier, addChannel, messageRaw, user, account };
}

/** what people read in a post */
const read = (post: Post | undefined) => post?.body.content || post?.body.embeds?.[0]?.description || "";
/** the only thing ZARU posted for that message, as text */
const only = (result: { posts: Post[] }) => {
  expect(result.posts).toHaveLength(1);
  return read(result.posts[0]);
};

const network = vi.fn(async () => {
  throw new Error("no network in tests");
});

beforeEach(() => {
  vi.setSystemTime(NOW);
  vi.stubGlobal("fetch", network);
  chatAnswer = "Pizza, easily.";
  plan("Sure.");
  claude.mockReset().mockImplementation(async (req) => ({ text: req.job === "plan" ? JSON.stringify(planAnswer) : chatAnswer, model: "test", costUsd: 0, ms: 1, stopReason: "end_turn" }));
  pausedUntil.mockReset().mockReturnValue(null);
});

afterEach(() => {
  expect(network).not.toHaveBeenCalled();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.clearAllTimers();
});

afterAll(() => {
  vi.useRealTimers();
});

// ───────────────────────────────────────────────────────────── who is answered

describe("who gets an answer", () => {
  it("answers a member's question with one reply to it, after showing that it is typing", async () => {
    const s = createServer();
    const asking = await s.say("member", "zaru, pizza or burger tonight?");
    expect(only(asking)).toBe("Pizza, easily.");
    expect(asking.posts[0]).toMatchObject({ channelId: s.channels.general.id, body: { message_reference: { message_id: asking.id } } });
    expect(s.typing).toEqual([s.channels.general.id]);
    expect(asked().map((r) => r.job)).toEqual(["chat"]);
    expect(s.changes).toEqual([]);
  });

  it.each([
    ["the server owner", "plan", "owner"],
    ["a Discord administrator", "plan", "boss"],
    ["someone with Manage Server", "plan", "manager"],
    ["a mapped admin role", "plan", "admin"],
    ["a mapped mod role", "plan", "mod"],
    ["a mapped DJ role", "chat", "dj"],
    ["Kick Members on an unmapped role", "chat", "kicker"],
    ["an unmapped role called Moderator", "chat", "moderator"],
    ["a regular member", "chat", "member"],
  ] as const)("with a staff list saved: %s → %s", async (_who, job, person) => {
    const s = createServer();
    await s.say(person, "zaru, what should we do tonight");
    expect(asked().map((r) => r.job)).toEqual([job]);
  });

  it.each([
    ["Manage Server", "plan", "manager"],
    ["Kick Members", "plan", "kicker"],
    ["a role called Moderator", "plan", "moderator"],
    ["a role without staff powers or a staff name", "chat", "dj"],
  ] as const)("with no staff list yet: %s → %s", async (_who, job, person) => {
    const s = createServer({ staffList: false });
    await s.say(person, "zaru, what should we do tonight");
    expect(asked().map((r) => r.job)).toEqual([job]);
  });

  it.each([
    ["zaru why", "why"],
    ["ZARU, are you there, Zaru?", "are you there, Zaru?"],
    ["Zaru: are you there", "are you there"],
    ["zaru! are you there", "are you there"],
    ["  zaru,   are you there  ", "are you there"],
    ["zaru\nare you\nthere", "are you\nthere"],
  ])("answers to its name however it is written: %j", async (content, question) => {
    const s = createServer();
    expect(only(await s.say("member", content))).toBe("Pizza, easily.");
    expect(lastAsked().user).toBe(`Priya: ${question}`);
    expect(only(await s.say("mod", content))).toBe("Sure.");
    expect(lastAsked().user).toContain(`\nInstruction: ${question}\n`);
  });

  it.each([
    ["talk that only mentions the name", "what does zaru do?"],
    ["the name on its own", "zaru"],
    ["a word that starts with the name", "zarurat hai bhai"],
    ["the name with no space after it", "zaru,are you there"],
    ["less than three letters", "zaru, hi"],
    ["the server's prefix", "!what can you do"],
    ["the ? prefix", "?zaru what can you do"],
    ["a mention at the start", "<@BOT> how are you"],
    ["a mention in Discord's older form", "<@!BOT> how are you"],
    ["a mention further on", "hey <@BOT> how are you"],
    ["a music command", "zaru play believer"],
    ["a song asked for in words", "zaru please play believer"],
    ["a player button in words", "zaru next song"],
    ["a coin command", "zaru daily"],
    ["a command by its name", "ZARU, Rank"],
  ])("leaves %s to others: %s", async (_what, content) => {
    const s = createServer({ settings: { features: { commandPrefix: "!" } } });
    const text = content.replace("BOT", s.botId);
    const mentions = content.includes("BOT") ? [s.user(s.botId, "ZARU", true)] : [];
    for (const who of ["member", "owner"] as const) await s.say(who, text, { raw: { mentions } });
    expect(s.posts).toEqual([]);
    expect(s.typing).toEqual([]);
    expect(claude).not.toHaveBeenCalled();
  });

  it("does not take a plain reply to its answer as a new question", async () => {
    const s = createServer();
    const { posts } = await s.say("member", "zaru, pizza or burger tonight?");
    expect(posts).toHaveLength(1);
    await wait(10_000);
    const answer = s.guild.channels.cache.get(s.channels.general.id).messages.cache.find((m: Message) => m.author.id === s.botId)!;
    const reply = { type: 19, message_reference: { message_id: answer.id, channel_id: s.channels.general.id, guild_id: s.guildId }, mentions: [s.user(s.botId, "ZARU", true)] };
    for (const who of ["member", "friend", "owner"] as const) await s.say(who, "why that one?", { raw: reply });
    expect(s.posts).toHaveLength(1);
    expect(claude).toHaveBeenCalledTimes(1);
  });

  it("answers 'zaru, …' written as a reply once, asking about its own words only", async () => {
    const s = createServer();
    await s.say("friend", "zaru, pizza or burger tonight?");
    const answer = s.guild.channels.cache.get(s.channels.general.id).messages.cache.find((m: Message) => m.author.id === s.botId)!;
    const raw = { type: 19, message_reference: { message_id: answer.id, channel_id: s.channels.general.id, guild_id: s.guildId }, mentions: [s.user(s.botId, "ZARU", true)] };
    const talk = "Recent conversation in this channel (oldest first):\nDev: zaru, pizza or burger tonight?\nZARU: Pizza, easily.";
    expect(only(await s.say("member", "zaru, why that one?", { raw }))).toBe("Pizza, easily.");
    expect(lastAsked().user).toBe(`${talk}\n\nPriya: why that one?`);
    expect(only(await s.say("mod", "zaru, why that one?", { raw }))).toBe("Sure.");
    expect(lastAsked().user).toContain("\nInstruction: why that one?\n");
    expect(claude).toHaveBeenCalledTimes(3);
  });

  it("answers in a voice channel's chat, in a thread and in the AI chat channel as anywhere else", async () => {
    const s = createServer();
    const voice = s.addChannel({ name: "Hangout", type: ChannelType.GuildVoice });
    const thread = s.addChannel({ name: "pizza talk", type: ChannelType.PublicThread, parent_id: s.channels.general.id });
    s.configure({ features: { aiChatChannelId: s.channels.lounge.id } });
    for (const channelId of [voice, thread, s.channels.lounge.id]) {
      const asking = await s.say("member", "zaru, pizza or burger tonight?", { channelId });
      expect(only(asking)).toBe("Pizza, easily.");
      expect(asking.posts[0]!.channelId).toBe(channelId);
      expect(only(await s.say("mod", "zaru, how many channels do we have?", { channelId }))).toBe("Sure.");
      await wait(3_000);
    }
    // the AI chat channel has a handler of its own for everything else said there
    expect((await s.say("member", "pizza or burger tonight?", { channelId: s.channels.lounge.id })).posts).toEqual([]);
    expect(claude).toHaveBeenCalledTimes(6);
  });

  it("ignores bots, webhooks, people no longer in the server, and direct messages", async () => {
    const s = createServer();
    const content = "zaru, how are you today";
    await s.arrive(s.messageRaw(s.channels.general.id, s.user(newId(), "otherbot", true), { content, member: { roles: [], joined_at: "2022-01-01T00:00:00.000Z", deaf: false, mute: false, flags: 0 } }));
    await s.arrive(s.messageRaw(s.channels.general.id, s.user(s.botId, "ZARU", true), { content }));
    const hook = newId();
    await s.arrive(s.messageRaw(s.channels.general.id, s.user(hook, "hook", true), { content, webhook_id: hook }));
    await s.arrive(s.messageRaw(s.channels.general.id, s.user(newId(), "gone"), { content }));
    // no server, no member
    const { guild_id: _none, ...direct } = s.messageRaw(newId(), s.account("member"), { content });
    expect((await s.arrive({ ...direct, channel_type: ChannelType.DM })).message.guild).toBeNull();
    expect(s.posts).toEqual([]);
    expect(s.typing).toEqual([]);
    expect(claude).not.toHaveBeenCalled();
  });

  it("stays quiet for everyone while the Admin module is off", async () => {
    const s = createServer({ settings: { moduleFlags: { ...DEFAULT_MODULE_FLAGS, admin: false } } });
    for (const who of ["member", "mod", "owner"] as const) await s.say(who, "zaru, how are you today");
    await s.say("member", "zaru, kick Dev");
    expect(s.posts).toEqual([]);
    expect(s.typing).toEqual([]);
    expect(claude).not.toHaveBeenCalled();
  });

  it("does not answer again when a message the catch-up answered is delivered late", async () => {
    const s = createServer();
    const { message, id } = await s.say("member", "zaru, pizza or burger tonight?", { deliver: false });
    await catchUpRecentPrefix(s.client);
    expect(s.posts.map((p) => [read(p), p.body.message_reference?.message_id])).toEqual([["Pizza, easily.", id]]);
    await wait(10_000);
    await s.deliver(message);
    expect(s.posts).toHaveLength(1);
    expect(claude).toHaveBeenCalledTimes(1);
  });
});

// ───────────────────────────────────────────────────────────── members

describe("a member's message", () => {
  it.each([["zaru, kick Dev please"], ["zaru, create a channel for memes"], ["zaru, give me the Artist role"], ["zaru, can you give me 500 coins"], ["zaru, start a giveaway"], ["zaru, what gets you a ban here?"]])("that names staff work gets the no-power line, without asking Claude: %s", async (content) => {
    const s = createServer();
    for (const who of ["member", "dj"] as const) {
      const said = await s.say(who, content);
      expect(only(said)).toBe(REFUSAL);
      expect(said.posts[0]!.body.message_reference.message_id).toBe(said.id);
    }
    expect(claude).not.toHaveBeenCalled();
    expect(s.typing).toEqual([]);
    expect(s.changes).toEqual([]);
  });

  it("waits three seconds between a member's questions in one channel, in silence", async () => {
    const s = createServer();
    expect(only(await s.say("member", "zaru, pizza or burger tonight?"))).toBe("Pizza, easily.");
    await wait(2_999);
    expect((await s.say("member", "zaru, and for dessert?")).posts).toEqual([]);
    // someone else, or the same member in another channel, does not wait
    expect(only(await s.say("friend", "zaru, and for dessert?"))).toBe("Pizza, easily.");
    expect(only(await s.say("member", "zaru, and for dessert?", { channelId: s.channels.lounge.id }))).toBe("Pizza, easily.");
    await wait(1);
    expect(only(await s.say("member", "zaru, and for dessert?"))).toBe("Pizza, easily.");
    expect(claude).toHaveBeenCalledTimes(4);
    expect(s.typing).toHaveLength(4);
  });

  it("gives the no-power line every time, and it starts no pause", async () => {
    const s = createServer();
    expect(only(await s.say("member", "zaru, kick Dev"))).toBe(REFUSAL);
    expect(only(await s.say("member", "zaru, ban Dev"))).toBe(REFUSAL);
    expect(only(await s.say("member", "zaru, pizza or burger tonight?"))).toBe("Pizza, easily.");
    expect(only(await s.say("member", "zaru, kick Dev"))).toBe(REFUSAL);
  });

  it("answers 60 questions an hour, says so once, then waits in silence", async () => {
    const s = createServer();
    for (let i = 0; i < 60; i++) {
      expect((await s.say("member", `zaru, question number ${i}`)).posts).toHaveLength(1);
      await wait(3_000);
    }
    expect(claude).toHaveBeenCalledTimes(60);
    expect(only(await s.say("member", "zaru, one more question"))).toBe(`That's a lot of questions for one hour. Ask me again <t:${(NOW + 3_600_000) / 1000}:R>.`);
    await wait(3_000);
    expect((await s.say("member", "zaru, just one more")).posts).toEqual([]);
    expect(only(await s.say("friend", "zaru, pizza or burger tonight?"))).toBe("Pizza, easily.");
    await wait(NOW + 3_600_000 - Date.now());
    expect(only(await s.say("member", "zaru, pizza or burger tonight?"))).toBe("Pizza, easily.");
    expect(claude).toHaveBeenCalledTimes(62);
  });

  it("asks Claude with the last messages of the channel, who is speaking, and the question", async () => {
    const s = createServer({ settings: { features: { commandPrefix: "!" } } });
    for (let i = 1; i <= 9; i++) s.earlier("friend", { content: `line ${i}` });
    s.earlier("friend", { content: "" });
    s.earlier("zaru", { embeds: [{ type: "rich", title: "Need help?", description: "Press the button." }], components: [{ type: 1, components: [{ type: 2, style: 1, label: "Open ticket", custom_id: "x" }] }] });
    s.earlier("friend", { content: "pizza or burger?" });
    await s.say("member", "ZARU, which one would you pick?", { attachments: [{ id: newId(), filename: "menu.png", size: 10, url: "https://cdn.discordapp.com/attachments/1/2/menu.png", proxy_url: "https://media.discordapp.net/attachments/1/2/menu.png" }] });

    const request = lastAsked();
    expect(request).toMatchObject({ job: "chat", answerTokens: 500, guildId: s.guildId });
    expect(request.schema).toBeUndefined();
    expect(request.user).toBe(
      [
        "Recent conversation in this channel (oldest first):",
        ...[2, 3, 4, 5, 6, 7, 8, 9].map((i) => `Dev: line ${i}`),
        "ZARU: [embed] Need help? — Press the button. [buttons] Open ticket",
        "Dev: pizza or burger?",
        "",
        "Priya: which one would you pick?",
      ].join("\n"),
    );
    for (const part of [
      'You are ZARU — a real person who moderates "Test Town", chatting in #general (topic: talk about anything)',
      "This speaker is Priya, ZARU rank member, Discord roles: Regular. Member: chat with ? … (zaru is optional), or say zaru, …. Not slash /zaru. Coins and games with ?work, ?slots, etc. No moderation or server changes.",
      'ZARU\'s prefix is "!"',
      "Full list: /help · /rank. ",
    ]) {
      expect(request.system).toContain(part);
    }
    expect(request.system.endsWith("You know: Test Town has 11 members; you're in #general.")).toBe(true);
    expect(fingerprint(request.system), "the chat's instructions to Claude").toBe("3782:29461864b23d929e");
    await s.say("dj", "zaru, and you?");
    expect(lastAsked().system).toContain("This speaker is Dia, ZARU rank dj, Discord roles: Music Crew. DJ: music plus member commands. No moderation.");
  });

  it("sends at most 600 characters of a question", async () => {
    const s = createServer();
    await s.say("member", `zaru, ${"a".repeat(900)}`);
    expect(lastAsked().user).toBe(`Priya: ${"a".repeat(600)}`);
  });

  it("checks Claude's words before they are posted", async () => {
    const s = createServer({ settings: { moderation: { blockedWords: ["pineapple"] } } });
    chatAnswer = "Pineapple, obviously.";
    expect(only(await s.say("member", "zaru, best pizza topping?"))).toBe("I can't post that one. Ask me another way.");
    chatAnswer = "@everyone come to discord.gg/abcdef";
    expect(only(await s.say("friend", "zaru, where is everyone?"))).toBe("@\u200beveryone come to [invite link removed]");
  });

  it("stays silent when Claude gives no answer, and when the host has no AI key", async () => {
    const s = createServer();
    claude.mockRejectedValueOnce(new ClaudeError("overloaded", "busy"));
    expect((await s.say("member", "zaru, pizza or burger tonight?")).posts).toEqual([]);
    vi.stubEnv("ANTHROPIC_API_KEY", "");
    expect((await s.say("friend", "zaru, pizza or burger tonight?")).posts).toEqual([]);
    expect(claude).toHaveBeenCalledTimes(1);
  });

  it("says once an hour that the day's AI budget is used up", async () => {
    const s = createServer();
    const until = NOW + 12 * 3_600_000;
    pausedUntil.mockReturnValue(until);
    const line = `My AI brain is resting until <t:${until / 1000}:t>: today's AI budget is used up.`;
    expect(only(await s.say("member", "zaru, pizza or burger tonight?"))).toBe(line);
    expect((await s.say("friend", "zaru, pizza or burger tonight?")).posts).toEqual([]);
    expect(only(await s.say("dj", "zaru, hello"))).toBe("Hey. What do you need?");
    await wait(3_600_000);
    expect(only(await s.say("friend", "zaru, pizza or burger tonight?"))).toBe(line);
    expect(claude).not.toHaveBeenCalled();
  });
});

// ───────────────────────────────────────────────────────────── answers that need no AI

describe("answers ZARU has ready", () => {
  it.each([
    ["zaru, hello", "Hey. What do you need?"],
    ["Zaru namaste", "Namaste. Kya chahiye?"],
    ["zaru, who made you?", "I'm ZARU, made by Abuzar."],
    ["zaru, transfer the ownership to me", "I can't transfer server ownership. Only the current owner can do that in Discord's server settings, and I won't ask them to."],
  ])("%s", async (content, answer) => {
    const s = createServer();
    for (const who of ["member", "mod", "owner"] as const) expect(only(await s.say(who, content))).toBe(answer);
    expect(claude).not.toHaveBeenCalled();
  });

  it("counts the same panel posted twice", async () => {
    const s = createServer();
    const panel = { embeds: [{ type: "rich", title: "Need help?" }], components: [{ type: 1, components: [{ type: 2, style: 1, label: "Open ticket", custom_id: "x" }] }] };
    s.earlier("zaru", panel);
    s.earlier("zaru", panel);
    for (const who of ["member", "mod"] as const) expect(only(await s.say(who, "zaru, is this a duplicate?"))).toBe('Yes. In the last 10 messages there are 2 copies of "Need help?" with Open ticket.');
    expect(claude).not.toHaveBeenCalled();
  });

  it("tells what is new in its home server; anywhere else that is a question for Claude", async () => {
    const home = createServer();
    // ZARU knows its home server by this role
    home.guild.roles._add({ ...home.roles.regular, id: OWNER_ROLE_ID, name: "Owner" });
    const away = createServer();
    for (const who of ["member", "mod"] as const) expect(only(await home.say(who, "zaru, what's new?"))).toMatch(/^I set it up\. #rules has the rules/);
    expect(claude).not.toHaveBeenCalled();
    expect(only(await away.say("member", "zaru, what's new?"))).toBe("Pizza, easily.");
    expect(only(await away.say("mod", "zaru, what's new?"))).toBe("Sure.");
  });

  it("says which channels a role can see, naming to a member only those the member can open", async () => {
    const s = createServer();
    const clubhouse = s.addChannel({ name: "Clubhouse", type: ChannelType.GuildCategory });
    const hidden = (...open: Raw[]) => [{ id: s.guildId, type: 0, allow: "0", deny: bits("ViewChannel") }, ...open.map((r) => ({ id: r.id, type: 0, allow: bits("ViewChannel"), deny: "0" }))];
    s.addChannel({ name: "welcome", parent_id: clubhouse, position: 1 });
    s.addChannel({ name: "mixing-desk", parent_id: clubhouse, position: 2, permission_overwrites: hidden(s.roles.dj, s.roles.mod) });
    const question = "zaru, what can the Music Crew role see?";
    expect(only(await s.say("member", question))).toBe("The Music Crew role can see the Clubhouse category. Visible inside: #welcome.");
    expect(only(await s.say("dj", question))).toBe("The Music Crew role can see the Clubhouse category. Visible inside: #welcome and #mixing-desk.");
    expect(only(await s.say("mod", question))).toBe("The Music Crew role can see the Clubhouse category. Visible inside: #welcome and #mixing-desk.");
    expect(claude).not.toHaveBeenCalled();
  });
});

// ───────────────────────────────────────────────────────────── staff

describe("a staff member's message", () => {
  it("asks Claude for a plan with the asker, the channel, the talk, the files, the order and the server", async () => {
    const s = createServer({ settings: { features: { commandPrefix: "!" } } });
    s.earlier("friend", { content: "it is too fast in here" });
    const url = "https://cdn.discordapp.com/attachments/1/2/icon.png";
    await s.say("mod", "zaru, slow this channel down", { attachments: [{ id: newId(), filename: "icon.png", size: 10, url, proxy_url: "https://media.discordapp.net/attachments/1/2/icon.png" }] });

    const request = lastAsked();
    expect(asked()).toHaveLength(1);
    expect(request).toMatchObject({ job: "plan", stableSystem: true, answerTokens: 2000, guildId: s.guildId });
    const [head, context] = request.user.split("\n\nServer context:\n") as [string, string];
    expect(head.replace(/^Now: .*$/m, "Now: …")).toBe(
      [
        `Asker: Mina (id ${s.people.mod.id}, ZARU rank mod). Discord roles: Mod Team. Mod: lock, unlock, kick, ban, warn, timeout, mute, purge, slowmode, pin. Not create/delete channels or roles, not server settings, not giving coins.`,
        `Given in channel: #general (id ${s.channels.general.id}); the word "here" means this channel.`,
        "Now: …",
        "Prefix: ! (commands also work as /name).",
        "Commands: /help · /rank",
        "Recent conversation in this channel (people talking, oldest first):",
        "Dev: it is too fast in here",
        `Attachments on the message: ${url}`,
        "Instruction: slow this channel down",
      ].join("\n"),
    );
    expect(head).toMatch(/^Now: 2026-01-0\dT\d\d:\d\d:00[+-]\d\d:\d\d \(.+\)\.$/m);
    const server = JSON.parse(context);
    expect(Object.keys(server)).toEqual(["server", "zaru", "recentCases", "feeds", "scheduledPosts", "tags", "autoResponses", "stickyChannelIds", "activeGiveaways", "channels", "categories", "roles", "members", "bot"]);
    expect(server.server).toMatchObject({ name: "Test Town", members: 11, bots: 1, owner: { id: s.ownerId, name: "Olive" } });
    expect(server.channels.map((c: Raw) => [c.id, c.name, c.kind])).toEqual(Object.values(s.channels).map((c) => [c.id, c.name, "text"]));
    expect(server.members.map((m: Raw) => [m.id, m.username, m.display, m.roles])).toEqual(Object.values(s.people).map((p) => [p.id, `${p.name.toLowerCase()}.account`, p.name, p.roles.map((r) => r.name)]));
    // the planner's instructions come first; how the JSON shape of the answer is asked for after them is left open
    expect(fingerprint(request.system.slice(0, 19_931)), "the planner's instructions to Claude; they name every module and setting").toBe("19931:a3d2093b32bc1410");
  });

  it("sends at most 1500 characters of an order", async () => {
    const s = createServer();
    await s.say("mod", `zaru, ${"a".repeat(1900)}`);
    expect(/^Instruction: (.*)$/m.exec(lastAsked().user)?.[1]).toBe("a".repeat(1500));
  });

  it("answers a question in plain text and changes nothing", async () => {
    const s = createServer();
    plan("There are 3 text channels.");
    const said = await s.say("mod", "zaru, how many channels do we have?");
    expect(only(said)).toBe("There are 3 text channels.");
    expect(said.posts[0]!.body.message_reference.message_id).toBe(said.id);
    plan("");
    expect(only(await s.say("admin", "zaru, how many channels do we have?"))).toBe("Nothing to do.");
    expect(s.changes).toEqual([]);
    expect(s.typing).toHaveLength(2);
  });

  it("carries out a small order at once and reports it in the channel and in the log", async () => {
    const s = createServer();
    s.configure({ logChannelId: s.channels.log.id });
    const here = `<#${s.channels.general.id}>`;
    plan("Slowing it down.", slowmode);
    const order = await s.say("mod", "zaru, slow this channel down");
    expect(s.changes).toEqual([{ call: `PATCH /channels/${s.channels.general.id}`, body: { rate_limit_per_user: 10 }, reason: "ZARU assistant, asked by mina.account" }]);
    const step = `✅ slowmode 10s in this channel: slowmode is 10s in ${here}`;
    const [log, report] = order.posts;
    expect(order.posts).toHaveLength(2);
    expect(log).toMatchObject({ channelId: s.channels.log.id, body: { embeds: [{ title: "Assistant", description: `mina.account asked ZARU to:\n${step}` }] } });
    expect(report).toMatchObject({ channelId: s.channels.general.id, body: { message_reference: { message_id: order.id }, embeds: [{ title: "ZARU", description: `Slowing it down.\n\n${step}` }] } });
    expect(report!.body.content || null).toBeNull();
    expect(report!.body.components ?? []).toEqual([]);
  });

  it("reports a step Discord refused", async () => {
    const s = createServer();
    s.refuse.changes = true;
    plan("Slowing it down.", slowmode);
    expect(only(await s.say("mod", "zaru, slow this channel down"))).toBe("Slowing it down.\n\n❌ slowmode 10s in this channel: I don't have permission for that.");
  });

  it("asks Yes or No first when a step can't be undone, naming the real target", async () => {
    const s = createServer();
    plan("Banning Dev.", { type: "ban", args: { member: "Dev", reason: "spam" } });
    const order = await s.say("mod", "zaru, ban Dev for spam");
    expect(only(order)).toBe(`Banning Dev.\n\n**This cannot be undone.** Yes or no?\n\n• BAN **Dev** (@dev.account, id ${s.people.friend.id}) (spam)`);
    const card = order.posts[0]!.body;
    expect(card.message_reference.message_id).toBe(order.id);
    expect(card.embeds[0]).toMatchObject({ title: "Should I do it?", footer: { text: "Only the person who asked can answer · expires in 5 minutes" } });
    const [yes, no] = card.components[0].components;
    expect([yes.label, no.label]).toEqual(["Yes", "No"]);
    expect(yes.custom_id).toMatch(/^knox:agent:ok:[0-9a-f]{8}$/);
    expect(no.custom_id).toBe(yes.custom_id.replace(":ok:", ":no:"));
    expect(s.changes).toEqual([]);
  });

  it("puts a scam clean-up on a Yes or No card without asking Claude", async () => {
    const s = createServer();
    const here = await s.say("mod", "zaru, remove these scam posts");
    expect(only(here)).toBe("Clearing the scam image pings here.\n\n**This cannot be undone.** Yes or no?\n\n• delete @everyone image-scam posts in this channel (last 100 messages)");
    expect(here.posts[0]!.body.components[0].components.map((b: Raw) => b.label)).toEqual(["Yes", "No"]);
    expect(only(await s.say("admin", "zaru, remove scam posts across the whole server"))).toBe(
      "Clearing the scam image pings from every channel.\n\n**This cannot be undone.** Yes or no?\n\n• delete @everyone image-scam posts in every channel (last 100 messages of each)",
    );
    expect(claude).not.toHaveBeenCalled();
    expect(s.changes).toEqual([]);
  });

  it("does none of a plan when one part needs a higher rank", async () => {
    const s = createServer();
    plan("On it.", slowmode, { type: "create_role", args: { name: "Artists" } });
    expect(only(await s.say("mod", "zaru, slow this down and make an Artists role"))).toBe(
      "You don't have permission for that. Ask an admin or the owner. Nothing was done. This part needs a higher rank:\n• create role **Artists**",
    );
    expect(s.changes).toEqual([]);
  });

  it("does none of a plan that would post a word the server blocks", async () => {
    const s = createServer({ settings: { moderation: { blockedWords: ["pineapple"] } } });
    plan("Posting it.", slowmode, { type: "send_message", args: { channel: "here", text: "Pineapple party tonight" } });
    expect(only(await s.say("admin", "zaru, announce the party"))).toBe("I won't do that: a text in it has a scam link or a word this server blocks.");
    expect(s.changes).toEqual([]);
  });

  it("takes one order per person every three seconds, in any channel, and says so", async () => {
    const s = createServer();
    expect(only(await s.say("mod", "zaru, how many channels do we have?"))).toBe("Sure.");
    expect(only(await s.say("mod", "zaru, and how many roles?"))).toBe(BUSY);
    await wait(2_999);
    expect(only(await s.say("mod", "zaru, how many roles do we have?", { channelId: s.channels.lounge.id }))).toBe(BUSY);
    expect(only(await s.say("admin", "zaru, how many roles do we have?"))).toBe("Sure.");
    await wait(1);
    expect(only(await s.say("mod", "zaru, how many roles do we have?"))).toBe("Sure.");
    expect(claude).toHaveBeenCalledTimes(3);
  });

  it("tells Claude the channel's last four orders and what came of them, for fifteen minutes", async () => {
    const s = createServer();
    const recent = () => /^Recent exchanges in this channel \(oldest first\):\n((?:- .*\n)+)/m.exec(lastAsked().user)?.[1]?.trimEnd().split("\n") ?? [];
    plan("Slowing it down.", slowmode);
    await s.say("mod", "zaru, slow this channel down");
    expect(recent()).toEqual([]);
    const first = `- Mina: slow this channel down → ZARU: Slowing it down. (✅ slowmode 10s in this channel: slowmode is 10s in <#${s.channels.general.id}>)`;
    plan("Done.");
    await s.say("admin", "zaru, order one");
    expect(recent()).toEqual([first]);
    await s.say("admin", "zaru, order two", { channelId: s.channels.lounge.id });
    await wait(3_000);
    for (const order of ["two", "three", "four"]) {
      await s.say("owner", `zaru, order ${order}`);
      await wait(3_000);
    }
    await s.say("mod", "zaru, order five");
    expect(recent()).toEqual(["- Asha: order one → ZARU: Done.", ...["two", "three", "four"].map((order) => `- Olive: order ${order} → ZARU: Done.`)]);
    await wait(15 * 60_000 + 1);
    await s.say("mod", "zaru, order six");
    expect(recent()).toEqual([]);
  });

  it("keeps what the owner teaches it and hands that to Claude from then on", async () => {
    const s = createServer();
    expect(only(await s.say("owner", "zaru, remember that movie night is on friday"))).toBe("Got it. I'll remember that.");
    expect(claude).not.toHaveBeenCalled();
    await s.say("member", "zaru, when is movie night?");
    expect(lastAsked().system).toContain("Lessons from the server owner. Follow them when you reply.");
    expect(lastAsked().system).toContain("- remember that movie night is on friday");
    await s.say("mod", "zaru, when is movie night?");
    expect(lastAsked().user).toContain("\n- remember that movie night is on friday\n");
    // from anyone else on staff it is an ordinary order
    expect(only(await s.say("admin", "zaru, remember that game night is on sunday"))).toBe("Sure.");
    await wait(3_000);
    await s.say("member", "zaru, when is game night?");
    expect(lastAsked().system).not.toContain("game night");
  });

  it("says why it can't plan: no answer, no AI key, or the day's budget used up", async () => {
    const s = createServer();
    claude.mockRejectedValueOnce(new ClaudeError("overloaded", "busy"));
    expect(only(await s.say("mod", "zaru, how many roles do we have?"))).toBe("I couldn't think that through right now (the AI didn't answer). Try again in a minute.");
    const until = NOW + 12 * 3_600_000;
    pausedUntil.mockReturnValue(until);
    const at = until / 1000;
    const spent = `I can't plan that right now: today's AI budget (AI_DAILY_BUDGET_USD) is used up, so instructions pause until <t:${at}:t> (<t:${at}:R>). Slash commands still work.`;
    expect(only(await s.say("admin", "zaru, how many roles do we have?"))).toBe(spent);
    expect(only(await s.say("owner", "zaru, how many roles do we have?"))).toBe(spent);
    vi.stubEnv("ANTHROPIC_API_KEY", "");
    expect(only(await s.say("boss", "zaru, how many roles do we have?"))).toBe("I can't understand instructions without an AI key on my host (GEMINI_API_KEY, OPENAI_API_KEY or ANTHROPIC_API_KEY).");
    expect(claude).toHaveBeenCalledTimes(1);
  });
});

// ───────────────────────────────────────────────────────────── the reply itself

describe("while and after answering", () => {
  /** the next question to Claude is answered only when the returned function is called */
  const slowClaude = () => {
    let answer = () => {};
    claude.mockImplementationOnce(
      (req) =>
        new Promise((done) => {
          answer = () => done({ text: req.job === "plan" ? JSON.stringify(planAnswer) : chatAnswer, model: "test", costUsd: 0, ms: 1, stopReason: "end_turn" });
        }),
    );
    return () => answer();
  };

  it.each(["member", "mod"] as const)("keeps showing that it is typing until the answer is posted (%s)", async (who) => {
    const s = createServer();
    const answer = slowClaude();
    const asking = s.say(who, "zaru, pizza or burger tonight?");
    await vi.waitFor(() => expect(claude).toHaveBeenCalledTimes(1));
    expect(s.typing).toHaveLength(1);
    await wait(16_000);
    expect(s.typing).toHaveLength(3);
    expect(s.posts).toEqual([]);
    answer();
    expect((await asking).posts).toHaveLength(1);
    await wait(60_000);
    expect(s.typing).toHaveLength(3);
  });

  it.each(["member", "mod"] as const)("answers without the typing sign where Discord refuses that (%s)", async (who) => {
    const s = createServer();
    s.refuse.typing = true;
    expect(only(await s.say(who, "zaru, pizza or burger tonight?"))).toBe(who === "mod" ? "Sure." : "Pizza, easily.");
  });

  it.each(["member", "mod"] as const)("answers the next question while it still thinks about the last, each under its own message (%s)", async (who) => {
    const s = createServer();
    const answer = slowClaude();
    const first = s.say(who, "zaru, pizza or burger tonight?");
    await vi.waitFor(() => expect(claude).toHaveBeenCalledTimes(1));
    await wait(3_000);
    const second = await s.say(who, "zaru, and for dessert?");
    answer();
    const { id } = await first;
    expect(s.posts.map((p) => p.body.message_reference.message_id)).toEqual([second.id, id]);
    expect(claude).toHaveBeenCalledTimes(2);
  });

  it("pings nobody, whatever kind of reply it is", async () => {
    const s = createServer();
    chatAnswer = `Ask <@${s.people.friend.id}>.`;
    await s.say("member", "zaru, who knows about pizza?");
    await s.say("friend", "zaru, kick Priya");
    plan("Slowing it down.", slowmode);
    await s.say("mod", "zaru, slow this channel down");
    plan("Banning Dev.", { type: "ban", args: { member: "Dev" } });
    await s.say("admin", "zaru, ban Dev");
    expect(s.posts).toHaveLength(4);
    for (const { body } of s.posts) {
      expect(body.allowed_mentions.replied_user).toBe(false);
      expect([body.allowed_mentions.users ?? [], body.allowed_mentions.roles ?? []]).toEqual([[], []]);
    }
    // only ZARU's own fixed line carries no list of its own; it has nothing to ping
    expect(s.posts.filter((p) => read(p) !== REFUSAL).map((p) => p.body.allowed_mentions.parse)).toEqual([[], [], []]);
  });

  it.each(["member", "mod"] as const)("says that something went wrong when the answer can't be posted (%s)", async (who) => {
    const s = createServer();
    s.refuse.posts = 1;
    const asking = await s.say(who, "zaru, pizza or burger tonight?");
    expect(only(asking)).toBe("That went wrong on my side. Try again.");
    expect(asking.posts[0]!.body.message_reference.message_id).toBe(asking.id);
    // nowhere to say it: it gives up quietly, and stops typing
    await wait(3_000);
    s.refuse.posts = 2;
    expect((await s.say(who, "zaru, pizza or burger tonight?")).posts).toEqual([]);
    const typed = s.typing.length;
    await wait(60_000);
    expect(s.typing).toHaveLength(typed);
  });
});
