import { describe, expect, it } from "vitest";
import {
  Backoff,
  MAX_BACKOFF_MS,
  MAX_ITEM_AGE_MS,
  MAX_TRACKED_ITEMS,
  PAUSED_RETRY_MS,
  PAUSE_AFTER_FAILURES,
  SEEN_HISTORY,
  checkDelay,
  isDue,
  isFirstCheck,
  newestFirst,
  nextSeenIds,
  pausedItself,
  planFeedCheck,
} from "./plan.js";

const NOW = Date.UTC(2026, 11, 14, 12);
const item = (id: string, hoursAgo: number | null = 1) => ({ id, publishedAt: hoursAgo === null ? null : new Date(NOW - hoursAgo * 3_600_000) });
const ids = (n: number, prefix = "i") => Array.from({ length: n }, (_, i) => `${prefix}${i}`);

describe("nextSeenIds", () => {
  it("never forgets an id the feed still lists, however long the feed is", () => {
    // 100 items in the feed: the old 60-entry window forgot the oldest 40 and announced them again
    const feed = ids(100); // newest first
    const seen = nextSeenIds([], feed);
    expect(new Set(seen)).toEqual(new Set(feed));
    expect(seen.at(-1)).toBe("i0"); // newest last
    expect(nextSeenIds(seen, feed)).toEqual(seen);
  });

  it("keeps a short history of ids that dropped out of the feed", () => {
    const gone = ids(SEEN_HISTORY + 10, "old");
    const seen = nextSeenIds(gone, ["new"]);
    expect(seen).toHaveLength(SEEN_HISTORY + 1);
    expect(seen).toContain("old69");
    expect(seen).not.toContain("old0");
    expect(seen.at(-1)).toBe("new");
  });
});

describe("planFeedCheck", () => {
  it("posts new recent items oldest first, at most three", () => {
    const items = [item("e", 1), item("d", 2), item("c", 3), item("b", 4), item("a", 5)];
    const plan = planFeedCheck(["a"], items, NOW);
    expect(plan.post.map((i) => i.id)).toEqual(["c", "d", "e"]);
    expect(plan.seen).toEqual(["a", "b", "c", "d", "e"]);
  });

  it("remembers but doesn't post items that are days old", () => {
    const plan = planFeedCheck([], [item("new", 1), item("ancient", MAX_ITEM_AGE_MS / 3_600_000 + 1)], NOW);
    expect(plan.post.map((i) => i.id)).toEqual(["new"]);
    expect(plan.seen).toContain("ancient");
  });

  it("posts undated items", () => {
    expect(planFeedCheck([], [item("x", null)], NOW).post).toHaveLength(1);
  });

  it("posts nothing on a first check, only remembers (dashboard-added feeds)", () => {
    const plan = planFeedCheck([], [item("b"), item("a")], NOW, true);
    expect(plan.post).toEqual([]);
    expect(plan.seen).toEqual(["a", "b"]);
  });

  it("doesn't re-announce a long feed's old items on later checks", () => {
    const feed = ids(150).map((id) => item(id, null));
    const first = planFeedCheck([], feed, NOW, true);
    const second = planFeedCheck(first.seen, feed, NOW);
    expect(second.post).toEqual([]);
    const third = planFeedCheck(second.seen, [item("fresh", null), ...feed], NOW);
    expect(third.post.map((i) => i.id)).toEqual(["fresh"]);
  });

  it("posts an id the feed lists twice only once", () => {
    expect(planFeedCheck([], [item("dup"), item("dup")], NOW).post).toHaveLength(1);
  });

  it("ignores items past the tracked limit, so they can't look new forever", () => {
    const feed = ids(MAX_TRACKED_ITEMS + 50).map((id) => item(id, null));
    const first = planFeedCheck([], feed, NOW, true);
    expect(first.seen).toHaveLength(MAX_TRACKED_ITEMS);
    expect(planFeedCheck(first.seen, feed, NOW).post).toEqual([]);
  });

  it("posts a new item at the end of a long feed listed oldest first", () => {
    // 350 items, oldest first: i0 is 400 hours old, i349 is 51 hours old
    const feed = ids(350).map((id, i) => item(id, 400 - i));
    const first = planFeedCheck([], feed, NOW, true);
    expect(first.seen).toHaveLength(MAX_TRACKED_ITEMS);
    expect(first.seen).toContain("i349");
    const second = planFeedCheck(first.seen, [...feed, item("new", 1)], NOW);
    expect(second.post.map((i) => i.id)).toEqual(["new"]);
    expect(second.seen.at(-1)).toBe("new");
  });

  it("posts the newest new items of an oldest-first feed, oldest first", () => {
    const feed = [item("a", 10), item("b", 9), item("c", 5), item("d", 4), item("e", 3), item("f", 2)];
    expect(planFeedCheck(["a", "b"], feed, NOW).post.map((i) => i.id)).toEqual(["d", "e", "f"]);
  });
});

describe("newestFirst", () => {
  it("leaves a newest-first feed alone, even with an old pinned item on top", () => {
    const feed = [item("pinned", 5_000), item("c", 1), item("b", 2), item("a", 3)];
    expect(newestFirst(feed)).toBe(feed);
  });

  it("turns an oldest-first feed around, undated items and all", () => {
    const feed = [item("a", 3), item("x", null), item("b", 2), item("c", 1)];
    expect(newestFirst(feed).map((i) => i.id)).toEqual(["c", "b", "x", "a"]);
  });

  it("leaves an undated feed in its own order", () => {
    const feed = [item("b", null), item("a", null)];
    expect(newestFirst(feed)).toBe(feed);
  });
});

describe("isFirstCheck", () => {
  const checked = new Date(NOW);

  it("is a first check while nothing is remembered and no check has gone through", () => {
    expect(isFirstCheck({ seenIds: [], lastCheckedAt: null, failures: 0 })).toBe(true);
    // the dashboard added it and its first try failed: the next good check still only learns the feed
    expect(isFirstCheck({ seenIds: [], lastCheckedAt: checked, failures: 2 })).toBe(true);
  });

  it("isn't once a check went through or something is remembered", () => {
    // checked fine and found empty: its first item is news
    expect(isFirstCheck({ seenIds: [], lastCheckedAt: checked, failures: 0 })).toBe(false);
    expect(isFirstCheck({ seenIds: ["a"], lastCheckedAt: null, failures: 0 })).toBe(false);
    expect(isFirstCheck({ seenIds: ["a"], lastCheckedAt: checked, failures: 3 })).toBe(false);
  });
});

describe("scheduling", () => {
  const base = 5 * 60_000;
  const at = (minutesAgo: number) => new Date(NOW - minutesAgo * 60_000);

  it("checks a healthy feed every interval and backs a failing one off up to an hour", () => {
    expect(checkDelay({ paused: false, failures: 0 }, base)).toBe(base);
    expect(checkDelay({ paused: false, failures: 1 }, base)).toBe(2 * base);
    expect(checkDelay({ paused: false, failures: 3 }, base)).toBe(8 * base);
    expect(checkDelay({ paused: false, failures: 19 }, base)).toBe(MAX_BACKOFF_MS);
  });

  it("is due once the delay has passed, and right away when never checked", () => {
    expect(isDue({ paused: false, failures: 0, lastCheckedAt: null }, base, NOW)).toBe(true);
    expect(isDue({ paused: false, failures: 0, lastCheckedAt: at(4) }, base, NOW)).toBe(false);
    expect(isDue({ paused: false, failures: 0, lastCheckedAt: at(5) }, base, NOW)).toBe(true);
    expect(isDue({ paused: false, failures: 2, lastCheckedAt: at(10) }, base, NOW)).toBe(false);
    expect(isDue({ paused: false, failures: 2, lastCheckedAt: at(20) }, base, NOW)).toBe(true);
  });

  it("retries a feed that paused itself every few hours, but never one someone paused", () => {
    const selfPaused = { paused: true, failures: PAUSE_AFTER_FAILURES };
    expect(pausedItself(selfPaused)).toBe(true);
    expect(isDue({ ...selfPaused, lastCheckedAt: at(60) }, base, NOW)).toBe(false);
    expect(isDue({ ...selfPaused, lastCheckedAt: new Date(NOW - PAUSED_RETRY_MS) }, base, NOW)).toBe(true);
    const byHand = { paused: true, failures: 2 };
    expect(pausedItself(byHand)).toBe(false);
    expect(isDue({ ...byHand, lastCheckedAt: new Date(NOW - 10 * PAUSED_RETRY_MS) }, base, NOW)).toBe(false);
  });
});

describe("Backoff", () => {
  it("doubles the wait per failure up to the cap and clears on success", () => {
    const backoff = new Backoff(60_000, 5 * 60_000);
    expect(backoff.ready(NOW)).toBe(true);
    expect(backoff.fail(NOW)).toBe(1);
    expect(backoff.ready(NOW + 59_999)).toBe(false);
    expect(backoff.ready(NOW + 60_000)).toBe(true);
    backoff.fail(NOW); // 2 min
    backoff.fail(NOW); // 4 min
    backoff.fail(NOW); // capped at 5 min
    expect(backoff.ready(NOW + 4 * 60_000)).toBe(false);
    expect(backoff.ready(NOW + 5 * 60_000)).toBe(true);
    backoff.succeed();
    expect(backoff.ready(NOW)).toBe(true);
  });
});
