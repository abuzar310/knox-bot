// Baseline for AI_AGENT=off: what people see when they press ZARU's buttons (interactions/components.ts), above all the
// Yes / No card the assistant posts before it does something that can't be undone. An order is given the way staff give
// it ("zaru, …"), the card is read as it stands in the channel, and presses go through the real button handler. Only
// Discord's REST, the database and lib/claude.ts are stand-ins, so this file says nothing about how the code is built.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ButtonInteraction, ButtonStyle, ChannelType, ClientUser, PermissionFlagsBits, type ChatInputCommandInteraction, type Guild, type GuildMember, type TextChannel } from "discord.js";
import { getTableColumns, is, SQL } from "drizzle-orm";
import { PgDialect, type PgTable } from "drizzle-orm/pg-core";
import { parseGuildSettings } from "@knox/config";
import { giveaways, reactionPanels, tempVoiceChannels, tickets } from "@knox/db";
import { KnoxClient } from "../../../client.js";
import { loadingStandIn } from "../../../config/guild-cache.js";
import { handleKnoxButton } from "../../../interactions/components.js";
import { assistantEvent } from "../../../modules/admin/events/assistant.js";
import { reportMessage, type Brain } from "../../../modules/community/lib/server-report.js";
import { askYesNo } from "../../../modules/moderation/lib/yes-no.js";

type Raw = Record<string, any>;

/** every question that reached Claude, and what it answers with next */
const claude = vi.hoisted(() => {
  process.env.AI_AGENT = "off";
  // only says "this host runs on Claude": every call is answered below
  process.env.ANTHROPIC_API_KEY = "none";
  for (const name of ["AI_PROVIDER", "OPENAI_API_KEY", "GEMINI_API_KEY"]) delete process.env[name];
  return { asked: [] as Array<{ job: string; system: string; user: string }>, answer: {} as unknown };
});

vi.mock("../../claude.js", async (original) => {
  const unexpected = async () => {
    throw new Error("only askClaude is used while AI_AGENT is off");
  };
  return {
    ...(await original<object>()),
    claudePausedUntil: () => null,
    askClaude: async (question: { job: string; system: string; user: string }) => {
      claude.asked.push(question);
      return { text: JSON.stringify(claude.answer), model: "claude", costUsd: 0, ms: 1, stopReason: "end_turn" };
    },
    claudeToolRequest: unexpected,
    countToolTokens: unexpected,
  };
});

// ───────────────────────────────────────────────────────────── a small Discord

const START = Date.UTC(2026, 9, 26, 12);
const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const DAY = 24 * 60 * MINUTE;

let serial = 0;
/** a new Discord id made at `at` */
const idAt = (at = Date.now()) => ((BigInt(at - 1_420_070_400_000) << 22n) + BigInt(++serial)).toString();
const can = (...perms: Array<keyof typeof PermissionFlagsBits>) => perms.reduce((sum, p) => sum | PermissionFlagsBits[p], 0n).toString();

/** a message the way someone reading the channel sees it */
function look(raw: Raw) {
  const embed = raw.embeds?.[0];
  return {
    text: (raw.content ?? "") as string,
    title: (embed?.title ?? "") as string,
    body: (embed?.description ?? "") as string,
    footer: (embed?.footer?.text ?? "") as string,
    buttons: (raw.components ?? []).flatMap((row: Raw) => row.components.map((b: Raw) => b.label)) as string[],
  };
}

/** what a press brought back: new messages (private = only the presser sees it) and the form that opened, if any */
type Answer = { answered: boolean; told: Array<{ text: string; private: boolean }>; form: string | null };
/** taken without a word: what changed, if anything, is the message the button sits on */
const QUIETLY: Answer = { answered: true, told: [], form: null };
const privately = (text: string): Answer => ({ ...QUIETLY, told: [{ text, private: true }] });
const publicly = (text: string): Answer => ({ ...QUIETLY, told: [{ text, private: false }] });
const form = (title: string): Answer => ({ ...QUIETLY, form: title });

/**
 * Rows per table. "column = value" conditions are applied, and so is the one JSON list ZARU appends to in place (a
 * giveaway's entries: `list || new`, unless `not (list @> own)`). Updates change the rows; inserts only hand back an id.
 */
function fakeDb() {
  const rows = new Map<unknown, Raw[]>();
  const dialect = new PgDialect();
  const written = (part: SQL) => dialect.sqlToQuery(part);
  const keyOf = (table: PgTable, column: string) => Object.entries(getTableColumns(table)).find(([, c]) => c.name === column)![0];
  const matching = (table: PgTable, where?: SQL): Raw[] => {
    const all = rows.get(table) ?? [];
    if (!where) return all;
    const { sql, params } = written(where);
    const equal = [...sql.matchAll(/"\w+"\."(\w+)" = \$(\d+)/g)].map(([, column, n]) => [keyOf(table, column!), params[Number(n) - 1]] as const);
    const without = [...sql.matchAll(/not \("\w+"\."(\w+)" @> \$(\d+)::jsonb\)/g)].map(([, column, n]) => [keyOf(table, column!), JSON.parse(String(params[Number(n) - 1]))[0]] as const);
    return all.filter((row) => equal.every(([key, value]) => row[key] === value) && without.every(([key, value]) => !row[key].includes(value)));
  };
  const change = (table: PgTable, set: Raw, where?: SQL): Raw[] => {
    const hit = matching(table, where);
    for (const row of hit) for (const [key, value] of Object.entries(set)) row[key] = is(value, SQL) ? [...row[key], ...JSON.parse(String(written(value).params[0]))] : value;
    return hit;
  };
  /** a query that takes any step and runs when it is awaited; `steps` holds what each step was given */
  const query = (run: (steps: Raw) => unknown, steps: Raw = {}): any =>
    new Proxy(() => undefined, {
      get: (_t, step) =>
        step === "then"
          ? (ok: (v: unknown) => unknown, bad: (e: unknown) => unknown) => Promise.resolve().then(() => run(steps)).then(ok, bad)
          : (arg: unknown) => query(run, { ...steps, [step]: arg }),
    });
  const db = {
    select: () => query(({ from, where }) => structuredClone(matching(from, where))),
    insert: () => query(({ values }) => [{ id: 1, ...values }]),
    update: (table: PgTable) => query(({ set, where }) => structuredClone(change(table, set, where))),
    delete: () => query(() => []),
  };
  return { db, rows };
}

function openServer() {
  const client = new KnoxClient();
  const inside = client as any;
  const user = (username: string, bot = false): Raw => ({ id: idAt(START - 900 * DAY), username, global_name: null, discriminator: "0", avatar: null, bot });
  const zaru = user("ZARU", true);
  inside.user = Reflect.construct(ClientUser, [client, zaru]);

  const guildId = idAt(START - 900 * DAY);
  const role = (id: string, name: string, position: number, permissions = "0"): Raw => ({ id, name, position, permissions, color: 0, colors: { primary_color: 0 }, hoist: false, managed: false, mentionable: false, flags: 0 });
  const newRole = (name: string, position: number, permissions?: string) => role(idAt(START - 800 * DAY), name, position, permissions);
  const roles = {
    gamer: newRole("Gamer", 1),
    vip: newRole("VIP", 2),
    desk: newRole("Front desk", 3, can("ManageChannels")),
    mod: newRole("Mod", 5, can("KickMembers", "BanMembers", "ModerateMembers", "ManageMessages")),
    admin: newRole("Admin", 8, can("Administrator")),
    zaru: newRole("ZARU", 10, can("ViewChannel", "SendMessages", "EmbedLinks", "ReadMessageHistory", "ManageMessages", "ManageRoles", "ManageChannels", "KickMembers", "BanMembers", "ModerateMembers")),
    boss: newRole("Boss", 12),
  };
  const owner = user("theowner");
  const guild = inside.guilds._add({
    id: guildId,
    name: "Home",
    owner_id: owner.id,
    icon: null,
    features: [],
    emojis: [],
    stickers: [],
    verification_level: 1,
    premium_tier: 0,
    preferred_locale: "en-US",
    roles: [role(guildId, "@everyone", 0, can("ViewChannel", "SendMessages", "ReadMessageHistory")), ...Object.values(roles)],
    channels: [],
    members: [],
  }) as Guild;

  const rawMembers = new Map<string, Raw>();
  const join = (account: Raw, roleIds: string[] = [], nick: string | null = null): GuildMember => {
    const row = { user: account, nick, roles: roleIds, joined_at: new Date(START - 100 * DAY).toISOString(), deaf: false, mute: false, flags: 0, pending: false };
    rawMembers.set(account.id, row);
    guild.memberCount = rawMembers.size;
    return (guild.members as any)._add(structuredClone(row));
  };
  const setRoles = (member: GuildMember, roleIds: string[]) => {
    const row = rawMembers.get(member.id)!;
    row.roles = roleIds;
    (guild.members.cache.get(member.id) as any)?._patch(structuredClone(row));
  };
  const people = {
    owner: join(owner),
    zaru: join(zaru, [roles.zaru.id]),
    admin: join(user("adminuser"), [roles.admin.id], "Asha"),
    mod: join(user("moduser"), [roles.mod.id], "Meera"),
    otherMod: join(user("secondmod"), [roles.mod.id], "Dev"),
    /** no staff rank, only Discord's Manage Channels */
    desk: join(user("deskuser"), [roles.desk.id], "Isha"),
    rahul: join(user("rahul_99"), [], "Rahul"),
    priya: join(user("priya_07"), [], "Priya"),
  };

  const rawChannels = new Map<string, Raw>();
  const channel = (name: string, type = ChannelType.GuildText) => {
    const raw = { id: idAt(START - 700 * DAY), guild_id: guildId, name, type, position: 1, parent_id: null, permission_overwrites: [], topic: null };
    rawChannels.set(raw.id, raw);
    return inside.channels._add(structuredClone(raw), guild);
  };
  const general = channel("general") as TextChannel;
  const log = channel("mod-log") as TextChannel;

  const settings = parseGuildSettings({});
  settings.logChannelId = log.id;
  const config = {
    settings,
    permissionRows: [
      { guildId, roleId: roles.mod.id, rank: "mod" },
      { guildId, roleId: roles.admin.id, rank: "admin" },
    ],
    overrides: [] as Raw[],
  };
  const state = { config: config as unknown };
  inside.guildConfig = { get: async () => state.config, peek: () => state.config, invalidate: () => undefined };
  const database = fakeDb();
  inside.db = database.db;

  // ── messages, and what Discord does with the calls ZARU makes
  const messages = new Map<string, Raw[]>();
  const say = (channelId: string, author: Raw, body: Raw): Raw => {
    const { content, embeds, components, flags, attachments } = body;
    const raw: Raw = { id: idAt(), channel_id: channelId, author, content: content ?? "", embeds: embeds ?? [], components: components ?? [], flags: flags ?? 0, attachments: attachments ?? [], mentions: [], mention_roles: [], mention_everyone: false, pinned: false, tts: false, type: 0, timestamp: new Date().toISOString(), edited_timestamp: null };
    messages.set(channelId, [...(messages.get(channelId) ?? []), raw]);
    return raw;
  };
  const edit = (raw: Raw, body: Raw) => {
    for (const part of ["content", "embeds", "components"]) if (body[part] !== undefined) raw[part] = body[part] ?? "";
    return raw;
  };
  const kicked: string[] = [];
  const dms: Array<{ to: string; text: string }> = [];
  type Press = { card: Raw; first: Raw | null; answers: Raw[]; form: Raw | null };
  /** every press, by interaction token, and the ones ZARU is still working on */
  const presses = new Map<string, Press>();
  const working = new Set<Press>();
  /** work done before the press was answered: Discord gives up on a press after 3 seconds */
  const beforeAnswer: string[] = [];
  /** true while Discord refuses to give or take roles */
  const refusing = { roles: false };
  const mayGiveRoles = () => {
    if (refusing.roles) throw new Error("Missing Permissions");
  };

  const answerPress = (token: string, call: { type: number; data?: Raw }) => {
    const press = presses.get(token)!;
    if (call.type === 4 || call.type === 5) {
      press.first = { content: "", embeds: [], components: [], ...call.data };
      press.answers.push(press.first!);
    } else if (call.type === 6 || call.type === 7) {
      press.first = press.card;
      if (call.type === 7) edit(press.card, call.data ?? {});
    } else if (call.type === 9) press.form = call.data!;
    else throw new Error(`a press answered with type ${call.type}`);
  };
  const routes: Array<[string, RegExp, (m: string[], body: any, query?: URLSearchParams) => unknown]> = [
    ["POST", /^\/interactions\/\d+\/(\w+)\/callback$/, ([token], body) => answerPress(token!, body)],
    ["PATCH", /^\/webhooks\/\d+\/(\w+)\/messages\/@original$/, ([token], body) => ({ ...say("answers", zaru, {}), ...edit(presses.get(token!)!.first!, body) })],
    ["POST", /^\/webhooks\/\d+\/(\w+)$/, ([token], body) => {
      presses.get(token!)!.answers.push({ content: "", embeds: [], components: [], ...body });
      return say("answers", zaru, body);
    }],
    ["POST", /^\/channels\/(\d+)\/messages$/, ([id], body) => {
      const dm = [...rawMembers.keys()].find((userId) => id === `9${userId}`);
      if (dm) dms.push({ to: dm, text: body.content });
      // files go up beside the message, and Discord writes the list of them itself
      return say(id!, zaru, { ...body, attachments: [] });
    }],
    ["GET", /^\/channels\/(\d+)\/messages$/, ([id], _body, query) => {
      const before = query?.get("before");
      return [...(messages.get(id!) ?? [])].filter((m) => !before || BigInt(m.id) < BigInt(before)).reverse().slice(0, Number(query?.get("limit") ?? 50));
    }],
    ["POST", /^\/channels\/(\d+)\/messages\/bulk-delete$/, ([id], body) => void messages.set(id!, messages.get(id!)!.filter((m) => !body.messages.includes(m.id)))],
    ["POST", /^\/channels\/\d+\/typing$/, () => undefined],
    ["POST", /^\/users\/@me\/channels$/, (_m, body) => ({ id: `9${body.recipient_id}`, type: ChannelType.DM, recipients: [rawMembers.get(body.recipient_id)!.user] })],
    ["DELETE", /^\/guilds\/\d+\/members\/(\d+)$/, ([id]) => {
      kicked.push(id!);
      rawMembers.delete(id!);
      guild.members.cache.delete(id!);
    }],
    ["POST", /^\/guilds\/\d+\/channels$/, (_m, body) => rawChannels.get(channel(body.name, body.type).id)],
    ["PATCH", /^\/channels\/(\d+)$/, ([id], body) => Object.assign(rawChannels.get(id!)!, body.name ? { name: body.name } : {})],
    ["PUT", /^\/channels\/\d+\/permissions\/\d+$/, () => undefined],
    ["PUT", /^\/guilds\/\d+\/members\/(\d+)\/roles\/(\d+)$/, ([id, roleId]) => mayGiveRoles() ?? setRoles(guild.members.cache.get(id!)!, [...rawMembers.get(id!)!.roles, roleId!])],
    ["DELETE", /^\/guilds\/\d+\/members\/(\d+)\/roles\/(\d+)$/, ([id, roleId]) => mayGiveRoles() ?? setRoles(guild.members.cache.get(id!)!, rawMembers.get(id!)!.roles.filter((r: string) => r !== roleId))],
  ];
  /** calls this server had no answer for: a test that passes must not have made any */
  const strays: string[] = [];
  inside.rest.request = async (call: Raw) => {
    const path = decodeURIComponent(call.fullRoute);
    for (const [method, route, handler] of routes) {
      const found = method === call.method ? route.exec(path) : null;
      if (!found) continue;
      if (!/^\/(interactions|webhooks)\//.test(path) && [...working].some((p) => !p.first && !p.form)) beforeAnswer.push(`${call.method} ${path}`);
      const body = call.body === undefined ? undefined : JSON.parse(JSON.stringify(call.body, (_k, v) => (typeof v === "bigint" ? v.toString() : v)));
      const result = handler(found.slice(1), body, call.query);
      return result === undefined ? undefined : structuredClone(result);
    }
    strays.push(`${call.method} ${path}`);
    throw new Error(`no answer for ${call.method} ${path}`);
  };

  /** someone presses a button on a message, in the message's own channel */
  async function press(who: GuildMember, customId: string, on: Raw = say(general.id, zaru, { content: "a panel" }), where: { dm?: boolean } = {}): Promise<Answer> {
    const id = idAt();
    const token = `press${id}`;
    const pressed: Press = { card: on, first: null, answers: [], form: null };
    presses.set(token, pressed);
    const account = { ...rawMembers.get(who.id)!.user };
    const place = where.dm
      ? { channel: { id: idAt(), type: ChannelType.DM }, user: account }
      : { guild_id: guildId, channel: { id: on.channel_id, type: ChannelType.GuildText }, member: { ...structuredClone(rawMembers.get(who.id)!), permissions: who.permissions.bitfield.toString() } };
    const interaction = Reflect.construct(ButtonInteraction, [
      client,
      { id, token, type: 3, version: 1, application_id: zaru.id, ...place, message: structuredClone(on), data: { custom_id: customId, component_type: 2 }, entitlements: [], authorizing_integration_owners: {}, app_permissions: "0", locale: "en-US" },
    ]) as ButtonInteraction;
    working.add(pressed);
    await handleKnoxButton(interaction, client).finally(() => working.delete(pressed));
    return { answered: pressed.first !== null || pressed.form !== null, told: pressed.answers.map((raw) => ({ text: raw.content || raw.embeds?.[0]?.title || "", private: (Number(raw.flags ?? 0) & 64) === 64 })), form: pressed.form?.title ?? null };
  }

  /** the last press: what it was told in full, and the form it opened */
  const lastPress = () => [...presses.values()].at(-1)!;

  /** a staff member writes to ZARU in #general; returns ZARU's reply as it stands in the channel */
  async function order(who: GuildMember, words: string, picture?: string): Promise<Raw> {
    const raw = say(general.id, rawMembers.get(who.id)!.user, { content: words, attachments: picture ? [{ id: idAt(), filename: "picture.png", size: 9, url: picture, proxy_url: picture }] : [] });
    const message = (general.messages as any)._add({ ...structuredClone(raw), guild_id: guildId, member: rawMembers.get(who.id) });
    await assistantEvent.execute(message);
    return messages.get(general.id)!.at(-1)!;
  }

  return { client, guild, roles, people, general, log, messages, settings, config, state, rows: database.rows, kicked, dms, strays, beforeAnswer, refusing, say, press, lastPress, order, setRoles, channel, zaruAccount: zaru };
}

let s: ReturnType<typeof openServer>;

beforeEach(() => {
  vi.useFakeTimers({ now: START, toFake: ["Date"] });
  claude.asked.length = 0;
  claude.answer = { reply: "", actions: [] };
  s = openServer();
});

afterEach(() => {
  expect(s.strays).toEqual([]);
  vi.useRealTimers();
});

const later = (ms: number) => vi.setSystemTime(Date.now() + ms);
const button = (card: Raw, label: string): string => card.components.flatMap((row: Raw) => row.components).find((b: Raw) => b.label === label).custom_id;
const inLog = () => (s.messages.get(s.log.id) ?? []).map(look);

/** a mod asks ZARU to kick Rahul; the card that asks first is up, nothing has happened */
async function kickCard(who = s.people.mod) {
  claude.answer = { reply: "Kicking Rahul.", actions: [{ type: "kick", args: { member: "rahul_99", reason: "spamming" } }] };
  const card = await s.order(who, "zaru, please kick rahul, he keeps spamming");
  return { card, yes: button(card, "Yes"), no: button(card, "No"), asked: look(card) };
}

// ───────────────────────────────────────────────────────────── the assistant's card

describe("the Yes / No card", () => {
  it("names the step, the member and the reason, and waits", async () => {
    const { card, asked } = await kickCard();
    expect(asked).toEqual({
      text: "",
      title: "Should I do it?",
      body: `Kicking Rahul.\n\n**This cannot be undone.** Yes or no?\n\n• kick **Rahul** (@rahul_99, id ${s.people.rahul.id}) (spamming)`,
      footer: "Only the person who asked can answer · expires in 5 minutes",
      buttons: ["Yes", "No"],
    });
    expect(card.components[0].components.map((b: Raw) => b.style)).toEqual([ButtonStyle.Danger, ButtonStyle.Secondary]);
    expect(s.kicked).toEqual([]);
    expect(s.dms).toEqual([]);
    expect(inLog()).toEqual([]);
    // one planning question, with the words after "zaru,"
    expect(claude.asked.map((q) => q.job)).toEqual(["plan"]);
    expect(claude.asked[0]!.user).toContain("Instruction: please kick rahul, he keeps spamming");
  });

  it("asks before clearing scam posts too, without a question to Claude", async () => {
    const card = await s.order(s.people.mod, "zaru, remove the scam posts here");
    expect(look(card)).toMatchObject({ title: "Should I do it?", buttons: ["Yes", "No"] });
    expect(look(card).body).toContain("• delete @everyone image-scam posts in this channel (last 100 messages)");
    expect(await s.press(s.people.mod, button(card, "Yes"), card)).toEqual(QUIETLY);
    expect(look(card)).toMatchObject({ title: "ZARU", buttons: [] });
    expect(look(card).body).toContain(`no scam image pings in the last 100 messages of <#${s.general.id}>`);
    expect(claude.asked).toEqual([]);
  });
});

describe("Yes from the person who asked", () => {
  it("does it once, turns the card into the result and writes to the log", async () => {
    const { card, yes } = await kickCard();
    expect(await s.press(s.people.mod, yes, card)).toEqual(QUIETLY);
    expect(s.kicked).toEqual([s.people.rahul.id]);
    expect(s.dms).toEqual([{ to: s.people.rahul.id, text: "**Home:** you were kicked.\nReason: spamming" }]);
    const line = `✅ kick ${s.people.rahul.id} (spamming): kicked <@${s.people.rahul.id}> · case #1`;
    expect(look(card)).toEqual({ text: "", title: "ZARU", body: `Done with "please kick rahul, he keeps spamming":\n\n${line}`, footer: "", buttons: [] });
    expect(inLog()).toEqual([
      expect.objectContaining({ title: "Member kicked" }),
      expect.objectContaining({ title: "Assistant", body: `${s.people.mod.user.tag} asked ZARU to:\n${line}` }),
    ]);
    // the press itself asks Claude nothing, and is answered before the work starts, so a slow job can't fail it
    expect(claude.asked).toHaveLength(1);
    expect(s.beforeAnswer).toEqual([]);
  });

  it("runs every step the card listed, in order; one that fails doesn't stop the rest", async () => {
    const { rahul, priya } = s.people;
    const picture = "https://cdn.discordapp.com/attachments/1/2/picture.png";
    claude.answer = {
      reply: "Kicking both and posting the notice.",
      actions: [
        { type: "kick", args: { member: "rahul_99", reason: "spamming" } },
        { type: "kick", args: { member: "priya_07", reason: "spamming" } },
        { type: "send_embed", args: { channel: "here", name: "Notice", text: "No spam, please." } },
      ],
    };
    const card = await s.order(s.people.mod, "zaru, kick rahul and priya and post a notice here with this picture", picture);
    expect(look(card).body.split("\n\n").at(-1)).toBe(
      `• kick **Rahul** (@rahul_99, id ${rahul.id}) (spamming)\n• kick **Priya** (@priya_07, id ${priya.id}) (spamming)\n• post an embed **Notice** in this channel`,
    );
    s.setRoles(rahul, [s.roles.boss.id]);
    await s.press(s.people.mod, button(card, "Yes"), card);
    expect(s.kicked).toEqual([priya.id]);
    // the picture on the order goes with it, also when the post had to wait for Yes
    expect(s.messages.get(s.general.id)!.at(-1)!.embeds[0]).toMatchObject({ title: "Notice", description: "No spam, please.", image: { url: picture } });
    expect(look(card).body.split("\n\n")).toEqual([
      'Done with "kick rahul and priya and post a notice here with this picture":',
      `❌ kick ${rahul.id} (spamming): they outrank you (or it's you, or the owner)\n✅ kick ${priya.id} (spamming): kicked <@${priya.id}> · case #1\n✅ post an embed **Notice** in this channel: posted in <#${s.general.id}>`,
    ]);
  });

  it("the card and its result wear the server's colour", async () => {
    s.settings.embedColor = "#123456";
    const { card, yes } = await kickCard();
    expect(card.embeds[0].color).toBe(0x123456);
    await s.press(s.people.mod, yes, card);
    expect(card.embeds[0].color).toBe(0x123456);
  });

  it("the result quotes the start of a long order", async () => {
    const words = `please kick rahul, ${"he keeps spamming the same link ".repeat(6)}`.trim();
    claude.answer = { reply: "Kicking Rahul.", actions: [{ type: "kick", args: { member: "rahul_99" } }] };
    const card = await s.order(s.people.mod, `zaru, ${words}`);
    await s.press(s.people.mod, button(card, "Yes"), card);
    expect(look(card).body.split("\n")[0]).toBe(`Done with "${words.slice(0, 120)}":`);
  });

  it("acts on the member the card named, also when they changed their name while it waited", async () => {
    const { card, yes } = await kickCard();
    const { rahul, priya } = s.people;
    (rahul as any)._patch({ user: { ...rahul.user.toJSON() as Raw, id: rahul.id, username: "someone_else", discriminator: "0" }, nick: "New Name" });
    (priya as any)._patch({ nick: "rahul_99" });
    await s.press(s.people.mod, yes, card);
    expect(s.kicked).toEqual([rahul.id]);
  });

  it("two quick presses still do it once, and the second is told it's over", async () => {
    const { card, yes } = await kickCard();
    const answers = await Promise.all([s.press(s.people.mod, yes, card), s.press(s.people.mod, yes, card)]);
    expect(answers).toHaveLength(2);
    expect(answers).toContainEqual(QUIETLY);
    expect(answers).toContainEqual(privately("That request has expired; ask again."));
    expect(s.kicked).toEqual([s.people.rahul.id]);
    expect(look(card)).toMatchObject({ title: "ZARU", buttons: [] });
  });

  it("clears only what was there when the order was given, and leaves cards alone", async () => {
    const waiting = await kickCard();
    later(10 * SECOND);
    s.say(s.general.id, s.people.priya.user.toJSON() as Raw, { content: "before the order" });
    claude.answer = { reply: "Clearing this channel.", actions: [{ type: "purge", args: { channel: "here", amount: 50 } }] };
    later(10 * SECOND);
    const card = await s.order(s.people.mod, "zaru, please clear this channel");
    later(MINUTE);
    s.say(s.general.id, s.people.priya.user.toJSON() as Raw, { content: "while the card waited" });
    await s.press(s.people.mod, button(card, "Yes"), card);
    expect(look(card).body).toMatch(/✅ delete messages in this channel \(scan 50\): deleted 3 messages in <#\d+>$/);
    expect(s.messages.get(s.general.id)!.map((m) => look(m).title || look(m).text)).toEqual(["Should I do it?", "ZARU", "while the card waited"]);
    // the older card still works
    await s.press(s.people.mod, waiting.yes, waiting.card);
    expect(s.kicked).toEqual([s.people.rahul.id]);
  });

  it("checks the asker again at the press: someone who is no longer a mod gets a ❌ line", async () => {
    const { card, yes } = await kickCard();
    s.setRoles(s.people.mod, []);
    expect(await s.press(s.people.mod, yes, card)).toEqual(QUIETLY);
    expect(s.kicked).toEqual([]);
    expect(look(card)).toMatchObject({ title: "ZARU", buttons: [] });
    expect(look(card).body).toMatch(/\n❌ kick \d+ \(spamming\): You don't have permission for moderation power\.$/);
  });

  it("follows a /safety block made while the card waited", async () => {
    const { card, yes } = await kickCard();
    s.config.overrides.push({ guildId: s.guild.id, commandName: "kick", allowType: "user", allowId: s.people.mod.id, effect: "deny" });
    await s.press(s.people.mod, yes, card);
    expect(s.kicked).toEqual([]);
    expect(look(card).body).toMatch(/\n❌ kick \d+ \(spamming\): You are blocked from this command\.$/);
  });

  it("shows what failed on the card when the member is out of reach by then", async () => {
    const { card, yes } = await kickCard();
    s.setRoles(s.people.rahul, [s.roles.boss.id]);
    await s.press(s.people.mod, yes, card);
    expect(s.kicked).toEqual([]);
    expect(look(card).body).toMatch(/\n❌ kick \d+ \(spamming\): they outrank you \(or it's you, or the owner\)$/);
    expect(look(card).buttons).toEqual([]);
  });
});

describe("who may press", () => {
  it.each(["otherMod", "admin", "owner", "rahul"] as const)("only the person who asked: %s can't answer for them", async (name) => {
    const { card, yes, no, asked } = await kickCard();
    expect(await s.press(s.people[name], yes, card)).toEqual(privately("Only the person who asked can confirm this."));
    expect(await s.press(s.people[name], no, card)).toEqual(privately("Only the person who asked can cancel this."));
    expect(s.kicked).toEqual([]);
    expect(look(card)).toEqual(asked);
    // and the card still answers to the asker
    await s.press(s.people.mod, yes, card);
    expect(s.kicked).toEqual([s.people.rahul.id]);
  });

  it("an admin's own card is theirs, not a mod's", async () => {
    const { card, yes } = await kickCard(s.people.admin);
    expect(await s.press(s.people.mod, yes, card)).toEqual(privately("Only the person who asked can confirm this."));
    await s.press(s.people.admin, yes, card);
    expect(s.kicked).toEqual([s.people.rahul.id]);
  });
});

describe("No", () => {
  it("closes the card for good and does nothing", async () => {
    const { card, yes, no } = await kickCard();
    expect(await s.press(s.people.mod, no, card)).toEqual(QUIETLY);
    const closed = { text: "No. I won't do it.", title: "", body: "", footer: "", buttons: [] };
    expect(look(card)).toEqual(closed);
    expect(await s.press(s.people.mod, yes, card)).toEqual(privately("That request has expired; ask again."));
    expect(look(card)).toEqual(closed);
    expect(s.kicked).toEqual([]);
    expect(inLog()).toEqual([]);
    expect(claude.asked).toHaveLength(1);
  });

  it("answers one card; another one the same person has open keeps waiting", async () => {
    const first = await kickCard();
    later(10 * SECOND);
    const second = await kickCard();
    expect(second.yes).not.toBe(first.yes);
    await s.press(s.people.mod, first.no, first.card);
    expect(look(second.card)).toEqual(second.asked);
    await s.press(s.people.mod, second.yes, second.card);
    expect(s.kicked).toEqual([s.people.rahul.id]);
  });

  it("is not mentioned to Claude with the next order; a Yes is, with what came of it", async () => {
    const refused = await kickCard();
    await s.press(s.people.mod, refused.no, refused.card);
    later(10 * SECOND);
    const confirmed = await kickCard();
    expect(claude.asked[1]!.user).not.toContain("Recent exchanges");
    await s.press(s.people.mod, confirmed.yes, confirmed.card);
    later(10 * SECOND);
    claude.answer = { reply: "Priya is still here.", actions: [] };
    await s.order(s.people.mod, "zaru, who is left?");
    expect(claude.asked[2]!.user).toContain(
      `Recent exchanges in this channel (oldest first):\n- Meera: please kick rahul, he keeps spamming → ZARU: confirmed (✅ kick ${s.people.rahul.id} (spamming): kicked <@${s.people.rahul.id}> · case #1)\n`,
    );
  });
});

describe("expiry", () => {
  it("Yes works for five minutes", async () => {
    const { card, yes } = await kickCard();
    later(5 * MINUTE - SECOND);
    await s.press(s.people.mod, yes, card);
    expect(s.kicked).toEqual([s.people.rahul.id]);
  });

  it("after that Yes says to ask again, to anyone, and the card stays as it was", async () => {
    const { card, yes, asked } = await kickCard();
    later(5 * MINUTE + SECOND);
    for (const who of [s.people.mod, s.people.otherMod, s.people.owner]) {
      expect(await s.press(who, yes, card)).toEqual(privately("That request has expired; ask again."));
    }
    expect(s.kicked).toEqual([]);
    expect(look(card)).toEqual(asked);
  });

  it("No still closes an expired card for the person who asked", async () => {
    const { card, no } = await kickCard();
    later(6 * MINUTE);
    expect(await s.press(s.people.otherMod, no, card)).toEqual(privately("Only the person who asked can cancel this."));
    expect(await s.press(s.people.mod, no, card)).toEqual(QUIETLY);
    expect(look(card)).toMatchObject({ text: "No. I won't do it.", title: "", buttons: [] });
  });

  it("asking again gives a new card that works", async () => {
    const old = await kickCard();
    later(6 * MINUTE);
    const fresh = await kickCard();
    expect(await s.press(s.people.mod, old.yes, old.card)).toEqual(privately("That request has expired; ask again."));
    expect(s.kicked).toEqual([]);
    await s.press(s.people.mod, fresh.yes, fresh.card);
    expect(s.kicked).toEqual([s.people.rahul.id]);
  });
});

describe("cards and ids ZARU doesn't know", () => {
  /** a card from before ZARU restarted: it looks the same, but nothing is waiting behind it */
  const oldCard = () =>
    s.say(s.general.id, s.zaruAccount, {
      embeds: [{ title: "Should I do it?", description: "Kicking Rahul." }],
      components: [{ type: 1, components: [{ type: 2, style: 4, label: "Yes", custom_id: "knox:agent:ok:0a1b2c3d" }, { type: 2, style: 2, label: "No", custom_id: "knox:agent:no:0a1b2c3d" }] }],
    });

  it("Yes on a card from before a restart says to ask again", async () => {
    const card = oldCard();
    expect(await s.press(s.people.mod, button(card, "Yes"), card)).toEqual(privately("That request has expired; ask again."));
    expect(look(card)).toMatchObject({ title: "Should I do it?", buttons: ["Yes", "No"] });
    expect(s.kicked).toEqual([]);
  });

  it.each(["mod", "priya"] as const)("No on a card from before a restart closes it (%s)", async (name) => {
    const card = oldCard();
    expect(await s.press(s.people[name], button(card, "No"), card)).toEqual(QUIETLY);
    expect(look(card)).toMatchObject({ text: "No. I won't do it.", title: "", buttons: [] });
  });

  // ZARU never makes these, so whether they get an answer isn't today's behaviour; that they do nothing is
  it("an id that isn't ok or no plus a card's id does nothing, and the waiting card keeps waiting", async () => {
    const { card, yes, asked } = await kickCard();
    const cardId = yes.split(":").at(-1)!;
    for (const id of ["knox:agent:", "knox:agent:ok", "knox:agent:ok:", `knox:agent:maybe:${cardId}`, `knox:something:ok:${cardId}`]) await s.press(s.people.mod, id, card);
    expect(s.kicked).toEqual([]);
    expect(claude.asked).toHaveLength(1);
    expect(look(card)).toEqual(asked);
    await s.press(s.people.mod, yes, card);
    expect(s.kicked).toEqual([s.people.rahul.id]);
  });

  // a server that ran the new brain and went back to AI_AGENT=off can still show its cards; what a press on one says is
  // not today's behaviour, so only what it must not do is checked
  it("the new AI cards' ids run, cancel and ask nothing while AI_AGENT is off", async () => {
    const { yes, card, asked } = await kickCard();
    const cardId = yes.split(":").at(-1)!;
    for (const verb of ["ok", "no", "undo:a", "undo:p", "undo:t", "stop:t", "stop:p", "show", "lift"]) {
      expect((await s.press(s.people.mod, `knox:ai:${verb}:${cardId}`)).form).toBeNull();
    }
    expect(s.kicked).toEqual([]);
    expect(claude.asked).toHaveLength(1);
    expect(look(card)).toEqual(asked);
    await s.press(s.people.mod, yes, card);
    expect(s.kicked).toEqual([s.people.rahul.id]);
  });
});

// ───────────────────────────────────────────────────────────── module switches and places

describe("module switches", () => {
  it("with the Admin module off the card answers nobody, and works again once it is back on", async () => {
    const { card, yes, no, asked } = await kickCard();
    s.settings.moduleFlags.admin = false;
    for (const id of [yes, no]) expect(await s.press(s.people.mod, id, card)).toEqual(privately("The admin module is off in this server."));
    expect(s.kicked).toEqual([]);
    expect(look(card)).toEqual(asked);
    s.settings.moduleFlags.admin = true;
    await s.press(s.people.mod, yes, card);
    expect(s.kicked).toEqual([s.people.rahul.id]);
  });

  it("while the settings are still loading, a press says so and the card keeps waiting", async () => {
    const { card, yes, asked } = await kickCard();
    s.state.config = loadingStandIn();
    const loading = privately("ZARU is still loading this server's settings. Try again in a few seconds.");
    expect(await s.press(s.people.mod, yes, card)).toEqual(loading);
    expect(await s.press(s.people.mod, "knox:ticket:open")).toEqual(loading);
    expect(look(card)).toEqual(asked);
    s.state.config = s.config;
    await s.press(s.people.mod, yes, card);
    expect(s.kicked).toEqual([s.people.rahul.id]);
  });

  it("with the Community module off its buttons say so", async () => {
    s.settings.moduleFlags.community = false;
    for (const id of ["knox:ticket:open", "knox:ticket:close", "knox:ticket:claim", "knox:ticket:reopen", "knox:giveaway:join", "knox:verify", "knox:rr:1:2", "knox:vc:lock", "knox:setup:tidy", "knox:setup:auto"]) {
      expect(await s.press(s.people.admin, id)).toEqual(privately("The community module is off in this server."));
    }
  });

  it("the assistant's card, moderation, games and staff setup don't need the Community module", async () => {
    s.settings.moduleFlags.community = false;
    expect(await s.press(s.people.priya, "knox:bj:hit:none")).toEqual(privately("That hand is over."));
    expect(await s.press(s.people.priya, "knox:hl:higher:none")).toEqual(privately("That game is over."));
    expect(await s.press(s.people.priya, "knox:modyn:ok:none")).toEqual(privately("That expired. Run the command again."));
    expect(await s.press(s.people.priya, "knox:qappeal:open")).toEqual(privately("You're not quarantined, so there's nothing to appeal."));
    expect(await s.press(s.people.admin, "knox:rank:open")).toEqual(privately("Who is staff here?"));
    const { card, yes } = await kickCard();
    await s.press(s.people.mod, yes, card);
    expect(s.kicked).toEqual([s.people.rahul.id]);
  });

  it("outside a server every button says Server only", async () => {
    for (const id of ["knox:agent:ok:0a1b2c3d", "knox:ticket:open"]) {
      expect(await s.press(s.people.mod, id, undefined, { dm: true })).toEqual(privately("Server only."));
    }
  });
});

// ───────────────────────────────────────────────────────────── the other buttons behind the same handler

describe("the Yes / No under a slash command", () => {
  /** /kick and friends ask with this card; `ran` counts the times it went through */
  async function commandCard(outcome = async () => ({ content: "Kicked Rahul." })) {
    const ran: string[] = [];
    let card: Raw = {};
    const command = { user: s.people.mod.user, reply: async (body: Raw) => (card = s.say(s.general.id, s.zaruAccount, JSON.parse(JSON.stringify(body)))) };
    await askYesNo(command as unknown as ChatInputCommandInteraction, "Kick **Rahul**?", async () => {
      ran.push("yes");
      return outcome();
    });
    return { card, yes: button(card, "Yes"), no: button(card, "No"), ran, asked: look(card) };
  }

  it("answers only to the person who ran the command", async () => {
    const { card, yes, no, ran, asked } = await commandCard();
    expect(asked).toMatchObject({ title: "Should I do it?", footer: "Only you can answer · expires in 2 minutes", buttons: ["Yes", "No"] });
    for (const id of [yes, no]) expect(await s.press(s.people.owner, id, card)).toEqual(privately("Only the person who asked can answer."));
    expect(look(card)).toEqual(asked);
    expect(await s.press(s.people.mod, yes, card)).toEqual(QUIETLY);
    expect(ran).toEqual(["yes"]);
    expect(look(card)).toMatchObject({ text: "Kicked Rahul.", buttons: [] });
    expect(await s.press(s.people.mod, yes, card)).toEqual(privately("That expired. Run the command again."));
    expect(ran).toEqual(["yes"]);
  });

  it("when the job fails, the card says why", async () => {
    const { card, yes } = await commandCard(async () => {
      throw new Error("Rahul has already left.");
    });
    expect(await s.press(s.people.mod, yes, card)).toEqual(QUIETLY);
    expect(look(card)).toMatchObject({ text: "Rahul has already left.", buttons: [] });
  });

  it("No closes it; it can be answered for two minutes, then both buttons say it expired", async () => {
    const first = await commandCard();
    expect(await s.press(s.people.mod, first.no, first.card)).toEqual(QUIETLY);
    expect(look(first.card)).toMatchObject({ text: "No. I won't do it.", title: "", buttons: [] });
    const inTime = await commandCard();
    later(2 * MINUTE - SECOND);
    expect(await s.press(s.people.mod, inTime.yes, inTime.card)).toEqual(QUIETLY);
    expect(inTime.ran).toEqual(["yes"]);
    const late = await commandCard();
    later(2 * MINUTE + SECOND);
    for (const id of [late.yes, late.no]) expect(await s.press(s.people.mod, id, late.card)).toEqual(privately("That expired. Run the command again."));
    expect(look(late.card)).toEqual(late.asked);
    expect([...first.ran, ...late.ran]).toEqual([]);
  });
});

describe("setup and staff buttons", () => {
  const MANAGE_SERVER = privately("Someone with **Manage Server** has to press this.");
  const TIDY_EXPIRED = privately("This tidy-up plan has expired. Run `/setup scan` to see a fresh one.");

  /** the /setup scan report with a Tidy button: #general is there already, #media is not */
  function report() {
    const tidy = ["general", "media"].map((name) => ({ action: "create_channel", name, purpose: name }));
    const brain = { snapshot: { name: "Home", channels: [], categories: [], roles: [], bots: [], automodRules: [], features: [], memberCount: 8 }, analysis: { summary: "", purposes: {}, staffRoleIds: [], issues: [], tidy, source: "ai" }, at: Date.now() } as unknown as Brain;
    const card = s.say(s.general.id, s.zaruAccount, JSON.parse(JSON.stringify(reportMessage(s.guild, brain, "#000000"))));
    return { card, tidy: button(card, "Tidy up channels") };
  }
  const mediaChannels = () => s.guild.channels.cache.filter((c) => c.name === "media");

  it("tidying needs Manage Server, runs the shown plan once and says what it did and skipped", async () => {
    const { card, tidy } = report();
    expect(await s.press(s.people.mod, tidy, card)).toEqual(MANAGE_SERVER);
    expect(mediaChannels().size).toBe(0);
    expect(await s.press(s.people.admin, tidy, card)).toEqual(publicly("Tidy-up done"));
    expect(mediaChannels().size).toBe(1);
    expect(s.lastPress().answers[0]!.embeds[0]).toMatchObject({ description: `Created <#${mediaChannels().firstKey()}> (media).`, fields: [{ name: "Skipped", value: "#general already exists." }] });
    expect(s.beforeAnswer).toEqual([]);
    expect(await s.press(s.people.admin, tidy, card)).toEqual(TIDY_EXPIRED);
    expect(mediaChannels().size).toBe(1);
  });

  it("a tidy-up plan expires after an hour, and an unknown one has expired", async () => {
    const old = report();
    later(60 * MINUTE + SECOND);
    expect(await s.press(s.people.owner, old.tidy, old.card)).toEqual(TIDY_EXPIRED);
    const recent = report();
    later(60 * MINUTE - SECOND);
    expect(await s.press(s.people.owner, recent.tidy, recent.card)).toEqual(publicly("Tidy-up done"));
    expect(await s.press(s.people.owner, "knox:setup:tidy")).toEqual(TIDY_EXPIRED);
    expect(await s.press(s.people.owner, "knox:setup:tidy:unknown")).toEqual(TIDY_EXPIRED);
  });

  it("setting everything up needs Manage Server", async () => {
    for (const who of [s.people.mod, s.people.priya]) expect(await s.press(who, "knox:setup:auto")).toEqual(MANAGE_SERVER);
    expect(claude.asked).toEqual([]);
  });

  it("staff roles are set by the owner or Manage Server, and menus older than half an hour expire", async () => {
    const panel = s.say(s.general.id, s.zaruAccount, { embeds: [{ title: "Who is staff here?" }] });
    for (const id of ["knox:rank:save", "knox:rank:skip", "knox:rank:open"]) {
      expect(await s.press(s.people.mod, id, panel)).toEqual(privately("Only the owner or someone with Manage Server can set staff roles."));
    }
    later(31 * MINUTE);
    expect(await s.press(s.people.admin, "knox:rank:save", panel)).toEqual(privately("Those menus expired. Press **Pick staff roles** again."));
    expect(await s.press(s.people.admin, "knox:rank:skip", panel)).toEqual(QUIETLY);
    expect(look(panel).title).toBe("I'll guess for now");
  });

  it("appeals are decided by staff, with a form", async () => {
    expect(await s.press(s.people.priya, "knox:qappeal:accept:7")).toEqual(privately("Only staff can decide appeals."));
    expect(await s.press(s.people.mod, "knox:qappeal:accept:7")).toEqual(form("Accept the appeal"));
    const forSeven = s.lastPress().form!.custom_id;
    expect(await s.press(s.people.mod, "knox:qappeal:reject:7")).toEqual(form("Reject the appeal"));
    // the form goes back to the appeal whose button was pressed
    expect(await s.press(s.people.mod, "knox:qappeal:accept:8")).toEqual(form("Accept the appeal"));
    expect(s.lastPress().form!.custom_id).not.toBe(forSeven);
  });
});

describe("ticket buttons", () => {
  /** Priya's ticket in #general. Rahul has one in another channel, open when hers is closed and the other way round */
  function ticket(over: Raw = {}) {
    const hers: Raw = { id: 3, guildId: s.guild.id, channelId: s.general.id, openerId: s.people.priya.id, claimedBy: null, topic: null, open: true, ...over };
    const other: Raw = { ...hers, id: 2, channelId: s.log.id, openerId: s.people.rahul.id, open: !hers.open };
    s.rows.set(tickets, [other, hers]);
    return { hers, other };
  }

  it("Open ticket opens the form, or says why it can't", async () => {
    expect(await s.press(s.people.priya, "knox:ticket:open")).toEqual(privately("Tickets are not set up. An admin must run `/ticket panel`."));
    s.settings.features.ticketCategoryId = "1";
    expect(await s.press(s.people.priya, "knox:ticket:open")).toEqual(form("Open a ticket"));
    ticket();
    expect(await s.press(s.people.priya, "knox:ticket:open")).toEqual(privately("You already have **1** open ticket (max **1**). Close one before opening another."));
  });

  it("only staff claim a ticket: a mod, or anyone with Manage Channels", async () => {
    const { hers, other } = ticket();
    expect(await s.press(s.people.priya, "knox:ticket:claim")).toEqual(privately("Only staff can claim a ticket."));
    expect(hers.claimedBy).toBeNull();
    for (const who of [s.people.mod, s.people.desk]) {
      expect(await s.press(who, "knox:ticket:claim")).toEqual(publicly(`<@${who.id}> claimed this ticket.`));
      expect(hers.claimedBy).toBe(who.id);
    }
    expect(other.claimedBy).toBeNull();
  });

  it.each(["priya", "mod", "desk"] as const)("staff and the person who opened it close a ticket (%s), and staff reopen it", async (name) => {
    s.settings.features.ticketSoftClose = true;
    const { hers, other } = ticket();
    expect(await s.press(s.people.rahul, "knox:ticket:close")).toEqual(privately("Only staff or the person who opened this ticket can close it."));
    expect(hers.open).toBe(true);
    expect(await s.press(s.people[name], "knox:ticket:close")).toEqual(privately("Ticket closed and locked. Transcript saved."));
    expect(hers.open).toBe(false);
    const closed = s.messages.get(s.general.id)!.at(-1)!;
    expect(look(closed)).toMatchObject({ title: "Ticket closed", buttons: ["Reopen"] });
    for (const id of ["knox:ticket:close", "knox:ticket:claim"]) expect(await s.press(s.people.mod, id)).toEqual(privately("This ticket is already closed."));

    const reopen = button(closed, "Reopen");
    expect(await s.press(s.people.priya, reopen, closed)).toEqual(privately("Only staff can reopen a ticket."));
    expect(hers.open).toBe(false);
    const staff = name === "priya" ? s.people.mod : s.people[name];
    expect(await s.press(staff, reopen, closed)).toEqual(publicly(expect.stringMatching(new RegExp(`^Ticket reopened for <@${s.people.priya.id}>\\.`))));
    expect(hers.open).toBe(true);
    expect(await s.press(staff, reopen, closed)).toEqual(privately("This ticket is not closed."));
    expect(other).toMatchObject({ open: false, claimedBy: null });
  });

  it("outside a ticket they say so", async () => {
    for (const id of ["knox:ticket:close", "knox:ticket:claim"]) expect(await s.press(s.people.mod, id)).toEqual(privately("Not a ticket."));
    expect(await s.press(s.people.mod, "knox:ticket:reopen")).toEqual(privately("This ticket is not closed."));
  });
});

describe("giveaway, verify and role buttons", () => {
  /** a running giveaway with a Join button, and an older one in the same server that needs the VIP role */
  function giveaway(over: Raw = {}) {
    const panel = s.say(s.general.id, s.zaruAccount, { content: "Giveaway" });
    const row: Raw = { id: 5, guildId: s.guild.id, messageId: panel.id, ended: false, entries: [], requiredRoleId: null, bonusRoleId: null, bonusEntries: 0, minAccountDays: 0, ...over };
    s.rows.set(giveaways, [{ ...row, id: 4, messageId: "4", requiredRoleId: s.roles.vip.id, entries: [] }, row]);
    return { row, join: (who: GuildMember) => s.press(who, "knox:giveaway:join", panel) };
  }

  it("a giveaway takes one entry each while it runs", async () => {
    const { row, join } = giveaway();
    const { priya, rahul } = s.people;
    expect(await join(priya)).toEqual(privately("You're in."));
    expect(await join(priya)).toEqual(privately("You're already in."));
    expect(await join(rahul)).toEqual(privately("You're in."));
    expect(row.entries).toEqual([priya.id, rahul.id]);
    row.ended = true;
    expect(await join(s.people.mod)).toEqual(privately("Giveaway is over."));
    expect(row.entries).toEqual([priya.id, rahul.id]);
  });

  it("a giveaway's role and account-age rules are checked at the press", async () => {
    const { priya } = s.people;
    const forVips = giveaway({ requiredRoleId: s.roles.vip.id });
    expect(await forVips.join(priya)).toEqual(privately(`You need the <@&${s.roles.vip.id}> role to enter.`));
    const forOldAccounts = giveaway({ minAccountDays: 2_000 });
    expect(await forOldAccounts.join(priya)).toEqual(privately("Your account must be at least 2000 days old to enter."));
    expect([...forVips.row.entries, ...forOldAccounts.row.entries]).toEqual([]);
    s.setRoles(priya, [s.roles.vip.id]);
    const withBonus = giveaway({ requiredRoleId: s.roles.vip.id, bonusRoleId: s.roles.vip.id, bonusEntries: 2 });
    expect(await withBonus.join(priya)).toEqual(privately("You're in with **3 entries**."));
    expect(await withBonus.join(priya)).toEqual(privately("You're already in."));
    expect(withBonus.row.entries).toEqual([priya.id, priya.id, priya.id]);
  });

  it("Verify gives the server's verify role, never one with staff powers", async () => {
    expect(await s.press(s.people.priya, "knox:verify")).toEqual(privately("Verification role is not set."));
    s.settings.features.verifyRoleId = s.roles.mod.id;
    expect(await s.press(s.people.priya, "knox:verify")).toEqual(privately("The verification role can't be given right now. Tell an admin."));
    expect(s.people.priya.roles.cache.has(s.roles.mod.id)).toBe(false);
    s.settings.features.verifyRoleId = s.roles.gamer.id;
    s.refusing.roles = true;
    expect(await s.press(s.people.priya, "knox:verify")).toEqual(privately("Couldn't give you the role. Tell an admin."));
    s.refusing.roles = false;
    expect(await s.press(s.people.priya, "knox:verify")).toEqual(privately("You're verified."));
    expect(s.people.priya.roles.cache.has(s.roles.gamer.id)).toBe(true);
  });

  it("a role button gives and takes the roles its panel lists", async () => {
    const { priya } = s.people;
    const pick = (id: string) => s.press(priya, `knox:rr:2:${id}`);
    expect(await pick(s.roles.gamer.id)).toEqual(privately("Panel is gone."));
    s.rows.set(reactionPanels, [
      { id: 1, mapping: [{ roleId: s.roles.vip.id, label: "VIP" }] },
      { id: 2, mapping: [{ roleId: s.roles.gamer.id, label: "Gamer" }, { roleId: s.roles.mod.id, label: "Mod" }] },
    ]);
    s.refusing.roles = true;
    expect(await pick(s.roles.gamer.id)).toEqual(privately("Couldn't add that role."));
    s.refusing.roles = false;
    expect(await pick(s.roles.gamer.id)).toEqual(privately("Role added."));
    expect(priya.roles.cache.has(s.roles.gamer.id)).toBe(true);
    s.refusing.roles = true;
    expect(await pick(s.roles.gamer.id)).toEqual(privately("Couldn't remove that role."));
    s.refusing.roles = false;
    expect(await pick(s.roles.gamer.id)).toEqual(privately("Role removed."));
    expect(priya.roles.cache.has(s.roles.gamer.id)).toBe(false);
    expect(await pick(s.roles.vip.id)).toEqual(privately("That button isn't on this panel any more."));
    expect(await pick(s.roles.mod.id)).toEqual(privately("That role can't be given right now. Tell an admin."));
    expect(priya.roles.cache.has(s.roles.mod.id)).toBe(false);
  });

  it("voice-room buttons work only inside a voice room, for its owner or a channel manager", async () => {
    expect(await s.press(s.people.priya, "knox:vc:lock")).toEqual(privately("Use these controls inside your voice room's chat."));
    const room = s.channel("Priya's room", ChannelType.GuildVoice);
    s.rows.set(tempVoiceChannels, [{ channelId: room.id, ownerId: s.people.priya.id }]);
    const panel = s.say(room.id, s.zaruAccount, { content: "Voice control" });
    expect(await s.press(s.people.rahul, "knox:vc:rename", panel)).toEqual(privately(`Only the room owner (<@${s.people.priya.id}>) can use that. Press ➕ Claim if they've left.`));
    expect(await s.press(s.people.priya, "knox:vc:rename", panel)).toEqual(form("Rename the room"));
  });
});
