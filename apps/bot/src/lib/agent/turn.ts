// One AI turn from the first word to the stored answer (design.md §1.1-§1.4, §3.2): who asks and in which mode, the
// lines that need no AI, the caps, what Claude is given, the loop, and what is posted and kept afterwards. Entry points
// reach it through entry.ts; everything here runs only once init.ts has set the runtime.
import { randomInt } from "node:crypto";
import { GuildMember, MessageFlags, type GuildBasedChannel, type GuildTextBasedChannel, type Message, type TextBasedChannel } from "discord.js";
import type { GuildSettings } from "@knox/config";
import type { KnoxClient } from "../../client.js";
import { logger } from "../../logger.js";
import { isConfigUnknown, overrideDecision } from "../../permissions/resolve.js";
import { scamSweepIsWholeServer } from "../../modules/moderation/lib/purge-messages.js";
import type { CommandOverrideRow, PermissionRoleRow } from "../../types.js";
import { chatOnCooldown, greetingReply, makerReply, ownershipRefusal } from "../assistant/chat.js";
import { isScamSweepOrder } from "../assistant/run.js";
import { currentApiFlags } from "../claude.js";
import { postAuditLog } from "./audit.js";
import { capLine, checkTurnCaps } from "./caps.js";
import { buildTurnContent, type TurnSource } from "./context/content.js";
import { systemFor } from "./context/prompts.js";
import { isStop, isThanks, rememberAnswer, thumbsUp, type AgentTurnInput } from "./entry.js";
import { ToolRefusal } from "./errors.js";
import { AGENT_LIMITS, agentCaps, agentEnabledFor } from "./flags.js";
import { agentRankOf, askerFrom, nonStaffCanView } from "./gate.js";
import { runTurn } from "./loop.js";
import { discordCode } from "./resolve.js";
import { agentRuntime } from "./runtime.js";
import { cut } from "./sanitize.js";
import { contextBaseFor, createdRegistry, makeToolContext, prepareCall } from "./step.js";
import type { AgentMode, AgentRuntime, Asker, PlanRecord, TurnEntry, TurnFinish, TurnResult } from "./types.js";
import { NO_PINGS, isPersonal } from "./ui/cards.js";
import { HELD_NOTICE } from "./ui/leak-guard.js";
import { resetPlansForTests, stopAllPlans, stopReason } from "./ui/plan-runner.js";
import { registerRunningTurn, runningPlansOf } from "./ui/running.js";
import { createStreamer, type StreamTarget, type TurnStreamer } from "./ui/streamer.js";
import { checkPlanVelocity } from "./velocity.js";

// ───────────────────────────────────────────────────────────── who asks

export type Who = {
  asker: Asker;
  /** the kind of turn this entry point gives them */
  mode: AgentMode;
  /** AI_AGENT and the provider allow that kind of turn */
  enabled: boolean;
  /** /safety blocks /ask for them: no answers, at any entry point (staff turns don't depend on it) */
  blocked: boolean;
  /** they are too new here, or the server is under a raid: no answers for now, and this line says why */
  heldBack: string | null;
};

type Config = { settings: GuildSettings; permissionRows: PermissionRoleRow[]; overrides: CommandOverrideRow[] };

function whoIs(config: Config, member: GuildMember, channelId: string, entry: TurnEntry): Who | null {
  if (isConfigUnknown(config.permissionRows) || isConfigUnknown(config.overrides)) return null;
  const asker = askerFrom(member, agentRankOf(member, config.permissionRows), channelId);
  // askerFrom looks the deny up in the settings in memory, which can be gone by now: `config` is what was just read
  const denied = !asker.isGuildOwner && overrideDecision(member, "zaru", config.overrides) === "deny";
  // the AI channel answers everyone, staff too: there they act with "zaru, …"
  let mode: AgentMode = entry === "ai_channel" || denied ? "answer" : asker.mode;
  // nothing older answers /ask or a reply, so where staff turns are switched off they get answers like everyone
  if (mode === "agent" && (entry === "slash_ask" || entry === "reply") && !agentEnabledFor("agent")) mode = "answer";
  return {
    asker: { ...asker, mode },
    mode,
    enabled: agentEnabledFor(mode),
    blocked: mode === "answer" && !asker.isGuildOwner && overrideDecision(member, "ask", config.overrides) === "deny",
    heldBack: mode === "answer" ? heldBack(member, asker, config.settings, Date.now()) : null,
  };
}

/** from the settings already in memory; null while they are still loading */
export function whoAsks(client: KnoxClient, member: GuildMember, channelId: string, entry: TurnEntry): Who | null {
  const config = client.guildConfig.peek(member.guild.id);
  return config ? whoIs(config, member, channelId, entry) : null;
}

/** a member without staff rank can read this channel, or nobody knows yet */
export function othersCanRead(client: KnoxClient, channel: TextBasedChannel | null): boolean {
  const config = channel && !channel.isDMBased() ? client.guildConfig.peek(channel.guild.id) : undefined;
  return !config || isConfigUnknown(config.permissionRows) || nonStaffCanView(channel as GuildBasedChannel, config.permissionRows);
}

/** too new here, or the server is under a raid: decided before anything is said, so a raider learns nothing (§3.2 step 4) */
function heldBack(member: GuildMember, asker: Asker, { moderation }: GuildSettings, now: number): string | null {
  if (asker.rank === "mod" || asker.rank === "admin" || asker.rank === "owner") return null;
  const caps = agentCaps();
  const from = Math.max((member.joinedTimestamp ?? 0) + caps.newMemberMinutes * 60_000, member.user.createdTimestamp + caps.newAccountDays * 86_400_000);
  if (from > now) return capLine("new_member", from);
  const raidEnds = moderation.raidModeUntil ? Date.parse(moderation.raidModeUntil) : NaN;
  if (moderation.raidMode && !(raidEnds <= now)) return capLine("raid", Number.isFinite(raidEnds) ? raidEnds : null);
  return moderation.lockdownChannelIds.length ? capLine("raid", null) : null;
}

// ───────────────────────────────────────────────────────────── one turn per person

type Running = { controller: AbortController; told: boolean; /** settles when the turn is over; it never fails */ over: Promise<void> };
const running = new Map<string, Running>();
const keyOf = (guildId: string, userId: string): string => `${guildId}:${userId}`;
/** the bot is going down: no turn starts any more */
let closing = false;

export function hasRunningTurn(guildId: string, userId: string): boolean {
  return running.has(keyOf(guildId, userId)) || runningPlansOf(guildId, userId).length > 0;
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
  closing = false;
  resetPlansForTests();
}

function newId(length: number): string {
  let id = "";
  for (let i = 0; i < length; i++) id += randomInt(36).toString(36);
  return id;
}

const STILL = "Still answering your last one…";
const BLOCKED = "You can't ask ZARU's AI in this server.";
const WENT_WRONG = "That went wrong on my side. Try again.";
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
  input: AgentTurnInput;
  runtime: AgentRuntime;
  channel: GuildTextBasedChannel;
  member: GuildMember;
  config: Config;
  who: Who;
  controller: AbortController;
  /** one line instead of an answer */
  say: (line: string) => Promise<void>;
  /** why there is no answer: after a slash command only the asker sees it */
  refuse: (line: string) => Promise<void>;
  /** gives back the turn's place among the running ones, once it has one */
  release: () => void;
};

/** "legacy" is only returned while nothing has been said and nothing counted */
export async function runAgentTurn(input: AgentTurnInput): Promise<"handled" | "legacy"> {
  const { client, source, entry } = input;
  const runtime = agentRuntime();
  const from = source.kind === "message" ? source.message : source.interaction;
  const userId = source.kind === "message" ? source.message.author.id : source.interaction.user.id;
  const { guild, channel } = from;
  if (!runtime || !guild || !channel?.isTextBased() || channel.isDMBased()) return "legacy";
  const member = from.member instanceof GuildMember ? from.member : (guild.members.cache.get(userId) ?? (await guild.members.fetch(userId).catch(() => null)));
  if (!member) return "legacy";
  const config = await client.guildConfig.get(guild.id);
  // the Admin module is the AI's switch in a server; the AI channel has the Community one, which its handler checks
  if (entry !== "ai_channel" && !config.settings.moduleFlags.admin) return "legacy";
  const who = whoIs(config, member, channel.id, entry);
  if (!who?.enabled) return "legacy";

  const slash = source.kind === "interaction";
  const say = async (line: string): Promise<void> => {
    const body = { content: line, allowedMentions: NO_PINGS };
    try {
      const said = await (source.kind === "message" ? source.message.reply(body) : source.interaction.editReply(body));
      // "What do you need?" and "Try again" ask for a reply
      rememberAnswer(said.id, { turnId: null, guildId: guild.id, userId, at: Date.now() });
    } catch (err) {
      logger.debug({ err, channelId: channel.id }, "an AI notice could not be posted");
    }
  };
  const refuse = async (line: string): Promise<void> => {
    if (source.kind === "message" || isPrivate(source)) return say(line);
    const { interaction } = source;
    // a public "thinking…" can't be made private, and while it is there the next message takes its place
    const cleared = await interaction.deleteReply().then(
      () => true,
      () => false,
    );
    if (!cleared) return say(line);
    await interaction.followUp({ content: line, allowedMentions: NO_PINGS, flags: MessageFlags.Ephemeral }).catch((err: unknown) => logger.debug({ err, channelId: channel.id }, "an AI notice could not be posted"));
  };

  if (closing) {
    // a message stays unanswered: the catch-up after the restart may still take it
    if (slash) await refuse(INTERRUPTED);
    return "handled";
  }
  if (who.blocked) {
    if (slash) await refuse(BLOCKED);
    return "handled";
  }

  const key = keyOf(guild.id, userId);
  const last = running.get(key);
  if (last && isStop(input.text)) {
    last.controller.abort(stopReason(userId));
    if (slash) await say("Stopping. What I already did stays done.");
    return "handled";
  }
  if (isStop(input.text)) {
    const plans = runningPlansOf(guild.id, userId);
    for (const plan of plans) plan.controller.abort(stopReason(userId));
    if (plans.length) {
      await say("Stopping after the current step. What's done stays done.");
      return "handled";
    }
  }
  if (who.heldBack) {
    if (slash) await refuse(who.heldBack);
    return "handled";
  }
  if (isThanks(input.text) && !hasFiles(source)) {
    // in the AI channel people also say "ok" to each other
    if (slash) await say("👍");
    else if (entry !== "ai_channel") await thumbsUp(source.message);
    return "handled";
  }
  if (who.mode === "answer" && !slash && entry !== "catch_up" && chatOnCooldown(channel.id, userId)) return "handled";

  const known = hasFiles(source) ? "" : greetingReply(input.text) || makerReply(input.text) || ownershipRefusal(input.text);
  if (known) {
    await say(known);
    return "handled";
  }

  if (last) {
    // members' messages hear it once per answer; staff and slash commands every time
    if (slash || who.mode === "agent" || !last.told) {
      last.told = true;
      await refuse(STILL);
    }
    return "handled";
  }
  // no await since `last` was read, so two messages at once can't both get here
  const mine: Running = { controller: new AbortController(), told: false, over: Promise.resolve() };
  running.set(key, mine);
  const turn: Turn = { input, runtime, channel, member, config, who, controller: mine.controller, say, refuse, release: () => undefined };
  const work = (async () => {
    try {
      await (who.mode === "agent" && isScamSweepOrder(allChannels(input.text)) ? sweepScams(turn) : answer(turn));
    } catch (err) {
      logger.error({ err, guildId: guild.id, channelId: channel.id, entry }, "an AI turn failed");
      await say(WENT_WRONG);
    } finally {
      turn.release();
      if (running.get(key) === mine) running.delete(key);
    }
  })();
  let timer: NodeJS.Timeout | undefined;
  const tooLong = new Promise<void>((resolve) => {
    timer = setTimeout(() => {
      logger.error({ guildId: guild.id, channelId: channel.id, entry }, "an AI turn never ended: its place is free again");
      mine.controller.abort("it never ended");
      turn.release();
      if (running.get(key) === mine) running.delete(key);
      resolve(say(WENT_WRONG));
    }, LONGEST_MS);
  });
  mine.over = Promise.race([work, tooLong]).finally(() => clearTimeout(timer));
  await mine.over;
  return "handled";
}

const hasFiles = (source: TurnSource): boolean => (source.kind === "message" ? source.message.attachments.size > 0 : source.attachment !== null);

// ───────────────────────────────────────────────────────────── the turn itself

const isPrivate = (source: TurnSource): boolean => source.kind === "interaction" && source.interaction.ephemeral === true;

type Opened = { streamer: TurnStreamer; publicReply: boolean; /** a member's question was deleted before anything was posted */ gone: () => Promise<boolean> };

function openStreamer(turn: Turn, turnId: string): Opened {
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
  let gone = async (): Promise<boolean> => false;
  let target: StreamTarget;
  if (source.kind === "interaction") {
    target = { kind: "interaction", interaction: noting(source.interaction, "editReply", posted), ephemeral };
  } else if (who.mode === "answer") {
    const question = whileItStands(source.message, controller);
    gone = question.gone;
    target = { kind: "reply", message: noting(question.message, "reply", posted) };
  } else {
    // staff may well delete their own order with it ("clear the last 20 messages")
    target = { kind: "reply", message: noting(source.message, "reply", posted) };
  }
  const { blockedWords } = config.settings.moderation;
  return { publicReply, gone, streamer: createStreamer(target, { turnId, askerId: who.asker.userId, mode: who.mode, publicReply, showStop: who.mode === "agent", blockedWords }) };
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

/** a member's question that was removed gets no public answer: the first reply to it is held back and the turn ends */
function whileItStands(message: Message, controller: AbortController): { message: Message; gone: () => Promise<boolean> } {
  let answered = false;
  const gone = async (): Promise<boolean> => !answered && !(await stillThere(message));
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
  const { input, runtime, channel, member, config, who, controller, refuse } = turn;
  const { client, source, entry, text } = input;
  const { guild } = member;
  const { store } = runtime;
  const { asker, mode } = who;

  const caps = await checkTurnCaps({ store, guild, member, asker, mode, channelId: channel.id });
  if (!caps.ok) {
    const line = caps.message ?? (source.kind === "interaction" ? capLine(caps.reason, caps.retryAt) : null);
    if (line) await refuse(line);
    else if (caps.reason === "channel_rate" && source.kind === "message") await source.message.react("⏳").catch(() => undefined);
    return;
  }

  turn.release = caps.release;

  const turnId = newId(12);
  const { streamer, publicReply, gone } = openStreamer(turn, turnId);
  const stopped = registerRunningTurn(turnId, asker.userId, controller);
  let stored = false;
  let result: TurnResult | null = null;
  try {
    const built = await buildTurnContent({ client, asker, source, text, entry, settings: config.settings, rows: config.permissionRows, store, searchesLeft: caps.searchesLeft });
    await store.turns.start({ id: turnId, guildId: guild.id, channelId: channel.id, userId: asker.userId, mode, entry, parentTurnId: built.parentTurnId, question: cut(text, 300) });
    stored = true;
    const base = await contextBaseFor({
      client,
      guild,
      channel,
      member,
      turnId,
      instruction: text,
      replyVisibility: isPrivate(source) ? "private" : "public",
      attachments: built.attachments,
      askedAt: built.askedAt,
      mode,
    });
    const flags = currentApiFlags(mode);
    const web = { search: caps.webSearch, fetch: caps.webSearch };
    const late = entry === "catch_up" || (source.kind === "message" && Date.now() - built.askedAt > LATE_MS);
    result = await runTurn({
      base,
      entry,
      system: [systemFor(mode), late ? { ...built.context, text: `${built.context.text}\n${sentAt(built.askedAt)}` } : built.context],
      content: built.content,
      tainted: built.tainted,
      taintSources: built.taintSources,
      nonce: built.nonce,
      seenIds: built.seenIds,
      toolset: runtime.registry.toolset(mode, asker.rank, web, flags),
      limits: AGENT_LIMITS[mode],
      flags,
      ui: streamer,
      signal: controller.signal,
      store,
      forceCard: late || (source.kind === "message" && (entry === "mention" || entry === "reply") && mentionedOnTheWay(source.message)),
      publicReply,
    });
    if (await gone()) {
      await streamer.fail(WENT_WRONG);
      return await finishRow(turn, turnId, rowOf({ ...result, status: "stopped" }));
    }
    await close(turn, turnId, streamer, caps.notice && result.status === "answered" && result.text ? { ...result, text: `${result.text}\n-# ${caps.notice}` } : result);
  } catch (err) {
    logger.error({ err, turnId, guildId: guild.id, channelId: channel.id, entry }, "an AI turn failed");
    await streamer.fail(WENT_WRONG).catch(() => undefined);
    // what was spent still counts, also when the answer could not be posted. Without a result nothing says what the turn
    // had read, so one that continues it must assume the worst
    if (stored) await finishRow(turn, turnId, { ...rowOf({ ...(result ?? NOTHING), status: "failed", text: WENT_WRONG }), ...(result ? {} : { tainted: true, sensitive: true }) });
  } finally {
    stopped();
    caps.release();
  }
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

/** posts the answer or card, then keeps what a reply, the caps and the mod log need */
async function close(turn: Turn, turnId: string, streamer: TurnStreamer, result: TurnResult): Promise<void> {
  const { channel, member, who } = turn;
  const { settings } = turn.config;
  const { store } = turn.runtime;
  const { guild } = member;
  const staffButton = who.mode === "answer" && result.toolsUsed.includes("staff_list") && !!settings.features.ticketCategoryId && settings.moduleFlags.community;

  // nobody could open a held answer after the restart, so half of one isn't kept for [Show me] either
  const interrupted = result.status === "stopped" && turn.controller.signal.reason === GOING_DOWN;
  const posted = await streamer.finish(interrupted ? { ...result, text: INTERRUPTED, sources: [], sensitive: false } : result, { color: settings.embedColor, staffButton });
  const at = Date.now();
  for (const id of posted.messageIds) rememberAnswer(id, { turnId, guildId: guild.id, userId: who.asker.userId, at });
  await finishRow(turn, turnId, rowOf(result));
  if (posted.messageIds.length) {
    await store.turns.linkMessages(turnId, guild.id, channel.id, posted.messageIds).catch((err: unknown) => logger.warn({ err, turnId }, "the messages of an AI answer could not be stored: replies continue it only until a restart"));
  }
  const lines = result.executed.filter((step) => !isPersonal(step.tool)).map((step) => step.line);
  if (lines.length) await postAuditLog(guild, settings, { title: "steps done", askerId: who.asker.userId, turnId, lines });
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
  const asked = source.kind === "message" ? source.message : source.interaction;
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
      id: newId(10),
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
  await store.turns.start({ id: turnId, guildId: guild.id, channelId: channel.id, userId: who.asker.userId, mode: who.mode, entry, parentTurnId: null, question: cut(text, 300) });
  await close(turn, turnId, openStreamer(turn, turnId).streamer, { ...NOTHING, status: "queued", plan, toolsUsed: [tool.name] });
}
