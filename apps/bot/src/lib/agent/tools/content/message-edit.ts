// edit_message (channels-content.md §2.5): new words in a post ZARU made for someone through the AI. The mod log gets the
// old and the new text first, when everyone who reads that log can read the post too. The ledger holds them for Undo only.
import { EmbedBuilder, MessageFlags, SnowflakeUtil, embedLength, type Embed, type GuildBasedChannel, type GuildTextBasedChannel, type Message } from "discord.js";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { stickyMessages } from "@knox/db";
import { knoxEmbed } from "../../../../interactions/embed.js";
import { postLog, streamChannelId } from "../../../log-target.js";
import { ToolRefusal } from "../../errors.js";
import { agentRankOf, audienceCovers, checkPostText, contextConfig, outranksRank, requireChannelPerms } from "../../gate.js";
import { logChannelReached, stepEffect } from "../../policy.js";
import { lowerEnum, p, toolSchema } from "../../registry.js";
import { discordCode, resolveChannel, resolveMessage, targetOf, zaruPostRefusal } from "../../resolve.js";
import { cut } from "../../sanitize.js";
import type { AgentTool, JsonObject, PermissionKey, Prepared, ToolContext, ToolOutcome } from "../../types.js";
import { POST_KINDS, RESTORES, boundMessage, driftSince, linkTo, plural, readUndo, requireLatest, shortHash, warned, type TextChannelLike } from "./shared.js";

const PARTS = ["text", "embed_title", "embed_text"] as const;
type Part = (typeof PARTS)[number];

type EditMessageInput = { message: string; channel: string; part: Part; text: string };
type NewWords = { channelId: string; messageId: string; part: Part; text: string };
/** `was`: a hash of the words this step writes over */
type EditMessagePlan = NewWords & { was: string };

const undoSchema = z.object({ channelId: z.string(), messageId: z.string(), part: z.enum(PARTS), before: z.string().max(4_096), after: z.string().max(4_096) }).strict();

const PART_WORDS: Record<Part, string> = { text: "text", embed_title: "embed title", embed_text: "embed text" };
const PART_MAX: Record<Part, number> = { text: 2_000, embed_title: 256, embed_text: 4_096 };
/** Discord's limit for all embeds of a message together */
const EMBEDS_MAX = 6_000;
/** each text in the mod log's note */
const NOTE_MAX = 1_000;
/** how far back `last` looks */
const LOOK_BACK = 50;

const GONE = "That message is gone.";
const CANT_CHECK = "I can't check who that post was made for right now; try again in a moment.";
const NOTHING_HERE = "I haven't posted anything here lately that you can change.";
const REOPEN = "That thread is closed: reopen the thread first.";
const LOG_CHANNEL = "That's in one of ZARU's log channels, which the AI never touches.";

// ───────────────────────────────────────────────────────────── the post's own words

/** the embed ZARU wrote; Discord adds the previews of links itself */
const isOwn = (embed: Embed): boolean => (embed.data.type ?? "rich") === "rich";

function wordsOf(message: Message, part: Part): string {
  if (part === "text") return message.content;
  const embed = message.embeds.find(isOwn);
  return (part === "embed_title" ? embed?.title : embed?.description) ?? "";
}

const withoutQuery = (url: string): string => url.split("?")[0]!;

/** an embed of the post to send again. A picture that was uploaded with it is named as such, or Discord would show it above the embed too */
function sameEmbed(message: Message, own: Embed): EmbedBuilder {
  const embed = EmbedBuilder.from(own);
  const uploaded = (picture: { url: string } | undefined) => picture && message.attachments.find((file) => withoutQuery(file.url) === withoutQuery(picture.url));
  const [image, thumbnail] = [uploaded(embed.data.image), uploaded(embed.data.thumbnail)];
  if (image) embed.setImage(`attachment://${image.name}`);
  if (thumbnail) embed.setThumbnail(`attachment://${thumbnail.name}`);
  return embed;
}

/** the post with this one text changed: every other embed and field goes back as it is */
function patchOf(message: Message, part: Part, text: string): { content: string } | { embeds: EmbedBuilder[] } {
  if (part === "text") return { content: text };
  const [first, ...rest] = message.embeds.filter(isOwn).map((embed) => sameEmbed(message, embed));
  if (!first) throw new ToolRefusal("drift", "That post has no embed any more.");
  if (part === "embed_title") first.setTitle(text || null);
  else first.setDescription(text || null);
  const embeds = [first, ...rest];
  if (!embedLength(first.data) && !first.data.image && !first.data.thumbnail) throw new ToolRefusal("invalid", "That would leave nothing in the embed.");
  const length = embeds.reduce((sum, embed) => sum + embedLength(embed.data), 0);
  if (length > EMBEDS_MAX) throw new ToolRefusal("invalid", `The whole embed would have ${length} characters; Discord takes ${EMBEDS_MAX}.`);
  return { embeds };
}

/** the new text as it may stand there, or why not */
function newText(ctx: ToolContext, message: Message, part: Part, raw: string): string {
  const embed = message.embeds.find(isOwn);
  if (part === "text" ? !message.content : !embed) {
    throw new ToolRefusal("invalid", part === "text" ? "That post has no text of its own, only an embed: change its embed_title or embed_text." : "That post has no embed: change its text.");
  }
  if (!raw.trim() && part !== "embed_title") throw new ToolRefusal("invalid", "Give the new text: only an embed's title can be left empty.");
  const text = raw.trim() ? checkPostText(ctx, raw) : "";
  if (text.length > PART_MAX[part]) throw new ToolRefusal("invalid", `That's ${text.length} characters; the ${PART_WORDS[part]} takes ${PART_MAX[part]}.`);
  if (text === wordsOf(message, part)) throw new ToolRefusal("invalid", `The ${PART_WORDS[part]} already says exactly that.`);
  patchOf(message, part, text);
  return text;
}

// ───────────────────────────────────────────────────────────── which posts

/** the message ids of the channel's sticky note: ZARU posts it again from its own settings, so only sticky_note changes it */
async function stickyIn(ctx: ToolContext, channelId: string): Promise<ReadonlySet<string>> {
  const rows = await ctx.client.db
    .select()
    .from(stickyMessages)
    .where(eq(stickyMessages.channelId, channelId))
    .catch(() => {
      throw new ToolRefusal("not_found", CANT_CHECK);
    });
  return new Set(rows.flatMap((row) => row.lastMessageId ?? []));
}

/** why the asker can't change this message, or null: only a post the AI made for them, or for someone of a lower rank. Throws when it can't tell */
async function whyNot(ctx: ToolContext, message: Message, sticky: ReadonlySet<string>): Promise<string | null> {
  if (message.author.id !== ctx.me.id) return "Discord only lets me edit my own messages.";
  const unknown = (): never => {
    throw new ToolRefusal("not_found", CANT_CHECK);
  };
  if (await ctx.store.turns.byMessage(ctx.guild.id, message.id).catch(unknown)) return "That's an answer; ask me again instead.";
  if (message.poll) return "That's a poll, which Discord lets nobody change.";
  if (logChannelReached(message.channel as GuildBasedChannel, ctx.settings)) return LOG_CHANNEL;
  if (sticky.has(message.id)) return "That's this channel's sticky note: change it with sticky_note.";
  const row = await ctx.store.actions.creatorOf(ctx.guild.id, message.id).catch(unknown);
  if (!row) return "ZARU didn't post that for anyone through the AI, so the AI won't change it.";
  if (row.requesterId !== ctx.member.id && ctx.member.id !== ctx.guild.ownerId) {
    const madeFor = await ctx.guild.members.fetch(row.requesterId).catch((err: unknown) => (discordCode(err) === 10007 || discordCode(err) === 10013 ? null : unknown()));
    const rank = madeFor ? agentRankOf(madeFor, contextConfig(ctx)?.rows ?? []) : "member";
    if (!outranksRank(ctx.rank, rank)) return `That post was made for <@${row.requesterId}>, and your rank isn't above theirs.`;
  }
  // cards, panels and case posts: the rules every AI tool keeps
  return zaruPostRefusal(ctx, message);
}

/** the asker may write and tidy up there; ZARU only has to reach its own message */
async function requireThere(ctx: ToolContext, channel: GuildBasedChannel): Promise<void> {
  const send: PermissionKey = channel.isThread() ? "SendMessagesInThreads" : "SendMessages";
  await requireChannelPerms(ctx, channel, ["ViewChannel", send, "ManageMessages"], "asker");
  await requireChannelPerms(ctx, channel, ["ViewChannel", "ReadMessageHistory"], "bot");
  if (channel.isThread() && (channel.archived || channel.locked)) throw new ToolRefusal("invalid", REOPEN);
}

/** the newest post from before the request that the asker may change; answers, cards and other people's posts are passed over */
async function newestPost(ctx: ToolContext, channel: GuildTextBasedChannel, sticky: ReadonlySet<string>): Promise<Message> {
  const before = SnowflakeUtil.generate({ timestamp: ctx.askedAt, increment: 0n, workerId: 0n, processId: 0n }).toString();
  const recent = await channel.messages.fetch({ limit: LOOK_BACK, before }).catch(() => {
    throw new ToolRefusal("not_found", "I couldn't read that channel right now; try again in a moment.");
  });
  const mine = [...recent.values()].filter((m) => m.author.id === ctx.me.id && !m.components.length).sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? 1 : -1));
  for (const message of mine) if ((await whyNot(ctx, message, sticky)) === null) return message;
  throw new ToolRefusal("not_found", NOTHING_HERE);
}

async function findPost(ctx: ToolContext, input: Pick<EditMessageInput, "message" | "channel">): Promise<Message> {
  const wanted = input.message.trim();
  // a link says itself where the message is
  const channel = /^<?https?:/i.test(wanted) ? (ctx.channel as TextChannelLike) : ((await resolveChannel(ctx, input.channel, { kinds: POST_KINDS })) as TextChannelLike);
  if (!wanted || /^(last|latest|newest)$/i.test(wanted)) {
    await requireThere(ctx, channel);
    return newestPost(ctx, channel, await stickyIn(ctx, channel.id));
  }
  const known = await resolveMessage(ctx, wanted, { channel });
  // as it stands there now, not as it was last seen: these are the words the edit writes over
  const message = await boundMessage(ctx, known.channelId, known.id, GONE);
  await requireMayEdit(ctx, message);
  return message;
}

async function requireMayEdit(ctx: ToolContext, message: Message): Promise<void> {
  if (message.author.id === ctx.me.id) await requireThere(ctx, message.channel as GuildBasedChannel);
  const why = await whyNot(ctx, message, await stickyIn(ctx, message.channelId));
  if (why) throw new ToolRefusal("protected", why);
}

/** the step for a post the asker may change */
function editOf(ctx: ToolContext, message: Message, part: Part, raw: string): Prepared<EditMessagePlan> {
  const text = newText(ctx, message, part, raw);
  return {
    input: { channelId: message.channelId, messageId: message.id, part, text, was: shortHash(wordsOf(message, part)) },
    summary: `${text ? "change" : "remove"} the ${PART_WORDS[part]} of my post in <#${message.channelId}> (${linkTo(ctx, message.channelId, message.id)})`,
    risk: "low",
    targets: [targetOf(message)],
    ...(text ? { text } : {}),
    warnings: [
      ...(message.flags.has(MessageFlags.Crossposted) ? ["That post was published: the copies in the servers that follow the channel change too."] : []),
      // others' links reach Claude broken (example[.]org)
      ...(text.includes("[.]") ? ["A link in this text is written broken ([.]), so nobody can open it. Paste the link yourself if it should work."] : []),
    ],
    effect: stepEffect({}),
  };
}

// ───────────────────────────────────────────────────────────── changing it

/** what goes in the mod log before the post changes, so it doesn't say yet that it did; returns what the asker hears when there is no such log */
async function noteChange(ctx: ToolContext, message: Message, plan: NewWords): Promise<string | null> {
  const logId = streamChannelId(ctx.settings, "mod");
  const log = logId ? (ctx.guild.channels.cache.get(logId) ?? (await ctx.guild.channels.fetch(logId).catch(() => null))) : null;
  if (!log?.isTextBased()) return "there's no mod log, so the old text is only kept for Undo";
  const before = wordsOf(message, plan.part);
  const shown = (text: string): string => cut(text, NOTE_MAX) || "(empty)";
  const embed = knoxEmbed(ctx.settings.embedColor)
    .setTitle("✏️ Changing a post of ZARU's")
    .setDescription(`<@${ctx.member.id}> asked me to change the ${PART_WORDS[plan.part]} of ${linkTo(ctx, plan.channelId, plan.messageId)}`);
  if (audienceCovers(message.channel as GuildBasedChannel, log, "messages")) embed.addFields({ name: "Before", value: shown(before) }, { name: "After", value: shown(plan.text) });
  else embed.addFields({ name: "Length", value: `${plural(before.length, "character")} before, ${plan.text.length} after; the text isn't shown, because this log has other readers` });
  await postLog(ctx.guild, ctx.settings, "mod", { embeds: [embed] });
  return null;
}

/** an edit pings nobody, whatever the new text says */
async function change(message: Message, part: Part, text: string): Promise<Message> {
  try {
    return await message.edit({ ...patchOf(message, part, text), allowedMentions: { parse: [] } });
  } catch (err) {
    const code = discordCode(err);
    if (code === 30046) throw new ToolRefusal("limit", "Discord limits edits of messages older than an hour; try again later.");
    if (code === 10008) throw new ToolRefusal("drift", GONE);
    if (code === 50083) throw new ToolRefusal("invalid", REOPEN);
    throw err;
  }
}

export const editMessage: AgentTool<EditMessageInput, EditMessagePlan> = {
  name: "edit_message",
  group: "messages",
  description: "Change the words of a post ZARU made through you, e.g. to fix a typo. Not for your answers, cards, polls or sticky notes. Give the whole new text. An edit pings nobody.",
  inputSchema: toolSchema({
    message: p.str("Link, id, or last for the newest such post"),
    channel: p.str("Its channel, with an id or last. Empty: here"),
    part: p.str("What to change", PARTS),
    text: p.str("The new text. Empty only removes an embed title"),
  }),
  input: z.object({ message: z.string().max(200), channel: z.string().max(200), part: lowerEnum(PARTS), text: z.string().max(4_096, "at most 4096 characters") }).strict(),
  modes: ["agent"],
  minRank: "mod",
  askerPerms: [],
  botPerms: [],
  risk: "low",
  commands: [],
  targetRule: "none",
  mfa: true,
  status: () => "Changing a message of mine",
  async prepare(input, ctx) {
    return editOf(ctx, await findPost(ctx, input), input.part, input.text);
  },
  async recheck({ input: { channelId, messageId, part, text, was } }, ctx) {
    const message = await boundMessage(ctx, channelId, messageId, GONE);
    await requireMayEdit(ctx, message);
    // a card shows the new text only, so newer words than the ones it was made for stay
    if (shortHash(wordsOf(message, part)) !== was) throw new ToolRefusal("drift", `the ${PART_WORDS[part]} of that post is another one now, so I left it as it is. Ask again to change it.`);
    return editOf(ctx, message, part, text);
  },
  async execute({ input, warnings }, ctx) {
    const message = await boundMessage(ctx, input.channelId, input.messageId, GONE);
    const before = wordsOf(message, input.part);
    // first, so the old words are kept somewhere whatever happens next
    const note = await noteChange(ctx, message, input);
    const changed = await change(message, input.part, input.text);
    const data = { channelId: input.channelId, messageId: input.messageId, part: input.part, before, after: wordsOf(changed, input.part) };
    return {
      ok: true,
      summary: warned([`changed the ${PART_WORDS[input.part]} of my post in <#${input.channelId}>: ${linkTo(ctx, input.channelId, input.messageId)}`, ...(note ? [note] : [])].join(" · "), warnings ?? []),
      sensitive: false,
      sourceChannelIds: [input.channelId],
      undo: { tool: "edit_message", data, summary: `put the old ${PART_WORDS[input.part]} back in <#${input.channelId}>`, fidelity: "full" },
    };
  },
  async prepareUndo(data, ctx): Promise<Prepared> {
    const { channelId, messageId, part, before, after } = readUndo(undoSchema, data);
    const message = await boundMessage(ctx, channelId, messageId, GONE);
    // the same rules as for the same edit by hand, as they are now
    if (logChannelReached(message.channel as GuildBasedChannel, ctx.settings)) throw new ToolRefusal("protected", LOG_CHANNEL);
    await requireThere(ctx, message.channel as GuildBasedChannel);
    if (before) checkPostText(ctx, before);
    if (message.author.id !== ctx.me.id) throw new ToolRefusal("drift", "That message isn't ZARU's.");
    if (wordsOf(message, part) !== after) throw driftSince(`the ${PART_WORDS[part]} isn't the one I set`);
    await requireLatest(ctx, [messageId]);
    const input: NewWords = { channelId, messageId, part, text: before };
    return { input: input as JsonObject, summary: `put the old ${PART_WORDS[part]} back in <#${channelId}>`, risk: "low", targets: [targetOf(message)], ...(before ? { text: before } : {}), effect: RESTORES() };
  },
  async undo(prepared, ctx): Promise<ToolOutcome> {
    const { channelId, messageId, part, text } = prepared.input as NewWords;
    await change(await boundMessage(ctx, channelId, messageId, GONE), part, text);
    return { ok: true, summary: `put the old ${PART_WORDS[part]} back in <#${channelId}>`, sensitive: false, sourceChannelIds: [channelId] };
  },
  // the ledger keeps which post and how long, never the words
  redact: ({ channelId, messageId, part, text }) => ({ channelId, messageId, part, characters: text.length }),
};
