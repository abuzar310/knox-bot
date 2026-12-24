// With AI_AGENT=off, /zaru and the Admin module work the way they did before the AI brain. Everything here is read
// from the outside: the requests Discord gets (rendered as what a person would see) and the questions Claude gets.
// A slash command goes in where the gateway delivers it and runs through the interaction router. Discord, the database
// and Claude are stand-ins; nothing leaves this process. The brain itself is loaded here, as a stand-in that notes every
// use: with AI_AGENT=off nothing may touch it.
import { createHash } from "node:crypto";
import {
  ApplicationCommandOptionType,
  ButtonInteraction,
  ChannelType,
  ChatInputCommandInteraction,
  ClientUser,
  Collection,
  Events,
  PermissionFlagsBits,
  type Guild,
  type Interaction,
  type Message,
} from "discord.js";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseGuildSettings, type GuildSettings } from "@knox/config";
import type { KnoxClient as KnoxClientType } from "../../../client.js";
import type { ClaudeRequest } from "../../claude.js";
import type { CommandOverrideRow, KnoxModule, PermissionRoleRow } from "../../../types.js";
import type { AgentRuntime } from "../types.js";

// read when the bot's code loads, so it is set before the imports below
process.env.AI_AGENT = "off";
process.env.LOG_LEVEL = "silent";
process.env.ANTHROPIC_API_KEY = "stand-in";
for (const name of ["AI_PROVIDER", "OPENAI_API_KEY", "GEMINI_API_KEY"]) delete process.env[name];

/** Thu 24 Dec 2026, 10:00:00 UTC. The clock stands still unless a test moves it; the bot's code sees it from the start */
const TEN = Date.UTC(2026, 11, 24, 10, 0, 0);
vi.useFakeTimers({ toFake: ["Date"], now: TEN });

const claude = vi.hoisted(() => ({
  ask: vi.fn<(req: unknown) => Promise<{ text: string }>>(),
  pausedUntil: vi.fn<(job: string) => number | null>(() => null),
}));
vi.mock("../../claude.js", async (original) => ({
  ...(await original<typeof import("../../claude.js")>()),
  askClaude: claude.ask,
  claudePausedUntil: claude.pausedUntil,
}));

const { KnoxClient } = await import("../../../client.js");
const { markConfigUnknown } = await import("../../../permissions/resolve.js");
const { registerInteractionRouter } = await import("../../../interactions/router.js");
const adminModule: KnoxModule = (await import("../../../modules/admin/index.js")).default;

/** what was asked of the new brain; it is loaded, so only AI_AGENT=off keeps the bot away from it */
const brainUsed: string[] = [];
(await import("../runtime.js")).setAgentRuntime(
  new Proxy({} as AgentRuntime, {
    get(_brain, part) {
      brainUsed.push(String(part));
      throw new Error(`AI_AGENT is off, but something asked the new brain for its ${String(part)}`);
    },
  }),
);

// ───────────────────────────────────────────────────────────── stand-ins

type Raw = Record<string, any>;
type Who = "owner" | "admin" | "mod" | "member";

let ids = 0;
/** an id Discord would hand out at `at` */
const idAt = (at: number) => ((BigInt(at - 1_420_070_400_000) << 22n) + BigInt(++ids)).toString();
const old = () => idAt(Date.UTC(2021, 4, 1));
const bits = (...names: (keyof typeof PermissionFlagsBits)[]) => names.reduce((sum, name) => sum | PermissionFlagsBits[name], 0n).toString();
const plain = (value: unknown) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));

/** one message as the person in front of Discord reads it */
type Shown = { private: boolean; text?: string; title?: string; body?: string; footer?: string; buttons?: string[]; thinking?: true };

function render(body: Raw, isPrivate: boolean): Shown {
  const [embed] = body.embeds ?? [];
  const buttons: Raw[] = (body.components ?? []).flatMap((row: Raw) => row.components);
  return {
    private: isPrivate,
    ...(body.content ? { text: body.content } : {}),
    ...(embed?.title ? { title: embed.title } : {}),
    ...(embed?.description ? { body: embed.description } : {}),
    ...(embed?.footer ? { footer: embed.footer.text } : {}),
    ...(buttons.length ? { buttons: buttons.map((b) => b.label) } : {}),
  };
}

/** what one use of a slash command or button put on the screen */
class Screen {
  /** every state of the answer, in order: "thinking…", then what replaced it */
  answer: Shown[] = [];
  followUps: Shown[] = [];
  /** the bodies as Discord got them */
  sent: Raw[] = [];
  buttons: Array<{ label: string; custom_id: string }> = [];
  get last() {
    return this.answer.at(-1);
  }
}

function makeWorld() {
  const client: KnoxClientType = new KnoxClient();
  const inside = client as any;
  const user = (username: string, bot = false): Raw => ({ id: old(), username, global_name: null, discriminator: "0", avatar: null, bot, public_flags: 0 });
  const zaru = user("ZARU", true);
  inside.user = Reflect.construct(ClientUser, [client, zaru]);
  inside.application = { id: zaru.id };

  const people: Record<Who, Raw> = { owner: user("theowner"), admin: user("asha_92"), mod: user("mohit.k"), member: user("meena07") };
  const guildId = old();
  const role = (name: string, position: number, permissions = "0", extra: Raw = {}): Raw => ({ id: old(), name, position, permissions, color: 0, colors: { primary_color: 0 }, hoist: false, managed: false, mentionable: false, flags: 0, ...extra });
  const roles = {
    everyone: role("@everyone", 0, bits("ViewChannel", "SendMessages", "ReadMessageHistory"), { id: guildId }),
    member: role("Member", 1),
    mod: role("Mod", 2, bits("ManageMessages", "ManageChannels", "KickMembers")),
    admin: role("Admin", 3, bits("Administrator")),
    zaru: role("ZARU", 4, bits("Administrator"), { managed: true, tags: { bot_id: zaru.id } }),
  };
  const guild = inside.guilds._add({
    id: guildId, name: "Test Server", owner_id: people.owner.id, icon: null, features: [], mfa_level: 0, verification_level: 1, explicit_content_filter: 0, default_message_notifications: 0,
    premium_tier: 0, premium_subscription_count: 0, preferred_locale: "en-US", member_count: 5, afk_timeout: 300, nsfw_level: 0, system_channel_flags: 0, emojis: [], stickers: [],
    roles: Object.values(roles), channels: [], threads: [], members: [],
  }) as Guild;
  const memberRow = (account: Raw, nick: string | null, ...has: Raw[]): Raw => ({ user: account, nick, avatar: null, roles: has.map((r) => r.id), joined_at: "2022-01-01T00:00:00.000Z", premium_since: null, deaf: false, mute: false, flags: 0, pending: false, communication_disabled_until: null });
  const rows: Record<Who, Raw> = { owner: memberRow(people.owner, null), admin: memberRow(people.admin, "Asha", roles.admin), mod: memberRow(people.mod, "Mohit", roles.mod), member: memberRow(people.member, "Meena", roles.member) };
  for (const row of [...Object.values(rows), memberRow(zaru, null, roles.zaru)]) (guild.members as any)._add(row);

  const channel = (name: string, position: number, extra: Raw = {}): Raw => {
    const row: Raw = { id: old(), guild_id: guildId, name, type: ChannelType.GuildText, position, parent_id: null, permission_overwrites: [], topic: null, nsfw: false, rate_limit_per_user: 0, ...extra };
    inside.channels._add(row, guild);
    return row;
  };
  const hidden = [{ id: guildId, type: 0, allow: "0", deny: bits("ViewChannel") }];
  const channels = {
    general: channel("general", 0, { topic: "talk about anything" }),
    staff: channel("staff-room", 1, { permission_overwrites: hidden }),
    old: channel("old-plans", 2),
    log: channel("mod-log", 3, { permission_overwrites: hidden }),
  };

  // the server's settings: Admin and Mod are saved as the staff roles, staff actions go to #mod-log
  const settings: GuildSettings = parseGuildSettings({ logChannelId: channels.log.id });
  const config = {
    settings,
    permissionRows: [{ rank: "admin", roleId: roles.admin.id }, { rank: "mod", roleId: roles.mod.id }] as PermissionRoleRow[],
    overrides: [] as CommandOverrideRow[],
  };
  inside.guildConfig = { get: async () => config, peek: () => config, invalidate: () => undefined };
  const noRows: any = new Proxy(() => undefined, { get: (_t, key) => (key === "then" ? (ok: (rows: unknown[]) => unknown) => Promise.resolve([]).then(ok) : () => noRows) });
  inside.db = new Proxy({}, { get: () => () => noRows });

  // ── Discord's REST: what it is asked, and answers that look like Discord's
  const history = new Map<string, Raw[]>();
  const screens = new Map<string, Screen>();
  /** requests that change or post something, apart from answers to an interaction */
  const done: string[] = [];
  /** `answersFail`: Discord takes no edit of an answer. `screen`: the answer to the newest interaction, also while it is being made */
  const live: { answersFail: boolean; screen: Screen } = { answersFail: false, screen: new Screen() };
  const posts: Array<{ channel: string; replyTo?: string; shown: Shown }> = [];
  const nameOf = (id: string) => `#${Object.values(channels).find((c) => c.id === id)?.name ?? id}`;
  const message = (channelId: string, author: Raw, body: Raw, id = idAt(Date.now())): Raw => ({
    id, channel_id: channelId, guild_id: guildId, author, content: "", timestamp: new Date().toISOString(), edited_timestamp: null, tts: false, mention_everyone: false, mentions: [], mention_roles: [],
    attachments: [], embeds: [], components: [], pinned: false, type: 0, flags: 0, ...body,
  });
  inside.rest.request = async (options: Raw) => {
    const { method, fullRoute: route, reason, query } = options as { method: string; fullRoute: string; reason?: string; query?: URLSearchParams };
    const body: Raw = plain(options.body) ?? {};
    let m = /^\/interactions\/\d+\/([^/]+)\/callback$/.exec(route);
    if (m) {
      const screen = screens.get(m[1]!)!;
      const data = body.data ?? {};
      const isPrivate = ((data.flags ?? 0) & 64) === 64;
      if (body.type === 5) screen.answer.push({ private: isPrivate, thinking: true });
      if (body.type === 4 || body.type === 7) {
        screen.sent.push(data);
        screen.answer.push(render(data, isPrivate));
      }
      return {};
    }
    m = /^\/webhooks\/\d+\/([^/]+)(\/messages\/(?:@|%40)original)?$/.exec(route);
    if (m) {
      if (m[2] && live.answersFail) throw new Error("Discord didn't take the edit");
      const screen = screens.get(m[1]!)!;
      screen.sent.push(body);
      const isPrivate = m[2] ? (screen.answer[0]?.private ?? false) : ((body.flags ?? 0) & 64) === 64;
      (m[2] ? screen.answer : screen.followUps).push(render(body, isPrivate));
      if (m[2]) screen.buttons = (body.components ?? []).flatMap((row: Raw) => row.components);
      return message(channels.general.id, zaru, { embeds: body.embeds ?? [], components: body.components ?? [], content: body.content ?? "" });
    }
    m = /^\/channels\/(\d+)\/messages$/.exec(route);
    if (m && method === "GET") {
      const before = BigInt(query?.get("before") ?? "18446744073709551615");
      return plain((history.get(m[1]!) ?? []).filter((row) => BigInt(row.id) < before).reverse().slice(0, Number(query?.get("limit") ?? 50)));
    }
    if (m && method === "POST") {
      posts.push({ channel: nameOf(m[1]!), ...(body.message_reference ? { replyTo: body.message_reference.message_id } : {}), shown: render(body, false) });
      return message(m[1]!, zaru, { content: body.content ?? "", embeds: body.embeds ?? [] });
    }
    if (method !== "GET") done.push(`${method} ${route.replace(/^\/channels\/(\d+)/, (_all, id: string) => `/channels/${nameOf(id)}`)}${options.body ? ` ${JSON.stringify(body)}` : ""}${reason ? ` (${reason})` : ""}`);
    const row = Object.values(channels).find((c) => route === `/channels/${c.id}`);
    return row ? { ...row, ...body } : {};
  };

  inside.commands = new Collection(adminModule.commands.map((command) => [command.data.name, command]));
  registerInteractionRouter(client);
  /** hands an interaction to the bot as the gateway does, and waits until the bot is done with it */
  const deliver = async (kind: typeof ChatInputCommandInteraction | typeof ButtonInteraction, who: Who, where: Raw, extra: Raw, id = idAt(Date.now())) => {
    const token = `token${id}`;
    const screen = (live.screen = new Screen());
    screens.set(token, screen);
    const interaction = Reflect.construct(kind, [client, {
      id, token, version: 1, application_id: zaru.id, guild_id: guildId, guild: { id: guildId, locale: "en-US", features: [] }, channel: where, channel_id: where.id, locale: "en-US", guild_locale: "en-US", context: 0,
      app_permissions: bits("Administrator"), entitlements: [], authorizing_integration_owners: {}, member: { ...rows[who], permissions: guild.members.cache.get(people[who].id)!.permissions.bitfield.toString() }, ...extra,
    }]) as Interaction;
    await Promise.all(client.listeners(Events.InteractionCreate).map((listener) => listener(interaction)));
    return screen;
  };

  return {
    client, guild, settings, config, roles, channels, people, zaru, done, posts, live, channel,
    /** gives the Member role a power, or another name */
    changeMemberRole: (change: Raw) => void (guild.roles as any)._add(Object.assign(roles.member, change)),
    /** a person types /zaru do:<text> [file:<image>]; `at` is when Discord says it was sent, if not the PC's now */
    zaruCommand: (who: Who, text: string, over: { where?: Raw; file?: string; at?: number } = {}) =>
      deliver(ChatInputCommandInteraction, who, over.where ?? channels.general, {
        type: 2,
        data: {
          id: old(), name: "zaru", type: 1,
          options: [{ name: "do", type: ApplicationCommandOptionType.String, value: text }, ...(over.file ? [{ name: "file", type: ApplicationCommandOptionType.Attachment, value: "77" }] : [])],
          resolved: over.file ? { attachments: { 77: { id: "77", filename: "image.png", size: 10, url: over.file, proxy_url: over.file, content_type: "image/png" } } } : {},
        },
      }, over.at === undefined ? undefined : idAt(over.at)),
    /** a person presses a button under an answer */
    press: (who: Who, on: Screen, label: string) => {
      const button = on.buttons.find((b) => b.label === label)!;
      return deliver(ButtonInteraction, who, channels.general, { type: 3, data: { component_type: 2, custom_id: button.custom_id }, message: message(channels.general.id, zaru, {}) });
    },
    /** something said in a channel earlier (`secondsAgo`) */
    said: (where: Raw, author: Raw, content: string, secondsAgo: number) => {
      const row = message(where.id, author, { content }, idAt(Date.now() - secondsAgo * 1000));
      history.set(where.id, [...(history.get(where.id) ?? []), row]);
      return row;
    },
    /** a new message in #general reaches every message listener the Admin module has */
    async chat(who: Who, content: string, extra: Raw = {}) {
      const row = message(channels.general.id, people[who], { content, ...extra });
      const arrived: Message = (client.channels.cache.get(channels.general.id) as any).messages._add(row);
      for (const event of adminModule.events ?? []) if (event.name === Events.MessageCreate) await event.execute(arrived);
      return row;
    },
    /** /safety access allow or deny for one person */
    safety: (effect: "allow" | "deny", who: Who, commandName = "zaru") => config.overrides.push({ commandName, allowType: "user", allowId: people[who].id, effect }),
  };
}

let w: ReturnType<typeof makeWorld>;
const web = vi.fn(async (input: unknown) => {
  throw new Error(`nothing here goes online: ${String(input)}`);
});

/** the questions Claude got */
const asked = () => claude.ask.mock.calls.map(([req]) => req as ClaudeRequest);
const says = (text: string) => claude.ask.mockResolvedValue({ text });
const plans = (reply: string, ...actions: Raw[]) => says(JSON.stringify({ reply, actions }));
/** a long text by its size and hash: any change to it shows, without a copy of it here */
const print = (text: string) => `${text.length} ${createHash("sha256").update(text).digest("hex").slice(0, 16)}`;
const secondsLater = (seconds: number) => vi.setSystemTime(Date.now() + seconds * 1000);

beforeEach(() => {
  vi.setSystemTime(TEN);
  vi.stubGlobal("fetch", web);
  claude.ask.mockReset();
  claude.pausedUntil.mockReset().mockReturnValue(null);
  web.mockClear();
  brainUsed.length = 0;
  w = makeWorld();
});
afterEach(() => {
  // Claude is only ever reached through lib/claude.ts's one question, never by another way out
  expect(web).not.toHaveBeenCalled();
  expect(brainUsed).toEqual([]);
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});
afterAll(() => void vi.useRealTimers());

// ───────────────────────────────────────────────────────────── what the module puts in a server

describe("the Admin module with the AI brain off", () => {
  /** "safety protect add role:Role!": every way to call a command, "!" marks what must be filled in */
  function usages(name: string, options: Raw[] = []): string[] {
    const nested = options.filter((o) => o.type <= ApplicationCommandOptionType.SubcommandGroup);
    if (nested.length) return nested.flatMap((o) => usages(`${name} ${o.name}`, o.options));
    return [[name, ...options.map((o) => `${o.name}:${ApplicationCommandOptionType[o.type]}${o.required ? "!" : ""}`)].join(" ")];
  }

  it("is the module 'admin', on from the start", () => {
    expect({ id: adminModule.id, name: adminModule.name, on: adminModule.defaultEnabled }).toEqual({ id: "admin", name: "Admin", on: true });
  });

  it("registers three slash commands, no more", () => {
    const commands = adminModule.commands.map((c) => c.data.toJSON() as Raw).sort((a, b) => a.name.localeCompare(b.name));
    expect(commands.map((c) => c.name)).toEqual(["safety", "set-rank-role", "zaru"]);
    expect(commands.flatMap((c) => usages(c.name, c.options))).toEqual([
      "safety protect add role:Role!",
      "safety protect remove role:Role!",
      "safety protect list",
      "safety access allow command:String! role:Role user:User",
      "safety access deny command:String! role:Role user:User",
      "safety access clear command:String! role:Role user:User",
      "safety access list",
      "safety money-log set channel:Channel!",
      "safety money-log off",
      "safety money-log show",
      "set-rank-role rank:String role:Role",
      "zaru do:String! file:Attachment",
    ]);
    // Discord hides all three from people without Manage Server
    expect(new Set(commands.map((c) => c.default_member_permissions))).toEqual(new Set([bits("ManageGuild")]));
  });

  it("describes /zaru in Discord's command picker as before", () => {
    const zaru = adminModule.commands.find((c) => c.data.name === "zaru")!.data.toJSON() as Raw;
    expect(zaru.description).toBe("Ask ZARU in plain words. Admins only — members use the prefix.");
    expect(zaru.options.map((o: Raw) => [o.name, o.description, o.max_length])).toEqual([
      ["do", 'e.g. "what can I play" or, for staff, "kick Rahul, spamming"', 1500],
      ["file", "an image to use: for an emoji, the server icon, or a post", undefined],
    ]);
  });

  it("answers 'zaru, …' once, as a reply to that message", async () => {
    says("Try Minecraft, it's easy to start.");
    const message = await w.chat("member", "zaru, which game should I start with?");
    expect(w.posts).toEqual([{ channel: "#general", replyTo: message.id, shown: { private: false, text: "Try Minecraft, it's easy to start." } }]);
    expect(asked().map((q) => q.job)).toEqual(["chat"]);
  });

  it("stays out of talk that doesn't start with its name", async () => {
    const answer = w.said(w.channels.general, w.zaru, "Try Minecraft, it's easy to start.", 30);
    const replyToZaru = { type: 19, message_reference: { type: 0, message_id: answer.id, channel_id: answer.channel_id, guild_id: w.guild.id }, referenced_message: answer, mentions: [w.zaru] };
    await w.chat("member", "is it free?", replyToZaru);
    await w.chat("member", "is it any good, zaru?", replyToZaru);
    await w.chat("member", "thanks", replyToZaru);
    await w.chat("admin", `ok so <@${w.zaru.id}> what do you think?`, { mentions: [w.zaru] });
    await w.chat("admin", `lock this channel please <@${w.zaru.id}>`, { mentions: [w.zaru] });
    expect(w.posts).toEqual([]);
    // no reaction and no "typing…" either
    expect(w.done).toEqual([]);
    expect(asked()).toEqual([]);
  });
});

// ───────────────────────────────────────────────────────────── who may use it

describe("who /zaru answers with the AI brain off", () => {
  const POINTER = "Slash `/zaru` is for admins. Members use `! …` (`!zaru …` is optional) or say `zaru, …`.";
  beforeEach(() => {
    w.settings.features.commandPrefix = "!";
  });

  it.each<[string, Who]>([["a member", "member"], ["a mod", "mod"]])("points %s at the server's prefix, privately", async (_name, who) => {
    const screen = await w.zaruCommand(who, "what can I play");
    expect(screen.answer).toEqual([{ private: true, text: POINTER }]);
    expect(asked()).toEqual([]);
  });

  it("refuses privately when /safety denies the command, the module is off, or settings are still loading", async () => {
    w.safety("deny", "admin");
    expect((await w.zaruCommand("admin", "hi")).answer).toEqual([{ private: true, text: "You are blocked from this command." }]);
    w.config.overrides = [];
    w.settings.moduleFlags.admin = false;
    expect((await w.zaruCommand("admin", "hi")).answer).toEqual([{ private: true, text: "Module `admin` is disabled here." }]);
    w.settings.moduleFlags.admin = true;
    w.config.permissionRows = markConfigUnknown([]);
    expect((await w.zaruCommand("admin", "hi")).answer).toEqual([{ private: true, text: "ZARU is still loading this server's settings. Try again in a few seconds." }]);
    expect(asked()).toEqual([]);
  });

  it("thinks and answers in public, in an open channel and in a staff room alike", async () => {
    plans("Two channels.");
    for (const where of [w.channels.general, w.channels.staff]) {
      const screen = await w.zaruCommand("admin", "how many channels are open to all", { where });
      expect(screen.answer).toEqual([{ private: false, thinking: true }, { private: false, text: "Two channels." }]);
      expect(screen.followUps).toEqual([]);
      secondsLater(4);
    }
    // the answer is the command's own reply; nothing else is posted
    expect(w.posts).toEqual([]);
    expect(w.done).toEqual([]);
  });

  it("says it is thinking before Claude is asked, so Discord gets its answer in time", async () => {
    w.safety("allow", "member");
    const meanwhile: Shown[][] = [];
    claude.ask.mockImplementation(async () => {
      meanwhile.push([...w.live.screen.answer]);
      return { text: JSON.stringify({ reply: "Hi.", actions: [] }) };
    });
    await w.zaruCommand("admin", "Say hi to the new people");
    await w.zaruCommand("member", "What should we play?");
    expect(meanwhile).toEqual([[{ private: false, thinking: true }], [{ private: false, thinking: true }]]);
  });

  it("an answer that can't be shown ends in a private note with an error id", async () => {
    w.safety("allow", "member");
    w.live.answersFail = true;
    for (const who of ["admin", "member"] as const) {
      plans("Two channels.");
      const screen = await w.zaruCommand(who, "how many channels are open to all");
      expect(screen.answer).toEqual([{ private: false, thinking: true }]);
      expect(screen.followUps).toEqual([{
        private: true,
        title: "ZARU hit a snag",
        body: expect.stringMatching(/^Something went wrong on ZARU's side\. Try again in a moment; if it keeps happening, tell an admin and quote the id\.\nError id: `[0-9a-f]{8}`$/),
      }]);
    }
  });

  it("an answer pings nobody", async () => {
    plans(`Ask <@${w.people.mod.id}>.`);
    const screen = await w.zaruCommand("admin", "whom should I ask about events");
    expect(screen.sent.at(-1)).toMatchObject({ content: `Ask <@${w.people.mod.id}>.`, allowed_mentions: { parse: [] } });
  });
});

// ───────────────────────────────────────────────────────────── staff: the planner

describe("/zaru for staff with the AI brain off", () => {
  /** the planner's question, line by line up to the server context, and that context */
  function parts(user: string) {
    const [before, context] = user.split("\n\nServer context:\n");
    return { lines: before!.split("\n"), context: JSON.parse(context!) as Raw };
  }

  it("asks Claude for one plan: the planner's prompt, its schema and room for 2000 tokens", async () => {
    plans("Nothing to change.");
    await w.zaruCommand("admin", "Tidy up the Server");
    expect(asked()).toHaveLength(1);
    const { system, user, schema, ...rest } = asked()[0]!;
    expect(rest).toEqual({ job: "plan", stableSystem: true, answerTokens: 2000, guildId: w.guild.id });
    expect(user).toContain("\nInstruction: Tidy up the Server\n");
    expect(system.startsWith("You are ZARU, an assistant that manages a Discord server on behalf of its staff.")).toBe(true);
    // the whole prompt and schema of the old planner; update these two only when that planner is changed on purpose
    expect(print(system)).toBe("19931 a3d2093b32bc1410");
    expect(print(JSON.stringify(schema))).toBe("2023 541540117f389436");
  });

  it("takes orders from someone with Manage Server too, and goes by role names where no staff roles are saved", async () => {
    plans("Nothing to change.");
    w.changeMemberRole({ permissions: bits("ManageGuild") });
    w.safety("allow", "member");
    await w.zaruCommand("member", "tidy up");

    w.config.overrides = [];
    w.config.permissionRows = [];
    w.changeMemberRole({ permissions: "0", name: "Server Admin" });
    secondsLater(4);
    await w.zaruCommand("member", "tidy up");
    expect(asked().map((q) => [q.job, q.user.split("\n")[0]!.replace(/^.*(ZARU rank \w+).*$/, "$1")])).toEqual([["plan", "ZARU rank member"], ["plan", "ZARU rank admin"]]);
  });

  it("tells Claude who asks, where, what was said there, and what the server looks like", async () => {
    w.settings.features.commandPrefix = "!";
    w.said(w.channels.general, w.people.member, "can we have a movie channel", 90);
    w.said(w.channels.general, w.zaru, "Ask an admin.", 60);
    plans("On it.");
    await w.zaruCommand("admin", "do what meena asked");
    const { lines, context } = parts(asked()[0]!.user);
    const now = lines.splice(2, 1)[0]!;
    expect(lines).toEqual([
      `Asker: Asha (id ${w.people.admin.id}, ZARU rank admin). Discord roles: Admin. Admin: channels, roles, settings, coins, and all moderation.`,
      `Given in channel: #general (id ${w.channels.general.id}); the word "here" means this channel.`,
      "Prefix: ! (commands also work as /name).",
      expect.stringMatching(/^Commands: \//),
      "Recent conversation in this channel (people talking, oldest first):",
      "Meena: can we have a movie channel",
      "ZARU: Ask an admin.",
      "Instruction: do what meena asked",
    ]);
    expect(Date.parse(/^Now: (\S+) \(.+\)\.$/.exec(now)![1]!)).toBe(TEN);

    const { server, zaru, channels, categories, roles, members, bot, ...managed } = context;
    expect(server).toEqual({ name: "Test Server", members: 5, bots: 1, inVoiceNow: 0, boosts: 0, boostTier: 0, verification: "Low", owner: { id: w.people.owner.id, name: "theowner" }, created: "2021-05-01", afkChannel: null, systemChannel: null, emojis: [] });
    expect(channels).toEqual(Object.values(w.channels).map((c) => ({ id: c.id, name: c.name, plain: c.name, kind: "text", category: null })));
    expect(categories).toEqual([]);
    expect(roles.map((r: Raw) => [r.id, r.name, r.members])).toEqual([[w.roles.zaru.id, "ZARU", 1], [w.roles.admin.id, "Admin", 1], [w.roles.mod.id, "Mod", 1], [w.roles.member.id, "Member", 1]]);
    expect(members.map((m: Raw) => [m.id, m.username, m.roles])).toEqual([[w.people.owner.id, "theowner", []], [w.people.admin.id, "asha_92", ["Admin"]], [w.people.mod.id, "mohit.k", ["Mod"]], [w.people.member.id, "meena07", ["Member"]]]);
    expect(bot).toBe("ZARU");
    expect(zaru.settings).toEqual({ log_channel: w.channels.log.id });
    expect(managed).toEqual({ recentCases: [], feeds: [], scheduledPosts: [], tags: [], autoResponses: [], stickyChannelIds: [], activeGiveaways: [] });
  });

  it("names the module's commands to Claude, as Discord lists them", async () => {
    plans("Use /safety.");
    await w.zaruCommand("admin", "how do I protect a role");
    expect(parts(asked()[0]!.user).lines).toContain("Commands: /safety protect|access|money-log · /set-rank-role · /zaru");
  });

  it("passes the attached image on, by its link", async () => {
    plans("Nice picture.");
    const file = "https://cdn.discordapp.com/attachments/1/2/image.png";
    await w.zaruCommand("admin", "what is this for", { file });
    expect(parts(asked()[0]!.user).lines).toContain(`Attachments on the message: ${file}`);
    // the link is all that is sent: no picture goes with the question
    const { system: _system, user: _user, schema: _schema, ...rest } = asked()[0]!;
    expect(rest).toEqual({ job: "plan", stableSystem: true, answerTokens: 2000, guildId: w.guild.id });
  });

  it("does an everyday order at once, reports it, and writes it to the staff log", async () => {
    plans("Slowing #general down.", { type: "set_slowmode", args: { channel: "here", seconds: 10 } });
    const screen = await w.zaruCommand("admin", "slow this channel to 10 seconds");
    const line = `✅ slowmode 10s in this channel: slowmode is 10s in <#${w.channels.general.id}>`;
    expect(w.done).toEqual(['PATCH /channels/#general {"rate_limit_per_user":10} (ZARU assistant, asked by asha_92)']);
    expect(screen.answer).toEqual([{ private: false, thinking: true }, { private: false, title: "ZARU", body: `Slowing #general down.\n\n${line}` }]);
    expect(w.posts).toEqual([{ channel: "#mod-log", shown: { private: false, title: "Assistant", body: `asha_92 asked ZARU to:\n${line}` } }]);
  });

  it("remembers the last orders in that channel, so 'undo' and 'it' make sense to Claude", async () => {
    plans("Slowing #general down.", { type: "set_slowmode", args: { channel: "here", seconds: 10 } });
    await w.zaruCommand("admin", "slow this channel to 10 seconds");
    secondsLater(4);
    await w.zaruCommand("admin", "undo it");
    expect(asked()[1]!.user).toContain(
      `Recent exchanges in this channel (oldest first):\n- Asha: slow this channel to 10 seconds → ZARU: Slowing #general down. (✅ slowmode 10s in this channel: slowmode is 10s in <#${w.channels.general.id}>)\n`,
    );
    // each order is one fresh question, with no turns before it
    expect(asked()).toHaveLength(2);
  });

  describe("an order that can't be undone", () => {
    const card = () => ({
      private: false,
      title: "Should I do it?",
      body: `Deleting #old-plans.\n\n**This cannot be undone.** Yes or no?\n\n• DELETE channel **#old-plans** (id ${w.channels.old.id})`,
      footer: "Only the person who asked can answer · expires in 5 minutes",
      buttons: ["Yes", "No"],
    });
    const order = () => {
      plans("Deleting #old-plans.", { type: "delete_channel", args: { channel: "old-plans" } });
      return w.zaruCommand("admin", "delete old-plans");
    };

    it("waits: the answer itself turns into a Yes / No card with the real target on it", async () => {
      const screen = await order();
      expect(screen.answer).toEqual([{ private: false, thinking: true }, card()]);
      expect(w.posts).toEqual([]);
      expect(w.done).toEqual([]);
    });

    it("Yes does it and puts the result where the card was, without asking Claude again", async () => {
      const pressed = await w.press("admin", await order(), "Yes");
      expect(w.done).toEqual(["DELETE /channels/#old-plans (ZARU assistant, asked by asha_92)"]);
      expect(pressed.last).toEqual({ private: false, title: "ZARU", body: `Done with "delete old-plans":\n\n✅ DELETE channel ${w.channels.old.id}: deleted #old-plans` });
      expect(pressed.sent.at(-1)!.components).toEqual([]);
      expect(asked()).toHaveLength(1);
    });
  });

  it("a clean-up takes only what was there when the command was sent, by Discord's clock", async () => {
    // the PC's clock is two minutes ahead of Discord's
    const sent = TEN - 120_000;
    const before = [w.said(w.channels.general, w.people.member, "old one", 170), w.said(w.channels.general, w.people.member, "old two", 160)];
    plans("Clearing the last 50.", { type: "purge", args: { channel: "here", amount: 50 } });
    const screen = await w.zaruCommand("admin", "purge 50 here", { at: sent });
    expect(screen.last).toMatchObject({ title: "Should I do it?", buttons: ["Yes", "No"] });
    w.said(w.channels.general, w.people.member, "written while the card waited", 90);
    await w.press("admin", screen, "Yes");
    expect(w.done).toHaveLength(1);
    const [route, body] = w.done[0]!.split(" {");
    expect(route).toBe("POST /channels/#general/messages/bulk-delete");
    expect(JSON.parse(`{${body}`).messages.sort()).toEqual(before.map((m) => m.id).sort());
  });

  it("a mod let in by /safety still can't order admin work: nothing runs, and the part is named", async () => {
    w.safety("allow", "mod");
    plans("Making it.", { type: "set_slowmode", args: { channel: "here", seconds: 5 } }, { type: "create_role", args: { name: "Raiders" } });
    const screen = await w.zaruCommand("mod", "slow this down and make a Raiders role");
    expect(asked()[0]!.user).toContain("ZARU rank mod). Discord roles: Mod. Mod: lock, unlock, kick,");
    expect(screen.last).toEqual({ private: false, text: "You don't have permission for that. Ask an admin or the owner. Nothing was done. This part needs a higher rank:\n• create role **Raiders**" });
    expect(w.done).toEqual([]);
  });

  it("answers small talk and a scam clean-up without Claude", async () => {
    const ask = async (text: string) => {
      secondsLater(4);
      return (await w.zaruCommand("admin", text)).last;
    };
    expect(await ask("hello")).toEqual({ private: false, text: "Hey. What do you need?" });
    expect(await ask("who made you")).toEqual({ private: false, text: "I'm ZARU, made by Abuzar." });
    expect(await ask("remove the scam posts from the whole server")).toMatchObject({ title: "Should I do it?", body: expect.stringContaining("Clearing the scam image pings from every channel.") });
    expect(asked()).toEqual([]);
  });

  it("asks for a moment between two orders", async () => {
    plans("Done.");
    await w.zaruCommand("admin", "tidy up");
    secondsLater(2);
    expect((await w.zaruCommand("admin", "tidy up again")).last).toEqual({ private: false, text: "One thing at a time; try again in a moment." });
    expect(asked()).toHaveLength(1);
  });

  it("says so when Claude doesn't answer, today's budget is spent, or the host has no key", async () => {
    claude.ask.mockRejectedValue(new Error("overloaded"));
    expect((await w.zaruCommand("admin", "tidy up")).last).toEqual({ private: false, text: "I couldn't think that through right now (the AI didn't answer). Try again in a minute." });
    expect(asked()).toHaveLength(1);

    secondsLater(4);
    const at = Date.UTC(2026, 11, 25) / 1000;
    claude.pausedUntil.mockReturnValue(at * 1000);
    expect((await w.zaruCommand("admin", "tidy up")).last).toEqual({
      private: false,
      text: `I can't plan that right now: today's AI budget (AI_DAILY_BUDGET_USD) is used up, so instructions pause until <t:${at}:t> (<t:${at}:R>). Slash commands still work.`,
    });

    secondsLater(4);
    vi.stubEnv("ANTHROPIC_API_KEY", "");
    expect((await w.zaruCommand("admin", "tidy up")).last).toEqual({ private: false, text: "I can't understand instructions without an AI key on my host (GEMINI_API_KEY, OPENAI_API_KEY or ANTHROPIC_API_KEY)." });
    expect(asked()).toHaveLength(1);
  });
});

// ───────────────────────────────────────────────────────────── members let in by /safety: chat

describe("/zaru for a member allowed by /safety, with the AI brain off", () => {
  beforeEach(() => w.safety("allow", "member"));

  it("chats: one plain question to Claude, one public answer", async () => {
    w.settings.features.commandPrefix = ";";
    w.said(w.channels.general, w.people.mod, "game night at 8", 60);
    says("Minecraft, no contest.");
    const screen = await w.zaruCommand("member", "Best game for tonight?", { file: "https://cdn.discordapp.com/attachments/1/2/image.png" });
    expect(screen.answer).toEqual([{ private: false, thinking: true }, { private: false, text: "Minecraft, no contest." }]);
    expect(w.done).toEqual([]);
    expect(asked()).toHaveLength(1);
    const { system, ...rest } = asked()[0]!;
    // no plan, no schema, no cached prompt, and the image is not passed on
    expect(rest).toEqual({
      job: "chat",
      user: "Recent conversation in this channel (oldest first):\nMohit: game night at 8\n\nMeena: Best game for tonight?",
      answerTokens: 500,
      guildId: w.guild.id,
    });
    expect(system.startsWith('You are ZARU — a real person who moderates "Test Server", chatting in #general (topic: talk about anything) like anyone else here.')).toBe(true);
    expect(system).toContain("This speaker is Meena, ZARU rank member, Discord roles: Member. Member: chat with ?");
    expect(system).toContain('Commands: ZARU\'s prefix is ";" ');
    // the whole chat prompt (the command list is pinned above); update only when the old chat is changed on purpose
    expect(print(system.replace(/Full list: .*? You know:/, "Full list: … You know:"))).toBe("3771 a7a19937770b3f90");
  });

  it("tells Claude that a DJ is one", async () => {
    w.config.permissionRows.push({ rank: "dj", roleId: w.roles.member.id } as PermissionRoleRow);
    says("Your call.");
    await w.zaruCommand("member", "what's next");
    expect(asked()[0]!.job).toBe("chat");
    expect(asked()[0]!.system).toContain("This speaker is Meena, ZARU rank dj, Discord roles: Member. DJ: music plus member commands. No moderation.");
  });

  it("answers what a role can see from Discord itself, naming only channels the asker can open", async () => {
    const team = w.channel("Team Rooms", 4, { type: ChannelType.GuildCategory });
    w.channel("team-chat", 5, { parent_id: team.id });
    w.channel("team-leads", 6, { parent_id: team.id, permission_overwrites: [{ id: w.guild.id, type: 0, allow: "0", deny: bits("ViewChannel") }] });
    const screen = await w.zaruCommand("member", "what can the Member role see in Team Rooms?");
    expect(screen.last).toEqual({ private: false, text: "The Member role can see the Team Rooms category. Visible inside: #team-chat." });
    expect(asked()).toEqual([]);
  });

  it("chats on under a /safety rule made for the new brain's own command", async () => {
    w.safety("deny", "member", "ask");
    says("Chess.");
    expect((await w.zaruCommand("member", "What should we play?")).last).toEqual({ private: false, text: "Chess." });
  });

  it("turns down a moderation order privately, before thinking about it", async () => {
    const screen = await w.zaruCommand("member", "kick mohit");
    expect(screen.answer).toEqual([{ private: true, text: "You don't have permission for moderation power." }]);
    expect(asked()).toEqual([]);
    expect(w.done).toEqual([]);
  });

  it("checks Claude's words before posting them", async () => {
    w.settings.moderation.blockedWords = ["dhakkan"];
    const answer = async (text: string) => {
      says(text);
      return (await w.zaruCommand("member", "say something")).last;
    };
    expect(await answer("you dhakkan")).toEqual({ private: false, text: "I can't post that one. Ask me another way." });
    expect(await answer("join discord.gg/abcdef now")).toEqual({ private: false, text: "join [invite link removed] now" });
    expect((await answer("word ".repeat(600)))!.text).toHaveLength(1900);
  });

  it("always says something, also with no answer, no budget or no key", async () => {
    const nothing = { private: false, text: "I didn't catch that." };
    says("  ");
    expect((await w.zaruCommand("member", "say something")).last).toEqual(nothing);
    claude.ask.mockRejectedValue(new Error("overloaded"));
    expect((await w.zaruCommand("member", "say something")).last).toEqual(nothing);
    const at = Date.UTC(2026, 11, 25);
    claude.pausedUntil.mockReturnValue(at);
    for (let i = 0; i < 2; i++) {
      expect((await w.zaruCommand("member", "say something")).last).toEqual({ private: false, text: `My AI brain is resting until <t:${at / 1000}:t>: today's AI budget is used up.` });
    }
    expect(asked()).toHaveLength(2);
    vi.stubEnv("ANTHROPIC_API_KEY", "");
    expect((await w.zaruCommand("member", "say something")).last).toEqual(nothing);
  });

  it("answers 60 questions an hour, then says when to come back", async () => {
    says("Sure.");
    for (let i = 0; i < 60; i++) expect((await w.zaruCommand("member", "tell me a fact")).last!.text).toBe("Sure.");
    for (let i = 0; i < 2; i++) {
      expect((await w.zaruCommand("member", "tell me a fact")).last).toEqual({ private: false, text: `That's a lot of questions for one hour. Ask me again <t:${TEN / 1000 + 3600}:R>.` });
    }
    expect(asked()).toHaveLength(60);
    secondsLater(3601);
    expect((await w.zaruCommand("member", "tell me a fact")).last!.text).toBe("Sure.");
  });
});
