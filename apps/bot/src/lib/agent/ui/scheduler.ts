// Every edit an AI message gets goes through here (design.md §3.7): at most 4 edits per 5 seconds in one channel,
// shared by all streams and cards in it. A message waiting for its turn keeps only its newest snapshot, final edits go
// before live ones, and at most two streams of a channel are live at once: the others post once, at the end.
import { logger } from "../../../logger.js";

export const EDIT_LIMIT = 4;
export const EDIT_WINDOW_MS = 5_000;
/** live snapshots may not use the last edit of a window, so a finished answer or a Stop never waits behind them */
const LIVE_LIMIT = EDIT_LIMIT - 1;
/** one message changes at most this often while it streams, so an answer grows evenly instead of in bursts */
export const LIVE_GAP_MS = 1_200;
export const MAX_LIVE_STREAMS = 2;

/** a final edit is tried again after these waits when Discord itself is failing: nothing else would ever finish that message */
const AGAIN_MS = [2_000, 8_000, 20_000];

type Pending = {
  run: () => Promise<unknown>;
  final: boolean;
  /** when it was asked for first: a newer snapshot keeps the place in the queue */
  waiters: Array<(ok: boolean) => void>;
};
type Lane = {
  /** when the edits of the last window went out */
  sent: number[];
  queue: Map<string, Pending>;
  /** messages with an edit on its way: the next one waits, so an older snapshot never lands last */
  busy: Set<string>;
  lastByKey: Map<string, number>;
  timer: ReturnType<typeof setTimeout> | null;
  streams: number;
};

const lanes = new Map<string, Lane>();

function laneOf(channelId: string): Lane {
  let lane = lanes.get(channelId);
  if (!lane) {
    lane = { sent: [], queue: new Map(), busy: new Set(), lastByKey: new Map(), timer: null, streams: 0 };
    lanes.set(channelId, lane);
  }
  return lane;
}

function forgetIfIdle(channelId: string, lane: Lane): void {
  if (lane.queue.size || lane.busy.size || lane.streams || lane.timer || lane.sent.length) return;
  if (lanes.get(channelId) === lane) lanes.delete(channelId);
}

/** when this edit may go out: 0 for now, else how many ms to wait */
function waitFor(lane: Lane, key: string, edit: Pending, now: number): number {
  const limit = edit.final ? EDIT_LIMIT : LIVE_LIMIT;
  const slot = lane.sent.length < limit ? 0 : lane.sent[lane.sent.length - limit]! + EDIT_WINDOW_MS - now;
  const last = lane.lastByKey.get(key);
  const gap = edit.final || last === undefined ? 0 : last + LIVE_GAP_MS - now;
  return Math.max(0, slot, gap);
}

function pump(channelId: string, lane: Lane): void {
  if (lane.timer) clearTimeout(lane.timer);
  lane.timer = null;
  for (;;) {
    const now = Date.now();
    // a time still to come is from before the PC's clock was set back
    lane.sent = lane.sent.filter((at) => at <= now && now - at < EDIT_WINDOW_MS);
    for (const [key, at] of lane.lastByKey) if (at > now || now - at >= EDIT_WINDOW_MS) lane.lastByKey.delete(key);

    const ready = [...lane.queue].filter(([key]) => !lane.busy.has(key));
    ready.sort((a, b) => Number(b[1].final) - Number(a[1].final));
    const next = ready.find(([key, edit]) => waitFor(lane, key, edit, now) === 0);
    if (!next) {
      const waits = ready.map(([key, edit]) => waitFor(lane, key, edit, now));
      // with nothing waiting, one last look after the window lets an idle channel be forgotten
      const wait = waits.length ? Math.min(...waits) : lane.sent.length ? lane.sent[lane.sent.length - 1]! + EDIT_WINDOW_MS - now : null;
      if (wait !== null) {
        lane.timer = setTimeout(() => {
          lane.timer = null;
          pump(channelId, lane);
        }, Math.max(1, wait));
        lane.timer.unref?.();
      }
      forgetIfIdle(channelId, lane);
      return;
    }

    const [key, edit] = next;
    lane.queue.delete(key);
    lane.busy.add(key);
    lane.sent.push(now);
    lane.lastByKey.set(key, now);
    void send(channelId, lane, key, edit);
  }
}

/** a 5xx answer, or none at all; whatever Discord refuses stays refused */
function discordIsAway(err: unknown): boolean {
  const { status, code, name } = (err ?? {}) as { status?: unknown; code?: unknown; name?: unknown };
  if (typeof status === "number") return status >= 500;
  return name === "AbortError" || (typeof code === "string" && /^(?:E[A-Z]+|UND_ERR_\w+)$/.test(code));
}

async function send(channelId: string, lane: Lane, key: string, edit: Pending): Promise<void> {
  let ok = false;
  for (let tried = 0; !ok; tried++) {
    try {
      await edit.run();
      ok = true;
    } catch (err) {
      logger.debug({ err, channelId, messageKey: key }, "an AI message edit failed");
      const wait = edit.final && discordIsAway(err) ? AGAIN_MS[tried] : undefined;
      if (wait === undefined) break;
      await new Promise((resolve) => setTimeout(resolve, wait));
      // a newer edit of this message waits already: it says all that this one did
      if (lane.queue.has(key)) break;
    }
  }
  lane.busy.delete(key);
  for (const done of edit.waiters) done(ok);
  pump(channelId, lane);
}

/**
 * Edits one message when its channel has room. A newer edit of the same message replaces one still waiting, and a live
 * snapshot never replaces a final edit. Resolves once the message shows this edit or a newer one: false when Discord
 * refused it.
 */
export function scheduleEdit(channelId: string, messageKey: string, run: () => Promise<unknown>, opts: { final?: boolean } = {}): Promise<boolean> {
  const lane = laneOf(channelId);
  const final = opts.final ?? false;
  return new Promise<boolean>((resolve) => {
    const waiting = lane.queue.get(messageKey);
    if (waiting) {
      waiting.waiters.push(resolve);
      if (final || !waiting.final) {
        waiting.run = run;
        waiting.final = final;
      }
    } else {
      lane.queue.set(messageKey, { run, final, waiters: [resolve] });
    }
    pump(channelId, lane);
  });
}

/** drops a live snapshot that hasn't gone out yet: something final is about to take its place */
export function dropLiveEdit(channelId: string, messageKey: string): void {
  const lane = lanes.get(channelId);
  const waiting = lane?.queue.get(messageKey);
  if (!lane || !waiting || waiting.final) return;
  lane.queue.delete(messageKey);
  for (const done of waiting.waiters) done(true);
}

/** a stream's place in its channel: only the first two are live, the others show typing and post once at the end */
export function openStream(channelId: string): { live: boolean; close: () => void } {
  const lane = laneOf(channelId);
  if (lane.streams >= MAX_LIVE_STREAMS) return { live: false, close: () => undefined };
  lane.streams++;
  let open = true;
  return {
    live: true,
    close: () => {
      if (!open) return;
      open = false;
      lane.streams--;
      forgetIfIdle(channelId, lane);
    },
  };
}

export function resetSchedulerForTests(): void {
  for (const lane of lanes.values()) if (lane.timer) clearTimeout(lane.timer);
  lanes.clear();
}

/** tests: how many channels the scheduler still remembers */
export function schedulerLanesForTests(): number {
  return lanes.size;
}
