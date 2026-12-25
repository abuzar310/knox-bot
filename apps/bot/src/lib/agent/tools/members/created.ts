// "Delete-created" Undo (design.md §2.0): what ZARU made for someone goes away again only while nobody has used it
// and nothing about it was changed.
import { ChannelType, type GuildBasedChannel, type Message, type NonThreadGuildBasedChannel } from "discord.js";
import { z } from "zod";
import { auditReason } from "../../audit.js";
import { ToolRefusal } from "../../errors.js";
import { requireChannelPerms } from "../../gate.js";
import { stepEffect } from "../../policy.js";
import { targetOf } from "../../resolve.js";
import { requireNoNewerAction, sameJson, snapshotOverwrites, type OverwriteSnapshot } from "../../undo-kit.js";
import type { JsonValue, Prepared, ToolContext, ToolOutcome, UndoPlan } from "../../types.js";
import { areaStillHere, refuseLogChannel, undoData, undoneRow } from "./shared.js";

const createdChannel = z
  .object({ id: z.string(), name: z.string(), parent: z.string().nullable(), overwrites: z.array(z.object({ id: z.string(), type: z.enum(["role", "member"]), allow: z.string(), deny: z.string() })) })
  .strict();

const sorted = (list: readonly OverwriteSnapshot[]) => [...list].sort((a, b) => (a.id < b.id ? -1 : 1));

/** what makes a channel the one ZARU made: its Undo compares this */
export const createdState = (channel: NonThreadGuildBasedChannel): JsonValue => ({ id: channel.id, name: channel.name, parent: channel.parentId, overwrites: sorted(snapshotOverwrites(channel)) }) as unknown as JsonValue;

/** what ZARU made, as Discord has it now: the permissions it was given a moment ago may not be in ZARU's own list yet */
export async function createdChannelUndo(tool: string, made: NonThreadGuildBasedChannel): Promise<UndoPlan> {
  const channel = ((await made.guild.channels.fetch(made.id, { force: true }).catch(() => null)) ?? made) as NonThreadGuildBasedChannel;
  return {
    tool,
    data: createdState(channel),
    summary: `delete <#${channel.id}> again if nobody has used it`,
    fidelity: "full",
  };
}

/** a message somebody wrote: not ZARU, not Discord's own "X started a thread" lines */
const byPerson = (ctx: ToolContext) => (message: Message): boolean => message.author.id !== ctx.me.id && !message.system;

/** the most messages Discord gives at once */
export const LOOK_BACK = 100;

/** why these newest messages show the place is in use: someone wrote one, or there are too many to know what came before */
export function usedMessages(ctx: ToolContext, recent: { size: number; some(fn: (message: Message) => boolean): boolean }, did: "written" | "posted" = "written"): string | null {
  if (recent.some(byPerson(ctx))) return `people have ${did} in it`;
  return recent.size >= LOOK_BACK ? "a lot has been posted in it" : null;
}

/** threads and forum posts that went quiet are not in ZARU's own list after a restart: Discord is asked, and no answer refuses the Undo */
async function hasArchivedThreads(ctx: ToolContext, channel: Extract<GuildBasedChannel, { threads: unknown }>): Promise<boolean> {
  await requireChannelPerms(ctx, channel, ["ReadMessageHistory"], "bot");
  const ask = async (options: { type?: "public" | "private"; fetchAll?: boolean }) => (await channel.threads.fetchArchived({ ...options, limit: 2 }, false)).threads.size > 0;
  try {
    // only a text channel has private threads, and seeing those of others takes Manage Threads
    return (await ask({ type: "public" })) || (channel.type === ChannelType.GuildText && (await ask({ type: "private", fetchAll: true })));
  } catch (err) {
    ctx.log.warn({ err, channelId: channel.id }, "the old threads of a new channel could not be read");
    throw new ToolRefusal("unsupported", `I couldn't check whether <#${channel.id}> has old threads, so I left it alone.`);
  }
}

/** `ours`: the channels ZARU itself put into a category it brought back */
async function usedBy(ctx: ToolContext, channel: GuildBasedChannel, ours: readonly string[]): Promise<string | null> {
  if ("children" in channel) return channel.children.cache.some((child) => !ours.includes(child.id)) ? "it has channels in it now" : null;
  if (channel.isVoiceBased() && channel.members.size) return "people are in it";
  if ("threads" in channel && (channel.threads.cache.size || (await hasArchivedThreads(ctx, channel)))) return "it has threads now";
  if (!channel.isTextBased()) return null;
  // without it Discord answers with an empty list instead of an error, and "nobody wrote here" would be a guess
  await requireChannelPerms(ctx, channel, ["ReadMessageHistory"], "bot");
  return usedMessages(ctx, await channel.messages.fetch({ limit: LOOK_BACK }));
}

export async function prepareCreatedChannelUndo(data: JsonValue, ctx: ToolContext, ours: readonly string[] = []): Promise<Prepared> {
  const plan = undoData(createdChannel, data);
  const row = await undoneRow(ctx);
  const channel = areaStillHere(ctx, plan.id);
  refuseLogChannel(ctx, channel);
  if (channel.name !== plan.name || channel.parentId !== plan.parent || !sameJson(sorted(snapshotOverwrites(channel)), plan.overwrites)) {
    throw new ToolRefusal("drift", `Changed since: <#${channel.id}> isn't the way ZARU made it any more.`);
  }
  // a channel made for a role its maker doesn't have is hidden from them, and still theirs to take back
  await requireChannelPerms(ctx, channel, ["ManageChannels"], row.requesterId === ctx.member.id ? "bot" : "both");
  const used = await usedBy(ctx, channel, ours);
  if (used) throw new ToolRefusal("drift", `I left <#${channel.id}> alone: ${used}.`);
  await requireNoNewerAction(ctx, row, [channel.id]);
  return {
    input: data,
    summary: `delete <#${channel.id}>, which ZARU just made and nobody has used`,
    risk: "low",
    targets: [targetOf(channel)],
    effect: stepEffect({ restores: true }),
    ownUnused: true,
  };
}

export async function undoCreatedChannel(prepared: Prepared, ctx: ToolContext): Promise<ToolOutcome> {
  const plan = undoData(createdChannel, prepared.input);
  await areaStillHere(ctx, plan.id).delete(auditReason(ctx.auditReason, "undo: it was just created and unused"));
  return { ok: true, summary: "deleted the channel ZARU had made" };
}
