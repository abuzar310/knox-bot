// What Claude is given for one turn (design.md §1.3): <zaru_context> as a system block, and one user message with the
// asker's notes, pictures, words and what they reply to. Code decides what is trusted: everything another person wrote
// sits in an <untrusted> block with this turn's nonce, with its links broken, and taints the turn.
import type Anthropic from "@anthropic-ai/sdk";
import { GuildMember, type Attachment, type ChatInputCommandInteraction, type GuildTextBasedChannel, type Message, type MessageComponentInteraction, type ModalSubmitInteraction } from "discord.js";
import type { GuildSettings } from "@knox/config";
import type { KnoxClient } from "../../../client.js";
import { logger } from "../../../logger.js";
import type { PermissionRoleRow } from "../../../types.js";
import { CHAT_LOOKBACK, loadRecentChat, renderChatLine, type ChatMessage } from "../../assistant/chat.js";
import { componentWords, embedWords } from "../../message-words.js";
import { aiReadSlot } from "../batch.js";
import { interactionOf, messageOf, withoutLabel } from "../entry.js";
import { audienceCovers, nonStaffCanView } from "../gate.js";
import { aiStaysOut, hiddenAuthors } from "../reach.js";
import { canRead } from "../resolve.js";
import { cleanText, cut, newNonce, oneLine, stripTrustedTags, untrustedBlock } from "../sanitize.js";
import type { AgentStore, Asker, AttachmentRef, TurnEntry, UntrustedSource, UntrustedText } from "../types.js";
import { attachedFiles, type AttachedFiles } from "./files.js";
import { buildHeader } from "./header.js";
import { filesOf, readReplyChain, type ChainHop, type ReplyChain } from "./reply-chain.js";
import { soon } from "./soon.js";

/** what gives ZARU a reply of its own: a command, a press on a button, a choice from a list, a sent form */
export type TurnInteraction = ChatInputCommandInteraction | MessageComponentInteraction | ModalSubmitInteraction;

export type TurnSource =
  | { kind: "message"; message: Message }
  // of a press or a form only one that has its own reply: after deferUpdate or update the answer would overwrite the message the button sits on
  | { kind: "interaction"; interaction: TurnInteraction; attachment: Attachment | null }
  | Continuation;

/**
 * The asker changes something of theirs that still waits, like a card, with a typed reply or a form. The turn's `text` is
 * the new words alone. Who can read the answer comes from the reply it gets: private only after a form or press whose own
 * reply is private, whatever the old request was
 */
export type Continuation = {
  kind: "continuation";
  from: MessageComponentInteraction<"cached"> | ModalSubmitInteraction<"cached"> | Message<true>;
  /** the asker's message the first request came in; null when it was a command or is gone */
  original: Message | null;
  /** what a new card keeps as its instruction, when that is more than the new words */
  instruction?: string;
  /** lines for <zaru_context>, built by code from ids, numbers and fixed words. An id in them counts as seen only when it is in seenIds */
  facts: string[];
  /** the old request and what ZARU had made of it: conversation when clean, untrusted when not. At most 16,000 characters */
  earlier: { text: string; tainted: boolean } | null;
  parentTurnId: string;
  /** how the turn starts; what is read for it can only add to this */
  tainted: boolean;
  taintSources: string[];
  sensitive: boolean;
  seenIds: string[];
  /** the files of the first request; those of the new message come on top */
  attachments: AttachmentRef[];
  forceCard: boolean;
  /** the waiting plan that a new one replaces */
  editsPlan: string | null;
  /** when the first request was made, ms */
  askedAt: number;
};

export type RerunKind = "again" | "deep" | "short" | "easy" | "long";

/** the same question once more, from a button under its answer: always an answer turn, whoever presses */
export type Rerun = {
  kind: RerunKind;
  /** the first turn of this question; it becomes the parent */
  root: string;
  /** the message the question came in; null after /ask */
  question: Message | null;
  /** the other messages, when the question came in several */
  earlier: readonly Message[];
  /** the answer the button stands under; "" when there was none */
  oldAnswer: string;
  /** left out of the recent chat: the question and the old answer */
  skip: readonly string[];
  /** a line that only the presser sees */
  tell(line: string): Promise<void>;
  /** the new answer stands */
  done(): Promise<void>;
};

export type BuiltContent = {
  /** system[1]: <zaru_context> for this turn */
  context: Anthropic.Beta.BetaTextBlockParam;
  content: Anthropic.Beta.BetaContentBlockParam[];
  tainted: boolean;
  taintSources: string[];
  nonce: string;
  parentTurnId: string | null;
  /** the asker's own attachments */
  attachments: AttachmentRef[];
  askedAt: number;
  /** ids in <zaru_context>, the asker's own words and the code-written attributes of untrusted blocks (author, channel, message ids); never ids that only appear inside others' text */
  seenIds: string[];
  /** no web pages are read in this turn */
  noFetch?: boolean;
};

export type ContentInput = {
  client: KnoxClient;
  asker: Asker;
  source: TurnSource;
  /** the asker's words, without "zaru," or the prefix */
  text: string;
  entry: TurnEntry;
  settings: GuildSettings;
  rows: readonly PermissionRoleRow[];
  store: AgentStore;
  /** checkTurnCaps' searchesLeft: 0 when a cap holds web search back, null when it is switched off */
  searchesLeft: number | null;
  /** as in AgentTurnInput */
  rerun?: Rerun;
  burst?: readonly Message[];
  skipIds?: readonly string[];
  /** the turn was asked to think harder, and may */
  deep?: boolean;
  /** trusted lines for <zaru_context> */
  areaLines?: readonly string[];
  /** server lookups this answer may make, when not the usual number */
  maxReads?: number;
  now?: Date;
};

const REQUEST_MAX = 4_000;
/** what a changed card brings along: its steps, some with a long text */
const EARLIER_MAX = 16_000;
const MAX_NOTES = 10;
const MAX_LESSONS = 20;
/** the asker's last requests a staff turn sees, so "same for her" needs no Discord reply */
const EARLIER_TURNS = 4;
const EARLIER_MINUTES = 120;

const idsIn = (text: string): string[] => text.match(/(?<!\d)\d{17,20}(?!\d)/g) ?? [];

/** characters nobody sees, except the line break and what joins letters and emoji (U+200C, U+200D, U+FE0F) */
const UNSEEN = /(?![\n\u200C\u200D\uFE0F])[\p{Cc}\p{Cf}\p{Co}\p{Cs}\uFE00-\uFE0F\u{E0100}-\u{E01EF}\u{E0000}-\u{E007F}\u034F\u115F\u1160\u3164\uFFA0]/gu;

/**
 * The asker's own words as they typed them (12² stays 12², a joined emoji stays one), with their links whole, so a page
 * they pasted can be read. Only when the cleaned text shows one of ZARU's own tags is that text used instead.
 */
function ownWords(text: string, max: number): string {
  const clean = cleanText(text, Infinity);
  const safe = stripTrustedTags(clean);
  const typed = safe === clean ? stripTrustedTags(text.replace(/\r\n?/g, "\n").replace(/\t/g, " ").replace(UNSEEN, "")) : safe;
  return cut(typed, max).trim();
}

async function placeOf(client: KnoxClient, source: TurnSource, userId: string): Promise<{ channel: GuildTextBasedChannel; member: GuildMember }> {
  const from = (messageOf(source) ?? interactionOf(source))!;
  const guild = from.guild;
  if (!guild) throw new Error("the AI answers in servers only");
  const channel = from.channel ?? (from.channelId ? await client.channels.fetch(from.channelId) : null);
  if (!channel || channel.isDMBased() || !channel.isTextBased()) throw new Error("the channel of an AI request could not be read");
  const member = from.member instanceof GuildMember ? from.member : (guild.members.cache.get(userId) ?? (await guild.members.fetch(userId)));
  return { channel, member };
}

/** authorIds: who wrote those lines, as Discord says, so a lookup may use them */
type RecentChat = { text: string; authorIds: string[] };
const NO_CHAT: RecentChat = { text: "", authorIds: [] };

/** the last messages of the channel, for a member's "this" and "that"; empty when they (or ZARU) can't read back, or the AI stays out of it */
async function recentChat(client: KnoxClient, member: GuildMember, channel: GuildTextBasedChannel, skipIds: readonly string[]): Promise<RecentChat> {
  try {
    if (!(await canRead(member, channel)) || (await aiStaysOut(channel))) return NO_CHAT;
    const hidden = await hiddenAuthors(channel.guild, "answer", member.id);
    await aiReadSlot();
    const { window } = await soon(loadRecentChat(client, channel, { skipIds, skipAuthors: hidden }));
    // loadRecentChat keeps what has words; it fetched the rest too, and a picture on its own is put back in its place. So
    // is a post that says everything in its embed's fields or its components, as many webhooks and bots do
    const { cache } = channel.messages;
    const parts = (id: string): string[] => {
      const m = cache.get(id);
      return m ? [m.content.trim() ? "" : componentWords(m.components).text, ...m.embeds.slice(0, 3).map((embed) => embedWords(embed.data))].filter(Boolean) : [];
    };
    const wordless = [...cache.values()].filter((m) => !m.partial && !skipIds.includes(m.id) && !hidden.has(m.author.id) && !m.content.trim() && !window.some((line) => line.id === m.id) && (m.attachments.size > 0 || parts(m.id).length > 0));
    const lines: ChatMessage[] = [...window, ...wordless.map((m) => ({ id: m.id, authorId: m.author.id, authorName: m.member?.displayName ?? m.author.username, content: "", embeds: [], controls: [] }))]
      .sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1))
      .slice(-CHAT_LOOKBACK);
    // who is who comes first and from Discord. A name is in quotes and a message on one line, so neither can pass for another person's line
    const byWebhook = (line: ChatMessage): boolean => {
      const m = cache.get(line.id);
      return !!m?.webhookId && m.webhookId !== m.applicationId;
    };
    const who = (line: ChatMessage): string => {
      if (line.authorId === client.user?.id) return "you (ZARU)";
      if (line.authorId === member.id) return `<@${line.authorId}> (the asker)`;
      return `${byWebhook(line) ? "webhook" : `<@${line.authorId}>`} "${oneLine(line.authorName, 40)}"`;
    };
    const text = lines
      .map((line) => renderChatLine(undefined, { ...line, authorName: who(line), content: `${filesOf(cache.get(line.id))} ${line.content}`, embeds: parts(line.id).map((description) => ({ description })) }).replace(/\s+/g, " "))
      .join("\n");
    return { text, authorIds: lines.filter((line) => !byWebhook(line)).map((line) => line.authorId) };
  } catch (err) {
    logger.debug({ err, channelId: channel.id }, "recent chat could not be read for an AI answer");
    return NO_CHAT;
  }
}

/**
 * The asker's own last requests in a staff turn, oldest first. Their words are theirs; ZARU's answer is only shown when that
 * turn had read nobody else's words and everyone reading along may know it. Another channel's only when this one's readers can open it.
 */
async function earlierTurns(input: ContentInput, channel: GuildTextBasedChannel, publicReply: boolean, shown: string, repliedTurn: string | null): Promise<string[]> {
  const { asker, store } = input;
  const now = (input.now ?? new Date()).getTime();
  try {
    const rows = await soon(store.turns.recent(asker.guildId, { userId: asker.userId, mode: "agent", sinceMinutes: EARLIER_MINUTES, limit: EARLIER_TURNS }));
    // what was asked where the AI may no longer read stays there
    const free = new Set<string>();
    for (const id of new Set(rows.map((row) => row.channelId))) {
      const place = channel.guild.channels.cache.get(id);
      if (place && (await aiStaysOut(place))) free.add(id);
    }
    return rows.reverse().flatMap((row) => {
      if (free.has(row.channelId)) return [];
      const place = channel.guild.channels.cache.get(row.channelId);
      if (row.channelId !== channel.id && !(place && (!publicReply || audienceCovers(place, channel)))) return [];
      const asked = ownWords(withoutLabel(row.question), 300);
      if (!asked || row.id === repliedTurn || shown.includes(asked)) return [];
      const minutes = Math.max(0, Math.round((now - row.createdAt.getTime()) / 60_000));
      // a private answer was never judged for who else may read it
      const mayShow = row.status !== undefined && row.tainted === false && !(publicReply && (row.sensitive || row.entry.startsWith("slash_")));
      return [`the asker, ${minutes} min ago${row.channelId === channel.id ? "" : ` in <#${row.channelId}>`}: ${asked}`, mayShow && row.answer ? `you, then: ${ownWords(row.answer, 500)}` : "you, then: (answered, not shown here)"];
    });
  } catch (err) {
    logger.debug({ err, guildId: asker.guildId }, "the asker's earlier requests could not be read");
    return [];
  }
}

/** one file, whatever signature its Discord link carries at the moment */
const fileOf = (url: string): string => url.split("?")[0]!;

/** something another person wrote (or a picture or file) comes with the request */
function taintedByOthers(chain: ReplyChain | null, files: AttachedFiles): boolean {
  return files.pictures > 0 || files.texts > 0 || !!chain?.repliedText || !!chain?.hops.some((hop) => hop.kind !== "asker" && hop.kind !== "zaru");
}

export async function buildTurnContent(input: ContentInput): Promise<BuiltContent> {
  const { client, asker, source, settings, store } = input;
  const agent = asker.mode === "agent";
  const nonce = newNonce();
  const { channel, member } = await placeOf(client, source, asker.userId);
  const { rerun } = input;
  const carried = source.kind === "continuation" ? source : null;
  const interaction = interactionOf(source);
  // a command answered only to the asker is private; anything uncertain counts as public
  const publicReply = interaction?.ephemeral !== true;

  // the messages this request is made of, in the order their files are numbered: only the asker's own ever count as theirs
  const mine = (m: Message | null | undefined): m is Message => m?.author.id === asker.userId;
  const typed = messageOf(source);
  const original = mine(carried?.original) ? carried!.original! : null;
  const asked = [...(rerun?.earlier ?? input.burst ?? []), rerun ? rerun.question : typed].filter(mine);
  const own = [
    ...[...asked, ...(original ? [original] : [])].flatMap((m) => [...m.attachments.values()].map((file) => ({ file, messageId: m.id }))),
    ...(source.kind === "interaction" && source.attachment ? [{ file: source.attachment, messageId: source.interaction.id }] : []),
  ];
  const attachments: AttachmentRef[] = own.map(({ file, messageId }) => ({ url: file.url, name: file.name, contentType: file.contentType, size: file.size, authorId: asker.userId, messageId }));
  // what the first request brought stays usable when its message is gone
  const kept = (carried?.attachments ?? []).filter((ref) => ref.authorId === asker.userId && !attachments.some((file) => fileOf(file.url) === fileOf(ref.url)));

  const taints = new Set<string>();
  const seen = new Set<string>();
  const untrusted = (source: UntrustedSource, u: Omit<UntrustedText, "source">, taint: string): string => {
    taints.add(taint);
    for (const id of [u.authorId, u.channelId, u.messageId]) if (id) seen.add(id);
    return untrustedBlock({ ...u, source }, nonce);
  };

  // of several messages the first that replies to something; what a change to a card is about stands in the first request
  let chain: ReplyChain | null = null;
  let chainIn = channel.id;
  for (const message of carried ? (original ? [original] : []) : asked) {
    if (chain?.replied) break;
    const where = message.channelId === channel.id ? channel : (message.channel as GuildTextBasedChannel);
    chainIn = where.id;
    chain = await readReplyChain({ message, channel: where, askerId: asker.userId, botId: client.user!.id, mode: asker.mode, store });
  }
  const parentTurnId = rerun?.root ?? carried?.parentTurnId ?? chain?.parentTurnId ?? null;
  const oldAnswer = rerun ? cut(rerun.oldAnswer.trim(), REQUEST_MAX) : "";
  const [header, memories, files, recent] = await Promise.all([
    buildHeader({
      client,
      channel,
      member,
      asker,
      entry: input.entry,
      replied: chain?.replied ?? null,
      text: input.text,
      earlier: (chain?.hops ?? []).filter((hop) => hop.kind === "asker").map((hop) => hop.text),
      followsUp: !agent && chain?.replied?.authorId === client.user?.id && !!chain?.hops.some((hop) => hop.kind === "asker"),
      settings,
      rows: input.rows,
      store,
      searchesLeft: input.searchesLeft,
      publicReply,
      areaLines: input.areaLines,
      facts: carried?.facts,
      rerun: rerun && oldAnswer ? rerun.kind : input.deep ? "asked" : undefined,
      maxReads: input.maxReads,
      now: input.now ?? new Date(),
    }),
    soon(store.memories.list(asker.guildId, "self", asker.userId, { limit: MAX_NOTES })).catch((err: unknown) => {
      logger.warn({ err, guildId: asker.guildId }, "what a member asked ZARU to remember could not be read");
      return [];
    }),
    // "and what does the second line in it say?" still means the picture or file they had asked about. Staff send it again: a
    // file would put every step of the turn on a card
    attachedFiles({
      own: own.map(({ file, messageId }) => ({ file, messageId, authorId: asker.userId })),
      replied: (chain?.attachments ?? []).map((file) => ({ file, messageId: chain?.replied?.messageId, authorId: chain?.replied?.authorId ?? undefined })),
      earlier: agent ? [] : (chain?.askedAbout ?? []).map((file) => ({ file, authorId: asker.userId })),
      text: input.text,
      mode: asker.mode,
      job: agent ? "agent" : input.deep ? "deep" : "answer",
      nonce,
    }),
    agent ? Promise.resolve(NO_CHAT) : recentChat(client, member, channel, [...asked, ...(typed ? [typed] : []), ...(original ? [original] : [])].map((m) => m.id).concat(rerun?.skip ?? [], input.skipIds ?? [])),
  ]);

  const content: Anthropic.Beta.BetaContentBlockParam[] = [];
  const say = (text: string) => void content.push({ type: "text", text });

  // 1. notes: facts, never instructions
  const trusted = memories.filter((row) => !row.originTainted);
  // the owner wrote the lessons for the staff: where members read along they are marked, and an answer there about what
  // someone else wrote goes without them (server_faq still has them, behind [Show me])
  const inTheOpen = publicReply && nonStaffCanView(channel, input.rows);
  const lessons = agent && !(inTheOpen && (carried?.tainted || taintedByOthers(chain, files))) ? (settings.features.staffLessons ?? []).slice(-MAX_LESSONS) : [];
  const from = inTheOpen ? "from the server owner, staff only" : "from the server owner";
  const notes = [...trusted.map((row) => `- the asker asked you to remember: ${oneLine(row.text, 300)}`), ...lessons.map((lesson) => `- ${from}: ${oneLine(lesson.text, 400)}`)];
  if (notes.length) say(`<notes>\n${notes.join("\n")}\n</notes>`);
  // saved while others' words were in view, so perhaps not the asker's idea. Staff turns leave them out: one such note would
  // put every step on a card and refuse some for good. my_memory still lists them
  const doubtful = agent ? [] : memories.filter((row) => row.originTainted);
  if (doubtful.length) say(untrusted("memory", { text: doubtful.map((row) => `- ${oneLine(row.text, 300)}`).join("\n") }, "a saved note"));
  const used = [...trusted, ...doubtful];
  if (used.length) void store.memories.touch(asker.guildId, used.map((row) => row.id)).catch(() => undefined);

  // 2. pictures and files come before the question
  content.push(...files.blocks);
  if (files.pictures) taints.add("a picture");
  if (files.texts) taints.add("a file");
  if (kept.length) say(`Files from the asker's first request, not shown here; a step can still use them:\n${kept.map((file, i) => `- attachment ${attachments.length + i + 1} "${oneLine(file.name, 60).replace(/"/g, "'")}" from the asker`).join("\n")}`);

  // 3. the asker's words, which are said last
  const request = ownWords(input.text, REQUEST_MAX);
  for (const id of idsIn(request)) seen.add(id);

  // 4. what they asked before and what the request replies to, oldest first
  const hops = (chain?.hops ?? []).map((hop) => hopLine(hop, chainIn));
  const changes = carried?.earlier ? ownWords(carried.earlier.text, EARLIER_MAX) : "";
  const earlier = agent ? await earlierTurns(input, channel, publicReply, [...hops, changes].join("\n"), parentTurnId) : [];
  for (const line of earlier) if (line.startsWith("the asker,")) for (const id of idsIn(line)) seen.add(id);
  const talk = [...earlier, ...(earlier.length && hops.length ? ["what this request replies to:"] : []), ...hops, ...(changes && !carried?.earlier?.tainted ? ["what this request changes:", changes] : [])];
  if (talk.length) say(`<conversation>\n${talk.join("\n")}\n</conversation>`);
  if (changes && carried?.earlier?.tainted) say(untrusted("zaru_answer", { text: changes }, carried.taintSources[0] ?? "an earlier answer of mine"));
  // 5. the replied-to message, when someone else wrote it
  if (chain?.repliedText) {
    const { text, authorId, messageId } = chain.repliedText;
    say(untrusted("replied_message", { text, authorId, messageId }, `messages by <@${authorId}> in <#${chainIn}>`));
  }
  // 6. members only: what was said here just now
  if (recent.text) {
    say(untrusted("recent_chat", { text: recent.text, channelId: channel.id }, `messages in <#${channel.id}>`));
    for (const id of recent.authorIds) seen.add(id);
  }
  // 7. the answer a button stands under
  if (oldAnswer) say(untrusted("zaru_answer", { text: oldAnswer }, "an earlier answer of mine"));
  // 8. the request itself
  say(`<request from="<@${asker.userId}>">${request || "(no words)"}</request>`);

  for (const id of [...header.ids, ...(carried?.seenIds ?? [])]) seen.add(id);
  for (const source of carried?.taintSources ?? []) taints.add(source);
  return {
    context: { type: "text", text: header.text },
    content,
    tainted: taints.size > 0 || !!carried?.tainted,
    taintSources: [...taints],
    nonce,
    parentTurnId,
    attachments: [...attachments, ...kept],
    // a button is pressed now, whenever the question was written
    askedAt: carried?.askedAt ?? (rerun && typed ? (input.now ?? new Date()).getTime() : (typed ?? interaction)!.createdTimestamp),
    seenIds: [...seen],
    // a file may hold links of its own
    ...(files.texts ? { noFetch: true } : {}),
  };

  function hopLine(hop: ChainHop, channelId: string): string {
    if (hop.kind === "asker") {
      const words = ownWords(hop.text, REQUEST_MAX);
      for (const id of idsIn(words)) seen.add(id);
      return `the asker, earlier: ${words}`;
    }
    // ZARU's own words to this same asker; the ids in them were Claude's to type, so they still need a lookup
    if (hop.kind === "zaru") return `you, earlier: ${ownWords(hop.text, REQUEST_MAX)}`;
    const { text, authorId, messageId } = hop;
    return untrusted(hop.kind, { text, authorId, messageId }, hop.kind === "zaru_answer" ? "an earlier answer of mine" : `messages by <@${authorId}> in <#${channelId}>`);
  }
}
