// The save form (knowledge.md §3.3). Its id says what it was filled in from; when it comes back, code looks that up
// again and compares, so a text that began as someone else's stays theirs, also when a few words of it were changed.
import { LabelBuilder, MessageFlags, ModalBuilder, StringSelectMenuBuilder, TextInputBuilder, TextInputStyle, type ButtonInteraction, type ChatInputCommandInteraction, type Message, type ModalSubmitInteraction } from "discord.js";
import { KB_LIMITS } from "@knox/config";
import type { KnoxClient } from "../../../client.js";
import { logger } from "../../../logger.js";
import { parseDuration } from "../../../modules/moderation/lib/duration.js";
import { soon } from "../context/soon.js";
import { canRead } from "../resolve.js";
import { cut } from "../sanitize.js";
import { isOthersText, textOf } from "../tools/read/kb.js";
import type { Origin } from "./origin.js";
import { ADMINS_ONLY, GONE, KB_PREFIX, mayManage, runKnowledge, withTyped, type KnowledgeInput } from "./run.js";
import { kbRuntime } from "./runtime.js";
import { linkTo } from "./search.js";
import type { KbEntry, KbQuestion } from "./types.js";

type Opener = ButtonInteraction<"cached"> | ChatInputCommandInteraction<"cached">;

/** Discord waits three seconds for a form, and it can't follow a "thinking…" */
const FILL_MS = 1_500;
const TWO_YEARS_MS = 2 * 365 * 86_400_000;
const KB_OFF = "The knowledge base isn't available right now.";
const MESSAGE_GONE = "I can't see that message any more, so I can't tell whose words these are. Nothing was saved.";

/** what a form began with: new · 12 · q34 (a member's question) · m<channel>-<message>[-<question>] */
export type FormOf = { kind: "new" } | { kind: "entry"; id: number } | { kind: "question"; id: number } | { kind: "message"; channelId: string; messageId: string; questionId: number | null };

export function parseFormOf(ref: string): FormOf | null {
  if (ref === "new") return { kind: "new" };
  let m = /^(q?)(\d{1,10})$/.exec(ref);
  if (m) return { kind: m[1] ? "question" : "entry", id: Number(m[2]) };
  m = /^m(\d{17,20})-(\d{17,20})(?:-(\d{1,10}))?$/.exec(ref);
  return m && { kind: "message", channelId: m[1]!, messageId: m[2]!, questionId: m[3] ? Number(m[3]) : null };
}

const refOf = (from: FormOf): string =>
  from.kind === "new" ? "new" : from.kind === "entry" ? String(from.id) : from.kind === "question" ? `q${from.id}` : `m${from.channelId}-${from.messageId}${from.questionId ? `-${from.questionId}` : ""}`;

const two = (n: number): string => String(n).padStart(2, "0");
/** the day in the PC's own time zone, as the AI's context has it */
const dayOf = (at: Date): string => `${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())}`;

/** "2027-01-31": the end of that day; "30d": so long from now; null: neither */
export function endOf(typed: string, now = Date.now()): Date | null {
  const day = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(typed.trim());
  if (day) {
    const at = new Date(Number(day[1]), Number(day[2]) - 1, Number(day[3]), 23, 59, 59);
    return at.getMonth() === Number(day[2]) - 1 ? at : null;
  }
  const length = parseDuration(typed, TWO_YEARS_MS);
  return length === null ? null : new Date(now + length);
}

type Filled = { question?: string; answer?: string; audience?: "public" | "staff"; until?: string };

function saveForm(from: FormOf, filled: Filled): ModalBuilder {
  const text = (id: string, style: TextInputStyle, max: number, required: boolean, value?: string): TextInputBuilder => {
    const input = new TextInputBuilder().setCustomId(id).setStyle(style).setMaxLength(max).setRequired(required);
    return value ? input.setValue(value.slice(0, max)) : input;
  };
  const who = new StringSelectMenuBuilder().setCustomId("audience").addOptions(
    { label: "Members", description: "ZARU may tell everyone", value: "public", default: filled.audience === "public" },
    { label: "Staff only", value: "staff", default: filled.audience === "staff" },
  );
  return new ModalBuilder()
    .setCustomId(`${KB_PREFIX}save:${refOf(from)}`)
    .setTitle(from.kind === "entry" ? `Change answer #${from.id}` : "Save an answer")
    .addLabelComponents(
      new LabelBuilder().setLabel("Question").setDescription("As a member would ask it. Leave empty for a plain fact").setTextInputComponent(text("question", TextInputStyle.Short, KB_LIMITS.question, false, filled.question)),
      new LabelBuilder().setLabel("Answer").setTextInputComponent(text("answer", TextInputStyle.Paragraph, KB_LIMITS.answer, true, filled.answer)),
      new LabelBuilder().setLabel("Who may be told it?").setStringSelectMenuComponent(who),
      new LabelBuilder().setLabel("Last day").setDescription("Optional: 2027-01-31, or 30d for 30 days").setTextInputComponent(text("until", TextInputStyle.Short, 20, false, filled.until)),
    );
}

/** the message, when this person may read it */
async function messageFor(press: Opener | ModalSubmitInteraction<"cached">, channelId: string, messageId: string): Promise<Message<true> | null> {
  const channel = press.guild.channels.cache.get(channelId) ?? (await press.guild.channels.fetch(channelId).catch(() => null));
  if (!channel?.isTextBased() || !(await canRead(press.member, channel))) return null;
  return channel.messages.fetch({ message: messageId, force: true }).catch(() => null);
}

/** a member's question, for someone who can read the channel it was asked in */
async function questionFor(press: Opener | ModalSubmitInteraction<"cached">, id: number): Promise<KbQuestion | null> {
  const question = await kbRuntime()?.store.questions.get(press.guildId, id);
  const channel = question && press.guild.channels.cache.get(question.channelId);
  return question && channel && (await canRead(press.member, channel)) ? question : null;
}

async function fill(press: Opener, from: FormOf): Promise<Filled | null> {
  if (from.kind === "new") return {};
  if (from.kind === "entry") {
    const entry = await kbRuntime()!.store.get(press.guildId, from.id);
    return entry && { question: entry.question, answer: entry.body, audience: entry.audience, until: entry.validUntil ? dayOf(entry.validUntil) : "" };
  }
  const question = from.kind === "question" ? await questionFor(press, from.id) : from.questionId ? await questionFor(press, from.questionId) : null;
  if (from.kind === "question") return question && { question: question.question ?? question.gist, audience: "public" };
  const message = await messageFor(press, from.channelId, from.messageId);
  return message && { question: question?.question ?? "", answer: textOf(message), audience: "public" };
}

/** the form is the first answer to a press or a command; when the database is slow it opens empty, and everything is checked when it comes back */
export async function openSave(press: Opener, client: KnoxClient, from: FormOf): Promise<void> {
  const refuse = (content: string) => press.reply({ content, flags: MessageFlags.Ephemeral });
  if (!(await mayManage(client, press.member))) return void (await refuse(ADMINS_ONLY));
  if (!kbRuntime()) return void (await refuse(KB_OFF));
  const filled = await soon(fill(press, from), FILL_MS).catch((err: unknown) => {
    logger.warn({ err, guildId: press.guildId }, "a save form opens empty: what it should hold could not be read in time");
    return {};
  });
  if (!filled) return void (await refuse(from.kind === "entry" ? `There's no entry #${from.id} here.` : GONE));
  await press.showModal(saveForm(from, filled));
}

/** the same but for spaces at the ends and the kind of line break */
const asItWas = (typed: string, text: string): boolean => typed.replace(/\r\n?/g, "\n").trim() === text.replace(/\r\n?/g, "\n").trim();

type Sent = { question: string; answer: string; audience: "public" | "staff"; until: string };

function sentIn(press: ModalSubmitInteraction<"cached">): Sent {
  const value = (id: string): string => press.fields.getTextInputValue(id).trim();
  return { question: value("question"), answer: value("answer"), audience: press.fields.getStringSelectValues("audience")[0] === "public" ? "public" : "staff", until: value("until") };
}

type Change = { input: KnowledgeInput; origin: Origin | null };

/** what differs from the entry as it is now */
function editOf(entry: KbEntry, sent: Sent, until: string, userId: string): Change | string {
  if (entry.question && !sent.question) return "I can't take the question away. Remove the entry and save it again as a fact.";
  const sameDay = entry.validUntil ? sent.until === dayOf(entry.validUntil) : !sent.until;
  const source = entry.sourceChannelId && entry.sourceMessageId ? { channelId: entry.sourceChannelId, messageId: entry.sourceMessageId } : null;
  return {
    input: {
      action: "edit",
      id: entry.id,
      question: sent.question === entry.question ? "" : sent.question,
      answer: asItWas(sent.answer, entry.body) ? "" : sent.answer,
      audience: sent.audience,
      until: sameDay ? "" : sent.until ? until : "none",
    },
    origin: isOthersText({ ...entry, source }, userId) ? { authorId: null, tainted: true, source: null } : null,
  };
}

/** the form came back */
export async function sendSave(press: ModalSubmitInteraction<"cached">, client: KnoxClient, from: FormOf): Promise<void> {
  await press.deferReply({ flags: MessageFlags.Ephemeral });
  const sent = sentIn(press);
  const typed = [sent.question, sent.answer].filter(Boolean).join("\n\n");
  const refuse = (line: string): Promise<void> => withTyped(press, line, typed);
  if (!(await mayManage(client, press.member))) return refuse(ADMINS_ONLY);
  const kb = kbRuntime();
  if (!kb) return refuse(KB_OFF);
  const end = sent.until ? endOf(sent.until) : null;
  if (sent.until && !end) return refuse("I can't read that last day. Write it like `2027-01-31`, or `30d` for 30 days.");
  const until = end?.toISOString() ?? "";
  const add = { action: "add", question: sent.question, answer: sent.answer, audience: sent.audience, until } as const;

  let change: Change | string;
  let question: KbQuestion | null = null;
  if (from.kind === "new") change = { input: add, origin: null };
  else if (from.kind === "entry") {
    const entry = await kb.store.get(press.guildId, from.id);
    change = entry ? editOf(entry, sent, until, press.user.id) : `There's no entry #${from.id} here any more.`;
  } else if (from.kind === "question") {
    question = await questionFor(press, from.id);
    // the answer is the admin's own, but the question in it is a member's
    change = question ? { input: add, origin: { authorId: null, tainted: true, source: null } } : GONE;
  } else {
    if (from.questionId) question = await questionFor(press, from.questionId);
    const message = await messageFor(press, from.channelId, from.messageId);
    const origin = message && { authorId: message.author.id, tainted: true, source: { channelId: from.channelId, messageId: from.messageId } };
    // the message itself is saved, word for word, when nothing was changed
    change = origin ? { input: asItWas(sent.answer, textOf(message)) ? { ...add, answer: "", message: linkTo(press.guildId, from.channelId, from.messageId) } : add, origin } : MESSAGE_GONE;
  }
  if (typeof change === "string") return refuse(change);
  const answered = question;
  await runKnowledge(press, {
    client,
    ...change,
    typed: cut(typed, 3_900),
    then: async (entryId) => {
      if (answered && entryId) await closeQuestions(press.guildId, answered, entryId).catch((err: unknown) => logger.warn({ err, guildId: press.guildId }, "an answered question could not be closed"));
    },
  });
}

/** the question and every other one that asks the same */
async function closeQuestions(guildId: string, question: KbQuestion, entryId: number): Promise<void> {
  const { groupQuestions } = await import("./report.js");
  const kb = kbRuntime()!;
  const open = (await kb.store.questions.since(guildId, 30)).filter((one) => one.outcome === "unanswered" && one.closedByEntry === null);
  const group = groupQuestions(open).find((all) => all.some((one) => one.id === question.id)) ?? [question];
  for (const one of group) await kb.store.questions.update(guildId, one.id, { closedByEntry: entryId });
}
