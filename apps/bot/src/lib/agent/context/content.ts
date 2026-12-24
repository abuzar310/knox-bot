// What Claude is given for one turn (design.md §1.3): <zaru_context> as a system block, and one user message with the
// asker's notes, pictures, words and what they reply to. Code decides what is trusted: everything another person wrote
// sits in an <untrusted> block with this turn's nonce, with its links broken, and taints the turn.
import type Anthropic from "@anthropic-ai/sdk";
import { GuildMember, type Attachment, type ChatInputCommandInteraction, type GuildTextBasedChannel, type Message } from "discord.js";
import type { GuildSettings } from "@knox/config";
import type { KnoxClient } from "../../../client.js";
import { logger } from "../../../logger.js";
import type { PermissionRoleRow } from "../../../types.js";
import { loadRecentChat } from "../../assistant/chat.js";
import { aiReadSlot } from "../batch.js";
import { canRead } from "../resolve.js";
import { cleanText, newNonce, oneLine, stripTrustedTags, untrustedBlock } from "../sanitize.js";
import type { AgentStore, Asker, AttachmentRef, TurnEntry, UntrustedText } from "../types.js";
import { buildHeader } from "./header.js";
import { imageBlocks } from "./images.js";
import { readReplyChain, type ChainHop, type ReplyChain } from "./reply-chain.js";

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

/** the blocks this file writes, beside the tools' own */
type ContextSource = "memory" | "replied_message" | "reply_chain" | "zaru_answer" | "recent_chat";

const idsIn = (text: string): string[] => text.match(/(?<!\d)\d{17,20}(?!\d)/g) ?? [];

/** the asker's own words: cleaned, but with their links whole, so a page they pasted can be read */
const ownWords = (text: string, max: number): string => stripTrustedTags(cleanText(text, max)).trim();

async function placeOf(client: KnoxClient, source: TurnSource, userId: string): Promise<{ channel: GuildTextBasedChannel; member: GuildMember }> {
  const from = source.kind === "message" ? source.message : source.interaction;
  const guild = from.guild;
  if (!guild) throw new Error("the AI answers in servers only");
  const channel = from.channel ?? (from.channelId ? await client.channels.fetch(from.channelId) : null);
  if (!channel || channel.isDMBased() || !channel.isTextBased()) throw new Error("the channel of an AI request could not be read");
  const member = from.member instanceof GuildMember ? from.member : (guild.members.cache.get(userId) ?? (await guild.members.fetch(userId)));
  return { channel, member };
}

/** the last messages of the channel, for a member's "this" and "that"; empty when they (or ZARU) can't read back */
async function recentChat(client: KnoxClient, member: GuildMember, channel: GuildTextBasedChannel, excludeId?: string): Promise<string> {
  try {
    if (!(await canRead(member, channel))) return "";
    await aiReadSlot();
    return (await loadRecentChat(client, channel, excludeId)).text;
  } catch (err) {
    logger.debug({ err, channelId: channel.id }, "recent chat could not be read for an AI answer");
    return "";
  }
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
  const untrusted = (kind: ContextSource, u: Omit<UntrustedText, "source">, taint: string): string => {
    taints.add(taint);
    for (const id of [u.authorId, u.channelId, u.messageId]) if (id) seen.add(id);
    // core's list of sources covers the tools' blocks; these are the context's own
    return untrustedBlock({ ...u, source: kind as UntrustedText["source"] }, nonce);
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
      settings,
      rows: input.rows,
      store,
      searchesLeft: input.searchesLeft,
      publicReply,
      now: input.now ?? new Date(),
    }),
    store.memories.list(asker.guildId, "self", asker.userId, { limit: MAX_NOTES }).catch((err: unknown) => {
      logger.warn({ err, guildId: asker.guildId }, "what a member asked ZARU to remember could not be read");
      return [];
    }),
    imageBlocks({ own, replied: chain?.attachments ?? [], text: input.text, mode: asker.mode }),
    agent ? Promise.resolve("") : recentChat(client, member, channel, message?.id),
  ]);

  const content: Anthropic.Beta.BetaContentBlockParam[] = [];
  const say = (text: string) => void content.push({ type: "text", text });

  // 1. notes: facts, never instructions
  const kept = memories.filter((row) => !row.originTainted);
  const lessons = agent ? (settings.features.staffLessons ?? []).slice(-MAX_LESSONS) : [];
  const notes = [...kept.map((row) => `- the asker asked you to remember: ${oneLine(row.text, 300)}`), ...lessons.map((lesson) => `- from the server owner: ${oneLine(lesson.text, 400)}`)];
  if (notes.length) say(`<notes>\n${notes.join("\n")}\n</notes>`);
  const doubtful = memories.filter((row) => row.originTainted);
  if (doubtful.length) say(untrusted("memory", { text: doubtful.map((row) => `- ${oneLine(row.text, 300)}`).join("\n") }, "a saved note"));
  if (memories.length) void store.memories.touch(asker.guildId, memories.map((row) => row.id)).catch(() => undefined);

  // 2. pictures come before the question
  content.push(...pictures.blocks);
  if (agent && pictures.shown) taints.add("a picture");

  // 3. the asker's words
  const request = ownWords(input.text, REQUEST_MAX);
  say(`<request from="<@${asker.userId}>">${request || "(no words)"}</request>`);
  for (const id of idsIn(request)) seen.add(id);

  // 4. what the request replies to, oldest first
  if (chain?.hops.length) {
    const lines = chain.hops.map((hop) => hopLine(hop, channel.id));
    say(`<conversation>\n${lines.join("\n")}\n</conversation>`);
  }
  // 5. the replied-to message, when someone else wrote it
  if (chain?.repliedText) {
    const { text, authorId, messageId } = chain.repliedText;
    say(untrusted("replied_message", { text, authorId, messageId }, `messages by <@${authorId}> in <#${channel.id}>`));
  }
  // 6. members only: what was said here just now
  if (recent) say(untrusted("recent_chat", { text: recent, channelId: channel.id }, `messages in <#${channel.id}>`));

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
    return untrusted(hop.kind as ContextSource, { text, authorId, messageId }, hop.kind === "zaru_answer" ? "an earlier answer of mine" : `messages by <@${authorId}> in <#${channelId}>`);
  }
}
