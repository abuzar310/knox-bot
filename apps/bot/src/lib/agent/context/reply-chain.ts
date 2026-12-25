// What a request replies to (design.md §1.3): the messages up the reply chain, each judged by who wrote it. The asker's
// own words are theirs. An answer of ZARU's counts as ZARU's own only when it came from this same person's finished
// staff turn that had read nobody else's words; every other hop is data, so nobody can get ZARU to say something in
// an answer and have a moderator approve it by replying.
import { MessageReferenceType, MessageType, type Attachment, type GuildTextBasedChannel, type Message } from "discord.js";
import { logger } from "../../../logger.js";
import { aiReadSlot } from "../batch.js";
import { withoutLabel } from "../entry.js";
import { NOT_SHARED, aiStaysOut, hiddenAuthors } from "../reach.js";
import type { AgentMode, AgentStore } from "../types.js";
import { HELD_NOTICE } from "../ui/leak-guard.js";
import { soon } from "./soon.js";

export const MAX_HOPS = 6;
const HOP_MAX = 1_500;
const REPLIED_MAX = 4_000;

export type ChainHop = {
  /** asker: their own words; zaru: a trusted answer; the rest are other people's words and taint */
  kind: "asker" | "zaru" | "zaru_answer" | "reply_chain" | "replied_message";
  text: string;
  authorId: string;
  messageId: string;
};

export type ReplyChain = {
  /** the message replied to, when it could be read or at least named */
  replied: { messageId: string; authorId: string | null } | null;
  /** what they replied to when someone else wrote it; it has a block of its own */
  repliedText: ChainHop | null;
  /** the rest of the chain, oldest first */
  hops: ChainHop[];
  /** the AI turn being continued, if any */
  parentTurnId: string | null;
  /** the replied-to message's files */
  attachments: Attachment[];
  /** for a reply to ZARU's answer: the files of the asker's own message it answered */
  askedAbout: Attachment[];
};

const NONE: ReplyChain = { replied: null, repliedText: null, hops: [], parentTurnId: null, attachments: [], askedAbout: [] };

/** "[picture]" for each picture a message carries and "[file]" for each other file: "what is this?" may mean one */
export const filesOf = (message: Message | undefined): string => [...(message?.attachments.values() ?? [])].slice(0, 5).map((file) => (file.contentType?.startsWith("image/") ? "[picture]" : "[file]")).join(" ");

/** the message this one replies to, in the same channel; a forward or a thread's first message is not a reply */
function parentOf(message: Message): string | null {
  const ref = message.reference;
  if (!ref?.messageId || ref.type === MessageReferenceType.Forward || message.type === MessageType.ThreadStarterMessage) return null;
  if (ref.channelId !== message.channelId || (ref.guildId && ref.guildId !== message.guildId)) return null;
  return ref.messageId;
}

async function read(channel: GuildTextBasedChannel, id: string): Promise<Message | null> {
  const cached = channel.messages.cache.get(id);
  // a partial one (from a reaction or an edit) has no author or text yet
  if (cached && !cached.partial) return cached;
  try {
    await aiReadSlot();
    return await channel.messages.fetch(id);
  } catch (err) {
    logger.debug({ err, channelId: channel.id }, "a message up the reply chain could not be read");
    return null;
  }
}

/** in place of the notice that stood in the channel: its words can be looked up again, and Claude knew them a moment ago */
const SHOWN_PRIVATELY = "(this answer was shown to its asker alone and isn't repeated here: to go on from it, look the same thing up again)";

/** the Approve and Cancel buttons of a card, whose text asks for a tap; Undo, Stop and Show me sit under ordinary answers */
const CARD_BUTTON = /^knox:(?:agent:|ai:(?:ok|no):)/;

const isCard = (message: Message): boolean =>
  message.components.some((row) => "components" in row && row.components.some((c) => "customId" in c && typeof c.customId === "string" && CARD_BUTTON.test(c.customId)));

/** what a reader sees in the message: its text, what its embeds, poll and forwarded messages say, and what is attached */
function visibleText(message: Message, max: number): string {
  const parts = [message.content.trim()];
  for (const embed of message.embeds.slice(0, 5)) {
    const said = [embed.author?.name, embed.title, embed.description, ...embed.fields.slice(0, 10).map((f) => `${f.name}: ${f.value}`), embed.footer?.text].filter((s): s is string => !!s?.trim());
    if (said.length) parts.push(`[embed] ${said.join(" — ").slice(0, 1_000)}`);
  }
  if (message.poll) parts.push(`[poll] ${message.poll.question.text ?? ""}: ${[...message.poll.answers.values()].map((a) => a.text).filter(Boolean).join(" / ")}`.slice(0, 1_000));
  for (const snapshot of message.messageSnapshots?.values() ?? []) if (snapshot.content) parts.push(`[forwarded] ${snapshot.content.slice(0, 1_000)}`);
  if (message.attachments.size) parts.push(`[${message.attachments.size} file${message.attachments.size === 1 ? "" : "s"} attached]`);
  if (message.stickers?.size) parts.push("[sticker]");
  return parts.filter(Boolean).join("\n").slice(0, max) || "(no text)";
}

export async function readReplyChain(input: { message: Message; channel: GuildTextBasedChannel; askerId: string; botId: string; mode: AgentMode; store: AgentStore }): Promise<ReplyChain> {
  const { message, channel, askerId, botId, mode, store } = input;
  const firstId = parentOf(message);
  if (!firstId) return NONE;
  const guildId = channel.guild.id;
  // that it is a reply stands in the asker's own message; what it answers isn't read there
  if (await aiStaysOut(channel)) return { ...NONE, replied: { messageId: firstId, authorId: null } };
  const hidden = await hiddenAuthors(channel.guild, mode, askerId);
  const out: ReplyChain = { replied: { messageId: firstId, authorId: null }, repliedText: null, hops: [], parentTurnId: null, attachments: [], askedAbout: [] };
  const seen = new Set<string>([message.id]);

  let next: string | null = firstId;
  let answered = false;
  for (let hop = 0; next && hop < MAX_HOPS && !seen.has(next); hop++) {
    seen.add(next);
    const current: Message | null = await read(channel, next);
    if (!current) break;
    const authorId = current.author.id;
    const shared = !hidden.has(authorId);
    if (hop === 0) {
      out.replied = { messageId: current.id, authorId };
      if (shared) out.attachments = [...current.attachments.values()];
    }
    const base = { authorId, messageId: current.id };
    if (authorId === askerId && !current.webhookId) {
      // only what they typed: an embed under their message is the linked page's words
      out.hops.push({ kind: "asker", text: `${current.content.trim().slice(0, HOP_MAX)} ${filesOf(current)}`.trim() || "(no text)", ...base });
      // "and what does the second line in it say?"
      if (answered) out.askedAbout = [...current.attachments.values()];
    } else if (!shared) {
      // the asker replied to something, and hears why it isn't known what
      if (hop === 0) out.repliedText = { kind: "replied_message", text: NOT_SHARED, ...base };
      else out.hops.push({ kind: "reply_chain", text: NOT_SHARED, ...base });
    } else if (authorId === botId) {
      const turn = await soon(store.turns.byMessage(guildId, current.id)).catch((err: unknown) => {
        logger.warn({ err, guildId }, "the AI turn behind a replied-to answer could not be read: it counts as other people's words");
        return null;
      });
      if (turn && !out.parentTurnId) out.parentTurnId = turn.id;
      const own = turn?.mode === "agent" && turn.userId === askerId && !!turn.status && turn.tainted === false && !isCard(current);
      if (own) out.hops.push({ kind: "zaru", text: current.content.trim().slice(0, HOP_MAX).replace(HELD_NOTICE, SHOWN_PRIVATELY) || "(no text)", ...base });
      else out.hops.push({ kind: "zaru_answer", text: visibleText(current, HOP_MAX).replace(HELD_NOTICE, SHOWN_PRIVATELY), ...base });
      // an answer to a command, and each further part of a long one, replies to nothing: what they had asked is kept with the turn
      const had = turn?.userId === askerId && !parentOf(current) ? withoutLabel(turn.question) : "";
      if (had) out.hops.push({ kind: "asker", text: had.slice(0, HOP_MAX), ...base, authorId: askerId });
    } else if (hop === 0) {
      out.repliedText = { kind: "replied_message", text: visibleText(current, REPLIED_MAX), ...base };
    } else {
      out.hops.push({ kind: "reply_chain", text: visibleText(current, HOP_MAX), ...base });
    }
    answered = hop === 0 && authorId === botId;
    next = parentOf(current);
  }
  out.hops.reverse();
  return out;
}
