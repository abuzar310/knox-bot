// The bookkeeping half of a feed check, kept apart from Discord and the database so it can be tested: what a feed
// remembers, what gets posted, when a feed is due again and how failures back off.

/** at most this many posts per check, so a feed that dumps its archive doesn't flood a channel */
export const MAX_POSTS_PER_CHECK = 3;
/** items older than this are remembered but not announced (feeds re-surface old entries) */
export const MAX_ITEM_AGE_MS = 3 * 24 * 60 * 60_000;
/** ids that dropped out of a feed are kept this long (in entries), in case the feed brings them back */
export const SEEN_HISTORY = 60;
/** only a feed's newest items this many are looked at; a feed listing its whole archive can't grow the row forever */
export const MAX_TRACKED_ITEMS = 300;
/** failed checks in a row before a feed pauses itself and the server is told */
export const PAUSE_AFTER_FAILURES = 20;
/** a failing feed's checks spread out, doubling per failure, up to this */
export const MAX_BACKOFF_MS = 60 * 60_000;
/** a feed that paused itself is tried again this often, and resumes on its own once it works */
export const PAUSED_RETRY_MS = 6 * 60 * 60_000;

type Item = { id: string; publishedAt: Date | null };

/**
 * what a feed remembers after a check: every id it lists right now (newest last), plus the latest ids that dropped
 * out of it. Ids still in the feed are never forgotten, so a long feed can't push its own items out of memory and
 * get them announced again.
 */
export function nextSeenIds(previous: readonly string[], currentNewestFirst: readonly string[]): string[] {
  const current = [...new Set(currentNewestFirst)].slice(0, MAX_TRACKED_ITEMS).reverse();
  const inFeed = new Set(current);
  return [...previous.filter((id) => !inFeed.has(id)).slice(-SEEN_HISTORY), ...current];
}

/**
 * a feed's items newest first. Most feeds list them that way, but some podcast and archive feeds list oldest first;
 * their dates give that away, and a feed that's mostly ascending is turned around so its newest items are the ones
 * tracked. Adjacent pairs are counted (not just first against last), so one old pinned item at the top doesn't flip
 * a normal feed.
 */
export function newestFirst<T extends Item>(items: readonly T[]): readonly T[] {
  let ascending = 0;
  let descending = 0;
  let previous: number | null = null;
  for (const item of items) {
    if (!item.publishedAt) continue;
    const time = item.publishedAt.getTime();
    if (previous !== null && time > previous) ascending++;
    else if (previous !== null && time < previous) descending++;
    previous = time;
  }
  return ascending > descending ? [...items].reverse() : items;
}

/**
 * one check of a feed: the ids to remember and the items to post, oldest first. On a first check nothing is posted,
 * only remembered, so a feed added without a look at it (the dashboard adds them that way) starts from now instead
 * of posting its last few items.
 */
export function planFeedCheck<T extends Item>(
  previous: readonly string[],
  items: readonly T[],
  now: number,
  firstCheck = false,
): { seen: string[]; post: T[] } {
  const tracked = newestFirst(items).slice(0, MAX_TRACKED_ITEMS);
  const known = new Set(previous);
  const seen = nextSeenIds(previous, tracked.map((item) => item.id));
  if (firstCheck) return { seen, post: [] };
  const fresh: T[] = [];
  for (const item of tracked) {
    if (known.has(item.id)) continue;
    known.add(item.id); // the same id twice in one feed is posted once
    if (!item.publishedAt || now - item.publishedAt.getTime() < MAX_ITEM_AGE_MS) fresh.push(item);
  }
  return { seen, post: fresh.slice(0, MAX_POSTS_PER_CHECK).reverse() };
}

type Schedule = { paused: boolean; failures: number; lastCheckedAt: Date | null };

/**
 * no check of this feed has gone through yet: nothing remembered, and either never checked or failing ever since
 * (a failed check still sets lastCheckedAt). Its first good check only learns what's there, so a dashboard-added
 * feed whose first try hit a network blip doesn't post its old items once it works. A feed really checked and found
 * empty had its failures cleared by that check, so its first item still posts.
 */
export function isFirstCheck(sub: Pick<Schedule, "failures" | "lastCheckedAt"> & { seenIds: readonly string[] }): boolean {
  return sub.seenIds.length === 0 && (!sub.lastCheckedAt || sub.failures > 0);
}

/** paused because it kept failing, not by someone on purpose (a manual pause leaves the failure count alone) */
export function pausedItself(sub: Pick<Schedule, "paused" | "failures">): boolean {
  return sub.paused && sub.failures >= PAUSE_AFTER_FAILURES;
}

/** how long after its last check a feed is due again: its kind's interval, doubled per failure in a row */
export function checkDelay(sub: Pick<Schedule, "paused" | "failures">, baseMs: number): number {
  if (sub.paused) return PAUSED_RETRY_MS;
  return Math.min(baseMs * 2 ** Math.min(sub.failures, 10), Math.max(baseMs, MAX_BACKOFF_MS));
}

/** whether a feed should be checked now; a feed someone paused waits for /feed resume or the dashboard */
export function isDue(sub: Schedule, baseMs: number, now: number): boolean {
  if (sub.paused && !pausedItself(sub)) return false;
  if (!sub.lastCheckedAt) return true;
  return now - sub.lastCheckedAt.getTime() >= checkDelay(sub, baseMs);
}

/** waits that double after each failure in a row, for a service every feed of a kind shares (Twitch, Kick) */
export class Backoff {
  private failures = 0;
  private until = 0;

  constructor(
    private readonly baseMs = 60_000,
    private readonly maxMs = 30 * 60_000,
  ) {}

  ready(now = Date.now()): boolean {
    return now >= this.until;
  }

  /** records a failure and returns how many there have been in a row */
  fail(now = Date.now()): number {
    this.failures += 1;
    this.until = now + Math.min(this.baseMs * 2 ** (this.failures - 1), this.maxMs);
    return this.failures;
  }

  succeed(): void {
    this.failures = 0;
    this.until = 0;
  }
}
