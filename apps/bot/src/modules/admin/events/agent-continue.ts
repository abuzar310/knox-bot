// Two ways to talk to ZARU's AI without its name in front (design.md §1.1): replying to one of its answers (N1), and
// @ZARU in the middle of a sentence (N2). Everything else people write to each other, and every message that a prefix,
// "zaru, …", the AI channel or the music channel already answers, passes by here unseen.
import { Events, MessageReferenceType, MessageType, type Message } from "discord.js";
import type { KnoxBoundEvent } from "../../../types.js";
import type { KnoxClient } from "../../../client.js";
import { agentReady, hasRunningTurn, isQuestion, isStop, isThanks, knownAnswer, startAgentTurn, thumbsUp, type KnownAnswer } from "../../../lib/agent/entry.js";
import { agentRuntime } from "../../../lib/agent/runtime.js";
import type { PlanRecord } from "../../../lib/agent/types.js";
import { DEFAULT_PREFIX } from "../../../lib/prefix.js";
import { prefixRouterTakes, replayedByCatchUp } from "../../../lib/prefix-message.js";
import { extractInstruction } from "./assistant.js";
import { logger } from "../../../logger.js";

const HOUR = 3_600_000;
/** how long the person who was answered can simply reply */
const OWN_REPLY_MS = 24 * HOUR;
/** and everyone else, when the reply is meant for ZARU */
const OTHERS_REPLY_MS = 10 * 60_000;

const ONLY_THE_BUTTON = "Words don't approve anything: only the **Approve** button on the card does.";
/** "approved", "haan kar do", "ok": said to a card that waits for its button */
const YES_WORDS = new Set("yes yeah yep yup y ok okay haan han ha sure approve approved confirm confirmed go ahead do it kar karo kardo krdo de chalao pls please zaru bhai bro yaar".split(" "));
const saysYes = (text: string): boolean => {
  const words = text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  return isThanks(text) || (words.length > 0 && words.every((word) => YES_WORDS.has(word)));
};

/** the message this one replies to, when ZARU wrote it */
function repliedToZaru(message: Message, botId: string): string | null {
  const ref = message.reference;
  if (message.type !== MessageType.Reply || !ref?.messageId || ref.type === MessageReferenceType.Forward || ref.channelId !== message.channelId) return null;
  const author = message.channel.messages.cache.get(ref.messageId)?.author?.id ?? message.mentions.repliedUser?.id;
  return author === botId ? ref.messageId : null;
}

/** null: not an AI answer, so cards, logs, level-ups and other posts of ZARU's never start a turn */
async function answerIn(guildId: string, messageId: string): Promise<KnownAnswer | null> {
  const known = knownAnswer(messageId);
  if (known) return known.guildId === guildId ? known : null;
  const row = await agentRuntime()?.store.turns.byMessage(guildId, messageId);
  return row ? { turnId: row.id, guildId, userId: row.userId, at: row.createdAt.getTime() + (row.ms ?? 0) } : null;
}

const APPROVE = "knox:ai:ok:";
/** which card this message is, by its [Approve] button; null when it has none (any more) */
function planOn(message: Message | null | undefined): string | null {
  for (const row of message?.components ?? []) {
    if (!("components" in row)) continue;
    for (const c of row.components) if ("customId" in c && c.customId?.startsWith(APPROVE)) return c.customId.slice(APPROVE.length);
  }
  return null;
}

/** the plan behind a card, read by the id on its button; "over" when it can't be approved any more, null when nobody can say */
async function waitingPlan(guildId: string, planId: string, messageId: string): Promise<PlanRecord | "over" | null> {
  const store = agentRuntime()?.store;
  if (!store) return null;
  try {
    const { cardNow } = await import("../../../lib/agent/change-card.js");
    const plan = await cardNow(store, guildId, planId);
    if (!plan || plan.cardMessageId !== messageId) return null;
    return plan.status === "pending" ? plan : "over";
  } catch (err) {
    logger.warn({ err, guildId, planId }, "could not look up which card a reply belongs to");
    return null;
  }
}

async function repliesRest({ guild, channelId }: Message<true>, client: KnoxClient): Promise<boolean> {
  const { loadGovernance, onList } = await import("../../../lib/agent/governance/policy-cache.js");
  const governance = await loadGovernance(client, guild.id);
  return !governance || onList(governance.policy.noFollowUpChannelIds, guild, channelId);
}

const onlyGif = (text: string): boolean => /^https?:\/\/(?:(?:www\.)?tenor\.com|(?:media\.)?giphy\.com|klipy\.com)\/\S+$/i.test(text);

export const agentContinueEvent: KnoxBoundEvent = {
  name: Events.MessageCreate,
  async execute(...args: unknown[]) {
    const message = args[0] as Message;
    if (!agentReady() || !message.guild || !message.member || message.author.bot || message.webhookId || message.system) return;
    const client = message.client as KnoxClient;
    const botId = client.user?.id;
    if (!botId) return;
    // a reply pings its author through repliedUser: only a mention that was typed counts
    const mention = new RegExp(`<@!?${botId}>`, "g");
    const mentioned = mention.test(message.content);
    const repliedId = repliedToZaru(message, botId);
    if ((!mentioned && !repliedId) || replayedByCatchUp(message.id)) return;

    const { guild, channel } = message;
    const { settings } = await client.guildConfig.get(guild.id);
    if (!settings.moduleFlags.admin) return;
    if (settings.moduleFlags.community && message.channelId === settings.features.aiChatChannelId) return;
    // there a sentence is a song to play (modules/music/events/requests.ts), unless it begins with ZARU's name
    if (settings.moduleFlags.music && message.channelId === settings.features.musicChannelId) return;
    if (prefixRouterTakes(message.content, settings.features.commandPrefix || DEFAULT_PREFIX, client) || extractInstruction(message.content, botId)) return;

    const words = message.content.replace(mention, "ZARU").trim();
    // a sticker answers like an emoji does; anything else without words needs a picture to be a question
    const sticker = !words && message.stickers.size > 0;
    if (!words && !sticker && !message.attachments.size) return;
    const start = async (entry: "reply" | "mention") => {
      await startAgentTurn({ client, source: { kind: "message", message }, text: words || "what is this?", entry, private: false });
    };

    const onlyTheButton = () => message.reply({ content: ONLY_THE_BUTTON, allowedMentions: { parse: [], repliedUser: false } }).catch(() => undefined);

    // a reply without ZARU's name gets no answer where an admin said so (/ai channels), or while nobody knows
    // "stop" to a turn that runs is heard everywhere
    const staysUnanswered = async (): Promise<boolean> => !(isStop(words) && hasRunningTurn(guild.id, message.author.id)) && !!repliedId && !mentioned && !/\bzaru\b/i.test(words) && repliesRest(message as Message<true>, client);

    const replied = repliedId ? (channel.messages.cache.get(repliedId) ?? (await channel.messages.fetch(repliedId).catch(() => null))) : null;
    const planId = planOn(replied);
    let card = planId !== null;
    if (planId && replied) {
      const plan = await waitingPlan(guild.id, planId, replied.id);
      // over, but nobody pressed its buttons since: a reply to it is like any other
      if (plan === "over") card = false;
      else if (plan?.requesterId === message.author.id) {
        if (saysYes(words)) return void (await onlyTheButton());
        if (sticker || onlyGif(words)) return void (await thumbsUp(message));
        const { cancelsCard, replyToCard } = await import("../../../lib/agent/ui/plan-edit.js");
        if (!cancelsCard(words) && (await staysUnanswered())) return;
        if (await replyToCard({ client, store: agentRuntime()!.store, plan, card: replied, message: message as Message<true>, words })) return;
      }
    }

    if (await staysUnanswered()) return;

    const answer = repliedId ? await answerIn(guild.id, repliedId).catch((err: unknown) => void logger.warn({ err, guildId: guild.id }, "could not look up which answer a reply belongs to")) : null;
    if (answer) {
      const own = answer.userId === message.author.id;
      const age = message.createdTimestamp - answer.at;
      const named = mentioned || /\bzaru\b/i.test(words);
      if (card && saysYes(words)) {
        if (own) await onlyTheButton();
        return;
      }
      const thanks = isThanks(words) || onlyGif(words) || sticker;
      if (thanks) {
        if (own || named) await thumbsUp(message);
        return;
      }
      if (own ? age <= OWN_REPLY_MS : !card && age <= OTHERS_REPLY_MS && (named || isQuestion(words))) return start("reply");
    }
    if (mentioned) await start("mention");
  },
};
