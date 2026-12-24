// What staff see of the knowledge base: the list of saved answers, and the questions members asked (design-wave2.md §7.4).
import { ActionRowBuilder, ButtonBuilder, ButtonStyle, type EmbedBuilder, type Guild, type GuildMember } from "discord.js";
import type { KnoxClient } from "../../../client.js";
import { knoxEmbed } from "../../../interactions/embed.js";
import type { TurnEnd } from "../areas/types.js";
import { nonStaffCanView } from "../gate.js";
import { canRead } from "../resolve.js";
import { cut, label } from "../sanitize.js";
import { NO_PINGS, cardColor } from "../ui/cards.js";
import { fold } from "./fold.js";
import { KB_PREFIX } from "./run.js";
import { dropNotes, kbRuntime, notesOf } from "./runtime.js";
import { linkTo, plainPlaces, titleOf } from "./search.js";
import type { KbQuestion } from "./types.js";

/** so much of the words two questions share, and they are the same one */
const SAME = 0.5;

/**
 * The same question in several people's words, the most asked first, each group newest first. The short English gist lets
 * Hinglish and English versions meet; without one the question's own words count
 */
export function groupQuestions(questions: readonly KbQuestion[]): KbQuestion[][] {
  const groups: Array<{ words: ReadonlySet<string>; all: KbQuestion[] }> = [];
  for (const question of questions) {
    const words = new Set(fold(question.gist || (question.question ?? "")));
    const near = groups.find((group) => {
      const shared = [...words].filter((word) => group.words.has(word)).length;
      return shared > 0 && shared / (words.size + group.words.size - shared) >= SAME;
    });
    if (near) near.all.push(question);
    else groups.push({ words, all: [question] });
  }
  return groups.map(({ all }) => all).sort((a, b) => b.length - a.length);
}

/** lookups that say nothing about whether the question was answered; any other tool may have answered it */
const NO_ANSWER_IN = new Set(["server_faq", "staff_list", "contact_staff"]);

/** the answer to a member's question stands, and the server's knowledge had nothing about it: staff can see that later */
export async function keepGap(turn: TurnEnd, messageIds: readonly string[]): Promise<void> {
  const { turnId, guild, channel, question, result } = turn;
  const { gap, contact } = notesOf(turnId);
  dropNotes(turnId);
  const kb = kbRuntime();
  if (!kb || gap === undefined || turn.mode !== "answer" || turn.isPrivate || turn.held || turn.rerun || result.status !== "answered") return;
  if (!contact && !result.toolsUsed.every((tool) => NO_ANSWER_IN.has(tool))) return;
  if (!nonStaffCanView(channel, turn.rows)) return;
  await kb.store.questions.note({
    guildId: guild.id,
    channelId: question?.channelId ?? channel.id,
    // after a slash command there is no message its asker could delete, so neither their words nor their name are kept
    messageId: question?.id ?? null,
    userId: question ? turn.member.id : null,
    turnId,
    question: question ? turn.text : null,
    gist: gap,
    outcome: "unanswered",
    posted: true,
    replyMessageId: messageIds[0] ?? null,
  });
}

// ───────────────────────────────────────────────────────────── /kb list

const PER_PAGE = 10;

/** one page of the saved answers, for an admin's private reply */
export async function listPage(guild: Guild, member: GuildMember, search: string, page: number): Promise<{ content: string; embeds: EmbedBuilder[]; allowedMentions: typeof NO_PINGS }> {
  const { store } = kbRuntime()!;
  const { rows, total } = await store.list(guild.id, { words: fold(plainPlaces(guild, search)), page, perPage: PER_PAGE });
  if (!rows.length) return { content: total ? `There are only ${Math.ceil(total / PER_PAGE)} pages.` : search ? "No saved answer has those words." : "Nothing is saved yet. Start with `/kb add`.", embeds: [], allowedMentions: NO_PINGS };
  const lines: string[] = [];
  for (const entry of rows) {
    const source = entry.sourceChannelId ? guild.channels.cache.get(entry.sourceChannelId) : undefined;
    const open = source && entry.sourceMessageId && (await canRead(member, source));
    const facts = [
      entry.audience === "public" ? "members" : "staff only",
      entry.validUntil && `${entry.validUntil.getTime() <= Date.now() ? "ended" : "ends"} <t:${Math.floor(entry.validUntil.getTime() / 1000)}:R>`,
      `used ${entry.uses}×`,
      (entry.helped || entry.notHelped) && `helped ${entry.helped}, not ${entry.notHelped}`,
      open && `[from here](${linkTo(guild.id, source.id, entry.sourceMessageId!)})`,
      entry.sourceChangedAt && "its message was changed or deleted since",
    ];
    lines.push(`**#${entry.id}** ${label(titleOf(entry), 100)}\n-# ${facts.filter(Boolean).join(" · ")}`);
  }
  const embed = knoxEmbed(await cardColor(guild.client as unknown as KnoxClient, guild.id))
    .setTitle(`Saved answers (${total})`)
    .setDescription(cut(lines.join("\n"), 4_096))
    .setFooter({ text: `Page ${page} of ${Math.ceil(total / PER_PAGE)}` });
  return { content: "", embeds: [embed], allowedMentions: NO_PINGS };
}

// ───────────────────────────────────────────────────────────── /kb report

const DAYS = 7;
const WOULD_MAX = 10;
const GAPS_MAX = 5;
/** posts that were archived aren't in the cache: so many are looked up, the newest first */
const LOOKUPS_MAX = 50;

/** the last week for one admin: only questions from channels they can open themselves */
export async function reportFor(guild: Guild, member: GuildMember): Promise<{ content: string; embeds: EmbedBuilder[]; components: ActionRowBuilder<ButtonBuilder>[]; allowedMentions: typeof NO_PINGS }> {
  const { store } = kbRuntime()!;
  const opens = new Map<string, boolean>();
  let lookups = 0;
  const mayOpen = async (id: string): Promise<boolean> => {
    if (!opens.has(id)) {
      const channel = guild.channels.cache.get(id) ?? (lookups++ < LOOKUPS_MAX ? await guild.channels.fetch(id).catch(() => null) : null);
      opens.set(id, !!channel && (await canRead(member, channel)));
    }
    return opens.get(id)!;
  };
  const mine: KbQuestion[] = [];
  for (const question of await store.questions.since(guild.id, DAYS)) if (await mayOpen(question.channelId)) mine.push(question);

  const asked = (question: KbQuestion): string => label(question.question || question.gist || "(no words kept)", 150);
  const link = (question: KbQuestion, text: string): string => (question.messageId ? `[${text}](${linkTo(guild.id, question.channelId, question.messageId)})` : `in <#${question.channelId}>`);
  const would = mine.filter((one) => !one.posted && (one.outcome === "answered" || one.outcome === "quoted"));
  const wouldLines = await Promise.all(
    would.slice(0, WOULD_MAX).map(async (one) => {
      const entry = one.entryIds[0] === undefined ? null : await store.get(guild.id, one.entryIds[0]);
      return `• ${asked(one)} · ${link(one, "message")}\n-# with ${entry ? `#${entry.id} ${label(titleOf(entry), 80)}` : "an answer that is gone"}`;
    }),
  );
  const gaps = groupQuestions(mine.filter((one) => one.outcome === "unanswered" && one.closedByEntry === null));
  const shown = gaps.slice(0, GAPS_MAX);
  const gapLines = shown.map((group, i) => `**${i + 1}.** ${asked(group[0]!)}${group.length > 1 ? ` (${group.length}×)` : ""} · ${link(group[0]!, "message")}${group.some((one) => one.staffReplyId) ? " · staff answered" : ""}`);
  const posted = mine.filter((one) => one.posted && (one.outcome === "answered" || one.outcome === "quoted"));
  const more = (n: number): string[] => (n > 0 ? [`-# and ${n} more`] : []);

  const embed = knoxEmbed(await cardColor(guild.client as unknown as KnoxClient, guild.id)).setTitle("Help desk, last 7 days");
  const facts = [`${posted.length} answered`, `${posted.filter((one) => one.helped).length} marked solved`, `${mine.filter((one) => one.outcome === "to_staff" && one.posted).length} for staff`];
  const parts = [
    `-# ${facts.join(" · ")}`,
    ...(would.length ? ["**I would have answered these**", ...wouldLines, ...more(would.length - WOULD_MAX)] : []),
    ...(gaps.length ? ["**I had no answer for these**", ...gapLines, ...more(gaps.length - GAPS_MAX)] : []),
    ...(would.length || gaps.length ? [] : ["No open questions."]),
  ];
  const buttons = shown.map((group, i) => {
    // a staff member's reply is the best start for the answer, the member's question is the title
    const from = group.find((one) => one.staffReplyId) ?? group[0]!;
    return new ButtonBuilder().setCustomId(`${KB_PREFIX}fill:${from.staffReplyId ? `m${from.channelId}-${from.staffReplyId}-${from.id}` : `q${from.id}`}`).setLabel(`Answer ${i + 1}`).setStyle(ButtonStyle.Secondary);
  });
  return {
    content: "",
    embeds: [embed.setDescription(cut(parts.join("\n"), 4_096))],
    components: buttons.length ? [new ActionRowBuilder<ButtonBuilder>().addComponents(buttons)] : [],
    allowedMentions: NO_PINGS,
  };
}
