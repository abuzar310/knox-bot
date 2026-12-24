// Several quick messages, one answer (design-wave2.md §7.2). Only in the AI channel, where ZARU answers every message:
// what one person writes within a moment is one question, as people type in a chat. ai-chat.ts comes here in place of
// startAgentTurn, after all of its own checks. What waits here is only in memory: a restart loses a few seconds of it.
import type { Message } from "discord.js";
import type { KnoxClient } from "../../client.js";
import { logger } from "../../logger.js";
import { chatOnCooldown } from "../assistant/chat.js";
import { hasRunningTurn, isStop, startAgentTurn } from "./entry.js";
import { answerSettings } from "./flags.js";
import { discordCode } from "./resolve.js";

/** the longest a first message waits for the ones after it */
const LONGEST_WAIT_MS = 4_000;
/** this much is a question by now, whatever still comes */
const MAX_MESSAGES = 5;
const MAX_CHARACTERS = 4_000;
/** how long what somebody writes is collected while they still get an answer */
const RUNNING_WAIT_MS = 60_000;
/** how often it looks whether that answer, or the pause between two answers, is over */
const LOOK_MS = 300;
/** Discord's "Unknown Message": somebody deleted it */
const UNKNOWN_MESSAGE = 10008;

type Result = "handled" | "legacy";
type Waiting = {
  messages: Message[];
  startedAt: number;
  timer: NodeJS.Timeout | null;
  /** every caller hears how it ended: "legacy" only the one with the last message, which the chat from before then answers */
  callers: Array<{ message: Message; done: (result: Result) => void }>;
};

const waiting = new Map<string, Waiting>();
const keyOf = (message: Message): string => `${message.guildId}:${message.channelId}:${message.author.id}`;

const joined = (messages: readonly Message[]): string => messages.map(({ content }) => content.trim()).filter(Boolean).join("\n");

function end(key: string, one: Waiting, result: Result, last?: Message): void {
  if (one.timer) clearTimeout(one.timer);
  if (waiting.get(key) === one) waiting.delete(key);
  for (const { message, done } of one.callers) done(message === last ? result : "handled");
}

/** as startAgentTurn: "legacy" means that nothing was said and the caller answers this message as before */
export function joinBurst(message: Message): Promise<Result> {
  const key = keyOf(message);
  const open = waiting.get(key);
  const text = message.content.trim();
  const { guildId, author } = message;

  // a stop word never waits, and nobody wants an answer to what they wrote just before it
  if (isStop(text) && (open || hasRunningTurn(guildId!, author.id))) {
    if (open) end(key, open, "handled");
    if (!hasRunningTurn(guildId!, author.id)) return Promise.resolve("handled");
    return startAgentTurn({ client: message.client as KnoxClient, source: { kind: "message", message }, text, entry: "ai_channel", private: false });
  }
  // a picture alone isn't a question; next to one it belongs to it
  if (!text && !open) return Promise.resolve("handled");

  const one: Waiting = open ?? { messages: [], startedAt: Date.now(), timer: null, callers: [] };
  one.messages.push(message);
  if (!open) waiting.set(key, one);
  const result = new Promise<Result>((done) => one.callers.push({ message, done }));
  wait(key, one);
  return result;
}

function wait(key: string, one: Waiting): void {
  if (one.timer) clearTimeout(one.timer);
  const enough = one.messages.length >= MAX_MESSAGES || one.messages.reduce((sum, { content }) => sum + content.length, 0) >= MAX_CHARACTERS;
  const left = Math.max(0, one.startedAt + LONGEST_WAIT_MS - Date.now());
  one.timer = setTimeout(() => void look(key, one), enough ? 0 : Math.min(answerSettings().burstMs, left));
}

/** the wait is over: answers now, or looks again in a moment while something else has to end first */
async function look(key: string, one: Waiting): Promise<void> {
  const last = one.messages.at(-1)!;
  const { guildId, channelId, author } = last;
  const again = (): void => void (one.timer = setTimeout(() => void look(key, one), LOOK_MS));
  if (hasRunningTurn(guildId!, author.id) && Date.now() - one.startedAt < RUNNING_WAIT_MS) return again();
  // one answer in three seconds stays the limit; what came too early waits instead of getting lost
  if (chatOnCooldown(channelId, author.id)) return again();
  // from here on a new message starts a wait of its own
  waiting.delete(key);
  one.timer = null;

  let result: Result = "handled";
  let answered: Message | undefined;
  try {
    const newest = one.messages.slice(-MAX_MESSAGES);
    const there = await Promise.all(newest.map(stillThere));
    const kept = newest.filter((_, i) => there[i]);
    // Claude reads the first 4,000 characters of a request: with more, the oldest messages go, never the end of the question
    while (kept.length > 1 && joined(kept).length > MAX_CHARACTERS) kept.shift();
    const text = joined(kept);
    if (text) {
      answered = kept.at(-1)!;
      result = await startAgentTurn({ client: last.client as KnoxClient, source: { kind: "message", message: answered }, text, entry: "ai_channel", private: false, burst: kept.slice(0, -1) });
    }
  } catch (err) {
    logger.error({ err, guildId, channelId }, "quick messages in the AI channel could not be answered");
  }
  // the chat from before reads the words of one message
  const forOldChat = answered?.content.trim() ? answered : one.messages.filter(({ content }) => content.trim()).at(-1);
  end(key, one, result, forOldChat);
}

/** false when it was deleted meanwhile, by its author, a mod or the message filter */
async function stillThere(message: Message): Promise<boolean> {
  if (message.channel.messages.cache.has(message.id)) return true;
  return message.channel.messages.fetch({ message: message.id, force: true }).then(
    () => true,
    (err: unknown) => discordCode(err) !== UNKNOWN_MESSAGE,
  );
}

export function resetBurstsForTests(): void {
  for (const one of waiting.values()) if (one.timer) clearTimeout(one.timer);
  waiting.clear();
}
