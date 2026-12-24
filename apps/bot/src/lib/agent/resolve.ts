// Turning what the model wrote into real members, users, roles, channels and messages of THIS guild (design.md §1.2
// check 8-9, §4.1). Writes match exactly and return candidates when a name fits several things; every id resolves
// inside ctx.guild; a raw id, mention or message link must be one the turn saw in a trusted place; a user counts as a
// non-member only when Discord answers 10007; places the asker (or ZARU) can't see read as not found.
import {
  ChannelType,
  GuildMember,
  Message,
  PermissionFlagsBits,
  Role,
  type Embed,
  type GuildBasedChannel,
  type GuildTextBasedChannel,
} from "discord.js";
import { RANK_ORDER } from "@knox/shared";
import type { KnoxClient } from "../../client.js";
import { AGENT_PREFIX } from "../assistant/actions.js";
import { aiReadSlot } from "./batch.js";
import { ToolRefusal, type Candidate } from "./errors.js";
import { NO_SUCH_CHANNEL, agentRankOf, contextConfig, memberCanView } from "./gate.js";
import { zaruLogChannelIds } from "./policy.js";
import { cleanText, label, skeleton } from "./sanitize.js";
import type { CreatedKind, TargetKind, TargetRef, ToolContext } from "./types.js";

const P = PermissionFlagsBits;
const SNOWFLAKE = /^\d{17,20}$/;
const USER_MENTION = /^<@!?(\d{17,20})>$/;
const ROLE_MENTION = /^<@&(\d{17,20})>$/;
const CHANNEL_MENTION = /^<#(\d{17,20})>$/;
const LINK = /^<?https?:\/\/(?:(?:ptb|canary)\.)?discord(?:app)?\.com\/channels\/(\d{17,20}|@me)\/(\d{17,20})(?:\/(\d{17,20}))?\/?>?$/i;
const DISCORD_EPOCH = 1420070400000n;
const MAX_CANDIDATES = 5;
const MEMBER_SEARCH_LIMIT = 100;
/** up to 10,000 members are looked through before a name counts as one person's; ZARU keeps them, so it is asked once */
const MEMBER_PAGE = 1_000;
const MEMBER_PAGES = 10;

export const AI_BUTTON_PREFIX = "knox:ai:" as const;

export type ChannelKind = "text" | "voice" | "category" | "announcement" | "forum" | "stage" | "media" | "thread";

const NOT_SEEN = "I haven't seen that id in this conversation; look them up by name first.";

/** lesson 12: a raw id, mention or link must have appeared in a trusted place this turn (null = Approve, Undo, jobs) */
function requireSeen(ctx: ToolContext, ...ids: string[]): void {
  if (!ctx.seenIds) return;
  if (ids.some((id) => !ctx.seenIds!.has(id))) throw new ToolRefusal("not_found", NOT_SEEN);
}

/** a name as people type it: cleaned, one line, case ignored */
function fold(name: string): string {
  return cleanText(name, 200).replace(/\s+/g, " ").trim().toLowerCase();
}

/** blanks that aren't spaces, and marks drawn over a Latin letter; the marks of other scripts are part of their words */
const UNSEEN = /[\u0300-\u036F\u17B4\u17B5\u180B-\u180F\u2800]/g;

/**
 * The key two names are compared by. Names that read the same get the same key (look-alike letters, accents, blanks, a
 * leading @ or #), so one that imitates another makes the name ambiguous instead of being taken for it
 */
function nameKey(name: string): string {
  return skeleton(fold(name).replace(UNSEEN, "").trim().replace(/^[@#]+/, "").trim());
}

/** the Discord error code of a REST failure, if any */
export function discordCode(err: unknown): number | null {
  if (err && typeof err === "object" && "code" in err) {
    const code = Number((err as { code: unknown }).code);
    return Number.isFinite(code) ? code : null;
  }
  return null;
}

/** the smallest message id of the millisecond `ms`: fetching before it returns only what was posted earlier */
function snowflakeAt(ms: number): string {
  const delta = BigInt(Math.max(0, Math.floor(ms))) - DISCORD_EPOCH;
  return (delta > 0n ? delta << 22n : 0n).toString();
}

// ───────────────────────────────────────────────────────────── things this turn or plan creates

/** one name however it is typed: "#New Room", "new room" and "new-room" are the same channel */
export function createdNameKey(kind: CreatedKind, name: string): string {
  return `${kind}:${fold(name).replace(/^[#@]+/, "").replace(/[\s_-]+/g, "-")}`;
}

const PENDING = "pending:";
const CREATED_KINDS: readonly CreatedKind[] = ["channel", "category", "role", "thread", "message", "emoji", "sticker", "invite", "webhook", "event", "automod_rule"];

/** the target of a queued step that acts on something an earlier queued step will create; at Approve it matches the real id */
export function pendingTarget(kind: CreatedKind & TargetKind, name: string): TargetRef {
  return { kind, id: `${PENDING}${createdNameKey(kind, name)}`, label: label(name, 60) };
}

/** the kind and name inside a pendingTarget id, or null for a real id */
export function parsePendingTargetId(id: string): { kind: CreatedKind; name: string } | null {
  if (!id.startsWith(PENDING)) return null;
  const rest = id.slice(PENDING.length);
  const at = rest.indexOf(":");
  const kind = CREATED_KINDS.find((k) => k === rest.slice(0, at));
  return at > 0 && kind ? { kind, name: rest.slice(at + 1) } : null;
}

/** a name this turn or plan created → its id; one that only exists after Approve is refused with the reason */
function createdId(ctx: ToolContext, kinds: readonly CreatedKind[], name: string): string | null {
  for (const kind of kinds) {
    const made = ctx.created.get(kind, name);
    if (made === "pending") throw new ToolRefusal("not_found", `That ${kind} doesn't exist yet: an earlier step on the card creates it. Ask for this once the card has run.`);
    if (made) return made;
  }
  return null;
}

// ───────────────────────────────────────────────────────────── kinds and visibility

export function channelKind(channel: GuildBasedChannel): ChannelKind | "other" {
  switch (channel.type) {
    case ChannelType.GuildText:
      return "text";
    case ChannelType.GuildVoice:
      return "voice";
    case ChannelType.GuildCategory:
      return "category";
    case ChannelType.GuildAnnouncement:
      return "announcement";
    case ChannelType.GuildForum:
      return "forum";
    case ChannelType.GuildStageVoice:
      return "stage";
    case ChannelType.GuildMedia:
      return "media";
    case ChannelType.PublicThread:
    case ChannelType.PrivateThread:
    case ChannelType.AnnouncementThread:
      return "thread";
    default:
      return "other";
  }
}

/** View Channel by discord.js's math; a private thread also needs thread membership or Manage Threads in its parent; ZARU must see it too */
export async function canView(member: GuildMember, channel: GuildBasedChannel): Promise<boolean> {
  if (channel.guild.id !== member.guild.id) return false;
  const me = channel.guild.members.me;
  if (!me) return false;
  const [theirs, ours] = await Promise.all([memberCanView(member, channel), me.id === member.id ? Promise.resolve(true) : memberCanView(me, channel)]);
  return theirs && ours;
}

/** canView plus Read Message History, and Connect in a voice or stage channel (for both) */
export async function canRead(member: GuildMember, channel: GuildBasedChannel): Promise<boolean> {
  if (!(await canView(member, channel))) return false;
  const needs = channel.isVoiceBased() ? P.ReadMessageHistory | P.Connect : P.ReadMessageHistory;
  return [member, channel.guild.members.me!].every((who) => !!channel.permissionsFor(who)?.has(needs));
}

/** a quick, synchronous version for name lookups (no thread-member fetch): never lists a place the person can't open */
function quickView(member: GuildMember, channel: GuildBasedChannel): boolean {
  const perms = channel.permissionsFor(member);
  if (!perms?.has(P.ViewChannel)) return false;
  if (channel.type !== ChannelType.PrivateThread) return true;
  return perms.has(P.ManageThreads) || channel.members.cache.has(member.id);
}

/** every channel and cached thread the actor (and ZARU) can view, in the server's order */
export async function visibleChannels(ctx: ToolContext): Promise<GuildBasedChannel[]> {
  const all = [...ctx.guild.channels.cache.values()];
  const seen = await Promise.all(all.map((channel) => canView(ctx.member, channel)));
  const parentOrder = (c: GuildBasedChannel) => {
    const parent = c.isThread() ? c.parent : c.parent ?? null;
    return parent && "position" in parent ? parent.position : -1;
  };
  return all
    .filter((_, i) => seen[i])
    .sort((a, b) => parentOrder(a) - parentOrder(b) || ("position" in a ? a.position : 0) - ("position" in b ? b.position : 0) || (a.id < b.id ? -1 : 1));
}

// ───────────────────────────────────────────────────────────── members and users

function memberNames(member: GuildMember): string[] {
  return [member.user.username, member.displayName, member.user.globalName ?? "", member.nickname ?? ""].map(nameKey).filter(Boolean);
}

function memberCandidates(members: GuildMember[]): Candidate[] {
  return members.slice(0, MAX_CANDIDATES).map((m) => ({ id: m.id, label: label(`@${m.user.username}`, 40) }));
}

/** adds every member to the pool, page by page over REST; false when there are too many or Discord doesn't answer */
async function listEveryone(ctx: ToolContext, pool: Map<string, GuildMember>): Promise<boolean> {
  let after: string | undefined;
  for (let page = 0; page < MEMBER_PAGES; page++) {
    await aiReadSlot(ctx.signal);
    const members = await ctx.guild.members.list({ limit: MEMBER_PAGE, after }).catch(() => null);
    if (!members) return false;
    for (const member of members.values()) pool.set(member.id, member);
    if (members.size < MEMBER_PAGE) return true;
    after = [...members.keys()].reduce((a, b) => (BigInt(a) > BigInt(b) ? a : b));
  }
  return false;
}

/** a member of this guild: a mention, an id, @name, or the username / display name / global name; "" or "me" is the asker where self is allowed */
export async function resolveMember(ctx: ToolContext, ref: string, opts: { exact?: boolean; allowSelf?: boolean } = {}): Promise<GuildMember> {
  const exact = opts.exact ?? true;
  const raw = String(ref ?? "").trim();
  if (raw === "" || /^(me|myself)$/i.test(raw)) {
    if (opts.allowSelf) return ctx.member;
    if (raw === "") throw new ToolRefusal("invalid", "Say which member: a mention, an id or their exact name.");
    throw new ToolRefusal("self", "That can't be you here; name the member.");
  }
  const id = USER_MENTION.exec(raw)?.[1] ?? (SNOWFLAKE.test(raw) ? raw : null);
  if (id) {
    requireSeen(ctx, id);
    const member =
      ctx.guild.members.cache.get(id) ??
      (await ctx.guild.members.fetch(id).catch((err: unknown) => {
        if ([10007, 10013].includes(discordCode(err) ?? 0)) return null;
        throw new ToolRefusal("not_found", `I couldn't check <@${id}> with Discord right now; try again in a moment.`);
      }));
    if (!member || member.guild.id !== ctx.guild.id) throw new ToolRefusal("not_found", `<@${id}> isn't a member of this server.`);
    return member;
  }
  const typed = raw.replace(/^@/, "");
  const want = nameKey(typed);
  if (!want) throw new ToolRefusal("invalid", "Say which member: a mention, an id or their exact name.");
  const pool = new Map<string, GuildMember>(ctx.guild.members.cache);
  const namesakes = () => [...pool.values()].filter((m) => memberNames(m).includes(want));
  let complete = pool.size >= ctx.guild.memberCount;
  if (!complete) {
    // someone ZARU hasn't cached may have the same name (anyone can take another's name as a nickname), so Discord's
    // member search is always asked (REST: it never waits on the gateway's member-request limit)
    const found = await ctx.guild.members.search({ query: typed.slice(0, 32), limit: MEMBER_SEARCH_LIMIT }).catch(() => null);
    for (const member of found?.values() ?? []) pool.set(member.id, member);
    // the search only knows usernames and nicknames that start with these letters: for an exact name the list decides
    if (exact && namesakes().length < 2) complete = await listEveryone(ctx, pool);
  }
  const same = namesakes();
  if (same.length > 1) throw new ToolRefusal("ambiguous", `${same.length} members are called that; which one did you mean?`, memberCandidates(same));
  if (same.length === 1) {
    // no candidate is offered: the one ZARU knows of may be the wrong person
    if (exact && !complete) throw new ToolRefusal("ambiguous", "I couldn't check who else has that name; use a mention or an id.");
    return same[0]!;
  }
  if (!exact) {
    const partial = [...pool.values()].filter((m) => memberNames(m).some((name) => name.includes(want)));
    if (partial.length === 1) return partial[0]!;
    if (partial.length > 1) throw new ToolRefusal("ambiguous", `${partial.length} members have names like that; which one did you mean?`, memberCandidates(partial));
  }
  throw new ToolRefusal("not_found", "I can't find a member with that name; try their @username, an id or a mention.");
}

/** a member, or a non-member only when a forced fetch answers 10007 Unknown Member; any other error refuses */
export async function resolveUser(ctx: ToolContext, ref: string): Promise<{ id: string; member: GuildMember | null; label: string; createdAt: Date }> {
  const raw = String(ref ?? "").trim();
  const id = USER_MENTION.exec(raw)?.[1] ?? (SNOWFLAKE.test(raw) ? raw : null);
  if (!id) {
    const member = await resolveMember(ctx, raw, { exact: true });
    return { id: member.id, member, label: label(`@${member.user.username}`, 40), createdAt: member.user.createdAt };
  }
  requireSeen(ctx, id);
  try {
    const member = await ctx.guild.members.fetch({ user: id, force: true });
    return { id, member, label: label(`@${member.user.username}`, 40), createdAt: member.user.createdAt };
  } catch (err) {
    if (discordCode(err) !== 10007) {
      throw new ToolRefusal("not_found", `I couldn't check whether <@${id}> is on this server (Discord didn't answer clearly), so I won't act on them. Try again in a moment.`);
    }
  }
  try {
    const user = await ctx.client.users.fetch(id, { force: true });
    return { id, member: null, label: label(`@${user.username}`, 40), createdAt: user.createdAt };
  } catch (err) {
    if (discordCode(err) === 10013) throw new ToolRefusal("not_found", `There's no Discord account with the id ${id}.`);
    throw new ToolRefusal("not_found", `I couldn't look up the account ${id} right now; try again in a moment.`);
  }
}

// ───────────────────────────────────────────────────────────── roles

/** a role of this guild: <@&id>, an id, the exact name, or "everyone" where allowed */
export function resolveRole(ctx: ToolContext, ref: string, opts: { exact?: boolean; allowEveryone?: boolean } = {}): Role {
  const exact = opts.exact ?? true;
  const raw = String(ref ?? "").trim();
  if (!raw) throw new ToolRefusal("invalid", "Say which role: a mention, an id or its exact name.");
  const everyone = ctx.guild.roles.everyone;
  if (/^@?everyone$/i.test(raw) || raw === ctx.guild.id) {
    if (!opts.allowEveryone) throw new ToolRefusal("protected", "That's @everyone; name a real role.");
    return everyone;
  }
  const id = ROLE_MENTION.exec(raw)?.[1] ?? (SNOWFLAKE.test(raw) ? raw : null);
  if (id) {
    requireSeen(ctx, id);
    const role = ctx.guild.roles.cache.get(id);
    if (!role) throw new ToolRefusal("not_found", "That role isn't on this server.");
    return role;
  }
  const want = nameKey(raw);
  if (!want) throw new ToolRefusal("invalid", "Say which role: a mention, an id or its exact name.");
  const pool = [...ctx.guild.roles.cache.values()].filter((r) => r.id !== ctx.guild.id);
  const candidates = (roles: Role[]) => roles.slice(0, MAX_CANDIDATES).map((r) => ({ id: r.id, label: label(`@${r.name}`, 60), detail: `position ${r.position}` }));
  // the one an earlier step made counts too, under the name it was asked for with
  const made = createdId(ctx, ["role"], raw);
  const same = pool.filter((r) => r.id === made || nameKey(r.name) === want);
  if (same.length === 1) return same[0]!;
  if (same.length > 1) throw new ToolRefusal("ambiguous", `${same.length} roles are called that; which one did you mean?`, candidates(same));
  if (!exact) {
    const partial = pool.filter((r) => nameKey(r.name).includes(want));
    if (partial.length === 1) return partial[0]!;
    if (partial.length > 1) throw new ToolRefusal("ambiguous", `${partial.length} roles have names like that; which one did you mean?`, candidates(partial));
  }
  throw new ToolRefusal("not_found", "I can't find a role with that name.");
}

// ───────────────────────────────────────────────────────────── channels

/** the kinds of new channel a name can mean here */
function createdKindsOf(kinds: readonly ChannelKind[] | undefined): CreatedKind[] {
  if (!kinds) return ["channel", "category", "thread"];
  return [...new Set(kinds.map((kind): CreatedKind => (kind === "category" || kind === "thread" ? kind : "channel")))];
}

/** a channel or thread of this guild the actor and ZARU can view: <#id>, an id, a channel link, the exact name, or "" / "here" */
export async function resolveChannel(ctx: ToolContext, ref: string, opts: { kinds?: readonly ChannelKind[]; exact?: boolean } = {}): Promise<GuildBasedChannel> {
  const exact = opts.exact ?? true;
  const raw = String(ref ?? "").trim();
  let channel: GuildBasedChannel | null = null;
  if (raw === "" || /^(here|this|this channel)$/i.test(raw)) {
    channel = ctx.channel as GuildBasedChannel;
  } else if (/^everywhere$/i.test(raw)) {
    throw new ToolRefusal("invalid", "Name one channel; this can't be done everywhere at once.");
  } else {
    let id: string | null = null;
    const link = LINK.exec(raw);
    if (link) {
      if (link[1] !== ctx.guild.id) throw new ToolRefusal("not_found", "That link points to another server.");
      requireSeen(ctx, link[2]!);
      id = link[2]!;
    } else {
      id = CHANNEL_MENTION.exec(raw)?.[1] ?? (SNOWFLAKE.test(raw) ? raw : null);
      if (id) requireSeen(ctx, id);
    }
    if (id) {
      // fetched through this guild only: discord.js refuses a channel of another guild (GuildChannelUnowned)
      channel = ctx.guild.channels.cache.get(id) ?? (await ctx.guild.channels.fetch(id).catch(() => null));
      if (!channel) throw new ToolRefusal("not_found", NO_SUCH_CHANNEL);
    } else {
      const want = nameKey(raw);
      if (!want) throw new ToolRefusal("invalid", "Say which channel: a mention, an id, its name, or here.");
      const pool = [...ctx.guild.channels.cache.values()].filter(
        (c) => (!opts.kinds || opts.kinds.includes(channelKind(c) as ChannelKind)) && quickView(ctx.member, c) && quickView(ctx.me, c),
      );
      const candidates = (list: GuildBasedChannel[]) => list.slice(0, MAX_CANDIDATES).map((c) => ({ id: c.id, label: label(`#${c.name}`, 60), detail: channelKind(c) }));
      // the one an earlier step made counts too, under the name it was asked for with
      const made = createdId(ctx, createdKindsOf(opts.kinds), raw);
      const same = pool.filter((c) => c.id === made || nameKey(c.name) === want);
      if (same.length > 1) throw new ToolRefusal("ambiguous", `${same.length} channels are called that; which one did you mean?`, candidates(same));
      channel = same[0] ?? null;
      if (!channel && !exact) {
        const partial = pool.filter((c) => nameKey(c.name).includes(want));
        if (partial.length > 1) throw new ToolRefusal("ambiguous", `${partial.length} channels have names like that; which one did you mean?`, candidates(partial));
        channel = partial[0] ?? null;
      }
      if (!channel) throw new ToolRefusal("not_found", "I can't find a channel with that name.");
    }
  }
  if (channel.guild.id !== ctx.guild.id || !(await canView(ctx.member, channel))) throw new ToolRefusal("not_found", NO_SUCH_CHANNEL);
  if (opts.kinds && !opts.kinds.includes(channelKind(channel) as ChannelKind)) {
    throw new ToolRefusal("invalid", `<#${channel.id}> is a ${channelKind(channel)} channel; this needs ${opts.kinds.join(" or ")}.`);
  }
  return channel;
}

// ───────────────────────────────────────────────────────────── messages

/** the one answer for a message that doesn't exist or can't be read, so it never says which */
const NO_SUCH_MESSAGE = "I can't find that message (or you can't read that channel).";

function isPerson(message: Message): boolean {
  return !message.author.bot && !message.webhookId && !message.system;
}

/** a message link (this guild only), an id in the channel, or `last` (a person's newest, or with last:"zaru" ZARU's newest plain message; an empty ref means it too when opts.last is given); the actor must be able to read the channel */
export async function resolveMessage(ctx: ToolContext, ref: string, opts: { channel?: GuildTextBasedChannel; last?: "human" | "zaru" } = {}): Promise<Message> {
  const raw = String(ref ?? "").trim();
  let channel: GuildBasedChannel = (opts.channel ?? ctx.channel) as GuildBasedChannel;
  let messageId: string | null = null;
  const link = LINK.exec(raw);
  // anything else that isn't a link or an id is refused: "the one Bob posted" must never become the newest message
  const saysLast = /^(last|latest|newest)$/i.test(raw) || (raw === "" && opts.last !== undefined);
  const wantLast = saysLast ? (opts.last ?? "human") : null;
  if (link) {
    if (link[1] !== ctx.guild.id) throw new ToolRefusal("not_found", "That message link is from another server.");
    if (!link[3]) throw new ToolRefusal("invalid", "That's a channel link, not a message link.");
    requireSeen(ctx, link[2]!, link[3]);
    const found = ctx.guild.channels.cache.get(link[2]!) ?? (await ctx.guild.channels.fetch(link[2]!).catch(() => null));
    if (!found) throw new ToolRefusal("not_found", NO_SUCH_MESSAGE);
    channel = found;
    messageId = link[3];
  } else if (SNOWFLAKE.test(raw)) {
    requireSeen(ctx, raw);
    messageId = raw;
  } else if (!wantLast) {
    throw new ToolRefusal("invalid", "Give a message link, a message id, or say last.");
  }
  if (channel.guild.id !== ctx.guild.id || !channel.isTextBased() || !(await canRead(ctx.member, channel))) throw new ToolRefusal("not_found", NO_SUCH_MESSAGE);
  const text = channel as GuildTextBasedChannel;
  if (messageId) {
    const message = await text.messages.fetch(messageId).catch((err: unknown) => {
      if (discordCode(err) === 10008) return null;
      throw new ToolRefusal("not_found", "I couldn't fetch that message right now; try again in a moment.");
    });
    if (!message || message.guildId !== ctx.guild.id) throw new ToolRefusal("not_found", NO_SUCH_MESSAGE);
    return message;
  }
  // the newest before the request itself: never the instruction, never what people wrote while ZARU worked
  const recent = await text.messages.fetch({ limit: 50, before: snowflakeAt(ctx.askedAt) }).catch(() => null);
  const list = recent ? [...recent.values()].sort((a, b) => b.createdTimestamp - a.createdTimestamp) : [];
  const pick =
    wantLast === "zaru"
      ? list.find((m) => m.author.id === ctx.me.id && m.components.length === 0)
      : list.find((m) => isPerson(m) && m.author.id !== ctx.me.id);
  if (!pick) throw new ToolRefusal("not_found", wantLast === "zaru" ? "I have no recent plain message there." : "There's no recent message by a person there.");
  return pick;
}

// ───────────────────────────────────────────────────────────── ZARU's own posts

/** true for messages carrying a knox:agent: or knox:ai: button, so purges never delete approval cards */
export function isZaruCard(message: Message): boolean {
  for (const row of message.components ?? []) {
    const inner = (row as { components?: unknown[] }).components;
    if (!Array.isArray(inner)) continue;
    for (const component of inner) {
      const customId = (component as { customId?: unknown }).customId;
      if (typeof customId === "string" && (customId.startsWith(AGENT_PREFIX) || customId.startsWith(AI_BUTTON_PREFIX))) return true;
    }
  }
  return false;
}

/** one of ZARU's own case, mod-log or AI-log posts */
export function isCaseOrLogEmbed(embed: Embed): boolean {
  if (embed.fields.some((field) => field.name === "Case" || field.name === "Moderator")) return true;
  if (/\bcase #\d+/i.test(embed.footer?.text ?? "")) return true;
  return /^(ZARU AI|🛡️ Anti-nuke|⚠️ ZARU AI)/.test(embed.title ?? "");
}

/** why the AI may not edit or delete this ZARU message (cards, panels, log channels, cases), or null when an ai_action made it for someone of equal or lower rank */
export async function zaruPostRefusal(ctx: ToolContext, message: Message): Promise<string | null> {
  if (message.author?.id !== ctx.me.id) return null;
  if (message.guildId !== ctx.guild.id) return "That message isn't on this server.";
  if (isZaruCard(message) || (message.components?.length ?? 0) > 0) return "That's one of ZARU's cards or panels (it has buttons or menus), so the AI won't touch it.";
  if (zaruLogChannelIds(ctx.settings).has(message.channelId)) return "That's in one of ZARU's log channels, which the AI never touches.";
  if (message.embeds.some(isCaseOrLogEmbed)) return "That's a case or log post, which the AI never touches.";
  // an AI answer (ai_turn_messages) may be cleaned up; anything else only when an ai_action made it for someone
  const answer = await ctx.store.turns.byMessage(ctx.guild.id, message.id).catch(() => undefined);
  if (answer) return null;
  const row = await ctx.store.actions.creatorOf(ctx.guild.id, message.id).catch(() => undefined);
  if (!row) {
    if (row === undefined || answer === undefined) return "I can't check who that post was made for right now; try again in a moment.";
    return "ZARU didn't post that for anyone through the AI, so the AI won't touch it.";
  }
  if (row.requesterId === ctx.member.id || ctx.member.id === ctx.guild.ownerId) return null;
  const requester = ctx.guild.members.cache.get(row.requesterId) ?? (await ctx.guild.members.fetch(row.requesterId).catch(() => null));
  const requesterRank = requester ? agentRankOf(requester, contextConfig(ctx)?.rows ?? []) : "member";
  if (RANK_ORDER[requesterRank] > RANK_ORDER[ctx.rank]) return `That post was made for <@${row.requesterId}>, who outranks you.`;
  return null;
}

// ───────────────────────────────────────────────────────────── targets and freshness

export function targetOf(x: GuildMember | Role | GuildBasedChannel | Message): TargetRef {
  if (x instanceof GuildMember) return { kind: "member", id: x.id, label: label(`@${x.user.username}`, 40) };
  if (x instanceof Role) return { kind: "role", id: x.id, label: x.id === x.guild.id ? "@everyone" : label(`@${x.name}`, 60) };
  if (x instanceof Message) {
    const where = x.channel && "name" in x.channel ? ` in #${x.channel.name}` : "";
    return { kind: "message", id: x.id, label: label(`message${where}`, 80), channelId: x.channelId };
  }
  const kind = channelKind(x);
  return { kind: kind === "category" ? "category" : kind === "thread" ? "thread" : "channel", id: x.id, label: label(`#${x.name}`, 60) };
}

const DAY_MS = 86_400_000;

/** joined under 24 h ago with no roles (the auto role aside), or a non-member account under 30 days old */
export function isFresh(x: GuildMember | { createdAt: Date }): boolean {
  if (x instanceof GuildMember) {
    const joined = x.joinedTimestamp;
    if (joined === null || Date.now() - joined >= DAY_MS) return false;
    const autoRoleId = (x.client as unknown as Partial<KnoxClient>).guildConfig?.peek?.(x.guild.id)?.settings.community.autoRoleId ?? null;
    return ![...x.roles.cache.keys()].some((id) => id !== x.guild.id && id !== autoRoleId);
  }
  return Date.now() - x.createdAt.getTime() < 30 * DAY_MS;
}
