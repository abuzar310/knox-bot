// Forms and buttons that change the knowledge base (knowledge.md §3.1): each runs the `knowledge` tool for whoever
// pressed. What needs a second look is shown word for word with [Save anyway], which works for ten minutes, once, and
// for that person alone. Every answer here is private.
import { randomInt } from "node:crypto";
import { ActionRowBuilder, ButtonBuilder, ButtonStyle, MessageFlags, type ButtonInteraction, type ChatInputCommandInteraction, type EmbedBuilder, type GuildMember, type GuildTextBasedChannel, type ModalSubmitInteraction } from "discord.js";
import { hasMinRank } from "@knox/shared";
import type { KnoxClient } from "../../../client.js";
import { knoxEmbed } from "../../../interactions/embed.js";
import { isConfigUnknown, overrideDecision } from "../../../permissions/resolve.js";
import { runToolFor, type FormResult } from "../form-run.js";
import { agentRankOf } from "../gate.js";
import { loadGovernance } from "../governance/policy-cache.js";
import { AI_BUTTON_PREFIX } from "../resolve.js";
import { cut } from "../sanitize.js";
import type { JsonValue } from "../types.js";
import { NO_PINGS, cardColor, safeLine, undoButton } from "../ui/cards.js";
import { bindOrigin, type Origin } from "./origin.js";

export const KB_PREFIX = `${AI_BUTTON_PREFIX}kb:`;
export type KbPress = ButtonInteraction<"cached"> | ModalSubmitInteraction<"cached"> | ChatInputCommandInteraction<"cached">;

export const ADMINS_ONLY = "Only admins with **Manage Server** can do this.";
export const GONE = "This is gone.";

/** may change the knowledge base, as things are now. Only for what is shown: the tool checks everything again when it runs */
export async function mayManage(client: KnoxClient, member: GuildMember): Promise<boolean> {
  // agentRankOf asks who is a co-owner; a press has to be answered within 3 seconds
  await loadGovernance(client, member.guild.id, 1_000);
  const config = client.guildConfig.peek(member.guild.id);
  if (!config || isConfigUnknown(config.permissionRows) || isConfigUnknown(config.overrides)) return false;
  if (member.id === member.guild.ownerId) return true;
  const decision = (command: string) => overrideDecision(member, command, config.overrides);
  if (decision("kb") === "deny" || decision("zaru") === "deny") return false;
  return member.permissions.has("ManageGuild") && (decision("kb") === "allow" || hasMinRank(agentRankOf(member, config.permissionRows), "admin"));
}

export type KnowledgeInput = { action: "add" | "edit" | "remove"; id?: number; question?: string; answer?: string; message?: string; audience?: "staff" | "public" | "same"; until?: string };

export type KnowledgeRun = {
  client: KnoxClient;
  input: KnowledgeInput;
  /** whose words the form was filled in with; null: nobody else's. The "own" or "others" of design-wave2.md §3.4 follows from it */
  origin: Origin | null;
  /** what was typed, to give back when nothing was saved */
  typed?: string;
  /** after it was saved */
  then?: (entryId: number | null) => Promise<void>;
};

type Waiting = { userId: string; guildId: string; at: number; run: Extract<FormResult, { state: "waits" }>["run"]; how: KnowledgeRun };
const WAIT_MS = 10 * 60_000;
const waiting = new Map<string, Waiting>();

export const resetRunsForTests = (): void => waiting.clear();

function keep(entry: Omit<Waiting, "at">): string {
  for (const [token, { at }] of waiting) if (Date.now() - at >= WAIT_MS) waiting.delete(token);
  let token = "";
  for (let i = 0; i < 16; i++) token += randomInt(36).toString(36);
  waiting.set(token, { ...entry, at: Date.now() });
  return token;
}

const say = (press: KbPress, content: string, more: { embeds?: EmbedBuilder[]; components?: ActionRowBuilder<ButtonBuilder>[] } = {}): Promise<unknown> =>
  press.editReply({ content: cut(content, 2_000), embeds: more.embeds ?? [], components: more.components ?? [], allowedMentions: NO_PINGS });

/** as typed, links and all: nothing in it renders */
const verbatim = (text: string): string => `\`\`\`\n${text.replace(/```/g, "`\u200b``")}\n\`\`\``;

/** a line, and what was typed under it, so nothing has to be written again */
export const withTyped = async (press: KbPress, line: string, typed?: string): Promise<void> =>
  void (await say(press, line, typed ? { embeds: [knoxEmbed().setTitle("What you typed").setDescription(cut(verbatim(typed), 4_000))] } : {}));

async function tellResult(press: KbPress, result: Exclude<FormResult, { state: "waits" }>, how: KnowledgeRun): Promise<void> {
  if (result.state === "refused") return withTyped(press, result.line, how.typed);
  const { executed, outcome } = result;
  if (!executed.ok) return withTyped(press, executed.line, how.typed);
  const id = (outcome?.data as { id?: number } | undefined)?.id ?? null;
  await how.then?.(id);
  const undo = executed.undoable && executed.actionId !== null ? [new ActionRowBuilder<ButtonBuilder>().addComponents(undoButton("a", executed.actionId))] : [];
  await say(press, outcome?.summary ?? executed.line, { components: undo });
}

/** the press must have been answered with a private "thinking…" */
export async function runKnowledge(press: KbPress, how: KnowledgeRun): Promise<void> {
  const { client, input, origin } = how;
  const full: JsonValue = { id: 0, question: "", answer: "", message: "", audience: "same", until: "", ...input };
  const result = await runToolFor({
    client,
    guild: press.guild,
    channel: press.channel as GuildTextBasedChannel,
    presserId: press.user.id,
    tool: "knowledge",
    input: full,
    origin: origin?.tainted ? "others" : "own",
    instruction: `/kb ${input.action}${input.id ? ` #${input.id}` : ""}`,
    // a form shows its texts to its sender alone, so it always says that it is one
    bind: (ctx) => bindOrigin(ctx, origin ?? { authorId: null, tainted: false, source: null }),
  });
  if (result.state !== "waits") return tellResult(press, result, how);
  const { prepared } = result;
  const token = keep({ userId: press.user.id, guildId: press.guild.id, run: result.run, how });
  const notes = [...(prepared.warnings ?? []), ...(origin?.tainted ? ["Someone else wrote (part of) this text, so read it once more."] : [])];
  const embed = knoxEmbed(await cardColor(client, press.guild.id))
    .setTitle("Save this?")
    .setDescription(cut([safeLine(prepared.summary), ...(prepared.text ? [verbatim(prepared.text)] : []), ...notes.map((note) => `⚠️ ${note}`)].join("\n"), 4_096));
  const buttons = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder().setCustomId(`${KB_PREFIX}sure:${token}`).setLabel("Save anyway").setStyle(ButtonStyle.Primary),
    new ButtonBuilder().setCustomId(`${KB_PREFIX}drop:${token}`).setLabel("Cancel").setStyle(ButtonStyle.Secondary),
  );
  await say(press, "", { embeds: [embed], components: [buttons] });
}

/** [Save anyway] and [Cancel] */
export async function pressWaiting(press: ButtonInteraction<"cached">, token: string, sure: boolean): Promise<void> {
  const one = waiting.get(token);
  if (one && (one.userId !== press.user.id || one.guildId !== press.guildId)) return void (await press.reply({ content: GONE, flags: MessageFlags.Ephemeral }));
  waiting.delete(token);
  await press.deferUpdate();
  if (!one || Date.now() - one.at >= WAIT_MS) return void (await say(press, "That took too long, so nothing was saved. Send it again."));
  if (!sure) return void (await say(press, "Nothing was saved."));
  await tellResult(press, await one.run(), one.how);
}
