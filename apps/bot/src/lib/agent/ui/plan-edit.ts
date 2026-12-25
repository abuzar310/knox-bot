// A waiting card gets a successor (cards-input.md §3): by [Change...] and its form, or by a reply. At no moment can two
// cards of one change be approved: the old plan is cancelled in the database before the new card counts, and whatever
// fails on the way leaves one of them, or none. Unticking copies the kept steps as they are and asks no Claude; words
// start a turn, which prepares every step anew. Words never approve anything here.
import {
  CheckboxGroupBuilder,
  LabelBuilder,
  MessageFlags,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
  type ButtonInteraction,
  type EmbedBuilder,
  type Guild,
  type GuildTextBasedChannel,
  type Message,
  type ModalSubmitInteraction,
} from "discord.js";
import type { KnoxClient } from "../../../client.js";
import { logger } from "../../../logger.js";
import type { AreaPress } from "../areas/types.js";
import { cancelCard, cardNow, changedInstruction, newPlanId, privateCardLine, seenOn, stepsAsCalls, stepsInIds, wasSensitive } from "../change-card.js";
import type { Continuation } from "../context/content.js";
import { isStop, rememberAnswer, startAgentTurn } from "../entry.js";
import { ToolRefusal } from "../errors.js";
import { agentCaps } from "../flags.js";
import { createdNameKey, parsePendingTargetId } from "../resolve.js";
import { agentRuntime } from "../runtime.js";
import { cut } from "../sanitize.js";
import { contextBaseFor, createdRegistry, makeToolContext } from "../step.js";
import type { AgentStore, NewPlan, PlanRecord, PlannedStep } from "../types.js";
import { checkPlanVelocity } from "../velocity.js";
import { CANCELLED, DROPPED, NO_PINGS, REPLACED, approvalCard, bindCard, cardColor, closeCard, closedCard, cutLine, editFormId, editMessage, filesOf, findMessage, isChangeable, isUndoPlan, ownTexts, rowsOf, safeLine, tell, withPlanCard } from "./cards.js";
import { AI_OFF, CARD_GONE } from "./plan-runner.js";

export const STILL_WAITS = "Your card still waits.";
const NOT_SAVED = `I couldn't save the change. ${STILL_WAITS}`;
const NOT_POSTED = `I couldn't post the new card in this channel. ${STILL_WAITS}`;
const NOT_SHOWN = `I couldn't show you the text on the new card in private. ${STILL_WAITS}`;
const NOT_BOUND = "I couldn't save the new card; ask again.";
const UNCHANGED = "Nothing changed. The card still waits.";
const NOT_ITS_CARD = "This isn't that plan's own card, so it can't be changed from here.";
const NOT_READY = "I'm still setting this card up. Press it again in a moment.";
const ONE_STEP = "There is only one step on this card. Reply to it with what should be different, or press Cancel.";
const ALL_NEED_IT = "Every step you kept needs one you took out, so nothing changed. The card still waits.";
const CANT_CHECK = "I can't check your limits right now; try again in a moment.";

// ───────────────────────────────────────────────────────────── one card for another

/**
 * The one order in which a new card takes the place of one that waits. `before` runs while neither the old card is
 * closed nor the new one can be approved; when it gives false, the old card stays. A crash anywhere in here leaves at
 * most one of the two that can be approved: a card that isn't bound to its message never can be.
 */
export async function replaceCard(input: {
  guild: Guild;
  channel: GuildTextBasedChannel;
  store: AgentStore;
  old: PlanRecord;
  next: NewPlan;
  notes?: string[];
  /** the message the new card replies to */
  replyTo?: string | null;
  before?: (plan: PlanRecord, color: string | undefined) => Promise<boolean>;
}): Promise<{ ok: true; plan: PlanRecord; message: Message } | { ok: false; line: string }> {
  const { guild, channel, store, old, next } = input;
  const color = await cardColor(guild.client as unknown as KnoxClient, guild.id);

  let plan: PlanRecord;
  try {
    plan = await store.plans.create(next);
  } catch (err) {
    logger.warn({ err, planId: old.id }, "a changed plan could not be stored");
    return { ok: false, line: NOT_SAVED };
  }
  const drop = (): Promise<unknown> => store.plans.cancel(plan.id, plan.guildId, plan.requesterId).catch((err: unknown) => logger.warn({ err, planId: plan.id }, "a changed plan that was dropped could not be closed: nobody can approve it, and it expires"));
  // both times are the database's, so a wrong clock here changes nothing: the old card has no time left to pass on
  if (plan.expiresAt.getTime() <= plan.createdAt.getTime()) {
    await drop();
    return { ok: false, line: CARD_GONE };
  }

  let message: Message;
  try {
    const { embed, buttons, file } = approvalCard(plan, { color, notes: input.notes, sendsFile: true });
    const reply = input.replyTo ? { reply: { messageReference: input.replyTo, failIfNotExists: false } } : {};
    message = await channel.send({ embeds: [embed], components: rowsOf(buttons), ...filesOf(file), allowedMentions: NO_PINGS, ...reply });
  } catch (err) {
    logger.warn({ err, planId: plan.id, channelId: channel.id }, "a changed card could not be posted");
    await drop();
    return { ok: false, line: NOT_POSTED };
  }
  const instead = (line: string): Promise<boolean> => editMessage(message, (now) => withPlanCard(now, plan.id, closedCard(plan.id, line, color)));

  // nobody approves a text they were not shown
  if (input.before && !(await input.before(plan, color).catch(() => false))) {
    await Promise.all([drop(), instead(NOT_SHOWN)]);
    return { ok: false, line: NOT_SHOWN };
  }
  // no answer from the database counts as "it already ran"
  if (!(await store.plans.cancel(old.id, old.guildId, old.requesterId).catch(() => false))) {
    await Promise.all([drop(), instead(DROPPED)]);
    return { ok: false, line: DROPPED };
  }
  if (!(await bindCard(store, plan, message))) {
    await Promise.all([drop(), instead(NOT_BOUND), closeCard(guild, old, CANCELLED)]);
    return { ok: false, line: NOT_BOUND };
  }
  // the new card is an answer like the old one: a reply to it goes on from here
  rememberAnswer(message.id, { turnId: plan.turnId, guildId: guild.id, userId: plan.requesterId, at: Date.now() });
  await Promise.all([
    closeCard(guild, old, REPLACED),
    store.turns.linkMessages(plan.turnId, guild.id, message.channelId, [message.id]).catch((err: unknown) => logger.warn({ err, planId: plan.id }, "a changed card could not be linked to its turn")),
  ]);
  return { ok: true, plan, message };
}

// ───────────────────────────────────────────────────────────── [Change...]

const GROUP = 10;
const groupId = (i: number): string => `steps${i}`;
const WORDS_ID = "words";
const WORDS_MAX = 1_000;
const LABEL_MAX = 100;

/** a form shows no mentions, times or markdown, so a step's summary is written out in names */
function plainLabel(step: PlannedStep, guild: Guild): string {
  const known = (id: string): string | undefined => step.prepared.targets.find((target) => target.id === id)?.label.replace(/^[@#]/, "");
  const text = step.prepared.summary
    .replace(/<@!?(\d{17,20})>/g, (_all, id: string) => `@${guild.members.cache.get(id)?.user.username ?? guild.client.users.cache.get(id)?.username ?? known(id) ?? id}`)
    .replace(/<@&(\d{17,20})>/g, (_all, id: string) => `@${guild.roles.cache.get(id)?.name ?? known(id) ?? id}`)
    .replace(/<#(\d{17,20})>/g, (_all, id: string) => `#${guild.channels.cache.get(id)?.name ?? known(id) ?? id}`)
    .replace(/<t:(\d{1,12})(?::\w)?>/g, (_all, at: string) => `${new Date(Number(at) * 1000).toISOString().slice(0, 16).replace("T", " ")} UTC`)
    .replace(/<a?(:\w+:)\d+>/g, "$1")
    .replace(/\\([\\*_~`|>#[\]()-])/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
  return cut(`${step.step}. ${text}`, LABEL_MAX);
}

export function editForm(plan: PlanRecord, guild: Guild): ModalBuilder {
  const form = new ModalBuilder().setCustomId(editFormId(plan.id)).setTitle("Change this plan");
  for (let i = 0; i * GROUP < plan.steps.length; i++) {
    const steps = plan.steps.slice(i * GROUP, (i + 1) * GROUP);
    const label = plan.steps.length > GROUP ? `Steps to run (${steps[0]!.step} to ${steps.at(-1)!.step})` : "Steps to run";
    const ticks = new CheckboxGroupBuilder()
      .setCustomId(groupId(i))
      .setRequired(false)
      .setMinValues(0)
      .setOptions(steps.map((step) => ({ label: plainLabel(step, guild), value: String(step.step), default: true })));
    form.addLabelComponents(new LabelBuilder().setLabel(label).setCheckboxGroupComponent(ticks));
  }
  const words = new TextInputBuilder().setCustomId(WORDS_ID).setStyle(TextInputStyle.Paragraph).setRequired(false).setMaxLength(WORDS_MAX);
  return form.addLabelComponents(new LabelBuilder().setLabel("Or say what to change (optional)").setTextInputComponent(words));
}

/** why this person can't use a waiting card's own buttons from here, or null; `verb`: what the button does */
export function whyNotHere(plan: PlanRecord | null, userId: string, messageId: string | undefined, guild: Guild, verb: string): string | null {
  if (!plan) return CARD_GONE;
  if (plan.requesterId !== userId) return `Only <@${plan.requesterId}> can ${verb}.`;
  if (plan.cardMessageId && plan.cardMessageId !== messageId) return NOT_ITS_CARD;
  if (plan.status !== "pending") {
    // it never ran, so what it shows is over; a card that ran shows its own result
    const line = plan.status === "expired" ? "Expired. Ask again." : plan.status === "cancelled" ? CANCELLED : null;
    if (line) void closeCard(guild, plan, line).catch(() => undefined);
    return CARD_GONE;
  }
  return plan.cardMessageId ? null : NOT_READY;
}

/** why this person can't change this card from here, or null */
function whyNot(plan: PlanRecord | null, userId: string, messageId: string | undefined, guild: Guild): string | null {
  const why = whyNotHere(plan, userId, messageId, guild, "change this");
  if (why || !plan) return why;
  if (isUndoPlan(plan)) return "This card takes back what I did, so there is nothing to change on it.";
  return isChangeable(plan) ? null : ONE_STEP;
}

/** [Change...]: the form with every step ticked */
export async function openEditForm(press: AreaPress, planId: string, client: KnoxClient): Promise<void> {
  if (!press.isButton()) return;
  const store = agentRuntime()?.store;
  if (!store) return tell(press, AI_OFF);
  const plan = await cardNow(store, press.guild.id, planId);
  const why = whyNot(plan, press.user.id, press.message.id, press.guild);
  if (why || !plan) return tell(press, why ?? CARD_GONE);
  await press.showModal(editForm(plan, press.guild));
}

/** how many of the steps that had to go a line names, and how much of each */
const NAMED_MAX = 3;
const NAME_MAX = 80;

/** the kept steps get new numbers, so a step that is gone is named by what it does */
function alsoLeftOut(gone: readonly PlannedStep[], maker: PlannedStep): string {
  const name = (step: PlannedStep): string => cutLine(safeLine(step.prepared.summary), NAME_MAX);
  if (gone.length === 1) return `Also left out: ${name(gone[0]!)}, because it needed: ${name(maker)}.`;
  const more = gone.length - NAMED_MAX;
  return `Also left out: ${gone.length} steps (${gone.slice(0, NAMED_MAX).map(name).join("; ")}${more > 0 ? ` and ${more} more` : ""}), because they needed: ${name(maker)}.`;
}

/** the steps that stay, renumbered, and why others had to go with the ones that were taken out: one line for each of those */
export function keepSteps(steps: readonly PlannedStep[], ticked: ReadonlySet<number>): { kept: PlannedStep[]; notes: string[] } {
  const out = new Set(steps.filter((step) => !ticked.has(step.step)).map((step) => step.step));
  /** the step that was taken out → the ones that had to go with it, at the end of a chain too */
  const went = new Map<PlannedStep, PlannedStep[]>();
  /** the earlier step that makes what this pending id stands for */
  const makerOf = (id: string, before: number): PlannedStep | undefined => {
    const wanted = parsePendingTargetId(id);
    if (!wanted) return undefined;
    const key = createdNameKey(wanted.kind, wanted.name);
    return steps.find((step) => step.step < before && step.prepared.creates?.some((made) => createdNameKey(made.kind, made.name) === key));
  };
  // a step only ever needs an earlier one, so one pass from the top finds chains of any length. Something of the same
  // name may exist already: the step was about the new one all the same
  for (const step of steps) {
    if (out.has(step.step)) continue;
    const needed = step.prepared.targets.flatMap((target) => [target.id, target.channelId ?? ""]).map((id) => makerOf(id, step.step)).find((maker) => maker && out.has(maker.step));
    if (!needed) continue;
    out.add(step.step);
    const first = [...went].find(([, gone]) => gone.includes(needed))?.[0] ?? needed;
    went.set(first, [...(went.get(first) ?? []), step]);
  }
  return { kept: steps.filter((step) => !out.has(step.step)).map((step, i) => ({ ...step, step: i + 1 })), notes: [...went].map(([maker, gone]) => alsoLeftOut(gone, maker)) };
}

/** the whole new plan against the asker's limits, as at Approve; null, or why it can't be */
async function overLimits(input: { client: KnoxClient; guild: Guild; channel: GuildTextBasedChannel; store: AgentStore; plan: PlanRecord; steps: readonly PlannedStep[] }): Promise<string | null> {
  const { client, guild, channel, store, plan, steps } = input;
  try {
    const member = await guild.members.fetch({ user: plan.requesterId, force: true });
    const base = await contextBaseFor({ client, guild, channel, member, turnId: plan.turnId, instruction: plan.instruction, replyVisibility: plan.replyVisibility, attachments: plan.attachments, askedAt: plan.askedAt });
    const ctx = await makeToolContext(base, {
      actorId: plan.requesterId,
      planId: plan.id,
      approverId: null,
      step: 1,
      created: createdRegistry(),
      signal: new AbortController().signal,
      taint: () => undefined,
      tainted: () => plan.tainted,
      progress: () => undefined,
      store,
      seenIds: null,
    });
    await checkPlanVelocity(ctx, steps.flatMap((step) => step.prepared.velocity ?? []));
    return null;
  } catch (err) {
    if (err instanceof ToolRefusal) return err.reason;
    logger.warn({ err, planId: plan.id }, "a changed plan could not be checked against its asker's limits");
    return CANT_CHECK;
  }
}

/** the steps that are still ticked; numbers the plan doesn't have mean nothing */
function tickedIn(press: ModalSubmitInteraction, steps: readonly PlannedStep[]): Set<number> {
  const values = steps.filter((_step, i) => i % GROUP === 0).flatMap((_step, i) => (press.fields.fields.has(groupId(i)) ? press.fields.getCheckboxGroup(groupId(i)) : []));
  return new Set(steps.filter((step) => values.includes(String(step.step))).map((step) => step.step));
}

/** the sent form. Without words only the ticks count, and no Claude is asked */
export async function sendEditForm(press: AreaPress, planId: string, client: KnoxClient): Promise<void> {
  if (!press.isModalSubmit()) return;
  const store = agentRuntime()?.store;
  if (!store) return tell(press as unknown as ButtonInteraction, AI_OFF);
  const { guild, user } = press;
  const words = press.fields.fields.has(WORDS_ID) ? press.fields.getTextInputValue(WORDS_ID).trim() : "";
  const later = async (onlyAsker: boolean): Promise<void> => {
    await press.deferReply(onlyAsker ? { flags: MessageFlags.Ephemeral } : {});
    press.ephemeral = onlyAsker;
  };
  const say = async (content: string, texts?: EmbedBuilder): Promise<void> => void (await press.editReply({ content: cut(content, 2_000), embeds: texts ? [texts] : [], allowedMentions: NO_PINGS }));
  // Discord waits three seconds. With words the answer is as open as the first request was, and only the plan knows that
  if (!words) await later(true);
  const plan = await cardNow(store, guild.id, planId);
  const why = whyNot(plan, user.id, press.message?.id, guild);
  if (why || !plan) return words ? tell(press as unknown as ButtonInteraction, why ?? CARD_GONE) : say(why ?? CARD_GONE);
  const card = press.message as Message<true>;
  const ticked = tickedIn(press, plan.steps);

  if (words) {
    await later(plan.replyVisibility === "private");
    if (cancelsCard(words)) return say((await cancelCard(store, guild, plan)) ? CANCELLED : CARD_GONE);
    const source = await continuationOf({ from: press, store, plan, card, words, takenOut: plan.steps.filter((step) => !ticked.has(step.step)).map((step) => step.step) });
    if ((await startAgentTurn({ client, source, text: words, entry: "reply", private: plan.replyVisibility === "private", acknowledged: true })) === "legacy") await say(AI_OFF);
    return;
  }

  if (ticked.size === plan.steps.length) return say(UNCHANGED);
  if (!ticked.size) return say((await cancelCard(store, guild, plan)) ? CANCELLED : CARD_GONE);
  const { kept, notes } = keepSteps(plan.steps, ticked);
  if (!kept.length) return say(ALL_NEED_IT);
  const channel = card.channel as GuildTextBasedChannel;
  const refusal = await overLimits({ client, guild, channel, store, plan, steps: kept });
  if (refusal) return say(`${refusal} ${STILL_WAITS}`);
  const { id: _id, status: _status, cardChannelId: _where, cardMessageId: _message, decidedBy: _by, decidedAt: _at, results: _results, createdAt: _made, expiresAt, ...same } = plan;
  let texts: EmbedBuilder | null = null;
  const made = await replaceCard({
    guild,
    channel,
    store,
    old: plan,
    // as long as the old card had left, and not a minute more: the same request, so the same time to decide on it
    next: { ...same, id: newPlanId(), steps: kept, ttlMinutes: agentCaps().confirmTtlMinutes, notAfter: expiresAt },
    notes,
    replyTo: card.reference?.messageId ?? null,
    before: async (next, color) => {
      texts = ownTexts(next, color);
      if (texts) await say("The new card:", texts);
      return true;
    },
  });
  await say(made.ok ? [`The new card: ${made.message.url}`, ...notes].join("\n") : made.line, made.ok ? (texts ?? undefined) : undefined);
}

// ───────────────────────────────────────────────────────────── changing it with words

const EARLIER_STEPS_MAX = 15_000;
const NEVER_MIND = /^(?:never ?mind|nvm)(?: it| that)?$/;
const CANCEL_IT = /^cancel (?:this|the card|kar ?do|karo|krdo|kardo)$/;
const AROUND = /(?<![\p{L}\p{N}])(?:ok|okay|pls|please|zaru|bhai|bro|yaar|yar)(?![\p{L}\p{N}])/giu;

/** "cancel", "never mind yaar", "rehne do": the safe direction, so words do it */
export function cancelsCard(words: string): boolean {
  const short = words.replace(AROUND, " ").toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, " ").trim();
  return isStop(short) || NEVER_MIND.test(short) || CANCEL_IT.test(short);
}

/** the turn that makes the new card: the old steps to go by, and everything the old card was made from */
export async function continuationOf(input: { from: Continuation["from"]; store: AgentStore; plan: PlanRecord; card: Message; words: string; takenOut?: readonly number[] }): Promise<Continuation> {
  const { from, store, plan, card, words, takenOut = [] } = input;
  const [sensitive, asked] = await Promise.all([wasSensitive(store, plan), card.reference?.channelId === card.channelId && card.guild ? findMessage(card.guild, card.channelId, card.reference.messageId ?? null) : null]);
  const left = takenOut.length ? `the asker took these steps out: ${takenOut.join(", ")}` : null;
  return {
    kind: "continuation",
    from,
    original: asked?.author.id === plan.requesterId ? asked : null,
    instruction: changedInstruction(plan.instruction, words),
    facts: [
      `the steps on that card: ${stepsInIds(plan)}`,
      ...(left ? [left] : []),
      `the asker is changing the waiting card ${plan.id}: call the tools again for every step that should stay, with the change; nothing from the old card runs by itself. If they only ask something about it, just answer`,
    ],
    earlier: { text: [`the first request: ${plan.instruction}`, "its card, one tool call per step:", stepsAsCalls(plan, EARLIER_STEPS_MAX), ...(left ? [left] : [])].join("\n"), tainted: plan.tainted },
    parentTurnId: plan.turnId,
    tainted: plan.tainted,
    taintSources: plan.taintSources,
    sensitive,
    // what the old steps were on, and the asker's own words. An id that only stands in a step's text has to be looked up again
    seenIds: [...new Set([...seenOn(plan), ...(plan.instruction.match(/(?<!\d)\d{17,20}(?!\d)/g) ?? [])])],
    attachments: plan.attachments,
    forceCard: true,
    editsPlan: plan.id,
    askedAt: plan.askedAt,
  };
}

/** the asker replied to their own waiting card with something else than yes. False: an ordinary reply, which the caller answers */
export async function replyToCard(input: { client: KnoxClient; store: AgentStore; plan: PlanRecord; card: Message; message: Message<true>; words: string }): Promise<boolean> {
  const { client, store, plan, card, message, words } = input;
  const say = async (content: string): Promise<true> => {
    await message.reply({ content, allowedMentions: NO_PINGS }).catch((err: unknown) => logger.debug({ err, channelId: message.channelId }, "a reply about a card could not be posted"));
    return true;
  };
  if (cancelsCard(words)) return say((await cancelCard(store, message.guild, plan)) ? `${CANCELLED} Nothing on the card ran.` : CARD_GONE);
  if (!words || isUndoPlan(plan)) return false;
  if (plan.replyVisibility === "private") return say(privateCardLine(plan));
  await startAgentTurn({ client, source: await continuationOf({ from: message, store, plan, card, words }), text: words, entry: "reply", private: false });
  return true;
}
