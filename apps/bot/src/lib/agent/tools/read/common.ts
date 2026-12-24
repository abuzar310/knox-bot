// What every lookup shares (design.md §2.1): places filtered to what the asker can open, people as ids with one names
// block, member-written strings only as untrusted text, and the channels a result names or draws on (the leak guard).
import { ChannelType, PermissionFlagsBits, type GuildBasedChannel, type GuildMember, type PrivateThreadChannel, type Role, type User } from "discord.js";
import { and, eq } from "drizzle-orm";
import { tempVoiceChannels, tickets } from "@knox/db";
import { VOID_MARK } from "../../../../modules/moderation/lib/cases.js";
import { isObfuscated } from "../../access-diff.js";
import { aiReadSlot } from "../../batch.js";
import { ToolRefusal } from "../../errors.js";
import { contextConfig, memberCanView, noSuchChannel, nonStaffCanView } from "../../gate.js";
import { canRead, canView, channelKind, discordCode, resolveChannel, resolveMember, resolveRole, resolveUser, type ChannelKind } from "../../resolve.js";
import { cleanText, cut, namesBlock, oneLine, stripTrustedTags } from "../../sanitize.js";
import type { AgentMode, JsonObject, JsonValue, ToolContext, ToolOutcome, UntrustedText } from "../../types.js";

const P = PermissionFlagsBits;

/** in the row of something that stands in an AI-free channel, where its text would be */
export const NOT_READ_THERE = "not shown: ZARU's AI stays out of that channel";
export const BOTH_MODES: readonly AgentMode[] = ["agent", "answer"];
export const STAFF_ONLY: readonly AgentMode[] = ["agent"];

export const DAY_MS = 86_400_000;
export const HOUR_MS = 3_600_000;
export const SNOWFLAKE = /^\d{17,20}$/;
const DISCORD_EPOCH = 1420070400000n;

/** the most characters one untrusted block of ours holds; core cuts a block at 16,000 */
const BLOCK_MAX = 14_000;

// ───────────────────────────────────────────────────────────── who is asking

/**
 * A staff turn: the asker is staff now (ctx.mode, from the live member) and the turn itself is one (asker.mode). In
 * answer mode (/ask, the AI channel) staff get what members get.
 */
export function staffTurn(ctx: ToolContext): boolean {
  return ctx.mode === "agent" && ctx.asker.mode === "agent";
}

/** a refused staff detail: staff who asked in answer mode are told how to get it */
export function staffHint(ctx: ToolContext): string {
  return ctx.mode === "agent" && !staffTurn(ctx) ? ' You are staff: ask me with "zaru, …" instead.' : "";
}

/** the guild owner and Administrators can open every place */
export function seesEverything(ctx: ToolContext): boolean {
  return ctx.member.id === ctx.guild.ownerId || ctx.member.permissions.has(P.Administrator);
}

// ───────────────────────────────────────────────────────────── places

/** the asker (and ZARU) can open it, private threads included */
export async function mayOpen(ctx: ToolContext, channel: GuildBasedChannel): Promise<boolean> {
  return !isObfuscated(channel) && (await canView(ctx.member, channel));
}

/** the asker (and ZARU) can read what was written there; a voice room's chat also needs Connect */
export async function mayRead(ctx: ToolContext, channel: GuildBasedChannel): Promise<boolean> {
  if (isObfuscated(channel) || !(await canRead(ctx.member, channel))) return false;
  if (channel.type !== ChannelType.GuildVoice && channel.type !== ChannelType.GuildStageVoice) return true;
  return !!channel.permissionsFor(ctx.member)?.has(P.Connect);
}

/** when these lookups read a private thread's member list; core keeps the list as long (gate.ts memberCanView) */
const listedThreads = new WeakMap<GuildBasedChannel, number>();
const LISTED_MS = 600_000;

/** mayOpen for a private thread, where Discord may have to say who is in it: that request takes an AI read slot */
async function opensPrivateThread(ctx: ToolContext, thread: PrivateThreadChannel): Promise<boolean> {
  const known = (member: GuildMember) => !!thread.permissionsFor(member)?.has(P.ManageThreads) || thread.members.cache.has(member.id);
  // Discord tells ZARU which threads it is in, and refuses the member list of the others
  if (!known(ctx.me) || !thread.permissionsFor(ctx.member)?.has(P.ViewChannel)) return false;
  if (known(ctx.member) || Date.now() - (listedThreads.get(thread) ?? 0) < LISTED_MS) return mayOpen(ctx, thread);
  await aiReadSlot(ctx.signal);
  const open = await mayOpen(ctx, thread);
  // a list that didn't come is asked for again, and waits for a slot again
  if (thread.members.cache.size) listedThreads.set(thread, Date.now());
  return open;
}

/** every channel, category and (unless `threads` is false) cached thread the asker can open, in the server's order */
export async function openPlaces(ctx: ToolContext, { threads = true }: { threads?: boolean } = {}): Promise<GuildBasedChannel[]> {
  const all = [...ctx.guild.channels.cache.values()].filter((channel) => threads || !channel.isThread());
  const open = await Promise.all(all.map((channel) => (channel.type === ChannelType.PrivateThread ? opensPrivateThread(ctx, channel as PrivateThreadChannel) : mayOpen(ctx, channel))));
  const position = (channel: GuildBasedChannel | null, none: number) => (channel && "position" in channel ? channel.position : none);
  return all
    .filter((_, i) => open[i])
    .sort((a, b) => position(a.parent, -1) - position(b.parent, -1) || position(a, 0) - position(b, 0) || (a.id < b.id ? -1 : 1));
}

/** the place a name fits when it may be of any kind, or null; an id or a mention already says which kind it is */
async function placeOfAnyKind(ctx: ToolContext, ref: string): Promise<GuildBasedChannel | null> {
  if (/\d{17,20}/.test(ref)) return null;
  const channel = await resolveChannel(ctx, ref, { exact: false }).catch((err: unknown) => {
    if (err instanceof ToolRefusal) return null;
    throw err;
  });
  return channel && !isObfuscated(channel) ? channel : null;
}

/** core's resolveChannel, with one answer for a channel that doesn't exist and one the asker can't open */
export async function resolvePlace(ctx: ToolContext, ref: string, opts: { kinds?: readonly ChannelKind[]; exact?: boolean } = {}): Promise<GuildBasedChannel> {
  let channel: GuildBasedChannel;
  try {
    channel = await resolveChannel(ctx, ref, { exact: false, ...opts });
  } catch (err) {
    if (!(err instanceof ToolRefusal) || err.code !== "not_found" || !err.reason.startsWith("I can't find")) throw err;
    const other = opts.kinds ? await placeOfAnyKind(ctx, ref) : null;
    if (!other) throw new ToolRefusal("not_found", noSuchChannel(ctx));
    const kind = kindOf(other);
    throw new ToolRefusal("invalid", `<#${other.id}> is a ${kind} channel; this needs ${opts.kinds!.join(" or ")}.${kind === "forum" || kind === "media" ? " Name one of its posts; list_channels shows the open ones." : ""}`);
  }
  if (isObfuscated(channel)) throw new ToolRefusal("not_found", noSuchChannel(ctx));
  return channel;
}

/** age-restricted; a thread has no setting of its own and follows its channel */
export function isNsfw(channel: GuildBasedChannel): boolean {
  const place = channel.isThread() ? channel.parent : channel;
  return !!place && "nsfw" in place && place.nsfw === true;
}

/** a stored channel id → the place, or null when it is gone or the asker can't open it */
export async function openPlace(ctx: ToolContext, id: string | null | undefined): Promise<GuildBasedChannel | null> {
  if (!id || !SNOWFLAKE.test(id)) return null;
  let channel: GuildBasedChannel | null = ctx.guild.channels.cache.get(id) ?? null;
  if (!channel) {
    await aiReadSlot(ctx.signal);
    channel = await ctx.guild.channels.fetch(id).catch(() => null);
  }
  if (!channel || channel.guild.id !== ctx.guild.id) return null;
  return (await mayOpen(ctx, channel)) ? channel : null;
}

/** openPlace, each id looked up once; at most `lookups` of them may ask Discord about a place that isn't cached */
export function placeFinder(ctx: ToolContext, lookups = Infinity): (id: string | null | undefined) => Promise<GuildBasedChannel | null> {
  const found = new Map<string, Promise<GuildBasedChannel | null>>();
  let left = lookups;
  return (id) => {
    if (!id) return Promise.resolve(null);
    let place = found.get(id);
    if (!place) {
      const mayLook = ctx.guild.channels.cache.has(id) || left-- > 0;
      found.set(id, (place = mayLook ? openPlace(ctx, id) : Promise.resolve(null)));
    }
    return place;
  };
}

/** the channels a result names or carries content from (ToolOutcome.sourceChannelIds) */
export class Places {
  private readonly seen = new Map<string, GuildBasedChannel>();
  constructor(private readonly ctx: ToolContext) {}

  add(channel: GuildBasedChannel): string {
    this.seen.set(channel.id, channel);
    return channel.id;
  }

  ids(): string[] {
    return [...this.seen.keys()];
  }

  /** someone without staff rank can open every one of them; false while the staff mapping is unknown */
  allPublic(): boolean {
    const rows = contextConfig(this.ctx)?.rows;
    if (!rows || this.ctx.degraded) return this.seen.size === 0;
    return [...this.seen.values()].every((channel) => nonStaffCanView(channel, rows));
  }
}

// ───────────────────────────────────────────────────────────── names of places

/**
 * Which channel names members chose: threads and forum posts, join-to-create voice rooms and their text chats, and
 * ticket channels. Those names (and topics) only ever go into an untrusted block; every other channel's name is
 * written by staff and may be a quoted label.
 */
export type PlaceNames = { memberMade(channel: GuildBasedChannel): boolean };

export async function placeNames(ctx: ToolContext): Promise<PlaceNames> {
  const guildId = ctx.guild.id;
  const [rooms, open] = await Promise.all([
    optional(ctx, "voice rooms", ctx.client.db.select().from(tempVoiceChannels).where(eq(tempVoiceChannels.guildId, guildId)), []),
    optional(ctx, "tickets", ctx.client.db.select().from(tickets).where(and(eq(tickets.guildId, guildId), eq(tickets.open, true))), []),
  ]);
  const made = new Set<string>([...rooms, ...open].filter((row) => row.guildId === guildId).map((row) => row.channelId));
  const { ticketCategoryId, voiceHubChannelId } = ctx.settings.features;
  const hub = voiceHubChannelId ? ctx.guild.channels.cache.get(voiceHubChannelId) : undefined;
  return {
    memberMade(channel) {
      if (channel.isThread()) return true;
      if (made.has(channel.id) || ctx.client.tempVoices.has(channel.id) || ctx.client.tempVoiceOwners.has(channel.id)) return true;
      if (channel.type === ChannelType.GuildCategory) return false;
      if (ticketCategoryId && channel.parentId === ticketCategoryId) return true;
      const topic = "topic" in channel ? (channel.topic ?? "") : "";
      if (/^(?:zaru-voice:|Ticket · )/.test(topic)) return true;
      // a room the database never recorded still sits next to its hub, with the owner's name on it
      return !!hub && channel.type === ChannelType.GuildVoice && channel.id !== hub.id && channel.parentId === hub.parentId && /['’]s room$/i.test(channel.name);
    },
  };
}

/** a staff-made name as a one-line label */
export function nameLabel(name: string, max = 100): string {
  return oneLine(name, max);
}

/** collects the member-made names a result mentions: "<#id> = title", one per line */
export class NameLines {
  private readonly lines = new Map<string, string>();
  constructor(private readonly names: PlaceNames) {}

  /** the label for data, or null when members chose the name (it then goes into the untrusted block) */
  label(channel: GuildBasedChannel): string | null {
    if (!this.names.memberMade(channel)) return nameLabel(channel.name);
    this.lines.set(channel.id, `<#${channel.id}> = ${oneLine(channel.name, 100)}`);
    return null;
  }

  add(id: string, line: string): void {
    this.lines.set(id, line);
  }

  blocks(): UntrustedText[] {
    return blocksOf("names", [...this.lines.values()]);
  }
}

/** {name} for a staff-made name, {nameIn: "untrusted"} for one members chose */
export function nameField(names: NameLines, channel: GuildBasedChannel): JsonObject {
  const label = names.label(channel);
  return label === null ? { nameIn: "untrusted" } : { name: label };
}

// ───────────────────────────────────────────────────────────── untrusted text

/** one stored or posted text on one line, so it can't imitate another line of the block, nor one of ZARU's own tags */
export function flat(text: string | null | undefined, max: number): string {
  return cut(stripTrustedTags(cleanText(String(text ?? ""), max * 2)).replace(/\s+/g, " ").trim(), max);
}

/** lines as untrusted blocks of at most 14,000 characters each, so nothing is cut off the end */
export function blocksOf(source: UntrustedText["source"], lines: readonly string[], extra: Omit<UntrustedText, "source" | "text"> = {}): UntrustedText[] {
  const out: UntrustedText[] = [];
  let text = "";
  for (const line of lines) {
    if (!line) continue;
    if (text && text.length + line.length + 1 > BLOCK_MAX) {
      out.push({ source, text, ...extra });
      text = "";
    }
    text += text ? `\n${line}` : line;
  }
  if (text) out.push({ source, text, ...extra });
  return out;
}

/** the names of these people as one block; nobody twice, and none when they are only the asker and ZARU, whose names aren't news */
export function peopleBlock(ctx: ToolContext, people: Iterable<GuildMember | null | undefined>): UntrustedText[] {
  const unique = new Map<string, GuildMember>();
  for (const member of people) if (member) unique.set(member.id, member);
  if ([...unique.keys()].every((id) => id === ctx.member.id || id === ctx.me.id)) return [];
  const list = [...unique.values()];
  const texts: string[] = [];
  // core lists 50 people per block
  for (let i = 0; i < list.length; i += 50) texts.push(namesBlock(list.slice(i, i + 50)).text);
  return [{ source: "names", text: texts.join("\n") }];
}

/** cached members by id, for the names block */
export function cachedMembers(ctx: ToolContext, ids: Iterable<string | null | undefined>): GuildMember[] {
  const out: GuildMember[] = [];
  for (const id of new Set(ids)) {
    const member = id ? ctx.guild.members.cache.get(id) : undefined;
    if (member) out.push(member);
  }
  return out;
}

/** the person a filter names: a mention or an id also finds someone who has left; "" is nobody in particular */
export async function resolvePerson(ctx: ToolContext, ref: string): Promise<string | null> {
  const raw = ref.trim();
  if (!raw) return null;
  if (/^(me|myself)$/i.test(raw)) return ctx.member.id;
  if (SNOWFLAKE.test(raw) || /^<@!?\d+>$/.test(raw)) {
    await aiReadSlot(ctx.signal);
    return (await resolveUser(ctx, raw)).id;
  }
  return (await resolveMember(ctx, raw, { exact: false, allowSelf: true })).id;
}

/** "<@id> = display name (username)" for accounts that aren't members here */
export function userLine(user: Pick<User, "id" | "username"> & { globalName?: string | null }): string {
  return `<@${user.id}> = ${oneLine(user.globalName ?? user.username, 64) || "(no name)"} (${oneLine(user.username, 40)})`;
}

// ───────────────────────────────────────────────────────────── results

/**
 * An outcome without empty lists. `open` is the only way to say sensitive: false. `staffOnly` says sensitive: true,
 * which the loop honours in answer mode too: a result with details members never get sets it.
 */
export function found(input: { summary: string; data?: JsonValue; untrusted?: UntrustedText[]; places?: Places; open?: boolean; staffOnly?: boolean }): ToolOutcome {
  const sources = input.places?.ids() ?? [];
  return {
    ok: true,
    summary: input.summary,
    ...(input.data === undefined ? {} : { data: input.data }),
    ...(input.untrusted?.length ? { untrusted: input.untrusted } : {}),
    ...(sources.length ? { sourceChannelIds: sources } : {}),
    ...(input.staffOnly ? { sensitive: true } : input.open ? { sensitive: false } : {}),
  };
}

/** drops undefined and null fields, so the model isn't paid to read them */
export function lean(fields: Record<string, JsonValue | undefined>): JsonObject {
  return Object.fromEntries(Object.entries(fields).filter((entry): entry is [string, JsonValue] => entry[1] !== undefined && entry[1] !== null));
}

export function count(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

// ───────────────────────────────────────────────────────────── time

/** "2026-12-24T09:10:00Z", or undefined */
export function iso(at: number | Date | string | null | undefined): string | undefined {
  if (at === null || at === undefined) return undefined;
  const date = at instanceof Date ? at : new Date(at);
  return Number.isNaN(date.getTime()) ? undefined : `${date.toISOString().slice(0, 19)}Z`;
}

/** a Discord timestamp that shows in each reader's own time zone */
export function stamp(at: number | Date): string {
  const seconds = Math.floor((at instanceof Date ? at.getTime() : at) / 1000);
  return `<t:${seconds}:F> (<t:${seconds}:R>)`;
}

/** the same on one short code, for lists */
export function shortStamp(at: number): string {
  return `<t:${Math.floor(at / 1000)}:f>`;
}

/** a time in a tool's data: the code to write in an answer, and the ISO time to count with. Claude makes mistakes when it works out a code itself */
export function timeOf(at: number | Date | string | null | undefined): string | undefined {
  const plain = iso(at);
  return plain && `${shortStamp(Date.parse(plain))} = ${plain}`;
}

/** the first message id of the millisecond `ms` */
export function snowflakeAt(ms: number): string {
  const delta = BigInt(Math.max(0, Math.floor(ms))) - DISCORD_EPOCH;
  return (delta > 0n ? delta << 22n : 0n).toString();
}

/** when a Discord id was made (ms) */
export function madeAt(id: string): number {
  return Number((BigInt(id) >> 22n) + DISCORD_EPOCH);
}

export function daysSince(ms: number, now = Date.now()): number {
  return Math.max(0, Math.floor((now - ms) / DAY_MS));
}

// ───────────────────────────────────────────────────────────── reading

/** a side detail that may be missing: a failure is logged and the rest of the answer still comes */
export async function optional<T>(ctx: ToolContext, what: string, reading: PromiseLike<T>, fallback: T): Promise<T> {
  try {
    return await reading;
  } catch (err) {
    ctx.log.debug({ err, what }, "a lookup left something out");
    return fallback;
  }
}

/** one Discord REST read: takes an AI read slot first, and says plainly when Discord refuses or doesn't answer */
export async function discordRead<T>(ctx: ToolContext, what: string, read: () => Promise<T>): Promise<T> {
  await aiReadSlot(ctx.signal);
  try {
    return await read();
  } catch (err) {
    if (err instanceof ToolRefusal) throw err;
    const code = discordCode(err);
    if (code === 50001 || code === 50013) throw new ToolRefusal("bot_permission", `Discord doesn't let ZARU read ${what} here: ZARU is missing a permission.`);
    ctx.log.debug({ err, what }, "a Discord read failed");
    throw new ToolRefusal("not_found", `I couldn't read ${what} right now; try again in a moment.`);
  }
}

/** the same, for a detail the answer can do without */
export async function tryDiscordRead<T>(ctx: ToolContext, what: string, read: () => Promise<T>): Promise<T | null> {
  try {
    return await discordRead(ctx, what, read);
  } catch (err) {
    ctx.log.debug({ err, what }, "a lookup left something out");
    return null;
  }
}

/** rows of this server only: the queries say so too, and this keeps it true if one ever doesn't */
export function ofGuild<T extends { guildId: string }>(ctx: ToolContext, rows: readonly T[]): T[] {
  return rows.filter((row) => row.guildId === ctx.guild.id);
}

// ───────────────────────────────────────────────────────────── warnings

/**
 * What a warn case is worth. The server's automatic punishments count active warns only. Undoing a warn makes it
 * inactive and marks its reason "[void by …]"; an inactive warn without that mark is a filter's own note, which stands
 * but doesn't count.
 */
export function warnState(row: { type: string; active: boolean; reason: string }): "counts" | "voided" | "noted" | null {
  if (row.type !== "warn") return null;
  if (row.active) return "counts";
  return VOID_MARK.test(row.reason) ? "voided" : "noted";
}

// ───────────────────────────────────────────────────────────── a member, a role or everyone

export type Subject = { kind: "member"; id: string; holder: GuildMember } | { kind: "role" | "everyone"; id: string; holder: Role };

/** what a permission question is about: a mention or an id says which kind; a name must fit one thing only */
export async function resolveSubject(ctx: ToolContext, ref: string): Promise<Subject> {
  const raw = ref.trim();
  const member = (holder: GuildMember): Subject => ({ kind: "member", id: holder.id, holder });
  const role = (holder: Role): Subject => ({ kind: holder.id === ctx.guild.id ? "everyone" : "role", id: holder.id, holder });
  if (raw === "" || /^(me|myself)$/i.test(raw)) return member(ctx.member);
  if (/^@?everyone$/i.test(raw) || raw === ctx.guild.id || /^<@&\d+>$/.test(raw)) return role(resolveRole(ctx, raw, { allowEveryone: true }));
  if (/^<@!?\d+>$/.test(raw)) return member(await resolveMember(ctx, raw, { allowSelf: true }));
  if (SNOWFLAKE.test(raw)) return ctx.guild.roles.cache.has(raw) ? role(resolveRole(ctx, raw)) : member(await resolveMember(ctx, raw, { allowSelf: true }));
  const tryRole = (): Role | ToolRefusal => {
    try {
      return resolveRole(ctx, raw);
    } catch (err) {
      if (err instanceof ToolRefusal) return err;
      throw err;
    }
  };
  const byRole = tryRole();
  const byMember = await resolveMember(ctx, raw, { exact: true, allowSelf: true }).catch((err: unknown) => {
    if (err instanceof ToolRefusal) return err;
    throw err;
  });
  if (!(byRole instanceof ToolRefusal) && !(byMember instanceof ToolRefusal)) {
    throw new ToolRefusal("ambiguous", "Both a role and a member are called that; which one did you mean?", [
      { id: byRole.id, label: "the role" },
      { id: byMember.id, label: "the member" },
    ]);
  }
  if (!(byRole instanceof ToolRefusal)) return role(byRole);
  if (!(byMember instanceof ToolRefusal)) return member(byMember);
  if (byRole.code === "ambiguous") throw byRole;
  if (byMember.code === "ambiguous") throw byMember;
  throw new ToolRefusal("not_found", "I can't find a member or a role with that name; use a mention or an id.");
}

export function subjectMention(subject: Subject): string {
  return subject.kind === "member" ? `<@${subject.id}>` : subject.kind === "role" ? `<@&${subject.id}>` : "@everyone";
}

/** can this member or role open the channel (a role never opens a private thread by itself) */
export async function subjectSees(subject: Subject, channel: GuildBasedChannel): Promise<boolean> {
  if (subject.kind === "member") return memberCanView(subject.holder, channel);
  const perms = channel.permissionsFor(subject.holder);
  if (!perms?.has(P.ViewChannel)) return false;
  return channel.type !== ChannelType.PrivateThread || perms.has(P.ManageThreads);
}

export function kindOf(channel: GuildBasedChannel): string {
  return channelKind(channel);
}
