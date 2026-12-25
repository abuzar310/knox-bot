// What /privacy shows: what ZARU reads and keeps about the person who asked, two switches, and what they deleted. Every
// line is built from the server's settings, the catalogue and the areas of the AI, so none of it is typed by hand twice.
import { ActionRowBuilder, ButtonBuilder, ButtonStyle, CheckboxGroupBuilder, LabelBuilder, ModalBuilder, StringSelectMenuBuilder, TextDisplayBuilder, type EmbedBuilder, type MessageActionRowComponentBuilder } from "discord.js";
import { aiMemories, aiTurns, highlights, memberProfiles, reminders, type KnoxDb } from "@knox/db";
import { and, count, desc, eq, isNotNull, or, sql, type SQL } from "drizzle-orm";
import type { KnoxClient } from "../../client.js";
import { knoxEmbed } from "../../interactions/embed.js";
import { logger } from "../../logger.js";
import { prefsOf, type AiPrefs } from "../ai-prefs.js";
import { aiProvider, type AiProvider } from "../ai-moderation.js";
import { agentEnabledFor, agentFlag, guildAiPolicy } from "../agent/flags.js";
import { oneLine } from "../agent/sanitize.js";
import { onlyLabel } from "../agent/store-db.js";
import { BOXES, CATALOG, KEPT_LINES, STAYS, type BoxId } from "./catalog.js";
import type { BoxResult, PersonalAreas } from "./delete.js";
import { privacyId } from "./ids.js";

export type View = { embeds: EmbedBuilder[]; components: ActionRowBuilder<MessageActionRowComponentBuilder>[]; content: string; allowedMentions: { parse: [] } };

const view = (title: string, lines: readonly string[], rows: MessageActionRowComponentBuilder[][] = []): View => ({
  content: "",
  embeds: [knoxEmbed().setTitle(title.slice(0, 256)).setDescription(lines.join("\n").slice(0, 4_096))],
  components: rows.filter((row) => row.length).map((row) => new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(row)),
  allowedMentions: { parse: [] },
});
const button = (id: string, label: string, style: ButtonStyle = ButtonStyle.Secondary): ButtonBuilder => new ButtonBuilder().setCustomId(id).setLabel(label.slice(0, 80)).setStyle(style);

export const serverName = (client: KnoxClient, guildId: string): string => {
  const guild = client.guilds.cache.get(guildId);
  return guild?.name ? oneLine(guild.name, 100) : `a server ZARU has left (${guildId})`;
};
const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;

// ───────────────────────────────────────────────────────────── the panel

const COMPANIES: Record<NonNullable<AiProvider>, string> = { anthropic: "Anthropic (Claude)", openai: "OpenAI", gemini: "Google (Gemini)" };

/** what ZARU reads here, as things are set now */
async function readLines(client: KnoxClient, guildId: string): Promise<string[]> {
  const guild = client.guilds.cache.get(guildId);
  const provider = aiProvider();
  if (!guild) return ["Nothing any more: it isn't in that server."];
  if (!provider) return ["Nothing for an AI: none is set up."];
  const { settings } = await client.guildConfig.get(guildId);
  const lines: string[] = [];
  // with AI_AGENT=off nobody reads the server's AI settings, and they mean nothing
  const { peekGovernance, loadGovernance } = agentFlag() === "off" ? { peekGovernance: null, loadGovernance: null } : await import("../agent/governance/policy-cache.js");
  const policy = loadGovernance ? (peekGovernance(client, guildId) ?? (await loadGovernance(client, guildId)))?.policy : undefined;
  const mode = policy?.mode;
  if (mode === "off") lines.push("This server keeps ZARU's AI off, so nobody can ask it anything here.");
  else {
    if (mode === "staff") lines.push("This server keeps ZARU's AI for its staff.");
    lines.push(`When you ask it something: your message with its pictures and files, the message you reply to and the ones before it, and up to 10 recent messages of that channel. This goes to ${COMPANIES[provider]}, the AI company, to write the answer.`);
    const { aiChatChannelId } = settings.features;
    const { onList } = await import("../agent/governance/policy-cache.js");
    if (aiChatChannelId && settings.moduleFlags.community && mode !== "staff" && !onList(policy?.aiFreeChannelIds ?? [], guild, aiChatChannelId)) lines.push(`In <#${aiChatChannelId}> ZARU answers every message, so each one is read this way.`);
    if (agentEnabledFor("agent") && guildAiPolicy(guild).agent && mode !== "answers") lines.push("When staff ask it to look something up: messages those staff can read.");
  }
  if (settings.moderation.aiModeration && settings.moduleFlags.moderation) lines.push(`New messages are also checked automatically by ${COMPANIES[provider]}, to find abuse.`);
  return lines;
}

/** how much there is of what they can delete; a part that can't be read says so and hides nothing else */
async function countLines(db: KnoxDb, guildId: string, userId: string, areas: PersonalAreas): Promise<string[]> {
  const of = (table: { guildId: unknown; userId: unknown }): SQL => and(eq(table.guildId as typeof aiTurns.guildId, guildId), eq(table.userId as typeof aiTurns.userId, userId))!;
  const [notes, questions, waiting, words, profile] = await Promise.all([
    db.$count(aiMemories, and(eq(aiMemories.guildId, guildId), eq(aiMemories.scope, "self"), eq(aiMemories.subjectId, userId))),
    db.select({ n: count() }).from(aiTurns).where(and(of(aiTurns), or(sql`${aiTurns.question} <> ${onlyLabel}`, sql`coalesce(${aiTurns.answer}, '') <> ''`))),
    db.$count(reminders, of(reminders)),
    db.$count(highlights, of(highlights)),
    db.select({ birthday: memberProfiles.birthdayMonth, afk: memberProfiles.afkReason }).from(memberProfiles).where(and(of(memberProfiles), or(isNotNull(memberProfiles.birthdayMonth), isNotNull(memberProfiles.afkReason)))),
  ]);
  const own = [
    plural(notes, "note"),
    plural(questions[0]?.n ?? 0, "question"),
    plural(waiting, "reminder"),
    plural(words, "highlight word"),
    ...(profile[0]?.birthday ? ["a birthday"] : []),
    ...(profile[0]?.afk ? ["an AFK note"] : []),
  ].join(", ");
  const more: string[] = [];
  try {
    for (const { name, personal } of await areas()) {
      const lines = await personal.lines(db, guildId, userId).catch((err: unknown) => {
        logger.warn({ err, guildId, area: name }, "a part of what is kept about a member could not be read");
        return ["Something more that I can't read right now"];
      });
      more.push(...lines);
    }
  } catch (err) {
    logger.warn({ err, guildId }, "what the AI keeps about a member could not be read");
    more.push("What the AI's newer parts keep: I can't read that right now");
  }
  return [own, ...more];
}

const bullets = (lines: readonly string[]): string[] => lines.map((line) => `• ${line}`);

const switchButton = (guildId: string, which: "memory" | "readable", { memory, readable }: AiPrefs): ButtonBuilder => {
  const on = which === "memory" ? memory : readable;
  // the id carries what a press asks for: the other state
  return button(privacyId(which, guildId, !on), `${which === "memory" ? "Remember things about me" : "Other people's answers may use my messages"}: ${on ? "on" : "off"}`, on ? ButtonStyle.Success : ButtonStyle.Secondary);
};

/** one server's panel. switches: only in that server itself */
export async function panel(client: KnoxClient, input: { guildId: string; userId: string; areas: PersonalAreas; switches: boolean; note?: string }): Promise<View> {
  const { guildId, userId, areas, switches, note } = input;
  const [reads, counts, prefs] = await Promise.all([readLines(client, guildId), countLines(client.db, guildId, userId, areas), switches ? prefsOf(client.db, guildId, userId, { fresh: true }) : null]);
  const lines = [
    ...(note ? [note, ""] : []),
    "**What ZARU reads**",
    ...bullets(reads),
    "",
    "**What it keeps**",
    ...bullets(KEPT_LINES),
    "",
    "**Right now**",
    ...bullets(counts),
    "",
    "Staff can keep moderation cases; an admin answers questions about them. Messages ZARU has already posted stay in the channel; ask staff to remove one.",
    ...(prefs ? ["", "-# The second switch below counts in answers. Requests by staff, AutoMod and the AI spam check still read your messages."] : ["", "-# The switches for what ZARU remembers and reads are in the server itself: use `/privacy` there."]),
  ];
  return view(`ZARU and your data in ${serverName(client, guildId)}`, lines, [
    [button(privacyId("notes", guildId), "What it remembers"), button(privacyId("delete", guildId), "Delete my data…", ButtonStyle.Danger)],
    prefs ? [switchButton(guildId, "memory", prefs), switchButton(guildId, "readable", prefs)] : [],
  ]);
}

// ───────────────────────────────────────────────────────────── a DM: which server

const PAGE = 25;

/** every server ZARU has something about this person in, whatever they are in it. Not whoever only entered a giveaway: those are lists inside a row */
async function serversOf(db: KnoxDb, userId: string): Promise<string[]> {
  const tables = Object.entries(CATALOG).filter(([name, { people }]) => name !== "guilds" && people.length > 0);
  const parts = tables.map(([name, { people }]) => sql`select guild_id from ${sql.identifier(name)} where ${sql.join(people.filter((column) => column !== "entries").map((column) => sql`${sql.identifier(column)} = ${userId}`), sql` or `)}`);
  const rows = await db.execute<{ guild_id: string | null }>(sql.join(parts, sql` union `));
  return [...rows].flatMap((row) => row.guild_id ?? []);
}

/** the other servers whose backups or records of deletes name them: that stands inside the data, so the areas of the AI look. One that can't be read is in the menu too */
async function backupsNaming(db: KnoxDb, userId: string, known: readonly string[], areas: PersonalAreas): Promise<string[]> {
  const rows = await db.execute<{ guild_id: string }>(sql`select guild_id from ai_backups union select guild_id from ai_actions where snapshot is not null`);
  const found: string[] = [];
  for (const { guild_id: guildId } of rows) {
    if (known.includes(guildId)) continue;
    try {
      const lines = await Promise.all((await areas()).map(({ personal }) => personal.lines(db, guildId, userId)));
      if (!lines.flat().length) continue;
    } catch (err) {
      logger.warn({ err, guildId }, "what the AI keeps about a member could not be read");
    }
    found.push(guildId);
  }
  return found;
}

/** which server, before anything can be read or deleted; with one server that is the answer already */
export async function serverMenu(client: KnoxClient, userId: string, areas: PersonalAreas): Promise<View | { only: string }> {
  const known = await serversOf(client.db, userId);
  const ids = [...known, ...(await backupsNaming(client.db, userId, known, areas))];
  if (!ids.length) return view("ZARU and your data", ["ZARU has nothing stored about you."]);
  if (ids.length === 1) return { only: ids[0]! };
  const named = ids.map((id) => ({ id, name: serverName(client, id) })).sort((a, b) => a.name.localeCompare(b.name));
  // five menus is what one message holds
  const pages = Array.from({ length: Math.min(5, Math.ceil(named.length / PAGE)) }, (_, i) => named.slice(i * PAGE, (i + 1) * PAGE));
  return view(
    "Which server?",
    ["ZARU keeps something about you in these servers. What you see and delete next is about the one you pick."],
    pages.map((page, i) => [new StringSelectMenuBuilder().setCustomId(privacyId("server", String(i === 0 ? 0 : page[0]!.id))).setPlaceholder(pages.length > 1 ? `Servers ${i * PAGE + 1} to ${i * PAGE + page.length}` : "Pick a server").setOptions(page.map(({ id, name }) => ({ label: name.slice(0, 100), value: id })))]),
  );
}

// ───────────────────────────────────────────────────────────── notes

/** what a menu holds; a person has 30 notes at most, and the rest shows once some are gone */
const NOTES_SHOWN = 25;

export async function notesView(client: KnoxClient, guildId: string, userId: string, note?: string): Promise<View> {
  const rows = await client.db
    .select({ id: aiMemories.id, text: aiMemories.text })
    .from(aiMemories)
    .where(and(eq(aiMemories.guildId, guildId), eq(aiMemories.scope, "self"), eq(aiMemories.subjectId, userId)))
    .orderBy(desc(aiMemories.id));
  const shown = rows.slice(0, NOTES_SHOWN);
  const lines = rows.length
    ? [`${plural(rows.length, "note")}. ZARU uses them only when it answers you. An answer in a channel can be read by everyone there.`, "", ...shown.map((row) => `**#${row.id}** ${oneLine(row.text, 100)}`), ...(rows.length > shown.length ? [`-# and ${rows.length - shown.length} older`] : [])]
    : ["ZARU remembers nothing about you here. It keeps a note only when you ask it to."];
  return view(`What ZARU remembers about you in ${serverName(client, guildId)}`, [...(note ? [note, ""] : []), ...lines], [
    shown.length ? [new StringSelectMenuBuilder().setCustomId(privacyId("one", guildId)).setPlaceholder("Forget one…").setOptions(shown.map((row) => ({ label: `#${row.id} ${oneLine(row.text, 80)}`.slice(0, 100), value: String(row.id) })))] : [],
    [...(rows.length ? [button(privacyId("all", guildId), "Forget all", ButtonStyle.Danger)] : []), button(privacyId("home", guildId), "Back")],
  ]);
}

export function askForgetAll(client: KnoxClient, guildId: string): View {
  const name = serverName(client, guildId);
  return view("Forget all?", [`ZARU forgets every note about you in **${name}**. There is no Undo.`], [[button(privacyId("allyes", guildId), `Yes, forget all in ${name}`, ButtonStyle.Danger), button(privacyId("notes", guildId), "Keep them")]]);
}

// ───────────────────────────────────────────────────────────── the form, and what it did

export const BOXES_FIELD = "boxes";
const TITLE_MAX = 45;

/** it names the server twice, because a title is short. Ticking and sending is the confirmation */
export function deleteForm(client: KnoxClient, guildId: string): ModalBuilder {
  const name = serverName(client, guildId);
  const ticks = new CheckboxGroupBuilder()
    .setCustomId(BOXES_FIELD)
    .setRequired(true)
    .setMinValues(1)
    .setMaxValues(BOXES.length)
    .setOptions(BOXES.map(({ id, label, hint }) => ({ label, description: hint, value: id })));
  return new ModalBuilder()
    .setCustomId(privacyId("erase", guildId))
    .setTitle(`Delete my data in ${name}`.slice(0, TITLE_MAX))
    .addTextDisplayComponents(new TextDisplayBuilder().setContent(`This deletes your data in **${name}** only. There is no Undo.`))
    .addLabelComponents(new LabelBuilder().setLabel("What should go?").setCheckboxGroupComponent(ticks));
}

const labelOf = (box: BoxId): string => BOXES.find((one) => one.id === box)!.label;

/** what went, what didn't work, and what stays with its reason */
export function resultView(client: KnoxClient, guildId: string, results: readonly BoxResult[]): View {
  const done = results.map((one) => (one.ok ? `✅ ${labelOf(one.box)}: ${one.count ? `${plural(one.count, "entry", "entries")} deleted` : "there was nothing"}` : `❌ ${labelOf(one.box)}: that didn't work, so nothing of it was deleted. Try again in a minute.`));
  const asked = results.some((one) => one.ok && one.box === "questions");
  return view(`Your data in ${serverName(client, guildId)}`, [
    ...done,
    ...(asked ? ["-# An answer that is being written right now isn't included, and your limits for today stay as they are. A card that still waits for an OK keeps its words."] : []),
    "",
    "**What stays**",
    ...bullets(Object.values(STAYS).map(({ what, why }) => `${what}: ${why}`)),
    "",
    "Messages ZARU has already posted stay in their channels.",
  ]);
}
