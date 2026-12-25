// Test doubles for the agent packages (design.md §6): real discord.js structures built from raw API payloads, so
// permissionsIn, role hierarchy and thread permissions are discord.js's own math, plus a recording REST that answers
// like Discord and moves the caches the way the gateway would. Nothing here ever touches the network. Tests only.
import {
  ButtonInteraction,
  ChannelFlags,
  ChannelType,
  ClientUser,
  ComponentType,
  DiscordAPIError,
  GuildMFALevel,
  InteractionResponseType,
  InteractionType,
  MessageFlags,
  MessageType,
  ModalSubmitInteraction,
  OverwriteType,
  PermissionFlagsBits,
  StringSelectMenuInteraction,
  type Guild,
  type GuildBasedChannel,
  type GuildMember,
  type GuildTextBasedChannel,
  type Message,
  type NonThreadGuildBasedChannel,
  type Role,
} from "discord.js";
import { z } from "zod";
import { parseGuildSettings, type GuildSettings } from "@knox/config";
import type { KnoxRank } from "@knox/shared";
import { KnoxClient } from "../../../client.js";
import type { GuildConfigCache } from "../../../config/guild-cache.js";
import type { CommandOverrideRow, PermissionRoleRow } from "../../../types.js";
import { stepEffect } from "../policy.js";
import { contextBaseFor, createdRegistry, makeToolContext } from "../step.js";
import type { AgentStore, AgentTool, AttachmentRef, CreatedRegistry, JsonValue, NewPlan, PermissionKey, PlannedStep, PlanRecord, Prepared, ToolContext, ToolContextBase } from "../types.js";
import { approvalCard, rowsOf } from "../ui/cards.js";
import { snowflake } from "./ids.js";
import { createMemoryStore } from "./memory-store.js";

export { snowflake };

type Raw = Record<string, any>;

let counter = 1_000;
/** a new unique id made at `at` (default: now) */
export function nextId(at: number = Date.now()): string {
  return snowflake(counter++ % 4_000_000, at);
}

/** permission names → the decimal string Discord sends */
export function bits(...perms: PermissionKey[]): string {
  return perms.reduce((sum, key) => sum | PermissionFlagsBits[key], 0n).toString();
}

/** an empty message, one too old to delete in bulk, a body outside Discord's limits */
const BAD_REQUEST: ReadonlySet<number> = new Set([50006, 50034, 50035]);

/** the error discord.js throws when Discord refuses a call: 50013, 50001, 10007… */
export function discordError(code: number, message = `Discord error ${code}`, status = BAD_REQUEST.has(code) ? 400 : code >= 50000 ? 403 : 404): DiscordAPIError {
  return new DiscordAPIError({ code, message }, code, status, "GET", "https://discord.test/", { files: undefined, body: undefined });
}

// ───────────────────────────────────────────────────────────── REST

export type RestCall = { method: string; route: string; body: any; reason: string | null; query: URLSearchParams | null };
type RestHandler = (call: RestCall, match: RegExpExecArray) => unknown;

export type FakeRest = {
  /** every call, in order */
  calls: RestCall[];
  /** answers matching calls instead of the default; the newest handler wins; throw discordError(…) to refuse */
  on(method: string, route: RegExp, handler: RestHandler): void;
  /** every matching call is refused with this Discord code */
  fail(method: string, route: RegExp, code: number, message?: string): void;
  /** the calls that change something (everything but GET), optionally only on matching routes */
  writes(route?: RegExp): RestCall[];
  find(method: string, route: RegExp): RestCall | undefined;
  clear(): void;
};

const plainJson = (value: unknown): any => (value === undefined ? undefined : JSON.parse(JSON.stringify(value, (_k, v) => (typeof v === "bigint" ? v.toString() : v))));

// ───────────────────────────────────────────────────────────── the database

/** a drizzle stand-in: records every call; select() resolves to the rows given for the table (conditions are not applied) */
export type FakeDb = {
  db: KnoxClient["db"];
  /** table object → the rows select().from(table) resolves to */
  rows: Map<unknown, unknown[]>;
  writes: Array<{ op: "insert" | "update" | "delete"; table: unknown; values: any }>;
  /** the next queries reject (a database that is down) */
  failing: { on: boolean };
};

export function fakeDb(): FakeDb {
  const rows = new Map<unknown, unknown[]>();
  const writes: FakeDb["writes"] = [];
  const failing = { on: false };
  const chain = (resolve: () => unknown, onCall?: (name: string, args: unknown[]) => void): any =>
    new Proxy(() => undefined, {
      get(_t, name) {
        if (name === "then") {
          return (ok: (v: unknown) => unknown, bad: (e: unknown) => unknown) => (failing.on ? Promise.reject(new Error("database down")) : Promise.resolve().then(resolve)).then(ok, bad);
        }
        return (...args: unknown[]) => {
          onCall?.(String(name), args);
          return chain(resolve, onCall);
        };
      },
    });
  const write = (op: "insert" | "update" | "delete") => (table: unknown) => {
    const entry = { op, table, values: undefined as any };
    writes.push(entry);
    return chain(
      () => (entry.values === undefined ? [] : [{ id: writes.length, ...(Array.isArray(entry.values) ? entry.values[0] : entry.values) }]),
      (name, args) => {
        if (name === "values" || name === "set") entry.values = args[0];
      },
    );
  };
  const db: any = {
    select: () => {
      let table: unknown;
      return chain(
        () => [...(rows.get(table) ?? [])],
        (name, args) => {
          if (name === "from") table = args[0];
        },
      );
    },
    insert: write("insert"),
    update: write("update"),
    delete: write("delete"),
    execute: () => chain(() => ({ rows: [] })),
    transaction: (fn: (tx: unknown) => unknown) => Promise.resolve(fn(db)),
  };
  return { db, rows, writes, failing };
}

// ───────────────────────────────────────────────────────────── guild config

type Config = { settings: GuildSettings; permissionRows: PermissionRoleRow[]; overrides: CommandOverrideRow[]; degraded?: boolean };

// ───────────────────────────────────────────────────────────── the server

export type RoleSpec = { id?: string; name: string; perms?: PermissionKey[]; position?: number; managed?: boolean; botId?: string; mentionable?: boolean };
export type OverwriteSpec = { id: string; type?: "role" | "member"; allow?: PermissionKey[]; deny?: PermissionKey[] };
export type ChannelSpec = { id?: string; name: string; type?: ChannelType; parentId?: string | null; position?: number; overwrites?: OverwriteSpec[]; topic?: string; slowmode?: number; userLimit?: number; /** a forum's tags; `needsTag`: every post must have one */ tags?: string[]; needsTag?: boolean };
export type MemberSpec = { id?: string; username: string; nick?: string | null; globalName?: string | null; roles?: string[]; bot?: boolean; joinedAt?: number };
export type ThreadSpec = { id?: string; name: string; parentId: string; private?: boolean; ownerId?: string; memberIds?: string[] };
export type MessageSpec = { id?: string; authorId: string; content?: string; at?: number; embeds?: Raw[]; components?: Raw[]; webhookId?: string };

export type FakeServer = {
  guild: Guild;
  /** the raw rows, as Discord holds them */
  raw: { roles: Map<string, Raw>; channels: Map<string, Raw>; members: Map<string, Raw>; bans: Map<string, Raw> };
  addRole(spec: RoleSpec): Role;
  addChannel(spec: ChannelSpec): NonThreadGuildBasedChannel;
  addThread(spec: ThreadSpec): GuildTextBasedChannel;
  /** cached: false = on the server, but not in ZARU's cache yet */
  addMember(spec: MemberSpec, opts?: { cached?: boolean }): GuildMember;
  /** a user who is banned here */
  addBan(user: { id?: string; username: string }, reason?: string | null): string;
  /** puts a message in a channel (fetched over REST, never in the cache) and returns its id */
  addMessage(channelId: string, spec: MessageSpec): string;
  /** replaces a member's roles, as a gateway update would */
  setRoles(memberId: string, roleIds: string[]): GuildMember;
  /** replaces what a role (or @everyone, by the server's id) may do, as a gateway update would */
  setPerms(roleId: string, perms: PermissionKey[]): void;
  /** the member leaves: gone from the server and the cache */
  removeMember(memberId: string): void;
  setOverwrites(channelId: string, overwrites: OverwriteSpec[]): void;
  /** the server's ZARU config, changed in place */
  settings: GuildSettings;
  setConfig(patch: Partial<Omit<Config, "settings">>): void;
  mapRank(roleId: string, rank: KnoxRank): void;
  /** a /safety override */
  override(command: string, effect: "allow" | "deny", target: { roleId?: string; userId?: string }): void;
};

export type PressSpec = {
  member: GuildMember;
  customId: string;
  /** what the button or menu sits on; a private panel when left out. A form may come without one */
  message?: Message;
  /** where it is pressed, when no message says so */
  channel?: GuildTextBasedChannel;
};
/** a real discord.js interaction, answered by the fake REST as Discord does it */
export type FakePress<T> = {
  interaction: T;
  /** what Discord was told, in order: "deferReply", "edit", … */
  steps: string[];
  /** the messages that stand because of it, without the one it sits on. content null: "thinking…"; alone: only the presser sees it */
  seen(): Array<{ id: string; content: string | null; alone: boolean }>;
  /** the form it opened */
  form(): any;
};

export type FakeDiscord = {
  client: KnoxClient;
  rest: FakeRest;
  db: FakeDb;
  botId: string;
  addServer(spec: { id?: string; name: string; ownerId?: string; mfa?: boolean }): FakeServer;
  /** a Discord account that is on no server here */
  addUser(spec: { id?: string; username: string; bot?: boolean }): string;
  /** the texts ZARU sent this person as direct messages */
  dmsTo(userId: string): Array<{ content: string; body: any }>;
  /** what ZARU posted in a channel */
  postsIn(channelId: string): any[];
  pressButton(spec: PressSpec): FakePress<ButtonInteraction<"cached">>;
  pickFromMenu(spec: PressSpec & { values: string[] }): FakePress<StringSelectMenuInteraction<"cached">>;
  /** fields: what was typed, or what was ticked or picked in a field of that kind */
  sendForm(spec: PressSpec & { fields: Record<string, string | { type: ComponentType; values: string[] }> }): FakePress<ModalSubmitInteraction<"cached">>;
};

function rawUser(id: string, username: string, bot = false, globalName: string | null = null): Raw {
  return { id, username, global_name: globalName, discriminator: "0", avatar: null, bot, public_flags: 0 };
}

const rawOverwrite = (o: OverwriteSpec): Raw => ({ id: o.id, type: o.type === "member" ? OverwriteType.Member : OverwriteType.Role, allow: bits(...(o.allow ?? [])), deny: bits(...(o.deny ?? [])) });

const tooLong = (what: string): never => raise(50035, `Invalid Form Body: ${what}`);
const within = (what: string, text: unknown, max: number, min = 0): number => {
  const length = typeof text === "string" ? text.trim().length : 0;
  return (typeof text === "string" && (length > max || length < min)) ? tooLong(`${what} must be ${min}-${max} characters, not ${length}`) : length;
};

/** Discord's documented limits for what a message may hold; an edit may leave parts out */
function checkMessage(body: Raw = {}, isNew = true): void {
  const embeds: Raw[] = body.embeds ?? [];
  const rows: Raw[] = body.components ?? [];
  if (isNew && !String(body.content ?? "").trim() && ![embeds, rows, body.attachments, body.sticker_ids].some((list) => list?.length) && !body.poll) raise(50006, "Cannot send an empty message");
  within("content", body.content, 2_000);
  if (embeds.length > 10) tooLong("at most 10 embeds");
  let total = 0;
  for (const embed of embeds) {
    if ((embed.fields?.length ?? 0) > 25) tooLong("at most 25 fields");
    total += within("embed title", embed.title, 256) + within("embed description", embed.description, 4_096) + within("embed footer", embed.footer?.text, 2_048) + within("embed author", embed.author?.name, 256);
    for (const field of embed.fields ?? []) total += within("field name", field.name, 256, 1) + within("field value", field.value, 1_024, 1);
  }
  if (total > 6_000) tooLong(`the embeds hold ${total} characters, more than 6000`);
  if (rows.length > 5) tooLong("at most 5 rows");
  const parts = rows.flatMap((row) => (row.components?.length > 5 ? tooLong("at most 5 buttons in a row") : (row.components as Raw[] | undefined) ?? []));
  const ids = parts.flatMap((part) => part.custom_id ?? []);
  for (const id of ids) within("custom_id", id, 100, 1);
  if (new Set(ids).size !== ids.length) tooLong("a custom_id is in there twice");
  for (const part of parts) within("button label", part.label, 80);
  if (body.poll) {
    within("poll question", body.poll.question?.text, 300, 1);
    if (body.poll.answers?.length > 10) tooLong("at most 10 answers");
    for (const answer of body.poll.answers ?? []) within("poll answer", answer.poll_media?.text, 55, 1);
  }
}

/** what an administrator may do, permissions discord.js has no name for among them */
const EVERY_BIT = (1n << 64n) - 1n;
const VOICE = [ChannelType.GuildVoice, ChannelType.GuildStageVoice];
const bit = (value: unknown): bigint => BigInt((value as string | undefined) ?? 0);
const sameOverwrites = (a: Raw[], b: Raw[]): boolean => {
  const key = (list: Raw[]) => list.filter((o) => bit(o.allow) || bit(o.deny)).map((o) => `${o.id} ${o.allow} ${o.deny}`).sort().join();
  return key(a) === key(b);
};

export function createFakeDiscord(opts: { botId?: string } = {}): FakeDiscord {
  const client = new KnoxClient();
  const botId = opts.botId ?? snowflake(1, Date.UTC(2020, 0, 1));
  const internals = client as any;
  internals.user = Reflect.construct(ClientUser, [client, rawUser(botId, "ZARU", true)]);
  client.users.cache.set(botId, internals.user);

  const servers = new Map<string, FakeServer>();
  const users = new Map<string, Raw>([[botId, rawUser(botId, "ZARU", true)]]);
  const messages = new Map<string, Raw[]>();
  const dms = new Map<string, string>();
  const configs = new Map<string, Config>();
  const database = fakeDb();
  client.db = database.db;
  client.guildConfig = {
    peek: (id: string) => configs.get(id),
    get: async (id: string) => {
      const found = configs.get(id);
      if (!found) throw new Error(`no fake config for guild ${id}`);
      return found;
    },
    invalidate: () => undefined,
  } as unknown as GuildConfigCache;

  // ── REST
  const handlers: Array<{ method: string; route: RegExp; handler: RestHandler }> = [];
  const calls: RestCall[] = [];
  const serverOf = (id: string) => servers.get(id) ?? raise(10004, "Unknown Guild");
  const channelOf = (id: string): { server: FakeServer; raw: Raw } => {
    for (const server of servers.values()) {
      const raw = server.raw.channels.get(id);
      if (raw) return { server, raw };
    }
    return raise(10003, "Unknown Channel");
  };
  /** what the bot may do on the server, or in a channel (a thread has its parent's permissions): Discord's math on Discord's rows, whatever ZARU's cache says */
  const botPerms = (server: FakeServer, channel?: Raw): bigint => {
    const { roles, members, channels } = server.raw;
    const roleIds: string[] = [server.guild.id, ...(members.get(botId)?.roles ?? [])];
    let held = roleIds.reduce((sum, id) => sum | bit(roles.get(id)?.permissions), 0n);
    if (server.guild.ownerId === botId || held & PermissionFlagsBits.Administrator) return EVERY_BIT;
    const list: Raw[] = (channel?.thread_metadata ? channels.get(channel.parent_id) : channel)?.permission_overwrites ?? [];
    for (const group of [list.filter((o) => o.id === server.guild.id), list.filter((o) => o.id !== server.guild.id && roleIds.includes(o.id)), list.filter((o) => o.id === botId)]) {
      held = (held & ~group.reduce((sum, o) => sum | bit(o.deny), 0n)) | group.reduce((sum, o) => sum | bit(o.allow), 0n);
    }
    return held;
  };
  const sees = (server: FakeServer, raw: Raw): boolean => !!(botPerms(server, raw) & PermissionFlagsBits.ViewChannel) || (raw.type === ChannelType.GuildCategory && [...server.raw.channels.values()].some((c) => c.parent_id === raw.id && sees(server, c)));
  /** no View Channel: 50001; anything else that is missing, Connect in a voice channel among it: 50013 */
  const mustHold = ({ server, raw }: { server: FakeServer; raw: Raw }, ...perms: PermissionKey[]) => {
    const held = botPerms(server, raw);
    if (!(held & PermissionFlagsBits.ViewChannel)) raise(50001, "Missing Access");
    const needs = perms.reduce((sum, key) => sum | PermissionFlagsBits[key], VOICE.includes(raw.type) ? PermissionFlagsBits.Connect : 0n);
    if ((held & needs) !== needs) raise(50013, "Missing Permissions");
  };
  /** a channel as the gateway sends it: one the bot can't view has no name, and a single made-up entry */
  const shown = (server: FakeServer, raw: Raw): Raw =>
    plainJson(raw.thread_metadata || sees(server, raw) ? raw : { ...raw, name: "___hidden___", topic: null, flags: 1 << 17, permission_overwrites: [{ id: server.guild.id, type: OverwriteType.Role, allow: "0", deny: bits("ViewChannel") }] });
  const hiddenNow = new Set<string>();
  /** tells the bot about these channels, and about every one it began or stopped seeing */
  const announce = (server: FakeServer, ...ids: string[]) => {
    for (const raw of server.raw.channels.values()) {
      if (raw.thread_metadata) continue;
      const hidden = !sees(server, raw);
      const changed = hidden !== hiddenNow.has(raw.id);
      if (hidden) hiddenNow.add(raw.id);
      else hiddenNow.delete(raw.id);
      if ((changed || ids.includes(raw.id)) && server.guild.channels.cache.has(raw.id)) internals.actions.ChannelUpdate.handle(shown(server, raw));
    }
  };
  /** new overwrites for a channel; the channels in a category that had the same ones get them too */
  const overwrite = (server: FakeServer, raw: Raw, next: Raw[]) => {
    const synced = raw.type === ChannelType.GuildCategory ? [...server.raw.channels.values()].filter((c) => c.parent_id === raw.id && sameOverwrites(c.permission_overwrites, raw.permission_overwrites)) : [];
    for (const row of [raw, ...synced]) row.permission_overwrites = structuredClone(next);
    announce(server, raw.id, ...synced.map((c) => c.id));
  };
  /** the bot may only change bits it has on the server or in the category, unless its own entry there has Manage Roles */
  const mayChange = (server: FakeServer, raw: Raw | null, before: Raw[], next: Raw[]) => {
    const mine: string[] = [botId, ...(server.raw.members.get(botId)?.roles ?? [])];
    if (raw && before.some((o) => mine.includes(o.id) && bit(o.allow) & PermissionFlagsBits.ManageRoles)) return;
    const parent = raw?.parent_id ? server.raw.channels.get(raw.parent_id) : undefined;
    const held = botPerms(server) | (parent ? botPerms(server, parent) : 0n);
    const was = new Map(before.map((o) => [o.id, o]));
    const touched = [...next, ...before.filter((o) => !next.some((n) => n.id === o.id)).map((o) => ({ id: o.id, allow: "0", deny: "0" }))];
    for (const o of touched) if (((bit(o.allow) ^ bit(was.get(o.id)?.allow)) | (bit(o.deny) ^ bit(was.get(o.id)?.deny))) & ~held) raise(50013, "Missing Permissions");
  };
  const newMessage = (channelId: string, body: Raw, extra: Raw = {}): Raw => {
    const guildId = [...servers.values()].find((s) => s.raw.channels.has(channelId))?.guild.id;
    const raw: Raw = {
      id: nextId(),
      channel_id: channelId,
      ...(guildId ? { guild_id: guildId } : {}),
      author: users.get(botId),
      content: "",
      timestamp: new Date().toISOString(),
      edited_timestamp: null,
      tts: false,
      mention_everyone: false,
      mentions: [],
      mention_roles: [],
      attachments: [],
      embeds: [],
      components: [],
      pinned: false,
      type: 0,
      flags: 0,
      ...(body?.message_reference ? { type: MessageType.Reply, message_reference: { type: 0, ...(guildId ? { guild_id: guildId } : {}), channel_id: channelId, message_id: body.message_reference.message_id } } : {}),
      ...Object.fromEntries(Object.entries(body ?? {}).filter(([k, v]) => v !== undefined && v !== null && ["content", "embeds", "components", "flags"].includes(k))),
      ...extra,
    };
    messages.set(channelId, [...(messages.get(channelId) ?? []), raw]);
    return raw;
  };
  const patchCachedMember = (server: FakeServer, raw: Raw) => {
    const cached = server.guild.members.cache.get(raw.user.id);
    if (cached) (cached as any)._patch(raw);
  };
  const memberOf = (server: FakeServer, id: string): Raw => server.raw.members.get(id === "@me" ? botId : id) ?? raise(10007, "Unknown Member");
  const def = (method: string, route: RegExp, handler: RestHandler) => handlers.push({ method, route, handler });

  // defaults: what Discord does when nothing is wrong
  def("GET", /^\/users\/(\d+)$/, (_c, m) => users.get(m[1]!) ?? raise(10013, "Unknown User"));
  def("POST", /^\/users\/@me\/channels$/, (c) => {
    const user = users.get(c.body.recipient_id) ?? raise(10013, "Unknown User");
    const id = dms.get(user.id) ?? nextId();
    dms.set(user.id, id);
    return { id, type: ChannelType.DM, recipients: [user], last_message_id: null };
  });
  def("GET", /^\/guilds\/(\d+)\/members\/(\d+|@me)$/, (_c, m) => memberOf(serverOf(m[1]!), m[2]!));
  def("GET", /^\/guilds\/(\d+)\/members$/, (c, m) => {
    const after = BigInt(c.query?.get("after") ?? 0);
    const rows = [...serverOf(m[1]!).raw.members.values()].filter((r) => BigInt(r.user.id) > after).sort((a, b) => (BigInt(a.user.id) < BigInt(b.user.id) ? -1 : 1));
    return rows.slice(0, Number(c.query?.get("limit") ?? 1));
  });
  def("GET", /^\/guilds\/(\d+)\/members\/search$/, (c, m) => {
    const query = (c.query?.get("query") ?? "").toLowerCase();
    return [...serverOf(m[1]!).raw.members.values()].filter((r) => [r.user.username, r.user.global_name, r.nick].some((n) => n?.toLowerCase().startsWith(query))).slice(0, Number(c.query?.get("limit") ?? 1));
  });
  def("PATCH", /^\/guilds\/(\d+)\/members\/(\d+|@me)$/, (c, m) => {
    const server = serverOf(m[1]!);
    const raw = memberOf(server, m[2]!);
    within("nick", c.body?.nick, 32);
    for (const key of ["nick", "roles", "communication_disabled_until", "mute", "deaf", "channel_id"]) if (c.body?.[key] !== undefined) raw[key] = c.body[key];
    patchCachedMember(server, raw);
    return raw;
  });
  def("PUT", /^\/guilds\/(\d+)\/members\/(\d+)\/roles\/(\d+)$/, (_c, m) => {
    const server = serverOf(m[1]!);
    const raw = memberOf(server, m[2]!);
    raw.roles = [...new Set([...raw.roles, m[3]!])];
    patchCachedMember(server, raw);
  });
  def("DELETE", /^\/guilds\/(\d+)\/members\/(\d+)\/roles\/(\d+)$/, (_c, m) => {
    const server = serverOf(m[1]!);
    const raw = memberOf(server, m[2]!);
    raw.roles = raw.roles.filter((id: string) => id !== m[3]);
    patchCachedMember(server, raw);
  });
  def("DELETE", /^\/guilds\/(\d+)\/members\/(\d+)$/, (_c, m) => {
    const server = serverOf(m[1]!);
    memberOf(server, m[2]!);
    server.removeMember(m[2]!);
  });
  def("GET", /^\/guilds\/(\d+)\/bans$/, (_c, m) => [...serverOf(m[1]!).raw.bans.values()]);
  def("GET", /^\/guilds\/(\d+)\/bans\/(\d+)$/, (_c, m) => serverOf(m[1]!).raw.bans.get(m[2]!) ?? raise(10026, "Unknown Ban"));
  def("PUT", /^\/guilds\/(\d+)\/bans\/(\d+)$/, (c, m) => {
    const server = serverOf(m[1]!);
    server.raw.bans.set(m[2]!, { reason: c.reason, user: users.get(m[2]!) ?? raise(10013, "Unknown User") });
    server.removeMember(m[2]!);
  });
  def("DELETE", /^\/guilds\/(\d+)\/bans\/(\d+)$/, (_c, m) => {
    if (!serverOf(m[1]!).raw.bans.delete(m[2]!)) raise(10026, "Unknown Ban");
  });
  // who is banned already or nobody knows is "failed"; Discord asks for Manage Server here too
  def("POST", /^\/guilds\/(\d+)\/bulk-ban$/, (c, m) => {
    const server = serverOf(m[1]!);
    const needs = PermissionFlagsBits.BanMembers | PermissionFlagsBits.ManageGuild;
    if ((botPerms(server) & needs) !== needs) raise(50013, "Missing Permissions");
    const ids: string[] = c.body.user_ids;
    if (!ids.length || ids.length > 200) raise(50035, "Invalid Form Body: 1-200 users");
    const banned = ids.filter((id) => users.has(id) && !server.raw.bans.has(id));
    if (!banned.length) raise(500000, "Failed to ban users");
    for (const id of banned) {
      server.raw.bans.set(id, { reason: c.reason, user: users.get(id) });
      server.removeMember(id);
    }
    return { banned_users: banned, failed_users: ids.filter((id) => !banned.includes(id)) };
  });
  def("GET", /^\/guilds\/(\d+)\/roles\/member-counts$/, (_c, m) => {
    const counts: Record<string, number> = {};
    for (const raw of serverOf(m[1]!).raw.members.values()) for (const id of raw.roles) counts[id] = (counts[id] ?? 0) + 1;
    return counts;
  });
  def("POST", /^\/guilds\/(\d+)\/roles$/, (c, m) => {
    const server = serverOf(m[1]!);
    within("name", c.body?.name, 100);
    // Discord puts a new role just above @everyone, with the same permissions
    const raw = { id: nextId(), name: "new role", permissions: server.raw.roles.get(m[1]!)!.permissions, position: 1, color: 0, colors: { primary_color: 0 }, hoist: false, managed: false, mentionable: false, flags: 0, ...plainJson(c.body) };
    server.raw.roles.set(raw.id, raw);
    return raw;
  });
  def("PATCH", /^\/guilds\/(\d+)\/roles\/(\d+)$/, (c, m) => {
    const server = serverOf(m[1]!);
    const raw = server.raw.roles.get(m[2]!) ?? raise(10011, "Unknown Role");
    Object.assign(raw, c.body);
    (server.guild.roles.cache.get(raw.id) as any)?._patch(raw);
    return raw;
  });
  def("DELETE", /^\/guilds\/(\d+)\/roles\/(\d+)$/, (_c, m) => {
    const server = serverOf(m[1]!);
    if (!server.raw.roles.delete(m[2]!)) raise(10011, "Unknown Role");
    for (const raw of server.raw.members.values()) {
      if (!raw.roles.includes(m[2]!)) continue;
      raw.roles = raw.roles.filter((id: string) => id !== m[2]);
      patchCachedMember(server, raw);
    }
  });
  def("PATCH", /^\/guilds\/(\d+)$/, (c, m) => ({ ...(serverOf(m[1]!) as any).rawGuild(), ...c.body }));
  // emojis, stickers and AutoMod rules: what was made here can be read and deleted
  const extras = new Map<string, Raw>();
  const extra = (id: string, code: number, what: string): Raw => extras.get(id) ?? raise(code, `Unknown ${what}`);
  const make = (raw: Raw): Raw => (extras.set(raw.id, raw), raw);
  def("GET", /^\/guilds\/(\d+)\/auto-moderation\/rules$/, (_c, m) => [...extras.values()].filter((raw) => raw.guild_id === m[1] && raw.trigger_type));
  def("GET", /^\/guilds\/\d+\/auto-moderation\/rules\/(\d+)$/, (_c, m) => extra(m[1]!, 10066, "Auto Moderation Rule"));
  def("POST", /^\/guilds\/(\d+)\/auto-moderation\/rules$/, (c, m) => make({ id: nextId(), guild_id: m[1], creator_id: botId, trigger_metadata: {}, actions: [], exempt_roles: [], exempt_channels: [], enabled: true, ...plainJson(c.body) }));
  def("DELETE", /^\/guilds\/\d+\/auto-moderation\/rules\/(\d+)$/, (_c, m) => void (extra(m[1]!, 10066, "Auto Moderation Rule"), extras.delete(m[1]!)));
  def("POST", /^\/guilds\/(\d+)\/emojis$/, (c) => make({ id: nextId(), name: c.body.name, roles: c.body.roles ?? [], user: users.get(botId), require_colons: true, managed: false, animated: false, available: true }));
  def("POST", /^\/guilds\/(\d+)\/stickers$/, (c, m) => make({ id: nextId(), guild_id: m[1], name: c.body.name, tags: c.body.tags, description: c.body.description ?? "", type: 2, format_type: 1, available: true, user: users.get(botId) }));
  def("DELETE", /^\/guilds\/(\d+)\/(emojis|stickers)\/(\d+)$/, (_c, m) => {
    extras.delete(m[3]!);
    if (!serverOf(m[1]!).guild[m[2] as "emojis" | "stickers"].cache.delete(m[3]!)) raise(m[2] === "emojis" ? 10014 : 10060, "Unknown picture");
  });
  def("GET", /^\/guilds\/(\d+)\/channels$/, (_c, m) => [...serverOf(m[1]!).raw.channels.values()].filter((r) => !r.thread_metadata && sees(serverOf(m[1]!), r)));
  def("POST", /^\/guilds\/(\d+)\/channels$/, (c, m) => {
    const server = serverOf(m[1]!);
    if (!(botPerms(server) & PermissionFlagsBits.ManageChannels)) raise(50013, "Missing Permissions");
    channelLimits(c.body, c.body.type);
    mayChange(server, null, [], c.body.permission_overwrites ?? []);
    const raw = { id: nextId(), guild_id: m[1], position: server.raw.channels.size, permission_overwrites: [], parent_id: null, topic: null, ...c.body };
    server.raw.channels.set(raw.id, raw);
    return raw;
  });
  /** a forum's rules for the tags of one post */
  const checkTags = (forum: Raw, ids: string[]) => {
    if (ids.length > 5 || ids.some((id) => !forum.available_tags?.some((tag: Raw) => tag.id === id))) raise(50035, "Invalid Form Body: applied_tags");
    if (!ids.length && (forum.flags ?? 0) & ChannelFlags.RequireTag) raise(40067, "A tag is required to create a forum post in this channel");
  };
  const channelLimits = (body: Raw = {}, type: ChannelType) => {
    within("name", body.name, 100, 1);
    within("topic", body.topic, type === ChannelType.GuildForum || type === ChannelType.GuildMedia ? 4_096 : 1_024);
  };
  def("GET", /^\/channels\/(\d+)$/, (_c, m) => {
    const found = channelOf(m[1]!);
    if (!sees(found.server, found.raw)) raise(50001, "Missing Access");
    return found.raw;
  });
  def("PATCH", /^\/channels\/(\d+)$/, (c, m) => {
    const { server, raw } = channelOf(m[1]!);
    const { archived, locked, permission_overwrites: next, ...rest } = c.body ?? {};
    mustHold({ server, raw }, raw.thread_metadata ? "ManageThreads" : "ManageChannels", ...(next === undefined ? [] : (["ManageRoles"] as const)));
    channelLimits(rest, raw.type);
    if (next) mayChange(server, raw, raw.permission_overwrites, next);
    if (raw.thread_metadata?.archived && archived !== false) raise(50083, "Thread is archived");
    if (rest.applied_tags) checkTags(server.raw.channels.get(raw.parent_id)!, rest.applied_tags);
    Object.assign(raw, rest);
    if (next) overwrite(server, raw, next);
    if (raw.thread_metadata) Object.assign(raw.thread_metadata, archived === undefined ? {} : { archived }, locked === undefined ? {} : { locked });
    if (archived) raw.flags &= ~ChannelFlags.Pinned;
    return raw;
  });
  def("DELETE", /^\/channels\/(\d+)$/, (_c, m) => {
    const { server, raw } = channelOf(m[1]!);
    mustHold({ server, raw }, raw.thread_metadata ? "ManageThreads" : "ManageChannels");
    server.raw.channels.delete(raw.id);
    return raw;
  });
  def("PUT", /^\/channels\/(\d+)\/permissions\/(\d+)$/, (c, m) => {
    const { server, raw } = channelOf(m[1]!);
    mustHold({ server, raw }, "ManageRoles");
    const next = [...raw.permission_overwrites.filter((o: Raw) => o.id !== m[2]), { id: m[2], type: c.body.type, allow: String(c.body.allow), deny: String(c.body.deny) }];
    mayChange(server, raw, raw.permission_overwrites, next);
    overwrite(server, raw, next);
  });
  def("DELETE", /^\/channels\/(\d+)\/permissions\/(\d+)$/, (_c, m) => {
    const { server, raw } = channelOf(m[1]!);
    mustHold({ server, raw }, "ManageRoles");
    const next = raw.permission_overwrites.filter((o: Raw) => o.id !== m[2]);
    mayChange(server, raw, raw.permission_overwrites, next);
    overwrite(server, raw, next);
  });
  /** the channel of a message, unless it is a direct one */
  const placeOf = (id: string) => ([...dms.values()].includes(id) ? null : channelOf(id));
  def("POST", /^\/channels\/(\d+)\/messages$/, (c, m) => {
    const place = placeOf(m[1]!);
    if (place) mustHold(place, place.raw.thread_metadata ? "SendMessagesInThreads" : "SendMessages");
    if (place && c.body?.message_reference && !(botPerms(place.server, place.raw) & PermissionFlagsBits.ReadMessageHistory)) raise(160002, "Cannot reply without permission to read message history");
    checkMessage(c.body);
    // a new message opens a thread that was archived
    if (place?.raw.thread_metadata) place.raw.thread_metadata.archived = false;
    return newMessage(m[1]!, c.body);
  });
  def("GET", /^\/channels\/(\d+)\/messages$/, (c, m) => {
    const before = c.query?.get("before");
    const after = c.query?.get("after");
    const place = placeOf(m[1]!);
    if (place) mustHold(place);
    // no error: Discord answers as if nobody had written
    if (place && !(botPerms(place.server, place.raw) & PermissionFlagsBits.ReadMessageHistory)) return [];
    return [...(messages.get(m[1]!) ?? [])]
      .filter((r) => (!before || BigInt(r.id) < BigInt(before)) && (!after || BigInt(r.id) > BigInt(after)))
      .sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? 1 : -1))
      .slice(0, Number(c.query?.get("limit") ?? 50));
  });
  const messageOf = (channelId: string, id: string) => (messages.get(channelId) ?? []).find((r) => r.id === id) ?? raise(10008, "Unknown Message");
  def("GET", /^\/channels\/(\d+)\/messages\/(\d+)$/, (_c, m) => {
    const place = placeOf(m[1]!);
    if (place) mustHold(place, "ReadMessageHistory");
    return messageOf(m[1]!, m[2]!);
  });
  def("PATCH", /^\/channels\/(\d+)\/messages\/(\d+)$/, (c, m) => {
    const raw = messageOf(m[1]!, m[2]!);
    if (placeOf(m[1]!)?.raw.thread_metadata?.archived) raise(50083, "Thread is archived");
    checkMessage(c.body, false);
    for (const key of ["content", "embeds", "components"]) if (c.body?.[key] !== undefined) raw[key] = c.body[key];
    return raw;
  });
  def("DELETE", /^\/channels\/(\d+)\/messages\/(\d+)$/, (_c, m) => {
    messageOf(m[1]!, m[2]!);
    messages.set(m[1]!, messages.get(m[1]!)!.filter((r) => r.id !== m[2]));
  });
  def("POST", /^\/channels\/(\d+)\/messages\/bulk-delete$/, (c, m) => {
    const ids: string[] = c.body.messages;
    mustHold(channelOf(m[1]!), "ManageMessages");
    const gone = new Set<string>(ids);
    if (ids.length < 2 || ids.length > 100 || gone.size !== ids.length) raise(50035, "Invalid Form Body: 2-100 different messages");
    if (ids.some((id) => Number((BigInt(id) >> 22n) + 1420070400000n) < Date.now() - 14 * 86_400_000)) raise(50034, "A message provided was too old to bulk delete");
    messages.set(m[1]!, (messages.get(m[1]!) ?? []).filter((r) => !gone.has(r.id)));
  });
  def("PUT", /^\/channels\/\d+\/messages\/(?:pins\/)?\d+/, () => undefined);
  def("GET", /^\/channels\/(\d+)\/thread-members\/(\d+)$/, (_c, m) => {
    const { raw } = channelOf(m[1]!);
    if (!raw.fakeMembers?.includes(m[2]!)) raise(10007, "Unknown Member");
    return { id: m[1], user_id: m[2], join_timestamp: new Date().toISOString(), flags: 0 };
  });
  def("PUT", /^\/channels\/(\d+)\/thread-members\/(\d+)$/, (_c, m) => {
    const { server, raw } = channelOf(m[1]!);
    mustHold({ server, raw }, "SendMessagesInThreads");
    memberOf(server, m[2]!);
    raw.fakeMembers = [...new Set([...(raw.fakeMembers ?? []), m[2]])];
  });
  def("DELETE", /^\/channels\/(\d+)\/thread-members\/(\d+)$/, (_c, m) => {
    const { server, raw } = channelOf(m[1]!);
    mustHold({ server, raw }, "ManageThreads");
    raw.fakeMembers = (raw.fakeMembers ?? []).filter((id: string) => id !== m[2]);
  });
  def("GET", /^\/channels\/(\d+)\/thread-members$/, (_c, m) => (channelOf(m[1]!).raw.fakeMembers ?? []).map((id: string) => ({ id: m[1], user_id: id, join_timestamp: new Date().toISOString(), flags: 0 })));
  def("POST", /^\/channels\/(\d+)(?:\/messages\/\d+)?\/threads$/, (c, m) => {
    const { server, raw: parent } = channelOf(m[1]!);
    within("name", c.body.name, 100, 1);
    if (parent.available_tags) {
      // a forum post: the thread and its first message, which has the thread's own id
      mustHold({ server, raw: parent }, "SendMessages");
      checkMessage(c.body.message);
      checkTags(parent, c.body.applied_tags ?? []);
      const post: Raw = { ...rawThread({ name: c.body.name, parentId: parent.id, ownerId: botId }, server.guild.id), applied_tags: c.body.applied_tags ?? [] };
      server.raw.channels.set(post.id!, post);
      return { ...post, message: newMessage(post.id!, c.body.message, { id: post.id }) };
    }
    mustHold({ server, raw: parent }, c.body.type === ChannelType.PrivateThread ? "CreatePrivateThreads" : "CreatePublicThreads");
    const raw = rawThread({ name: c.body.name, parentId: parent.id, private: c.body.type === ChannelType.PrivateThread, ownerId: botId }, server.guild.id);
    server.raw.channels.set(raw.id!, raw);
    return raw;
  });
  // threads that went quiet; a test adds its own
  def("GET", /^\/channels\/\d+\/threads\/archived\/(?:public|private)$/, () => ({ threads: [], members: [], has_more: false }));
  def("POST", /^\/channels\/(\d+)\/invites$/, (c, m) => {
    const { server, raw } = channelOf(m[1]!);
    mustHold({ server, raw }, "CreateInstantInvite");
    return { code: `inv${nextId().slice(-6)}`, type: 0, channel: { id: raw.id, name: raw.name, type: raw.type }, guild: { id: server.guild.id, name: server.guild.name }, max_age: c.body?.max_age ?? 0, max_uses: c.body?.max_uses ?? 0, uses: 0, temporary: false, created_at: new Date().toISOString() };
  });
  def("POST", /^\/channels\/\d+\/typing$/, () => undefined);

  // ── buttons, menus and forms: one answer first, then edits and more messages through the interaction's own token
  type Pressed = { channelId: string; steps: string[]; sitsOn: Raw | null; /** how it was answered first */ ack: InteractionResponseType | null; first: Raw | null; answers: Raw[]; form: any };
  const pressed = new Map<string, Pressed>();
  const isAlone = (raw: Raw): boolean => (raw.flags & MessageFlags.Ephemeral) !== 0;
  const isWaiting = (raw: Raw | null): boolean => !!raw && (raw.flags & MessageFlags.Loading) !== 0;
  const takeOut = (raw: Raw) => messages.set(raw.channel_id, (messages.get(raw.channel_id) ?? []).filter((r) => r.id !== raw.id));
  /** a private one is in nobody else's channel */
  const answerWith = (press: Pressed, body: Raw, waiting = false): Raw => {
    if (!waiting) checkMessage(body);
    const raw = newMessage(press.channelId, body, { flags: (Number(body.flags ?? 0) & MessageFlags.Ephemeral) | (waiting ? MessageFlags.Loading : 0) });
    if (isAlone(raw)) takeOut(raw);
    press.answers.push(raw);
    return raw;
  };
  const fill = (raw: Raw, body: Raw): Raw => {
    checkMessage(body, isWaiting(raw));
    for (const key of ["content", "embeds", "components"]) if (body?.[key] !== undefined) raw[key] = body[key];
    raw.flags &= ~MessageFlags.Loading;
    return raw;
  };
  const pressOf = (token: string): Pressed => pressed.get(token) ?? raise(10015, "Unknown Webhook");
  /** "@original" is the first answer; after an update or a silent one it is the message the button sits on */
  const answerOf = (press: Pressed, id: string): Raw => {
    const { ack, first, sitsOn, answers } = press;
    const original = ack === InteractionResponseType.UpdateMessage || ack === InteractionResponseType.DeferredMessageUpdate ? sitsOn : first;
    return (id.endsWith("original") ? original : [...answers, sitsOn].find((raw) => raw?.id === id)) ?? raise(10008, "Unknown Message");
  };
  def("POST", /^\/interactions\/\d+\/(\w+)\/callback$/, (c, m) => {
    const press = pressOf(m[1]!);
    const { type, data = {} } = c.body;
    if (press.ack !== null) raise(40060, "Interaction has already been acknowledged");
    switch (type) {
      case InteractionResponseType.ChannelMessageWithSource:
        press.first = answerWith(press, data);
        break;
      case InteractionResponseType.DeferredChannelMessageWithSource:
        press.first = answerWith(press, data, true);
        break;
      case InteractionResponseType.UpdateMessage:
      case InteractionResponseType.DeferredMessageUpdate:
        if (!press.sitsOn) raise(50035, "Invalid Form Body: there is no message to update");
        if (type === InteractionResponseType.UpdateMessage) fill(press.sitsOn!, data);
        break;
      default:
        press.form = data;
    }
    press.ack = type;
    press.steps.push({ [InteractionResponseType.ChannelMessageWithSource]: "reply", [InteractionResponseType.DeferredChannelMessageWithSource]: "deferReply", [InteractionResponseType.UpdateMessage]: "update", [InteractionResponseType.DeferredMessageUpdate]: "deferUpdate" }[type as number] ?? "form");
    return undefined;
  });
  def("POST", /^\/webhooks\/\d+\/(\w+)$/, (c, m) => {
    const press = pressOf(m[1]!);
    press.steps.push("followUp");
    // while the first one is still "thinking…", this takes its place, as private or public as that was
    return isWaiting(press.first) ? fill(press.first!, c.body) : answerWith(press, c.body);
  });
  def("GET", /^\/webhooks\/\d+\/(\w+)\/messages\/((?:@|%40)original|\d+)$/, (_c, m) => answerOf(pressOf(m[1]!), m[2]!));
  def("PATCH", /^\/webhooks\/\d+\/(\w+)\/messages\/((?:@|%40)original|\d+)$/, (c, m) => {
    const press = pressOf(m[1]!);
    press.steps.push("edit");
    return fill(answerOf(press, m[2]!), c.body);
  });
  def("DELETE", /^\/webhooks\/\d+\/(\w+)\/messages\/((?:@|%40)original|\d+)$/, (_c, m) => {
    const press = pressOf(m[1]!);
    const raw = answerOf(press, m[2]!);
    press.steps.push("delete");
    press.answers = press.answers.filter((r) => r !== raw);
    if (press.first === raw) press.first = null;
    takeOut(raw);
  });
  function pressing<T>(kind: { new (...args: never[]): unknown }, type: InteractionType, spec: PressSpec, data: Raw): FakePress<T> {
    const { member, customId, message } = spec;
    const server = servers.get(member.guild.id)!;
    const where = (message?.channel ?? spec.channel) as GuildTextBasedChannel | undefined;
    if (!where) throw new Error("say where this is pressed: a message or a channel");
    const press: Pressed = { channelId: where.id, steps: [], sitsOn: message ? messageOf(where.id, message.id) : null, ack: null, first: null, answers: [], form: null };
    if (!press.sitsOn && type === InteractionType.MessageComponent) {
      press.sitsOn = newMessage(where.id, { content: "a private panel" }, { flags: MessageFlags.Ephemeral });
      takeOut(press.sitsOn);
    }
    const token = `t${nextId()}`;
    pressed.set(token, press);
    const raw = {
      id: nextId(),
      token,
      application_id: botId,
      type,
      version: 1,
      guild_id: server.guild.id,
      channel: { id: where.id },
      member: { ...server.raw.members.get(member.id), permissions: String(member.permissionsIn(where as never).bitfield) },
      app_permissions: String(botPerms(server, server.raw.channels.get(where.id))),
      entitlements: [],
      authorizing_integration_owners: {},
      locale: "en-US",
      guild_locale: "en-US",
      attachment_size_limit: 10 * 1024 * 1024,
      ...(press.sitsOn ? { message: press.sitsOn } : {}),
      data: { custom_id: customId, ...data },
    };
    const interaction = Reflect.construct(kind, [client, plainJson(raw)]) as T;
    return {
      interaction,
      steps: press.steps,
      seen: () => press.answers.map((r) => ({ id: r.id, content: isWaiting(r) ? null : r.content, alone: isAlone(r) })),
      form: () => press.form,
    };
  }

  internals.rest.request = async (options: Raw) => {
    const call: RestCall = { method: options.method, route: options.fullRoute, body: plainJson(options.body), reason: options.reason ?? null, query: options.query ?? null };
    calls.push(call);
    for (let i = handlers.length - 1; i >= 0; i--) {
      const h = handlers[i]!;
      const match = h.method === call.method ? h.route.exec(call.route) : null;
      // answers are copies: discord.js must never share an object with the raw rows
      if (match) return plainJson(await h.handler(call, match));
    }
    throw new Error(`the fake REST has no answer for ${call.method} ${call.route}: add one with rest.on()`);
  };
  const rest: FakeRest = {
    calls,
    on: def,
    fail: (method, route, code, message) => {
      def(method, route, () => {
        throw discordError(code, message);
      });
    },
    writes: (route) => calls.filter((c) => c.method !== "GET" && (!route || route.test(c.route))),
    find: (method, route) => calls.find((c) => c.method === method && route.test(c.route)),
    clear: () => {
      calls.length = 0;
    },
  };

  function rawThread(spec: ThreadSpec, guildId: string): Raw {
    const memberIds = [...new Set([...(spec.memberIds ?? []), botId])];
    return {
      id: spec.id ?? nextId(),
      guild_id: guildId,
      parent_id: spec.parentId,
      owner_id: spec.ownerId ?? botId,
      name: spec.name,
      type: spec.private ? ChannelType.PrivateThread : ChannelType.PublicThread,
      message_count: 0,
      member_count: memberIds.length,
      total_message_sent: 0,
      rate_limit_per_user: 0,
      applied_tags: [],
      flags: 0,
      thread_metadata: { archived: false, locked: false, invitable: false, auto_archive_duration: 1440, archive_timestamp: new Date().toISOString(), create_timestamp: new Date().toISOString() },
      fakeMembers: memberIds,
    };
  }

  const addServer: FakeDiscord["addServer"] = (spec) => {
    const id = spec.id ?? nextId(Date.UTC(2021, 0, 1));
    const ownerId = spec.ownerId ?? nextId(Date.UTC(2021, 0, 1));
    const raw: FakeServer["raw"] = { roles: new Map(), channels: new Map(), members: new Map(), bans: new Map() };
    const everyone: Raw = {
      id,
      name: "@everyone",
      permissions: bits("ViewChannel", "SendMessages", "ReadMessageHistory", "Connect", "Speak", "CreateInstantInvite", "AddReactions", "ChangeNickname"),
      position: 0,
      color: 0,
      colors: { primary_color: 0 },
      hoist: false,
      managed: false,
      mentionable: false,
      flags: 0,
    };
    raw.roles.set(id, everyone);
    const rawGuild = (): Raw => ({
      id,
      name: spec.name,
      owner_id: ownerId,
      icon: null,
      features: [],
      mfa_level: spec.mfa ? GuildMFALevel.Elevated : GuildMFALevel.None,
      verification_level: 1,
      explicit_content_filter: 0,
      default_message_notifications: 0,
      premium_tier: 0,
      premium_subscription_count: 0,
      preferred_locale: "en-US",
      member_count: raw.members.size,
      afk_timeout: 300,
      nsfw_level: 0,
      system_channel_flags: 0,
      emojis: [],
      stickers: [],
    });
    const guild = (client.guilds as any)._add({ ...rawGuild(), roles: [everyone], channels: [], threads: [], members: [] }) as Guild;
    // the whole member list would come over the gateway
    (guild.members as any)._fetchMany = async (options: { users?: string | string[] } = {}) => {
      for (const row of raw.members.values()) if (!guild.members.cache.has(row.user.id)) (guild.members as any)._add(plainJson(row));
      const wanted = options.users === undefined ? null : new Set([options.users].flat());
      return guild.members.cache.filter((m) => !wanted || wanted.has(m.id));
    };
    const config: Config = { settings: parseGuildSettings({}), permissionRows: [], overrides: [] };
    configs.set(id, config);
    const server: FakeServer & { rawGuild(): Raw } = {
      guild,
      raw,
      rawGuild,
      settings: config.settings,
      addRole(r) {
        const row: Raw = {
          id: r.id ?? nextId(Date.UTC(2021, 0, 1)),
          name: r.name,
          permissions: bits(...(r.perms ?? [])),
          position: r.position ?? raw.roles.size,
          color: 0,
          colors: { primary_color: 0 },
          hoist: false,
          managed: r.managed ?? !!r.botId,
          mentionable: r.mentionable ?? false,
          flags: 0,
          ...(r.botId ? { tags: { bot_id: r.botId } } : {}),
        };
        raw.roles.set(row.id, row);
        return (guild.roles as any)._add(plainJson(row)) as Role;
      },
      addChannel(c) {
        const type = c.type ?? ChannelType.GuildText;
        const row: Raw = {
          id: c.id ?? nextId(Date.UTC(2021, 0, 1)),
          guild_id: id,
          name: c.name,
          type,
          position: c.position ?? raw.channels.size,
          parent_id: c.parentId ?? null,
          permission_overwrites: (c.overwrites ?? []).map(rawOverwrite),
          topic: c.topic ?? null,
          nsfw: false,
          rate_limit_per_user: c.slowmode ?? 0,
          ...(type === ChannelType.GuildVoice || type === ChannelType.GuildStageVoice ? { bitrate: 64000, user_limit: c.userLimit ?? 0, rtc_region: null } : {}),
          ...(type === ChannelType.GuildForum ? { available_tags: (c.tags ?? []).map((name) => ({ id: nextId(), name, moderated: false, emoji_id: null, emoji_name: null })), flags: c.needsTag ? ChannelFlags.RequireTag : 0, default_reaction_emoji: null, default_sort_order: null, default_forum_layout: 0 } : {}),
        };
        raw.channels.set(row.id, row);
        const channel = (client.channels as any)._add(shown(server, row), guild) as NonThreadGuildBasedChannel;
        announce(server);
        return channel;
      },
      addThread(t) {
        const row = rawThread(t, id);
        raw.channels.set(row.id, row);
        const thread = (client.channels as any)._add(plainJson(row), guild) as GuildTextBasedChannel;
        return thread;
      },
      addMember(m, o = {}) {
        const user = users.get(m.id ?? "") ?? rawUser(m.id ?? nextId(Date.UTC(2021, 0, 1)), m.username, m.bot, m.globalName ?? null);
        users.set(user.id, user);
        const row: Raw = { user, nick: m.nick ?? null, roles: [...(m.roles ?? [])], joined_at: new Date(m.joinedAt ?? Date.UTC(2022, 0, 1)).toISOString(), premium_since: null, deaf: false, mute: false, flags: 0, pending: false, communication_disabled_until: null, avatar: null };
        raw.members.set(user.id, row);
        guild.memberCount = raw.members.size;
        return (guild.members as any)._add(plainJson(row), o.cached ?? true) as GuildMember;
      },
      addBan(user, reason = null) {
        const banned = rawUser(user.id ?? nextId(Date.UTC(2021, 0, 1)), user.username);
        users.set(banned.id, banned);
        raw.bans.set(banned.id, { reason, user: banned });
        return banned.id;
      },
      addMessage(channelId, m) {
        const at = m.at ?? Date.now() - 60_000;
        const author = m.webhookId ? { ...rawUser(m.webhookId, "hook", true) } : (users.get(m.authorId) ?? rawUser(m.authorId, `user${m.authorId.slice(-4)}`));
        return newMessage(channelId, { content: m.content ?? "hello", embeds: m.embeds, components: m.components }, { id: m.id ?? nextId(at), author, timestamp: new Date(at).toISOString(), ...(m.webhookId ? { webhook_id: m.webhookId } : {}) }).id;
      },
      setRoles(memberId, roleIds) {
        const row = raw.members.get(memberId)!;
        row.roles = [...roleIds];
        patchCachedMember(server, plainJson(row));
        if (memberId === botId) announce(server);
        return guild.members.cache.get(memberId)!;
      },
      setPerms(roleId, perms) {
        const row = raw.roles.get(roleId)!;
        row.permissions = bits(...perms);
        (guild.roles.cache.get(roleId) as any)._patch(plainJson(row));
        announce(server);
      },
      removeMember(memberId) {
        raw.members.delete(memberId);
        guild.members.cache.delete(memberId);
        guild.memberCount = raw.members.size;
      },
      setOverwrites(channelId, overwrites) {
        overwrite(server, raw.channels.get(channelId)!, overwrites.map(rawOverwrite));
      },
      setConfig(patch) {
        Object.assign(config, patch);
      },
      mapRank(roleId, rank) {
        config.permissionRows.push({ guildId: id, roleId, rank } as unknown as PermissionRoleRow);
      },
      override(command, effect, target) {
        config.overrides.push({
          guildId: id,
          commandName: command,
          allowType: target.userId ? "user" : "role",
          allowId: target.userId ?? target.roleId ?? "",
          effect,
        } as unknown as CommandOverrideRow);
      },
    };
    servers.set(id, server);
    server.addMember({ id: ownerId, username: "theowner" });
    server.addMember({ id: botId, username: "ZARU", bot: true });
    return server;
  };

  return {
    client,
    rest,
    db: database,
    botId,
    addServer,
    addUser(spec) {
      const raw = rawUser(spec.id ?? nextId(Date.UTC(2021, 0, 1)), spec.username, spec.bot);
      users.set(raw.id, raw);
      return raw.id;
    },
    dmsTo(userId) {
      const channelId = dms.get(userId);
      return calls.filter((c) => c.method === "POST" && channelId && c.route === `/channels/${channelId}/messages`).map((c) => ({ content: c.body.content ?? "", body: c.body }));
    },
    pressButton: (spec) => pressing(ButtonInteraction as never, InteractionType.MessageComponent, spec, { component_type: ComponentType.Button }),
    pickFromMenu: ({ values, ...spec }) => pressing(StringSelectMenuInteraction as never, InteractionType.MessageComponent, spec, { component_type: ComponentType.StringSelect, values }),
    sendForm: ({ fields, ...spec }) =>
      pressing(ModalSubmitInteraction as never, InteractionType.ModalSubmit, spec, {
        components: Object.entries(fields).map(([id, value]) => ({ type: ComponentType.Label, component: { custom_id: id, ...(typeof value === "string" ? { type: ComponentType.TextInput, value } : value) } })),
      }),
    postsIn: (channelId) => calls.filter((c) => c.method === "POST" && c.route === `/channels/${channelId}/messages`).map((c) => c.body),
  };
}

function raise(code: number, message: string): never {
  throw discordError(code, message);
}

// ───────────────────────────────────────────────────────────── a standard world

/** what ZARU's own role may do in the standard world: plenty, but not Administrator, so missing permissions can be tested */
export const ZARU_PERMS: PermissionKey[] = [
  "ViewChannel", "SendMessages", "SendMessagesInThreads", "ReadMessageHistory", "EmbedLinks", "AttachFiles", "ManageMessages", "PinMessages", "ManageChannels", "ManageRoles", "ManageGuild",
  "ManageThreads", "ManageNicknames", "ManageWebhooks", "ManageGuildExpressions", "CreateGuildExpressions", "ManageEvents", "CreateEvents", "KickMembers", "BanMembers", "ModerateMembers",
  "MoveMembers", "MuteMembers", "DeafenMembers", "ViewAuditLog", "MentionEveryone", "Connect", "Speak", "CreateInstantInvite", "CreatePublicThreads", "CreatePrivateThreads", "AddReactions",
];

const MOD_PERMS: PermissionKey[] = ["KickMembers", "BanMembers", "ModerateMembers", "ManageMessages", "ManageThreads", "ManageNicknames", "MoveMembers", "MuteMembers", "ManageChannels", "ManageRoles"];

export type World = ReturnType<typeof createWorld>;

/**
 * Two servers. The first has, from the top: Boss (above ZARU), ZARU, Admin, Mod, VIP, Member. Channels: #general,
 * #staff (Mod and up), #vault (nobody but Boss and the owner), #mod-log (staff), a voice room, a public and a private
 * thread under #general. The second belongs to someone else.
 */
export function createWorld(opts: { mfa?: boolean } = {}) {
  const discord = createFakeDiscord();
  const home = discord.addServer({ name: "Home", mfa: opts.mfa });
  const { guild } = home;
  const everyoneId = guild.id;
  const roles = {
    member: home.addRole({ name: "Member", position: 1 }),
    vip: home.addRole({ name: "VIP", position: 2 }),
    mod: home.addRole({ name: "Mod", position: 5, perms: MOD_PERMS }),
    admin: home.addRole({ name: "Admin", position: 8, perms: ["Administrator"] }),
    zaru: home.addRole({ name: "ZARU", position: 10, perms: ZARU_PERMS, botId: discord.botId }),
    boss: home.addRole({ name: "Boss", position: 12, perms: ["Administrator"] }),
  };
  home.mapRank(roles.mod.id, "mod");
  home.mapRank(roles.admin.id, "admin");
  const me = home.setRoles(discord.botId, [roles.zaru.id]);
  const staffOnly: OverwriteSpec[] = [
    { id: everyoneId, deny: ["ViewChannel"] },
    { id: roles.mod.id, allow: ["ViewChannel"] },
    { id: roles.zaru.id, allow: ["ViewChannel"] },
  ];
  const category = home.addChannel({ name: "Main", type: ChannelType.GuildCategory });
  const general = home.addChannel({ name: "general", parentId: category.id, topic: "talk" }) as GuildTextBasedChannel & NonThreadGuildBasedChannel;
  const channels = {
    category,
    general,
    staff: home.addChannel({ name: "staff", overwrites: staffOnly }) as GuildTextBasedChannel & NonThreadGuildBasedChannel,
    vault: home.addChannel({ name: "vault", overwrites: [{ id: everyoneId, deny: ["ViewChannel"] }, { id: roles.zaru.id, allow: ["ViewChannel"] }] }) as GuildTextBasedChannel & NonThreadGuildBasedChannel,
    log: home.addChannel({ name: "mod-log", overwrites: staffOnly }) as GuildTextBasedChannel & NonThreadGuildBasedChannel,
    voice: home.addChannel({ name: "Lounge", type: ChannelType.GuildVoice }),
  };
  home.settings.logChannelId = channels.log.id;
  const members = {
    owner: guild.members.cache.get(guild.ownerId)!,
    boss: home.addMember({ username: "bigboss", roles: [roles.boss.id] }),
    admin: home.addMember({ username: "adminuser", roles: [roles.admin.id] }),
    mod: home.addMember({ username: "moduser", roles: [roles.mod.id] }),
    mod2: home.addMember({ username: "secondmod", roles: [roles.mod.id] }),
    member: home.addMember({ username: "plainuser", globalName: "Plain", roles: [roles.member.id] }),
    vip: home.addMember({ username: "vipuser", nick: "Very Important", roles: [roles.vip.id] }),
    bot: home.addMember({ username: "otherbot", bot: true }),
  };
  const threads = {
    open: home.addThread({ name: "open-thread", parentId: general.id }),
    secret: home.addThread({ name: "secret-thread", parentId: general.id, private: true, memberIds: [members.admin.id] }),
  };
  const away = discord.addServer({ name: "Elsewhere" });
  const foreign = {
    role: away.addRole({ name: "Foreign", position: 1 }),
    channel: away.addChannel({ name: "foreign-room" }) as GuildTextBasedChannel & NonThreadGuildBasedChannel,
    member: away.addMember({ username: "stranger" }),
  };
  const store: AgentStore = createMemoryStore();
  return { discord, client: discord.client, rest: discord.rest, db: discord.db, home, guild, me, roles, channels, threads, members, away, foreign, store, settings: home.settings };
}

export type ContextOptions = {
  channel?: GuildTextBasedChannel;
  store?: AgentStore;
  planId?: string | null;
  approverId?: string | null;
  undoOf?: number | null;
  step?: number;
  created?: CreatedRegistry;
  seenIds?: ReadonlySet<string> | null;
  tainted?: boolean;
  signal?: AbortSignal;
  attachments?: readonly AttachmentRef[];
  askedAt?: number;
  turnId?: string;
  replyVisibility?: "public" | "private";
  onProgress?: (line: string) => void;
};

/** the turn-level context for someone asking in #general */
export function baseFor(world: World, member: GuildMember, opts: ContextOptions = {}): Promise<ToolContextBase> {
  return contextBaseFor({
    client: world.client,
    guild: world.guild,
    channel: opts.channel ?? world.channels.general,
    member,
    turnId: opts.turnId ?? "t0testturn",
    instruction: "do the thing",
    replyVisibility: opts.replyVisibility ?? "public",
    attachments: opts.attachments,
    askedAt: opts.askedAt,
  });
}

/** a real ToolContext (makeToolContext) for this member; tainted() starts as given and follows taint() */
export async function contextFor(world: World, member: GuildMember, opts: ContextOptions = {}): Promise<ToolContext> {
  let tainted = opts.tainted ?? false;
  return makeToolContext(await baseFor(world, member, opts), {
    actorId: member.id,
    planId: opts.planId ?? null,
    approverId: opts.approverId ?? null,
    undoOf: opts.undoOf ?? null,
    step: opts.step ?? 1,
    created: opts.created ?? createdRegistry(),
    signal: opts.signal ?? new AbortController().signal,
    taint: () => {
      tainted = true;
    },
    tainted: () => tainted,
    progress: opts.onProgress ?? (() => undefined),
    store: opts.store ?? world.store,
    seenIds: opts.seenIds ?? null,
  });
}

/** a small valid write tool ("poke" one thing by id); override whatever the test is about */
export function fakeTool(overrides: Partial<AgentTool<any, any>> = {}): AgentTool<any, any> {
  return {
    name: "fake_poke",
    group: "channels",
    description: "Pokes one thing. For tests.",
    inputSchema: { type: "object", properties: { id: { type: "string", description: "what to poke" } }, required: ["id"], additionalProperties: false },
    input: z.object({ id: z.string().min(1) }).strict(),
    modes: ["agent"],
    minRank: "mod",
    askerPerms: [],
    botPerms: [],
    risk: "low",
    commands: [],
    targetRule: "none",
    prepare: async (input: { id: string }) => ({ input: { id: input.id } as JsonValue, summary: `poke ${input.id}`, risk: "low", targets: [{ kind: "zaru_row", id: input.id, label: input.id }], effect: stepEffect({}) }),
    execute: async (prepared) => ({ ok: true, summary: `poked ${(prepared.input as { id: string }).id}` }),
    ...overrides,
  };
}

/** a plan of this member (default: the moderator) that waits, with its card posted and bound to it. `bound: false`: posted only */
export async function waitingPlan(world: World, over: Partial<NewPlan> & { steps?: PlannedStep[] } = {}, opts: { channel?: GuildTextBasedChannel; store?: AgentStore; replyTo?: string; bound?: boolean } = {}): Promise<{ plan: PlanRecord; card: Message }> {
  const store = opts.store ?? world.store;
  const channel = opts.channel ?? world.channels.general;
  const id = over.id ?? `plan${counter++}`;
  const plan = await store.plans.create({
    id,
    guildId: world.guild.id,
    channelId: channel.id,
    requesterId: world.members.mod.id,
    turnId: `turn${id}`,
    instruction: "do the thing",
    steps: [plannedStep(1)],
    tainted: false,
    taintSources: [],
    askedAt: Date.now() - 1_000,
    attachments: [],
    replyVisibility: "public",
    ttlMinutes: 10,
    ...over,
  });
  const { embed, buttons } = approvalCard(plan, {});
  const card = await channel.send({ embeds: [embed], components: rowsOf(buttons), ...(opts.replyTo ? { reply: { messageReference: opts.replyTo } } : {}) });
  if (opts.bound !== false) await store.plans.setCard(plan.id, plan.guildId, card.channelId, card.id);
  return { plan: (await store.plans.get(plan.guildId, plan.id))!, card };
}

/** a step of a plan: fake_poke on one thing, unless `prepared` says otherwise */
export function plannedStep(step: number, prepared: Partial<Prepared> = {}, over: Partial<PlannedStep> = {}): PlannedStep {
  return { step, tool: "fake_poke", rawInput: { id: `thing${step}` }, prepared: { input: { id: `thing${step}` }, summary: `poke thing${step}`, risk: "low", targets: [], effect: stepEffect({}), ...prepared }, why: "forced", ...over };
}

export type { GuildBasedChannel, Message };
