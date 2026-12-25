// purge_messages and delete_message (design.md §2.3). A purge finds its messages when the card is made and binds their
// ids: Approve deletes those, or fewer when some are gone or were pinned since, and never a newer one. Pins, ZARU's
// cards and its log and case posts stay, and channels ZARU logs to are off limits for both tools. One person's messages
// in every channel come from Discord's own search, for the channels both the asker and ZARU can clear.
import { Constants, Routes, type APIMessage, type GuildBasedChannel, type GuildMember, type GuildTextBasedChannel, type Message, type UndeletableMessageType } from "discord.js";
import { z } from "zod";
import { mayQuote } from "../../../../modules/community/lib/ticket-open.js";
import { isScamImagePing } from "../../../../modules/moderation/lib/purge-messages.js";
import { logLine } from "../../../../modules/moderation/lib/modlog.js";
import { snowflakeAfter } from "../../../assistant/execute.js";
import { auditReason } from "../../audit.js";
import { aiReadSlot, saveProgress } from "../../batch.js";
import { ToolRefusal } from "../../errors.js";
import { commandFamily, memberCanView, requireChannelPerms, requireMemberTarget } from "../../gate.js";
import { MAX_SEARCH_CHANNELS, searchDiscord } from "../../message-search.js";
import { logChannelReached, stepEffect } from "../../policy.js";
import { lowerEnum, p, toolSchema } from "../../registry.js";
import { discordCode, isCaseOrLogEmbed, isZaruCard, resolveChannel, resolveMessage, resolveUser, targetOf, zaruPostRefusal } from "../../resolve.js";
import { cut, label, quoted } from "../../sanitize.js";
import type { AgentTool, JsonValue, PermissionKey, Prepared, TargetRef, ToolContext, ToolOutcome } from "../../types.js";
import { CHANNEL_REF, MODES, cleanReason, freshMember, isVoice, mentions, plural, reasonRef, refuseLogChannel, withReason } from "./shared.js";

const DAY_MS = 86_400_000;
/** Discord's bulk delete takes messages up to 14 days old; an hour is left for the card to wait */
const MAX_AGE_MS = 14 * DAY_MS - 3_600_000;
const PAGE = 100;
/** how far back a filter looks for its matches */
const SCAN_MAX = 1_000;
const CHUNK_GAP_MS = 1_000;
const CONTAINS_MAX = 100;
const PURGE_PERMS: readonly PermissionKey[] = ["ManageMessages", "ReadMessageHistory"];
/** one person's messages in every channel: hits per page of Discord's search, and how many pages are read */
const HITS = 25;
const HIT_PAGES = 40;
/** so many channels in a row that Discord refuses end the step */
const REFUSED_IN_A_ROW = 3;
const TEXT_KINDS = ["text", "announcement", "voice", "stage", "thread"] as const;

const FILTERS = ["any", "links", "invites", "attachments", "embeds", "bots", "humans", "scam_images"] as const;
type Filter = (typeof FILTERS)[number];
type Match = { filter: Filter; contains: string; author: string | null };

const LINK = /https?:\/\/\S/i;
const INVITE = /(?:discord\.gg|discord(?:app)?\.com\/invite)\/\S/i;

/** ZARU's cards, panels, logs and cases, which stay whatever the filter says */
function isZaruPost(ctx: ToolContext, message: Message): boolean {
  if (isZaruCard(message)) return true;
  if (message.author.id !== ctx.me.id) return false;
  return message.components.length > 0 || message.embeds.some(isCaseOrLogEmbed);
}

function matches(ctx: ToolContext, message: Message, want: Match): boolean {
  if (message.pinned || isZaruPost(ctx, message)) return false;
  if (message.createdTimestamp <= Date.now() - MAX_AGE_MS) return false;
  // Discord never lets anyone delete some system messages
  if (!message.deletable) return false;
  if (want.author && message.author.id !== want.author) return false;
  return fits(want, {
    content: message.content,
    bot: message.author.bot || message.webhookId !== null,
    attachments: message.attachments.size,
    embeds: message.embeds.length,
    pinned: message.pinned,
    mentionEveryone: message.mentions.everyone,
  });
}

type Look = { content: string; bot: boolean; attachments: number; embeds: number; pinned: boolean; mentionEveryone: boolean };

/** what the message holds is what the filter and the words ask for */
function fits(want: Match, message: Look): boolean {
  if (want.contains && !message.content.toLowerCase().includes(want.contains)) return false;
  switch (want.filter) {
    case "any":
      return true;
    case "links":
      return LINK.test(message.content);
    case "invites":
      return INVITE.test(message.content);
    case "attachments":
      return message.attachments > 0;
    case "embeds":
      return message.embeds > 0;
    case "bots":
      return message.bot;
    case "humans":
      return !message.bot;
    case "scam_images":
      return isScamImagePing(message);
  }
}

/** pages of messages, newest first, from just before `before` */
async function* pages(ctx: ToolContext, channel: GuildTextBasedChannel, before: string, max: number): AsyncGenerator<Message[]> {
  let cursor = before;
  for (let seen = 0; seen < max; ) {
    await aiReadSlot(ctx.signal);
    const page = await channel.messages.fetch({ limit: Math.min(PAGE, max - seen), before: cursor });
    const list = [...page.values()].sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? 1 : -1));
    if (!list.length) return;
    yield list;
    seen += list.length;
    cursor = list[list.length - 1]!.id;
    if (list.length < Math.min(PAGE, max)) return;
  }
}

/** `stoppedBy`: why it looked no further back though it found fewer than asked for; null when it found them all or the channel ended. `seen`: how many messages it looked at */
type Found = { doomed: Message[]; stoppedBy: "age" | "scan" | null; seen: number };

/** the newest matching messages written before the request, after leaving the newest `keep` messages alone */
async function findDoomed(ctx: ToolContext, channel: GuildTextBasedChannel, want: Match, opts: { count: number; keep: number; scan: number }): Promise<Found> {
  const doomed: Message[] = [];
  let kept = 0;
  let seen = 0;
  // never the request itself, what people wrote while ZARU worked, or the card
  for await (const page of pages(ctx, channel, snowflakeAfter(ctx.askedAt - 1), opts.scan)) {
    for (const message of page) {
      if (message.createdTimestamp <= Date.now() - MAX_AGE_MS) return { doomed, stoppedBy: "age", seen };
      seen++;
      if (!matches(ctx, message, want)) continue;
      if (kept < opts.keep) {
        kept++;
        continue;
      }
      doomed.push(message);
      if (doomed.length >= opts.count) return { doomed, stoppedBy: null, seen };
    }
  }
  return { doomed, stoppedBy: seen >= opts.scan ? "scan" : null, seen };
}

const newest = (scan: number, each: boolean): string => `the newest ${scan.toLocaleString("en-US")} messages${each ? " of each channel" : ""}`;

/** for the card: why it is fewer messages than asked for */
function stoppedLine(stops: ReadonlySet<Found["stoppedBy"]>, scan: number, each: boolean): string[] {
  const why = [...(stops.has("scan") ? [`I looked through ${newest(scan, each)}`] : []), ...(stops.has("age") ? ["Discord lets bots clear only the last 14 days, so older messages stay"] : [])];
  return why.length ? [`ℹ️ ${why.join("; ")}`] : [];
}

/** why there is nothing to delete, with how far it really looked */
function nothingFound(stops: ReadonlySet<Found["stoppedBy"]>, scan: number, seen: number, each: boolean): string {
  const places = "in the channels you and ZARU can clear";
  if (!seen && !stops.has("age")) return each ? `There are no messages to delete ${places}.` : "There are no messages there to delete.";
  const looked = stops.has("scan") ? `in ${newest(scan, each)}` : stops.has("age") ? "in the last 14 days" : `among the ${plural(seen, "message")} ${each ? places : "there"}`;
  return `I found no messages like that to delete ${looked}${seen ? " (pinned messages, ZARU's cards and logs, and anything over 14 days old don't count)" : ""}.`;
}

type Area = { channel: string; ids: string[] };

/** the bound messages that are still there, in as few requests as paging from the newest one allows */
async function stillThere(ctx: ToolContext, channel: GuildTextBasedChannel, ids: readonly string[]): Promise<Message[]> {
  const wanted = new Set(ids);
  const newestFirst = [...ids].sort((a, b) => (BigInt(a) < BigInt(b) ? 1 : -1));
  const oldest = BigInt(newestFirst[newestFirst.length - 1]!);
  const found: Message[] = [];
  for await (const page of pages(ctx, channel, (BigInt(newestFirst[0]!) + 1n).toString(), SCAN_MAX)) {
    for (const message of page) if (wanted.has(message.id)) found.push(message);
    if (found.length === wanted.size || BigInt(page[page.length - 1]!.id) <= oldest) break;
  }
  return found;
}

/** the channel if this person may purge it now, whatever changed since the card */
async function purgeable(ctx: ToolContext, channel: GuildBasedChannel | undefined, perms = PURGE_PERMS): Promise<GuildTextBasedChannel> {
  if (!channel?.isTextBased()) throw new ToolRefusal("drift", "That channel is gone.");
  refuseLogChannel(ctx, channel);
  await requireChannelPerms(ctx, channel, perms);
  return channel;
}

/** anyone may clear their own messages, and another bot's as with filter bots; others' follow the member rules */
function requireAuthor(ctx: ToolContext, author: GuildMember | null): void {
  if (!author || author.id === ctx.member.id || (author.user.bot && author.id !== ctx.me.id)) return;
  requireMemberTarget(ctx, author, { rule: "affect", protectedApplies: false });
}

// ───────────────────────────────────────────────────────────── one person's messages everywhere

/** Discord asks for Connect to read the chat of a voice channel */
const spreadPerms = (channel: GuildBasedChannel): readonly PermissionKey[] => (isVoice(channel) ? [...PURGE_PERMS, "Connect"] : PURGE_PERMS);

/** the channels and open threads both can clear. `closed` counts the others the asker can see, so the card never tells of one they can't */
async function clearable(ctx: ToolContext): Promise<{ open: GuildTextBasedChannel[]; closed: number }> {
  const open: GuildTextBasedChannel[] = [];
  let closed = 0;
  for (const channel of ctx.guild.channels.cache.values()) {
    if (!channel.isTextBased() || (channel.isThread() && channel.archived)) continue;
    const allowed = await purgeable(ctx, channel, spreadPerms(channel)).catch((err: unknown) => (err instanceof ToolRefusal ? null : Promise.reject(err)));
    if (allowed) open.push(allowed);
    else if (!channel.isThread() && (await memberCanView(ctx.member, channel))) closed++;
  }
  return { open, closed };
}

const undeletable = new Set<number>(Constants.UndeletableMessageTypes satisfies readonly UndeletableMessageType[]);
const lookOf = (hit: APIMessage): Look => ({ content: hit.content, bot: hit.author.bot === true, attachments: hit.attachments.length, embeds: hit.embeds.length, pinned: hit.pinned, mentionEveryone: hit.mention_everyone });

/** the newest matching messages of one person in these channels, from Discord's search; null when that isn't ready */
async function searchBy(ctx: ToolContext, open: readonly GuildTextBasedChannel[], match: Match & { author: string }, opts: { count: number; keep: number }): Promise<{ areas: Area[]; pinned: number; cut: boolean } | null> {
  const places = new Set(open.map((channel) => channel.id));
  const found = new Map<string, string[]>();
  const seen = new Set<string>();
  let pinned = 0;
  let total = 0;
  let kept = 0;
  let before = snowflakeAfter(ctx.askedAt - 1);
  const done = (cut: boolean) => ({ areas: [...found].map(([channel, ids]) => ({ channel, ids })), pinned, cut });
  for (let page = 0; page < HIT_PAGES; page++) {
    const params = new URLSearchParams({ author_id: match.author, min_id: snowflakeAfter(Date.now() - MAX_AGE_MS), max_id: before, include_nsfw: "true", sort_by: "timestamp", sort_order: "desc", limit: String(HITS) });
    for (const id of places) params.append("channel_id", id);
    const answer = await searchDiscord(ctx, params);
    if (!answer) return page ? done(true) : null;
    const hits = answer.messages.flat().filter((hit) => !seen.has(hit.id) && !!seen.add(hit.id)).sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? 1 : -1));
    if (!hits.length) return done(false);
    for (const hit of hits) {
      // Discord may answer with more than it was asked for: only these channels, this person and this time count
      if (!places.has(hit.channel_id) || hit.author.id !== match.author || BigInt(hit.id) >= BigInt(before) || undeletable.has(hit.type) || !fits(match, lookOf(hit))) continue;
      if (hit.pinned) pinned++;
      else if (kept < opts.keep) kept++;
      else {
        found.set(hit.channel_id, [...(found.get(hit.channel_id) ?? []), hit.id]);
        if (++total >= opts.count) return done(false);
      }
    }
    before = hits[hits.length - 1]!.id;
  }
  return done(true);
}

async function prepareSpread(ctx: ToolContext, match: Match & { author: string }, opts: { count: number; keep: number }): Promise<Prepared<PurgeInput>> {
  if (match.filter === "bots" || match.filter === "humans") throw new ToolRefusal("invalid", "With one author, the filters bots and humans say nothing; use another one.");
  const { open: all, closed } = await clearable(ctx);
  if (!all.length) throw new ToolRefusal("asker_permission", "There is no channel here where you and ZARU can both clear messages.");
  const open = all.slice(0, MAX_SEARCH_CHANNELS);
  const warnings = ["ℹ️ Only channels you can manage are searched."];
  if (closed) warnings.push(`ℹ️ ${plural(closed, "channel")} left out: you or ZARU can't clear messages there, or ZARU logs to it`);
  if (all.length > open.length) warnings.push(`ℹ️ I looked in the first ${open.length} of ${all.length} channels`);
  let areas: Area[] = [];
  const hits = await searchBy(ctx, open, match, opts);
  if (hits) {
    areas = hits.areas;
    if (hits.pinned) warnings.push(`ℹ️ ${plural(hits.pinned, "pinned message")} ${hits.pinned === 1 ? "stays" : "stay"}`);
    if (hits.cut) warnings.push("ℹ️ There may be more: ask again once this ran");
  } else {
    warnings.push(`ℹ️ Discord's search isn't ready, so I looked through ${newest(PAGE, true)}`);
    let left = opts.count;
    for (const channel of open) {
      if (left <= 0) break;
      if (ctx.signal.aborted) throw new ToolRefusal("limit", "Stopped.");
      const { doomed } = await findDoomed(ctx, channel, match, { count: left, keep: opts.keep, scan: PAGE });
      if (doomed.length) areas.push({ channel: channel.id, ids: doomed.map((m) => m.id) });
      left -= doomed.length;
    }
  }
  if (!areas.length) throw new ToolRefusal("not_found", `I found no messages by <@${match.author}> to delete from the last 14 days in the channels you and ZARU can clear (pinned messages don't count).`);
  return purgeStep({ areas, match, keep: opts.keep, lost: 0, spread: true }, warnings);
}

/** the bound messages that weren't pinned since. Looking up each one of hundreds, spread over every channel, would take minutes */
async function withoutPins(ctx: ToolContext, channel: GuildTextBasedChannel, ids: readonly string[]): Promise<string[]> {
  await aiReadSlot(ctx.signal);
  const pins = await channel.messages.fetchPins().catch((err: unknown) => {
    ctx.log.debug({ err, channelId: channel.id }, "could not read the pins of a channel");
    throw new ToolRefusal("not_found", `I couldn't read the pins of <#${channel.id}>, so I left it alone.`);
  });
  const pinned = new Set(pins.items.map((item) => item.message.id));
  return ids.filter((id) => !pinned.has(id));
}

/** channel after channel, a second apart. One that Discord refuses doesn't stop the next; three in a row do */
async function executeSpread(ctx: ToolContext, input: PurgeInput, total: number): Promise<ToolOutcome> {
  const gone: string[] = [];
  let already = 0;
  const cleared = new Set<string>();
  const refused = new Set<string>();
  let inARow = 0;
  let first = true;
  for (const { channel, ids } of input.areas) {
    if (inARow >= REFUSED_IN_A_ROW || ctx.signal.aborted) break;
    for (let i = 0; i < ids.length && !ctx.signal.aborted; i += PAGE) {
      if (!first) await new Promise((resolve) => setTimeout(resolve, CHUNK_GAP_MS));
      first = false;
      const chunk = ids.slice(i, i + PAGE);
      try {
        await deleteChunk(ctx, channel, chunk);
        gone.push(...chunk);
        cleared.add(channel);
        inARow = 0;
      } catch (err) {
        if (discordCode(err) === 10008) {
          already += chunk.length;
          inARow = 0;
          continue;
        }
        ctx.log.debug({ err, channelId: channel }, "a channel could not be cleared of one person's messages");
        refused.add(channel);
        inARow++;
        break;
      }
      ctx.progress(`Deleted ${gone.length}/${total} messages`);
      await saveProgress(ctx, gone);
    }
  }
  const notes = [
    ...(refused.size ? [`${plural(refused.size, "channel")} refused`] : []),
    ...(input.lost ? [`${plural(input.lost, "channel")} left out: gone, or you or ZARU can't clear messages there any more`] : []),
    ...(already ? [`${already} already gone`] : []),
    ...(ctx.signal.aborted ? ["stopped before the rest"] : inARow >= REFUSED_IN_A_ROW ? ["I stopped there"] : []),
  ].join("; ");
  const by = `by <@${input.match.author}>`;
  return {
    ok: gone.length > 0,
    // Discord passes over messages that are gone already and doesn't say how many
    summary: gone.length ? `deleted about ${plural(gone.length, "message")} ${by} in ${plural(cleared.size, "channel")}${notes ? `; ${notes}` : ""}` : `nothing ${by} was deleted${notes ? `: ${notes}` : ""}`,
    data: { deleted: gone.length, bound: total, channels: cleared.size, refused: refused.size },
  };
}

/**
 * Deletes up to 100 messages in one request, with the audit reason discord.js's own bulk delete leaves out. All of them
 * are under 14 days old, the oldest Discord takes this way
 */
async function deleteChunk(ctx: ToolContext, channelId: string, ids: readonly string[]): Promise<void> {
  const { rest } = ctx.client;
  const reason = auditReason(ctx.auditReason, "purge");
  if (ids.length === 1) await rest.delete(Routes.channelMessage(channelId, ids[0]!), { reason });
  else await rest.post(Routes.channelBulkDelete(channelId), { body: { messages: ids }, reason });
}

/** `lost`: channels the card had that can't be cleared any more. `spread`: one person's messages in every channel */
type PurgeInput = { areas: Area[]; match: Match; keep: number; lost: number; spread?: true };

const messageTarget = (id: string, channelId: string): TargetRef => ({ kind: "message", id, label: "message", channelId });

const FILTER_WORDS: Record<Filter, string> = {
  any: "",
  links: " with links",
  invites: " with invites",
  attachments: " with attachments",
  embeds: " with embeds",
  bots: " by bots",
  humans: " by people",
  scam_images: " that are scam image pings",
};

function purgeStep(input: PurgeInput, warnings: string[]): Prepared<PurgeInput> {
  const total = input.areas.reduce((n, area) => n + area.ids.length, 0);
  const { match } = input;
  const what = `${plural(total, "message")}${FILTER_WORDS[match.filter]}${match.author ? ` by <@${match.author}>` : ""}${match.contains ? ` containing ${quoted(match.contains, CONTAINS_MAX)}` : ""}`;
  return {
    input,
    summary: `delete ${what} in ${mentions(input.areas.map((a) => a.channel), "#")}${input.keep ? `, keeping the newest ${input.keep}` : ""}`,
    risk: "confirm",
    // the messages are the targets: a purge doesn't change its channel, so it never blocks undoing a lock there
    targets: input.areas.flatMap((area) => area.ids.map((id) => messageTarget(id, area.channel))),
    count: total,
    irreversible: "deleted messages can't be brought back",
    ...(warnings.length ? { warnings } : {}),
    effect: stepEffect({ destroys: true, fanout: total }),
    velocity: [{ kind: "messages", established: total, fresh: 0 }],
  };
}

const purgeSchema = z
  .object({
    channel: z.string(),
    count: z.number().int().min(1).max(500),
    author: z.string(),
    contains: z.string().max(CONTAINS_MAX),
    filter: lowerEnum(FILTERS),
    keep_newest: z.number().int().min(0).max(20),
  })
  .strict();

const purgeMessages: AgentTool<z.infer<typeof purgeSchema>, PurgeInput> = {
  name: "purge_messages",
  group: "messages",
  description:
    'Delete recent messages in one channel (up to 500, only ones under 14 days old, never pinned messages or ZARU\'s cards). Filter by author, words, links, invites, attachments, embeds, bots, humans or scam image pings; keep_newest leaves the newest N. channel "everywhere" is only allowed with filter scam_images or with an author. ZARU counts the exact messages first and the card shows the number.',
  inputSchema: toolSchema({
    channel: p.str(`${CHANNEL_REF}; "everywhere" only with filter scam_images or an author`),
    count: p.int("1 to 500: how many messages to delete at most, the newest that match"),
    author: p.str("Only messages by this person: a mention, a user id or an exact name; empty string for anyone"),
    contains: p.str("Only messages containing this text, up to 100 characters; empty string for any"),
    filter: p.str("Which messages", FILTERS),
    keep_newest: p.int("0 to 20: leave this many of the newest matching messages; 0 to keep none"),
  }),
  input: purgeSchema,
  strict: true,
  modes: MODES,
  minRank: "mod",
  askerPerms: [],
  botPerms: [],
  risk: "confirm",
  commands: commandFamily("purge"),
  targetRule: "none",
  mfa: true,
  bindsIds: true,
  async prepare(input, ctx) {
    const everywhere = /^everywhere$/i.test(input.channel.trim());
    if (everywhere && input.filter !== "scam_images" && !input.author.trim()) throw new ToolRefusal("invalid", 'Name one channel; "everywhere" only works for scam image pings or for one author.');
    let author: string | null = null;
    if (input.author.trim()) {
      const who = await resolveUser(ctx, /^(me|myself)$/i.test(input.author.trim()) ? `<@${ctx.member.id}>` : input.author);
      requireAuthor(ctx, who.member);
      author = who.id;
    }
    const match: Match = { filter: input.filter, contains: input.contains.trim().toLowerCase(), author };
    if (everywhere && author) return prepareSpread(ctx, { ...match, author }, { count: input.count, keep: input.keep_newest });
    const areas: Area[] = [];
    const warnings: string[] = [];
    const stops = new Set<Found["stoppedBy"]>();
    let scan = PAGE;
    let looked = 0;
    if (everywhere) {
      let left = input.count;
      let skipped = 0;
      for (const channel of ctx.guild.channels.cache.values()) {
        if (!channel.isTextBased() || channel.isThread()) continue;
        if (left <= 0) break;
        if (ctx.signal.aborted) throw new ToolRefusal("limit", "Stopped.");
        const allowed = !logChannelReached(channel, ctx.settings) && (await requireChannelPerms(ctx, channel, PURGE_PERMS).then(() => true, () => false));
        if (!allowed) {
          skipped++;
          continue;
        }
        const { doomed, stoppedBy, seen } = await findDoomed(ctx, channel, match, { count: left, keep: input.keep_newest, scan });
        stops.add(stoppedBy);
        looked += seen;
        if (doomed.length) areas.push({ channel: channel.id, ids: doomed.map((m) => m.id) });
        left -= doomed.length;
      }
      if (skipped) warnings.push(`ℹ️ ${plural(skipped, "channel")} left out: you or ZARU can't clear messages there, or ZARU logs to it`);
    } else {
      const channel = await purgeable(ctx, await resolveChannel(ctx, input.channel, { kinds: TEXT_KINDS, exact: true }));
      const filtered = match.filter !== "any" || match.contains !== "" || author !== null;
      scan = filtered ? SCAN_MAX : Math.min(SCAN_MAX, input.count + input.keep_newest + PAGE);
      const { doomed, stoppedBy, seen } = await findDoomed(ctx, channel, match, { count: input.count, keep: input.keep_newest, scan });
      stops.add(stoppedBy);
      looked = seen;
      if (doomed.length) areas.push({ channel: channel.id, ids: doomed.map((m) => m.id) });
    }
    if (!areas.length) throw new ToolRefusal("not_found", nothingFound(stops, scan, looked, everywhere));
    const fewer = areas.reduce((n, area) => n + area.ids.length, 0) < input.count;
    if (fewer) warnings.push(...stoppedLine(stops, scan, everywhere));
    const step = purgeStep({ areas, match, keep: input.keep_newest, lost: 0 }, warnings);
    // one channel, read to its end: the smaller number needs no other reason
    return fewer && !everywhere && stops.has(null) ? { ...step, summary: `${step.summary} (all there are to delete; up to ${input.count} were asked for)` } : step;
  },
  async recheck(prepared, ctx) {
    const { areas, match, keep, spread } = prepared.input;
    // who wrote them comes first: they may have joined the staff since
    if (match.author && match.author !== ctx.member.id) requireAuthor(ctx, await freshMember(ctx, match.author));
    const left: Area[] = [];
    // one channel that is gone or closed to them now doesn't keep the rest of a sweep from running
    const lost: ToolRefusal[] = [];
    const lose = (err: unknown): null => {
      if (!(err instanceof ToolRefusal)) throw err;
      lost.push(err);
      return null;
    };
    for (const area of areas) {
      const live = ctx.guild.channels.cache.get(area.channel);
      const channel = await purgeable(ctx, live, live && spread ? spreadPerms(live) : PURGE_PERMS).catch(lose);
      if (!channel) continue;
      const ids = spread ? await withoutPins(ctx, channel, area.ids).catch(lose) : (await stillThere(ctx, channel, area.ids)).filter((m) => matches(ctx, m, match)).map((m) => m.id);
      if (ids?.length) left.push({ channel: area.channel, ids });
    }
    if (!left.length) throw lost[0] ?? new ToolRefusal("drift", "Those messages are already gone.");
    return purgeStep({ areas: left, match, keep, lost: lost.length, ...(spread ? { spread } : {}) }, prepared.warnings ?? []);
  },
  async execute({ input, count }, ctx) {
    const total = count ?? 0;
    if (input.spread) return executeSpread(ctx, input, total);
    const gone: string[] = [];
    let error: string | null = null;
    let first = true;
    /** some may be deleted already: say how many rather than fail as if nothing happened */
    const endEarly = (err: unknown): void => {
      if (!gone.length) throw err;
      error = err instanceof ToolRefusal ? cut(err.reason, 200) : `Discord refused the rest: ${cut(err instanceof Error ? err.message : String(err), 100)}`;
    };
    outer: for (const area of input.areas) {
      if (ctx.signal.aborted) break;
      const channel = ctx.guild.channels.cache.get(area.channel);
      if (!channel?.isTextBased()) continue;
      const live = await stillThere(ctx, channel, area.ids).catch(endEarly);
      if (!live) break;
      const known = new Set(live.filter((m) => matches(ctx, m, input.match)).map((m) => m.id));
      const doomed = area.ids.filter((id) => known.has(id));
      for (let i = 0; i < doomed.length; i += PAGE) {
        if (ctx.signal.aborted) break outer;
        if (!first) await new Promise((resolve) => setTimeout(resolve, CHUNK_GAP_MS));
        first = false;
        const chunk = doomed.slice(i, i + PAGE);
        try {
          await deleteChunk(ctx, area.channel, chunk);
          gone.push(...chunk);
        } catch (err) {
          if (discordCode(err) === 10008) continue;
          endEarly(err);
          break outer;
        }
        ctx.progress(`Deleted ${gone.length}/${total} messages`);
        await saveProgress(ctx, gone);
      }
    }
    const where = mentions(input.areas.map((a) => a.channel), "#");
    const missed = total - gone.length;
    const why = ctx.signal.aborted ? "stopped" : (error ?? "already gone");
    const lost = input.lost ? `; ${plural(input.lost, "channel")} left out: gone, or you or ZARU can't clear messages there any more` : "";
    return {
      ok: gone.length > 0,
      summary: gone.length ? `deleted ${plural(gone.length, "message")} in ${where}${missed > 0 ? ` (${missed} not deleted: ${why})` : ""}${lost}` : `nothing was deleted in ${where}: ${why}`,
      data: { deleted: gone.length, bound: total },
    };
  },
  redact: (input) => ({
    channels: input.areas.map((area) => ({ channel: area.channel, count: area.ids.length, first: area.ids.slice(0, 5) })),
    filter: input.match.filter,
    author: input.match.author,
    contains: input.match.contains,
    keep: input.keep,
  }),
};

// ───────────────────────────────────────────────────────────── delete_message

const deleteInput = z.object({ message: z.string(), reason: z.string() }).strict();
type DeleteStep = { channel: string; message: string; author: string; reason: string };

async function requireDeletable(ctx: ToolContext, message: Message): Promise<void> {
  refuseLogChannel(ctx, message.channel as GuildBasedChannel);
  await requireChannelPerms(ctx, message.channel as GuildBasedChannel, ["ManageMessages"]);
  const own = await zaruPostRefusal(ctx, message);
  if (own) throw new ToolRefusal("protected", own);
  if (!message.deletable) throw new ToolRefusal("unsupported", "Discord doesn't let anyone delete that message.");
}

const deleteMessage: AgentTool<z.infer<typeof deleteInput>, DeleteStep> = {
  name: "delete_message",
  group: "messages",
  description:
    "Delete one message (anyone's) by link or id. A short copy goes to the mod log. Goes on the approval card. ZARU's own system posts (cards, panels, logs, cases, welcome posts) can't be deleted this way.",
  inputSchema: toolSchema({ message: p.str('A message link, a message id in this channel, or "last" for the newest message by a person here'), reason: p.str(reasonRef()) }),
  input: deleteInput,
  modes: MODES,
  minRank: "mod",
  askerPerms: [],
  botPerms: [],
  risk: "confirm",
  commands: commandFamily("purge"),
  targetRule: "none",
  mfa: true,
  async prepare(input, ctx) {
    const message = await resolveMessage(ctx, input.message, { last: "human" });
    await requireDeletable(ctx, message);
    const reason = cleanReason(input.reason);
    // the mod log gets this line too when the step fails or expires
    const quote = await mayQuote(message as Message<true>, ctx.settings);
    return {
      input: { channel: message.channelId, message: message.id, author: message.author.id, reason },
      summary: quote ? withReason(`delete a message by <@${message.author.id}> in <#${message.channelId}>`, reason) : `delete a message in <#${message.channelId}>`,
      risk: "confirm",
      targets: [targetOf(message)],
      irreversible: "a deleted message can't be brought back",
      // the link, not the words: the card may be read where the message can't be
      warnings: [`🔗 ${message.url}`, ...(message.pinned ? ["It is pinned."] : []), ...(quote || !reason ? [] : [`ℹ️ Reason: ${reason}`])],
      effect: stepEffect({ destroys: true }),
      velocity: [{ kind: "messages", established: 1, fresh: 0 }],
    };
  },
  async execute({ input }, ctx) {
    const channel = ctx.guild.channels.cache.get(input.channel);
    if (!channel?.isTextBased()) return { ok: false, summary: "that channel is gone" };
    const message = await channel.messages.fetch(input.message);
    const copy = message.content.trim() || (message.attachments.size ? `(${plural(message.attachments.size, "attachment")})` : "(no text)");
    const quote = await mayQuote(message as Message<true>, ctx.settings);
    await ctx.client.rest.delete(Routes.channelMessage(input.channel, input.message), { reason: auditReason(ctx.auditReason, input.reason) });
    const line = quote
      ? `<@${input.author}>'s message in <#${input.channel}>, deleted for <@${ctx.member.id}>${input.reason ? ` (${label(input.reason, 200)})` : ""}:\n${label(copy, 200)}`
      : `A message in <#${input.channel}>, deleted for <@${ctx.member.id}>; its author and text aren't shown, because this log has other readers`;
    await logLine(ctx.guild, ctx.settings, "Message deleted", line).catch(() => undefined);
    return { ok: true, summary: `deleted a message ${quote ? `by <@${input.author}> ` : ""}in <#${input.channel}>` };
  },
  redact: (input): JsonValue => ({ ...input }),
};

export const PURGE_TOOLS = [purgeMessages, deleteMessage];
