// What the content tools share (design.md §2.5, §2.6): target ids that lock and drift-check the right thing, the
// server-permission check for tools whose permission depends on the action, the legacy bridge call, stored texts that
// must never ping, reading undo data back, and undoing a post by deleting it.
import { createHash } from "node:crypto";
import { PermissionFlagsBits, type GuildBasedChannel, type GuildTextBasedChannel, type Message } from "discord.js";
import type { z } from "zod";
import type { GuildSettings } from "@knox/config";
import type { ModuleId } from "@knox/shared";
import { persistGuildSettings } from "../../../../config/save-settings.js";
import type { Action, ActionArgs, ActionType } from "../../../assistant/actions.js";
import { runLegacyAction } from "../../../assistant/execute.js";
import { STEP_REASON_MAX } from "../../audit.js";
import { ToolRefusal } from "../../errors.js";
import { checkPostText, missingPermsLine, requireChannelPerms } from "../../gate.js";
import { logChannelReached, stepEffect } from "../../policy.js";
import { discordCode, resolveChannel, targetOf, type ChannelKind } from "../../resolve.js";
import { cleanText, cut, label, quoted } from "../../sanitize.js";
import type { CreatedKind, JsonObject, JsonValue, PermissionKey, Prepared, TargetRef, ToolContext, ToolOutcome, UndoPlan } from "../../types.js";
import { requireNoNewerAction } from "../../undo-kit.js";

export const P = PermissionFlagsBits;

// ───────────────────────────────────────────────────────────── targets

/** one of the server's or ZARU's settings: the id carries the server, so two servers never wait on each other's lock */
export function settingTarget(ctx: ToolContext, key: string, name: string): TargetRef {
  return { kind: "setting", id: `${ctx.guild.id}:${key}`, label: label(name, 60) };
}

/** something ZARU stores for this server: a tag, a scheduled post, a feed */
export function rowTarget(ctx: ToolContext, key: string, name: string, channelId?: string): TargetRef {
  return { kind: "zaru_row", id: `${ctx.guild.id}:${key}`, label: label(name, 60), ...(channelId ? { channelId } : {}) };
}

/**
 * Where a new post goes. It is not the channel itself: posting changes nothing about the channel, so it must not
 * stand in the way of undoing an earlier change to it, nor wait behind a long job in it.
 */
export function placeTarget(what: string, channel: GuildBasedChannel): TargetRef {
  return { kind: "message", id: `${what}:${channel.id}`, label: label(`#${channel.name}`, 60), channelId: channel.id };
}

/** a short, stable stand-in for a text inside an id */
export function shortHash(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 16);
}

/** a raw id the model wrote must be one this turn saw in a trusted place (the rule core's resolvers apply) */
export function requireSeenId(ctx: ToolContext, id: string): void {
  if (ctx.seenIds && !ctx.seenIds.has(id)) throw new ToolRefusal("not_found", "I haven't seen that id in a lookup result yet. Look it up first (member_info, channel_info, role_info or read_messages), then call this again.");
}

// ───────────────────────────────────────────────────────────── permissions and channels

/** server-wide permissions that depend on the action, checked like the gate's own (owner and Administrator pass) */
export function requireServerPerms(ctx: ToolContext, perms: readonly PermissionKey[], who: "both" | "asker" | "bot" = "both"): void {
  if (who !== "bot" && ctx.member.id !== ctx.guild.ownerId) {
    const missing = ctx.member.permissions.missing([...perms]) as PermissionKey[];
    if (missing.length) throw new ToolRefusal("asker_permission", missingPermsLine("asker", missing, "server"));
  }
  if (who !== "asker") {
    const missing = ctx.me.permissions.missing([...perms]) as PermissionKey[];
    if (missing.length) throw new ToolRefusal("bot_permission", missingPermsLine("bot", missing, "server"));
  }
}

/** the channels ZARU's own features post in */
export const TEXT_KINDS: readonly ChannelKind[] = ["text", "announcement"];
/** anywhere a person can write */
export const POST_KINDS: readonly ChannelKind[] = ["text", "announcement", "voice", "stage", "thread"];

export type TextChannelLike = GuildTextBasedChannel & GuildBasedChannel;

/** a text or announcement channel where the asker holds `asker` and ZARU holds `bot` */
export async function textPlace(ctx: ToolContext, ref: string, asker: readonly PermissionKey[], bot: readonly PermissionKey[]): Promise<TextChannelLike> {
  const channel = await resolveChannel(ctx, ref, { kinds: TEXT_KINDS });
  await requireChannelPerms(ctx, channel, asker, "asker");
  await requireChannelPerms(ctx, channel, bot, "bot");
  return channel as TextChannelLike;
}

/** a channel or thread of this server by the id prepare() bound */
export async function boundChannel(ctx: ToolContext, channelId: string): Promise<GuildBasedChannel> {
  const channel = ctx.guild.channels.cache.get(channelId) ?? (await ctx.guild.channels.fetch(channelId).catch(() => null));
  if (!channel || channel.guild.id !== ctx.guild.id) throw new ToolRefusal("not_found", "That channel isn't there any more.");
  return channel;
}

/** the same, for a channel ZARU writes in */
export async function boundTextChannel(ctx: ToolContext, channelId: string): Promise<GuildTextBasedChannel> {
  const channel = await boundChannel(ctx, channelId);
  if (!channel.isTextBased()) throw new ToolRefusal("not_found", "That channel isn't there any more.");
  return channel;
}

/** a message by its bound id; "gone" is the refusal when Discord says it no longer exists */
export async function boundMessage(ctx: ToolContext, channelId: string, messageId: string, gone = "That message isn't there any more."): Promise<Message> {
  const channel = await boundTextChannel(ctx, channelId);
  try {
    return await channel.messages.fetch({ message: messageId, force: true });
  } catch (err) {
    if (discordCode(err) === 10008) throw new ToolRefusal("drift", gone);
    throw new ToolRefusal("not_found", "I couldn't fetch that message right now; try again in a moment.");
  }
}

// ───────────────────────────────────────────────────────────── texts

const MASS_PING = /@\s*(?:everyone|here)\b/i;
const ROLE_PING = /<@&\d+>/;
const ANY_MENTION = /<@!?\d+>/;
/** a placeholder right behind an @ is filled in later, when nobody looks at it any more */
const FILLED_PING = /@[!&]?\{/;

/**
 * A text ZARU posts again later, on its own: checked like any post, and it may not ping @everyone, @here or a role
 * (design.md §2.5). `rendered` is the text with its placeholders filled in, since one could complete a ping.
 */
export function checkStoredText(ctx: ToolContext, text: string, opts: { slash: string; rendered?: string; noPeople?: boolean }): string {
  const clean = checkPostText(ctx, text);
  for (const said of [clean, opts.rendered ?? ""].map((t) => cleanText(t, 4_000))) {
    if (MASS_PING.test(said) || ROLE_PING.test(said)) {
      throw new ToolRefusal("blocked_text", `ZARU posts that again later on its own, so through me it can't ping @everyone, @here or a role. ${opts.slash} can.`);
    }
    if (opts.noPeople && (ANY_MENTION.test(said) || FILLED_PING.test(said))) {
      throw new ToolRefusal("blocked_text", `Posts made this way never ping anyone, so leave the mention out. ${opts.slash} can.`);
    }
  }
  return clean;
}

/** a date and time with its offset; the model is told to always give one */
export function parseWhen(raw: string, what: string): Date {
  const text = raw.trim();
  const at = new Date(text);
  if (!text || Number.isNaN(at.getTime())) throw new ToolRefusal("invalid", `Give the ${what} as a date and time, like 2026-08-14T18:00:00+02:00.`);
  if (!/(?:z|[+-]\d{2}:?\d{2})$/i.test(text)) throw new ToolRefusal("invalid", `Give the ${what} with its UTC offset, like 2026-08-14T18:00:00+02:00.`);
  return at;
}

export function stamp(at: Date | number, style: "f" | "F" | "R" | "t" = "f"): string {
  return `<t:${Math.floor((typeof at === "number" ? at : at.getTime()) / 1000)}:${style}>`;
}

/** the link to a message in this server, for the lines that say which one a step is about */
export function linkTo(ctx: ToolContext, channelId: string, messageId: string): string {
  return `https://discord.com/channels/${ctx.guild.id}/${channelId}/${messageId}`;
}

/** where a picture's link leads, for the person approving it: the host and the path, not the long rest behind the "?" */
export function shownLink(link: string): string {
  const url = new URL(link);
  return quoted(`${url.host}${url.pathname}`, 120);
}

export function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

/** ZARU runs none of a module's features while the module is off, so a new one would sit there silently */
export function moduleOffWarning(ctx: ToolContext, module: ModuleId): string[] {
  return ctx.settings.moduleFlags[module] ? [] : [`The ${module} module is off here, so this does nothing until it is switched on.`];
}

/** the outcome's version of the same warning, for the model to pass on */
export function warned(summary: string, warnings: readonly string[]): string {
  return warnings.length ? `${summary}. ${warnings.join(" ")}` : summary;
}

// ───────────────────────────────────────────────────────────── running

/** one planner action through the legacy bridge, as the person whose authority this call uses */
export function legacy(ctx: ToolContext, type: ActionType, args: ActionArgs, opts: { reason?: string; attachments?: string[] } = {}) {
  const action: Action = { type, args };
  return runLegacyAction(ctx.client, ctx.guild, ctx.member, ctx.channel, action, {
    tag: ctx.auditReason,
    ...(opts.reason ? { reason: cut(opts.reason, STEP_REASON_MAX) } : {}),
    askedAt: ctx.askedAt,
    signal: ctx.signal,
    attachments: opts.attachments,
  });
}

/** what the legacy call made of this kind; a missing id means it can't be undone */
export function createdIdOf(created: ReadonlyArray<{ kind: CreatedKind; id: string }>, kind: CreatedKind): string | null {
  return created.find((c) => c.kind === kind)?.id ?? null;
}

// ───────────────────────────────────────────────────────────── undo

/** undo data comes back from the ledger as plain JSON: anything that doesn't fit the tool's own shape is refused */
export function readUndo<T>(schema: z.ZodType<T, z.ZodTypeDef, unknown>, data: unknown): T {
  const parsed = schema.safeParse(data);
  if (!parsed.success) throw new ToolRefusal("drift", "I can't read what that step changed, so I won't undo it.");
  return parsed.data;
}

/** refuses when a newer action or case touched these since the action being undone (nothing to compare outside an undo) */
export async function requireLatest(ctx: ToolContext, ids: readonly string[]): Promise<void> {
  if (ctx.undoOf === null) return;
  const action = await ctx.store.actions.get(ctx.guild.id, ctx.undoOf).catch(() => null);
  if (!action) throw new ToolRefusal("drift", "I can't find the action this would undo right now; try again in a moment.");
  await requireNoNewerAction(ctx, { id: action.id, createdAt: action.createdAt }, ids);
}

/** changed since ZARU did it: the words every drift refusal starts with */
export function driftSince(why: string): ToolRefusal {
  return new ToolRefusal("drift", `Changed since: ${why}.`);
}

/** the effect of putting back what ZARU itself changed: one recorded state of one thing (design.md §2.0) */
export const RESTORES = () => stepEffect({ restores: true });

// a post ZARU made is undone by deleting it

export type PostUndo = { channelId: string; messageId: string };

/** the Undo of a post, or nothing where ZARU logs (a thread of a log channel included): the AI never deletes there */
export function postUndo(ctx: ToolContext, tool: string, sent: PostUndo, summary: string, fidelity: "full" | "partial"): UndoPlan | undefined {
  const channel = ctx.guild.channels.cache.get(sent.channelId);
  if (!channel || logChannelReached(channel, ctx.settings)) return undefined;
  return { tool, data: { channelId: sent.channelId, messageId: sent.messageId }, summary, fidelity };
}

/** prepareUndo for a tool whose step is one post: the message must still be ZARU's, there, and untouched since */
export async function preparePostUndo(data: JsonValue, ctx: ToolContext): Promise<Prepared> {
  const { channelId, messageId } = (data ?? {}) as Partial<PostUndo>;
  if (typeof channelId !== "string" || typeof messageId !== "string") throw new ToolRefusal("drift", "I can't read what that step posted, so I won't undo it.");
  const channel = await boundChannel(ctx, channelId);
  if (logChannelReached(channel, ctx.settings)) throw new ToolRefusal("protected", "That's in one of ZARU's log channels now, where the AI never deletes anything.");
  await requireChannelPerms(ctx, channel, ["ViewChannel"], "asker");
  const message = await boundMessage(ctx, channelId, messageId, "That message is already gone.");
  if (message.author.id !== ctx.me.id) throw new ToolRefusal("drift", "That message isn't ZARU's.");
  await requireLatest(ctx, [messageId]);
  const input: PostUndo = { channelId, messageId };
  return { input: input as unknown as JsonObject, summary: `delete the message ZARU posted in <#${channelId}>`, risk: "low", targets: [targetOf(message)], velocity: [{ kind: "messages", established: 1, fresh: 0 }], effect: RESTORES() };
}

export async function runPostUndo(prepared: Prepared, ctx: ToolContext): Promise<ToolOutcome> {
  const { channelId, messageId } = prepared.input as PostUndo;
  const channel = await boundTextChannel(ctx, channelId);
  await channel.messages.delete(messageId);
  return { ok: true, summary: `deleted the message ZARU posted in <#${channelId}>`, sensitive: false, sourceChannelIds: [channelId] };
}

// ───────────────────────────────────────────────────────────── ZARU's settings

/** the settings as they are now, changed by `change` and saved; other fields someone saved meanwhile stay */
export async function saveSettings(ctx: ToolContext, change: (live: GuildSettings) => GuildSettings): Promise<void> {
  const live = (await ctx.client.guildConfig.get(ctx.guild.id)).settings;
  await persistGuildSettings(ctx.client, ctx.guild.id, change(live));
}
