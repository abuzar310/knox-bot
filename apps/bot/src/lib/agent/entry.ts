// The door every way of talking to ZARU goes through (design.md §1.1, §4.6). It is loaded with the bot, also with
// AI_AGENT=off, so of the AI it imports only the switches (flags.ts, runtime.ts). The rest lives in turn.ts, which
// init.ts loads once start-up has succeeded. "legacy" means: do what ZARU did before the AI brain.
import { GuildMember, Message, MessageFlags, PermissionFlagsBits, type Guild, type GuildBasedChannel } from "discord.js";
import type { AiUse } from "@knox/config";
import type { KnoxClient } from "../../client.js";
import { SETTINGS_LOADING_REASON } from "../../permissions/resolve.js";
import { agentEnabledFor } from "./flags.js";
import { agentRuntime } from "./runtime.js";
import type { Rerun, TurnInteraction, TurnSource } from "./context/content.js";
import type { TurnEntry, TurnLimits } from "./types.js";
import type { Who } from "./turn.js";

export type AgentTurnInput = {
  client: KnoxClient;
  source: TurnSource;
  /** the asker's words, without "zaru," or the prefix */
  text: string;
  entry: TurnEntry;
  /** slash commands: answer only the asker */
  private: boolean;
  /**
   * the caller has given Discord its first answer already, with a reply of its own: it called deferReply and set
   * interaction.ephemeral. Not to be read from interaction.deferred: ack-guard.ts may have been faster
   */
  acknowledged?: boolean;
  /** "again": the question is stored as "[again] …" */
  label?: string;
  /** the same question once more, from a button under its answer */
  rerun?: Rerun;
  /** the other messages of a quick series, oldest first; `source` is the last one and `text` holds the words of all */
  burst?: readonly Message[];
  /** the caller has asked for the pause between two answers itself (chatOnCooldown) */
  noCooldown?: boolean;
  /** a member's answer on the staff's model, with limits of its own; a staff turn runs on that model anyway */
  profile?: TurnProfile;
  /** messages left out of the recent chat */
  skipIds?: readonly string[];
};

export type TurnProfile = {
  job: "deep";
  limits: TurnLimits;
  /** asked once the caps said yes and before anything is stored or posted. plain: an ordinary answer, with this small line under it. refuse: no turn, and this line says why */
  allowed(): Promise<{ go: "deep" } | { go: "plain"; line: string } | { refuse: string }>;
};

/** how long a command or press waits for the server's own AI settings before it answers Discord */
const SETTINGS_WAIT_MS = 1_000;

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

/** who this member is to the AI, from what is already in memory; null when that isn't known yet. answersOnly: staff too get what members get */
export function whoAsks(client: KnoxClient, member: GuildMember, channelId: string, entry: TurnEntry, answersOnly = false): Who | null {
  return turnModule?.whoAsks(client, member, channelId, entry, answersOnly) ?? null;
}

/**
 * Why the server's own settings (/ai) keep the chat and planner from before quiet here; null when they may answer. Those
 * two answer while the AI isn't ready, or for the half that AI_AGENT leaves to them. With AI_AGENT=off nothing is read
 */
export async function whyClosed(guild: Guild, use: AiUse, channel: GuildBasedChannel | null): Promise<string | null> {
  if (await (await import("./reach.js")).aiAllowed(guild, use, channel)) return null;
  return (await (await import("./governance/allowed.js")).whyNot(guild, use, channel)) ?? SETTINGS_LOADING_REASON;
}

/** this member's own turn, or a card they approved, is still running in this server */
export function hasRunningTurn(guildId: string, userId: string): boolean {
  return turnModule?.hasRunningTurn(guildId, userId) ?? false;
}

/** the bot is going down: turns and approved cards still running are stopped, and get this long to say so and to store what they did */
export async function stopRunningTurns(waitMs = 2_000): Promise<void> {
  await turnModule?.stopRunningTurns(waitMs);
}

/** the command, press or form a turn came from; null when it came as a message */
export function interactionOf(source: TurnSource): TurnInteraction | null {
  if (source.kind === "interaction") return source.interaction;
  return source.kind === "continuation" && !(source.from instanceof Message) ? source.from : null;
}

/** the message a turn came as; null after a command, a press or a form */
export function messageOf(source: TurnSource): Message | null {
  if (source.kind === "message") return source.message;
  return source.kind === "continuation" && source.from instanceof Message ? source.from : null;
}

/** what counts as this turn's entry: a change to a waiting card is a reply, or a private request when only the asker reads the answer; a button is pressed now, whenever its question was asked */
export function entryOf({ source, entry, rerun, private: onlyAsker }: Pick<AgentTurnInput, "source" | "entry" | "rerun" | "private">): TurnEntry {
  if (source.kind === "continuation") {
    const interaction = interactionOf(source);
    return interaction && (interaction.ephemeral ?? onlyAsker) ? "slash_zaru" : "reply";
  }
  return rerun && entry === "catch_up" ? "mention" : entry;
}

/** one AI turn from any entry point; "legacy": nothing was said, and the caller answers as before (a slash command may already be deferred) */
export async function startAgentTurn(input: AgentTurnInput): Promise<"handled" | "legacy"> {
  if (!agentReady()) return "legacy";
  const { client, source } = input;
  // Discord wrote it (a new thread's title, say): nobody is asking ZARU anything
  if (messageOf(source)?.system) return "handled";
  const interaction = interactionOf(source);
  if (interaction) {
    const { member, channel } = interaction;
    // after deferUpdate or update its "reply" is the message the button sits on: the answer would overwrite that, for everyone
    const answered = input.acknowledged || (interaction.replied && "message" in interaction);
    if (answered && typeof interaction.ephemeral !== "boolean") throw new Error("a press needs a reply of its own before it can start a turn: deferReply, with interaction.ephemeral set");
    if (!interaction.guild || !channel?.isTextBased() || channel.isDMBased()) return "legacy";
    const entry = entryOf(input);
    // Discord waits three seconds for its first answer, and only the asker reads one that comes without the server's settings
    const known = await (await loadAgentTurn()).settingsWithin(client, interaction.guild.id, SETTINGS_WAIT_MS);
    const who = member instanceof GuildMember ? whoAsks(client, member, channel.id, entry, !!input.rerun) : null;
    if (who && !who.enabled && !who.closed) return "legacy";
    // Discord waits three seconds: this comes before the database, whatever else has to be looked up
    if (!input.acknowledged && !interaction.replied) {
      // why someone gets no answer is for them alone
      const onlyAsker = input.private || !known || !!who?.closed || !!who?.blocked || !!who?.heldBack || (entry === "slash_zaru" && (turnModule?.othersCanRead(client, channel) ?? true));
      // also when ack-guard.ts was faster: only this call tells it who may see the answer, and its own "thinking…" is always private
      await interaction.deferReply(onlyAsker ? { flags: MessageFlags.Ephemeral } : {});
      interaction.ephemeral = onlyAsker;
    }
  }
  return (await loadAgentTurn()).runAgentTurn(input);
}

// ───────────────────────────────────────────────────────────── how a question is stored

/** "[again] why does ice float": how the question of a button is stored. Somebody's own "[again] …" gets a space in front, so nobody can write a label */
export function labelled(question: string, label?: string): string {
  if (label) return `[${label}] ${question}`;
  return question.startsWith("[") ? ` ${question}` : question;
}

/** a stored question without its label: the asker's own words */
export const withoutLabel = (question: string): string => question.replace(/^\[\w+\] /, "").trim();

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

/** 👍 on a message that needs no answer */
export const thumbsUp = (message: Message): Promise<void> => react(message, "👍");

/** where ZARU may react */
export async function react(message: Message, emoji: string): Promise<void> {
  const { channel, guild } = message;
  const me = guild?.members.me;
  if (!me || channel.isDMBased() || !channel.permissionsFor(me)?.has([PermissionFlagsBits.AddReactions, PermissionFlagsBits.ReadMessageHistory])) return;
  await message.react(emoji).catch(() => undefined);
}
