// Checks every followed creator and feed on a schedule and announces what's new. YouTube and RSS are read as
// feeds (no API key); Twitch and Kick are asked who is live through their public APIs when the host has app
// credentials. Each subscription remembers what it already announced, so a restart never repeats a post.
import { and, eq, gte, inArray, isNull, lt, or } from "drizzle-orm";
import { EmbedBuilder, RESTJSONErrorCodes } from "discord.js";
import { feedSubscriptions, type FeedKind } from "@knox/db";
import type { KnoxClient } from "../../client.js";
import { logger } from "../../logger.js";
import { logLine } from "../../modules/moderation/lib/modlog.js";
import { HttpError, fetchText } from "./http.js";
import { parseFeed, type FeedDoc } from "./rss.js";
import { youtubeFeedUrl } from "./youtube.js";
import { fetchBlueskyFeed } from "./bluesky.js";
import { twitchConfigured, twitchStreams, twitchThumbnail } from "./twitch.js";
import { kickChannels, kickConfigured, kickUrl } from "./kick.js";
import { renderAlert, type AlertVars } from "./template.js";
import { SourceError } from "./errors.js";
import { Backoff, PAUSE_AFTER_FAILURES, PAUSED_RETRY_MS, SEEN_HISTORY, isDue, isFirstCheck, pausedItself, planFeedCheck } from "./plan.js";

export type FeedSubscription = typeof feedSubscriptions.$inferSelect;

/** how often each kind is checked; streams more often so "live" lands within a couple of minutes */
export const CHECK_INTERVAL_MS: Record<FeedKind, number> = {
  youtube: 5 * 60_000,
  rss: 5 * 60_000,
  twitch: 2 * 60_000,
  kick: 2 * 60_000,
  bluesky: 5 * 60_000,
};
const FEED_CONCURRENCY = 4;

export type LiveInfo = {
  /** the stream's id (Twitch) or start time (Kick): a new one means a new broadcast */
  id: string;
  title: string;
  url: string;
  author: string;
  game: string;
  viewers: number;
  startedAt: Date | null;
  thumbnail: string | null;
  color: number;
};

/** the current items of a YouTube channel or an RSS/Atom feed */
export async function fetchFeedDoc(kind: FeedKind, source: string): Promise<FeedDoc> {
  if (kind === "bluesky") return fetchBlueskyFeed(source);
  const url = kind === "youtube" ? youtubeFeedUrl(source) : source;
  const xml = await fetchText(url, { publicOnly: kind === "rss" });
  return parseFeed(xml);
}

/** who is live among these Twitch logins or Kick slugs, keyed by lower-case name */
export async function fetchLive(kind: "twitch" | "kick", names: string[]): Promise<Map<string, LiveInfo>> {
  const out = new Map<string, LiveInfo>();
  if (kind === "twitch") {
    for (const [login, s] of await twitchStreams(names)) {
      out.set(login, {
        id: s.id,
        title: s.title || "Live",
        url: `https://www.twitch.tv/${s.user_login}`,
        author: s.user_name || s.user_login,
        game: s.game_name || "Just Chatting",
        viewers: s.viewer_count ?? 0,
        startedAt: s.started_at ? new Date(s.started_at) : null,
        thumbnail: s.thumbnail_url ? twitchThumbnail(s.thumbnail_url) : null,
        color: 0x9146ff,
      });
    }
    return out;
  }
  for (const [slug, c] of await kickChannels(names)) {
    if (!c.stream?.is_live) continue;
    out.set(slug, {
      id: c.stream.start_time || `${slug}:${new Date().toISOString().slice(0, 13)}`,
      title: c.stream_title || "Live",
      url: kickUrl(c.slug),
      author: c.slug,
      game: c.category?.name || "Just Chatting",
      viewers: c.stream.viewer_count ?? 0,
      startedAt: c.stream.start_time ? new Date(c.stream.start_time) : null,
      thumbnail: c.stream.thumbnail || null,
      color: 0x53fc18,
    });
  }
  return out;
}

export function streamEmbed(info: LiveInfo) {
  const embed = new EmbedBuilder()
    .setColor(info.color)
    .setAuthor({ name: info.author.slice(0, 256) })
    .setTitle(info.title.slice(0, 256))
    .setURL(info.url)
    .addFields(
      { name: "Playing", value: info.game.slice(0, 100), inline: true },
      { name: "Viewers", value: String(info.viewers), inline: true },
    );
  if (info.thumbnail) embed.setImage(info.thumbnail);
  if (info.startedAt) embed.setTimestamp(info.startedAt);
  return embed;
}

/** posts one alert for a subscription; false when the channel is gone or unreadable */
export async function announce(
  client: KnoxClient,
  sub: FeedSubscription,
  vars: Omit<AlertVars, "role" | "server">,
  embed?: EmbedBuilder,
  ping = true,
): Promise<boolean> {
  const guild = client.guilds.cache.get(sub.guildId);
  if (!guild) return false;
  const channel = await guild.channels.fetch(sub.channelId).catch(() => null);
  if (!channel || !channel.isTextBased() || channel.isDMBased()) return false;
  const roleId = ping ? sub.pingRoleId : null;
  const everyone = roleId === guild.id;
  const role = roleId ? (everyone ? "@everyone" : `<@&${roleId}>`) : "";
  const content = renderAlert(sub.template, sub.kind, { ...vars, role, server: guild.name });
  await channel.send({
    content,
    embeds: embed ? [embed] : [],
    allowedMentions: roleId ? (everyone ? { parse: ["everyone"] } : { roles: [roleId] }) : { parse: [] },
  });
  return true;
}

let polling = false;

/** called every job tick; only subscriptions whose interval has passed are checked */
export async function pollFeeds(client: KnoxClient) {
  if (polling) return;
  polling = true;
  try {
    const shortest = Math.min(...Object.values(CHECK_INTERVAL_MS));
    const candidates = await client.db
      .select()
      .from(feedSubscriptions)
      .where(
        or(
          and(
            eq(feedSubscriptions.paused, false),
            or(isNull(feedSubscriptions.lastCheckedAt), lt(feedSubscriptions.lastCheckedAt, new Date(Date.now() - shortest))),
          ),
          // feeds that paused themselves after failing get another try now and then, and resume once they work
          and(
            eq(feedSubscriptions.paused, true),
            gte(feedSubscriptions.failures, PAUSE_AFTER_FAILURES),
            lt(feedSubscriptions.lastCheckedAt, new Date(Date.now() - PAUSED_RETRY_MS)),
          ),
        ),
      );
    const now = Date.now();
    const due: FeedSubscription[] = [];
    for (const sub of candidates) {
      // failing feeds are checked less and less often (see checkDelay), so an outage doesn't burn through the pause limit
      if (!isDue(sub, CHECK_INTERVAL_MS[sub.kind], now)) continue;
      if (!client.guilds.cache.has(sub.guildId)) continue;
      const cached = await client.guildConfig.get(sub.guildId);
      if (!cached.settings.moduleFlags.alerts) continue;
      due.push(sub);
    }
    if (!due.length) return;
    await Promise.all([
      checkFeeds(client, due.filter((s) => s.kind === "youtube" || s.kind === "rss" || s.kind === "bluesky")),
      checkStreams(client, due.filter((s) => s.kind === "twitch"), "twitch"),
      checkStreams(client, due.filter((s) => s.kind === "kick"), "kick"),
    ]);
  } catch (err) {
    logger.warn({ err }, "feed poll failed");
  } finally {
    polling = false;
  }
}

async function checkFeeds(client: KnoxClient, subs: FeedSubscription[]) {
  for (let i = 0; i < subs.length; i += FEED_CONCURRENCY) {
    await Promise.all(subs.slice(i, i + FEED_CONCURRENCY).map((sub) => checkFeed(client, sub)));
  }
}

async function checkFeed(client: KnoxClient, sub: FeedSubscription) {
  try {
    if (!(await channelExists(client, sub))) {
      await recordFailure(client, sub, new ChannelGoneError());
      return;
    }
    const doc = await fetchFeedDoc(sub.kind, sub.source);
    // nothing remembered and no check gone through yet: it was added without a look at the feed (the dashboard does
    // that), so this check only learns what's there and posts start from the next new item, as /feed add promises
    const plan = planFeedCheck(sub.seenIds, doc.items, Date.now(), isFirstCheck(sub));
    // remember everything new before posting, so a slow send can't repeat on the next tick (and skip rewriting
    // the list when nothing changed, which is most checks)
    const unchanged = plan.seen.length === sub.seenIds.length && plan.seen.every((id, i) => id === sub.seenIds[i]);
    await client.db
      .update(feedSubscriptions)
      .set({ lastCheckedAt: new Date(), ...(unchanged ? {} : { seenIds: plan.seen }) })
      .where(eq(feedSubscriptions.id, sub.id));
    const unposted = new Set<string>();
    let postError: unknown = null;
    for (const item of plan.post) {
      const posted = await announce(client, sub, { title: item.title, url: item.url, author: item.author || sub.label, game: "", viewers: "" }).catch(
        (err: unknown) => {
          postError = err;
          return false;
        },
      );
      if (!posted) unposted.add(item.id);
    }
    if (unposted.size) {
      // forget what didn't go out, so the next check tries it again, and count it: a channel that keeps refusing
      // the alerts pauses the feed instead of silently eating every post
      await recordFailure(client, sub, new PostFailedError(postError), { seenIds: plan.seen.filter((id) => !unposted.has(id)) });
      return;
    }
    await recordSuccess(client, sub);
  } catch (err) {
    await recordFailure(client, sub, err);
  }
}

/** the alert channel was deleted, or ZARU can no longer see it */
class ChannelGoneError extends Error {
  constructor() {
    super("the alert channel is gone or hidden from ZARU");
    this.name = "ChannelGoneError";
  }
}

/** the alert couldn't be posted: the channel can't be read, or Discord refused the message (permissions, limits) */
class PostFailedError extends Error {
  constructor(cause: unknown) {
    super("the alert couldn't be posted", { cause });
    this.name = "PostFailedError";
  }
}

/** false only when Discord says the alert channel no longer exists; anything unclear is left to the post itself */
async function channelExists(client: KnoxClient, sub: FeedSubscription): Promise<boolean> {
  const guild = client.guilds.cache.get(sub.guildId);
  if (!guild || guild.channels.cache.has(sub.channelId)) return true;
  return guild.channels.fetch(sub.channelId).then(
    (channel) => Boolean(channel),
    (err: { code?: unknown }) => err?.code !== RESTJSONErrorCodes.UnknownChannel,
  );
}

/** one Twitch or Kick request covers every feed of that kind, so its failures back off for all of them together */
const liveBackoff: Record<"twitch" | "kick", Backoff> = { twitch: new Backoff(), kick: new Backoff() };

async function checkStreams(client: KnoxClient, subs: FeedSubscription[], kind: "twitch" | "kick") {
  if (!subs.length) return;
  const configured = kind === "twitch" ? twitchConfigured() : kickConfigured();
  if (!configured) {
    // no app credentials on this host: nothing to ask, but don't retry every tick
    await client.db
      .update(feedSubscriptions)
      .set({ lastCheckedAt: new Date() })
      .where(inArray(feedSubscriptions.id, subs.map((s) => s.id)));
    return;
  }
  const backoff = liveBackoff[kind];
  if (!backoff.ready()) return;
  const names = [...new Set(subs.map((s) => s.source.toLowerCase()))];
  let live: Map<string, LiveInfo>;
  try {
    live = await fetchLive(kind, names);
    backoff.succeed();
  } catch (err) {
    // wrong app credentials or the API being down says nothing about any one channel: back off for all of them
    // instead of counting it against each feed, which used to pause every stream feed for good
    const failures = backoff.fail();
    if (failures === 1 || failures % 10 === 0) logger.warn({ err, kind, failures }, "live check failed; backing off");
    await client.db
      .update(feedSubscriptions)
      .set({ lastCheckedAt: new Date() })
      .where(inArray(feedSubscriptions.id, subs.map((s) => s.id)));
    return;
  }
  for (const sub of subs) {
    if (!(await channelExists(client, sub))) {
      await recordFailure(client, sub, new ChannelGoneError());
      continue;
    }
    const info = live.get(sub.source.toLowerCase());
    const announced = info ? sub.seenIds.includes(info.id) : false;
    await client.db
      .update(feedSubscriptions)
      .set({
        live: Boolean(info),
        lastCheckedAt: new Date(),
        ...(info && !announced ? { seenIds: [...sub.seenIds, info.id].slice(-SEEN_HISTORY) } : {}),
      })
      .where(eq(feedSubscriptions.id, sub.id));
    if (info && !announced) {
      let postError: unknown = null;
      const posted = await announce(
        client,
        sub,
        { title: info.title, url: info.url, author: info.author, game: info.game, viewers: String(info.viewers) },
        streamEmbed(info),
      ).catch((err: unknown) => {
        postError = err;
        return false;
      });
      if (!posted) {
        // not marked as announced, so the next check (while they're still live) tries again
        await recordFailure(client, sub, new PostFailedError(postError), { seenIds: sub.seenIds });
        continue;
      }
    }
    await recordSuccess(client, sub);
  }
}

/** a check (or its posts) failed: count it, and pause the feed once it has failed too often in a row */
async function recordFailure(
  client: KnoxClient,
  sub: FeedSubscription,
  err: unknown,
  patch: Partial<typeof feedSubscriptions.$inferInsert> = {},
) {
  const failures = sub.failures + 1;
  const pauseNow = !sub.paused && failures >= PAUSE_AFTER_FAILURES;
  await client.db
    .update(feedSubscriptions)
    // paused is only ever set here, never cleared, so a pause someone makes meanwhile isn't undone
    .set({ ...patch, failures, lastCheckedAt: new Date(), ...(pauseNow ? { paused: true } : {}) })
    .where(eq(feedSubscriptions.id, sub.id));
  logger.debug({ err, sub: sub.id, kind: sub.kind, failures }, "feed check failed");
  if (!pauseNow) return;
  const guild = client.guilds.cache.get(sub.guildId);
  if (!guild) return;
  const cached = await client.guildConfig.get(guild.id);
  await logLine(
    guild,
    cached.settings,
    "Feed paused",
    `#${sub.id} **${sub.label}** (${sub.kind}) failed ${failures} checks in a row (${failureReason(err)}) and was paused. ` +
      `ZARU tries it again every ${PAUSED_RETRY_MS / 3_600_000} hours and resumes it once it works; /feed resume number:${sub.id} checks it now.`,
    0xff5c5c,
  );
}

/** a check went through: clear the failure count, and resume a feed that had paused itself */
async function recordSuccess(client: KnoxClient, sub: FeedSubscription) {
  if (!sub.failures && !sub.paused) return;
  const resumed = pausedItself(sub);
  await client.db
    .update(feedSubscriptions)
    .set({ failures: 0, paused: false })
    // a feed someone paused by hand while this check ran stays paused
    .where(and(eq(feedSubscriptions.id, sub.id), or(eq(feedSubscriptions.paused, false), gte(feedSubscriptions.failures, PAUSE_AFTER_FAILURES))));
  if (!resumed) return;
  const guild = client.guilds.cache.get(sub.guildId);
  if (!guild) return;
  const cached = await client.guildConfig.get(guild.id);
  await logLine(guild, cached.settings, "Feed resumed", `#${sub.id} **${sub.label}** (${sub.kind}) works again, so its alerts are back on.`, 0x3ba55d);
}

/** a short, admin-facing reason for the pause notice */
function failureReason(err: unknown): string {
  if (err instanceof ChannelGoneError) return "its alert channel is gone";
  if (err instanceof HttpError) return `the source answered HTTP ${err.status}`;
  if (err instanceof SourceError) return err.message.replace(/\.$/, "");
  if (err instanceof PostFailedError) return "ZARU couldn't post in its channel";
  return "the source didn't answer";
}
