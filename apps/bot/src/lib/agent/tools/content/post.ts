// send_message, send_embed and create_poll (design.md §2.5): one helper checks the place, the text and the files,
// posts with exactly the pings the asker could make by hand there, and records the message so Undo can delete it.
import { MessageFlags, PollLayoutType, type GuildBasedChannel, type MessageCreateOptions } from "discord.js";
import { z } from "zod";
import { knoxEmbed } from "../../../../interactions/embed.js";
import { assetFromTurn } from "../../assets.js";
import { ToolRefusal } from "../../errors.js";
import { canPingRole, checkPostText, mentionsFor, requireChannelPerms } from "../../gate.js";
import { stepEffect } from "../../policy.js";
import { p, toolSchema } from "../../registry.js";
import { channelKind, pendingTarget, resolveChannel, resolveMessage } from "../../resolve.js";
import { label, quoted } from "../../sanitize.js";
import type { AgentTool, AttachmentRef, PermissionKey, TargetRef, ToolContext, ToolOutcome } from "../../types.js";
import { P, POST_KINDS, boundTextChannel, linkTo, placeTarget, plural, postUndo, preparePostUndo, runPostUndo, type TextChannelLike } from "./shared.js";

/** what a bot may upload without boosts */
export const MAX_POST_IMAGE_BYTES = 10 * 1024 * 1024;
/** Discord takes 25 MiB per request, the text around the files included */
const MAX_POST_BYTES = 24 * 1024 * 1024;
const MAX_FILES = 10;
const MAX_TEXT = 2_000;
const MAX_EMBED = 6_000;

const channelProp = p.str("Where to post: a channel or thread mention, id or exact name, or here for this channel");

// ───────────────────────────────────────────────────────────── the place

/** a channel that is there, or one an earlier step of the same card will create */
type Place = { channel: TextChannelLike; target: TargetRef; where: string } | { channel: null; target: TargetRef; where: string };

/** a name an earlier queued step will create: this step then waits on the same card */
function pendingPlace(ctx: ToolContext, ref: string): Place | null {
  const name = ref.trim().replace(/^#/, "");
  for (const kind of ["channel", "thread"] as const) {
    if (name && ctx.created.get(kind, name) === "pending") return { channel: null, target: pendingTarget(kind, name), where: `${quoted(`#${name}`, 60)} (made by an earlier step)` };
  }
  return null;
}

/**
 * What the step names as its target. After Approve, a channel an earlier step of the same card made is compared by its
 * own id, because the card could only name it as "to be created" (resolve.ts pendingTarget).
 */
function placedAt(ctx: ToolContext, ref: string, channel: GuildBasedChannel): TargetRef {
  const name = ref.trim().replace(/^#/, "");
  const madeByCard = ctx.planId !== null && !!name && (["channel", "thread"] as const).some((kind) => ctx.created.get(kind, name) === channel.id);
  if (!madeByCard) return placeTarget("post", channel);
  return { kind: channel.isThread() ? "thread" : "channel", id: channel.id, label: label(`#${channel.name}`, 60), channelId: channel.id };
}

/** threads have their own send permission, and a locked one is for those who manage threads */
function inPlace(channel: GuildBasedChannel, perms: readonly PermissionKey[]): PermissionKey[] {
  const there = perms.map((perm) => (perm === "SendMessages" && channel.isThread() ? "SendMessagesInThreads" : perm));
  return channel.isThread() && channel.locked ? [...there, "ManageThreads"] : there;
}

async function postPlace(ctx: ToolContext, ref: string, perms: readonly PermissionKey[], botOnly: readonly PermissionKey[] = []): Promise<Place> {
  let channel: GuildBasedChannel;
  try {
    channel = await resolveChannel(ctx, ref, { kinds: POST_KINDS });
  } catch (err) {
    const pending = err instanceof ToolRefusal && err.code === "not_found" ? pendingPlace(ctx, ref) : null;
    if (pending) return pending;
    throw err;
  }
  await requireChannelPerms(ctx, channel, inPlace(channel, perms));
  if (botOnly.length) await requireChannelPerms(ctx, channel, botOnly, "bot");
  return { channel: channel as TextChannelLike, target: placedAt(ctx, ref, channel), where: `<#${channel.id}>` };
}

// ───────────────────────────────────────────────────────────── the asker's images

function ownImages(ctx: ToolContext): AttachmentRef[] {
  return ctx.attachments.filter((a) => a.authorId === ctx.asker.userId && (a.contentType ?? "image/").toLowerCase().startsWith("image/")).slice(0, MAX_FILES);
}

// ───────────────────────────────────────────────────────────── posting

/** what the text says it pings, and who it really reaches */
function pingNotes(ctx: ToolContext, channel: GuildBasedChannel, text: string): { warnings: string[]; notes: string[] } {
  const allowed = mentionsFor(ctx, channel, text);
  const warnings: string[] = [];
  const notes: string[] = [];
  const zaruPingsAll = channel.permissionsFor(ctx.me)?.has(P.MentionEveryone) ?? false;
  if (/@(everyone|here)\b/.test(text)) {
    if (!allowed.parse?.includes("everyone")) notes.push("It won't ping @everyone or @here: you need Mention Everyone in that channel for that.");
    else if (!zaruPingsAll) notes.push("It won't ping @everyone or @here: ZARU is missing Mention Everyone in that channel.");
    else warnings.push("This pings @everyone or @here.");
  }
  for (const id of new Set([...text.matchAll(/<@&(\d{17,20})>/g)].map((m) => m[1]!))) {
    const role = ctx.guild.roles.cache.get(id);
    if (!role || role.id === ctx.guild.id) continue;
    if (!canPingRole(ctx, role, channel)) notes.push(`It won't ping <@&${id}>: you couldn't ping that role by hand there.`);
    else if (!role.mentionable && !zaruPingsAll) notes.push(`It won't ping <@&${id}>: the role isn't mentionable and ZARU is missing Mention Everyone there.`);
    else warnings.push(`This pings <@&${id}>.`);
  }
  return { warnings, notes };
}

/** the same for a channel that isn't there yet: only what counts on the whole server is known, so it says what may happen */
function pendingPings(ctx: ToolContext, text: string): string[] {
  const everywhere = ctx.member.id === ctx.guild.ownerId || ctx.member.permissions.has(P.MentionEveryone);
  const roles = [...new Set([...text.matchAll(/<@&(\d{17,20})>/g)].map((m) => m[1]!))].filter((id) => {
    const role = ctx.guild.roles.cache.get(id);
    return !!role && role.id !== ctx.guild.id && (role.mentionable || everywhere);
  });
  return [...(everywhere && /@(everyone|here)\b/.test(text) ? ["This may ping @everyone or @here."] : []), ...roles.map((id) => `This may ping <@&${id}>.`)];
}

/** others' links reach Claude broken (example[.]org), so words of theirs that are posted again would carry a dead link */
const brokenLink = (text: string): string[] => (text.includes("[.]") ? ["A link in this text is written broken ([.]), so nobody can open it. Paste the link yourself if it should work."] : []);

type Post = { tool: string; what: string; channelId: string | null; body: Omit<MessageCreateOptions, "allowedMentions">; text: string; fidelity: "full" | "partial"; notes?: readonly string[] };

/** sends one message as ZARU and returns the outcome every posting tool shares: the link, the created id and the Undo */
async function sendPost(ctx: ToolContext, post: Post): Promise<ToolOutcome> {
  if (!post.channelId) throw new ToolRefusal("not_found", "The channel for this wasn't created, so there's nowhere to post it.");
  const channel = await boundTextChannel(ctx, post.channelId);
  const sent = await channel.send({ ...post.body, allowedMentions: mentionsFor(ctx, channel as GuildBasedChannel, post.text) });
  const url = `https://discord.com/channels/${ctx.guild.id}/${channel.id}/${sent.id}`;
  return {
    ok: true,
    summary: [`${post.what} in <#${channel.id}>: ${url}`, ...(post.notes ?? [])].join(" · "),
    data: { message_id: sent.id, channel_id: channel.id, link: url },
    sensitive: false,
    sourceChannelIds: [channel.id],
    created: [{ kind: "message", name: `message-${sent.id}`, id: sent.id }],
    undo: postUndo(ctx, post.tool, { channelId: channel.id, messageId: sent.id }, `delete the message ZARU posted in <#${channel.id}>`, post.fidelity),
  };
}

// ───────────────────────────────────────────────────────────── send_message

type SendMessageInput = { channel: string; text: string; reply_to: string; silent: boolean };
type SendMessagePlan = { channelId: string | null; text: string; replyTo: string | null; silent: boolean; images: string[] };

export const sendMessage: AgentTool<SendMessageInput, SendMessagePlan> = {
  name: "send_message",
  group: "messages",
  description:
    "Post a message as ZARU with exactly the text the asker wants, optionally as a reply to a message. It only pings people and roles the asker could ping by hand; silent=true sends without notifications. The asker's attached images go with it.",
  inputSchema: toolSchema({
    channel: channelProp,
    text: p.str("The exact text to post, up to 2000 characters. Empty only when the asker attached an image to post"),
    reply_to: p.str("The message to reply to, in the same channel: a link, an id, or last for the newest message by a person there. Empty for a normal message"),
    silent: p.bool("true to send without a notification, false normally"),
  }),
  input: z.object({ channel: z.string().max(200), text: z.string().max(MAX_TEXT, "at most 2000 characters"), reply_to: z.string().max(200), silent: z.boolean() }).strict(),
  strict: true,
  modes: ["agent"],
  minRank: "mod",
  askerPerms: [],
  botPerms: [],
  risk: "low",
  commands: [],
  targetRule: "none",
  status: () => "Posting a message",
  async prepare(input, ctx) {
    const images: string[] = [];
    const own = ownImages(ctx);
    if (own.reduce((sum, image) => sum + image.size, 0) > MAX_POST_BYTES) throw new ToolRefusal("invalid", "Those pictures are over 24 MB together, more than Discord takes in one message.");
    for (const image of own) images.push(String((await assetFromTurn(ctx, image.url, MAX_POST_IMAGE_BYTES)).attachment));
    if (!input.text.trim() && !images.length) throw new ToolRefusal("invalid", "There's nothing to post: give the text, or attach an image.");
    const text = input.text.trim() ? checkPostText(ctx, input.text) : "";
    const place = await postPlace(ctx, input.channel, images.length ? ["SendMessages", "AttachFiles"] : ["SendMessages"]);
    let replyTo: string | null = null;
    if (input.reply_to.trim()) {
      if (!place.channel) throw new ToolRefusal("invalid", "That channel doesn't exist yet, so there's nothing in it to reply to.");
      const message = await resolveMessage(ctx, input.reply_to, { channel: place.channel, last: "human" });
      if (message.channelId !== place.channel.id) throw new ToolRefusal("invalid", `That message is in <#${message.channelId}>; a reply has to be in the same channel.`);
      replyTo = message.id;
      await requireChannelPerms(ctx, place.channel, ["ReadMessageHistory"]);
    }
    // who it won't ping matters as much to the person approving it as who it will
    const { warnings, notes } = place.channel ? pingNotes(ctx, place.channel, text) : { warnings: pendingPings(ctx, text), notes: [] };
    const extras = [
      images.length ? `with ${plural(images.length, "image")}` : "",
      input.silent ? "silently" : "",
      replyTo && place.channel ? `as a reply to ${linkTo(ctx, place.channel.id, replyTo)}` : "",
    ].filter(Boolean);
    // which message it answers is part of what is approved, so it is in the target the check before it runs compares
    const target = replyTo && place.target.kind === "message" ? { ...place.target, id: `${place.target.id}:reply:${replyTo}` } : place.target;
    return {
      input: { channelId: place.channel?.id ?? null, text, replyTo, silent: input.silent, images },
      summary: `post a message in ${place.where}${extras.length ? ` ${extras.join(", ")}` : ""}`,
      risk: "low",
      targets: [target],
      text,
      warnings: [...warnings, ...notes, ...brokenLink(text)],
      effect: stepEffect({}),
    };
  },
  async execute({ input }, ctx) {
    const channel = input.channelId ? await boundTextChannel(ctx, input.channelId) : null;
    return sendPost(ctx, {
      tool: "send_message",
      what: input.replyTo ? "replied" : "posted a message",
      channelId: input.channelId,
      text: input.text,
      fidelity: "partial",
      notes: channel ? pingNotes(ctx, channel as GuildBasedChannel, input.text).notes : [],
      body: {
        ...(input.text ? { content: input.text } : {}),
        ...(input.images.length ? { files: input.images.map((attachment, i) => ({ attachment, name: imageName(attachment, i) })) } : {}),
        ...(input.replyTo ? { reply: { messageReference: input.replyTo } } : {}),
        ...(input.silent ? { flags: MessageFlags.SuppressNotifications } : {}),
      },
    });
  },
  prepareUndo: preparePostUndo,
  undo: runPostUndo,
  redact: (plan) => ({ ...plan, images: plan.images.length }),
};

/** the file name inside an attachment link ("…/cat.png?ex=…"), or a plain one */
function imageName(url: string, index: number): string {
  try {
    const name = decodeURIComponent(new URL(url).pathname.split("/").pop() ?? "").replace(/[^\w.-]+/g, "_").slice(-80);
    if (/\.\w{2,5}$/.test(name)) return name;
  } catch {
    // not a link: the plain name below
  }
  return `image-${index + 1}.png`;
}

// ───────────────────────────────────────────────────────────── send_embed

type SendEmbedInput = { channel: string; title: string; text: string; color: string; image_url: string; fields: string[] };
type EmbedField = { name: string; value: string };
type SendEmbedPlan = { channelId: string | null; title: string; text: string; color: string; image: string | null; file: string | null; fields: EmbedField[] };

function parseField(raw: string): EmbedField {
  const at = raw.indexOf(":");
  const name = at < 0 ? "" : raw.slice(0, at).trim();
  const value = at < 0 ? "" : raw.slice(at + 1).trim();
  if (!name || !value) throw new ToolRefusal("invalid", 'Write each field as "Name: value".');
  if (name.length > 256 || value.length > 1_024) throw new ToolRefusal("invalid", "A field's name is at most 256 characters and its value at most 1024.");
  return { name, value };
}

function hexColor(raw: string, fallback: string): string {
  const want = raw.trim();
  if (!want) return fallback;
  const hex = /^#?([0-9a-f]{6})$/i.exec(want)?.[1];
  if (!hex) throw new ToolRefusal("invalid", "Give the colour as a hex code like #ff5500.");
  return `#${hex.toUpperCase()}`;
}

/** the picture of an embed: the asker's own attachment (uploaded with the post), or an https link Discord loads itself */
async function embedImage(ctx: ToolContext, ref: string): Promise<{ image: string | null; file: string | null }> {
  const want = ref.trim();
  if (!want) return { image: null, file: null };
  const own = ctx.attachments.some((a) => a.authorId === ctx.asker.userId && a.url === want);
  if (own || !/^[a-z][a-z0-9+.-]*:/i.test(want)) {
    return { image: null, file: String((await assetFromTurn(ctx, want, MAX_POST_IMAGE_BYTES)).attachment) };
  }
  let url: URL | null = null;
  try {
    url = new URL(want);
  } catch {
    // refused below
  }
  if (!url || url.protocol !== "https:" || url.username || url.password) throw new ToolRefusal("invalid", "The image has to be a public https:// link, or a picture attached to your message.");
  return { image: url.toString(), file: null };
}

export const sendEmbed: AgentTool<SendEmbedInput, SendEmbedPlan> = {
  name: "send_embed",
  group: "messages",
  description: 'Post an embed: a card with a title, text, colour, image and fields ("Name: value" lines).',
  inputSchema: toolSchema({
    channel: channelProp,
    title: p.str("The heading, up to 256 characters; empty for none"),
    text: p.str("The main text, up to 4096 characters; empty for none"),
    color: p.str("A hex colour like #ff5500; empty for the server's own colour"),
    image_url: p.str("A public https link to a picture, or the name or number of the asker's attached image; empty for none"),
    fields: p.strs('Up to 25 extra lines, each written as "Name: value"; an empty list for none'),
  }),
  input: z
    .object({
      channel: z.string().max(200),
      title: z.string().max(256, "at most 256 characters"),
      text: z.string().max(4_096, "at most 4096 characters"),
      color: z.string().max(20),
      image_url: z.string().max(2_000),
      fields: z.array(z.string().max(1_300)).max(25, "at most 25 fields"),
    })
    .strict(),
  modes: ["agent"],
  minRank: "mod",
  askerPerms: [],
  botPerms: [],
  risk: "low",
  commands: [],
  targetRule: "none",
  status: () => "Posting an embed",
  async prepare(input, ctx) {
    const fields = input.fields.filter((f) => f.trim()).map(parseField);
    const title = input.title.trim();
    const text = input.text.trim();
    const { image, file } = await embedImage(ctx, input.image_url);
    if (!title && !text && !fields.length && !image && !file) throw new ToolRefusal("invalid", "There's nothing to post: give a title, some text, fields or an image.");
    const shown = [title, text, ...fields.map((f) => `${f.name}: ${f.value}`)].filter(Boolean).join("\n");
    // every part is checked, the picture's address included: Discord shows it to everyone who opens the channel
    if (shown || image) checkPostText(ctx, [shown, image ?? ""].filter(Boolean).join("\n"));
    const size = title.length + text.length + fields.reduce((sum, f) => sum + f.name.length + f.value.length, 0);
    if (size > MAX_EMBED) throw new ToolRefusal("invalid", `An embed holds at most ${MAX_EMBED} characters in all; this one has ${size}.`);
    const color = hexColor(input.color, ctx.settings.embedColor);
    const place = await postPlace(ctx, input.channel, file ? ["SendMessages", "EmbedLinks", "AttachFiles"] : ["SendMessages", "EmbedLinks"]);
    return {
      input: { channelId: place.channel?.id ?? null, title, text, color, image, file, fields },
      summary: `post an embed in ${place.where}${image || file ? " with an image" : ""}`,
      risk: "low",
      targets: [place.target],
      text: [shown, image ?? ""].filter(Boolean).join("\n"),
      warnings: brokenLink(shown),
      effect: stepEffect({}),
    };
  },
  async execute({ input }, ctx) {
    const embed = knoxEmbed(input.color);
    if (input.title) embed.setTitle(input.title);
    if (input.text) embed.setDescription(input.text);
    if (input.fields.length) embed.addFields(input.fields);
    const name = input.file ? imageName(input.file, 0) : null;
    if (input.image || name) embed.setImage(input.image ?? `attachment://${name}`);
    return sendPost(ctx, {
      tool: "send_embed",
      what: "posted an embed",
      channelId: input.channelId,
      // nothing inside an embed pings anyone
      text: "",
      fidelity: "partial",
      body: { embeds: [embed], ...(input.file && name ? { files: [{ attachment: input.file, name }] } : {}) },
    });
  },
  prepareUndo: preparePostUndo,
  undo: runPostUndo,
  redact: (plan) => ({ channelId: plan.channelId, title: plan.title, text: plan.text, fields: plan.fields.length }),
};

// ───────────────────────────────────────────────────────────── create_poll

type CreatePollInput = { channel: string; question: string; answers: string[]; hours: number; multi_select: boolean };
type CreatePollPlan = { channelId: string | null; question: string; answers: string[]; hours: number; multi: boolean };

export const createPoll: AgentTool<CreatePollInput, CreatePollPlan> = {
  name: "create_poll",
  group: "messages",
  description: "Post a native Discord poll: a question, 2-10 answers, how many hours it stays open (1-768), and whether people may pick several.",
  inputSchema: toolSchema({
    channel: channelProp,
    question: p.str("The question, up to 300 characters"),
    answers: p.strs("2 to 10 different answers, each up to 55 characters"),
    hours: p.int("How many hours it stays open: 1 to 768 (32 days). 24 if the asker gave no length"),
    multi_select: p.bool("true when people may pick several answers, false for one"),
  }),
  input: z
    .object({
      channel: z.string().max(200),
      question: z.string().trim().min(1, "ask something").max(300, "at most 300 characters"),
      answers: z.array(z.string().trim().min(1, "an answer is empty").max(55, "at most 55 characters each")).min(2, "at least 2 answers").max(10, "at most 10 answers"),
      hours: z.number().int().min(1, "at least 1 hour").max(768, "at most 768 hours (32 days)"),
      multi_select: z.boolean(),
    })
    .strict(),
  modes: ["agent"],
  minRank: "mod",
  askerPerms: [],
  botPerms: [],
  risk: "low",
  commands: [],
  targetRule: "none",
  status: () => "Posting a poll",
  async prepare(input, ctx) {
    if (new Set(input.answers.map((a) => a.toLowerCase())).size !== input.answers.length) throw new ToolRefusal("invalid", "Two of the answers are the same.");
    const text = [input.question, ...input.answers.map((a, i) => `${i + 1}. ${a}`)].join("\n");
    checkPostText(ctx, text);
    const place = await postPlace(ctx, input.channel, ["SendMessages", "SendPolls"]);
    return {
      input: { channelId: place.channel?.id ?? null, question: input.question, answers: input.answers, hours: input.hours, multi: input.multi_select },
      summary: `post a poll in ${place.where} with ${plural(input.answers.length, "answer")}, open for ${input.hours} h${input.multi_select ? ", several choices allowed" : ""}`,
      risk: "low",
      targets: [place.target],
      text,
      effect: stepEffect({}),
    };
  },
  execute({ input }, ctx) {
    return sendPost(ctx, {
      tool: "create_poll",
      what: `posted a poll (${plural(input.answers.length, "answer")}, ${input.hours} h${input.multi ? ", several choices allowed" : ""})`,
      channelId: input.channelId,
      text: "",
      fidelity: "partial",
      body: {
        poll: { question: { text: input.question }, answers: input.answers.map((text) => ({ text })), duration: input.hours, allowMultiselect: input.multi, layoutType: PollLayoutType.Default },
      },
    });
  },
  prepareUndo: preparePostUndo,
  undo: runPostUndo,
};
