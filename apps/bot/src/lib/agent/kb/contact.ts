// From an answer to a person (knowledge.md §6). ZARU only puts a button there: the member reads the form with their own
// words in it, changes them and sends it, so nothing ever reaches staff in somebody's name without them. Why somebody
// can't send one right now is told to them alone, never to Claude or in a public answer. No Claude here, so it works
// also when the AI rests or its money is used up.
import { ActionRowBuilder, EmbedBuilder, LabelBuilder, MessageFlags, ModalBuilder, StringSelectMenuBuilder, TextInputBuilder, TextInputStyle, type ButtonBuilder, type ButtonInteraction, type Guild, type ModalSubmitInteraction, type User } from "discord.js";
import type { GuildSettings, KbTopic } from "@knox/config";
import type { KnoxClient } from "../../../client.js";
import { knoxEmbed } from "../../../interactions/embed.js";
import { logger } from "../../../logger.js";
import { modmailAccepts, openModmail, openThreadFor, rememberChoice } from "../../../modules/community/lib/modmail.js";
import { openTicket, ticketLimitBlock, ticketStaffRoles, type TicketAudience } from "../../../modules/community/lib/ticket-open.js";
import { moduleOffMessage } from "../../../permissions/resolve.js";
import type { FinishExtras, TurnEnd, TurnStart } from "../areas/types.js";
import { soon } from "../context/soon.js";
import { withoutLabel } from "../entry.js";
import { agentRuntime } from "../runtime.js";
import { cut } from "../sanitize.js";
import { NO_PINGS, rowsOf, ticketButton } from "../ui/cards.js";
import { KB_PREFIX, withTyped } from "./run.js";
import { kbRuntime, notesOf, type ContactAbout } from "./runtime.js";
import { linkTo } from "./search.js";
import { A_PERSON } from "./topics.js";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const BETWEEN_MS = 30 * MINUTE;
const PER_DAY = 3;
const WORDS_MAX = 500;
const WORDS_MIN = 5;
const ANSWER_MAX = 900;
const FILL_MS = 1_500;

export type Route = "ticket" | "modmail";

/** how members reach staff here: a ticket, else modmail, else null */
export async function routeOf(client: KnoxClient, guild: Guild, settings: GuildSettings, user: User): Promise<Route | null> {
  if (!settings.moduleFlags.community) return null;
  if (settings.features.ticketCategoryId) return "ticket";
  return (await modmailAccepts(client, guild, user)) ? "modmail" : null;
}

// ───────────────────────────────────────────────────────────── the button

const ABOUT: ReadonlySet<string> = new Set<ContactAbout>(["question", "appeal", "report", "about_staff", "server_problem"]);

/** ref: a turn's id, q-<question id>, or p-<key> for words that are only in memory */
export const staffRow = (ref: string, about: ContactAbout): ActionRowBuilder<ButtonBuilder>[] => rowsOf([ticketButton(`${KB_PREFIX}staff:${ref}:${about}`)]);

/** [Talk to staff] under an answer that said so */
export function underAnswer(turn: TurnEnd): FinishExtras | null {
  const { contact } = notesOf(turn.turnId);
  const { features, moduleFlags } = turn.settings;
  // turn.ts still puts the ticket panel's own button under an answer that used staff_list; once it doesn't, this one goes there too
  const hasOne = turn.result.toolsUsed.includes("staff_list") && !!features.ticketCategoryId && moduleFlags.community;
  return turn.mode === "answer" && contact && !hasOne ? { rows: staffRow(turn.turnId, contact) } : null;
}

type Words = { guildId: string; userId: string; text: string; channelId: string; messageId: string | null; at: number };
const KEEP_MS = 15 * MINUTE;
const kept = new Map<string, Words>();
let keys = 0;

/** words that are stored nowhere, for the form behind a button; after 15 minutes or a restart it opens empty */
export function keepWords(words: Omit<Words, "at">, now = Date.now()): string {
  for (const [key, { at }] of kept) if (now - at >= KEEP_MS) kept.delete(key);
  const key = `${now.toString(36)}${(++keys).toString(36)}`;
  kept.set(key, { ...words, at: now });
  return `p-${key}`;
}

// ───────────────────────────────────────────────────────────── what always goes to a person

export const aboutOf = (topic: KbTopic): ContactAbout => (topic.route === "admins" ? "server_problem" : topic.name === "Appeals" ? "appeal" : topic.name === "Reports" ? "report" : "question");

export const topicLine = (topic: KbTopic): string =>
  topic === A_PERSON ? "Staff can help with that. They see it only when you send it." : `Staff handle ${topic.name.toLowerCase()} themselves, so I won't answer this one. They see it only when you send it.`;

/** who got such a line lately: one in half an hour is enough for a message */
const lines = new Map<string, number>();
export function hadLine(guildId: string, userId: string, now = Date.now()): boolean {
  for (const [key, at] of lines) if (now - at >= BETWEEN_MS) lines.delete(key);
  return lines.has(`${guildId}:${userId}`);
}
export function mayHaveLine(guildId: string, userId: string, now = Date.now()): boolean {
  if (hadLine(guildId, userId, now)) return false;
  lines.set(`${guildId}:${userId}`, now);
  return true;
}
/** it could not be posted after all */
export const forgetLine = (guildId: string, userId: string): void => void lines.delete(`${guildId}:${userId}`);

/** such a request to ZARU itself gets the button at once, with no AI and no money. null: there is no way to staff here, so Claude names them */
export async function lineFor(turn: TurnStart, topic: KbTopic): Promise<{ say: string; rows: ActionRowBuilder<ButtonBuilder>[] } | null> {
  const { client, guild, member, settings, text, source } = turn;
  if (!(await routeOf(client, guild, settings, member.user))) return null;
  // a slash command has to be answered every time; a message goes on to Claude when it just had its line
  const typed = source.kind === "message" ? source.message : null;
  if (typed && !mayHaveLine(guild.id, member.id)) return null;
  const ref = keepWords({ guildId: guild.id, userId: member.id, text, channelId: turn.channel.id, messageId: typed?.id ?? null });
  return { say: topicLine(topic), rows: staffRow(ref, aboutOf(topic)) };
}

// ───────────────────────────────────────────────────────────── limits

/** when each person's requests went out; one that is being sent counts already */
const sent = new Map<string, number[]>();
const lately = (key: string, now: number): number[] => (sent.get(key) ?? []).filter((at) => now - at < DAY);

/** why this person can't send one now, or null */
async function blockOf(client: KnoxClient, guild: Guild, user: User, route: Route, now = Date.now()): Promise<string | null> {
  if (route === "ticket") {
    const open = await ticketLimitBlock(client, guild.id, user.id);
    if (open) return open;
  } else if (openThreadFor(client, guild.id, user.id)) return "You already have one open. Reply to ZARU's DM and staff will see it.";
  const times = lately(`${guild.id}:${user.id}`, now);
  const last = times.at(-1);
  if (last !== undefined && now - last < BETWEEN_MS) return `You just sent one. You can send another <t:${Math.ceil((last + BETWEEN_MS) / 1000)}:R>.`;
  if (times.length >= PER_DAY) return `That's ${PER_DAY} in a day. You can send another <t:${Math.ceil((times[0]! + DAY) / 1000)}:R>.`;
  return null;
}

export function resetContactForTests(): void {
  kept.clear();
  lines.clear();
  sent.clear();
}

// ───────────────────────────────────────────────────────────── the form

type Asked = { text: string; channelId: string; messageId: string | null; answer: string | null; questionId: number | null };

/** what the button is about, for the person who asked it; null for anyone else, and when it is gone */
async function askedBy(guildId: string, userId: string, ref: string): Promise<Asked | null> {
  if (ref.startsWith("p-")) {
    const words = kept.get(ref.slice(2));
    return words && words.guildId === guildId && words.userId === userId && Date.now() - words.at < KEEP_MS ? { ...words, answer: null, questionId: null } : null;
  }
  if (ref.startsWith("q-")) {
    const question = await kbRuntime()?.store.questions.get(guildId, Number(ref.slice(2)));
    if (!question || question.userId !== userId) return null;
    const turn = question.turnId ? await agentRuntime()?.store.turns.get(guildId, question.turnId) : null;
    return { text: question.question ?? "", channelId: question.channelId, messageId: question.messageId, answer: turn && !turn.sensitive ? (turn.answer ?? null) : null, questionId: question.id };
  }
  const turn = await agentRuntime()?.store.turns.get(guildId, ref);
  if (!turn || turn.userId !== userId) return null;
  return { text: withoutLabel(turn.question), channelId: turn.channelId, messageId: null, answer: turn.sensitive ? null : (turn.answer ?? null), questionId: null };
}

const mayChooseAdmins = (guild: Guild, route: Route, rows: Parameters<typeof ticketStaffRoles>[1]): boolean => route === "ticket" && ticketStaffRoles("admins", rows, guild).length > 0;

function contactForm(ref: string, about: ContactAbout, text: string, admins: boolean): ModalBuilder {
  const words = new TextInputBuilder().setCustomId("words").setStyle(TextInputStyle.Paragraph).setMinLength(WORDS_MIN).setMaxLength(WORDS_MAX).setRequired(true);
  if (text.length >= WORDS_MIN) words.setValue(cut(text, WORDS_MAX));
  const label = new LabelBuilder().setLabel("What do you need help with?").setTextInputComponent(words);
  const form = new ModalBuilder().setCustomId(`${KB_PREFIX}send:${ref}:${about}`).setTitle("Talk to staff");
  if (!admins) return form.addLabelComponents(label.setDescription("All staff see this. For a complaint about one of them, message an admin or the server owner."));
  const first = about === "about_staff" || about === "server_problem";
  const who = new StringSelectMenuBuilder().setCustomId("who").addOptions(
    { label: "Staff", value: "staff", default: !first },
    { label: "Admins only", description: "For example about a moderator", value: "admins", default: first },
  );
  return form.addLabelComponents(label, new LabelBuilder().setLabel("Who should see it?").setStringSelectMenuComponent(who));
}

const NO_WAY = "There is no ticket or modmail here right now. Message a mod instead.";

/** [Talk to staff]. A form has to be the first answer, within three seconds: what can't be read in time is checked when it is sent */
export async function openContact(press: ButtonInteraction<"cached">, client: KnoxClient, ref: string, about: string): Promise<void> {
  const { guild, user } = press;
  const refuse = async (line: string): Promise<void> => void (await press.reply({ content: line, flags: MessageFlags.Ephemeral, allowedMentions: NO_PINGS }));
  const { settings, permissionRows } = await client.guildConfig.get(guild.id);
  if (!settings.moduleFlags.community) return refuse(moduleOffMessage(settings, "community"));
  const late = (what: string) => (err: unknown): undefined => void logger.warn({ err, guildId: guild.id, what }, "a staff form opens without something that could not be read in time");
  const read = async () => {
    const route = await routeOf(client, guild, settings, user);
    const [block, asked] = await Promise.all([route ? blockOf(client, guild, user, route) : null, askedBy(guild.id, user.id, ref).catch(late("the question"))]);
    return { route, block, asked };
  };
  const known = await soon(read(), FILL_MS).catch(late("the way to staff"));
  if (known && !known.route) return refuse(NO_WAY);
  if (known?.block) return refuse(known.block);
  const route = known?.route ?? (settings.features.ticketCategoryId ? "ticket" : "modmail");
  await press.showModal(contactForm(ref, ABOUT.has(about) ? (about as ContactAbout) : "question", known?.asked?.text ?? "", mayChooseAdmins(guild, route, permissionRows)));
}

/** where it was asked, and what ZARU said: only as embed text, so nothing in it can ping */
function contextOf(guild: Guild, asked: Asked | null, color: string): EmbedBuilder[] {
  if (!asked) return [];
  const where = `Asked in <#${asked.channelId}>${asked.messageId ? ` ([message](${linkTo(guild.id, asked.channelId, asked.messageId)}))` : ""}`;
  const embed = knoxEmbed(color).setDescription(where);
  return [asked.answer ? embed.addFields({ name: "What ZARU answered", value: cut(asked.answer, ANSWER_MAX) }) : embed];
}

async function sendTicket(client: KnoxClient, guild: Guild, user: User, text: string, audience: TicketAudience, extra: EmbedBuilder[]): Promise<{ line: string; ref: string | null }> {
  const opened = await openTicket(client, guild, user, { topic: null, reason: text, audience, extra });
  return opened.ok ? { line: `Sent. ${audience === "admins" ? "Only admins can" : "Staff can"} see it, here: <#${opened.channelId}>`, ref: opened.channelId } : { line: opened.message, ref: null };
}

async function sendModmail(client: KnoxClient, guild: Guild, user: User, text: string, extra: EmbedBuilder[]): Promise<{ line: string; ref: string | null }> {
  const opened = await openModmail(client, guild, user, "with the button under an answer of ZARU's");
  if (!opened) return { line: "I couldn't reach the staff just now. Try again in a few minutes, or message a mod.", ref: null };
  rememberChoice(client, user.id, guild.id);
  try {
    await opened.thread.send({ embeds: [new EmbedBuilder().setTitle("Sent with [Talk to staff]").setDescription(text), ...extra], allowedMentions: NO_PINGS });
  } catch (err) {
    // the thread stands, so another try with the button would only hear that one is open
    logger.warn({ err, guildId: guild.id }, "a modmail thread was opened, but the member's words could not be put in it");
    return { line: "Staff know that you need help, but your text didn't get through. Send it to me as a DM and they will see it.", ref: opened.thread.id };
  }
  const reached = await user.send({ content: `Your message reached **${guild.name}** staff:\n>>> ${cut(text, 1_500)}`, allowedMentions: NO_PINGS }).then(
    () => true,
    () => false,
  );
  if (!reached) await opened.thread.send({ content: "Their DMs are closed, so an answer from here can't reach them right now.", allowedMentions: NO_PINGS }).catch(() => undefined);
  return { line: reached ? "Sent. Staff answer in your DMs with me." : "Staff got it, but your DMs are closed, so their answer can't reach you. Allow DMs from this server, then write to me.", ref: opened.thread.id };
}

/** the form came back: everything is checked again, and only now something is sent */
export async function sendContact(press: ModalSubmitInteraction<"cached">, client: KnoxClient, ref: string): Promise<void> {
  await press.deferReply({ flags: MessageFlags.Ephemeral });
  const { guild, user, fields } = press;
  const text = fields.getTextInputValue("words").trim();
  const audience: TicketAudience = fields.fields.has("who") && fields.getStringSelectValues("who")[0] === "admins" ? "admins" : "staff";
  const refuse = (line: string): Promise<void> => withTyped(press, line, text);
  const { settings, permissionRows } = await client.guildConfig.get(guild.id);
  if (!settings.moduleFlags.community) return refuse(moduleOffMessage(settings, "community"));
  const route = await routeOf(client, guild, settings, user);
  if (!route) return refuse(NO_WAY);
  if (text.length < WORDS_MIN) return refuse("Say in a few words what you need.");
  if (audience === "admins" && !mayChooseAdmins(guild, route, permissionRows)) return refuse("I can't keep this to the admins any more, so nothing was sent. Message an admin or the server owner instead.");
  const block = await blockOf(client, guild, user, route);
  if (block) return refuse(block);
  // counted before it goes out, so two at once don't both go
  const key = `${guild.id}:${user.id}`;
  const now = Date.now();
  if (lately(key, now).some((at) => now - at < BETWEEN_MS)) return refuse("You just sent one.");
  const mine = [...lately(key, now), now];
  sent.set(key, mine);
  const asked = await askedBy(guild.id, user.id, ref).catch(() => null);
  const extra = contextOf(guild, asked, settings.embedColor);
  const result = await (route === "ticket" ? sendTicket(client, guild, user, text, audience, extra) : sendModmail(client, guild, user, text, extra)).catch((err: unknown) => {
    logger.error({ err, guildId: guild.id, route }, "a message to staff could not be sent");
    return { line: "Something went wrong on my side, so nothing was sent. Try again in a moment.", ref: null };
  });
  if (!result.ref) {
    sent.set(key, mine.filter((at) => at !== now));
    return refuse(result.line);
  }
  if (asked?.questionId) await kbRuntime()?.store.questions.update(guild.id, asked.questionId, { outcome: "to_staff", handoffAt: new Date(), handoffRef: result.ref }).catch((err: unknown) => logger.warn({ err, guildId: guild.id }, "a question that went to staff could not be marked"));
  await press.editReply({ content: result.line, allowedMentions: NO_PINGS });
}
