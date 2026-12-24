// create_thread (design.md §2.4).
import type { AnyThreadChannel, GuildBasedChannel } from "discord.js";
import { z } from "zod";
import { auditReason } from "../../audit.js";
import { ToolRefusal } from "../../errors.js";
import { checkPostText, requireChannelPerms } from "../../gate.js";
import { stepEffect } from "../../policy.js";
import { p, toolSchema } from "../../registry.js";
import { resolveChannel, targetOf } from "../../resolve.js";
import { quoted } from "../../sanitize.js";
import { requireNoNewerAction } from "../../undo-kit.js";
import type { AgentTool, ToolContext } from "../../types.js";
import { channelName } from "./channels.js";
import { byPerson } from "./created.js";
import { CHANNEL_REF, MODES, channelStillHere, legacy, undoData, undoneRow } from "./shared.js";

const MESSAGE_MAX = 2_000;
const threadInput = z.object({ channel: z.string(), name: z.string(), first_message: z.string() }).strict();
const made = z.object({ thread: z.string(), name: z.string() }).strict();

async function requireThreads(ctx: ToolContext, channel: GuildBasedChannel, posts: boolean): Promise<void> {
  await requireChannelPerms(ctx, channel, ["CreatePublicThreads", "SendMessages", ...(posts ? (["SendMessagesInThreads"] as const) : [])]);
}

const createThread: AgentTool<z.infer<typeof threadInput>, { channel: string; name: string; text: string }> = {
  name: "create_thread",
  group: "threads",
  description: "Start a public thread in a text channel, with an optional first message.",
  inputSchema: toolSchema({ channel: p.str(CHANNEL_REF), name: p.str("The thread's name, up to 100 characters"), first_message: p.str("ZARU's first message in it, up to 2000 characters; empty string for none") }),
  input: threadInput,
  modes: MODES,
  minRank: "mod",
  askerPerms: [],
  botPerms: [],
  risk: "low",
  commands: [],
  targetRule: "none",
  async prepare(input, ctx) {
    const channel = await resolveChannel(ctx, input.channel, { kinds: ["text"], exact: true });
    const name = channelName(ctx, input.name);
    const text = input.first_message.trim();
    if (text.length > MESSAGE_MAX) throw new ToolRefusal("invalid", `The first message is too long; ${MESSAGE_MAX} characters at most.`);
    if (text) checkPostText(ctx, text);
    await requireThreads(ctx, channel, text !== "");
    return {
      input: { channel: channel.id, name, text },
      summary: `start a thread called ${quoted(name)} in <#${channel.id}>${text ? " with a first message" : ""}`,
      risk: "low",
      targets: [targetOf(channel)],
      creates: [{ kind: "thread", name }],
      ...(text ? { text } : {}),
      // no charge: a thread isn't one more channel, and starting one must not use up the room for a lock or a new channel
      effect: stepEffect({}),
    };
  },
  async execute({ input }, ctx) {
    const { line, createdId } = await legacy(ctx, { type: "create_thread", args: { channel: input.channel, name: input.name } });
    if (!createdId) return { ok: true, summary: `started a thread in <#${input.channel}>`, cardLine: line };
    let note = "";
    if (input.text) {
      const thread = ctx.guild.channels.cache.get(createdId) as AnyThreadChannel | undefined;
      // sent here rather than by the old executor, which doesn't say when the message fails
      await Promise.resolve()
        .then(() => {
          if (!thread) throw new Error("the new thread isn't cached");
          return thread.send({ content: input.text, allowedMentions: { parse: [] } });
        })
        .catch((err: unknown) => {
          ctx.log.warn({ err, threadId: createdId }, "a new thread's first message wasn't sent");
          note = "; I couldn't post the first message";
        });
    }
    return {
      ok: true,
      summary: `started the thread <#${createdId}>${note}`,
      data: { thread: createdId },
      created: [{ kind: "thread", name: input.name, id: createdId }],
      cardLine: line,
      undo: { tool: "create_thread", data: { thread: createdId, name: input.name }, summary: `delete <#${createdId}> again if nobody has posted in it`, fidelity: "full" },
    };
  },
  async prepareUndo(data, ctx) {
    const plan = undoData(made, data);
    const row = await undoneRow(ctx);
    const thread = channelStillHere(ctx, plan.thread);
    if (!thread.isThread() || thread.name !== plan.name) throw new ToolRefusal("drift", "Changed since: that thread was renamed.");
    // ZARU's own thread, made for them: only ZARU needs the right to delete it, and to read who posted (without that,
    // Discord answers with an empty list instead of an error)
    await requireChannelPerms(ctx, thread, ["ManageThreads", "ReadMessageHistory"], "bot");
    const posts = await thread.messages.fetch({ limit: 50 });
    if (posts.some(byPerson(ctx))) throw new ToolRefusal("drift", `I left <#${thread.id}> alone: people have posted in it.`);
    await requireNoNewerAction(ctx, row, [thread.id]);
    return {
      input: data,
      summary: `delete the thread <#${thread.id}>, which ZARU just made and nobody has posted in`,
      risk: "low",
      targets: [targetOf(thread)],
      effect: stepEffect({ restores: true }),
    };
  },
  async undo(prepared, ctx) {
    const plan = undoData(made, prepared.input);
    await channelStillHere(ctx, plan.thread).delete(auditReason(ctx.auditReason, "undo: it was just created and unused"));
    return { ok: true, summary: "deleted the thread ZARU had made" };
  },
  redact: (input) => ({ channel: input.channel, name: input.name, textLength: input.text.length }),
};

export const THREAD_TOOLS = [createThread];
