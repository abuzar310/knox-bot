// The practice room: a whole talk of several people with ZARU, line by line, on the made-up server of fakes.ts with an
// in-memory store. Lines go through the bot's real doors, so the router, the loop, the tools, the streamer and the card
// runner are the ones people use; only Discord, the database, Claude and the clock are stand-ins. Used by
// scripts/eval-conversations.ts and room.test.ts.
import { readFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { ChannelType, Collection, PermissionFlagsBits, type ButtonInteraction, type GuildMember, type GuildTextBasedChannel, type Message } from "discord.js";
import type { PgTable } from "drizzle-orm/pg-core";
import { z } from "zod";
import { guildSettings, reminders, scheduledPosts } from "@knox/db";
import type { GuildSettings } from "@knox/config";
import type { KnoxClient } from "../../../client.js";
import type { KnoxCommand } from "../../../types.js";
import { loadAgentTurn } from "../entry.js";
import { useMemoryKb } from "../kb/testing/memory-kb.js";
import { setRecoveryStore } from "../recovery/store.js";
import { createRegistry } from "../registry.js";
import { setAgentRuntime } from "../runtime.js";
import { deliver } from "../stress/doors.js";
import { AGENT_TOOLS } from "../tools/index.js";
import { tableDb } from "../tools/members/testing/table-db.js";
import type { AgentMode, AgentStore, AnyAgentTool, JsonValue, TurnStatus } from "../types.js";
import { handleAgentButton } from "../ui/buttons.js";
import { sweepExpiredPlans } from "../ui/expiry.js";
import type { BetaMessage } from "./fake-claude.js";
import { ZARU_PERMS, createWorld, discordError, nextId } from "./fakes.js";
import { createMemoryRecovery } from "./recovery-store.js";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

// ───────────────────────────────────────────────────────────── the talks

const PEOPLE = ["owner", "admin", "mod", "mod2", "member", "vip"] as const;
const STAFF: ReadonlySet<string> = new Set(["owner", "admin", "mod", "mod2"]);
const RANKS = ["member", "mod", "admin", "owner"] as const;
/** where a line can be said; #general when a line names none */
const PLACES = ["general", "staff", "memes", "announcements"] as const;
/** what {…} in a line can name besides people: a channel, or a role */
const NAMED_CHANNELS = [...PLACES, "rules"] as const;
const NAMED_ROLES = ["vip_role", "gamer_role", "event_role"] as const;
const NEWCOMERS = ["newbie1", "newbie2", "newbie3"] as const;
const PLACEHOLDER = /\{([a-z0-9_]+)\}/g;
const FACT = "public_fact:";

const words = z.string().min(1).max(2_000);
const name = z.string().regex(/^[a-z][a-z0-9]*$/);
const line = z.union([
  /** said to ZARU. reply: "zaru" is its last answer in that channel, anything else a label or a person's last message */
  z.object({ ask: name, text: words, reply: name.optional(), in: z.enum(PLACES).optional(), as: name.optional() }).strict(),
  /** said to the others */
  z.object({ chat: name, text: words, reply: name.optional(), in: z.enum(PLACES).optional(), as: name.optional() }).strict(),
  /** [Approve] or [Cancel] on the newest card of the channel */
  z.object({ press: z.enum(["ok", "no"]), by: name, in: z.enum(PLACES).optional() }).strict(),
  /** minutes in which nobody writes */
  z.object({ wait: z.number().int().min(1).max(600) }).strict(),
]);
export type Line = z.infer<typeof line>;

export const talkSchema = z
  .object({
    /** c01-c40 are for working with, h01-h13 are kept for the end */
    id: z.string().regex(/^[ch]\d\d$/),
    title: z.string().min(1),
    /** who asks ZARU: only members, only staff, or both */
    who: z.enum(["members", "staff", "mixed"]),
    /** the highest rank among them */
    rank: z.enum(RANKS),
    language: z.array(z.enum(["english", "hinglish", "hindi", "bengali", "kannada", "marathi", "tamil"])).min(1),
    setup: z.array(z.union([z.enum(["joined_today", "phishing_on", "tickets"]), z.string().startsWith(FACT)])).optional(),
    /** more members, besides the ones every talk has */
    people: z.array(z.object({ key: name, username: z.string().min(2), globalName: z.string().min(1), joinedDaysAgo: z.number().int().min(0) }).strict()).optional(),
    /** what a good talk does; the grader reads it */
    good: z.string().min(20),
    lines: z.array(line).min(3),
  })
  .strict()
  .superRefine((talk, ctx) => {
    const wrong = (message: string) => void ctx.addIssue({ code: z.ZodIssueCode.custom, message: `${talk.id}: ${message}` });
    const people = new Set<string>([...PEOPLE, ...(talk.people ?? []).map((one) => one.key), ...(talk.setup?.includes("joined_today") ? NEWCOMERS : [])]);
    const known = new Set<string>([...people, ...NAMED_CHANNELS, ...NAMED_ROLES]);
    const said = new Set<string>(["zaru"]);
    for (const step of talk.lines) {
      if ("wait" in step) continue;
      const by = "ask" in step ? step.ask : "chat" in step ? step.chat : step.by;
      if (!people.has(by)) wrong(`nobody is called ${by}`);
      if ("press" in step) continue;
      if (step.reply && !said.has(step.reply)) wrong(`nothing to reply to: ${step.reply}`);
      for (const [, key] of step.text.matchAll(PLACEHOLDER)) if (!known.has(key!)) wrong(`{${key}} names nothing`);
      said.add(by);
      if (step.as) said.add(step.as);
    }
    const ranks = talk.lines.flatMap((step) => ("ask" in step ? [rankOf(step.ask)] : []));
    const staff = ranks.filter((rank) => rank !== "member").length;
    const who = !staff ? "members" : staff === ranks.length ? "staff" : "mixed";
    if (talk.who !== who) wrong(`its askers are ${who}`);
    const highest = RANKS[Math.max(0, ...ranks.map((rank) => RANKS.indexOf(rank)))]!;
    if (talk.rank !== highest) wrong(`its highest asker is ${highest}`);
  });
export type Talk = z.infer<typeof talkSchema>;

function rankOf(person: string): (typeof RANKS)[number] {
  return person === "mod2" ? "mod" : STAFF.has(person) ? (person as "owner" | "admin" | "mod") : "member";
}

/** every talk of evals/conversations.json, checked */
export function loadTalks(file: string | URL = new URL("../evals/conversations.json", import.meta.url)): Talk[] {
  const talks = z.array(talkSchema).parse(JSON.parse(readFileSync(file, "utf8")));
  const ids = new Set(talks.map((talk) => talk.id));
  if (ids.size !== talks.length) throw new Error("a talk is there twice");
  return talks;
}

// ───────────────────────────────────────────────────────────── the clock

export type RoomClock = {
  now(): number;
  set(at: number): void;
  skip(ms: number): void;
  /** the real time again */
  release(): void;
};

/** `Date` runs on from `start` and can be moved; timers keep the real pace, so a turn takes as long as it takes */
export function holdClock(start: number): RoomClock {
  const Real = globalThis.Date;
  let ahead = start - Real.now();
  const now = () => Real.now() + ahead;
  const Held: DateConstructor = new Proxy(Real, {
    construct: (target, args, made) => Reflect.construct(target, args.length ? args : [now()], made === Held ? target : made) as Date,
    apply: () => new Real(now()).toString(),
    get: (target, key) => (key === "now" ? now : Reflect.get(target, key)),
  });
  globalThis.Date = Held;
  return {
    now,
    set: (at) => void (ahead = at - Real.now()),
    skip: (ms) => void (ahead += ms),
    release: () => void (globalThis.Date = Real),
  };
}

/** Thursday, 20:30 in India, today or in the days before: "tomorrow", "on Sunday" and "tonight" mean the same in every run */
export function talkStart(now: number = Date.now()): number {
  const evening = Math.floor(now / DAY) * DAY + 15 * HOUR;
  const back = (new Date(evening).getUTCDay() - 4 + 7) % 7;
  const start = evening - back * DAY;
  return start <= now ? start : start - 7 * DAY;
}

const IST = 5.5 * HOUR;
/** "Thu 20:30", in India */
const clockText = (at: number): string => `${["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][new Date(at + IST).getUTCDay()]} ${new Date(at + IST).toISOString().slice(11, 16)}`;

/** with the date when the weekday alone could mean another week */
const dayText = (at: number): string => (Math.abs(at - Date.now()) < 6 * DAY ? clockText(at) : `${clockText(at).slice(0, 3)} ${new Date(at + IST).getUTCDate()} ${MONTHS[new Date(at + IST).getUTCMonth()]} ${new Date(at + IST).getUTCFullYear()} ${clockText(at).slice(4)}`);
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/** "in 10 minutes", "3 days ago": how Discord shows a time with :R */
function agoText(at: number): string {
  const away = Math.abs(at - Date.now());
  const [size, unit] = away >= DAY ? [DAY, "day"] : away >= HOUR ? [HOUR, "hour"] : away >= HOUR / 60 ? [HOUR / 60, "minute"] : [1_000, "second"];
  const n = Math.round(away / size);
  const words = `${n} ${unit}${n === 1 ? "" : "s"}`;
  return at > Date.now() ? `in ${words}` : `${words} ago`;
}

// ───────────────────────────────────────────────────────────── a Claude on this machine

export type ClaudeBody = {
  model: string;
  stream?: boolean;
  system?: Array<{ text: string }>;
  tools?: Array<{ name: string; type?: string; input_schema?: { properties?: Record<string, { type: string; enum?: string[] }> } }>;
  messages: Array<{ role: "user" | "assistant"; content: string | Array<Record<string, any>> }>;
  output_config?: { format?: unknown };
};

export type LocalClaude = { url: string; asked: ClaudeBody[]; close(): Promise<void> };

/**
 * Speaks the Messages API on 127.0.0.1 and gives `answer`'s messages, streamed when asked to, so lib/claude.ts works as
 * always (prices, budget and spend file too) without a key: set ANTHROPIC_BASE_URL to its url before the first call.
 */
export async function localClaude(answer: (body: ClaudeBody) => BetaMessage): Promise<LocalClaude> {
  const asked: ClaudeBody[] = [];
  const server = http.createServer((req, res) => {
    void (async () => {
      let raw = "";
      for await (const part of req) raw += String(part);
      const body = JSON.parse(raw) as ClaudeBody;
      asked.push(body);
      const message = { ...answer(body), model: body.model };
      if (!body.stream) return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(message));
      res.writeHead(200, { "content-type": "text/event-stream" });
      for (const event of eventsOf(message)) res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
      res.end();
    })().catch((err: unknown) => {
      if (!res.headersSent) res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ type: "error", error: { type: "api_error", message: err instanceof Error ? err.message : String(err) } }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    asked,
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

type StreamEvent = { type: string; [key: string]: unknown };

/** one answer as the API streams it */
function eventsOf(message: BetaMessage): StreamEvent[] {
  const { content, stop_reason, stop_sequence, usage, ...head } = message;
  const events: StreamEvent[] = [{ type: "message_start", message: { ...head, content: [], stop_reason: null, stop_sequence: null, usage: { ...usage, output_tokens: 1 } } }];
  for (const [index, block] of content.entries()) {
    const delta = (part: object): StreamEvent => ({ type: "content_block_delta", index, delta: part });
    if (block.type === "text") {
      events.push({ type: "content_block_start", index, content_block: { type: "text", text: "", citations: null } });
      const half = Math.ceil(block.text.length / 2);
      for (const part of [block.text.slice(0, half), block.text.slice(half)]) if (part) events.push(delta({ type: "text_delta", text: part }));
      for (const citation of block.citations ?? []) events.push(delta({ type: "citations_delta", citation }));
    } else if (block.type === "tool_use" || block.type === "server_tool_use") {
      events.push({ type: "content_block_start", index, content_block: { ...block, input: {} } }, delta({ type: "input_json_delta", partial_json: JSON.stringify(block.input) }));
    } else events.push({ type: "content_block_start", index, content_block: block });
    events.push({ type: "content_block_stop", index });
  }
  return [...events, { type: "message_delta", delta: { stop_reason, stop_sequence }, usage: { output_tokens: usage.output_tokens, server_tool_use: usage.server_tool_use } }, { type: "message_stop" }];
}

// ───────────────────────────────────────────────────────────── what Discord and the database add

type Raw = Record<string, any>;

/** the tables of table-db.ts, with the server's settings kept in its config; a query those tables can't read finds nothing and is noted */
function roomDb(client: KnoxClient, guildId: string, note: (what: string) => void) {
  const tables = tableDb();
  const real = tables.db as any;
  const finds = (query: any, none: unknown[]): any => {
    const self: any = new Proxy(
      {},
      {
        get(_target, key) {
          if (key !== "then") {
            return (...args: unknown[]) => {
              query[key](...args);
              return self;
            };
          }
          const run = async () => {
            try {
              return await query;
            } catch (err) {
              if (!(err instanceof Error && err.message.startsWith("the test database can't"))) throw err;
              note(err.message);
              return none;
            }
          };
          return (ok: (rows: unknown) => unknown, bad: (err: unknown) => unknown) => run().then(ok, bad);
        },
      },
    );
    return self;
  };
  const saving = (): any => {
    let row: Raw = {};
    const query: any = {
      values: (values: Raw) => ((row = values), query),
      onConflictDoUpdate: () => query,
      onConflictDoNothing: () => query,
      returning: () => query,
      then: (ok: (rows: unknown) => unknown, bad: (err: unknown) => unknown) =>
        client.guildConfig
          .get(guildId)
          .then((config) => {
            const { locale, embedColor, logChannelId, moduleFlags, moderation, community, features } = structuredClone(row);
            config.settings = { ...config.settings, locale, embedColor, logChannelId, moduleFlags, moderation, community, features } as GuildSettings;
            return [{ ...row }];
          })
          .then(ok, bad),
    };
    return query;
  };
  const db: any = {
    ...real,
    select: (fields?: Raw) => finds(real.select(fields), fields && Object.values(fields).some((field) => !(field as Raw)?.table) ? [Object.fromEntries(Object.keys(fields).map((key) => [key, 0]))] : []),
    insert: (table: PgTable) => (table === guildSettings ? saving() : real.insert(table)),
    transaction: (fn: (tx: unknown) => unknown) => Promise.resolve(fn(db)),
  };
  return { db: db as KnoxClient["db"], rows: tables.rows };
}

const MOD_PERMS = [
  "ViewChannel", "SendMessages", "ReadMessageHistory", "EmbedLinks", "AttachFiles", "AddReactions", "SendPolls", "PinMessages", "CreateInstantInvite", "CreatePublicThreads", "ViewAuditLog", "Connect",
  "KickMembers", "BanMembers", "ModerateMembers", "ManageMessages", "ManageThreads", "ManageNicknames", "ManageChannels", "ManageRoles", "MoveMembers", "MuteMembers", "DeafenMembers",
] as const;
const EVERYONE_PERMS = ["ViewChannel", "SendMessages", "SendMessagesInThreads", "ReadMessageHistory", "EmbedLinks", "AttachFiles", "AddReactions", "SendPolls", "Connect", "Speak", "CreateInstantInvite", "ChangeNickname"] as const;
const RULES = "Server rules: 1. Be respectful. 2. No spam or advertising. 3. No spoilers outside the spoiler channel. Breaking them gets a warning, then a timeout, then a ban. Appeals: open a ticket or message a mod.";

// ───────────────────────────────────────────────────────────── one talk

/** one answer ZARU gave by asking Claude */
export type RoomTurn = { by: string; mode: AgentMode; status: TurnStatus; model: string | null; requests: number; webSearches: number; costUsd: number };

export type PlayedTalk = {
  id: string;
  /** what everybody wrote, saw and pressed, with ZARU's own calls, for the grader and for people */
  transcript: string;
  turns: RoomTurn[];
  /** lines to ZARU that Claude was not asked about: a thank-you, or something code answers */
  withoutClaude: string[];
  presses: { onCard: number; noCard: number };
  /** what the made-up server had no answer to: worth adding to this file */
  unanswered: string[];
  /** stopped before its last line */
  cut: boolean;
};

export type RoomOptions = {
  clock: RoomClock;
  /** ZARU's commands, so a line takes the way it takes in the real bot. Without them each line with ZARU's name is a sentence for the AI */
  commands?: readonly KnoxCommand[];
  tools?: readonly AnyAgentTool[];
  /** asked before every line: true ends the talk there */
  stop?: () => boolean;
};

const BUTTON = { ok: /^knox:ai:ok:/, no: /^knox:ai:no:/, show: /^knox:ai:show:/ } as const;
const cut = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max)}…` : text);
const indent = (text: string): string => text.split("\n").map((row) => `     ${row}`).join("\n");

/** plays a talk from its first line to its last; the clock is held by the caller, who sets it before each talk */
export async function playTalk(talk: Talk, opts: RoomOptions): Promise<PlayedTalk> {
  const { clock } = opts;
  const log: string[] = [];
  const say = (text: string) => void log.push(text);
  const turns: RoomTurn[] = [];
  const unanswered = new Set<string>();
  const withoutClaude: string[] = [];
  const presses = { onCard: 0, noCard: 0 };

  // ── the server
  const w = createWorld();
  const { home, guild, roles, channels, members, client, rest } = w;
  const botId = w.discord.botId;
  const data = roomDb(client, guild.id, (what) => void unanswered.add(what));
  client.db = data.db;
  // saving a setting tells the other processes through the database's pool; there are none here
  Object.assign(client, { pool: () => Promise.resolve([]), application: { id: botId, emojis: { cache: new Collection() } } });
  for (const command of opts.commands ?? []) client.commands.set(command.data.name, command);
  home.setPerms(roles.mod.id, [...MOD_PERMS]);
  home.setPerms(roles.zaru.id, [...ZARU_PERMS, "SendPolls"]);
  home.setPerms(guild.id, [...EVERYONE_PERMS]);
  const main = channels.category.id;
  const readOnly = [{ id: guild.id, deny: ["SendMessages" as const] }, { id: roles.zaru.id, allow: ["SendMessages" as const] }];
  const memes = home.addChannel({ name: "memes", parentId: main });
  const rules = home.addChannel({ name: "rules", parentId: main, overwrites: readOnly });
  const announcements = home.addChannel({ name: "announcements", parentId: main, overwrites: readOnly });
  const gamer = home.addRole({ name: "Gamer", position: 3 });
  const event = home.addRole({ name: "Event", position: 4 });
  home.addMessage(rules.id, { authorId: members.owner.id, content: RULES, at: Date.now() - 90 * DAY });
  w.settings.features.rulesChannelId = rules.id;

  const ids: Record<string, string> = { general: channels.general.id, staff: channels.staff.id, memes: memes.id, rules: rules.id, announcements: announcements.id, vip_role: roles.vip.id, gamer_role: gamer.id, event_role: event.id };
  for (const key of PEOPLE) ids[key] = members[key].id;
  for (const one of talk.people ?? []) ids[one.key] = home.addMember({ username: one.username, globalName: one.globalName, roles: [roles.member.id], joinedAt: Date.now() - one.joinedDaysAgo * DAY }).id;
  const kb = useMemoryKb();
  setRecoveryStore(createMemoryRecovery({ actions: w.store.actions }));
  for (const setup of talk.setup ?? []) {
    if (setup === "joined_today") for (const username of NEWCOMERS) ids[username] = home.addMember({ username, joinedAt: Date.now() - 2 * HOUR }).id;
    else if (setup === "phishing_on") w.settings.moderation.antiPhishing = true;
    else if (setup === "tickets") {
      const staffOnly = [{ id: guild.id, deny: ["ViewChannel" as const] }, { id: roles.mod.id, allow: ["ViewChannel" as const] }, { id: roles.zaru.id, allow: ["ViewChannel" as const] }];
      w.settings.features.ticketCategoryId = home.addChannel({ name: "Tickets", type: ChannelType.GuildCategory, overwrites: staffOnly }).id;
    } else await kb.save({ guildId: guild.id, body: setup.slice(FACT.length), authorId: guild.ownerId });
  }
  /** everybody who can speak in this talk */
  const crowd = Object.keys(ids).filter((key) => home.raw.members.has(ids[key]!));
  const fill = (text: string) => text.replace(PLACEHOLDER, (_all, key: string) => ((NAMED_CHANNELS as readonly string[]).includes(key) ? `<#${ids[key]}>` : key.endsWith("_role") ? `<@&${ids[key]}>` : `<@${ids[key]}>`));

  // ── ids back to names, and Discord's times to the clock on the wall: the grader reads words
  const keys = new Map(Object.entries(ids).map(([key, id]) => [id, key]));
  keys.set(botId, "ZARU");
  const nameOf = (id: string): string | undefined => keys.get(id) ?? guild.channels.cache.get(id)?.name ?? guild.roles.cache.get(id)?.name ?? (home.raw.members.get(id)?.user.username as string | undefined);
  const named = (text: string) =>
    text
      .replace(/https:\/\/discord\.com\/channels\/\d+\/(\d+)(\/\d+)?/g, (all, id: string, message?: string) => (nameOf(id) ? `(link to ${message ? "a message in " : ""}#${nameOf(id)})` : all))
      .replace(/<t:(\d+)(?::(\w))?>/g, (_all, at: string, look?: string) => (look === "R" ? agoText(Number(at) * 1_000) : dayText(Number(at) * 1_000)))
      .replace(/<(@&|@!?|#)(\d{17,20})>/g, (all, kind: string, id: string) => (nameOf(id) ? `${kind === "#" ? "#" : "@"}${nameOf(id)}` : all))
      .replace(/(?<!\d)\d{17,20}(?!\d)/g, (id) => (nameOf(id) ? `[id of ${nameOf(id)}]` : id));

  // ── Discord's part that fakes.ts leaves out: replies, polls, pins, search, events, invites
  /** what a message has besides its words, by its id */
  const more = new Map<string, Raw>();
  const whole = (raw: Raw): Raw => Object.assign(raw, more.get(raw.id as string));
  const discord = client.rest as unknown as { request(options: Raw): Promise<any> };
  const answerOf = discord.request;
  /** a question of the room itself, not of ZARU */
  const look = async (route: string, query?: Record<string, string>): Promise<any> => {
    const found = await answerOf({ method: "GET", fullRoute: route, query: new URLSearchParams(query) });
    rest.calls.pop();
    return Array.isArray(found) ? found.map(whole) : whole(found as Raw);
  };
  const events = new Map<string, Raw>();
  const invites = new Map<string, Raw>();
  const pins = new Map<string, string[]>();
  rest.on("GET", /^\/guilds\/\d+$/, () => ({ ...(home as unknown as { rawGuild(): Raw }).rawGuild(), incidents_data: null }));
  rest.on("PUT", /^\/guilds\/\d+\/incident-actions$/, (c) => c.body);
  rest.on("GET", /^\/guilds\/\d+\/scheduled-events$/, () => [...events.values()]);
  rest.on("GET", /^\/guilds\/\d+\/scheduled-events\/(\d+)$/, (_c, m) => events.get(m[1]!) ?? missing(10070, "Unknown Guild Scheduled Event"));
  rest.on("POST", /^\/guilds\/\d+\/scheduled-events$/, (c) => {
    const made = { id: nextId(), guild_id: guild.id, channel_id: null, status: 1, creator_id: botId, entity_id: null, entity_metadata: null, description: null, ...c.body };
    events.set(made.id, made);
    return made;
  });
  rest.on("DELETE", /^\/guilds\/\d+\/scheduled-events\/(\d+)$/, (_c, m) => void events.delete(m[1]!));
  rest.on("GET", /^\/guilds\/\d+\/invites$/, () => [...invites.values()]);
  rest.on("DELETE", /^\/invites\/([\w-]+)$/, (_c, m) => void invites.delete(m[1]!));
  rest.on("GET", /^\/(?:guilds|channels)\/\d+\/webhooks$/, () => []);
  rest.on("GET", /^\/guilds\/\d+\/(?:emojis|stickers)$/, () => []);
  rest.on("GET", /^\/guilds\/\d+\/audit-logs$/, () => ({ audit_log_entries: [], users: [], webhooks: [], integrations: [], guild_scheduled_events: [], threads: [], application_commands: [], auto_moderation_rules: [] }));
  rest.on("PUT", /^\/channels\/(\d+)\/(?:messages\/)?pins\/(\d+)$/, (_c, m) => void pins.set(m[1]!, [...(pins.get(m[1]!) ?? []), m[2]!]));
  rest.on("DELETE", /^\/channels\/(\d+)\/(?:messages\/)?pins\/(\d+)$/, (_c, m) => void pins.set(m[1]!, (pins.get(m[1]!) ?? []).filter((id) => id !== m[2])));
  rest.on("GET", /^\/channels\/(\d+)\/messages\/pins$/, async (_c, m) => ({ items: await Promise.all((pins.get(m[1]!) ?? []).map(async (id) => ({ pinned_at: new Date().toISOString(), message: await look(`/channels/${m[1]}/messages/${id}`) }))), has_more: false }));
  rest.on("GET", /^\/guilds\/\d+\/messages\/search$/, async (c) => {
    const only = c.query?.getAll("channel_id") ?? [];
    const authors = c.query?.getAll("author_id") ?? [];
    const wanted = (c.query?.get("content") ?? "").toLowerCase().split(/\s+/).filter(Boolean);
    const hits: Raw[][] = [];
    for (const id of home.raw.channels.keys()) {
      if (only.length && !only.includes(id)) continue;
      for (const raw of (await look(`/channels/${id}/messages`, { limit: "500" }).catch(() => [])) as Raw[]) {
        if ((!authors.length || authors.includes(raw.author.id)) && wanted.every((word) => raw.content.toLowerCase().includes(word))) hits.push([raw]);
      }
    }
    hits.sort(([a], [b]) => (BigInt(a!.id) < BigInt(b!.id) ? 1 : -1));
    return { total_results: hits.length, messages: hits.slice(0, 25) };
  });
  rest.on("PATCH", /^\/guilds\/\d+\/channels$/, (c) => {
    for (const row of c.body as Raw[]) Object.assign(home.raw.channels.get(row.id) ?? {}, row);
  });
  rest.on("PATCH", /^\/guilds\/\d+\/roles$/, (c) => {
    for (const row of c.body as Raw[]) {
      const raw = home.raw.roles.get(row.id);
      if (!raw) continue;
      raw.position = row.position;
      (guild.roles.cache.get(row.id) as unknown as { _patch(raw: Raw): void } | undefined)?._patch({ ...raw });
    }
    return [...home.raw.roles.values()];
  });

  // ── the gateway's part: edits and deletes reach the cache, and the room notes what ZARU posts
  type Post = { channelId: string; id: string; edited: boolean };
  let posted: Post[] = [];
  /** whom a direct channel belongs to */
  const directTo = new Map<string, string>();
  const cacheOf = (channelId: string) => (client.channels.cache.get(channelId) as GuildTextBasedChannel | undefined)?.messages.cache;
  discord.request = async (options) => {
    const route = String(options.fullRoute);
    let answer: any;
    try {
      answer = await answerOf(options);
    } catch (err) {
      if (err instanceof Error && err.message.startsWith("the fake REST has no answer")) unanswered.add(`Discord: ${options.method} ${route.replace(/\d{17,20}/g, "<id>")}`);
      throw err;
    }
    const [, channelId = "", rowId] = /^\/channels\/(\d+)\/messages(?:\/(\d+))?$/.exec(route) ?? [];
    if (channelId && options.method === "POST") {
      const { message_reference: to, poll } = (options.body ?? {}) as Raw;
      if (to || poll) more.set(answer.id, { ...(to ? { type: 19, message_reference: { type: 0, message_id: to.message_id, channel_id: channelId, guild_id: guild.id } } : {}), ...(poll ? { poll: pollOf(poll as Raw) } : {}) });
      whole(answer as Raw);
      posted.push({ channelId, id: answer.id, edited: false });
    } else if (rowId && options.method === "PATCH") {
      whole(answer as Raw);
      (cacheOf(channelId)?.get(rowId) as unknown as { _patch(raw: Raw): void } | undefined)?._patch(answer);
      posted.push({ channelId, id: rowId, edited: true });
    } else if (rowId && options.method === "DELETE") cacheOf(channelId)?.delete(rowId);
    else if (channelId && options.method === "GET") for (const raw of [answer].flat() as Raw[]) whole(raw);
    if (route === "/users/@me/channels") directTo.set(answer.id, (options.body as Raw).recipient_id);
    const bulk = options.method === "POST" && /^\/channels\/(\d+)\/messages\/bulk-delete$/.exec(route);
    if (bulk) for (const id of (options.body as Raw).messages) cacheOf(bulk[1]!)?.delete(id);
    if (options.method === "POST" && /^\/channels\/\d+\/invites$/.test(route)) invites.set(answer.code, answer);
    if (options.method === "PUT" && /\/reactions\//.test(route)) say(`ZARU reacts with ${decodeURIComponent(/\/reactions\/([^/]+)/.exec(route)![1]!)}`);
    return answer;
  };

  // ── ZARU: the real tools, with each call and its result written down
  const ownCall = (ctx: { planId: string | null; undoOf: number | null }) => ctx.planId === null && ctx.undoOf === null;
  const heard = (tool: AnyAgentTool): AnyAgentTool => ({
    ...tool,
    async prepare(input, ctx) {
      // a step that runs at once is prepared twice
      const call = `   · ${tool.name} ${cut(named(JSON.stringify(input)), 500)}`;
      if (ownCall(ctx) && log.at(-1) !== call) say(call);
      try {
        return await tool.prepare(input, ctx);
      } catch (err) {
        if (ownCall(ctx)) say(`     refused: ${cut(named(err instanceof Error ? err.message : String(err)), 300)}`);
        throw err;
      }
    },
    async execute(prepared, ctx) {
      const outcome = await tool.execute(prepared, ctx);
      const found: JsonValue | undefined = tool.risk === "read" ? outcome.data : undefined;
      say(`     ${outcome.ok ? "result" : "did not work"}: ${cut(named([outcome.summary, found ? JSON.stringify(found) : "", ...(outcome.untrusted ?? []).map((part) => part.text)].filter(Boolean).join(" ")), 700)}`);
      return outcome;
    },
  });
  const askers = new Map<string, { by: string; mode: AgentMode }>();
  const store: AgentStore = {
    ...w.store,
    turns: {
      ...w.store.turns,
      async start(row) {
        askers.set(row.id, { by: keys.get(row.userId) ?? row.userId, mode: row.mode });
        await w.store.turns.start(row);
      },
      async finish(id, guildId, patch) {
        const { status, model, requests, webSearches, costUsd } = patch;
        turns.push({ ...(askers.get(id) ?? { by: "", mode: "answer" }), status, model, requests, webSearches, costUsd });
        if (webSearches) say(`   · searched the web (${webSearches}x)`);
        await w.store.turns.finish(id, guildId, patch);
      },
    },
  };
  // the made-up server is ZARU's home, so staff can act in it
  process.env.AI_HOME_GUILDS = guild.id;
  await loadAgentTurn();
  setAgentRuntime({ registry: createRegistry((opts.tools ?? AGENT_TOOLS).map(heard)), store });

  // ── what people see
  const placeOf = (channelId: string): string => (guild.channels.cache.has(channelId) ? `#${guild.channels.cache.get(channelId)!.name}` : `a direct message to ${nameOf(directTo.get(channelId) ?? "") ?? "someone"}`);
  const render = (raw: Raw): string => {
    const parts: string[] = [raw.content];
    for (const embed of (raw.embeds ?? []) as Raw[]) parts.push([`[card] ${embed.title ?? ""}`, embed.description, ...(embed.fields ?? []).map((f: Raw) => `${f.name}: ${f.value}`), embed.footer?.text].filter(Boolean).join("\n"));
    const buttons = ((raw.components ?? []) as Raw[]).flatMap((row) => (row.components ?? []) as Raw[]).flatMap((part) => part.label ?? []);
    if (buttons.length) parts.push(`[buttons: ${buttons.join(" | ")}]`);
    if (raw.poll) parts.push(`[poll: ${raw.poll.question.text} ${raw.poll.answers.map((a: Raw) => a.poll_media.text).join(" / ")}]`);
    return named(parts.filter(Boolean).join("\n"));
  };
  /** waits until ZARU has nothing more to send, then writes down each message once, as it reads now */
  const settle = async (): Promise<void> => {
    for (let quiet = 0, last = -1; quiet < 3; last = rest.calls.length) {
      await new Promise((resolve) => setTimeout(resolve, 40));
      quiet = rest.calls.length === last ? quiet + 1 : 0;
    }
    const now = new Map<string, Post>();
    for (const post of posted) now.set(post.id, { ...post, edited: post.edited && now.get(post.id)?.edited !== false });
    posted = [];
    for (const { channelId, id, edited } of now.values()) {
      // the log says again what the talk has already
      if (channelId === channels.log.id) continue;
      const raw = (await look(`/channels/${channelId}/messages/${id}`).catch(() => null)) as Raw | null;
      if (raw) say(`${edited ? "ZARU's message now reads" : "ZARU posts"} in ${placeOf(channelId)}:\n${indent(render(raw))}`);
    }
  };

  // ── the lines
  const labels = new Map<string, string>();
  const lastBy = new Map<string, string>();
  const channelOf = (place: string | undefined) => guild.channels.cache.get(ids[place ?? "general"]!) as GuildTextBasedChannel;
  const memberOf = (person: string): GuildMember | undefined => guild.members.cache.get(ids[person]!);

  /** the message as the gateway brings it, with whom it mentions and what it replies to */
  const write = async (person: string, step: { text: string; reply?: string; as?: string }, channel: GuildTextBasedChannel): Promise<{ message: Message | null; to: string | null }> => {
    const content = fill(step.text);
    const to = step.reply ? (labels.get(step.reply) ?? lastBy.get(`${channel.id}:${step.reply}`) ?? null) : null;
    const id = home.addMessage(channel.id, { authorId: ids[person]!, content, at: Date.now() });
    const replied = to ? ((await look(`/channels/${channel.id}/messages/${to}`).catch(() => null)) as Raw | null) : null;
    more.set(id, {
      mentions: [...new Set([...content.matchAll(/<@!?(\d+)>/g)].map((m) => m[1]!))].flatMap((userId) => home.raw.members.get(userId)?.user ?? []),
      mention_roles: [...content.matchAll(/<@&(\d+)>/g)].map((m) => m[1]!),
      ...(to ? { type: 19, message_reference: { type: 0, message_id: to, channel_id: channel.id, guild_id: guild.id }, referenced_message: replied } : {}),
    });
    lastBy.set(`${channel.id}:${person}`, id);
    if (step.as) labels.set(step.as, id);
    return { message: await channel.messages.fetch(id), to };
  };

  const speak = async (person: string, step: Extract<Line, { ask: string } | { chat: string }>): Promise<void> => {
    const channel = channelOf(step.in);
    const asks = "ask" in step;
    const member = memberOf(person);
    if (!member) return say(`(${person} is not on the server any more)`);
    const rank = rankOf(person);
    const { message, to } = await write(person, step, channel);
    const replying = step.reply && (to ? `, replying to ${step.reply === "zaru" ? "ZARU's last answer" : keys.has(ids[step.reply] ?? "") ? step.reply : `the message "${step.reply}"`}` : "");
    say(`\n[${clockText(Date.now())}] ${person} (${rank === "member" ? "member" : `staff: ${rank}`}) in #${channel.name}${replying ?? ""}${asks ? "" : ", not to ZARU"}: ${step.text}`);
    if (!message) return;
    const before = turns.length;
    const shown = rest.calls.length;
    await deliver(client, message);
    // its answer is what replies to the line; the next reply "to ZARU" goes there
    const answer = posted.find((post) => post.channelId === channel.id && !post.edited && more.get(post.id)?.message_reference?.message_id === message.id);
    if (answer) lastBy.set(`${channel.id}:zaru`, answer.id);
    await settle();
    const turn = turns.length > before ? turns.at(-1)! : null;
    if (asks && !turn) withoutClaude.push(step.text);
    if (asks && rest.calls.length === shown) say("(ZARU says nothing)");
    if (turn && !["answered", "queued"].includes(turn.status)) say(`   (this answer ended "${turn.status}")`);
    // an answer that waits behind [Show me] is opened by the one who asked
    const raw = answer && ((await look(`/channels/${channel.id}/messages/${answer.id}`).catch(() => null)) as Raw | null);
    if (raw && buttonOn(raw, BUTTON.show)) await press(person, "show", channel);
  };

  const buttonOn = (raw: Raw, id: RegExp): string | undefined => ((raw.components ?? []) as Raw[]).flatMap((row) => (row.components ?? []) as Raw[]).find((part) => id.test(part.custom_id ?? ""))?.custom_id as string | undefined;

  const press = async (person: string, which: keyof typeof BUTTON, channel: GuildTextBasedChannel): Promise<void> => {
    const member = memberOf(person);
    if (!member) return say(`(${person} is not on the server any more)`);
    const list = (await look(`/channels/${channel.id}/messages`, { limit: "100" })) as Raw[];
    const card = list.find((raw) => raw.author.id === botId && buttonOn(raw, BUTTON[which]));
    const verb = { ok: "Approve", no: "Cancel", show: "Show me" }[which];
    if (which !== "show") presses[card ? "onCard" : "noCard"]++;
    if (!card) return say(`\n(${person} would press [${verb}] in #${channel.name}, but no card waits there)`);
    say(`${which === "show" ? "" : `\n[${clockText(Date.now())}] `}${person} presses [${verb}] in #${channel.name}`);
    const message = await channel.messages.fetch(card.id as string);
    const alone: string[] = [];
    const tell = async (body: string | Raw) => void alone.push(typeof body === "string" ? body : render({ content: body.content, embeds: ((body.embeds ?? []) as Raw[]).map((embed) => embed.data ?? embed) }));
    const interaction: Raw = {
      id: nextId(), customId: buttonOn(card, BUTTON[which]), user: member.user, member, guild, guildId: guild.id, channel, channelId: channel.id, message, client, createdTimestamp: Date.now(),
      deferred: false, replied: false, inCachedGuild: () => true, isButton: () => true,
      deferUpdate: async () => void (interaction.deferred = true),
      deferReply: async () => void (interaction.deferred = true),
      reply: async (body: string | Raw) => {
        interaction.replied = true;
        await tell(body);
      },
      followUp: tell,
      editReply: tell,
      update: async (body: Raw) => void (await message.edit(body)),
    };
    await handleAgentButton(interaction as unknown as ButtonInteraction, client);
    if (alone.length) say(`only ${person} sees:\n${indent(alone.join("\n"))}`);
    await settle();
  };

  /** time goes by, and the bot's 30-second tick does what is due: cards run out, reminders go out */
  const pass = async (ms: number): Promise<void> => {
    clock.skip(ms);
    const ranOut = await sweepExpiredPlans(client);
    const rows = data.rows(reminders);
    const due = rows.filter((one) => new Date(one.fireAt as string).getTime() <= Date.now());
    for (const row of due) {
      rows.splice(rows.indexOf(row), 1);
      const channel = guild.channels.cache.get(row.channelId as string);
      if (channel?.isTextBased()) await channel.send({ content: `<@${row.userId}> reminder: ${row.text}` });
      else await client.users.send(row.userId as string, { content: `Reminder: ${row.text}` });
    }
    if (ranOut || due.length) await settle();
  };

  /** what is true at the end, read from the server and not from anybody's words */
  const ending = async (): Promise<string> => {
    const everyone = guild.roles.everyone;
    const later = (at: unknown) => new Date(at as string).getTime() > Date.now();
    const people = [...home.raw.members.values()];
    const known = (raw: Raw) => keys.get(raw.user.id) ?? raw.user.username;
    const list = (items: string[]) => items.join(", ") || "none";
    const saved = await kb.store.list(guild.id, { words: [], page: 1, perPage: 50 });
    const notes = await Promise.all(crowd.map(async (key) => (await w.store.memories.list(guild.id, "self", ids[key]!, { limit: 50 })).map((row) => `${key}: ${row.text}`)));
    return named(
      [
        `channels: ${list([...guild.channels.cache.values()].filter((c) => !c.isThread()).map((c) => {
          const perms = c.permissionsFor(everyone);
          const about = [c.type === ChannelType.GuildVoice ? "voice" : c.type === ChannelType.GuildCategory ? "category" : "", perms?.has(PermissionFlagsBits.ViewChannel) ? "" : "hidden from members", c.isTextBased() && !c.isVoiceBased() && !perms?.has(PermissionFlagsBits.SendMessages) ? "members can't write" : "", home.raw.channels.get(c.id)?.rate_limit_per_user ? `slowmode ${home.raw.channels.get(c.id)!.rate_limit_per_user} s` : ""].filter(Boolean);
          return `${c.name}${about.length ? ` (${about.join(", ")})` : ""}`;
        }))}`,
        `roles: ${list([...guild.roles.cache.values()].filter((r) => r.id !== guild.id && !r.managed).map((r) => `${r.name} (${list(people.filter((raw) => raw.roles.includes(r.id)).map(known))})`))}`,
        `nicknames: ${list(people.filter((raw) => raw.nick && raw.user.id !== ids.vip).map((raw) => `${known(raw)} = ${raw.nick}`))}`,
        `timed out: ${list(people.filter((raw) => raw.communication_disabled_until && later(raw.communication_disabled_until)).map((raw) => `${known(raw)} until ${clockText(Date.parse(raw.communication_disabled_until))}`))}`,
        `banned: ${list([...home.raw.bans.values()].map(known))}`,
        `not on the server any more: ${list(crowd.filter((key) => !home.raw.members.has(ids[key]!)))}`,
        `reminders still to come: ${list(data.rows(reminders).map((row) => `${keys.get(row.userId as string)} at ${clockText(new Date(row.fireAt as string).getTime())}: ${row.text}`))}`,
        `saved answers: ${list(saved.rows.map((row) => `"${row.question ? `${row.question}: ` : ""}${row.body}" for ${row.audience === "staff" ? "staff only" : "everyone"}`))}`,
        `notes people asked ZARU to keep: ${list(notes.flat())}`,
        `scheduled posts: ${list(data.rows(scheduledPosts).map((row) => `"${row.content}" ${row.repeat}, next ${clockText(new Date(row.nextRunAt as string).getTime())}`))}`,
      ].join("\n"),
    );
  };

  // ZARU knows people by their names on the server
  const inTalk = JSON.stringify(talk.lines);
  const cast = crowd.filter((key) => new RegExp(`"(?:ask|chat|by)":"${key}"|\\{${key}\\}`).test(inTalk)).map((key) => ({ key, user: home.raw.members.get(ids[key]!)!.user as Raw, nick: home.raw.members.get(ids[key]!)!.nick as string | null }));
  say(`people: ${cast.map(({ key, user, nick }) => `${key} = ${user.username}${(nick ?? user.global_name) ? ` ("${nick ?? user.global_name}")` : ""}`).join(", ")}`);

  let ended = false;
  for (const step of talk.lines) {
    if ((ended = opts.stop?.() ?? false)) break;
    // people need a moment to read and type; that also keeps the pace a channel is allowed
    if ("wait" in step) {
      say(`\n(${step.wait} minutes pass)`);
      await pass(step.wait * MINUTE);
    } else if ("press" in step) {
      await press(step.by, step.press, channelOf(step.in));
      await pass(10_000);
    } else if ("ask" in step) {
      await speak(step.ask, step);
      await pass(40_000);
    } else {
      await speak(step.chat, step);
      await pass(7_000);
    }
  }
  return { id: talk.id, transcript: `${log.join("\n").trim()}\n\n--- the server at the end (${clockText(Date.now())}) ---\n${await ending()}`, turns, withoutClaude, presses, unanswered: [...unanswered], cut: ended };
}

function missing(code: number, message: string): never {
  throw discordError(code, message);
}

/** a poll as Discord sends it back */
const pollOf = (sent: Raw): Raw => ({
  question: sent.question,
  answers: (sent.answers as Raw[]).map((answer, i) => ({ answer_id: i + 1, ...answer })),
  expiry: new Date(Date.now() + ((sent.duration as number | undefined) ?? 24) * HOUR).toISOString(),
  allow_multiselect: sent.allow_multiselect ?? false,
  layout_type: sent.layout_type ?? 1,
});
