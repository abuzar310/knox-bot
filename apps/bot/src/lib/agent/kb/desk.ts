// Help channels that answer themselves (knowledge.md §5.4), only the ones an admin picked. A message goes through the
// steps below in their order, and whatever stops one ends it without a word. ZARU answers only when a saved entry really
// answers the question; code checks every claim before it is posted. In watch mode nothing is posted: what would have
// been said is only noted, for the message after a week and /kb report.
import { randomInt } from "node:crypto";
import { ActionRowBuilder, ButtonBuilder, ButtonStyle, ChannelType, type Guild, type GuildBasedChannel, type GuildMember, type GuildTextBasedChannel, type Message, type MessageMentionOptions } from "discord.js";
import type { KbHelpChannel, KbSettings } from "@knox/config";
import { hasMinRank } from "@knox/shared";
import type { KnoxClient } from "../../../client.js";
import { logger } from "../../../logger.js";
import { extractInstruction } from "../../../modules/admin/events/assistant.js";
import { matchAutoResponse } from "../../../modules/community/lib/auto-responses.js";
import { extractJson } from "../../ai-json.js";
import { askClaude } from "../../claude.js";
import { prefixRouterTakes, replayedByCatchUp } from "../../prefix-message.js";
import { DEFAULT_PREFIX } from "../../prefix.js";
import { checkTurnCaps, raidOn, takeAnswerPlace, type CapReason } from "../caps.js";
import { isQuestion, rememberAnswer, whoAsks } from "../entry.js";
import { guildAiPolicy } from "../flags.js";
import { checkPostText } from "../gate.js";
import { aiAllowed, aiStaysOut, hiddenAuthors } from "../reach.js";
import { discordCode } from "../resolve.js";
import { agentRuntime } from "../runtime.js";
import { cut, newNonce, untrustedBlock } from "../sanitize.js";
import type { Asker } from "../types.js";
import { NO_PINGS } from "../ui/cards.js";
import { aboutOf, forgetLine, hadLine, keepWords, mayHaveLine, routeOf, staffRow, topicLine } from "./contact.js";
import { fold } from "./fold.js";
import { groundAnswer } from "./ground.js";
import { createMarks, withoutMarks } from "./marks.js";
import { HELP_DESK, JUDGE_SCHEMA, LAST_JUDGE_SCHEMA, judgement, type Judgement } from "./prompts.js";
import { KB_PREFIX } from "./run.js";
import { kbRuntime, type ContactAbout } from "./runtime.js";
import { searchKb, sourceLine, strongHit, titleOf, titlesHere, visibleHere } from "./search.js";
import { canPing } from "./setup.js";
import { A_PERSON, asksSomething, topicOf, topicsOf } from "./topics.js";
import type { KbEntry, KbOutcome, KbStore, KbTitle, NewKbQuestion } from "./types.js";

/** messages of one person this close together are one question */
const PAUSE_MS = 6_000;
const LONGEST_MS = 15_000;
const TEXT_MAX = 600;
const AGAIN_MS = 60_000;
const JUDGED_PER_DAY = 200;
const QUOTES_PER_HOUR = 3;
const PING_MS = 10 * 60_000;
const CANDIDATES = 6;
const TITLES = 200;
const LOOKS = 3;
const QUOTE_MAX = 1_200;
/** what help channels show members: never what only staff may be told */
const MEMBERS = { staff: false } as const;

const NO_ANSWER = "I don't have a saved answer for that.";
/** the caps under which a clear match may still be quoted: it costs nothing. New members ask how to get in more than anyone */
const QUOTE_ONLY: ReadonlySet<CapReason> = new Set<CapReason>(["new_member", "member_daily", "member_hourly", "budget", "guild_usd"]);
/** something doesn't work, said without a question mark */
const TROUBLE = /not work|doesn'?t work|isn'?t work|won'?t|can'?t|cannot|stuck|error|broken|missing|help|\bn(?:ah|h|a)i+\s+(?:ho|hua|aa|mil|chal|khul|lag|dikh|kar|rah)|kaam n(?:ah|h|a)i|dikkat|problem|नहीं|मदद/i;

/** the help channel a message belongs to: the channel itself, or the forum its post is in */
export function helpChannelOf(settings: KbSettings, channel: GuildBasedChannel): KbHelpChannel | null {
  const forum = channel.isThread() && channel.parent?.type === ChannelType.GuildForum;
  // a thread under a text channel is people talking to each other
  if (channel.isThread() && !forum) return null;
  const id = forum ? channel.parentId : channel.id;
  return settings.helpChannels.find((one) => one.id === id) ?? null;
}

// ───────────────────────────────────────────────────────────── what this process remembers

type Burst = { messages: Message<true>[]; from: number; timer: NodeJS.Timeout };
const bursts = new Map<string, Burst>();
/** when each of these last happened; whoever is older than its window is dropped */
const asked = new Map<string, number>();
const pinged = new Map<string, number>();
const quotes = new Map<string, number[]>();
const judged = new Map<string, { day: number; n: number }>();
const working = new Set<Promise<void>>();

export function resetDeskForTests(): void {
  for (const { timer } of bursts.values()) clearTimeout(timer);
  for (const map of [bursts, asked, pinged, quotes, judged]) map.clear();
}
/** tests: everything that is being looked at has ended */
export const deskIdle = async (): Promise<void> => void (await Promise.all([...working]));

/** true once in `ms` for this key */
function onceIn(map: Map<string, number>, key: string, ms: number, now = Date.now()): boolean {
  if (map.size > 500) for (const [one, at] of map) if (now - at >= ms) map.delete(one);
  const last = map.get(key);
  if (last !== undefined && now - last < ms) return false;
  map.set(key, now);
  return true;
}

const dayOf = (at: number): number => Math.floor(at / 86_400_000);
function mayJudge(guildId: string, now = Date.now()): boolean {
  const today = judged.get(guildId);
  return today?.day !== dayOf(now) || today.n < JUDGED_PER_DAY;
}
function countJudged(guildId: string, now = Date.now()): void {
  const today = judged.get(guildId);
  judged.set(guildId, { day: dayOf(now), n: today?.day === dayOf(now) ? today.n + 1 : 1 });
}

// ───────────────────────────────────────────────────────────── steps 1 to 5

type Place = { client: KnoxClient; guild: Guild; channel: GuildTextBasedChannel; member: GuildMember; asker: Asker; help: KbHelpChannel; settings: KbSettings; store: KbStore; /** their messages don't go to Claude, and nothing of theirs is stored */ hidden: boolean };

/** steps 1 to 3: the channel is on, this person may be answered, and nothing forbids it now. "staff": one of the staff wrote */
async function placeOf(message: Message<true>): Promise<Place | "staff" | null> {
  const client = message.client as KnoxClient;
  const { guild, channel, member } = message;
  const kb = kbRuntime();
  if (!kb || !member || message.author.bot || message.webhookId || message.system || !guildAiPolicy(guild).agent) return null;
  const settings = await kb.store.settings.get(guild.id);
  const help = helpChannelOf(settings, channel);
  if (!help) return null;
  const config = await client.guildConfig.get(guild.id);
  if (!config.settings.moduleFlags.community || config.degraded) return null;
  const who = whoAsks(client, member, channel.id, "ai_channel");
  if (!who) return null;
  if (hasMinRank(who.asker.rank, "mod")) return "staff";
  if (!who.enabled || who.blocked || raidOn(guild, config.settings.moderation, Date.now())) return null;
  if ((await aiStaysOut(channel)) || !(await aiAllowed(guild, "memberAnswers", channel))) return null;
  return { client, guild, channel, member, asker: who.asker, help, settings, store: kb.store, hidden: (await hiddenAuthors(guild, "answer", undefined)).has(member.id) };
}

/** step 4: written to somebody else, or answered by another part of ZARU */
async function isElsewheres(message: Message<true>, { client, guild, channel }: Place): Promise<boolean> {
  const { settings } = await client.guildConfig.get(guild.id);
  const { features, moduleFlags } = settings;
  const { content, mentions, author } = message;
  const botId = client.user?.id;
  if (replayedByCatchUp(message.id) || prefixRouterTakes(content, features.commandPrefix || DEFAULT_PREFIX, client) || extractInstruction(content, botId)) return true;
  if (channel.id === features.aiChatChannelId || (moduleFlags.music && channel.id === features.musicChannelId)) return true;
  if (matchAutoResponse(content, client.autoResponses.get(guild.id) ?? [])) return true;
  // their own message is the only one they may reply to, or nobody but them is spoken to
  if (message.reference && mentions.repliedUser?.id !== author.id) return true;
  return mentions.users.some((user) => user.id !== author.id);
}

/** the opening post always; later messages of its author only while nobody else has answered */
async function isOpenPost(message: Message<true>, channel: GuildTextBasedChannel): Promise<boolean> {
  if (!channel.isThread() || message.id === channel.id) return true;
  if (channel.ownerId !== message.author.id) return false;
  const others = await channel.messages.fetch({ limit: 50 }).catch(() => null);
  return !!others && !others.some((one) => !one.author.bot && one.author.id !== message.author.id);
}

/** every message in a server. Steps 1 to 4 for each one; then it waits for what its author writes next */
export async function onHelpMessage(message: Message<true>): Promise<void> {
  const place = await placeOf(message);
  if (place === "staff") return noteStaffReply(message);
  if (!place || (await isElsewheres(message, place))) return;
  const key = `${message.channelId}:${message.author.id}`;
  const open = bursts.get(key);
  if (open) clearTimeout(open.timer);
  const burst: Burst = open ?? { messages: [], from: Date.now(), timer: undefined as never };
  burst.messages.push(message);
  const wait = Math.max(0, Math.min(PAUSE_MS, burst.from + LONGEST_MS - Date.now()));
  burst.timer = setTimeout(() => {
    bursts.delete(key);
    const work = lookAt(burst.messages).catch((err: unknown) => logger.warn({ err, guildId: message.guildId, channelId: message.channelId }, "a question in a help channel could not be looked at: nothing was posted"));
    working.add(work);
    void work.finally(() => working.delete(work));
  }, wait);
  bursts.set(key, burst);
}

/** staff answered: the question knows it, so the answer can be saved from there */
async function noteStaffReply(message: Message<true>): Promise<void> {
  const store = kbRuntime()?.store;
  const { channel, guild } = message;
  const about = message.reference?.messageId ?? (channel.isThread() ? channel.id : null);
  const question = about && store ? await store.questions.byMessage(guild.id, about) : null;
  if (!question || question.staffReplyId || !message.content.trim()) return;
  await store!.questions.update(guild.id, question.id, { staffReplyId: message.id, staffReplyBy: message.author.id, firstReplyAt: message.createdAt });
}

// ───────────────────────────────────────────────────────────── steps 6 to 9

type Question = { place: Place; messages: readonly Message<true>[]; last: Message<true>; text: string };

/** a forum post always is one; in a channel it needs something it is about, and a sign that somebody wants to know */
export function isHelpQuestion(text: string, forumPost: boolean): boolean {
  if (forumPost) return true;
  // "how do I verify" has one word it is about, and so has "ok?"
  const wants = TROUBLE.test(text) || isQuestion(text.replace(/\?/g, "")) || asksSomething(text);
  return new Set(fold(text)).size >= (wants ? 1 : 2) && (wants || text.includes("?"));
}

/** the message a forum post began with: replies in the post count as replies to it */
const opening = (messages: readonly Message<true>[]): Message<true> | undefined => messages.find((message) => message.channel.isThread() && message.id === message.channelId);

/** steps 6 to 13, for what one person wrote in a row. scripts/agent-eval.ts begins here too */
export async function lookAt(messages: Message<true>[]): Promise<void> {
  const last = messages.at(-1)!;
  // the pause may have changed what is allowed: raid mode, the mode of the channel, who they are
  const place = await placeOf(last);
  if (!place || place === "staff") return;
  const { channel, member, guild } = place;
  // often the title is the question
  const text = cut([...(opening(messages) ? [channel.name] : []), ...messages.map((message) => message.content)].join("\n").trim(), TEXT_MAX);
  const topic = topicOf(text, topicsOf(place.settings));
  if (!text || (!topic && !isHelpQuestion(text, channel.isThread())) || !(await isOpenPost(last, channel))) return;
  // a forum counts as one channel, however many posts there are
  if (!onceIn(asked, `${place.help.id}:${member.id}`, AGAIN_MS)) return;
  const question: Question = { place, messages, last, text };

  if (topic) return sayLine(question, { line: topicLine(topic), about: aboutOf(topic), outcome: "to_staff", topic: topic.name });
  if (place.hidden) return;
  const [hits, titles] = await Promise.all([searchKb(place.store, guild, text, MEMBERS), titlesHere(place.store, guild.id, MEMBERS, TITLES)]);
  if (!titles.length) return void (await note(question, { outcome: "unanswered", posted: false }));
  if (!mayJudge(guild.id)) return;
  const caps = await checkTurnCaps({ store: agentRuntime()!.store, guild, member, asker: place.asker, mode: "answer", channelId: place.help.id, countAnswer: false });
  if (!caps.ok) {
    const clear = QUOTE_ONLY.has(caps.reason) ? strongHit(hits) : null;
    if (clear && mayQuote(guild.id, member.id)) await quote(question, clear, "", 0);
    return;
  }
  try {
    await judge(question, hits.slice(0, CANDIDATES).map((hit) => hit.entry), titles);
  } finally {
    caps.release();
  }
}

function mayQuote(guildId: string, userId: string, now = Date.now()): boolean {
  if (quotes.size > 500) for (const [key, times] of quotes) if (times.every((at) => now - at >= 3_600_000)) quotes.delete(key);
  const key = `${guildId}:${userId}`;
  const lately = (quotes.get(key) ?? []).filter((at) => now - at < 3_600_000);
  if (lately.length >= QUOTES_PER_HOUR) return false;
  quotes.set(key, [...lately, now]);
  return true;
}

// ───────────────────────────────────────────────────────────── step 10: the judge

async function askJudge(question: Question, entries: readonly KbEntry[], titles: readonly KbTitle[]): Promise<{ said: Judgement; marks: ReturnType<typeof createMarks>; costUsd: number }> {
  const nonce = newNonce();
  const marks = createMarks();
  const block = (text: string): string => untrustedBlock({ source: "other", text }, nonce);
  const others = titles.filter((title) => !entries.some((entry) => entry.id === title.id));
  const user = [
    "The message:",
    // a mark that a member typed is none
    block(withoutMarks(question.text)),
    entries.length ? "Saved entries in full:" : "No saved entry shares words with it.",
    ...entries.map((entry) => block(`entry ${entry.id}: ${marks.hide(entry.id, entry.question)}\n${marks.hide(entry.id, entry.body)}`)),
    ...(others.length ? ["Titles of other entries:", block(others.map((title) => `${title.id}: ${withoutMarks(titleOf(title))}`).join("\n"))] : []),
  ].join("\n");
  countJudged(question.place.guild.id);
  const { text, costUsd } = await askClaude({ job: "answer", system: HELP_DESK, stableSystem: true, user, answerTokens: 500, schema: others.length ? JUDGE_SCHEMA : LAST_JUDGE_SCHEMA, guildId: question.place.guild.id });
  return { said: judgement.parse(extractJson(text)), marks, costUsd };
}

async function judge(question: Question, candidates: readonly KbEntry[], titles: readonly KbTitle[]): Promise<void> {
  const { place } = question;
  const { guild, store } = place;
  let shown = candidates;
  let { said, marks, costUsd } = await askJudge(question, shown, titles);
  if (said.verdict === "look") {
    // only titles that were in the list, and their entries as they are now
    const wanted = said.entries.filter((id) => titles.some((title) => title.id === id)).slice(0, LOOKS);
    const found = (await Promise.all(wanted.map((id) => store.get(guild.id, id)))).filter((entry): entry is KbEntry => !!entry && visibleHere(entry, MEMBERS));
    if (found.length && mayJudge(guild.id)) {
      shown = found;
      const again = await askJudge(question, shown, []);
      ({ said, marks } = again);
      costUsd += again.costUsd;
    }
    // it can't choose from a list twice
    if (said.verdict === "look") said = { ...said, verdict: "no_answer" };
  }
  const gist = cut(said.gist.replace(/\s+/g, " ").trim(), 120);
  switch (said.verdict) {
    case "answer": {
      // an id it was never given is none
      const cited = shown.filter((entry) => said.entries.includes(entry.id) && visibleHere(entry, MEMBERS));
      if (!cited.length) return sayLine(question, { line: NO_ANSWER, about: "question", outcome: "unanswered", gist });
      const { settings } = await place.client.guildConfig.get(guild.id);
      const grounded = groundAnswer({ answer: said.answer, question: question.text, cited, marks, blockedWords: settings.moderation.blockedWords });
      if (grounded.ok) return post(question, cited, `${grounded.text}\n${sourceLine(guild, cited[0]!, place.channel)}`, "answered", gist, costUsd);
      logger.info({ guildId: guild.id, entries: cited.map((entry) => entry.id), why: grounded.why }, "an answer in a help channel said more than its entry: the entry is quoted instead");
      return quote(question, cited[0]!, gist, costUsd);
    }
    case "no_answer":
      return sayLine(question, { line: NO_ANSWER, about: "question", outcome: "unanswered", gist });
    case "person":
      return sayLine(question, { line: topicLine(A_PERSON), about: "question", outcome: "to_staff", gist });
    default:
      return;
  }
}

// ───────────────────────────────────────────────────────────── what is posted

/** the message a stored question belongs to: a forum's opening post, else the one that says the most */
function mainOf(messages: readonly Message<true>[]): Message<true> {
  const says = (message: Message<true>): number => fold(message.content).length;
  return opening(messages) ?? messages.reduce((best, one) => (says(one) >= says(best) ? one : best));
}

/** only the words of the message that the row names are kept: when their author deletes it, all of them go */
async function note({ place, messages }: Question, what: Pick<NewKbQuestion, "outcome" | "posted"> & Partial<NewKbQuestion>) {
  if (place.hidden) return null;
  const main = mainOf(messages);
  const words = cut([...(opening(messages) ? [place.channel.name] : []), main.content].join("\n").trim(), TEXT_MAX);
  return place.store.questions.note({ guildId: place.guild.id, channelId: place.channel.id, messageId: main.id, userId: place.member.id, turnId: null, question: words, gist: "", ...what });
}

/** none of the question's messages was deleted meanwhile */
async function stillStands({ place, messages }: Question): Promise<boolean> {
  const there = await Promise.all(
    messages.map((message) =>
      place.channel.messages.fetch({ message: message.id, force: true }).then(
        () => true,
        (err: unknown) => discordCode(err) !== 10008,
      ),
    ),
  );
  return !there.includes(false);
}

/** Claude took its seconds: the question is still there, ZARU may still answer here, and the entries are as they were */
async function mayStill(question: Question, cited: readonly KbEntry[]): Promise<boolean> {
  const { place, last } = question;
  const entries = Promise.all(cited.map((entry) => place.store.get(place.guild.id, entry.id)));
  const [stands, now, fresh] = await Promise.all([stillStands(question), placeOf(last), entries]);
  if (!stands || !now || now === "staff" || now.help.mode !== "answer") return false;
  return fresh.every((entry, i) => !!entry && visibleHere(entry, MEMBERS) && entry.updatedAt.getTime() === cited[i]!.updatedAt.getTime());
}

const watches = ({ place }: Question): boolean => place.help.mode !== "answer";

/** the entry's own words, when Claude can't be asked or said more than stands there */
async function quote(question: Question, entry: KbEntry, gist: string, costUsd: number): Promise<void> {
  const { guild, client, channel } = question.place;
  try {
    checkPostText({ settings: (await client.guildConfig.get(guild.id)).settings }, entry.body);
  } catch {
    // the rules for links may be stricter than on the day it was saved
    logger.warn({ guildId: guild.id, entryId: entry.id }, "a saved answer may not be posted any more, so it wasn't");
    return void (await note(question, { outcome: "unanswered", posted: false, gist, entryIds: [entry.id] }));
  }
  const body = cut(entry.body, QUOTE_MAX).split("\n").map((line) => `> ${line}`).join("\n");
  return post(question, [entry], `From the server's saved answers:\n${body}\n${sourceLine(guild, entry, channel, "saved answer")}`, "quoted", gist, costUsd);
}

function newTurnId(): string {
  let id = "";
  for (let i = 0; i < 12; i++) id += randomInt(36).toString(36);
  return id;
}

const answerRow = (questionId: number): ActionRowBuilder<ButtonBuilder> =>
  new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder().setCustomId(`${KB_PREFIX}ok:${questionId}`).setLabel("Solved").setStyle(ButtonStyle.Success),
    new ButtonBuilder().setCustomId(`${KB_PREFIX}no:${questionId}`).setLabel("Still need help").setStyle(ButtonStyle.Secondary),
  );

async function post(question: Question, cited: readonly KbEntry[], content: string, outcome: Extract<KbOutcome, "answered" | "quoted">, gist: string, costUsd: number): Promise<void> {
  const { place, last, text } = question;
  const { guild, channel, member, store } = place;
  const entryIds = cited.map((entry) => entry.id);
  if (watches(question)) return void (await note(question, { outcome, posted: false, gist, entryIds }));
  if (!(await mayStill(question, cited))) return;
  // somebody was faster: no answer is better than one too many
  if (!takeAnswerPlace(guild.id, member.id, place.help.id, outcome === "answered" ? "answer" : "line")) return;
  const turnId = newTurnId();
  const row = await note(question, { outcome, posted: false, gist, entryIds, turnId });
  const said = await last.reply({ content, components: row ? [answerRow(row.id)] : [], allowedMentions: NO_PINGS });
  rememberAnswer(said.id, { turnId, guildId: guild.id, userId: member.id, at: Date.now() });
  const turns = agentRuntime()!.store.turns;
  await Promise.all([
    row && store.questions.update(guild.id, row.id, { posted: true, replyMessageId: said.id }),
    store.touch(guild.id, entryIds),
    // it counts like every other answer of the day, and a reply to it goes on from here
    turns.start({ id: turnId, guildId: guild.id, channelId: channel.id, userId: member.id, mode: "answer", entry: "ai_channel", parentTurnId: null, question: cut(text, 300) }).then(async () => {
      await turns.finish(turnId, guild.id, { status: "answered", answer: cut(content, 500), model: null, requests: costUsd > 0 ? 1 : 0, tools: [], webSearches: 0, costUsd, tainted: true, sensitive: false, planId: null, ms: 0 });
      await turns.linkMessages(turnId, guild.id, channel.id, [said.id]);
    }),
  ]).catch((err: unknown) => logger.warn({ err, guildId: guild.id, turnId }, "an answer in a help channel stands, but not everything about it could be stored"));
}

type Line = { line: string; about: ContactAbout; outcome: Extract<KbOutcome, "unanswered" | "to_staff">; gist?: string; topic?: string };

/** one of ZARU's own short lines, with the way to staff. At most one in half an hour for each member */
async function sayLine(question: Question, { line, about, outcome, gist = "", topic }: Line): Promise<void> {
  const { place, last, text } = question;
  const { client, guild, channel, member, store } = place;
  const what = { outcome, gist, ...(topic ? { topic } : {}) };
  const { settings } = await client.guildConfig.get(guild.id);
  const route = watches(question) ? null : await routeOf(client, guild, settings, member.user);
  const helper = outcome === "unanswered" ? helperHere(place) : null;
  if (!watches(question) && !(await mayStill(question, []))) return;
  // without anybody to go to, the line would help nobody. No await in here: the member's half hour is only used up when there is a place
  if (watches(question) || (!route && !helper) || hadLine(guild.id, member.id) || !takeAnswerPlace(guild.id, member.id, place.help.id, "line")) {
    return void (await note(question, { ...what, posted: false }));
  }
  mayHaveLine(guild.id, member.id);
  const row = await note(question, { ...what, posted: false });
  const ref = row ? `q-${row.id}` : keepWords({ guildId: guild.id, userId: member.id, text, channelId: channel.id, messageId: last.id });
  const ping = helper && onceIn(pinged, place.help.id, PING_MS) ? helper : null;
  const allowedMentions: MessageMentionOptions = ping ? { parse: [], roles: [ping], repliedUser: false } : NO_PINGS;
  const said = await last.reply({ content: `${line}${ping ? ` <@&${ping}>` : ""}`, components: route ? staffRow(ref, about) : [], allowedMentions }).catch((err: unknown) => {
    forgetLine(guild.id, member.id);
    throw err;
  });
  rememberAnswer(said.id, { turnId: null, guildId: guild.id, userId: member.id, at: Date.now() });
  if (row) await store.questions.update(guild.id, row.id, { posted: true, replyMessageId: said.id });
}

/** the helper role, while it exists and ZARU may ping it here */
function helperHere({ guild, channel, settings }: Place): string | null {
  const role = settings.helperRoleId ? guild.roles.cache.get(settings.helperRoleId) : undefined;
  return role && role.id !== guild.id && canPing(guild.members.me, role, channel) ? role.id : null;
}
