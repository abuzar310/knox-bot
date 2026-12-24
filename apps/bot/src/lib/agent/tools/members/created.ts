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

/** what ZARU made, as Discord has it now: the permissions it was given a moment ago may not be in ZARU's own list yet */
export async function createdChannelUndo(tool: string, made: NonThreadGuildBasedChannel): Promise<UndoPlan> {
  const channel = ((await made.guild.channels.fetch(made.id, { force: true }).catch(() => null)) ?? made) as NonThreadGuildBasedChannel;
  return {
    tool,
    data: { id: channel.id, name: channel.name, parent: channel.parentId, overwrites: sorted(snapshotOverwrites(channel)) } as unknown as JsonValue,
    summary: `delete <#${channel.id}> again if nobody has used it`,
    fidelity: "full",
  };
}

/** a message somebody wrote: not ZARU, not Discord's own "X started a thread" lines */
export const byPerson = (ctx: ToolContext) => (message: Message): boolean => message.author.id !== ctx.me.id && !message.system;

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

async function usedBy(ctx: ToolContext, channel: GuildBasedChannel): Promise<string | null> {
  if ("children" in channel) return channel.children.cache.size ? "it has channels in it now" : null;
  if (channel.isVoiceBased() && channel.members.size) return "people are in it";
  if ("threads" in channel && (channel.threads.cache.size || (await hasArchivedThreads(ctx, channel)))) return "it has threads now";
  if (!channel.isTextBased()) return null;
  // without it Discord answers with an empty list instead of an error, and "nobody wrote here" would be a guess
  await requireChannelPerms(ctx, channel, ["ReadMessageHistory"], "bot");
  const recent = await channel.messages.fetch({ limit: 20 });
  return recent.some(byPerson(ctx)) ? "people have written in it" : null;
}

export async function prepareCreatedChannelUndo(data: JsonValue, ctx: ToolContext): Promise<Prepared> {
  const plan = undoData(createdChannel, data);
  const row = await undoneRow(ctx);
  const channel = areaStillHere(ctx, plan.id);
  refuseLogChannel(ctx, channel);
  if (channel.name !== plan.name || channel.parentId !== plan.parent || !sameJson(sorted(snapshotOverwrites(channel)), plan.overwrites)) {
    throw new ToolRefusal("drift", `Changed since: <#${channel.id}> isn't the way ZARU made it any more.`);
  }
  // ZARU's own channel, made for them: they may not see it themselves when it is private to a role they don't have
  await requireChannelPerms(ctx, channel, ["ManageChannels"], "bot");
  const used = await usedBy(ctx, channel);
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
