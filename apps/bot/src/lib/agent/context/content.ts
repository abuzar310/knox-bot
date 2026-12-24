// What Claude is given for one turn (design.md §1.3): <zaru_context> as a system block, and one user message with the
// asker's notes, pictures, words and what they reply to. Code decides what is trusted: everything another person wrote
// sits in an <untrusted> block with this turn's nonce, with its links broken, and taints the turn.
import type Anthropic from "@anthropic-ai/sdk";
import { GuildMember, type Attachment, type ChatInputCommandInteraction, type GuildTextBasedChannel, type Message } from "discord.js";
import type { GuildSettings } from "@knox/config";
import type { KnoxClient } from "../../../client.js";
import { logger } from "../../../logger.js";
import type { PermissionRoleRow } from "../../../types.js";
import { CHAT_LOOKBACK, loadRecentChat, renderChatLine, type ChatMessage } from "../../assistant/chat.js";
import { aiReadSlot } from "../batch.js";
import { audienceCovers, nonStaffCanView } from "../gate.js";
import { canRead } from "../resolve.js";
import { cleanText, cut, newNonce, oneLine, stripTrustedTags, untrustedBlock } from "../sanitize.js";
import type { AgentStore, Asker, AttachmentRef, TurnEntry, UntrustedSource, UntrustedText } from "../types.js";
import { buildHeader } from "./header.js";
import { imageBlocks } from "./images.js";
import { filesOf, readReplyChain, type ChainHop, type ReplyChain } from "./reply-chain.js";
import { soon } from "./soon.js";

export type TurnSource = { kind: "message"; message: Message } | { kind: "interaction"; interaction: ChatInputCommandInteraction; attachment: Attachment | null };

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
  now?: Date;
};

const REQUEST_MAX = 4_000;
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
  const from = source.kind === "message" ? source.message : source.interaction;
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

/** the last messages of the channel, for a member's "this" and "that"; empty when they (or ZARU) can't read back */
async function recentChat(client: KnoxClient, member: GuildMember, channel: GuildTextBasedChannel, excludeId?: string): Promise<RecentChat> {
  try {
    if (!(await canRead(member, channel))) return NO_CHAT;
    await aiReadSlot();
    const { window } = await soon(loadRecentChat(client, channel, excludeId));
    // loadRecentChat keeps what has words; it fetched the rest too, and a picture on its own is put back in its place
    const { cache } = channel.messages;
    const wordless = [...cache.values()].filter((m) => !m.partial && m.id !== excludeId && m.attachments.size > 0 && !m.content.trim() && !window.some((line) => line.id === m.id));
    const lines: ChatMessage[] = [...window, ...wordless.map((m) => ({ id: m.id, authorId: m.author.id, authorName: m.member?.displayName ?? m.author.username, content: "", embeds: [], controls: [] }))]
      .sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1))
      .slice(-CHAT_LOOKBACK);
    // who is who comes first and from Discord. A name is in quotes and a message on one line, so neither can pass for another person's line
    const who = (line: ChatMessage): string => (line.authorId === client.user?.id ? "you (ZARU)" : `<@${line.authorId}> ${line.authorId === member.id ? "(the asker)" : `"${oneLine(line.authorName, 40)}"`}`);
    const text = lines.map((line) => renderChatLine(undefined, { ...line, authorName: who(line), content: `${filesOf(cache.get(line.id))} ${line.content}` }).replace(/\s+/g, " ")).join("\n");
    return { text, authorIds: lines.map((line) => line.authorId) };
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
    return rows.reverse().flatMap((row) => {
      const place = channel.guild.channels.cache.get(row.channelId);
      if (row.channelId !== channel.id && !(place && (!publicReply || audienceCovers(place, channel)))) return [];
      const asked = ownWords(row.question, 300);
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

/** something another person wrote (or a picture) comes with the request */
function taintedByOthers(chain: ReplyChain | null, pictures: unknown): boolean {
  return !!pictures || !!chain?.repliedText || !!chain?.hops.some((hop) => hop.kind !== "asker" && hop.kind !== "zaru");
}

export async function buildTurnContent(input: ContentInput): Promise<BuiltContent> {
  const { client, asker, source, settings, store } = input;
  const agent = asker.mode === "agent";
  const nonce = newNonce();
  const { channel, member } = await placeOf(client, source, asker.userId);
  const message = source.kind === "message" ? source.message : null;
  // a command answered only to the asker is private; anything uncertain counts as public
  const publicReply = source.kind === "message" || source.interaction.ephemeral !== true;

  const own = message ? [...message.attachments.values()] : source.kind === "interaction" && source.attachment ? [source.attachment] : [];
  const attachments: AttachmentRef[] = own.map((file) => ({
    url: file.url,
    name: file.name,
    contentType: file.contentType,
    size: file.size,
    authorId: asker.userId,
    messageId: message?.id ?? (source as { interaction: ChatInputCommandInteraction }).interaction.id,
  }));

  const taints = new Set<string>();
  const seen = new Set<string>();
  const untrusted = (source: UntrustedSource, u: Omit<UntrustedText, "source">, taint: string): string => {
    taints.add(taint);
    for (const id of [u.authorId, u.channelId, u.messageId]) if (id) seen.add(id);
    return untrustedBlock({ ...u, source }, nonce);
  };

  const chain: ReplyChain | null = message ? await readReplyChain({ message, channel, askerId: asker.userId, botId: client.user!.id, store }) : null;
  const [header, memories, pictures, recent] = await Promise.all([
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
      now: input.now ?? new Date(),
    }),
    soon(store.memories.list(asker.guildId, "self", asker.userId, { limit: MAX_NOTES })).catch((err: unknown) => {
      logger.warn({ err, guildId: asker.guildId }, "what a member asked ZARU to remember could not be read");
      return [];
    }),
    // "and what does the second line in it say?" still means the picture they had asked about. Staff send it again: a
    // picture would put every step of the turn on a card
    imageBlocks({ own, replied: chain?.attachments ?? [], earlier: agent ? [] : (chain?.askedAbout ?? []), text: input.text, mode: asker.mode }),
    agent ? Promise.resolve(NO_CHAT) : recentChat(client, member, channel, message?.id),
  ]);

  const content: Anthropic.Beta.BetaContentBlockParam[] = [];
  const say = (text: string) => void content.push({ type: "text", text });

  // 1. notes: facts, never instructions
  const kept = memories.filter((row) => !row.originTainted);
  // the owner wrote the lessons for the staff: where members read along they are marked, and an answer there about what
  // someone else wrote goes without them (server_faq still has them, behind [Show me])
  const inTheOpen = publicReply && nonStaffCanView(channel, input.rows);
  const lessons = agent && !(inTheOpen && taintedByOthers(chain, pictures.shown)) ? (settings.features.staffLessons ?? []).slice(-MAX_LESSONS) : [];
  const from = inTheOpen ? "from the server owner, staff only" : "from the server owner";
  const notes = [...kept.map((row) => `- the asker asked you to remember: ${oneLine(row.text, 300)}`), ...lessons.map((lesson) => `- ${from}: ${oneLine(lesson.text, 400)}`)];
  if (notes.length) say(`<notes>\n${notes.join("\n")}\n</notes>`);
  // saved while others' words were in view, so perhaps not the asker's idea. Staff turns leave them out: one such note would
  // put every step on a card and refuse some for good. my_memory still lists them
  const doubtful = agent ? [] : memories.filter((row) => row.originTainted);
  if (doubtful.length) say(untrusted("memory", { text: doubtful.map((row) => `- ${oneLine(row.text, 300)}`).join("\n") }, "a saved note"));
  const used = [...kept, ...doubtful];
  if (used.length) void store.memories.touch(asker.guildId, used.map((row) => row.id)).catch(() => undefined);

  // 2. pictures come before the question
  content.push(...pictures.blocks);
  if (pictures.shown) taints.add("a picture");

  // 3. the asker's words, which are said last
  const request = ownWords(input.text, REQUEST_MAX);
  for (const id of idsIn(request)) seen.add(id);

  // 4. what they asked before and what the request replies to, oldest first
  const hops = (chain?.hops ?? []).map((hop) => hopLine(hop, channel.id));
  const earlier = agent ? await earlierTurns(input, channel, publicReply, hops.join("\n"), chain?.parentTurnId ?? null) : [];
  for (const line of earlier) if (line.startsWith("the asker,")) for (const id of idsIn(line)) seen.add(id);
  if (earlier.length || hops.length) {
    say(`<conversation>\n${[...earlier, ...(earlier.length && hops.length ? ["what this request replies to:"] : []), ...hops].join("\n")}\n</conversation>`);
  }
  // 5. the replied-to message, when someone else wrote it
  if (chain?.repliedText) {
    const { text, authorId, messageId } = chain.repliedText;
    say(untrusted("replied_message", { text, authorId, messageId }, `messages by <@${authorId}> in <#${channel.id}>`));
  }
  // 6. members only: what was said here just now
  if (recent.text) {
    say(untrusted("recent_chat", { text: recent.text, channelId: channel.id }, `messages in <#${channel.id}>`));
    for (const id of recent.authorIds) seen.add(id);
  }
  // 7. the request itself
  say(`<request from="<@${asker.userId}>">${request || "(no words)"}</request>`);

  for (const id of header.ids) seen.add(id);
  return {
    context: { type: "text", text: header.text },
    content,
    tainted: taints.size > 0,
    taintSources: [...taints],
    nonce,
    parentTurnId: chain?.parentTurnId ?? null,
    attachments,
    askedAt: message?.createdTimestamp ?? (source as { interaction: ChatInputCommandInteraction }).interaction.createdTimestamp,
    seenIds: [...seen],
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
