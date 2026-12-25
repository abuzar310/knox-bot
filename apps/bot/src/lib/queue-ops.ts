export type QueueTrack = {
  url: string;
  title: string;
  youtubeUrl?: string;
};

export function trackKey(track: QueueTrack) {
  return (track.youtubeUrl || track.url || track.title).trim().toLowerCase();
}

export function moveQueueItem<T>(queue: T[], fromPos: number, toPos: number): T | null {
  const from = fromPos - 1;
  const to = toPos - 1;
  if (from < 0 || from >= queue.length || to < 0 || to >= queue.length) return null;
  const [item] = queue.splice(from, 1);
  if (!item) return null;
  queue.splice(to, 0, item);
  return item;
}

export function stripQueueDupes<T extends QueueTrack>(queue: T[], current?: T | null) {
  const seen = new Set<string>();
  if (current) seen.add(trackKey(current));
  let removed = 0;
  const kept: T[] = [];
  for (const track of queue) {
    const key = trackKey(track);
    if (seen.has(key)) {
      removed += 1;
      continue;
    }
    seen.add(key);
    kept.push(track);
  }
  queue.splice(0, queue.length, ...kept);
  return removed;
}

export function isFillerTrack(track?: { requestedBy?: string } | null) {
  return track?.requestedBy === "24/7" || track?.requestedBy === "autoplay";
}

/**
 * Round-robin by requester: a new request goes into the next "round" for that person (their 1st song in round 0,
 * their 2nd in round 1, …), before the first song of a later round, and never ahead of their own earlier songs.
 * One request of several songs (a playlist) stays together.
 */
export function fairInsert<T extends { requestedBy?: string }>(queue: T[], tracks: T[]) {
  if (!tracks.length) return;
  const who = tracks[0]?.requestedBy || "";
  const seen = new Map<string, number>();
  const rounds = queue.map((item) => {
    const key = item.requestedBy || "";
    const round = seen.get(key) ?? 0;
    seen.set(key, round + 1);
    return round;
  });
  const mine = seen.get(who) ?? 0;
  let lastOwn = -1;
  queue.forEach((item, i) => {
    if ((item.requestedBy || "") === who) lastOwn = i;
  });
  const later = rounds.findIndex((round) => round > mine);
  const index = Math.max(later === -1 ? queue.length : later, lastOwn + 1);
  queue.splice(index, 0, ...tracks);
}
