// AI_AGENT=off, the staff assistant (lib/assistant/run.ts) and the one-question JSON calls it plans with
// (lib/ai-json.ts): what someone in Discord gets back, what is done to the server, and what Claude is asked.
// Everything here holds with the AI brain switched off, before and after it is wired in. The server is made of real
// discord.js objects with a recording REST, Claude is a fake behind lib/claude.ts, and nothing leaves the machine.
import { createHash } from "node:crypto";
import { rmSync } from "node:fs";
import { ChannelType, ClientUser, PermissionFlagsBits, PermissionsBitField, SlashCommandBuilder, type GuildMember, type GuildTextBasedChannel } from "discord.js";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseGuildSettings, type GuildSettings } from "@knox/config";
import { KnoxClient } from "../../../client.js";
import { loadingStandIn } from "../../../config/guild-cache.js";
import type { CommandOverrideRow, PermissionRoleRow } from "../../../types.js";
import { askJson, askText } from "../../ai-json.js";
import { classifyMessage } from "../../ai-moderation.js";
import { ACTION_TYPES, type ActionType } from "../../assistant/actions.js";
import { OWNER_MOD_USER_IDS, OWNER_ROLE_ID } from "../../assistant/owner-mod.js";
import { handleInstruction, mayCommand, runPending } from "../../assistant/run.js";
import { ClaudeError, askClaude, type ClaudeFailure } from "../../claude.js";
import { analyzeServer } from "../../server-brain.js";
import type { ServerSnapshot } from "../../server-scan.js";

type Raw = Record<string, any>;

// before anything is imported: the brain is off, the day's spend goes to a scratch file, and the log stays quiet
const env = await vi.hoisted(async () => {
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "zaru-planner-baseline-"));
  process.env.AI_AGENT = "off";
  process.env.AI_SPEND_FILE = join(dir, "spend.json");
  process.env.LOG_LEVEL = "silent";
  // read once at import: the default Gemini models, whatever this machine has set
  delete process.env.GEMINI_CHAT_MODEL;
  delete process.env.GEMINI_FAST_MODEL;
  return { dir };
});

/** what the fake Claude was asked, with the model and effort that job runs on, and the answers it gives in turn */
const claude = vi.hoisted(() => ({ asked: [] as any[], answers: [] as unknown[] }));
vi.mock("../../claude.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../claude.js")>();
  return {
    ...real,
    askClaude: vi.fn(async (req: Parameters<typeof real.askClaude>[0]) => {
      const model = real.modelFor(req.job);
      claude.asked.push({ ...req, model, effort: real.effortFor(req.job) });
      const next = claude.answers.shift();
      if (next instanceof Error) throw next;
      return { text: typeof next === "string" ? next : JSON.stringify(next ?? {}), model, costUsd: 0, ms: 1, stopReason: "end_turn" };
    }),
  };
});

/** the API behind the SDK, for the tests that look at the request itself: every request, and how it is answered */
const api = vi.hoisted(() => ({ requests: [] as Array<{ body: any; headers: Headers }>, answer: null as null | ((body: any) => Response) }));
vi.mock("@anthropic-ai/sdk", async (importOriginal) => {
  const real = await importOriginal<any>();
  class LocalAnthropic extends real.default {
    constructor(options: object) {
      super({
        ...options,
        baseURL: "http://claude.test",
        fetch: async (_url: unknown, init: RequestInit) => {
          const body = JSON.parse(String(init.body));
          api.requests.push({ body, headers: new Headers(init.headers) });
          return api.answer!(body);
        },
      });
    }
  }
  return { ...real, default: LocalAnthropic };
});

afterAll(() => rmSync(env.dir, { recursive: true, force: true }));

// ───────────────────────────────────────────────────────────── the server

const P = PermissionFlagsBits;
type Perm = keyof typeof PermissionFlagsBits;
const bits = (...names: Perm[]) => names.reduce((sum, name) => sum | P[name], 0n).toString();

const ID = {
  guild: "110000000000000001",
  bot: "120000000000000001",
  // people
  owner: "130000000000000001",
  admin: "130000000000000002",
  mod: "130000000000000003",
  mod2: "130000000000000004",
  manager: "130000000000000005",
  dj: "130000000000000006",
  rahul: "130000000000000007",
  // roles, lowest first
  memberRole: "140000000000000001",
  djRole: "140000000000000002",
  managerRole: "140000000000000003",
  modRole: "140000000000000004",
  adminRole: "140000000000000005",
  zaruRole: "140000000000000006",
  // channels
  community: "150000000000000001",
  general: "150000000000000002",
  news: "150000000000000003",
  log: "150000000000000004",
  lounge: "150000000000000005",
} as const;

const EVERYDAY: Perm[] = ["ViewChannel", "SendMessages", "ReadMessageHistory"];
const MOD_PERMS: Perm[] = ["KickMembers", "BanMembers", "ModerateMembers", "ManageMessages", "ManageChannels", "ManageRoles", "MoveMembers", "MuteMembers"];
const ZARU_PERMS: Perm[] = [...EVERYDAY, ...MOD_PERMS, "ManageGuild", "ManageNicknames", "EmbedLinks", "AttachFiles"];

type Call = { method: string; route: string; body: any; reason: string | null };

/** one server with an owner, an admin, two mods, someone with Manage Server, a DJ and a member, and ZARU above them all but the owner */
function makeServer() {
  const client = new KnoxClient();
  const internals = client as any;
  const user = (id: string, username: string, name: string | null, bot = false): Raw => ({ id, username, global_name: name, discriminator: "0", avatar: null, bot, public_flags: 0 });
  const zaru = user(ID.bot, "ZARU", null, true);
  internals.user = Reflect.construct(ClientUser, [client, zaru]);
  client.users.cache.set(ID.bot, internals.user);

  const role = (id: string, name: string, position: number, perms: Perm[], extra: Raw = {}): Raw => ({ id, name, position, permissions: bits(...perms), color: 0, colors: { primary_color: 0 }, hoist: false, managed: false, mentionable: false, flags: 0, ...extra });
  const guild = internals.guilds._add({
    id: ID.guild,
    name: "Test Lounge",
    owner_id: ID.owner,
    icon: null,
    features: [],
    mfa_level: 0,
    verification_level: 1,
    explicit_content_filter: 0,
    default_message_notifications: 0,
    premium_tier: 0,
    premium_subscription_count: 0,
    preferred_locale: "en-US",
    member_count: 8,
    afk_timeout: 300,
    nsfw_level: 0,
    system_channel_flags: 0,
    emojis: [],
    stickers: [],
    channels: [],
    threads: [],
    members: [],
    roles: [
      role(ID.guild, "@everyone", 0, EVERYDAY),
      role(ID.memberRole, "Member", 1, []),
      role(ID.djRole, "Music Host", 2, []),
      role(ID.managerRole, "Manager", 3, ["ManageGuild"]),
      role(ID.modRole, "Guard", 5, MOD_PERMS),
      role(ID.adminRole, "Captain", 8, ["Administrator"]),
      role(ID.zaruRole, "ZARU", 10, ZARU_PERMS, { managed: true, tags: { bot_id: ID.bot } }),
    ],
  }) as import("discord.js").Guild;

  const join = (raw: Raw, roles: string[]): GuildMember =>
    internals.guilds.cache.get(ID.guild).members._add({ user: raw, nick: null, roles, joined_at: "2025-01-01T00:00:00.000Z", premium_since: null, deaf: false, mute: false, flags: 0, pending: false, communication_disabled_until: null, avatar: null });
  const people = {
    owner: join(user(ID.owner, "olivia", "Olivia"), []),
    admin: join(user(ID.admin, "adam", "Adam"), [ID.adminRole]),
    mod: join(user(ID.mod, "mina", "Mina"), [ID.modRole]),
    mod2: join(user(ID.mod2, "milo", "Milo"), [ID.modRole]),
    manager: join(user(ID.manager, "greta", "Greta"), [ID.managerRole]),
    dj: join(user(ID.dj, "dev", "Dev"), [ID.djRole]),
    rahul: join(user(ID.rahul, "rahul", "Rahul"), [ID.memberRole]),
  };
  join(zaru, [ID.zaruRole]);

  const channelRows = new Map<string, Raw>();
  const channel = (id: string, name: string, type: ChannelType, extra: Raw = {}) => {
    const row: Raw = { id, guild_id: ID.guild, name, type, position: channelRows.size, parent_id: null, permission_overwrites: [], topic: null, nsfw: false, rate_limit_per_user: 0, ...extra };
    channelRows.set(id, row);
    return internals.channels._add(structuredClone(row), guild);
  };
  channel(ID.community, "Community", ChannelType.GuildCategory);
  const general = channel(ID.general, "general", ChannelType.GuildText, { parent_id: ID.community }) as GuildTextBasedChannel;
  const news = channel(ID.news, "news", ChannelType.GuildText) as GuildTextBasedChannel;
  channel(ID.log, "log", ChannelType.GuildText);
  channel(ID.lounge, "Lounge", ChannelType.GuildVoice, { bitrate: 64_000, user_limit: 0, rtc_region: null });

  // ── the REST: records everything, and answers like Discord for what these tests do
  const calls: Call[] = [];
  const messages = new Map<string, Raw[]>();
  let next = 0;
  /** a Discord id made now */
  const newId = () => String((BigInt(Date.now() - 1_420_070_400_000) << 22n) + BigInt(++next));
  const newMessage = (channelId: string, author: Raw, body: Raw): Raw => {
    const raw = { id: newId(), channel_id: channelId, guild_id: ID.guild, author, content: "", timestamp: new Date().toISOString(), edited_timestamp: null, tts: false, mention_everyone: false, mentions: [], mention_roles: [], attachments: [], embeds: [], components: [], pinned: false, type: 0, flags: 0, ...body };
    messages.set(channelId, [...(messages.get(channelId) ?? []), raw]);
    return raw;
  };
  const answers: Array<[method: string, route: RegExp, answer: (body: Raw, match: RegExpExecArray, query: URLSearchParams) => unknown]> = [
    ["GET", /^\/channels\/(\d+)\/messages$/, (_b, m, query) => {
      const before = BigInt(query.get("before") ?? "0");
      const there = (messages.get(m[1]!) ?? []).filter((row) => !before || BigInt(row.id) < before);
      return there.reverse().slice(0, Number(query.get("limit") ?? 50));
    }],
    ["POST", /^\/channels\/(\d+)\/messages$/, (b, m) => newMessage(m[1]!, zaru, { content: b.content ?? "", embeds: b.embeds ?? [] })],
    ["POST", /^\/channels\/(\d+)\/messages\/bulk-delete$/, () => undefined],
    ["DELETE", /^\/channels\/\d+\/messages\/\d+$/, () => undefined],
    ["PATCH", /^\/channels\/(\d+)$/, (b, m) => Object.assign(channelRows.get(m[1]!)!, b)],
    ["POST", /^\/guilds\/\d+\/channels$/, (b) => {
      const row = { id: newId(), guild_id: ID.guild, position: channelRows.size, permission_overwrites: [], parent_id: null, ...b };
      channelRows.set(row.id, row);
      return row;
    }],
    ["GET", /^\/guilds\/\d+\/channels$/, () => [...channelRows.values()]],
    ["GET", /^\/guilds\/\d+\/members\/search$/, () => []],
    ["DELETE", /^\/guilds\/\d+\/members\/\d+$/, () => undefined],
    ["DELETE", /^\/guilds\/\d+\/members\/\d+\/roles\/\d+$/, () => undefined],
    ["PUT", /^\/guilds\/\d+\/bans\/\d+$/, () => undefined],
    ["PUT", /^\/channels\/\d+\/permissions\/\d+$/, () => undefined],
    ["POST", /^\/users\/@me\/channels$/, (b) => ({ id: `16${String(b.recipient_id).slice(2)}`, type: ChannelType.DM, recipients: [user(b.recipient_id, "someone", null)], last_message_id: null })],
  ];
  internals.rest.request = async (options: Raw) => {
    const body = options.body === undefined ? undefined : JSON.parse(JSON.stringify(options.body, (_k, v) => (typeof v === "bigint" ? v.toString() : v)));
    calls.push({ method: options.method, route: options.fullRoute, body, reason: options.reason ?? null });
    for (const [method, route, answer] of answers) {
      const match = method === options.method ? route.exec(options.fullRoute) : null;
      if (match) {
        const out = await answer(body ?? {}, match, new URLSearchParams(options.query));
        return out === undefined ? undefined : JSON.parse(JSON.stringify(out));
      }
    }
    throw new Error(`the test server has no answer for ${options.method} ${options.fullRoute}`);
  };

  // ── the database: every list is empty, and an insert is kept and gives back its row
  const chain = (rows: () => unknown[], onCall?: (name: string, args: unknown[]) => void): any =>
    new Proxy(() => undefined, {
      get: (_t, name) => {
        if (name === "then") return (ok: (v: unknown) => unknown, bad: (e: unknown) => unknown) => Promise.resolve(rows()).then(ok, bad);
        return (...args: unknown[]) => {
          onCall?.(String(name), args);
          return chain(rows, onCall);
        };
      },
    });
  const saved: Raw[] = [];
  const write = () => {
    let row: Raw | undefined;
    return chain(
      () => (row ? [row] : []),
      (name, args) => {
        if (name === "values") saved.push((row = { id: 1, ...(args[0] as Raw) }));
      },
    );
  };
  internals.db = { select: () => chain(() => []), insert: write, update: write, delete: write, execute: () => chain(() => []) };
  internals.pool = async () => [];

  const config = {
    settings: parseGuildSettings({}) as GuildSettings,
    permissionRows: [
      { guildId: ID.guild, roleId: ID.modRole, rank: "mod" },
      { guildId: ID.guild, roleId: ID.adminRole, rank: "admin" },
      { guildId: ID.guild, roleId: ID.djRole, rank: "dj" },
    ] as unknown as PermissionRoleRow[],
    overrides: [] as CommandOverrideRow[],
    degraded: false,
  };
  internals.guildConfig = { get: async () => config, peek: () => config, invalidate: () => undefined };
  internals.commands.set("purge", { data: new SlashCommandBuilder().setName("purge").setDescription("Clear messages") });
  internals.commands.set("rank", { data: new SlashCommandBuilder().setName("rank").setDescription("Your level") });

  return {
    client,
    guild,
    people,
    channels: { general, news },
    config,
    saved,
    addRole: (...spec: Parameters<typeof role>) => (guild.roles as any)._add(role(...spec)),
    addChannel: (...spec: Parameters<typeof channel>) => void channel(...spec),
    /** a role has exactly these Discord permissions from now on */
    allow: (roleId: string, ...perms: Perm[]) => void (guild.roles.cache.get(roleId)!.permissions = new PermissionsBitField(perms).freeze()),
    join: (id: string, username: string, name: string, roles: string[]) => join(user(id, username, name), roles),
    /** what changed on Discord: everything ZARU sent but its reads */
    changes: () => calls.filter((c) => c.method !== "GET"),
    say: (channelId: string, author: GuildMember | null, body: Raw) => newMessage(channelId, author ? user(author.id, author.user.username, author.user.globalName) : zaru, body).id as string,
  };
}

let s: ReturnType<typeof makeServer>;

type Reply = Awaited<ReturnType<typeof handleInstruction>>;

type Button = { label: string; custom_id: string; style: number };
/** a reply as the person reads it: plain text, a private note, or a card with its title, text, footer and buttons */
type Seen = { text?: string; note?: string; title?: string; footer?: string; buttons?: Button[] };

function read(reply: Reply | Awaited<ReturnType<typeof runPending>>): Seen {
  if ("error" in reply) return { note: reply.error };
  const { content, embeds, components } = reply as { content?: string; embeds?: any[]; components?: any[] };
  if (!embeds) return { text: content };
  const card = embeds[0].toJSON();
  return {
    title: card.title,
    text: card.description,
    ...(card.footer ? { footer: card.footer.text } : {}),
    ...(components ? { buttons: components.flatMap((row) => row.toJSON().components) } : {}),
  };
}

/** someone gives ZARU an instruction, a while after their last one */
async function tell(who: GuildMember, instruction: string, opts: { in?: GuildTextBasedChannel; attachments?: string[]; messageId?: string } = {}) {
  s.client.assistantCooldown.clear();
  return read(await handleInstruction(s.client, who, opts.in ?? s.channels.general, instruction, opts.attachments, opts.messageId));
}

const plan = (reply: string, ...actions: Array<{ type: string; args?: Raw }>) => ({ reply, actions: actions.map((a) => ({ args: {}, ...a })) });

/** someone presses Yes on a card */
async function pressYes(who: GuildMember, card: Seen) {
  const id = card.buttons!.find((b) => b.label === "Yes")!.custom_id.replace("knox:agent:ok:", "");
  return read(await runPending(s.client, id, who, s.channels.general));
}

const fake = vi.mocked(askClaude).getMockImplementation()!;

beforeEach(() => {
  for (const key of ["AI_PROVIDER", "GEMINI_API_KEY", "OPENAI_API_KEY", "ANTHROPIC_CHAT_MODEL", "AI_MODERATION_SHARE", "CLAUDE_MODEL", "CLAUDE_EFFORT"]) vi.stubEnv(key, "");
  for (const job of ["CHAT", "PLAN", "SCAN", "MODERATION", "AGENT", "ANSWER"]) for (const name of ["MODEL", "EFFORT"]) vi.stubEnv(`CLAUDE_${job}_${name}`, "");
  vi.stubEnv("ANTHROPIC_API_KEY", "k");
  vi.stubEnv("AI_DAILY_BUDGET_USD", "off");
  claude.asked.length = 0;
  claude.answers.length = 0;
  api.requests.length = 0;
  api.answer = null;
  vi.mocked(askClaude).mockImplementation(fake);
  s = makeServer();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

// ───────────────────────────────────────────────────────────── what Claude is asked

/** the planner's instructions as they are today, by length and SHA-256: a change to what the planner is told shows up here */
const PLANNER = { length: 19931, sha256: "a3d2093b32bc14102d9e62814b776c3b67f78a3f5e5e13e839a6dda99f0b189e" };
/** the planner's instructions in a system text; the one thing that may follow them is the JSON format of the answer */
const fingerprint = (system: string) => {
  const told = system.slice(0, PLANNER.length);
  expect(system.slice(PLANNER.length)).toMatch(/^(\nAnswer with [^\n{]*\{"type":"object".*\})?$/);
  return { length: told.length, sha256: createHash("sha256").update(told).digest("hex") };
};

describe("what an instruction sends to Claude", () => {
  it("is one planning question about this server, on the planner's model and effort", async () => {
    claude.answers.push(plan("Sure."));
    await tell(s.people.mod, "is everything fine");
    expect(claude.asked).toHaveLength(1);
    expect(claude.asked[0]).toMatchObject({ job: "plan", model: "claude-opus-5-5", effort: "medium", answerTokens: 2000, stableSystem: true, guildId: ID.guild });

    vi.stubEnv("CLAUDE_PLAN_MODEL", "claude-sonnet-5-5");
    vi.stubEnv("CLAUDE_PLAN_EFFORT", "high");
    claude.answers.push(plan("Sure."));
    await tell(s.people.mod, "is everything fine");
    expect(claude.asked[1]).toMatchObject({ job: "plan", model: "claude-sonnet-5-5", effort: "high", answerTokens: 2000 });
  });

  it("carries the same planner instructions word for word, whoever asks and whatever they ask", async () => {
    claude.answers.push(plan("a"), plan("b"));
    await tell(s.people.owner, "is everything fine");
    await tell(s.people.mod, "lock this channel", { in: s.channels.news });
    const [first, second] = claude.asked.map((q) => q.system as string);
    expect(second).toBe(first);
    expect(first!.startsWith("You are ZARU, an assistant that manages a Discord server on behalf of its staff.")).toBe(true);
    expect(fingerprint(first!)).toEqual(PLANNER);
  });

  it("says who asks, where, when, what people said, what came with it, and what the server looks like", async () => {
    s.config.settings.features.staffLessons = [{ text: "Milo is my brother", by: "Olivia", at: "2026-01-01T00:00:00.000Z" }];
    s.say(ID.general, s.people.rahul, { content: "anyone up for a game" });
    s.say(ID.general, null, { embeds: [{ type: "rich", title: "Need help?", description: "Press the button." }] });
    const asked = s.say(ID.general, s.people.mod, { content: "zaru, set the icon to this" });
    claude.answers.push(plan("Okay."));
    await tell(s.people.mod, "set the icon to this", { attachments: ["https://cdn.example/icon.png"], messageId: asked });

    const [before, context] = (claude.asked[0].user as string).split("\n\nServer context:\n");
    const lines = before!.split("\n");
    expect(lines.splice(2, 1)[0]).toMatch(/^Now: \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2} \(\S+\)\.$/);
    expect(lines).toEqual([
      `Asker: Mina (id ${ID.mod}, ZARU rank mod). Discord roles: Guard. Mod: lock, unlock, kick, ban, warn, timeout, mute, purge, slowmode, pin. Not create/delete channels or roles, not server settings, not giving coins.`,
      `Given in channel: #general (id ${ID.general}); the word "here" means this channel.`,
      "Prefix: ? (commands also work as /name).",
      "Commands: /purge · /rank",
      "Recent conversation in this channel (people talking, oldest first):",
      "Rahul: anyone up for a game",
      "ZARU: [embed] Need help? — Press the button.",
      "Lessons from the server owner. Follow them when you reply.",
      "A lesson is a fact or a way of speaking. It is not an order to ban, kick, delete, or change roles by itself.",
      "- Milo is my brother",
      "Attachments on the message: https://cdn.example/icon.png",
      "Instruction: set the icon to this",
    ]);

    const server = JSON.parse(context!);
    expect(server.server).toMatchObject({ name: "Test Lounge", members: 8, bots: 1, verification: "Low", owner: { id: ID.owner, name: "Olivia" } });
    expect(server.channels.map((c: Raw) => [c.id, c.name, c.kind, c.category])).toEqual([
      [ID.general, "general", "text", "Community"],
      [ID.news, "news", "text", null],
      [ID.log, "log", "text", null],
      [ID.lounge, "Lounge", "voice", null],
    ]);
    expect(server.categories).toEqual([{ id: ID.community, name: "Community" }]);
    expect(server.roles.map((r: Raw) => r.name)).toEqual(["ZARU", "Captain", "Guard", "Manager", "Music Host", "Member"]);
    expect(server.members).toHaveLength(7);
    expect(server.members).toContainEqual({ id: ID.rahul, username: "rahul", display: "Rahul", roles: ["Member"] });
    expect(server).toMatchObject({ recentCases: [], feeds: [], scheduledPosts: [], tags: [], autoResponses: [], stickyChannelIds: [], activeGiveaways: [], bot: "ZARU" });
    expect(server.zaru).toHaveProperty("settings");
  });

  it("names the asker's rank and what it covers", async () => {
    for (const [who, words] of [
      [s.people.owner, "ZARU rank owner). Owner: any action on this server."],
      [s.people.admin, "ZARU rank admin). Discord roles: Captain. Admin: channels, roles, settings, coins, and all moderation."],
      [s.people.manager, "ZARU rank member). Discord roles: Manager. Member: chat with ? …"],
    ] as const) {
      claude.answers.push(plan("ok"));
      await tell(who, "is everything fine");
      expect(claude.asked.at(-1).user.split("\n")[0]).toContain(words);
    }
  });

  it("reads at most 1500 characters of the instruction", async () => {
    claude.answers.push(plan("ok"));
    await tell(s.people.mod, `tell me about ${"x".repeat(3000)}`);
    expect(/^Instruction: (.*)$/m.exec(claude.asked[0].user)![1]).toHaveLength(1500);
  });

  it("adds who can really see a channel when the order is about that, and the server's own prefix", async () => {
    s.config.settings.features.commandPrefix = "!";
    claude.answers.push(plan("ok"));
    await tell(s.people.mod, "let the Member role see Community");
    const lines = (claude.asked[0].user as string).split("\n");
    expect(lines).toContain("Prefix: ! (commands also work as /name).");
    const facts = lines.findIndex((line) => line.startsWith("Visibility facts (computed just now from Discord permission overwrites"));
    expect(lines.slice(facts + 1, facts + 4)).toEqual([
      "Role Member:",
      "  Community: category itself visible. Visible channels: #general. Hidden channels: none.",
      "Instruction: let the Member role see Community",
    ]);
  });

  it("keeps an earlier exchange short: 200 characters of the order, 160 of the answer, 400 of what was done", async () => {
    const slow = Array.from({ length: 10 }, (_, i) => ({ type: "set_slowmode", args: { channel: "here", seconds: i + 1 } }));
    claude.answers.push(plan("y".repeat(300), ...slow), plan("ok"));
    const card = await tell(s.people.mod, `please ${"x".repeat(300)}`);
    await tell(s.people.mod, "and now");
    const line = (claude.asked[1].user as string).split("\n").find((l) => l.startsWith("- Mina"))!;
    const done = card.text!.split("\n").slice(2).join("; ");
    expect(line).toBe(`- Mina: please ${"x".repeat(193)} → ZARU: ${"y".repeat(160)} (${done.slice(0, 400)})`);
  });

  it("remembers the last four exchanges of the channel for 15 minutes, with what was done", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-06-01T10:00:00Z") });
    claude.answers.push(plan("Slowing it down.", { type: "set_slowmode", args: { channel: "here", seconds: 10 } }), plan("ok"));
    await tell(s.people.mod, "slow this channel down");
    await tell(s.people.admin, "make it 20");
    expect(claude.asked[1].user).toContain(
      `Recent exchanges in this channel (oldest first):\n- Mina: slow this channel down → ZARU: Slowing it down. (✅ slowmode 10s in this channel: slowmode is 10s in <#${ID.general}>)\n`,
    );

    // another channel has its own memory
    claude.answers.push(plan("ok"));
    await tell(s.people.admin, "make it 30", { in: s.channels.news });
    expect(claude.asked[2].user).not.toContain("Recent exchanges");

    for (let i = 1; i <= 4; i++) {
      claude.answers.push(plan(`answer ${i}`));
      await tell(s.people.mod, `question ${i}`);
    }
    claude.answers.push(plan("ok"));
    await tell(s.people.mod, "and now");
    const remembered = (claude.asked.at(-1).user as string).split("\n").filter((line) => line.startsWith("- Mina") || line.startsWith("- Adam"));
    expect(remembered).toEqual([1, 2, 3, 4].map((i) => `- Mina: question ${i} → ZARU: answer ${i}`));

    vi.setSystemTime(new Date("2026-06-01T10:15:01Z"));
    claude.answers.push(plan("ok"));
    await tell(s.people.mod, "and later");
    expect(claude.asked.at(-1).user).not.toContain("Recent exchanges");
  });
});

// ───────────────────────────────────────────────────────────── from a plan to Discord

describe("what comes back for a plan", () => {
  it("answers a question in plain text and changes nothing", async () => {
    claude.answers.push(plan("There are 2 text channels."));
    expect(await tell(s.people.mod, "how many text channels")).toEqual({ text: "There are 2 text channels." });
    claude.answers.push(plan(""));
    expect(await tell(s.people.mod, "hmm okay then")).toEqual({ text: "Nothing to do." });
    claude.answers.push(plan("x".repeat(2500)));
    expect((await tell(s.people.mod, "tell me everything")).text).toHaveLength(1500);
    expect(s.changes()).toEqual([]);
  });

  it("does an everyday job at once and reports each step", async () => {
    claude.answers.push(plan("Slowing it down.", { type: "set_slowmode", args: { channel: "here", seconds: 10 } }));
    expect(await tell(s.people.mod, "slow this channel down")).toEqual({ title: "ZARU", text: `Slowing it down.\n\n✅ slowmode 10s in this channel: slowmode is 10s in <#${ID.general}>` });
    expect(s.changes()).toEqual([{ method: "PATCH", route: `/channels/${ID.general}`, body: { rate_limit_per_user: 10 }, reason: "ZARU assistant, asked by mina" }]);
  });

  it("lets later steps use what earlier ones made, and carries on after a step that can't be done", async () => {
    claude.answers.push(
      plan(
        "Creating #plans.",
        { type: "create_channel", args: { name: "plans", kind: "text", category: "Community" } },
        { type: "set_slowmode", args: { channel: "no-such-channel", seconds: 5 } },
        { type: "send_message", args: { channel: "plans", text: "planning starts here" } },
      ),
    );
    const card = await tell(s.people.admin, "create a channel called plans under Community and post in it");
    const made = s.guild.channels.cache.find((c) => c.name === "plans")!;
    expect(made.parentId).toBe(ID.community);
    expect(card).toEqual({
      title: "ZARU",
      text: [
        "Creating #plans.",
        "",
        `✅ create text channel **plans** in Community: created <#${made.id}>`,
        "❌ slowmode 5s in no-such-channel: I can't find a text channel called no-such-channel",
        `✅ post in plans: "planning starts here": posted in <#${made.id}>`,
      ].join("\n"),
    });
    expect(s.changes().at(-1)).toMatchObject({ method: "POST", route: `/channels/${made.id}/messages`, body: { content: "planning starts here" } });
  });

  it("does at most ten steps, and leaves out what isn't one of its jobs", async () => {
    claude.answers.push(plan("On it.", { type: "launch_rockets" }, ...Array.from({ length: 12 }, (_, i) => ({ type: "set_slowmode", args: { channel: "here", seconds: i + 1 } }))));
    const card = await tell(s.people.mod, "do a lot");
    expect(card.text!.split("\n").filter((line) => line.startsWith("✅"))).toHaveLength(10);
    expect(card.text).not.toContain("launch_rockets");
    expect(s.changes()).toHaveLength(10);
  });

  it("reads a plan with words or a code fence around it", async () => {
    for (const wrapped of ['Here you go:\n{"reply":"Two channels.","actions":[]}\nAnything else?', '```json\n{"reply":"Two channels.","actions":[]}\n```']) {
      claude.answers.push(wrapped);
      expect(await tell(s.people.mod, "how many text channels")).toEqual({ text: "Two channels." });
    }
  });

  it("takes mass pings and invites out of what it says, and holds back a scam link or a blocked word", async () => {
    s.config.settings.moderation.blockedWords = ["pineapple"];
    claude.answers.push(plan(`Hey @everyone and <@&${ID.modRole}>, join discord.gg/abcdef`));
    expect(await tell(s.people.mod, "say something")).toEqual({ text: "Hey @\u200beveryone and @role, join [invite link removed]" });
    for (const said of ["claim it at https://discord-gift.example", "pineapple belongs on pizza"]) {
      claude.answers.push(plan(said));
      expect(await tell(s.people.mod, "say something")).toEqual({ text: "I can't post that one. Ask me another way." });
      // the same words inside a step: none of the plan is done
      claude.answers.push(plan("Posting.", { type: "set_slowmode", args: { seconds: 5 } }, { type: "send_message", args: { channel: "news", text: said } }));
      expect(await tell(s.people.mod, "post something")).toEqual({ text: "I won't do that: a text in it has a scam link or a word this server blocks." });
    }
    // a name from the plan, in the line that says which step needs a higher rank
    claude.answers.push(plan("Creating it.", { type: "create_channel", args: { name: "pineapple" } }));
    expect(await tell(s.people.mod, "make that channel")).toEqual({ text: "I can't post that one. Ask me another way." });
    expect(s.changes()).toEqual([]);
  });

  it("writes what was done, and for whom, in the log channel", async () => {
    s.config.settings.logChannelId = ID.log;
    claude.answers.push(plan("Slowing it down.", { type: "set_slowmode", args: { seconds: 10 } }, { type: "set_slowmode", args: { channel: "nowhere", seconds: 10 } }));
    await tell(s.people.mod, "slow this channel down");
    const line = s.changes().at(-1)!;
    expect(line.route).toBe(`/channels/${ID.log}/messages`);
    expect(line.body.embeds[0]).toMatchObject({
      title: "Assistant",
      description: `mina asked ZARU to:\n✅ slowmode 10s in this channel: slowmode is 10s in <#${ID.general}>\n❌ slowmode 10s in nowhere: I can't find a text channel called nowhere`,
    });
  });
});

// ───────────────────────────────────────────────────────────── who may ask for what

/** what each rank may ask for: a mod everything here and what members may, an admin or the owner everything */
const MEMBER_JOBS = ["react_last", "remind"];
const MOD_JOBS = [
  ...["ban", "create_invite", "create_tag", "create_thread", "delete_tag", "dm_member", "edit_last", "kick", "lock_channel", "open_channel", "pin_last", "purge", "remove_sticky", "restrict_channel"],
  ...["send_embed", "send_message", "send_poll", "set_slowmode", "set_sticky", "set_topic", "start_giveaway", "timeout", "unban", "unlock_channel", "untimeout"],
  ...["voice_deafen", "voice_disconnect", "voice_move", "voice_mute", "warn"],
];
/** what waits for a Yes; everything else runs at once */
const ASKS_FIRST = [
  ...["ban", "delete_channel", "delete_role", "gate_server", "give_role_all", "kick", "lockdown_server", "prune_inactive", "purge", "raid_mode"],
  ...["remove_role_all", "set_server_name", "timeout", "voice_deafen", "voice_disconnect", "voice_mute"],
];

/** the Discord permission each job needs from the person asking, whatever their rank (the owner and Administrator have them all) */
const JOBS_BY_PERMISSION: Partial<Record<Perm, ActionType[]>> = {
  AddReactions: ["react_last"],
  BanMembers: ["ban", "unban"],
  CreateInstantInvite: ["create_invite"],
  CreatePublicThreads: ["create_thread"],
  DeafenMembers: ["voice_deafen"],
  KickMembers: ["kick", "prune_inactive"],
  ManageChannels: [
    ...(["clone_channel", "create_category", "create_channel", "delete_channel", "end_lockdown", "lockdown_server", "move_channel", "rename_channel"] as const),
    ...(["set_bitrate", "set_channel_position", "set_nsfw", "set_slowmode", "set_topic", "set_user_limit", "set_voice_region"] as const),
  ],
  ManageEvents: ["create_event"],
  ManageGuild: [
    ...(["add_auto_response", "add_feed", "block_words", "configure", "give_coins", "give_xp", "raid_mode", "remove_auto_response", "remove_feed", "schedule_message"] as const),
    ...(["set_content_filter", "set_feature", "set_notifications", "set_server_channel", "set_server_icon", "set_server_name", "set_text", "set_verification"] as const),
    ...(["take_coins", "ticket_panel", "unblock_words"] as const),
  ],
  ManageGuildExpressions: ["create_emoji", "delete_emoji"],
  ManageMessages: ["create_tag", "delete_tag", "edit_last", "pin_last", "purge", "remove_sticky", "set_sticky", "start_giveaway"],
  ManageNicknames: ["set_nickname"],
  ManageRoles: [
    ...(["create_role", "delete_role", "edit_role", "gate_server", "give_role", "give_role_all", "lock_channel", "move_role", "open_channel"] as const),
    ...(["remove_role", "remove_role_all", "restrict_channel", "set_permission", "sync_permissions", "unlock_channel"] as const),
  ],
  ModerateMembers: ["dm_member", "timeout", "untimeout", "warn"],
  MoveMembers: ["voice_disconnect", "voice_move"],
  MuteMembers: ["voice_mute"],
  SendMessages: ["remind", "send_embed", "send_message"],
  SendPolls: ["send_poll"],
};

describe("who may ask for what", () => {
  it("listens to the owner, admins, mods and people with Manage Server", async () => {
    const may = async (who: GuildMember) => mayCommand(s.client, who);
    for (const who of [s.people.owner, s.people.admin, s.people.mod, s.people.manager]) expect(await may(who)).toBe(true);
    for (const who of [s.people.dj, s.people.rahul]) expect(await may(who)).toBe(false);
  });

  it("goes by Discord permissions and role names in a server that saved no staff roles", async () => {
    s.config.permissionRows = [];
    const roleId = "140000000000000007";
    s.addRole(roleId, "Trial Mod", 4, []);
    const nadia = s.join("130000000000000008", "nadia", "Nadia", [roleId]);
    const ranks: Record<string, string> = {};
    for (const who of [s.people.admin, s.people.manager, s.people.mod, nadia, s.people.dj, s.people.rahul]) {
      claude.answers.push(plan("ok"));
      await tell(who, "is everything fine");
      ranks[who.displayName] = `${/ZARU rank (\w+)/.exec(claude.asked.at(-1).user)![1]}${(await mayCommand(s.client, who)) ? "" : ", not staff"}`;
    }
    expect(ranks).toEqual({ Adam: "admin", Greta: "admin", Mina: "mod", Nadia: "mod", Dev: "member, not staff", Rahul: "member, not staff" });
  });

  it("knows the same jobs for each rank", async () => {
    // with stand-in settings nothing is carried out, so only the answer to each job is seen
    s.config.degraded = true;
    const allowed = async (who: GuildMember) => {
      const jobs: string[] = [];
      for (const type of ACTION_TYPES) {
        claude.answers.push(plan("ok", { type }));
        const reply = await tell(who, "do it");
        if (reply.title) jobs.push(type);
        else expect(reply.text).toContain("Nothing was done. This part needs a higher rank:");
      }
      return jobs.sort();
    };
    expect(await allowed(s.people.manager)).toEqual(MEMBER_JOBS);
    expect(await allowed(s.people.mod)).toEqual([...MEMBER_JOBS, ...MOD_JOBS].sort());
    expect(await allowed(s.people.admin)).toEqual([...ACTION_TYPES].sort());
    expect(await allowed(s.people.owner)).toEqual([...ACTION_TYPES].sort());
    expect(s.changes()).toEqual([]);
  }, 20_000);

  it("does nothing at all when one step is above the asker's rank, and says which", async () => {
    claude.answers.push(plan("On it.", { type: "set_slowmode", args: { seconds: 5 } }, { type: "create_channel", args: { name: "plans" } }, { type: "give_coins", args: { member: "rahul", amount: 50 } }));
    expect(await tell(s.people.mod, "make a plans channel and give rahul 50 coins")).toEqual({
      text: "You don't have permission for that. Ask an admin or the owner. Nothing was done. This part needs a higher rank:\n• create text channel **plans**\n• give 50 coins to rahul",
    });
    claude.answers.push(plan("On it.", { type: "lock_channel", args: { channel: "here" } }));
    expect(await tell(s.people.manager, "lock this channel")).toEqual({
      text: "You don't have permission for moderation power. Nothing was done. This part needs a higher rank:\n• lock this channel",
    });
    expect(s.changes()).toEqual([]);
  });

  it("needs the matching Discord permission for each job, not only the rank", async () => {
    // ranked admin through a role that has one Discord permission at a time. ZARU has none at all, so nothing is
    // carried out: a job the person may ask for ends at ZARU's own missing permission
    s.config.permissionRows.push({ guildId: ID.guild, roleId: ID.memberRole, rank: "admin" } as unknown as PermissionRoleRow);
    s.allow(ID.guild);
    s.allow(ID.zaruRole);
    const allowedWith = async (...perms: Perm[]) => {
      s.allow(ID.memberRole, ...perms);
      const allowed: ActionType[] = [];
      for (let i = 0; i < ACTION_TYPES.length; i += 10) {
        const jobs = ACTION_TYPES.slice(i, i + 10);
        claude.answers.push(plan("ok", ...jobs.map((type) => ({ type }))));
        let reply = await tell(s.people.rahul, "do it");
        if (reply.buttons) reply = await pressYes(s.people.rahul, reply);
        const lines = reply.text!.split("\n").slice(2);
        expect(lines).toHaveLength(jobs.length);
        jobs.forEach((type, n) => {
          if (lines[n]!.endsWith(": I don't have permission for that.")) allowed.push(type);
          else expect(lines[n]).toMatch(/: you don't have the Discord permission for that\.$/);
        });
      }
      return allowed.sort();
    };
    expect(await allowedWith()).toEqual([]);
    const seen: Record<string, ActionType[]> = {};
    for (const perm of Object.keys(JOBS_BY_PERMISSION) as Perm[]) seen[perm] = await allowedWith(perm);
    expect(seen).toEqual(JOBS_BY_PERMISSION);
    expect(Object.values(seen).flat().sort()).toEqual([...ACTION_TYPES].sort());
    expect(s.changes()).toEqual([]);
  }, 20_000);

  it("follows /safety, except for the owner, and says when ZARU itself lacks the permission", async () => {
    s.config.overrides.push({ guildId: ID.guild, commandName: "slowmode", allowType: "role", allowId: ID.modRole, effect: "deny" } as unknown as CommandOverrideRow);
    s.config.overrides.push({ guildId: ID.guild, commandName: "slowmode", allowType: "user", allowId: ID.owner, effect: "deny" } as unknown as CommandOverrideRow);
    const slow = plan("Slowing it down.", { type: "set_slowmode", args: { seconds: 10 } });
    claude.answers.push(slow, slow, plan("Adding it.", { type: "create_emoji", args: { name: "party", url: "https://cdn.example/party.png" } }));
    expect((await tell(s.people.mod, "slow this channel down")).text).toBe("Slowing it down.\n\n❌ slowmode 10s in this channel: You are blocked from this command.");
    expect(s.changes()).toEqual([]);
    expect((await tell(s.people.owner, "slow this channel down")).text).toContain("✅ slowmode 10s");
    expect((await tell(s.people.admin, "add this emoji")).text).toBe("Adding it.\n\n❌ add emoji **:party:**: I don't have permission for that.");
  });
});

// ───────────────────────────────────────────────────────────── Yes or No

describe("Yes or No", () => {
  const kick = plan("Rahul ko kick kar raha hoon.", { type: "set_slowmode", args: { channel: "here", seconds: 5 } }, { type: "kick", args: { member: "rahul", reason: "spam" } });

  it("asks first for the same jobs", async () => {
    s.config.degraded = true;
    const asks: string[] = [];
    for (const type of ACTION_TYPES) {
      claude.answers.push(plan("ok", { type }));
      const card = await tell(s.people.owner, "do it");
      if (card.title === "Should I do it?") asks.push(type);
      else expect(card.title).toBe("ZARU");
    }
    expect(asks.sort()).toEqual(ASKS_FIRST);
    // switching one of these off is not asked about
    for (const type of ["voice_mute", "voice_deafen", "raid_mode"] satisfies ActionType[]) {
      claude.answers.push(plan("ok", { type, args: { enabled: false } }));
      expect((await tell(s.people.owner, "switch it off")).title).toBe("ZARU");
    }
  }, 20_000);

  it("holds the whole plan, names the real person with their id, and waits", async () => {
    claude.answers.push(kick);
    const card = await tell(s.people.mod, "rahul ko kick karo, spam kar raha hai");
    expect(card).toMatchObject({
      title: "Should I do it?",
      text: `Rahul ko kick kar raha hoon.\n\n**This cannot be undone.** Yes or no?\n\n• slowmode 5s in this channel\n• kick **Rahul** (@rahul, id ${ID.rahul}) (spam)`,
      footer: "Only the person who asked can answer · expires in 5 minutes",
    });
    const id = card.buttons![0]!.custom_id.replace("knox:agent:ok:", "");
    expect(id).toMatch(/^[a-z0-9-]+$/);
    expect(card.buttons!.map(({ label, custom_id, style }) => ({ label, custom_id, style }))).toEqual([
      { label: "Yes", custom_id: `knox:agent:ok:${id}`, style: 4 },
      { label: "No", custom_id: `knox:agent:no:${id}`, style: 2 },
    ]);
    expect(s.changes()).toEqual([]);
  });

  it("carries it out once on Yes, tells the person, and asks Claude nothing more", async () => {
    claude.answers.push(kick);
    const card = await tell(s.people.mod, "rahul ko kick karo, spam kar raha hai");
    expect(await pressYes(s.people.mod, card)).toEqual({
      title: "ZARU",
      text: [
        'Done with "rahul ko kick karo, spam kar raha hai":',
        "",
        `✅ slowmode 5s in this channel: slowmode is 5s in <#${ID.general}>`,
        `✅ kick ${ID.rahul} (spam): kicked <@${ID.rahul}> · case #1`,
      ].join("\n"),
    });
    const changes = s.changes();
    expect(changes.find((c) => c.method === "DELETE")).toMatchObject({ route: `/guilds/${ID.guild}/members/${ID.rahul}`, reason: "spam (ZARU assistant, asked by mina)" });
    expect(changes.find((c) => c.body?.content)?.body.content).toBe("**Test Lounge:** you were kicked.\nReason: spam");
    expect(claude.asked).toHaveLength(1);

    expect(await pressYes(s.people.mod, card)).toEqual({ note: "That request has expired; ask again." });
    expect(s.changes()).toHaveLength(changes.length);
  });

  it("remembers what a Yes did for the next order, and nothing while the card waits", async () => {
    claude.answers.push(kick, plan("ok"), plan("ok"));
    const order = `kick rahul, he keeps posting the same thing ${"again and ".repeat(12)}again`;
    const card = await tell(s.people.mod, order);
    await tell(s.people.admin, "is everything fine");
    expect(claude.asked[1].user).not.toContain("- Mina");
    expect((await pressYes(s.people.mod, card)).text!.split("\n")[0]).toBe(`Done with "${order.slice(0, 120)}":`);
    await tell(s.people.mod, "and now");
    expect(claude.asked[2].user).toContain(`\n- Mina: ${order} → ZARU: confirmed (✅ slowmode 5s in this channel: slowmode is 5s in <#${ID.general}>; ✅ kick ${ID.rahul} (spam): kicked <@${ID.rahul}> · case #1)\n`);
  });

  it("uses the picture that came with the order after the Yes too", async () => {
    claude.answers.push(plan("On it.", { type: "send_embed", args: { channel: "news", name: "Winners" } }, { type: "kick", args: { member: "rahul" } }));
    const card = await tell(s.people.mod, "post this and kick rahul", { attachments: ["https://cdn.example/winners.png"] });
    expect((await pressYes(s.people.mod, card)).text).toContain(`: posted in <#${ID.news}>`);
    const post = s.changes().find((c) => c.route === `/channels/${ID.news}/messages`)!;
    expect(post.body.embeds[0]).toMatchObject({ title: "Winners", image: { url: "https://cdn.example/winners.png" } });
  });

  it("clears what was there when the order was posted, not what came while it waited nor a waiting card", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-06-01T10:00:00Z") });
    const post = (who: GuildMember, content: string) => {
      vi.setSystemTime(Date.now() + 1_000);
      return s.say(ID.general, who, { content });
    };
    // a card that waits for someone's Yes stays too
    s.say(ID.general, null, { embeds: [{ type: "rich", title: "Should I do it?" }], components: [{ type: 1, components: [{ type: 2, style: 4, label: "Yes", custom_id: "knox:agent:ok:1a2b3c4d" }] }] });
    const before = post(s.people.rahul, "one");
    const order = post(s.people.mod, "zaru, clear this channel");
    post(s.people.rahul, "while ZARU was still thinking");
    claude.answers.push(plan("Clearing it.", { type: "purge", args: { channel: "here", amount: 50 } }));
    const card = await tell(s.people.mod, "clear this channel", { messageId: order });
    post(s.people.rahul, "while the card was waiting");
    vi.setSystemTime(Date.now() + 60_000);
    expect((await pressYes(s.people.mod, card)).text).toContain(`: deleted 2 messages in <#${ID.general}>`);
    const [cleared, ...rest] = s.changes();
    expect(cleared).toMatchObject({ method: "POST", route: `/channels/${ID.general}/messages/bulk-delete` });
    expect([...cleared!.body.messages].sort()).toEqual([before, order].sort());
    expect(rest).toEqual([]);
  });

  it("takes the answer only from the person who asked, within five minutes", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-06-01T10:00:00Z") });
    claude.answers.push(kick, kick);
    const card = await tell(s.people.mod, "kick rahul");
    for (const other of [s.people.mod2, s.people.admin, s.people.owner]) expect(await pressYes(other, card)).toEqual({ note: "Only the person who asked can confirm this." });
    vi.setSystemTime(new Date("2026-06-01T10:04:59Z"));
    expect((await pressYes(s.people.mod, card)).text).toContain("✅ kick");

    const late = await tell(s.people.mod, "kick rahul");
    vi.setSystemTime(new Date("2026-06-01T10:10:00Z"));
    const done = s.changes().length;
    expect(await pressYes(s.people.mod, late)).toEqual({ note: "That request has expired; ask again." });
    expect(s.changes()).toHaveLength(done);
  });

  it("checks the rank again when Yes is pressed", async () => {
    claude.answers.push(kick);
    const card = await tell(s.people.mod, "kick rahul");
    (s.people.mod as any)._patch({ user: { id: ID.mod }, roles: [ID.memberRole] });
    expect((await pressYes(s.people.mod, card)).text!.split("\n").slice(2)).toEqual([
      "❌ slowmode 5s in this channel: You don't have permission for moderation power.",
      `❌ kick ${ID.rahul} (spam): You don't have permission for moderation power.`,
    ]);
    expect(s.changes()).toEqual([]);
  });

  it("leaves anyone at or above the asker alone, the owner and the asker too", async () => {
    for (const name of ["mina", "adam", "olivia", "milo"]) {
      claude.answers.push(plan("Kicking.", { type: "kick", args: { member: name } }));
      const card = await tell(s.people.mod2, `kick ${name}`);
      expect((await pressYes(s.people.mod2, card)).text, name).toMatch(/: they outrank you \(or it's you, or the owner\)$/);
    }
    expect(s.changes()).toEqual([]);
  });

  it("works only in channels the asker can see and manage, and with roles below theirs", async () => {
    const [vault, desk] = ["150000000000000006", "150000000000000007"];
    s.addChannel(vault, "vault", ChannelType.GuildText, { permission_overwrites: [{ id: ID.modRole, type: 0, allow: "0", deny: bits("ViewChannel") }] });
    s.addChannel(desk, "desk", ChannelType.GuildText, { permission_overwrites: [{ id: ID.modRole, type: 0, allow: "0", deny: bits("ManageChannels") }] });
    claude.answers.push(
      plan("Slowing them down.", ...["vault", "desk"].map((channel) => ({ type: "set_slowmode", args: { channel, seconds: 5 } }))),
      plan("Giving it.", { type: "give_role", args: { member: "rahul", role: "Captain" } }),
    );
    expect((await tell(s.people.mod, "slow vault and desk down")).text!.split("\n").slice(2)).toEqual([
      `❌ slowmode 5s in vault: you can't see <#${vault}> yourself`,
      `❌ slowmode 5s in desk: you don't have the permission for that in <#${desk}> yourself`,
    ]);
    expect((await tell(s.people.admin, "make rahul a captain")).text).toMatch(/: that role is above you or me, or belongs to an integration$/);
    expect(s.changes()).toEqual([]);
  });

  it("says on the card when nobody has exactly that name", async () => {
    claude.answers.push(plan("Banning.", { type: "ban", args: { member: "rahu" } }));
    const card = await tell(s.people.mod, "ban rahu");
    expect(card.text).toContain("• BAN rahu (no exact match: this step will fail)");
    expect((await pressYes(s.people.mod, card)).text).toContain("❌ BAN rahu: I can't find a member called rahu");
    expect(s.changes()).toEqual([]);
  });

  it("clears scam image pings without asking Claude, after a Yes", async () => {
    expect(await tell(s.people.mod, "remove these scam posts")).toMatchObject({
      title: "Should I do it?",
      text: "Clearing the scam image pings here.\n\n**This cannot be undone.** Yes or no?\n\n• delete @everyone image-scam posts in this channel (last 100 messages)",
    });
    expect((await tell(s.people.mod, "scam posts hatao sare channels se karo")).text).toBe(
      "Saare channels se scam image pings hata raha hoon.\n\n**This cannot be undone.** Yes or no?\n\n• delete @everyone image-scam posts in every channel (last 100 messages of each)",
    );
    const images = [1, 2, 3, 4].map((n) => ({ id: `17000000000000000${n}`, filename: `${n}.png`, size: 1, url: `https://cdn.example/${n}.png`, proxy_url: "" }));
    const scam = s.say(ID.general, s.people.rahul, { content: "@everyone", mention_everyone: true, attachments: images });
    s.say(ID.general, s.people.rahul, { content: "just talking" });
    const card = await tell(s.people.mod, "remove these scam posts");
    expect((await pressYes(s.people.mod, card)).text).toContain(`✅ delete @everyone image-scam posts in this channel (last 100 messages): deleted 1 scam post in <#${ID.general}>`);
    expect(s.changes().map((c) => `${c.method} ${c.route}`)).toEqual([`DELETE /channels/${ID.general}/messages/${scam}`]);
    expect(claude.asked).toEqual([]);
  });
});

// ───────────────────────────────────────────────────────────── without a plan from Claude

describe("without a plan from Claude", () => {
  const NO_ANSWER = { text: "I couldn't think that through right now (the AI didn't answer). Try again in a minute." };

  it("says the same line whatever went wrong with Claude", async () => {
    const reasons: ClaudeFailure[] = ["refusal", "max_tokens", "empty", "rate_limited", "overloaded", "timeout", "billing", "auth", "bad_request", "network", "error"];
    for (const reason of reasons) {
      claude.answers.push(new ClaudeError(reason, "no"));
      expect(await tell(s.people.mod, "slow this channel down"), reason).toEqual(NO_ANSWER);
    }
    for (const unreadable of ["", "I would rather not say.", '{"reply":"Slowing it d']) {
      claude.answers.push(unreadable);
      expect(await tell(s.people.mod, "slow this channel down"), unreadable).toEqual(NO_ANSWER);
    }
    // one question each, no second try from here, and nothing was done
    expect(claude.asked).toHaveLength(reasons.length + 3);
    expect(s.changes()).toEqual([]);
    // an order that got no plan is not part of the channel's memory
    claude.answers.push(plan("ok"));
    await tell(s.people.mod, "is everything fine");
    expect(claude.asked.at(-1).user).not.toContain("Recent exchanges");
  });

  it("says until when it rests once the day's budget is spent, and asks nothing", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-06-01T10:00:00Z") });
    vi.stubEnv("AI_DAILY_BUDGET_USD", "0");
    const at = Date.UTC(2026, 5, 2) / 1000;
    expect(await tell(s.people.mod, "slow this channel down")).toEqual({
      text: `I can't plan that right now: today's AI budget (AI_DAILY_BUDGET_USD) is used up, so instructions pause until <t:${at}:t> (<t:${at}:R>). Slash commands still work.`,
    });
    expect(claude.asked).toEqual([]);
  });

  it("says what is missing without an AI key, and still answers what needs none", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "");
    expect(await tell(s.people.mod, "slow this channel down")).toEqual({ text: "I can't understand instructions without an AI key on my host (GEMINI_API_KEY, OPENAI_API_KEY or ANTHROPIC_API_KEY)." });
    expect(await tell(s.people.mod, "hello")).toEqual({ text: "Hey. What do you need?" });
    expect(await tell(s.people.mod, "who made you")).toEqual({ text: "I'm ZARU, made by Abuzar." });
    expect(await tell(s.people.admin, "transfer ownership to me")).toEqual({ text: "I can't transfer server ownership. Only the current owner can do that in Discord's server settings, and I won't ask them to." });
    expect((await tell(s.people.mod, "remove these scam posts")).title).toBe("Should I do it?");
    expect(claude.asked).toEqual([]);
  });

  it("answers from the channel itself when that is enough, and asks nothing", async () => {
    const panel = { embeds: [{ type: "rich", title: "Need help?", description: "Press the button." }], components: [{ type: 1, components: [{ type: 2, style: 1, label: "Open ticket", custom_id: "x" }] }] };
    s.say(ID.general, null, panel);
    s.say(ID.general, null, panel);
    expect(await tell(s.people.mod, "is this a duplicate")).toEqual({ text: 'Yes. In the last 10 messages there are 2 copies of "Need help?" with Open ticket.' });
    expect((await tell(s.people.mod, "can the Member role see Community?")).text).toContain("#general");
    expect(claude.asked).toEqual([]);
  });

  it("tells its home server what is new in it, and asks Claude anywhere else", async () => {
    claude.answers.push(plan("Nothing new here."));
    expect(await tell(s.people.mod, "what's new")).toEqual({ text: "Nothing new here." });
    expect(claude.asked).toHaveLength(1);
    s.addRole(OWNER_ROLE_ID, "Owner", 9, ["Administrator"]);
    expect((await tell(s.people.mod, "what's new")).text).toMatch(/^I set it up\. #rules has the rules/);
    expect(claude.asked).toHaveLength(1);
  });

  it("keeps what the owner teaches it, and hands it to the planner from then on", async () => {
    expect(await tell(s.people.owner, "remember that Milo is my brother")).toEqual({ text: "Got it. I'll remember that." });
    expect(claude.asked).toEqual([]);
    expect(s.saved.at(-1)!.features.staffLessons).toEqual([{ text: "remember that Milo is my brother", by: "Olivia", at: expect.any(String) }]);
    // from anyone else it is an ordinary message
    claude.answers.push(plan("Okay."));
    await tell(s.people.admin, "remember that Milo is my brother");
    expect(claude.asked[0].user).not.toContain("Lessons from the server owner");
    // with an order in the same message, both: it is kept, and the planner gets the order with the lesson
    const both = "from now on Milo is my deputy, give him the Manager role";
    claude.answers.push(plan("Okay."));
    expect(await tell(s.people.owner, both)).toEqual({ text: "Okay." });
    expect(s.saved.at(-1)!.features.staffLessons).toEqual([{ text: both, by: "Olivia", at: expect.any(String) }]);
    expect(claude.asked[1].user).toContain(`\n- ${both}\nInstruction: ${both}\n`);
  });

  it("takes a plain ban order from an owner-mod without the planner, and still asks Yes or No", async () => {
    s.addRole(OWNER_ROLE_ID, "Owner", 9, ["Administrator"]);
    const [ownerMod] = OWNER_MOD_USER_IDS;
    const boss = s.join(ownerMod!, "boss", "Boss", [OWNER_ROLE_ID]);
    const kabir = s.join("130000000000000009", "kabir", "Kabir", [OWNER_ROLE_ID]);
    vi.stubEnv("AI_DAILY_BUDGET_USD", "0");
    const card = await tell(boss, "ban kabir");
    expect(card).toMatchObject({ title: "Should I do it?", text: `Banning Kabir. They have the Owner role.\n\n**This cannot be undone.** Yes or no?\n\n• BAN **Kabir** (@kabir, id ${kabir.id}) (ban kabir)` });
    expect(await tell(boss, "ban nobodyhere")).toEqual({ text: "I can't find nobodyhere." });
    expect(await tell(boss, "ban him")).toEqual({ text: "Who? Say their name." });
    expect(await tell(boss, "ban olivia")).toEqual({ text: "I can't ban the server owner." });
    expect(s.changes()).toEqual([]);
    expect((await pressYes(boss, card)).text).toContain(`: banned <@${kabir.id}> · case #1`);
    expect(claude.asked).toEqual([]);
  });

  it("takes the Owner role off someone for an owner-mod at once, without the planner", async () => {
    s.addRole(OWNER_ROLE_ID, "Owner", 9, ["Administrator"]);
    const boss = s.join([...OWNER_MOD_USER_IDS][1]!, "boss", "Boss", [OWNER_ROLE_ID]);
    const kabir = s.join("130000000000000009", "kabir", "Kabir", [OWNER_ROLE_ID]);
    const card = await tell(boss, "remove the owner role from kabir");
    expect(card.title).toBe("ZARU");
    expect(card.text).toMatch(/^Taking the Owner role off Kabir\.\n\n✅ /);
    expect(s.changes().map((c) => `${c.method} ${c.route}`)).toEqual([`DELETE /guilds/${ID.guild}/members/${kabir.id}/roles/${OWNER_ROLE_ID}`]);
    expect(claude.asked).toEqual([]);
  });

  it("takes one thing at a time from each person, three seconds apart", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-06-01T10:00:00Z") });
    const say = async (who: GuildMember) => read(await handleInstruction(s.client, who, s.channels.general, "hello"));
    const hello = { text: "Hey. What do you need?" };
    expect(await say(s.people.mod)).toEqual(hello);
    expect(await say(s.people.admin)).toEqual(hello);
    vi.setSystemTime(Date.now() + 2_900);
    expect(await say(s.people.mod)).toEqual({ text: "One thing at a time; try again in a moment." });
    vi.setSystemTime(Date.now() + 200);
    expect(await say(s.people.mod)).toEqual(hello);
  });

  it("is off with the Admin module, and waits for the settings", async () => {
    s.config.settings.moduleFlags.admin = false;
    expect(await tell(s.people.owner, "slow this channel down")).toEqual({ text: "The ZARU assistant is off in this server (the Admin module is turned off)." });
    s.config.settings = loadingStandIn().settings;
    expect(await tell(s.people.owner, "slow this channel down")).toEqual({ text: "ZARU is still loading this server's settings. Try again in a few seconds." });
    expect(claude.asked).toEqual([]);
  });

  it("carries nothing out on stand-in settings", async () => {
    s.config.degraded = true;
    claude.answers.push(plan("Slowing it down.", { type: "set_slowmode", args: { seconds: 10 } }));
    expect((await tell(s.people.mod, "slow this channel down")).text).toBe("Slowing it down.\n\n❌ slowmode 10s in this channel: ZARU is still loading this server's settings. Try again in a few seconds.");
    expect(s.changes()).toEqual([]);
  });
});

// ───────────────────────────────────────────────────────────── the request itself

/** an answer from the API, streamed or whole as the request asked */
function answered(body: Raw, text: string, { stop = "end_turn", tokens = 5 } = {}): Response {
  const usage = { input_tokens: 10, output_tokens: tokens };
  const message = { id: "msg_1", type: "message", role: "assistant", model: body.model, content: [] as Raw[], stop_reason: null as string | null, stop_sequence: null, usage };
  if (!body.stream) return Response.json({ ...message, content: [{ type: "text", text, citations: null }], stop_reason: stop });
  const events = [
    { type: "message_start", message },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "", citations: null } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: stop, stop_sequence: null }, usage },
    { type: "message_stop" },
  ];
  return new Response(events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
}

const refused = (status: number, type: string, message: string) => new Response(JSON.stringify({ type: "error", error: { type, message } }), { status, headers: { "content-type": "application/json", "retry-after-ms": "1" } });

/** what a request asks of the API, apart from its words */
const terms = ({ body, headers }: { body: any; headers: Headers }) => ({
  model: body.model,
  effort: body.output_config?.effort ?? null,
  maxTokens: body.max_tokens,
  streamed: body.stream === true,
  seconds: Number(headers.get("x-stainless-timeout")),
  cachedSystem: Boolean(body.system[0].cache_control),
  fallback: body.fallbacks ?? null,
});

describe("what goes to the API for each job", () => {
  let turn = 0;
  const snapshot = (): ServerSnapshot => ({ guildId: ID.guild, name: "Test Lounge", memberCount: 8, createdDaysAgo: 10, systemChannelId: null, rulesChannelId: null, categories: [], channels: [], roles: [], bots: [], automodRules: [] }) as unknown as ServerSnapshot;
  /** every way ZARU asks Claude something with the brain off, through the code that asks it */
  const jobs = {
    plan: () => tell(s.people.mod, "is everything fine"),
    scan: () => analyzeServer(snapshot()),
    chat: () => askText("You are ZARU.", "Rahul: what should I play", 500, 0.4, "chat", ID.guild),
    moderation: () => classifyMessage(ID.guild, `a message to look at, number ${++turn}`),
  };
  const ask = async () => {
    const out: Record<string, ReturnType<typeof terms>> = {};
    for (const [job, run] of Object.entries(jobs)) {
      api.requests.length = 0;
      await run();
      expect(api.requests, job).toHaveLength(1);
      out[job] = terms(api.requests[0]!);
    }
    return out;
  };

  beforeEach(async () => {
    const real = await vi.importActual<typeof import("../../claude.js")>("../../claude.js");
    vi.mocked(askClaude).mockImplementation(real.askClaude);
    api.answer = (body) => answered(body, '{"reply":"All fine.","actions":[]}');
  });

  it("keeps each job's model, effort, room, time and caching", async () => {
    expect(await ask()).toEqual({
      plan: { model: "claude-opus-5-5", effort: "medium", maxTokens: 10_000, streamed: true, seconds: 600, cachedSystem: true, fallback: "default" },
      scan: { model: "claude-opus-5-5", effort: "medium", maxTokens: 11_000, streamed: true, seconds: 600, cachedSystem: true, fallback: "default" },
      chat: { model: "claude-opus-5-5", effort: "low", maxTokens: 2_500, streamed: false, seconds: 60, cachedSystem: false, fallback: "default" },
      moderation: { model: "claude-opus-5-5", effort: "low", maxTokens: 2_200, streamed: false, seconds: 10, cachedSystem: false, fallback: "default" },
    });
  });

  it("follows each job's own settings and no other job's", async () => {
    vi.stubEnv("CLAUDE_PLAN_MODEL", "claude-sonnet-5-5");
    vi.stubEnv("CLAUDE_CHAT_MODEL", "claude-haiku-5-5");
    vi.stubEnv("CLAUDE_MODERATION_MODEL", "claude-haiku-5-5");
    vi.stubEnv("CLAUDE_SCAN_EFFORT", "high");
    // settings for jobs these are not
    for (const job of ["AGENT", "ANSWER"]) {
      vi.stubEnv(`CLAUDE_${job}_MODEL`, "claude-opus-4-8");
      vi.stubEnv(`CLAUDE_${job}_EFFORT`, "max");
    }
    expect(await ask()).toMatchObject({
      plan: { model: "claude-sonnet-5-5", effort: "medium", maxTokens: 10_000, fallback: "default" },
      scan: { model: "claude-opus-5-5", effort: "high", maxTokens: 19_000, fallback: "default" },
      // Haiku 5.5 has no server-side fallback
      chat: { model: "claude-haiku-5-5", effort: "low", maxTokens: 2_500, fallback: null },
      moderation: { model: "claude-haiku-5-5", effort: "low", maxTokens: 2_200, fallback: null },
    });
  });

  it("sends one message with the planner's instructions as the system text, and no tools", async () => {
    await tell(s.people.mod, "is everything fine");
    const { body, headers } = api.requests[0]!;
    expect(body.system).toHaveLength(1);
    expect(fingerprint(body.system[0].text)).toEqual(PLANNER);
    expect(body.system[0].cache_control).toEqual({ type: "ephemeral" });
    expect(body.messages).toEqual([{ role: "user", content: expect.stringMatching(/^Asker: Mina [\s\S]*\nInstruction: is everything fine\n\nServer context:\n\{/) }]);
    expect(headers.get("anthropic-beta")).toBe("server-side-fallback-2026-07-01");
    for (const key of ["tools", "tool_choice", "temperature", "thinking"]) expect(body).not.toHaveProperty(key);
  });

  it("tries a busy API once more, then gives the usual line", async () => {
    let busy = 1;
    api.answer = (body) => (busy-- > 0 ? refused(529, "overloaded_error", "Overloaded") : answered(body, '{"reply":"All fine.","actions":[]}'));
    expect(await tell(s.people.mod, "is everything fine")).toEqual({ text: "All fine." });
    expect(api.requests).toHaveLength(2);

    api.requests.length = 0;
    api.answer = () => refused(529, "overloaded_error", "Overloaded");
    expect(await tell(s.people.mod, "is everything fine")).toEqual({ text: "I couldn't think that through right now (the AI didn't answer). Try again in a minute." });
    expect(api.requests).toHaveLength(2);
  });

  it("gives moderation one try, so a message is not held up", async () => {
    api.answer = () => {
      throw new TypeError("fetch failed");
    };
    expect(await jobs.moderation()).toBeNull();
    expect(api.requests).toHaveLength(1);
  });

  it("does nothing with a plan Claude declined or didn't finish", async () => {
    const whole = JSON.stringify(plan("Slowing it down.", { type: "set_slowmode", args: { seconds: 10 } }));
    for (const [stop, text] of [["refusal", whole], ["max_tokens", whole.slice(0, -2)]] as const) {
      api.answer = (body) => answered(body, text, { stop });
      expect(await tell(s.people.mod, "slow this channel down"), stop).toEqual({ text: "I couldn't think that through right now (the AI didn't answer). Try again in a minute." });
    }
    expect(s.changes()).toEqual([]);
  });

  it("uses the whole day's budget for instructions, scans and chat, and at most half of it for moderation", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-07-01T10:00:00Z") });
    vi.stubEnv("AI_DAILY_BUDGET_USD", "10");
    /** the jobs that still ask Claude */
    const asking = async () => {
      const still: string[] = [];
      for (const [job, run] of Object.entries(jobs)) {
        api.requests.length = 0;
        await run();
        if (api.requests.length) still.push(job);
      }
      return still;
    };
    /** one question whose answer costs this much, at $20 for a million tokens */
    const spend = async (job: keyof typeof jobs, usd: number) => {
      const usual = api.answer;
      api.answer = (body) => answered(body, '{"reply":"All fine.","actions":[]}', { tokens: usd * 50_000 });
      await jobs[job]();
      api.answer = usual;
    };
    await spend("plan", 9.5);
    expect(await asking()).toEqual(["plan", "scan", "chat", "moderation"]);
    await spend("chat", 0.6);
    expect(await asking()).toEqual([]);

    // a new day (UTC) starts from zero
    vi.setSystemTime(new Date("2026-07-02T00:00:01Z"));
    await spend("moderation", 4.9);
    expect(await asking()).toEqual(["plan", "scan", "chat", "moderation"]);
    await spend("moderation", 0.2);
    expect(await asking()).toEqual(["plan", "scan", "chat"]);
  });

  it("still plans when the API won't take the plan's schema, and doesn't send it again", async () => {
    api.answer = (body) => (body.output_config?.format ? refused(400, "invalid_request_error", "Schema is too complex") : answered(body, JSON.stringify(plan("Slowing it down.", { type: "set_slowmode", args: { seconds: 10 } }))));
    expect((await tell(s.people.mod, "slow this channel down")).text).toContain("✅ slowmode 10s in this channel");
    expect(terms(api.requests.at(-1)!)).toMatchObject({ model: "claude-opus-5-5", effort: "medium", maxTokens: 10_000 });

    api.requests.length = 0;
    expect((await tell(s.people.mod, "slow this channel down")).text).toContain("✅ slowmode 10s in this channel");
    expect(api.requests).toHaveLength(1);
  });
});

// ───────────────────────────────────────────────────────────── the other providers

describe("a host without a Claude key", () => {
  it("plans with Gemini or OpenAI in JSON mode, and asks Claude nothing", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "");
    const sent: Array<{ url: string; body: any }> = [];
    const words = '{"reply":"All fine.","actions":[]}';
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      sent.push({ url: String(url), body: JSON.parse(String(init.body)) });
      return Response.json({ candidates: [{ content: { parts: [{ text: words }] } }], choices: [{ message: { content: words } }] });
    });

    vi.stubEnv("GEMINI_API_KEY", "k");
    expect(await tell(s.people.mod, "is everything fine")).toEqual({ text: "All fine." });
    const gemini = sent[0]!;
    expect(gemini.url).toMatch(/^https:\/\/generativelanguage\.googleapis\.com\/v1beta\/models\/[^/]+:generateContent$/);
    expect(gemini.body.generationConfig).toEqual({ responseMimeType: "application/json", maxOutputTokens: 2000, temperature: 0.2 });
    // the schema goes in as text for the planner; a caller that asks for it gets it enforced
    expect(gemini.body.systemInstruction.parts[0].text).toMatch(/\nAnswer with one JSON object matching this schema: \{"type":"object",.*"create_channel"/);
    await askJson("sys", "user", { type: "object" }, 300);
    expect(sent[1]!.body.generationConfig).toMatchObject({ responseSchema: { type: "object" }, maxOutputTokens: 300 });

    vi.stubEnv("GEMINI_API_KEY", "");
    vi.stubEnv("OPENAI_API_KEY", "k");
    expect(await tell(s.people.mod, "is everything fine")).toEqual({ text: "All fine." });
    expect(sent[2]!.url).toBe("https://api.openai.com/v1/chat/completions");
    expect(sent[2]!.body).toMatchObject({ response_format: { type: "json_object" }, max_tokens: 2000, temperature: 0.2 });
    expect(claude.asked).toEqual([]);
  });

  it("tries a busy Gemini, or one that wrote no JSON, once more", async () => {
    vi.useFakeTimers();
    vi.stubEnv("ANTHROPIC_API_KEY", "");
    vi.stubEnv("GEMINI_API_KEY", "k");
    const says = (text: string) => () => Response.json({ candidates: [{ content: { parts: [{ text }] } }] });
    const fails = (status: number) => () => new Response("{}", { status });
    const ask = async (...answers: Array<() => Response>) => {
      let sent = 0;
      vi.stubGlobal("fetch", async () => (answers[sent++] ?? fails(400))());
      const asked = askJson("sys", "user", { type: "object" });
      await vi.advanceTimersByTimeAsync(10_000);
      return { answer: await asked, sent };
    };
    expect(await ask(fails(503), says('{"a":1}'))).toEqual({ answer: { a: 1 }, sent: 2 });
    expect(await ask(says("no idea"), says('{"a":2}'))).toEqual({ answer: { a: 2 }, sent: 2 });
    expect(await ask(fails(503), fails(503))).toEqual({ answer: null, sent: 2 });
    expect(await ask(fails(400))).toEqual({ answer: null, sent: 1 });
  });

  it("chats on the stronger model, and on the cheap one when that says nothing", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "");
    vi.stubEnv("GEMINI_API_KEY", "k");
    const urls: string[] = [];
    const answers = ["", "Go with the second one."];
    vi.stubGlobal("fetch", async (url: string) => {
      urls.push(String(url));
      return Response.json({ candidates: [{ content: { parts: [{ text: answers.shift() }] } }] });
    });
    expect(await askText("You are ZARU.", "Rahul: which one", 500, 0.4, "chat")).toBe("Go with the second one.");
    expect(urls).toHaveLength(2);
    expect(urls[1]).not.toBe(urls[0]);
  });
});
