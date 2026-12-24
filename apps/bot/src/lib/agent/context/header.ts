// <zaru_context>: what ZARU's code knows about this turn (design.md §1.3): the time, the server, who asks and what they
// may do, where, what was replied to, and what the AI did here lately. It is a system block of its own, so the model
// can trust every byte of it. That only holds while nothing a member can write gets in: people are ids, and the titles
// of threads, ticket channels and join-to-create rooms are left out.
import { ChannelType, PermissionFlagsBits, type Guild, type GuildBasedChannel, type GuildMember, type GuildTextBasedChannel } from "discord.js";
import { and, eq } from "drizzle-orm";
import { PERSONAL_TOOLS, type GuildSettings } from "@knox/config";
import { tempVoiceChannels, tickets } from "@knox/db";
import { hasMinRank } from "@knox/shared";
import { logger } from "../../../logger.js";
import type { KnoxClient } from "../../../client.js";
import type { PermissionRoleRow } from "../../../types.js";
import { AGENT_LIMITS } from "../flags.js";
import { isObfuscated } from "../access-diff.js";
import { MODERATION_POWERS, askerFrom, audienceCovers, nonStaffCanView } from "../gate.js";
import { canView, channelKind } from "../resolve.js";
import { oneLine, quoted as inQuotes } from "../sanitize.js";
import type { ActionRow, AgentStore, Asker, PlanRecord, TurnEntry } from "../types.js";
import type { RerunKind } from "./content.js";
import { soon } from "./soon.js";
import { SET_LANGUAGE, languageLine } from "./language.js";

const MAX_CHANNELS = 60;
const MAX_ACTIONS = 8;
const MAX_CARDS = 4;
/** how long a card stays in the context after it was posted */
const CARDS_MINUTES = 120;
/** looked through for those of this channel: other people's reminders and notes are left out */
const ACTION_SCAN = 100;
const MAX_MENTIONS = 20;

const ENTRY_WORDS: Record<TurnEntry, string> = {
  mention: "a mention",
  zaru_word: "a message to ZARU",
  prefix: "a prefix message",
  reply: "a reply to ZARU",
  slash_zaru: "/zaru",
  slash_ask: "/ask",
  ai_channel: "the AI chat channel",
  catch_up: "a message from while ZARU was restarting",
};

/** what a button under an answer asks for, said to Claude; "asked": /ask with deep on, where no earlier answer exists */
const RERUN_WORDS: Record<RerunKind | "asked", string> = {
  again: "button: the asker pressed Try again on your earlier answer (the zaru_answer block). Answer <request> again from the start. Check facts again and drop anything you can't support. Don't mention the button or the earlier answer.",
  deep: "button: the asker pressed Think harder on your earlier answer (the zaru_answer block). Work <request> through carefully, look up or search what matters, correct the earlier answer where it was wrong, and say what is uncertain. Don't mention the button.",
  short: "button: the asker wants the zaru_answer block shorter. Give the same answer in at most 3 short lines.",
  easy: "button: the asker wants the zaru_answer block simpler. Give the same answer in plain words, without jargon, for someone new to the subject.",
  long: "button: the asker wants more detail than the zaru_answer block gives. Give the fuller answer: reasons, steps or an example, and check what you add.",
  asked: "the asker asked you to think harder: work it through carefully, look up or search what matters, and say what is uncertain.",
};

export type HeaderInput = {
  client: KnoxClient;
  channel: GuildTextBasedChannel;
  member: GuildMember;
  asker: Asker;
  entry: TurnEntry;
  /** the message the asker replied to; null when they replied to nothing */
  replied: { messageId: string; authorId: string | null } | null;
  /** the asker's words as Discord has them, for who and what they mention */
  text: string;
  /** the asker's own earlier lines in the reply chain, oldest first */
  earlier?: readonly string[];
  /** a member replies to ZARU's answer to them */
  followsUp?: boolean;
  settings: GuildSettings;
  rows: readonly PermissionRoleRow[];
  store: AgentStore;
  /** left in this server today; 0: a cap holds them back; null: the web is switched off */
  searchesLeft: number | null;
  publicReply: boolean;
  /** lines other parts of the bot add; written by code, so an id in them counts as named here */
  areaLines?: readonly string[];
  /** what a continued request goes on from (Continuation.facts); which of its ids may be used is decided there */
  facts?: readonly string[];
  rerun?: RerunKind | "asked";
  /** server lookups this answer may make, when not the usual number */
  maxReads?: number;
  now: Date;
};

/** local date and time with its offset, e.g. 2026-10-26T21:00:00+05:30 */
function isoWithOffset(d: Date): string {
  const offset = -d.getTimezoneOffset();
  const pad = (n: number) => String(Math.abs(n)).padStart(2, "0");
  const local = new Date(d.getTime() + offset * 60_000).toISOString().slice(0, 19);
  return `${local}${offset < 0 ? "-" : "+"}${pad(Math.trunc(offset / 60))}:${pad(offset % 60)}`;
}

/** a name staff gave something, as a one-line label in quotes */
const quoted = (name: string): string => inQuotes(oneLine(name, 100));

/** what kind of turn this is; staff who only get answers here are told where they can act, so nobody sends them to the staff */
function modeWords({ asker, member, channel, settings }: HeaderInput): string {
  if (asker.mode === "agent") return "staff agent";
  if (!hasMinRank(asker.rank, "mod")) return "answers only";
  const mayAct = settings.moduleFlags.admin && askerFrom(member, asker.rank, channel.id).mode === "agent";
  return `answers only (${mayAct ? 'the asker is staff: they act by starting a message with "zaru,"' : "the asker is staff, but AI actions are off for them: they use slash commands"})`;
}

/** which channels carry a name a member chose: threads and forum posts, join-to-create rooms, ticket channels */
async function memberNamedPlaces(client: KnoxClient, guildId: string, settings: GuildSettings): Promise<(channel: GuildBasedChannel) => boolean> {
  const made = new Set<string>();
  const [rooms, open] = await Promise.allSettled([
    soon(client.db.select().from(tempVoiceChannels).where(eq(tempVoiceChannels.guildId, guildId))),
    soon(client.db.select().from(tickets).where(and(eq(tickets.guildId, guildId), eq(tickets.open, true)))),
  ]);
  if (rooms.status === "fulfilled") for (const row of rooms.value) if (row.channelId) made.add(row.channelId);
  if (open.status === "fulfilled") for (const row of open.value) if (row.channelId) made.add(row.channelId);
  const roomsUnknown = rooms.status === "rejected";
  const ticketsUnknown = open.status === "rejected";
  if (roomsUnknown || ticketsUnknown) logger.debug({ guildId }, "voice rooms or tickets could not be read: their channels are left out of the AI's context by what they look like");
  const { ticketCategoryId, voiceHubChannelId } = settings.features;
  return (channel) => {
    if (channel.isThread() || made.has(channel.id) || client.tempVoices.has(channel.id) || client.tempVoiceOwners.has(channel.id)) return true;
    if (channel.type === ChannelType.GuildCategory) return false;
    if (ticketCategoryId && channel.parentId === ticketCategoryId) return true;
    if (/^(?:zaru-voice:|Ticket · )/.test("topic" in channel ? (channel.topic ?? "") : "")) return true;
    // a room nobody recorded still sits next to its hub
    const hub = voiceHubChannelId ? channel.guild.channels.cache.get(voiceHubChannelId) : undefined;
    const besideHub = !!hub && channel.type === ChannelType.GuildVoice && channel.id !== hub.id && channel.parentId === hub.parentId;
    return besideHub && (roomsUnknown || /['’]s room$/i.test(channel.name));
  };
}

const ago = (at: Date, now: Date): string => {
  const minutes = Math.max(0, Math.round((now.getTime() - at.getTime()) / 60_000));
  return minutes < 60 ? `${minutes} min ago` : `${Math.round(minutes / 60)} h ago`;
};

const CARD_STATE: Partial<Record<PlanRecord["status"], string>> = { pending: "WAITING for their tap, nothing ran yet", running: "running now", cancelled: "cancelled, nothing ran", expired: "expired, nothing ran" };

/** the asker's cards that did nothing (yet), in ids only; what a card did is in the ledger. The card's own id is what change_card takes */
function cardLine(plan: PlanRecord, id: (value: string) => string, now: Date): string {
  const steps = plan.steps.slice(0, 5).map((step) => `${step.tool}${step.prepared.targets.length ? ` on ${step.prepared.targets.slice(0, 3).map((t) => id(t.id)).join(", ")}` : ""}`);
  const more = plan.steps.length - steps.length;
  return `card ${plan.id}: ${steps.join(" + ")}${more > 0 ? ` and ${more} more` : ""} · ${ago(plan.createdAt, now)} in <#${id(plan.channelId)}> · ${CARD_STATE[plan.status]}`;
}

/** the ledger, in ids only: never a reason, a name or a text */
function actionLine(row: ActionRow, id: (value: string) => string, now: Date): string {
  const made = row.createdIds.slice(0, 3).map(id);
  const targets = row.targetIds.slice(0, 5).map(id);
  const more = row.targetIds.length - targets.length;
  const undo =
    row.undoesActionId != null
      ? `undid #${row.undoesActionId}`
      : row.undoState === "available" && (!row.undoExpiresAt || row.undoExpiresAt > now)
        ? "undo offered"
        : row.undoState === "done"
          ? "undone"
          : "no undo";
  return `#${row.id} ${row.tool}${targets.length ? ` on ${targets.join(", ")}${more > 0 ? ` and ${more} more` : ""}` : ""}${made.length ? `, made ${made.join(", ")}` : ""} for <@${id(row.requesterId)}> · ${ago(row.createdAt, now)} · ${row.status} · ${undo}`;
}

/** said next to the request, where it is kept better than among the rules of the system prompt */
const FOLLOWS_UP =
  "follow-up: the asker replies to your own earlier answer, which is in <conversation>. Say only what it doesn't say yet: leave out every fact, price, warning, step, refusal reason, offer and introduction it already gave, also in other words. If they correct you or name another model, person or time, answer anew for that one. If they did one of the steps you gave, name the steps still open";

/**
 * What stands in this channel may be told in an answer written in `where`: it is the same place, only the asker reads the
 * answer, or everyone who reads it can open that channel. `what`: ids of things there, or what was written there (gate.ts audienceCovers)
 */
export function mayName(guild: Guild, where: GuildBasedChannel, publicReply: boolean, channelId: string, what: "place" | "messages" = "place"): boolean {
  const place = guild.channels.cache.get(channelId);
  return channelId === where.id || (!!place && (!publicReply || audienceCovers(place, where, what)));
}

/** builds system[1] and returns the ids it names */
export async function buildHeader(input: HeaderInput): Promise<{ text: string; ids: string[] }> {
  const { client, channel, member, asker, rows, settings, now } = input;
  const guild = member.guild;
  const ids = new Set<string>();
  const id = (value: string): string => {
    // a ledger target may carry a prefix ("post:123")
    for (const match of value.matchAll(/(?<!\d)\d{17,20}(?!\d)/g)) ids.add(match[0]);
    return value;
  };
  const memberNamed = await memberNamedPlaces(client, guild.id, settings);

  const place = (c: GuildBasedChannel): string => (memberNamed(c) ? "(a title a member chose, not shown)" : quoted(c.name));
  const where = channel as GuildBasedChannel;
  const parent = where.isThread() ? where.parent : null;
  const category = where.isThread() ? (parent?.parent ?? null) : (where.parent ?? null);
  const nsfw = parent ? "nsfw" in parent && parent.nsfw : "nsfw" in where && where.nsfw;

  const held = guild.ownerId === member.id ? ["server owner"] : member.permissions.has(PermissionFlagsBits.Administrator) ? ["Administrator"] : MODERATION_POWERS.filter((key) => member.permissions.has(PermissionFlagsBits[key]));

  const mentions = [...new Set([...input.text.matchAll(/<(@!?|@&|#)(\d{17,20})>/g)].map((m) => `<${m[1] === "@!" ? "@" : m[1]}${m[2]}>`))].filter((m) => m !== `<@${client.user?.id}>`).slice(0, MAX_MENTIONS);
  for (const mention of mentions) id(/\d+/.exec(mention)![0]);

  const lines = [
    `now ${isoWithOffset(now)} (${Intl.DateTimeFormat().resolvedOptions().timeZone}) · UTC ${now.toISOString().slice(0, 19)}Z · ${new Intl.DateTimeFormat("en-GB", { weekday: "long" }).format(now)}`,
    `server ${quoted(guild.name)} (id ${id(guild.id)}) · ${guild.memberCount} members, bots included · owner <@${id(guild.ownerId)}>`,
    `asker <@${id(asker.userId)}> @${asker.username} · agent rank ${asker.rank} · roles ${asker.roleNames.slice(0, 8).map((name) => `"${name.replace(/"/g, "'")}"`).join(", ") || "none"} · discord: ${held.join(", ") || "no staff permissions"} · mode: ${modeWords(input)}`,
    [
      `the asker is writing in channel <#${id(where.id)}> ${place(where)}`,
      channelKind(where),
      nonStaffCanView(where, rows) ? "non-staff can read" : "staff only",
      ...(parent ? [`thread in <#${id(parent.id)}> ${place(parent)}`] : []),
      ...(category ? [`category ${quoted(category.name)}`] : []),
      ...(nsfw ? ["age-restricted"] : []),
    ].join(" · "),
    `reply: ${input.publicReply ? `everyone who can read this channel sees it${asker.mode === "answer" && settings.moduleFlags.admin ? "; /ask private:True gives an answer only the asker sees" : ""}` : "only the asker sees it"}`,
    `entry: ${ENTRY_WORDS[input.entry]}${input.replied ? ` · the asker replied to message ${id(input.replied.messageId)}${input.replied.authorId ? ` by <@${id(input.replied.authorId)}>${input.replied.authorId === client.user?.id ? " (you)" : ""}` : ""}` : ""}`,
    `mentions: ${mentions.join(", ") || "none"}`,
  ];

  if (asker.mode === "agent") {
    if (asker.rank === "mod") {
      lines.push("not for this asker: permanent roles, nicknames, role permissions, making or deleting channels and roles, server and ZARU settings. A ZARU admin can ask you for those; staff roles only the server owner can");
    }
    // what happened here, and what the asker had done elsewhere, unless this reply can be read by people who can't open that place
    const maySay = (channelId: string): boolean => mayName(guild, where, input.publicReply, channelId);
    const [recent, plans] = await Promise.all([
      soon(Promise.all([
        input.store.actions.recent(guild.id, { channelId: where.id, sinceHours: 24, limit: ACTION_SCAN }),
        input.store.actions.recent(guild.id, { requesterId: asker.userId, sinceHours: 24, limit: MAX_ACTIONS }),
      ]))
        .then((lists) => [...new Map(lists.flat().filter((row) => maySay(row.channelId) && (row.requesterId === asker.userId || !PERSONAL_TOOLS.has(row.tool))).map((row) => [row.id, row])).values()].sort((a, b) => b.id - a.id).slice(0, MAX_ACTIONS))
        .catch((err: unknown) => {
          logger.warn({ err, guildId: guild.id }, "the AI's recent actions could not be read for its context");
          return null;
        }),
      soon(input.store.plans.recent(guild.id, { requesterId: asker.userId, sinceMinutes: CARDS_MINUTES, limit: 20 })).catch((err: unknown) => {
        logger.warn({ err, guildId: guild.id }, "the asker's cards could not be read for the AI's context");
        return [];
      }),
    ]);
    const cards = plans.filter((plan) => CARD_STATE[plan.status] && maySay(plan.channelId)).slice(0, MAX_CARDS);
    if (cards.length) lines.push("the asker's recent cards that haven't run, newest first:", ...cards.map((plan) => `- ${cardLine(plan, id, now)}`));
    if (!recent) lines.push("your recent actions here or for the asker (24 h): could not be read just now");
    else if (!recent.length) lines.push("your recent actions here or for the asker (24 h): none");
    else lines.push("your recent actions here or for the asker (24 h), newest first:", ...recent.map((row) => `- ${actionLine(row, id, now)}`));
  }

  lines.push(...(input.facts ?? []), ...(input.areaLines ?? []).map(id));

  const web = input.searchesLeft === null ? "web search is off" : input.searchesLeft > 0 ? `web searches left today ${input.searchesLeft}` : "web search unavailable today";
  lines.push(`limits: ${web}${asker.mode === "answer" ? ` · server lookups left for this answer ${input.maxReads ?? AGENT_LIMITS.answer.maxReads}` : ""}`);

  if (asker.mode === "answer") {
    const all = [...guild.channels.cache.values()].filter((c) => !c.isThread() && c.type !== ChannelType.GuildCategory);
    const open: GuildBasedChannel[] = [];
    for (const c of all) {
      if (isObfuscated(c) || memberNamed(c) || !(await canView(member, c))) continue;
      // everyone who will read the answer must be able to open what it names
      if (input.publicReply && !audienceCovers(c, where)) continue;
      open.push(c);
    }
    const order = (c: GuildBasedChannel) => (c.parent && "position" in c.parent ? c.parent.position : -1);
    const at = (c: GuildBasedChannel) => ("position" in c ? c.position : 0);
    open.sort((a, b) => order(a) - order(b) || at(a) - at(b) || (a.id < b.id ? -1 : 1));
    const groups = new Map<string, string[]>();
    for (const c of open.slice(0, MAX_CHANNELS)) {
      const key = c.parent ? quoted(c.parent.name) : "no category";
      const kind = channelKind(c);
      groups.set(key, [...(groups.get(key) ?? []), `<#${id(c.id)}> ${quoted(c.name)}${kind === "text" ? "" : ` (${kind})`}`]);
    }
    lines.push(`channels ${input.publicReply ? "everyone reading this can open" : "the asker can open"}:${open.length ? "" : " none"}`);
    for (const [name, channels] of groups) lines.push(`- ${name}: ${channels.join(", ")}`);
    if (open.length > MAX_CHANNELS) lines.push(`(and ${open.length - MAX_CHANNELS} more: list_channels has them all)`);
  }
  // the same answer in other words says again what was said
  const sameAnswer = input.rerun === "short" || input.rerun === "easy" || input.rerun === "long";
  if (input.followsUp && !sameAnswer) lines.push(FOLLOWS_UP);
  // the language somebody chose for good counts, so no second line names another
  const language = input.areaLines?.some((line) => line.startsWith(SET_LANGUAGE)) ? null : languageLine(input.text, input.earlier);
  if (language) lines.push(language);
  if (input.rerun) lines.push(RERUN_WORDS[input.rerun]);

  return { text: `<zaru_context>\n${lines.join("\n")}\n</zaru_context>`, ids: [...ids] };
}
