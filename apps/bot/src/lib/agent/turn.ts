// One AI turn from the first word to the stored answer (design.md §1.1-§1.4, §3.2): who asks and in which mode, the
// lines that need no AI, the caps, what Claude is given, the loop, and what is posted and kept afterwards. Entry points
// reach it through entry.ts; everything here runs only once init.ts has set the runtime.
import { randomInt } from "node:crypto";
import { ActionRowBuilder, GuildMember, MessageFlags, type ButtonBuilder, type GuildBasedChannel, type GuildTextBasedChannel, type Message, type TextBasedChannel } from "discord.js";
import { modeAllows, type GuildSettings } from "@knox/config";
import { hasMinRank } from "@knox/shared";
import type { KnoxClient } from "../../client.js";
import { logger } from "../../logger.js";
import { isConfigUnknown, overrideDecision } from "../../permissions/resolve.js";
import { scamSweepIsWholeServer } from "../../modules/moderation/lib/purge-messages.js";
import type { CommandOverrideRow, PermissionRoleRow } from "../../types.js";
import { chatOnCooldown, greetingReply, makerReply, ownershipRefusal } from "../assistant/chat.js";
import { isScamSweepOrder } from "../assistant/run.js";
import { memoryOn } from "../ai-prefs.js";
import { currentApiFlags } from "../claude.js";
import { DAY_MINUTES, cardNow, newPlanId } from "./change-card.js";
import { afterAnswer, beforeTurn, headerLines, underAnswer } from "./areas/index.js";
import type { TurnEnd, TurnStart } from "./areas/types.js";
import { postAuditLog } from "./audit.js";
import { capLine, checkTurnCaps, heldBack } from "./caps.js";
import { buildTurnContent, type TurnSource } from "./context/content.js";
import { systemFor } from "./context/prompts.js";
import { soon } from "./context/soon.js";
import { entryOf, interactionOf, isStop, isThanks, labelled, messageOf, react, rememberAnswer, thumbsUp, type AgentTurnInput } from "./entry.js";
import { ToolRefusal } from "./errors.js";
import { AGENT_LIMITS, agentCaps, agentEnabledFor, guildAiPolicy } from "./flags.js";
import { agentRankOf, askerFrom, nonStaffCanView } from "./gate.js";
import { CHANNEL_CLOSED, modeLine } from "./governance/allowed.js";
import { loadGovernance, onList, peekGovernance, policyFor, unknownLine, type Governance } from "./governance/policy-cache.js";
import { runTurn } from "./loop.js";
import { discordCode } from "./resolve.js";
import { agentRuntime } from "./runtime.js";
import { cut } from "./sanitize.js";
import { contextBaseFor, createdRegistry, makeToolContext, prepareCall } from "./step.js";
import type { AgentMode, AgentRuntime, Asker, PlanRecord, TurnEntry, TurnFinish, TurnResult, TurnSpec } from "./types.js";
import { CANCELLED, DROPPED, NO_PINGS, REPLACED, REPLACED_ELSEWHERE, closeCard, cutLine, isUndoPlan, safeLine, wasPersonal } from "./ui/cards.js";
import { HELD_NOTICE } from "./ui/leak-guard.js";
import { resetPlansForTests, stopAllPlans, stopReason } from "./ui/plan-runner.js";
import { registerRunningTurn, runningPlansOf } from "./ui/running.js";
import { createStreamer, type FinishExtras, type FinishedTurn, type StreamTarget, type TurnStreamer } from "./ui/streamer.js";
import { checkPlanVelocity } from "./velocity.js";

// ───────────────────────────────────────────────────────────── who asks

export type Who = {
  asker: Asker;
  /** the kind of turn this entry point gives them */
  mode: AgentMode;
  /** AI_AGENT and the provider allow that kind of turn, and so does the server (closed) */
  enabled: boolean;
  /** the server's own settings (/ai) forbid it here, or nobody can read them. Then nothing older answers instead either */
  closed: { why: "mode" | "channel" | "unknown"; line: string } | null;
  /** /safety blocks /ask for them: no answers, at any entry point (staff turns don't depend on it) */
  blocked: boolean;
  /** they are too new here, or the server is under a raid: no answers for now, and this line says why */
  heldBack: string | null;
};

type Config = { settings: GuildSettings; permissionRows: PermissionRoleRow[]; overrides: CommandOverrideRow[] };

/** what the server's own settings say to this person here. Staff or not is their rank: a mode for staff is for all of them */
function closedFor(member: GuildMember, asker: Asker, mode: AgentMode, channelId: string, governance: Governance): Who["closed"] {
  const { guild } = member;
  const policy = policyFor(guild, governance);
  if (onList(policy.aiFreeChannelIds, guild, channelId)) return { why: "channel", line: CHANNEL_CLOSED };
  const line = modeLine(policy.mode, mode === "agent" ? "staffActions" : hasMinRank(asker.rank, "mod") ? "staffAnswers" : "memberAnswers");
  return line ? { why: "mode", line } : null;
}

/** the server's settings as far as they are known; runAgentTurn has waited for them, whoAsks takes what is in memory */
type Rules = { governance: Governance | null; waited: boolean };

/** answersOnly: a button under a member's answer never gives more than that answer did, whatever rank its presser has by now */
function whoIs(config: Config, member: GuildMember, channelId: string, entry: TurnEntry, answersOnly: boolean, { governance, waited }: Rules): Who | null {
  if (isConfigUnknown(config.permissionRows) || isConfigUnknown(config.overrides)) return null;
  const asker = askerFrom(member, agentRankOf(member, config.permissionRows), channelId);
  // askerFrom looks the deny up in the settings in memory, which can be gone by now: `config` is what was just read
  const denied = !asker.isGuildOwner && overrideDecision(member, "zaru", config.overrides) === "deny";
  // the AI channel answers everyone, staff too: there they act with "zaru, …"
  let mode: AgentMode = entry === "ai_channel" || denied || answersOnly ? "answer" : asker.mode;
  // nothing older answers /ask or a reply, so where staff turns are switched off they get answers like everyone
  if (mode === "agent" && (entry === "slash_ask" || entry === "reply") && !agentEnabledFor("agent")) mode = "answer";
  // decided before anything is said, so a raider learns nothing (§3.2 step 4)
  const held = mode === "answer" ? heldBack(member, asker, config.settings, Date.now()) : null;
  const closed: Who["closed"] = governance ? closedFor(member, asker, mode, channelId, governance) : waited ? { why: "unknown", line: unknownLine(member.client, member.guild.id, hasMinRank(asker.rank, "mod")) } : null;
  // staff who get answers only because the server switched the work off: that is less than AI_AGENT=staff gives them. The AI
  // channel keeps what it had
  const lessThanWork = mode === "answer" && entry !== "ai_channel" && !denied && !answersOnly && hasMinRank(asker.rank, "mod") && guildAiPolicy(member.guild).agent && !!governance && !modeAllows(governance.policy.mode, "staffActions");
  return {
    asker: { ...asker, mode },
    mode,
    enabled: !closed && (agentEnabledFor(mode) || (lessThanWork && agentEnabledFor("agent"))),
    closed,
    blocked: mode === "answer" && !asker.isGuildOwner && overrideDecision(member, "ask", config.overrides) === "deny",
    heldBack: held && capLine(held.reason, held.retryAt),
  };
}

/** from the settings already in memory; null while they are still loading. The server's own AI settings may be missing in them: whoever starts a turn waits for those */
export function whoAsks(client: KnoxClient, member: GuildMember, channelId: string, entry: TurnEntry, answersOnly: boolean): Who | null {
  const config = client.guildConfig.peek(member.guild.id);
  return config ? whoIs(config, member, channelId, entry, answersOnly, { governance: peekGovernance(client, member.guild.id), waited: false }) : null;
}

/** a member without staff rank can read this channel, or nobody knows yet */
export function othersCanRead(client: KnoxClient, channel: TextBasedChannel | null): boolean {
  const config = channel && !channel.isDMBased() ? client.guildConfig.peek(channel.guild.id) : undefined;
  return !config || isConfigUnknown(config.permissionRows) || nonStaffCanView(channel as GuildBasedChannel, config.permissionRows);
}

/** reads the server's own AI settings, so whoAsks knows them; it waits this long at most */
export async function settingsWithin(client: KnoxClient, guildId: string, ms: number): Promise<boolean> {
  return (await loadGovernance(client, guildId, ms)) !== null;
}

/** when people in a channel were last told why the AI doesn't answer there */
const closedTold = new Map<string, number>();
const CLOSED_AGAIN_MS = 60 * 60_000;

/** somebody called ZARU by its name where the server's settings forbid an answer: one line an hour in a channel, or a sign in one the AI stays out of */
async function sayClosed(message: Message, { why, line }: NonNullable<Who["closed"]>, say: (line: string) => Promise<void>): Promise<void> {
  if (why === "channel") return react(message, "🚫");
  const now = Date.now();
  for (const [key, at] of closedTold) if (Math.abs(now - at) >= CLOSED_AGAIN_MS) closedTold.delete(key);
  const key = `${message.channelId}:${why}`;
  if (closedTold.has(key)) return;
  closedTold.set(key, now);
  await say(line);
}

/** the ways in that name ZARU; a reply, the AI channel and what was missed stay without a word */
const NAMED: ReadonlySet<TurnEntry> = new Set<TurnEntry>(["zaru_word", "mention", "prefix"]);

// ───────────────────────────────────────────────────────────── one turn per person

type Running = { controller: AbortController; told: boolean; /** settles when the turn is over; it never fails */ over: Promise<void> };
const running = new Map<string, Running>();
/** questions an area is looking at before their turn takes its place: "stop" reaches them too. The value is the key of `running` */
const asking = new Map<AbortController, string>();
const askingOf = (key: string): AbortController[] => [...asking].flatMap(([controller, whose]) => (whose === key ? [controller] : []));
const keyOf = (guildId: string, userId: string): string => `${guildId}:${userId}`;
/** the bot is going down: no turn starts any more */
let closing = false;

export function hasRunningTurn(guildId: string, userId: string): boolean {
  const key = keyOf(guildId, userId);
  return running.has(key) || askingOf(key).length > 0 || runningPlansOf(guildId, userId).length > 0;
}

const GOING_DOWN = "the bot is going down";
export const INTERRUPTED = "A restart interrupted this. Ask again.";

/** stops every turn and every approved plan, and waits this long for them to say so, to store what they did and to keep their Undo */
export async function stopRunningTurns(waitMs: number): Promise<void> {
  closing = true;
  const plans = stopAllPlans();
  const turns = [...running.values()];
  for (const turn of turns) turn.controller.abort(GOING_DOWN);
  let timer: NodeJS.Timeout | undefined;
  const longEnough = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, waitMs);
  });
  await Promise.race([Promise.all([plans, ...turns.map((turn) => turn.over)]), longEnough]);
  clearTimeout(timer);
}

export function resetTurnsForTests(): void {
  running.clear();
  asking.clear();
  closedTold.clear();
  closing = false;
  resetPlansForTests();
}

function newId(length: number): string {
  let id = "";
  for (let i = 0; i < length; i++) id += randomInt(36).toString(36);
  return id;
}

const STILL = "Still answering your last one…";
const STOPPED = "Stopped.";
const BLOCKED = "You can't ask ZARU's AI in this server.";
const WENT_WRONG = "That went wrong on my side. Try again.";
const QUESTION_GONE = "Your question was deleted, so I can't answer it again.";
/** far past every turn's own time: only something that never answers (a silent database) takes this long */
const LONGEST_MS = 240_000;
/** a turn that never reached Claude */
const NOTHING: TurnResult = {
  status: "failed",
  text: "",
  sources: [],
  plan: null,
  executed: [],
  discarded: 0,
  tainted: false,
  sensitive: false,
  toolsUsed: [],
  usage: { model: null, requests: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, webSearches: 0, costUsd: 0, ms: 0 },
};

type Turn = {
  /** with the entry that counts (entryOf) */
  input: AgentTurnInput;
  runtime: AgentRuntime;
  channel: GuildTextBasedChannel;
  member: GuildMember;
  config: Config;
  who: Who;
  controller: AbortController;
  /** one line instead of an answer, with buttons if it has some */
  say: (line: string, rows?: ActionRowBuilder<ButtonBuilder>[]) => Promise<void>;
  /** why there is no answer: after a command or a press only the asker sees it */
  refuse: (line: string) => Promise<void>;
  /** someone waits for a word in any case: after a command or a press silence looks broken */
  owesAWord: boolean;
  /** gives back the turn's place among the running ones, once it has one */
  release: () => void;
};

/** "legacy" is only returned while nothing has been said and nothing counted */
export async function runAgentTurn(asked: AgentTurnInput): Promise<"handled" | "legacy"> {
  const input: AgentTurnInput = { ...asked, entry: entryOf(asked) };
  const { client, source, entry, rerun } = input;
  const runtime = agentRuntime();
  const interaction = interactionOf(source);
  const message = messageOf(source);
  const from = (message ?? interaction)!;
  const userId = message ? message.author.id : interaction!.user.id;
  const { guild, channel } = from;
  if (!runtime || !guild || !channel?.isTextBased() || channel.isDMBased()) return "legacy";
  const member = from.member instanceof GuildMember ? from.member : (guild.members.cache.get(userId) ?? (await guild.members.fetch(userId).catch(() => null)));
  if (!member) return "legacy";
  // "stop" doesn't wait for anything
  const stops = source.kind !== "continuation" && !rerun && isStop(input.text) && hasRunningTurn(guild.id, userId);
  const [config, governance] = await Promise.all([client.guildConfig.get(guild.id), stops ? peekGovernance(client, guild.id) : loadGovernance(client, guild.id)]);
  const who = whoIs(config, member, channel.id, entry, !!rerun, { governance, waited: !stops });
  // the server's own settings come first: what they forbid isn't handed to the chat or planner from before
  if (!who?.closed) {
    // the Admin module is the AI's switch in a server; the AI channel has the Community one, which its handler checks
    if (entry !== "ai_channel" && !config.settings.moduleFlags.admin) return "legacy";
    if (!who?.enabled) return "legacy";
  }

  const say: Turn["say"] = async (line, rows = []) => {
    const body = { content: line, ...(rows.length ? { components: rows } : {}), allowedMentions: NO_PINGS };
    try {
      const said = await (message ? message.reply(body) : interaction!.editReply(body));
      // "What do you need?" and "Try again" ask for a reply
      rememberAnswer(said.id, { turnId: null, guildId: guild.id, userId, at: Date.now() });
    } catch (err) {
      logger.debug({ err, channelId: channel.id }, "an AI notice could not be posted");
    }
  };
  const refuse = async (line: string): Promise<void> => {
    if (rerun) return rerun.tell(line).catch((err: unknown) => logger.debug({ err, channelId: channel.id }, "an AI notice could not be posted"));
    if (!interaction || isPrivate(source)) return say(line);
    // a public "thinking…" can't be made private, and while it is there the next message takes its place
    const cleared = await interaction.deleteReply().then(
      () => true,
      () => false,
    );
    if (!cleared) return say(line);
    await interaction.followUp({ content: line, allowedMentions: NO_PINGS, flags: MessageFlags.Ephemeral }).catch((err: unknown) => logger.debug({ err, channelId: channel.id }, "an AI notice could not be posted"));
  };
  const owesAWord = interaction !== null || !!rerun;

  if (closing) {
    // a message stays unanswered: the catch-up after the restart may still take it
    if (owesAWord) await refuse(INTERRUPTED);
    return "handled";
  }
  if (who.blocked && !who.closed) {
    if (owesAWord) await refuse(BLOCKED);
    return "handled";
  }

  const key = keyOf(guild.id, userId);
  // a change to a card and a pressed button are never small talk: their own code has read the words by now
  const fresh = source.kind !== "continuation";
  if (fresh && !rerun && isStop(input.text)) {
    const last = running.get(key);
    const waiting = askingOf(key);
    for (const controller of waiting) controller.abort(stopReason(userId));
    if (last || waiting.length) {
      last?.controller.abort(stopReason(userId));
      if (interaction) await say("Stopping. What I already did stays done.");
      return "handled";
    }
    const plans = runningPlansOf(guild.id, userId);
    for (const plan of plans) plan.controller.abort(stopReason(userId));
    if (plans.length) {
      await say("Stopping after the current step. What's done stays done.");
      return "handled";
    }
  }
  // what it was to stop ended meanwhile: with the settings unread it is no question either
  if (stops && !governance) {
    if (owesAWord) await refuse(STOPPED);
    return "handled";
  }
  if (who.closed) {
    if (owesAWord) await refuse(who.closed.line);
    else if (NAMED.has(entry)) await sayClosed(message!, who.closed, say);
    return "handled";
  }
  if (who.heldBack) {
    if (owesAWord) await refuse(who.heldBack);
    return "handled";
  }
  const files = hasFiles(input);
  if (fresh && isThanks(input.text) && !files) {
    // in the AI channel people also say "ok" to each other
    if (rerun) await refuse("👍");
    else if (interaction) await say("👍");
    else if (entry !== "ai_channel") await thumbsUp(message!);
    return "handled";
  }
  const ownPace = owesAWord || !!input.burst || input.noCooldown || entry === "catch_up";
  if (who.mode === "answer" && !ownPace && chatOnCooldown(channel.id, userId)) return "handled";

  const known = !fresh || files ? "" : greetingReply(input.text) || makerReply(input.text) || ownershipRefusal(input.text);
  if (known) {
    await say(known);
    await rerun?.done().catch((err: unknown) => logger.debug({ err, channelId: channel.id }, "the buttons of an earlier answer could not be taken away"));
    return "handled";
  }
  const controller = new AbortController();
  // an area may know the answer too, before the turn takes its place and costs anything
  if (fresh) asking.set(controller, key);
  const ready = fresh ? await beforeTurn(startOf({ input, channel, member, config, who })).finally(() => asking.delete(controller)) : null;
  if (controller.signal.aborted) {
    await refuse(STOPPED);
    return "handled";
  }
  if (ready) {
    await say(ready.say, ready.rows);
    await rerun?.done().catch((err: unknown) => logger.debug({ err, channelId: channel.id }, "the buttons of an earlier answer could not be taken away"));
    return "handled";
  }

  // read again, because something above may have waited. From here to running.set there is no await, so two messages at
  // once can't both get there
  if (closing) {
    if (owesAWord) await refuse(INTERRUPTED);
    return "handled";
  }
  const last = running.get(key);
  if (last) {
    // members' messages hear it once per answer; staff, commands and presses every time
    if (owesAWord || who.mode === "agent" || !last.told) {
      last.told = true;
      await refuse(STILL);
    }
    return "handled";
  }
  const mine: Running = { controller, told: false, over: Promise.resolve() };
  running.set(key, mine);
  const turn: Turn = { input, runtime, channel, member, config, who, controller, say, refuse, owesAWord, release: () => undefined };
  /** what broke is no answer: after a button only its presser hears of it */
  const broke = (): Promise<void> => (rerun ? refuse(WENT_WRONG) : say(WENT_WRONG));
  const work = (async () => {
    try {
      await (who.mode === "agent" && fresh && isScamSweepOrder(allChannels(input.text)) ? sweepScams(turn) : answer(turn));
    } catch (err) {
      logger.error({ err, guildId: guild.id, channelId: channel.id, entry }, "an AI turn failed");
      await broke();
    } finally {
      turn.release();
      if (running.get(key) === mine) running.delete(key);
    }
  })();
  let timer: NodeJS.Timeout | undefined;
  const tooLong = new Promise<void>((resolve) => {
    timer = setTimeout(() => {
      logger.error({ guildId: guild.id, channelId: channel.id, entry }, "an AI turn never ended: its place is free again");
      controller.abort("it never ended");
      turn.release();
      if (running.get(key) === mine) running.delete(key);
      resolve(broke());
    }, LONGEST_MS);
  });
  mine.over = Promise.race([work, tooLong]).finally(() => clearTimeout(timer));
  await mine.over;
  return "handled";
}

/** the question came with a file, in any of its messages */
function hasFiles({ source, rerun, burst }: AgentTurnInput): boolean {
  if (source.kind === "interaction" && source.attachment) return true;
  const messages = rerun ? [...rerun.earlier, rerun.question] : [...(burst ?? []), messageOf(source)];
  return messages.some((message) => !!message?.attachments.size);
}

// ───────────────────────────────────────────────────────────── the turn itself

/** only the asker reads the answer; never after a message, whatever it answers */
const isPrivate = (source: TurnSource): boolean => interactionOf(source)?.ephemeral === true;

/** what the areas are told about a turn */
const startOf = ({ input, channel, member, config, who }: Pick<Turn, "input" | "channel" | "member" | "config" | "who">): TurnStart => ({
  client: input.client,
  guild: member.guild,
  channel,
  member,
  asker: who.asker,
  mode: who.mode,
  entry: input.entry,
  source: input.source,
  text: input.text,
  settings: config.settings,
  rows: config.permissionRows,
  private: isPrivate(input.source),
});

type Opened = {
  streamer: TurnStreamer;
  publicReply: boolean;
  /** a member's question, or one of its messages, was deleted before anything was posted; with `late` also after that */
  gone: (late?: boolean) => Promise<boolean>;
};

function openStreamer(turn: Turn, turnId: string, deep: boolean): Opened {
  const { input, runtime, channel, config, who, controller } = turn;
  const { source } = input;
  const { guildId, userId } = who.asker;
  const ephemeral = isPrivate(source);
  const publicReply = !ephemeral && nonStaffCanView(channel, config.permissionRows);
  /** known from its first words on: people reply before the answer is whole, and a restart must find what it cut off */
  const posted = ({ id }: Message): void => {
    rememberAnswer(id, { turnId, guildId, userId, at: Date.now() });
    if (!ephemeral) void runtime.store.turns.linkMessages(turnId, guildId, channel.id, [id]).catch((err: unknown) => logger.debug({ err, turnId }, "the first message of an AI answer could not be stored yet"));
  };
  let gone: Opened["gone"] = async () => false;
  let target: StreamTarget;
  const interaction = interactionOf(source);
  const message = messageOf(source);
  if (!message) {
    target = { kind: "interaction", interaction: noting(interaction!, "editReply", posted), ephemeral };
  } else if (who.mode === "answer") {
    const question = whileItStands(message, [...(input.rerun?.earlier ?? input.burst ?? [])], controller);
    gone = question.gone;
    target = { kind: "reply", message: noting(question.message, "reply", posted) };
  } else {
    // staff may delete their own order while ZARU works
    target = { kind: "reply", message: noting(message, "reply", posted) };
  }
  const { blockedWords } = config.settings.moderation;
  return { publicReply, gone, streamer: createStreamer(target, { turnId, askerId: who.asker.userId, question: input.text, mode: who.mode, deep, publicReply, showStop: who.mode === "agent", blockedWords }) };
}

/** the same message or slash command; `posted` hears of the first message sent through it */
function noting<K extends "reply" | "editReply", T extends Record<K, (body: never) => Promise<Message>>>(target: T, method: K, posted: (message: Message) => void): T {
  let first = true;
  const send = async (body: never): Promise<Message> => {
    const sent = await target[method](body);
    if (first) posted(sent);
    first = false;
    return sent;
  };
  return Object.create(target, { [method]: { value: send } }) as T;
}

/** false when the message was deleted (by its author, staff or the message filter) */
async function stillThere(message: Message): Promise<boolean> {
  if (message.channel.messages.cache.has(message.id)) return true;
  return message.channel.messages.fetch({ message: message.id, force: true }).then(
    () => true,
    (err: unknown) => discordCode(err) !== 10008,
  );
}

/**
 * A member's question that was removed gets no public answer: the first reply to it is held back and the turn ends. The
 * same when only one message of a quick series was removed, because the answer is about all of them
 */
function whileItStands(message: Message, others: readonly Message[], controller: AbortController): Pick<Opened, "gone"> & { message: Message } {
  let answered = false;
  const gone = async (late = false): Promise<boolean> => (late || !answered) && (await Promise.all([message, ...others].map(stillThere))).includes(false);
  const reply = async (body: Parameters<Message["reply"]>[0]): Promise<Message> => {
    if (await gone()) {
      controller.abort("the question was deleted");
      throw new Error("the question was deleted, so it gets no answer");
    }
    const sent = await message.reply(body);
    answered = true;
    return sent;
  };
  return { message: Object.create(message, { reply: { value: reply } }) as Message, gone };
}

async function answer(turn: Turn): Promise<void> {
  const { input, runtime, channel, member, config, who, controller, refuse, owesAWord } = turn;
  const { client, source, entry, text, rerun, burst, skipIds } = input;
  const { guild } = member;
  const { store } = runtime;
  const { asker, mode } = who;
  const message = messageOf(source);
  const carried = source.kind === "continuation" ? source : null;

  const caps = await checkTurnCaps({ store, guild, member, asker, mode, channelId: channel.id });
  if (!caps.ok) {
    const line = caps.message ?? (owesAWord ? capLine(caps.reason, caps.retryAt) : null);
    if (line) await refuse(line);
    else if (caps.reason === "channel_rate") await message?.react("⏳").catch(() => undefined);
    return;
  }

  turn.release = caps.release;

  // staff turns run on that model anyway
  const profile = mode === "answer" ? input.profile : undefined;
  const verdict = await profile?.allowed();
  if (verdict && "refuse" in verdict) return refuse(verdict.refuse);
  const deep = verdict?.go === "deep" ? profile! : null;
  const limits = deep?.limits ?? AGENT_LIMITS[mode];

  const turnId = newId(12);
  const { streamer, publicReply, gone } = openStreamer(turn, turnId, !!deep);
  /** somebody who pressed a button for a new answer hears alone why there is none, as long as nothing of it was posted */
  const toldAlone = async (line: string): Promise<boolean> => {
    if (!rerun || !(await streamer.leave())) return false;
    await refuse(line);
    return true;
  };
  const giveUp = async (line: string): Promise<void> => {
    if (!(await toldAlone(line))) await streamer.fail(line);
  };
  const stopped = registerRunningTurn(turnId, asker.userId, controller);
  let stored = false;
  let result: TurnResult | null = null;
  try {
    // whoever switched the notes off (/privacy) gets answers without them; the notes stay until they are deleted
    const remembers = await memoryOn(client.db, guild.id, asker.userId);
    const built = await buildTurnContent({
      client,
      asker,
      source,
      text,
      entry,
      settings: config.settings,
      rows: config.permissionRows,
      store: remembers ? store : { ...store, memories: { ...store.memories, list: async () => [] } },
      searchesLeft: caps.searchesLeft,
      rerun,
      burst,
      skipIds,
      deep: !!deep,
      maxReads: limits.maxReads,
      areaLines: await headerLines(startOf(turn)),
    });
    await store.turns.start({ id: turnId, guildId: guild.id, channelId: channel.id, userId: asker.userId, mode, entry, parentTurnId: built.parentTurnId, question: questionOf(input, !!deep) });
    stored = true;
    const base = await contextBaseFor({
      client,
      guild,
      channel,
      member,
      turnId,
      instruction: carried?.instruction ?? text,
      replyVisibility: isPrivate(source) ? "private" : "public",
      attachments: built.attachments,
      askedAt: built.askedAt,
      mode,
    });
    const flags = currentApiFlags(deep ? deep.job : mode);
    const web = { search: caps.webSearch, fetch: caps.webSearch && !built.noFetch };
    const old = Date.now() - built.askedAt > LATE_MS;
    const late = entry === "catch_up" || (source.kind === "message" && old);
    const when = late ? sentAt(built.askedAt) : carried && old ? carriedFrom(built.askedAt) : "";
    const spec: TurnSpec = {
      base,
      entry,
      system: [systemFor(mode), when ? { ...built.context, text: `${built.context.text}\n${when}` } : built.context],
      content: built.content,
      tainted: built.tainted,
      taintSources: built.taintSources,
      nonce: built.nonce,
      seenIds: built.seenIds,
      toolset: runtime.registry.toolset(mode, asker.rank, web, flags),
      limits,
      flags,
      ui: streamer,
      signal: controller.signal,
      store,
      forceCard: late || !!carried?.forceCard || (source.kind === "message" && (entry === "mention" || entry === "reply") && mentionedOnTheWay(source.message)),
      publicReply,
      ...(carried ? { sensitive: carried.sensitive, editsPlan: carried.editsPlan } : {}),
    };
    if (deep) streamer.status("Thinking harder…");
    result = await (deep ? runTurn(spec, { job: deep.job }) : runTurn(spec));
    // these two may stand on a status line for a while before they answer anything, so the question is looked at once more
    if (await gone(!!rerun || !!deep)) {
      if (!(await streamer.leave(true))) await streamer.fail(rerun ? QUESTION_GONE : WENT_WRONG);
      else if (rerun) await refuse(QUESTION_GONE);
      return await finishRow(turn, turnId, rowOf({ ...result, status: "stopped" }));
    }
    const answered = result.status === "answered" && !!result.text;
    const empty = !answered && !result.plan && !result.executed.length;
    if (empty && (await toldAlone(controller.signal.reason === GOING_DOWN ? INTERRUPTED : result.text))) return await finishRow(turn, turnId, rowOf(result));
    const posted = await close(turn, turnId, streamer, caps.notice && answered ? { ...result, text: `${result.text}\n-# ${caps.notice}` } : result, {
      parentTurnId: built.parentTurnId,
      deep: !!deep,
      publicReply,
      line: verdict?.go === "plain" && answered ? verdict.line : undefined,
    });
    if (rerun && answered && posted.messageIds.length) await rerun.done().catch((err: unknown) => logger.debug({ err, turnId }, "the buttons of an earlier answer could not be taken away"));
  } catch (err) {
    logger.error({ err, turnId, guildId: guild.id, channelId: channel.id, entry }, "an AI turn failed");
    await giveUp(WENT_WRONG).catch(() => undefined);
    // what was spent still counts, also when the answer could not be posted. Without a result nothing says what the turn
    // had read, so one that continues it must assume the worst
    if (stored) await finishRow(turn, turnId, { ...rowOf({ ...(result ?? NOTHING), status: "failed", text: WENT_WRONG }), ...(result ? {} : { tainted: true, sensitive: true }) });
  } finally {
    stopped();
    caps.release();
  }
}

/**
 * The question as it is stored. What a member may have of the stronger model is counted from these rows, so "[deep]"
 * stands only where it ran; a button that got an ordinary answer instead is still one more try at the same question
 */
function questionOf({ text, label, profile, rerun }: AgentTurnInput, deep: boolean): string {
  const ran = profile && !deep ? (rerun ? "again" : undefined) : label;
  return cut(labelled(text, ran), 300);
}

/** "@ZARU lock this" starts with the mention; "guys, @ZARU lock this" doesn't, so every write waits for a tap */
function mentionedOnTheWay({ client, content }: Message): boolean {
  const mention = `<@!?${client.user?.id}>`;
  return new RegExp(mention).test(content) && !new RegExp(`^\\s*${mention}`).test(content);
}

/** after a dropped connection Discord delivers what was missed as ordinary messages; an order this old waits for a tap */
const LATE_MS = 2 * 60_000;

/** a message answered late: "in 10 minutes" is meant from when it was written */
const sentAt = (at: number): string => `The asker wrote this at ${new Date(at).toISOString().slice(0, 19)}Z, while you were offline: times such as "in 10 minutes" count from then, and how long a punishment, role or pause lasts counts from when it runs.`;
/** a change to something that waited: the same rule, but nobody was away */
const carriedFrom = (at: number): string => `The asker first asked for this at ${new Date(at).toISOString().slice(0, 19)}Z: times such as "in 10 minutes" count from then, and how long a punishment, role or pause lasts counts from when it runs.`;

// ───────────────────────────────────────────────────────────── the end

async function finishRow(turn: Turn, turnId: string, patch: TurnFinish): Promise<void> {
  await turn.runtime.store.turns.finish(turnId, turn.member.guild.id, patch).catch((err: unknown) => logger.error({ err, turnId }, "how an AI turn ended could not be stored"));
}

const rowOf = (result: TurnResult): TurnFinish => ({
  status: result.status,
  // what only some may read stays out of the table: the message itself only says that much
  answer: result.sensitive ? HELD_NOTICE : cut(result.text, 500),
  model: result.usage.model,
  requests: result.usage.requests,
  tools: result.toolsUsed,
  webSearches: result.usage.webSearches,
  costUsd: result.usage.costUsd,
  tainted: result.tainted,
  sensitive: result.sensitive,
  planId: result.plan?.id ?? null,
  ms: result.usage.ms,
});

type Closing = Pick<TurnEnd, "parentTurnId" | "deep" | "publicReply"> & { /** small print */ line?: string };

/** posts the answer or card with what goes under it, then keeps what a reply, the caps and the mod log need */
async function close(turn: Turn, turnId: string, streamer: TurnStreamer, result: TurnResult, { line, ...how }: Closing): Promise<FinishedTurn> {
  const { input, channel, member, who } = turn;
  const { settings } = turn.config;
  const { store } = turn.runtime;
  const { guild } = member;

  // nobody could open a held answer after the restart, so half of one isn't kept for [Show me] either
  const interrupted = result.status === "stopped" && turn.controller.signal.reason === GOING_DOWN;
  const start = startOf(turn);
  const end: TurnEnd = {
    ...start,
    ...how,
    turnId,
    question: messageOf(input.source),
    burst: [...(input.burst ?? [])],
    rerun: input.rerun ?? null,
    isPrivate: start.private,
    // no less strict than the streamer: with a card, also words written after reading what others wrote
    held: !start.private && (result.sensitive || (!!result.plan && (result.plan.tainted || result.tainted))),
    result,
  };
  // a restart leaves no time to ask the areas, and what it cut off is no answer
  const asked = interrupted ? null : underAnswer(end);
  const under = asked && (await asked);
  const cards = interrupted ? null : await otherCard(turn, result);
  // behind [Show me] nobody would read it, and a card without words has no place for it
  const apart = end.held || !result.text;
  const extras: FinishExtras = {
    rows: [...(under?.rows ?? [])],
    line: [line, under?.line, apart ? null : cards].filter(Boolean).join(" · ") || undefined,
  };
  // a card that this turn changes: once its plan is cancelled the new card may count, and never both
  const old = result.editsPlan ?? null;
  let oldIsOver = false;
  const beforeBind = async (): Promise<string | null> => {
    oldIsOver = await store.plans.cancel(old!, guild.id, who.asker.userId).catch(() => false);
    return oldIsOver ? null : DROPPED;
  };
  const posted = await streamer.finish(interrupted ? { ...result, text: INTERRUPTED, sources: [], sensitive: false } : result, { color: settings.embedColor, extras, ...(old ? { beforeBind } : {}) });
  const { thread } = posted;
  if (old && oldIsOver) {
    const plan = await store.plans.get(guild.id, old).catch(() => null);
    const replaced = plan?.cardChannelId === channel.id ? REPLACED : REPLACED_ELSEWHERE;
    if (plan) await closeCard(guild, plan, posted.cardMessageId ? replaced : CANCELLED).catch(() => undefined);
  }
  const more = apart && cards ? await sayApart(turn, cards) : null;
  const at = Date.now();
  const messageIds = [...posted.messageIds, ...(thread?.messageIds ?? []), ...(more ? [more] : [])];
  for (const id of messageIds) rememberAnswer(id, { turnId, guildId: guild.id, userId: who.asker.userId, at });
  await finishRow(turn, turnId, rowOf(result));
  for (const [channelId, ids] of [[channel.id, [...posted.messageIds, ...(more ? [more] : [])]], [thread?.id, thread?.messageIds]] as const) {
    if (!channelId || !ids?.length) continue;
    await store.turns.linkMessages(turnId, guild.id, channelId, [...ids]).catch((err: unknown) => logger.warn({ err, turnId }, "the messages of an AI answer could not be stored: replies continue it only until a restart"));
  }
  const lines = result.executed.filter((step) => !wasPersonal(step)).map((step) => step.line);
  if (lines.length) await postAuditLog(guild, settings, { title: "steps done", askerId: who.asker.userId, turnId, lines });
  if (!interrupted && messageIds.length) await afterAnswer(end, messageIds);
  return posted;
}

// ───────────────────────────────────────────────────────────── cards that still wait

const EARLIER_NAME_MAX = 120;

/** what the asker should know about a card of theirs that this answer leaves waiting; null when there is none, or when nobody can say */
async function otherCard(turn: Turn, result: TurnResult): Promise<string | null> {
  const { plan, editsPlan } = result;
  try {
    if (plan) return editsPlan ? null : await soon(earlierCard(turn, plan), 2_000);
    if (!editsPlan) return null;
    const old = await soon(cardNow(turn.runtime.store, turn.member.guild.id, editsPlan), 2_000);
    if (old?.status !== "pending") return null;
    return old.cardChannelId === turn.channel.id ? "The card above still waits, unchanged." : `Your card still waits, unchanged: ${linkOf(old)}`;
  } catch (err) {
    logger.debug({ err, guildId: turn.member.guild.id }, "the asker's other cards could not be read");
    return null;
  }
}

const linkOf = (plan: PlanRecord): string => `https://discord.com/channels/${plan.guildId}/${plan.cardChannelId}/${plan.cardMessageId}`;

/** the newest other card of theirs in this channel that is about the same: one of its tools, or one of the things it touches. Nothing is replaced by itself */
async function earlierCard({ runtime, channel, member }: Turn, plan: PlanRecord): Promise<string | null> {
  const marks = (of: PlanRecord): string[] => of.steps.flatMap((step) => [`tool ${step.tool}`, ...step.prepared.targets.map((target) => `${target.kind} ${target.id}`)]);
  const same = new Set(marks(plan));
  const rows = await runtime.store.plans.recent(member.guild.id, { requesterId: plan.requesterId, sinceMinutes: DAY_MINUTES, limit: 20 });
  const earlier = rows.find((row) => row.status === "pending" && row.id !== plan.id && row.cardChannelId === channel.id && row.cardMessageId && !isUndoPlan(row) && marks(row).some((mark) => same.has(mark)));
  if (!earlier) return null;
  // what was asked in private is said nowhere else
  if (earlier.replyVisibility === "private") return `An earlier card of yours still waits: ${linkOf(earlier)}.`;
  const first = cutLine(safeLine(earlier.steps[0]!.prepared.summary), EARLIER_NAME_MAX);
  const others = earlier.steps.length - 1;
  return `Your earlier card (${first}${others ? ` and ${others} more` : ""}) still waits: ${linkOf(earlier)}. Press Cancel on it if you don't want both.`;
}

/** a line that has no answer to stand under: a message of its own, for the asker alone when the answer was */
async function sayApart({ input, channel }: Turn, line: string): Promise<string | null> {
  const body = { content: `-# ${line}`, allowedMentions: NO_PINGS };
  try {
    const interaction = isPrivate(input.source) ? interactionOf(input.source) : null;
    if (interaction) {
      await interaction.followUp({ ...body, flags: MessageFlags.Ephemeral });
      return null;
    }
    return (await channel.send(body)).id;
  } catch (err) {
    logger.debug({ err, channelId: channel.id }, "a line about a waiting card could not be posted");
    return null;
  }
}

// ───────────────────────────────────────────────────────────── the scam sweep (no AI)

/** "every channel" and "sab channels se" mean the whole server too */
const allChannels = (text: string): string => text.replace(/\b(?:every|sab|sabhi|saare|sare)\s+channels?\b/gi, "all channels");

/** "remove the scam posts": no AI needed, but the card, the checks and the limits of any other purge */
async function sweepScams(turn: Turn): Promise<void> {
  const { input, runtime, channel, member, who, controller, say } = turn;
  const { client, source, entry, text } = input;
  const { guild } = member;
  const { store } = runtime;
  const tool = runtime.registry.get("purge_messages");
  if (!tool) return answer(turn);

  const turnId = newId(12);
  const asked = (messageOf(source) ?? interactionOf(source))!;
  const base = await contextBaseFor({ client, guild, channel, member, turnId, instruction: text, replyVisibility: isPrivate(source) ? "private" : "public", askedAt: asked.createdTimestamp });
  const ctx = await makeToolContext(base, {
    actorId: member.id,
    planId: null,
    approverId: null,
    step: 1,
    created: createdRegistry(),
    signal: controller.signal,
    taint: () => undefined,
    tainted: () => false,
    progress: () => undefined,
    store,
  });
  const whole = scamSweepIsWholeServer(allChannels(text));
  const call = await prepareCall(tool, { channel: whole ? "everywhere" : `<#${channel.id}>`, count: whole ? 500 : 100, author: "", contains: "", filter: "scam_images", keep_newest: 0 }, ctx);
  if (!call.ok) return say(call.error);

  let plan: PlanRecord;
  try {
    await checkPlanVelocity(ctx, call.prepared.velocity ?? []);
    plan = await store.plans.create({
      id: newPlanId(),
      guildId: guild.id,
      channelId: channel.id,
      requesterId: member.id,
      turnId,
      instruction: cut(text, 500),
      steps: [{ step: 1, tool: tool.name, rawInput: call.rawInput, prepared: call.prepared, why: "risk" }],
      tainted: false,
      taintSources: [],
      askedAt: base.askedAt,
      attachments: [],
      replyVisibility: base.replyVisibility,
      ttlMinutes: agentCaps().confirmTtlMinutes,
    });
  } catch (err) {
    if (err instanceof ToolRefusal) return say(`Nothing was queued. ${err.reason}`);
    throw err;
  }
  await store.turns.start({ id: turnId, guildId: guild.id, channelId: channel.id, userId: who.asker.userId, mode: who.mode, entry, parentTurnId: null, question: questionOf(input, false) });
  const { streamer, publicReply } = openStreamer(turn, turnId, false);
  await close(turn, turnId, streamer, { ...NOTHING, status: "queued", plan, toolsUsed: [tool.name] }, { parentTurnId: null, deep: false, publicReply });
}
