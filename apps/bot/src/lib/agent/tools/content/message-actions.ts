// message_action (design.md §2.5): pin, unpin, publish, react, unreact and end_poll on one message. Each action has
// its own permission, checked in the message's channel for the asker and for ZARU.
import { ChannelType, MessageFlags, type GuildBasedChannel, type GuildTextBasedChannel, type Message, type MessageReaction } from "discord.js";
import { z } from "zod";
import { plainName } from "../../../server-brain.js";
import { ToolRefusal } from "../../errors.js";
import { requireChannelPerms } from "../../gate.js";
import { stepEffect } from "../../policy.js";
import { lowerEnum, p, toolSchema } from "../../registry.js";
import { discordCode, resolveMessage, targetOf } from "../../resolve.js";
import type { AgentTool, JsonObject, PermissionKey, Prepared, ToolContext, ToolOutcome } from "../../types.js";
import { RESTORES, boundMessage, boundTextChannel, driftSince, readUndo, requireLatest } from "./shared.js";

const ACTIONS = ["pin", "unpin", "publish", "react", "unreact", "end_poll"] as const;
type MessageActionName = (typeof ACTIONS)[number];

type MessageActionInput = { message: string; action: MessageActionName; emoji: string };
/** emoji: what discord.js reacts with (name:id for a server emoji, the character itself otherwise) */
type MessageActionPlan = { channelId: string; messageId: string; action: MessageActionName; emoji: string | null };

const undoSchema = z
  .object({ channelId: z.string(), messageId: z.string(), action: z.enum(["pin", "unpin", "react", "unreact"]), emoji: z.string().max(100).nullable() })
  .strict();

const ASKER_PERMS: Record<MessageActionName, readonly PermissionKey[]> = {
  pin: ["PinMessages"],
  unpin: ["PinMessages"],
  publish: ["SendMessages", "ManageMessages"],
  react: ["AddReactions"],
  unreact: ["AddReactions"],
  end_poll: ["ManageMessages"],
};

function botPerms(action: MessageActionName, message: Message, me: string): readonly PermissionKey[] {
  if (action === "pin" || action === "unpin") return ["PinMessages"];
  if (action === "react") return ["AddReactions", "ReadMessageHistory"];
  if (action === "publish") return message.author.id === me ? ["SendMessages"] : ["SendMessages", "ManageMessages"];
  return ["ViewChannel"];
}

/** an emoji of this server by name or as <:name:id>, or a plain Unicode one (the lookup /ask uses) */
function findEmoji(ctx: ToolContext, raw: string): { react: string; shown: string } {
  const want = raw.trim();
  if (!want) throw new ToolRefusal("invalid", "Say which emoji.");
  const own = ctx.guild.emojis.cache.find((e) => `<${e.animated ? "a" : ""}:${e.name}:${e.id}>` === want || (!!e.name && !!plainName(want.replace(/:/g, "")) && plainName(e.name) === plainName(want.replace(/:/g, ""))));
  if (own) return { react: `${own.animated ? "a:" : ""}${own.name}:${own.id}`, shown: own.toString() };
  if (want.length <= 32 && /^(?:\p{Extended_Pictographic}|\p{Regional_Indicator}|[0-9#*]\uFE0F?\u20E3)/u.test(want) && !/[\p{L}\s<>@]/u.test(want)) return { react: want, shown: want };
  throw new ToolRefusal("not_found", `This server has no emoji called ${want.slice(0, 40)}.`);
}

function reactionOf(message: Message, react: string): MessageReaction | undefined {
  const id = /:(\d{17,20})$/.exec(react)?.[1];
  return message.reactions.cache.find((r) => (id ? r.emoji.id === id : r.emoji.id === null && r.emoji.name === react));
}

const DONE: Record<MessageActionName, string> = { pin: "pinned", unpin: "unpinned", publish: "published", react: "reacted to", unreact: "took ZARU's reaction off", end_poll: "ended the poll in" };
const DO: Record<MessageActionName, string> = { pin: "pin", unpin: "unpin", publish: "publish", react: "react to", unreact: "take ZARU's reaction off", end_poll: "end the poll in" };

/** why this can't be done to the message as it is now, or null */
function already(action: MessageActionName, message: Message, emoji: string | null, me: string): string | null {
  switch (action) {
    case "pin":
      if (message.system) return "Discord's own system messages can't be pinned.";
      return message.pinned ? "That message is already pinned." : null;
    case "unpin":
      return message.pinned ? null : "That message isn't pinned.";
    case "publish":
      if (message.channel.type !== ChannelType.GuildAnnouncement) return "Only a post in an announcement channel can be published.";
      if (message.flags.has(MessageFlags.Crossposted)) return "That post was already published.";
      return message.system || message.poll ? "Discord can't publish that kind of message." : null;
    case "react":
      return reactionOf(message, emoji!)?.me ? "ZARU already reacted with that." : null;
    case "unreact":
      return reactionOf(message, emoji!)?.me ? null : "ZARU hasn't reacted with that.";
    case "end_poll":
      if (!message.poll) return "That message has no poll.";
      if (message.author.id !== me) return "ZARU can only end its own polls.";
      return message.poll.resultsFinalized || (message.poll.expiresTimestamp !== null && message.poll.expiresTimestamp <= Date.now()) ? "That poll is already over." : null;
  }
}

/** ZARU's newest poll in this channel, for "end the poll" */
async function newestPoll(ctx: ToolContext): Promise<Message> {
  await requireChannelPerms(ctx, ctx.channel as GuildBasedChannel, ["ReadMessageHistory"]);
  const recent = await ctx.channel.messages.fetch({ limit: 100 }).catch(() => null);
  const polls = recent ? [...recent.values()].filter((m) => m.poll && m.author.id === ctx.me.id).sort((a, b) => b.createdTimestamp - a.createdTimestamp) : [];
  const poll = polls.find((m) => !m.poll!.resultsFinalized) ?? polls[0];
  if (!poll) throw new ToolRefusal("not_found", "ZARU has no recent poll in this channel.");
  return poll;
}

async function run(ctx: ToolContext, plan: MessageActionPlan): Promise<void> {
  const channel = await boundTextChannel(ctx, plan.channelId);
  const messages = (channel as GuildTextBasedChannel).messages;
  switch (plan.action) {
    case "pin":
      return messages.pin(plan.messageId, ctx.auditReason);
    case "unpin":
      return messages.unpin(plan.messageId, ctx.auditReason);
    case "publish":
      await messages.crosspost(plan.messageId);
      return;
    case "react":
      return messages.react(plan.messageId, plan.emoji!);
    case "unreact": {
      const reaction = reactionOf(await boundMessage(ctx, plan.channelId, plan.messageId), plan.emoji!);
      if (!reaction?.me) throw new ToolRefusal("drift", "ZARU's reaction is already gone.");
      await reaction.users.remove(ctx.me.id);
      return;
    }
    case "end_poll":
      await messages.endPoll(plan.messageId);
  }
}

function linkOf(ctx: ToolContext, plan: { channelId: string; messageId: string }): string {
  return `https://discord.com/channels/${ctx.guild.id}/${plan.channelId}/${plan.messageId}`;
}

const REVERSE = { pin: "unpin", unpin: "pin", react: "unreact", unreact: "react" } as const;

export const messageAction: AgentTool<MessageActionInput, MessageActionPlan> = {
  name: "message_action",
  group: "messages",
  description:
    "Do one small thing to a message: pin, unpin, publish (send an announcement-channel post to following servers), react or unreact with an emoji, or end_poll (only ZARU's own polls). message = last means the latest message by a person here.",
  inputSchema: toolSchema({
    message: p.str("The message: a link, an id in this channel, or last. For end_poll, last means ZARU's newest poll here"),
    action: p.str("What to do with it", ACTIONS),
    emoji: p.str("For react and unreact: the emoji itself, or the name of one of this server's. Empty otherwise"),
  }),
  input: z.object({ message: z.string().max(200), action: lowerEnum(ACTIONS), emoji: z.string().max(100) }).strict(),
  modes: ["agent"],
  minRank: "mod",
  askerPerms: [],
  botPerms: [],
  risk: "low",
  commands: [],
  targetRule: "none",
  mfa: true,
  status: () => "Working on a message",
  async prepare(input, ctx) {
    const wantsPoll = input.action === "end_poll" && /^(|last|latest|newest)$/i.test(input.message.trim());
    const message = wantsPoll ? await newestPoll(ctx) : await resolveMessage(ctx, input.message, { last: "human" });
    const channel = message.channel as GuildBasedChannel;
    await requireChannelPerms(ctx, channel, ASKER_PERMS[input.action], "asker");
    await requireChannelPerms(ctx, channel, botPerms(input.action, message, ctx.me.id), "bot");
    const emoji = input.action === "react" || input.action === "unreact" ? findEmoji(ctx, input.emoji) : null;
    const problem = already(input.action, message, emoji?.react ?? null, ctx.me.id);
    if (problem) throw new ToolRefusal("invalid", problem);
    return {
      input: { channelId: message.channelId, messageId: message.id, action: input.action, emoji: emoji?.react ?? null },
      summary: `${DO[input.action]} message ${message.id} in <#${message.channelId}>${emoji && input.action === "react" ? ` with ${emoji.shown}` : ""}`,
      risk: "low",
      targets: [targetOf(message)],
      ...(input.action === "publish" ? { irreversible: "Servers that follow this channel get a copy, which can't be taken back." } : {}),
      ...(input.action === "end_poll" ? { irreversible: "A poll that ended can't be opened again." } : {}),
      effect: stepEffect({}),
    };
  },
  async execute({ input }, ctx) {
    try {
      await run(ctx, input);
    } catch (err) {
      if (discordCode(err) === 30003) throw new ToolRefusal("limit", "That channel already has as many pins as Discord allows; unpin one first.");
      throw err;
    }
    const reverse = input.action in REVERSE ? REVERSE[input.action as keyof typeof REVERSE] : null;
    return {
      ok: true,
      summary: `${DONE[input.action]} a message in <#${input.channelId}>: ${linkOf(ctx, input)}${reverse ? "" : "; that can't be undone"}`,
      sensitive: false,
      sourceChannelIds: [input.channelId],
      ...(reverse
        ? {
            undo: {
              tool: "message_action",
              data: { channelId: input.channelId, messageId: input.messageId, action: reverse, emoji: input.emoji },
              summary: `${DO[reverse]} that message`,
              fidelity: "full" as const,
            },
          }
        : {}),
    };
  },
  async prepareUndo(data, ctx): Promise<Prepared> {
    const plan = readUndo(undoSchema, data);
    const message = await boundMessage(ctx, plan.channelId, plan.messageId, "That message is already gone.");
    const channel = message.channel as GuildBasedChannel;
    await requireChannelPerms(ctx, channel, ASKER_PERMS[plan.action], "asker");
    await requireChannelPerms(ctx, channel, botPerms(plan.action, message, ctx.me.id), "bot");
    const problem = already(plan.action, message, plan.emoji, ctx.me.id);
    if (problem) throw driftSince(problem.replace(/\.$/, "").replace(/^That/, "that").replace(/^This/, "this"));
    await requireLatest(ctx, [plan.messageId]);
    return { input: plan as JsonObject, summary: `${DO[plan.action]} message ${plan.messageId} in <#${plan.channelId}>`, risk: "low", targets: [targetOf(message)], effect: RESTORES() };
  },
  async undo(prepared, ctx): Promise<ToolOutcome> {
    const plan = prepared.input as MessageActionPlan;
    await run(ctx, plan);
    return { ok: true, summary: `${DONE[plan.action]} a message in <#${plan.channelId}>`, sensitive: false, sourceChannelIds: [plan.channelId] };
  },
};
