// The door every way of talking to ZARU goes through (design.md §1.1, §4.6). It is loaded with the bot, also with
// AI_AGENT=off, so of the AI it imports only the switches (flags.ts, runtime.ts). The rest lives in turn.ts, which
// init.ts loads once start-up has succeeded. "legacy" means: do what ZARU did before the AI brain.
import { GuildMember, MessageFlags, PermissionFlagsBits, type Message } from "discord.js";
import type { KnoxClient } from "../../client.js";
import { agentEnabledFor } from "./flags.js";
import { agentRuntime } from "./runtime.js";
import type { TurnSource } from "./context/content.js";
import type { TurnEntry } from "./types.js";
import type { Who } from "./turn.js";

export type AgentTurnInput = {
  client: KnoxClient;
  source: TurnSource;
  /** the asker's words, without "zaru," or the prefix */
  text: string;
  entry: TurnEntry;
  /** slash commands: answer only the asker */
  private: boolean;
};

type TurnModule = typeof import("./turn.js");
let turnModule: TurnModule | null = null;

/** init.ts calls this before the runtime is set, so the first question doesn't wait for the files to load */
export async function loadAgentTurn(): Promise<TurnModule> {
  return (turnModule ??= await import("./turn.js"));
}

/** the AI runs in this process: AI_AGENT and the provider allow at least one kind of turn, and start-up succeeded */
export function agentReady(): boolean {
  return agentRuntime() !== null && (agentEnabledFor("answer") || agentEnabledFor("agent"));
}

/** who this member is to the AI, from what is already in memory; null when that isn't known yet */
export function whoAsks(client: KnoxClient, member: GuildMember, channelId: string, entry: TurnEntry): Who | null {
  return turnModule?.whoAsks(client, member, channelId, entry) ?? null;
}

/** this member's own turn, or a card they approved, is still running in this server */
export function hasRunningTurn(guildId: string, userId: string): boolean {
  return turnModule?.hasRunningTurn(guildId, userId) ?? false;
}

/** the bot is going down: turns and approved cards still running are stopped, and get this long to say so and to store what they did */
export async function stopRunningTurns(waitMs = 2_000): Promise<void> {
  await turnModule?.stopRunningTurns(waitMs);
}

/** one AI turn from any entry point; "legacy": nothing was said, and the caller answers as before (a slash command may already be deferred) */
export async function startAgentTurn(input: AgentTurnInput): Promise<"handled" | "legacy"> {
  if (!agentReady()) return "legacy";
  const { client, source, entry } = input;
  // Discord wrote it (a new thread's title, say): nobody is asking ZARU anything
  if (source.kind === "message" && source.message.system) return "handled";
  if (source.kind === "interaction") {
    const { interaction } = source;
    const { member, channel, channelId } = interaction;
    if (!interaction.guild || !channel?.isTextBased() || channel.isDMBased()) return "legacy";
    const who = member instanceof GuildMember ? whoAsks(client, member, channelId, entry) : null;
    if (who && !who.enabled) return "legacy";
    // Discord waits three seconds: this comes before the database, whatever else has to be looked up
    if (!interaction.replied) {
      // why someone gets no answer is for them alone
      const onlyAsker = input.private || !!who?.blocked || !!who?.heldBack || (entry === "slash_zaru" && (turnModule?.othersCanRead(client, channel) ?? true));
      // also when ack-guard.ts was faster: only this call tells it who may see the answer, and its own "thinking…" is always private
      await interaction.deferReply(onlyAsker ? { flags: MessageFlags.Ephemeral } : {});
      interaction.ephemeral = onlyAsker;
    }
  }
  return (await loadAgentTurn()).runAgentTurn(input);
}

// ───────────────────────────────────────────────────────────── ZARU's answers, so a reply continues them

export type KnownAnswer = {
  /** null: one of ZARU's own lines ("Hey. What do you need?"), said without a stored turn */
  turnId: string | null;
  guildId: string;
  userId: string;
  /** when it was finished, ms; until then, when it was first posted */
  at: number;
};

const ANSWERS_KEPT = 1_000;
const answers = new Map<string, KnownAnswer>();

/** turn.ts notes every message that says something to an asker; the oldest go first */
export function rememberAnswer(messageId: string, answer: KnownAnswer): void {
  answers.delete(messageId);
  answers.set(messageId, answer);
  for (const oldest of answers.keys()) {
    if (answers.size <= ANSWERS_KEPT) break;
    answers.delete(oldest);
  }
}

export function knownAnswer(messageId: string): KnownAnswer | null {
  return answers.get(messageId) ?? null;
}

export function forgetAnswersForTests(): void {
  answers.clear();
}

// ───────────────────────────────────────────────────────────── what a short message means

const EMOJI = /<a?:\w+:\d+>|[\p{Extended_Pictographic}\p{Emoji_Modifier}\p{Regional_Indicator}\u200d\ufe0f\u20e3]/gu;
/** letters written once, however long they were held: "thankssss" and "thanks" are the same word */
const squeeze = (word: string): string => word.replace(/(\p{L})\1+/gu, "$1");
/** the words of a message, lowercase, without emoji and punctuation */
const wordsOf = (text: string): string[] =>
  text
    .replace(EMOJI, " ")
    .toLowerCase()
    .replace(/['’]/g, "")
    .split(/[^\p{L}\p{M}\p{N}]+/u)
    .filter(Boolean);

const THANKS = new Set(
  "thanks thank ty thx tysm thanku thankyou ok okay okie k kk lol lmao haha nice cool great perfect shukriya dhanyavad dhanyawad accha acha achha theek thik धन्यवाद शुक्रिया ठीक अच्छा".split(" ").map(squeeze),
);
/** say nothing by themselves, but may stand around a thank-you */
const AROUND_THANKS = new Set("so much a lot very you u hai h he bhai bro yaar yar bhaiya man zaru है भाई".split(" ").map(squeeze));

/** a message that only thanks or agrees ("ty 🙏", "ok thanks bhai", an emoji): nobody waits for an answer to it */
export function isThanks(text: string): boolean {
  const words = wordsOf(text).map(squeeze);
  if (!words.length) return new RegExp(EMOJI.source, "u").test(text) && !text.includes("?");
  return words.some((word) => THANKS.has(word)) && words.every((word) => THANKS.has(word) || AROUND_THANKS.has(word));
}

/** English and Hinglish words a question starts with (design.md §1.1, RA10) */
export const QUESTION_WORDS: ReadonlySet<string> = new Set(
  "what whats why how hows who whos when where which explain kya kyu kyun kyon kaise kab kaun kon kaunsa konsa kaunsi konsi kahan kaha kidhar kitna kitne kitni matlab क्या क्यों कैसे कब कौन कहाँ कहां कितना कितने कितनी मतलब".split(" "),
);
/** said before a question, without being part of it: "bhai kab h", "wait so who won" */
const BEFORE_A_QUESTION = new Set("aur and but so wait ok acha accha achha arre are hey oye bhai bro yaar yar zaru lekin par to toh".split(" "));

/** reads as a question: a question mark at the end, or a question word (or "can you") at the start */
export function isQuestion(text: string): boolean {
  if (/\?[\s!?.)\]"'”’*_~|]*$/.test(text.replace(EMOJI, " "))) return true;
  const words = wordsOf(text);
  while (words.length > 1 && BEFORE_A_QUESTION.has(words[0]!)) words.shift();
  const [first = "", second = ""] = words;
  return QUESTION_WORDS.has(first) || ((first === "can" || first === "could") && (second === "you" || second === "u" || second === "zaru"));
}

const STOP = new Set(["stop", "stop it", "stop that", "stop now", "ruk", "ruko", "ruk ja", "rukja", "ruk jao", "rukjao", "bas", "bas karo", "bas kar", "cancel", "cancel it", "cancel that", "rehne do", "rehne de", "band karo", "mat karo", "रुको", "रुक जाओ", "बस"]);

/** "stop", "ruk ja": the typed form of the [Stop] button, for someone whose turn is still running */
export function isStop(text: string): boolean {
  return STOP.has(wordsOf(text).filter((word) => word !== "zaru" && word !== "pls" && word !== "please").join(" "));
}

/** 👍 on a message that needs no answer, where ZARU may react */
export async function thumbsUp(message: Message): Promise<void> {
  const { channel, guild } = message;
  const me = guild?.members.me;
  if (!me || channel.isDMBased() || !channel.permissionsFor(me)?.has([PermissionFlagsBits.AddReactions, PermissionFlagsBits.ReadMessageHistory])) return;
  await message.react("👍").catch(() => undefined);
}
