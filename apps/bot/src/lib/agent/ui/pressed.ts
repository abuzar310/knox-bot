// Buttons that do more than answer a card, without Claude (design-wave2.md §7.7): [Archive instead] on a delete card,
// [Preview restore] under the note about a big loss, and [Which ones?]. One tool is prepared as the person who pressed,
// with their live rights, through the same gate, checks and limits as in a turn. What needs a card gets one.
import { MessageFlags, type Guild, type GuildTextBasedChannel, type Message } from "discord.js";
import type { KnoxClient } from "../../../client.js";
import { logger } from "../../../logger.js";
import { markConfigUnknown } from "../../../permissions/resolve.js";
import type { CommandOverrideRow } from "../../../types.js";
import type { AreaPress } from "../areas/types.js";
import { postAuditLog } from "../audit.js";
import { DAY_MINUTES, cardNow, newPlanId } from "../change-card.js";
import { ToolRefusal } from "../errors.js";
import { agentCaps, agentEnabledFor } from "../flags.js";
import { contextConfig, gateTool } from "../gate.js";
import { kindWord, type Shape } from "../recovery/shapes.js";
import { aiDiscordPausedUntil, pausedLine } from "../rest-guard.js";
import { agentRuntime } from "../runtime.js";
import { cut } from "../sanitize.js";
import { contextBaseFor, createdRegistry, executeStep, makeToolContext, prepareCall } from "../step.js";
import { restoredShapes } from "../tools/recovery/backups.js";
import { namedShape } from "../tools/recovery/restore.js";
import type { ExecutedStep, JsonValue, NewPlan, PlanRecord, PlannedStep, ToolContext, ToolOutcome } from "../types.js";
import { checkPlanVelocity } from "../velocity.js";
import { CANCELLED, NO_PINGS, approvalCard, bindCard, canArchive, cardColor, closeCard, closedCard, doneBlock, editMessage, leavesNamesOut, rowsOf, safeLine, tell, undoButton, withPlanCard } from "./cards.js";
import { STILL_WAITS, replaceCard, whyNotHere } from "./plan-edit.js";
import { AI_OFF, CARD_GONE } from "./plan-runner.js";
import { listed } from "./undo-runner.js";

const CANT_CHECK = "I couldn't check what you may do right now; try again in a moment.";
const FAILED = "Something went wrong on my side. Try again in a moment.";
const NO_CARD = "I couldn't post the card in this channel. Nothing ran.";
const CHANGED = "That changed while I was at it, so nothing ran. Ask me again.";
const BUSY = "I'm already on it.";
const NAMES_MAX = 1_800;

export type Pressed =
  /** nothing ran */
  | { state: "refused"; line: string }
  /** it waits for Approve, on a card of whoever pressed */
  | { state: "card"; plan: PlanRecord; message: Message }
  | { state: "done"; executed: ExecutedStep; outcome: ToolOutcome | null };

export type PressedRun = {
  client: KnoxClient;
  guild: Guild;
  channel: GuildTextBasedChannel;
  presserId: string;
  tool: string;
  input: JsonValue;
  /** what the button was, for the ledger */
  instruction: string;
  /** a waiting card of the presser's that ends with this press; it stays when nothing comes of it */
  old?: { plan: PlanRecord; replyTo: string | null };
};

const refused = (line: string): Pressed => ({ state: "refused", line });

/** what the presser may do now, read live; `old`: what the card they pressed on came from still counts */
async function contextNow(run: Pick<PressedRun, "client" | "guild" | "channel" | "presserId" | "instruction">, turnId: string, old: PlanRecord | null): Promise<ToolContext> {
  const { client, guild, channel } = run;
  const member = await guild.members.fetch({ user: run.presserId, force: true }).catch(() => null);
  if (!member) throw new ToolRefusal("rank", CANT_CHECK);
  const base = await contextBaseFor({ client, guild, channel, member, turnId, instruction: run.instruction, replyVisibility: old?.replyVisibility ?? "public", ...(old ? { attachments: old.attachments, askedAt: old.askedAt } : {}) });
  return makeToolContext(base, {
    actorId: member.id,
    planId: old?.id ?? null,
    approverId: null,
    step: 1,
    created: createdRegistry(),
    signal: new AbortController().signal,
    taint: () => undefined,
    tainted: () => old?.tainted ?? false,
    progress: () => undefined,
    store: agentRuntime()!.store,
    seenIds: null,
  });
}

/** Never throws. The old card is over before anything runs, so that it and the press can never both happen */
export async function runPressed(run: PressedRun): Promise<Pressed> {
  const { guild, channel, presserId } = run;
  const old = run.old?.plan ?? null;
  const runtime = agentRuntime();
  const tool = runtime?.registry.get(run.tool);
  if (!runtime || !tool || !agentEnabledFor("agent")) return refused(AI_OFF);
  const paused = aiDiscordPausedUntil();
  if (paused) return refused(pausedLine(paused));
  const { store } = runtime;
  const turnId = old?.turnId ?? newPlanId();
  try {
    const ctx = await contextNow(run, turnId, old);
    const call = await prepareCall(tool, run.input, ctx);
    if (!call.ok) return refused(call.error);
    const { prepared, rawInput } = call;

    if (prepared.risk === "confirm" || ctx.tainted()) {
      await checkPlanVelocity(ctx, prepared.velocity ?? []);
      const step: PlannedStep = { step: 1, tool: tool.name, rawInput, prepared, why: prepared.risk === "confirm" ? "risk" : "tainted" };
      const next: NewPlan = {
        id: newPlanId(),
        guildId: guild.id,
        channelId: channel.id,
        requesterId: presserId,
        turnId,
        instruction: run.instruction,
        steps: [step],
        tainted: ctx.tainted(),
        taintSources: old?.taintSources ?? [],
        askedAt: old?.askedAt ?? Date.now(),
        attachments: old?.attachments ?? [],
        replyVisibility: ctx.replyVisibility,
        ttlMinutes: agentCaps().confirmTtlMinutes,
        // the same request as on the old card, so the same time to decide on it
        ...(old ? { notAfter: old.expiresAt } : {}),
      };
      if (!old) return await newCard(run, next);
      const made = await replaceCard({ guild, channel, store, old, next, replyTo: run.old!.replyTo });
      return made.ok ? { state: "card", plan: made.plan, message: made.message } : refused(made.line);
    }

    if (old && !(await store.plans.cancel(old.id, guild.id, presserId))) return refused(CARD_GONE);
    const { executed, outcome, riskRose } = await executeStep({ tool, rawInput, prepared, ctx, requesterId: presserId, queuedRisk: prepared.risk });
    if (riskRose) {
      if (old) await closeCard(guild, old, CANCELLED);
      return refused(CHANGED);
    }
    await postAuditLog(guild, ctx.settings, { title: "steps done", askerId: presserId, planId: old?.id ?? null, turnId, lines: [executed.line, ...(outcome?.logLines ?? [])] });
    return { state: "done", executed, outcome };
  } catch (err) {
    if (err instanceof ToolRefusal) return refused(err.reason);
    logger.error({ err, guildId: guild.id, tool: run.tool }, "a button could not run its tool");
    return refused(FAILED);
  }
}

/** a card that no turn made. One that can't be bound to its message can't be approved, so it goes again */
async function newCard({ client, guild, channel }: PressedRun, next: NewPlan): Promise<Pressed> {
  const { store } = agentRuntime()!;
  const color = await cardColor(client, guild.id);
  const plan = await store.plans.create(next);
  const { embed, buttons } = approvalCard(plan, { color });
  const message = await channel.send({ embeds: [embed], components: rowsOf(buttons), allowedMentions: NO_PINGS }).catch((err: unknown) => void logger.warn({ err, channelId: channel.id }, "a card from a button could not be posted"));
  if (message && (await bindCard(store, plan, message))) return { state: "card", plan: { ...plan, cardChannelId: message.channelId, cardMessageId: message.id }, message };
  await store.plans.cancel(plan.id, guild.id, plan.requesterId).catch(() => false);
  if (message) await editMessage(message, (now) => withPlanCard(now, plan.id, closedCard(plan.id, NO_CARD, color)));
  return refused(NO_CARD);
}

// ───────────────────────────────────────────────────────────── one press at a time

const pressing = new Set<string>();
/** two quick taps are one press */
async function once(press: AreaPress, key: string, run: () => Promise<void>): Promise<void> {
  if (pressing.has(key)) return tell(press as never, BUSY);
  pressing.add(key);
  await run().finally(() => pressing.delete(key));
}

// ───────────────────────────────────────────────────────────── [Archive instead]

/** plans whose card shows what [Archive instead] did: a late press must not write "Cancelled." over it */
const archived = new Set<string>();
const ARCHIVED_KEPT = 200;

/** the channel comes from the stored plan, never from the button */
export async function archiveInstead(press: AreaPress, planId: string, client: KnoxClient): Promise<void> {
  if (!press.isButton()) return;
  const store = agentRuntime()?.store;
  if (!store) return tell(press, AI_OFF);
  const { guild, user, message } = press;
  await once(press, `${guild.id}:arch:${planId}`, async () => {
    await press.deferUpdate();
    if (archived.has(planId)) return tell(press, CARD_GONE);
    const plan = await cardNow(store, guild.id, planId);
    const why = whyNotHere(plan, user.id, message.id, guild, "do this");
    if (why || !plan || !canArchive(plan)) return tell(press, why ?? CARD_GONE);
    const target = plan.steps[0]!.prepared.targets[0]!.id;
    const done = await runPressed({
      client,
      guild,
      channel: message.channel as GuildTextBasedChannel,
      presserId: user.id,
      tool: "archive_channel",
      input: { channel: `<#${target}>`, archived: true, reason: "" },
      instruction: plan.instruction,
      old: { plan, replyTo: message.reference?.messageId ?? null },
    });
    if (done.state === "refused") return tell(press, (await cardNow(store, guild.id, planId))?.status === "pending" ? `${done.line} ${STILL_WAITS}` : done.line);
    if (done.state === "card") return;
    archived.add(planId);
    for (const id of archived) if (archived.size > ARCHIVED_KEPT) archived.delete(id);
    const { executed, outcome } = done;
    const color = await cardColor(client, guild.id);
    const body = doneBlock([executed], { turnId: plan.turnId, color })!.embed.data.description!;
    const text = [executed.ok ? "Archived instead of deleted." : "Nothing was deleted, but archiving it didn't work.", body, ...(outcome?.cardLine ? [safeLine(outcome.cardLine)] : [])].join("\n");
    await editMessage(message, (now) => withPlanCard(now, planId, { ...closedCard(planId, text, color), buttons: executed.undoable ? [undoButton("p", planId).setLabel("Undo")] : [] }));
  });
}

// ───────────────────────────────────────────────────────────── [Preview restore]

const restoreInput = (backupId: number) => ({ action: "restore", note: "", backup: String(backupId), what: "missing", only: [] });

/** a card that brings back what is gone since this backup, for whoever pressed. Also for other notes that offer one */
export async function openRestoreCard(press: AreaPress, backupId: number, client: KnoxClient): Promise<void> {
  const store = agentRuntime()?.store;
  if (!store) return tell(press as never, AI_OFF);
  const { guild, user, channel } = press;
  if (!channel || !Number.isSafeInteger(backupId)) return tell(press as never, FAILED);
  await once(press, `${guild.id}:bk:${backupId}:${user.id}`, async () => {
    await press.deferReply({ flags: MessageFlags.Ephemeral });
    const say = async (content: string): Promise<void> => void (await press.editReply({ content: cut(content, 2_000), allowedMentions: NO_PINGS }));
    const waiting = (await store.plans.recent(guild.id, { requesterId: user.id, sinceMinutes: DAY_MINUTES, limit: 50 })).find((plan) => plan.status === "pending" && plan.cardMessageId && JSON.stringify(plan.steps.map((step) => step.rawInput)) === JSON.stringify([restoreInput(backupId)]));
    if (waiting) return say(`Your card for that still waits: https://discord.com/channels/${guild.id}/${waiting.cardChannelId}/${waiting.cardMessageId}`);
    const made = await runPressed({ client, guild, channel: channel as GuildTextBasedChannel, presserId: user.id, tool: "backup", input: restoreInput(backupId), instruction: `[Preview restore] of backup #${backupId}` });
    await say(made.state === "card" ? `This is what would come back. Only you can approve it: ${made.message.url}` : made.state === "refused" ? made.line : made.executed.line);
  });
}

// ───────────────────────────────────────────────────────────── [Which ones?]

/** the names a card only counts, to the person it waits for and nobody else: what they could open, by their rights now */
export async function showNames(press: AreaPress, planId: string, client: KnoxClient): Promise<void> {
  if (!press.isButton()) return;
  const store = agentRuntime()?.store;
  if (!store) return tell(press, AI_OFF);
  const { guild, user, message } = press;
  await press.deferReply({ flags: MessageFlags.Ephemeral });
  const say = async (content: string): Promise<void> => void (await press.editReply({ content: cut(content, 2_000), allowedMentions: NO_PINGS }));
  const plan = await cardNow(store, guild.id, planId);
  const why = whyNotHere(plan, user.id, message.id, guild, "read this");
  if (why || !plan || !leavesNamesOut(plan)) return say(why ?? CARD_GONE);
  try {
    const ctx = await contextNow({ client, guild, channel: message.channel as GuildTextBasedChannel, presserId: user.id, instruction: plan.instruction }, plan.turnId, plan);
    const shapes: Shape[] = [];
    for (const step of plan.steps.filter((one) => leavesNamesOut({ steps: [one] }))) {
      const tool = agentRuntime()!.registry.get(step.tool);
      if (!tool) continue;
      gateTool(tool, ctx, contextConfig(ctx)?.overrides ?? markConfigUnknown<CommandOverrideRow[]>([]));
      shapes.push(...(step.tool === "backup" ? await restoredShapes(ctx, step.prepared.input) : await namedShape(ctx, step.prepared.input)));
    }
    const kinds = [...new Set(shapes.map(kindWord))];
    const room = Math.floor(NAMES_MAX / Math.max(1, kinds.length));
    await say(kinds.length ? kinds.map((kind) => `**${kind}:** ${listed(shapes.filter((one) => kindWord(one) === kind).map((one) => safeLine(one.name)), ", ", room)}`).join("\n") : "You can't open any of those now, so I can't tell you which they are.");
  } catch (err) {
    if (!(err instanceof ToolRefusal)) logger.error({ err, planId }, "the names on a card could not be read");
    await say(err instanceof ToolRefusal ? err.reason : FAILED);
  }
}
