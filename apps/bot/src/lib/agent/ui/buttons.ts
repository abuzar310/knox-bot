// Every knox:ai: button, and the menus and forms of the areas (design.md §1.9, design-wave2.md §3.1). The server always
// comes from Discord's own data about the press, never from the button, and every stored thing is looked up with it; a
// press by the wrong person gets a private refusal.
import { AttachmentBuilder, MessageFlags, type AnySelectMenuInteraction, type ButtonInteraction, type ModalSubmitInteraction } from "discord.js";
import type { KnoxClient } from "../../../client.js";
import { logger } from "../../../logger.js";
import { moduleOffMessage } from "../../../permissions/resolve.js";
import { pressOf } from "../areas/index.js";
import { AI_BUTTON_PREFIX } from "../resolve.js";
import { agentRuntime } from "../runtime.js";
import { NO_PINGS, editMessage, tell, withNote, withoutButtons } from "./cards.js";
import { HOLD_EXPIRED, HOLD_GONE, heldAnswer } from "./leak-guard.js";
import { AI_OFF, approvePlan, cancelPlan, stopReason } from "./plan-runner.js";
import { endedRecently, runningPlan, runningTurn } from "./running.js";
import { mayActFor, pressUndo, type UndoScope } from "./undo-runner.js";

const SERVER_ONLY = "This button only works in the server it was posted in.";
const FAILED = "Something went wrong on my side. Try again in a moment.";
const FINISHED = "That already finished.";
const CANT_CHECK = "I can't check your rank right now; try again in a moment.";

export type AgentButton =
  | { kind: "ok" | "no"; planId: string }
  | { kind: "undo"; scope: UndoScope }
  | { kind: "stop"; what: "t" | "p"; id: string }
  | { kind: "show"; turnId: string }
  | { kind: "lift"; holdId: number; guildId: string | null };

const ID = "[a-z0-9]{1,40}";
const PATTERNS = {
  plan: new RegExp(`^(ok|no):(${ID})$`),
  undoAction: /^undo:a:(\d{1,15})$/,
  undoMany: new RegExp(`^undo:([pt]):(${ID})$`),
  stop: new RegExp(`^stop:([tp]):(${ID})$`),
  show: new RegExp(`^show:(${ID})$`),
  lift: /^lift:(\d{1,15})(?::(\d{17,20}))?$/,
};

/** what a knox:ai: custom id asks for, or null when it isn't one of ours */
export function parseAgentButton(customId: string): AgentButton | null {
  if (!customId.startsWith(AI_BUTTON_PREFIX)) return null;
  const rest = customId.slice(AI_BUTTON_PREFIX.length);
  let m = PATTERNS.plan.exec(rest);
  if (m) return { kind: m[1] as "ok" | "no", planId: m[2]! };
  m = PATTERNS.undoAction.exec(rest);
  if (m) return { kind: "undo", scope: { kind: "a", id: Number(m[1]) } };
  m = PATTERNS.undoMany.exec(rest);
  if (m) return { kind: "undo", scope: { kind: m[1] as "p" | "t", id: m[2]! } };
  m = PATTERNS.stop.exec(rest);
  if (m) return { kind: "stop", what: m[1] as "t" | "p", id: m[2]! };
  m = PATTERNS.show.exec(rest);
  if (m) return { kind: "show", turnId: m[1]! };
  m = PATTERNS.lift.exec(rest);
  if (m) return { kind: "lift", holdId: Number(m[1]), guildId: m[2] ?? null };
  return null;
}

export async function handleAgentButton(interaction: ButtonInteraction, client: KnoxClient): Promise<void> {
  const button = parseAgentButton(interaction.customId);
  if (!button) return handleAgentPress(interaction, client);
  try {
    // the owner's alert is also a DM, so its button names the server and is checked against that server's owner
    if (button.kind === "lift") return await liftHold(interaction, client, button);
    if (!interaction.inCachedGuild()) return await tell(interaction, SERVER_ONLY);
    // the Admin module switch turns ZARU's AI off here (§1.1): nothing new runs, while Cancel, Stop and Lift still work
    if (button.kind === "ok" || button.kind === "undo") {
      const { settings } = await client.guildConfig.get(interaction.guildId);
      if (!settings.moduleFlags.admin) return await tell(interaction, moduleOffMessage(settings, "admin"));
    }
    switch (button.kind) {
      case "ok":
        return await approvePlan(interaction, client, button.planId);
      case "no":
        return await cancelPlan(interaction, client, button.planId);
      case "undo":
        return await pressUndo(interaction, client, button.scope);
      case "stop":
        return await stop(interaction, client, button.what, button.id);
      case "show":
        return await show(interaction, button.turnId);
    }
  } catch (err) {
    logger.error({ err, customId: interaction.customId, guildId: interaction.guildId }, "an AI button failed");
    await tell(interaction, FAILED);
  }
}

/** what the core has no word of its own for: an area's button, menu or form, with the same checks as the core's buttons */
export async function handleAgentPress(interaction: ButtonInteraction | AnySelectMenuInteraction | ModalSubmitInteraction, client: KnoxClient): Promise<void> {
  // tell() needs only what all three have
  const say = (line: string): Promise<void> => tell(interaction as ButtonInteraction, line);
  try {
    const action = pressOf(interaction.customId);
    if (!action) return await say(HOLD_GONE);
    if (!interaction.inCachedGuild()) return await say(SERVER_ONLY);
    if (!action.always) {
      const { settings } = await client.guildConfig.get(interaction.guildId);
      if (!settings.moduleFlags.admin) return await say(moduleOffMessage(settings, "admin"));
    }
    await action.run(interaction, client);
  } catch (err) {
    logger.error({ err, customId: interaction.customId, guildId: interaction.guildId }, "a button, menu or form of an AI area failed");
    await say(FAILED);
  }
}

/** [Stop]: a turn's asker; a plan's requester, or someone of higher rank. What ran stays done */
async function stop(interaction: ButtonInteraction<"cached">, client: KnoxClient, what: "t" | "p", id: string): Promise<void> {
  const { guild, user, message } = interaction;
  const turn = what === "t" ? runningTurn(id) : null;
  const plan = what === "p" ? runningPlan(guild.id, id) : null;
  if (turn) {
    if (turn.askerId !== user.id) return tell(interaction, `Only <@${turn.askerId}> can stop this.`);
    turn.controller.abort(stopReason(user.id));
    return tell(interaction, "Stopping. What I already did stays done.");
  }
  if (plan) {
    // answered first: checking both people with Discord may take longer than the three seconds it waits
    await interaction.deferUpdate();
    const may = await mayActFor(guild, client, user.id, plan.requesterId);
    if (may === "unknown") return tell(interaction, CANT_CHECK);
    if (!may) return tell(interaction, `Only <@${plan.requesterId}>, or someone of higher rank, can stop this.`);
    plan.controller.abort(stopReason(user.id));
    return tell(interaction, "Stopping after the current step. What's done stays done.");
  }
  // ended a moment ago, or started before a restart: either way there is nothing to stop
  const finished = endedRecently(what, id);
  await tell(interaction, finished ? FINISHED : HOLD_GONE);
  if (!finished) void editMessage(message, (now) => withoutButtons(now, [interaction.customId]));
}

/** [Show me]: the asker reads the held answer privately; nobody else can open it */
async function show(interaction: ButtonInteraction<"cached">, turnId: string): Promise<void> {
  const held = heldAnswer(turnId, interaction.guild.id);
  if (held === null || held === "expired") {
    void editMessage(interaction.message, (now) => withoutButtons(now, [interaction.customId]));
    return tell(interaction, held === null ? HOLD_GONE : HOLD_EXPIRED);
  }
  if (held.askerId !== interaction.user.id) return tell(interaction, `Only <@${held.askerId}> can open this.`);
  const pages = held.pages.length ? held.pages : ["(nothing to show)"];
  for (const [i, content] of pages.entries()) {
    const files = held.attachment && i === pages.length - 1 ? [new AttachmentBuilder(Buffer.from(held.attachment, "utf8"), { name: "answer.md" })] : [];
    const body = { content, files, allowedMentions: NO_PINGS, flags: MessageFlags.Ephemeral } as const;
    if (i === 0) await interaction.reply(body);
    else await interaction.followUp(body);
  }
}

/** [Lift]: only the owner of the server the hold is in */
async function liftHold(interaction: ButtonInteraction, client: KnoxClient, button: { holdId: number; guildId: string | null }): Promise<void> {
  // in a server the press itself says which one; the id in the button only counts in the owner's DM
  const guild = interaction.guildId ? interaction.guild : button.guildId ? (client.guilds.cache.get(button.guildId) ?? null) : null;
  if (!guild) return tell(interaction, SERVER_ONLY);
  if (interaction.user.id !== guild.ownerId) return tell(interaction, "Only the server owner can lift this.");
  const runtime = agentRuntime();
  if (!runtime) return tell(interaction, AI_OFF);
  await interaction.deferUpdate();
  const lifted = await runtime.store.holds.lift(guild.id, button.holdId, interaction.user.id);
  await interaction.editReply(withNote(interaction.message, lifted ? `Lifted by <@${interaction.user.id}>` : "This was lifted already."));
  logger.info({ guildId: guild.id, holdId: button.holdId, lifted }, "AI hold lift pressed");
}
