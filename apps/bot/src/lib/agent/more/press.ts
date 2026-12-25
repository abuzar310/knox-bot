// A press on [Try again], [Think harder] or [⋯] under a member's answer, and what stands in the private panel behind [⋯]
// (design-wave2.md §7.2). Discord is answered first, from what the button and the memory say; only then are the turn
// and the question read. A press starts an ordinary answer turn, so every limit and rule of a question holds for it,
// and it is always an answer, whatever rank its presser has by now. What only the asker saw stays with the asker.
import { ActionRowBuilder, ButtonBuilder, ButtonStyle, MessageFlags, PermissionFlagsBits, StringSelectMenuBuilder, type ButtonInteraction, type GuildMember, type GuildTextBasedChannel, type Message } from "discord.js";
import type { KnoxClient } from "../../../client.js";
import { logger } from "../../../logger.js";
import { moduleOffMessage } from "../../../permissions/resolve.js";
import { AI_LANGUAGES, languageOf } from "../../ai-languages.js";
import { prefsOf, setPref, type AiPrefs } from "../../ai-prefs.js";
import { heldReason } from "../../assistant/chat.js";
import { prefixRouterTakes } from "../../prefix-message.js";
import { DEFAULT_PREFIX, matchPrefix, zaruInvocation } from "../../prefix.js";
import { styleWords } from "../tools/read/style.js";
import type { AreaPress, FinishExtras, TurnEnd } from "../areas/types.js";
import type { Rerun, RerunKind, TurnSource } from "../context/content.js";
import { knownAnswer, startAgentTurn } from "../entry.js";
import { AI_BUTTON_PREFIX, discordCode } from "../resolve.js";
import { agentRuntime } from "../runtime.js";
import type { TurnRow } from "../types.js";
import { NO_PINGS, editMessage, withoutButtons } from "../ui/cards.js";
import { AI_OFF } from "../ui/plan-runner.js";
import { askedIn, rememberAsked } from "./asked.js";
import { answerMessages, pressesOn } from "./counts.js";
import { deepAllowed, deepOffered, deepProfile } from "./deep.js";
import { PRESSES_MAX, changeRow, isMoreButton, moreRow, offerMore, parseGo, parseMore, rootOf, type Pressed, type Where } from "./kinds.js";

const P = PermissionFlagsBits;
/** Discord's "Unknown Message": somebody deleted it */
const UNKNOWN_MESSAGE = 10008;
/** how long the buttons work */
const FRESH_MS = 24 * 60 * 60_000;
const OLD_ANSWER_MAX = 4_000;
/** the most messages one question is made of (burst.ts) */
const BURST_MAX = 5;

const notYours = (askerId: string): string => `Only <@${askerId}> can use these. Reply to the answer, or ask me yourself with \`/ask\`.`;
const TOO_OLD = "That answer is too old for this. Ask me again.";
const NO_ACCESS = "You can't open the channel of that question any more.";
const DELETED = "Your question was deleted, so I can't answer it again.";
const UNREADABLE = "I couldn't read your question just now. Try again in a moment.";
const NOT_WHOLE = "I don't have your whole question any more. Ask me again.";
const FORGOTTEN = "I don't have that question any more. Use `/ask` again.";
const ANSWER_GONE = "I don't have that answer any more. Ask me again.";
const ENOUGH = `That's ${PRESSES_MAX} tries for this question. Ask it another way.`;
const OFF = "ZARU's AI is off right now.";
const FAILED = "Something went wrong on my side. Try again in a moment.";
const ON_IT = "On it.";

/** why there is no new answer, for the presser alone */
class No extends Error {
  constructor(
    readonly line: string,
    /** the buttons can't work any more, so they go */
    readonly over = false,
  ) {
    super(line);
  }
}

// ───────────────────────────────────────────────────────────── what stands under an answer

/** the row for a finished answer. It also keeps what the buttons need later and Discord won't have */
export async function underAnswerOf(turn: TurnEnd): Promise<FinishExtras | null> {
  const { client, guild, member, result, rerun, turnId } = turn;
  // a message that a check holds back has nothing to try again on
  const held = turn.held || heldReason(result.text, turn.settings.moderation.blockedWords) !== null;
  const about = { mode: turn.mode, entry: turn.entry, held, deep: deepOffered(guild) };
  if (!offerMore(result, { ...about, presses: 0 }).again) return null;
  const presses = rerun ? await pressesOn(client.db, guild.id, member.id, rerun.root) : 0;
  const question = rerun ? rerun.question : turn.question;
  const first = (rerun?.earlier ?? turn.burst)[0]?.id ?? null;
  const where: Where = question
    ? { at: "message", id: question.id, first, up: question.channelId !== turn.channel.id, alone: turn.isPrivate }
    : turn.isPrivate
      ? { at: "private" }
      : { at: "command", askerId: member.id };
  const row = moreRow(offerMore(result, { ...about, presses }), turnId, where);
  if (!row) return null;
  if (!question || turn.isPrivate) {
    const attachment = turn.source.kind === "interaction" ? turn.source.attachment : null;
    rememberAsked(turnId, { guildId: guild.id, userId: member.id, question: turn.text, attachment, answer: result.status === "failed" ? "" : result.text });
  }
  return { rows: [row] };
}

// ───────────────────────────────────────────────────────────── answering Discord

type Answered = {
  /** where the new answer goes when it isn't a reply to the question's message: the press's own reply */
  own: boolean;
  /** a line that only the presser sees; it takes the place of whatever the press shows by now */
  tell(line: string): Promise<void>;
};

const quietly = (what: Promise<unknown>): Promise<boolean> =>
  what.then(
    () => true,
    (err: unknown) => {
      logger.debug({ err }, "a press on an AI answer could not be answered");
      return false;
    },
  );

/** the panel, or an answer only its asker saw */
const isAlone = (message: Message): boolean => message.flags.has(MessageFlags.Ephemeral);

/** the press has no reply of its own: it only took notice, or wrote "On it." in the panel */
async function silently(press: ButtonInteraction<"cached">): Promise<Answered> {
  if (isAlone(press.message)) await press.update({ content: ON_IT, components: [] });
  else await press.deferUpdate();
  return { own: false, tell: async (line) => void (await quietly(press.followUp({ content: line, allowedMentions: NO_PINGS, flags: MessageFlags.Ephemeral }))) };
}

async function withReply(press: ButtonInteraction<"cached">, alone: boolean): Promise<Answered> {
  await press.deferReply(alone ? { flags: MessageFlags.Ephemeral } : {});
  press.ephemeral = alone;
  const tell = async (line: string): Promise<void> => {
    const body = { content: line, allowedMentions: NO_PINGS, components: [] };
    // while a public "thinking…" stands there, the next message would take its place, for everyone
    if (alone || !(await quietly(press.deleteReply()))) return void (await quietly(press.editReply(body)));
    await quietly(press.followUp({ ...body, flags: MessageFlags.Ephemeral }));
  };
  return { own: true, tell };
}

/** where the question is: this channel, or the one this thread belongs to */
function placeOf(where: Where, here: GuildTextBasedChannel): GuildTextBasedChannel | null {
  if (where.at !== "message" || !where.up) return here;
  const parent = here.isThread() ? here.parent : null;
  return parent?.isTextBased() ? parent : null;
}

function mayWrite(member: GuildMember, channel: GuildTextBasedChannel): boolean {
  const held = channel.permissionsFor(member);
  if (held?.has(P.Administrator)) return true;
  if (member.isCommunicationDisabled() || !held?.has(channel.isThread() ? P.SendMessagesInThreads : P.SendMessages)) return false;
  return !(channel.isThread() && channel.locked && !held.has(P.ManageThreads));
}

/** decides from memory alone who will see the new answer, and answers Discord with that. null: the presser has heard why not */
async function acknowledge(press: ButtonInteraction<"cached">, where: Where): Promise<Answered | null> {
  const refuse = async (line: string): Promise<null> => {
    await quietly(press.reply({ content: line, allowedMentions: NO_PINGS, flags: MessageFlags.Ephemeral }));
    return null;
  };
  if (where.at === "command" && where.askerId !== press.user.id) return refuse(notYours(where.askerId));
  const channel = press.channel && placeOf(where, press.channel);
  if (!channel) return refuse(TOO_OLD);
  if (!channel.permissionsFor(press.member)?.has(P.ViewChannel)) return refuse(NO_ACCESS);
  const alone = isAnswerAlone(where) || !mayWrite(press.member, channel);
  if (alone || where.at !== "message") return withReply(press, alone);
  return silently(press);
}

// ───────────────────────────────────────────────────────────── the turn and its question

/** the turn the button belongs to, when this person may ask it again here */
async function turnOf(press: ButtonInteraction<"cached">, client: KnoxClient, { turnId, where }: Pressed): Promise<{ row: TurnRow; messages: Array<{ channelId: string; messageId: string }> }> {
  const row = await agentRuntime()!.store.turns.get(press.guildId, turnId);
  if (!row || row.mode !== "answer" || Date.now() - row.createdAt.getTime() > FRESH_MS) throw new No(TOO_OLD, true);
  if (row.userId !== press.user.id) throw new No(notYours(row.userId));
  const messages = await answerMessages(client.db, press.guildId, turnId);
  const { channel } = press;
  const inItsThread = !!channel?.isThread() && channel.parentId === row.channelId && messages.some(({ channelId }) => channelId === channel.id);
  // an answer that was just posted may not be stored with its messages yet
  const justNow = !isAlone(press.message) && knownAnswer(press.message.id)?.turnId === turnId;
  if (row.channelId !== press.channelId && !inItsThread && !justNow) throw new No(TOO_OLD);
  if (where.at !== "message" && row.entry !== "slash_ask") throw new No(TOO_OLD);
  const { settings } = await client.guildConfig.get(press.guildId);
  const needs = row.entry === "ai_channel" ? "community" : "admin";
  if (!settings.moduleFlags[needs]) throw new No(moduleOffMessage(settings, needs));
  return { row, messages };
}

/** the asker's words in a message as it is now, without what only called ZARU */
export function wordsOf(message: Message, entry: TurnRow["entry"], prefix: string): string {
  const content = message.content.trim();
  // there every message is for ZARU as it stands
  if (entry === "ai_channel") return content;
  const botId = message.client.user?.id;
  let text = matchPrefix(content, prefix, botId ? [botId] : [])?.rest ?? content;
  text = zaruInvocation(text)?.rest ?? text;
  // "?ask why …" and "zaru ask why …" are the command; "ask me a riddle" is not
  if (text !== content) text = text.replace(/^ask\b\s*(?:question\s*[:=]\s*)?/i, "");
  return (botId ? text.replace(new RegExp(`<@!?${botId}>`, "g"), "ZARU") : text).trim();
}

type Question = { source: TurnSource; text: string; question: Message | null; earlier: Message[] };

const idBefore = (id: string): string => String(BigInt(id) - 1n);

async function questionOf(press: ButtonInteraction<"cached">, client: KnoxClient, { turnId, where }: Pressed, row: TurnRow, answered: Answered): Promise<Question> {
  const own = (attachment: Extract<TurnSource, { kind: "interaction" }>["attachment"] = null): TurnSource => ({ kind: "interaction", interaction: press, attachment });
  if (where.at !== "message") {
    const asked = askedIn(turnId, press.guildId);
    if (!asked || asked.userId !== press.user.id) throw new No(FORGOTTEN, true);
    return { source: own(asked.attachment), text: asked.question, question: null, earlier: [] };
  }
  const channel = placeOf(where, press.channel!)!;
  // from Discord and not from memory: it is answered as it reads now
  const question = await channel.messages.fetch({ message: where.id, force: true }).catch((err: unknown) => {
    if (discordCode(err) === UNKNOWN_MESSAGE) throw new No(DELETED, true);
    logger.warn({ err, channelId: channel.id }, "the question behind an AI button could not be read");
    throw new No(UNREADABLE);
  });
  if (question.author.id !== press.user.id || question.webhookId) throw new No(DELETED, true);
  const { settings } = await client.guildConfig.get(press.guildId);
  const prefix = settings.features.commandPrefix || DEFAULT_PREFIX;
  // a command or an order between them was never part of the question
  const isOrder = (content: string): boolean => prefixRouterTakes(content, prefix, client) || (settings.moduleFlags.admin && zaruInvocation(content) !== null);
  const earlier = where.first ? await earlierOf(channel, question, where.first, isOrder) : [];
  const all = [...earlier, question];
  const text = all.map((message) => wordsOf(message, row.entry, prefix)).filter(Boolean).join("\n");
  if (!text && !all.some((message) => message.attachments.size)) throw new No(DELETED, true);
  return { source: answered.own ? own() : { kind: "message", message: question }, text: text || "what is this?", question, earlier };
}

/** the other messages of a question that came in several; half a question is never answered as if it were the whole */
async function earlierOf(channel: GuildTextBasedChannel, last: Message, firstId: string, isOrder: (content: string) => boolean): Promise<Message[]> {
  const page = await channel.messages.fetch({ after: idBefore(firstId), limit: 100 }).catch((err: unknown) => {
    logger.warn({ err, channelId: channel.id }, "the quick messages behind an AI button could not be read");
    throw new No(UNREADABLE);
  });
  const mine = [...page.values()].filter((message) => message.author.id === last.author.id && !message.webhookId).sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1));
  if (!mine.some(({ id }) => id === firstId) || !page.has(last.id)) throw new No(NOT_WHOLE, true);
  return mine.filter(({ id, content }) => BigInt(id) < BigInt(last.id) && !isOrder(content)).slice(-(BURST_MAX - 1));
}

// ───────────────────────────────────────────────────────────── the old answer

const isAnswerAlone = (where: Where): boolean => where.at === "private" || (where.at === "message" && where.alone);

/** its messages that everyone can see, oldest first */
async function publicMessages(press: ButtonInteraction<"cached">, messages: ReadonlyArray<{ channelId: string; messageId: string }>): Promise<Message[]> {
  const found = await Promise.all(
    messages.map(async ({ channelId, messageId }) => {
      if (messageId === press.message.id && !isAlone(press.message)) return press.message as Message;
      const channel = press.guild.channels.cache.get(channelId);
      return channel?.isTextBased() ? channel.messages.fetch(messageId).catch(() => null) : null;
    }),
  );
  const all = found.filter((message): message is Message => message !== null && message.author.id === press.client.user.id);
  if (!isAlone(press.message) && !all.some(({ id }) => id === press.message.id)) all.push(press.message);
  return all;
}

/** what it said, without the small print and the sources under it */
const saidIn = (messages: readonly Message[]): string =>
  messages
    .map(({ content }) => content.split("\n").filter((line) => !/^(?:-# |Sources: <https?:)/.test(line)).join("\n").trim())
    .filter(Boolean)
    .join("\n");

/** the buttons go from the old answer; its words stay, because others may have replied to them */
async function takeButtons(messages: readonly Message[]): Promise<void> {
  const mine = (message: Message): string[] => message.components.flatMap((row) => ("components" in row ? [...row.components] : [])).flatMap((part) => ("customId" in part && part.customId && isMoreButton(part.customId) ? [part.customId] : []));
  for (const message of messages) {
    const ids = mine(message);
    if (!ids.length) continue;
    const { channel } = message;
    // a thread closes itself after an hour, and nothing in a closed one can be edited
    if (channel.isThread() && channel.archived) await quietly(channel.setArchived(false));
    await editMessage(message, (now) => withoutButtons(now, ids));
  }
}

// ───────────────────────────────────────────────────────────── the presses

/** runs a press that Discord has an answer for; whatever stops it is told to the presser alone */
async function told(press: ButtonInteraction<"cached">, answered: Answered, run: () => Promise<void>): Promise<void> {
  try {
    await run();
  } catch (err) {
    if (!(err instanceof No)) logger.error({ err, customId: press.customId, guildId: press.guildId }, "a button under an AI answer failed");
    await answered.tell(err instanceof No ? err.line : FAILED);
    if (err instanceof No && err.over && !isAlone(press.message)) await takeButtons([press.message]).catch(() => undefined);
  }
}

const isButton = (press: AreaPress): press is ButtonInteraction<"cached"> => press.isButton();

/** [Try again], [Think harder], and the three ways to change an answer */
export async function pressGo(press: AreaPress, rest: readonly string[], client: KnoxClient): Promise<void> {
  const pressed = parseGo(rest);
  if (!isButton(press)) return;
  if (!pressed || !agentRuntime()) return void (await quietly(press.reply({ content: pressed ? AI_OFF : TOO_OLD, flags: MessageFlags.Ephemeral })));
  const answered = await acknowledge(press, pressed.where);
  if (answered) await told(press, answered, () => again(press, client, pressed, answered));
}

async function again(press: ButtonInteraction<"cached">, client: KnoxClient, pressed: Pressed & { kind: RerunKind }, answered: Answered): Promise<void> {
  const { kind, turnId } = pressed;
  const { guild, user } = press;
  const { row, messages } = await turnOf(press, client, pressed);
  const { source, text, question, earlier } = await questionOf(press, client, pressed, row, answered);
  const root = rootOf(row);
  if ((await pressesOn(client.db, guild.id, user.id, root)) >= PRESSES_MAX) throw new No(ENOUGH);
  if (kind === "deep") {
    // the turn asks this again; asked here first, a "no" uses up none of the person's answers
    const verdict = await deepAllowed(client, guild, user.id, "refuse");
    if ("refuse" in verdict) throw new No(verdict.refuse);
  }
  // nobody can read or change an answer that only its asker saw
  const old = isAnswerAlone(pressed.where) ? [] : await publicMessages(press, messages);
  const oldAnswer = row.status === "failed" ? "" : (askedIn(turnId, guild.id)?.answer || saidIn(old)).slice(0, OLD_ANSWER_MAX);
  if (!oldAnswer && kind !== "again" && kind !== "deep") throw new No(ANSWER_GONE);

  const rerun: Rerun = {
    kind,
    root,
    question,
    earlier,
    oldAnswer,
    skip: [...(question ? [question.id] : []), ...earlier.map(({ id }) => id), ...messages.map(({ messageId }) => messageId), ...old.map(({ id }) => id)],
    tell: answered.tell,
    done: () => takeButtons(old),
  };
  const alone = press.ephemeral === true && answered.own;
  const profile = kind === "deep" ? deepProfile(client, guild, user.id, "refuse") : undefined;
  if ((await startAgentTurn({ client, source, text, entry: row.entry, private: alone, acknowledged: answered.own, label: kind, rerun, profile })) === "legacy") throw new No(OFF);
}

/** [⋯]: opens the private panel, and starts nothing */
export async function pressMore(press: AreaPress, rest: readonly string[], client: KnoxClient): Promise<void> {
  const pressed = parseMore(rest);
  if (!isButton(press)) return;
  if (!pressed || !agentRuntime()) return void (await quietly(press.reply({ content: pressed ? AI_OFF : TOO_OLD, flags: MessageFlags.Ephemeral })));
  const { where } = pressed;
  if (where.at === "command" && where.askerId !== press.user.id) return void (await quietly(press.reply({ content: notYours(where.askerId), allowedMentions: NO_PINGS, flags: MessageFlags.Ephemeral })));
  const answered = await withReply(press, true);
  await told(press, answered, async () => {
    await turnOf(press, client, pressed);
    const prefs = await prefsOf(client.db, press.guildId, press.user.id, { fresh: true });
    await press.editReply(panel(changeRow(pressed.turnId, where), prefs));
  });
}

// ───────────────────────────────────────────────────────────── the panel and its two lists

export const setId = (what: "lang" | "len" | "auto"): string => `${AI_BUTTON_PREFIX}set:${what}`;

type PanelRow = ActionRowBuilder<ButtonBuilder> | ActionRowBuilder<StringSelectMenuBuilder>;

function panel(change: ActionRowBuilder<ButtonBuilder> | null, prefs: Pick<AiPrefs, "language" | "length">, line = ""): { content: string; components: PanelRow[]; allowedMentions: typeof NO_PINGS } {
  const languages = new StringSelectMenuBuilder()
    .setCustomId(setId("lang"))
    .setPlaceholder("Same as I write")
    .addOptions(AI_LANGUAGES.map(({ code, name }) => ({ label: name, value: code, default: code === prefs.language })));
  const lengths = new StringSelectMenuBuilder().setCustomId(setId("len")).addOptions(
    { label: "Normal", value: "normal", default: prefs.length === null },
    { label: "Short", value: "short", default: prefs.length === "short" },
    { label: "Detailed", value: "detailed", default: prefs.length === "detailed" },
  );
  const auto = new ActionRowBuilder<ButtonBuilder>().addComponents(new ButtonBuilder().setCustomId(setId("auto")).setLabel("Back to automatic").setStyle(ButtonStyle.Secondary));
  return {
    content: ["**Change this answer** with a button, or pick how I answer you **from now on**: the language, and how long.", ...(line ? [line] : [])].join("\n"),
    components: [...(change ? [change] : []), new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(languages), new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(lengths), auto],
    allowedMentions: NO_PINGS,
  };
}

/** a choice in one of the lists, or [Back to automatic]: it only ever changes the presser's own row, and only later answers */
export async function pressSet(press: AreaPress, [what]: readonly string[], client: KnoxClient): Promise<void> {
  if (press.isModalSubmit()) return;
  const value = press.isStringSelectMenu() ? press.values[0] : undefined;
  const patch = what === "auto" ? { language: null, length: null } : what === "lang" && languageOf(value) ? { language: languageOf(value)!.code } : what === "len" && value ? { length: value === "short" || value === "detailed" ? value : null } as const : null;
  if (!patch) return void (await quietly(press.reply({ content: TOO_OLD, flags: MessageFlags.Ephemeral })));
  await press.deferUpdate();
  try {
    const prefs = await setPref(client.db, press.guildId, press.user.id, patch);
    const anyTime = "language" in patch && patch.language ? " Say it in another language any time." : "";
    await press.editReply(panel(changeRowIn(press.message), prefs, `Saved. I'll answer you ${styleWords(patch)} from now on.${anyTime}`));
  } catch (err) {
    logger.warn({ err, guildId: press.guildId }, "how somebody wants to be answered could not be saved");
    await quietly(press.followUp({ content: "I couldn't save that. Try again in a minute.", flags: MessageFlags.Ephemeral }));
  }
}

/** the three buttons of this panel, for the same answer */
function changeRowIn(message: Message): ActionRowBuilder<ButtonBuilder> | null {
  for (const row of message.components) {
    for (const part of "components" in row ? row.components : []) {
      const id = "customId" in part ? (part.customId ?? "") : "";
      const pressed = id.startsWith(`${AI_BUTTON_PREFIX}go:`) ? parseGo(id.slice(`${AI_BUTTON_PREFIX}go:`.length).split(":")) : null;
      if (pressed) return changeRow(pressed.turnId, pressed.where);
    }
  }
  return null;
}
