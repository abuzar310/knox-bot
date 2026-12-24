// create_thread (design.md §2.4, channels-content.md §2.3): a thread, or a post in a forum.
import { ChannelFlags, ChannelType, Routes, ThreadAutoArchiveDuration, type AnyThreadChannel, type ForumChannel, type GuildForumTag, type Message, type NewsChannel, type TextChannel } from "discord.js";
import { z } from "zod";
import { auditReason } from "../../audit.js";
import { ToolRefusal } from "../../errors.js";
import { checkPostText, requireChannelPerms } from "../../gate.js";
import { stepEffect } from "../../policy.js";
import { lowerEnum, p, toolSchema } from "../../registry.js";
import { resolveChannel, resolveMessage, targetOf } from "../../resolve.js";
import { label, quoted } from "../../sanitize.js";
import { requireNoNewerAction } from "../../undo-kit.js";
import type { AgentTool, ToolContext } from "../../types.js";
import { channelName } from "./channels.js";
import { LOOK_BACK, usedMessages } from "./created.js";
import { sayWhy, tagsNamed } from "./edit-thread.js";
import { CHANNEL_REF, MODES, channelStillHere, charge, joinAnd, refuseLogChannel, undoData, undoneRow } from "./shared.js";

const MESSAGE_MAX = 2_000;
const VISIBILITY = ["public", "private"] as const;
const KINDS = ["text", "announcement", "forum"] as const;
type Parent = TextChannel | NewsChannel | ForumChannel;

const threadInput = z
  .object({
    channel: z.string(),
    name: z.string(),
    text: z.string().default(""),
    tags: z.array(z.string()).default([]),
    visibility: lowerEnum(VISIBILITY).default("public"),
    from_message: z.string().default(""),
    /** what `text` was called on cards made before it had this name */
    first_message: z.string().default(""),
  })
  .strict();
/** `tags`: ids; `from`: the message it starts from, or "" */
type NewThread = { channel: string; name: string; text: string; tags: string[]; private: boolean; from: string };
const made = z.object({ thread: z.string(), name: z.string() }).strict();

/** the forum's tags for a new post: ones it has, that the asker may use, and at least one where it asks for that */
async function postTags(ctx: ToolContext, forum: ForumChannel, names: readonly string[]): Promise<GuildForumTag[]> {
  const tags = tagsNamed(forum, names);
  if (!tags.length && forum.flags.has(ChannelFlags.RequireTag)) {
    throw new ToolRefusal("invalid", `Every post in <#${forum.id}> needs a tag; it has these.`, forum.availableTags.map((tag) => ({ id: tag.id, label: label(tag.name, 60) })));
  }
  if (tags.some((tag) => tag.moderated)) await requireChannelPerms(ctx, forum, ["ManageThreads"]);
  return tags;
}

/** the message a thread starts from, in this channel and without one yet */
async function startMessage(ctx: ToolContext, channel: Parent, ref: string): Promise<Message> {
  const message = await resolveMessage(ctx, ref, { channel: channel as TextChannel, last: "human" });
  if (message.channelId !== channel.id) throw new ToolRefusal("invalid", `That message is in <#${message.channelId}>, so its thread starts there.`);
  if (message.hasThread) throw new ToolRefusal("invalid", "That message already has a thread.");
  return message;
}

async function start(ctx: ToolContext, channel: Parent, input: NewThread): Promise<AnyThreadChannel> {
  const base = { name: input.name, autoArchiveDuration: ThreadAutoArchiveDuration.OneDay, reason: auditReason(ctx.auditReason) };
  if (channel.type === ChannelType.GuildForum) return channel.threads.create({ ...base, message: { content: input.text, allowedMentions: { parse: [] } }, appliedTags: input.tags });
  if (input.from) return channel.threads.create({ ...base, startMessage: input.from });
  if (channel.type === ChannelType.GuildText && input.private) return channel.threads.create({ ...base, type: ChannelType.PrivateThread, invitable: false });
  return (channel as TextChannel).threads.create(base);
}

const createThread: AgentTool<z.infer<typeof threadInput>, NewThread> = {
  name: "create_thread",
  group: "threads",
  description: "Start a thread in a text channel, or a post in a forum. Pings nobody.",
  inputSchema: toolSchema({
    channel: p.str(CHANNEL_REF),
    name: p.str("Its name, up to 100 characters"),
    text: p.str("ZARU's first message in it, up to 2000 characters; a forum post needs one"),
    tags: p.strs("Forum only: names of the forum's tags, up to 5"),
    visibility: p.str("private: only the asker and staff who manage threads see it", VISIBILITY),
    from_message: p.str('Start it on this message: link, id or "last"'),
  }),
  input: threadInput,
  modes: MODES,
  minRank: "mod",
  askerPerms: [],
  botPerms: [],
  risk: "low",
  commands: [],
  targetRule: "none",
  async prepare(input, ctx) {
    const channel = (await resolveChannel(ctx, input.channel, { kinds: KINDS, exact: true })) as Parent;
    refuseLogChannel(ctx, channel);
    const isForum = channel.type === ChannelType.GuildForum;
    const isPrivate = input.visibility === "private";
    const name = channelName(ctx, input.name);
    const text = (input.text || input.first_message).trim();
    if (text.length > MESSAGE_MAX) throw new ToolRefusal("invalid", `The first message is too long; ${MESSAGE_MAX} characters at most.`);
    if (text) checkPostText(ctx, text);
    if (isForum && !text) throw new ToolRefusal("invalid", "A forum post needs a text; what should it say?");
    if (!isForum && input.tags.length) throw new ToolRefusal("invalid", "Only posts in a forum have tags.");
    if (isPrivate && (channel.type !== ChannelType.GuildText || input.from_message.trim())) throw new ToolRefusal("invalid", "A private thread needs a plain text channel, and can't start from a message.");
    if (isForum && input.from_message.trim()) throw new ToolRefusal("invalid", "A forum post can't start from a message.");
    await requireChannelPerms(ctx, channel, [
      ...(isForum ? [] : [isPrivate ? ("CreatePrivateThreads" as const) : ("CreatePublicThreads" as const)]),
      "SendMessages",
      ...(!isForum && (text || isPrivate) ? (["SendMessagesInThreads"] as const) : []),
    ]);
    const tags = isForum ? await postTags(ctx, channel, input.tags) : [];
    const from = input.from_message.trim() ? await startMessage(ctx, channel, input.from_message) : null;
    const what = isForum ? "post" : isPrivate ? "private thread" : "thread";
    const extras = [
      ...(tags.length ? [` tagged ${joinAnd(tags.map((tag) => quoted(tag.name, 40)))}`] : []),
      ...(from ? [` on the message ${from.url}`] : []),
      ...(text && !isForum ? [" with a first message"] : []),
      ...(isPrivate ? [`, with only <@${ctx.member.id}> in it`] : []),
    ];
    return {
      input: { channel: channel.id, name, text, tags: tags.map((tag) => tag.id), private: isPrivate, from: from?.id ?? "" },
      summary: `start a ${what} called ${quoted(name)} in <#${channel.id}>${extras.join("")}`,
      risk: "low",
      targets: [targetOf(channel)],
      creates: [{ kind: "thread", name }],
      ...(text ? { text } : {}),
      velocity: [charge("thread")],
      effect: stepEffect({}),
    };
  },
  async execute({ input }, ctx) {
    const thread = await start(ctx, channelStillHere(ctx, input.channel) as Parent, input).catch(sayWhy);
    const isPost = thread.parent?.type === ChannelType.GuildForum;
    const missed = async (what: string, work: () => Promise<unknown>): Promise<string> => {
      try {
        await work();
        return "";
      } catch (err) {
        ctx.log.warn({ err, threadId: thread.id }, "a new thread isn't complete");
        return `; I couldn't ${what}`;
      }
    };
    let note = "";
    if (input.private) note += await missed("add you to it", () => ctx.client.rest.put(Routes.threadMembers(thread.id, ctx.member.id), { reason: auditReason(ctx.auditReason) }));
    if (input.text && !isPost) note += await missed("post the first message", () => thread.send({ content: input.text, allowedMentions: { parse: [] } }));
    return {
      ok: true,
      summary: `started the ${isPost ? "post" : "thread"} <#${thread.id}>${note}`,
      data: { thread: thread.id },
      created: [{ kind: "thread", name: input.name, id: thread.id }],
      undo: { tool: "create_thread", data: { thread: thread.id, name: input.name }, summary: `delete <#${thread.id}> again if nobody has posted in it`, fidelity: "full" },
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
    const used = usedMessages(ctx, await thread.messages.fetch({ limit: LOOK_BACK }), "posted");
    if (used) throw new ToolRefusal("drift", `I left <#${thread.id}> alone: ${used}.`);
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
  redact: ({ text, ...input }) => ({ ...input, textLength: text.length }),
};

export const THREAD_TOOLS = [createThread];
