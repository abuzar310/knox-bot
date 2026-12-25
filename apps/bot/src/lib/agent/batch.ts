// Pacing and locks for the AI's Discord work (design.md §4.3): mass operations run one item at a time with spacing,
// stop at the first permission error and on Stop; one mass job per guild at a time; one step at a time per target;
// AI reads take a slot from a host-wide token bucket so they never crowd out moderation; and everything here stops
// while the REST guard has paused AI Discord calls.
import type { Collection, Guild, GuildMember } from "discord.js";
import { isDiscordPermissionError } from "../assistant/discord-perm.js";
import { ToolRefusal } from "./errors.js";
import type { ToolContext } from "./types.js";
import { aiDiscordPausedUntil, pausedLine } from "./rest-guard.js";

export type BatchResult = { done: number; failed: number; skipped: number; firstError: string | null; doneIds: string[] };

const PROGRESS_EVERY_MS = 1_000;

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (ms <= 0 || signal?.aborted) return resolve();
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Sequential, 300 ms apart by default. Stops at the first Discord permission error (50013 / 50001) and never retries
 * it; other errors are counted and the batch goes on. Reports progress at most once a second (with the ids done) and
 * honours the signal (Stop) and the REST guard's pause. Items not reached count as skipped.
 */
export async function runBatch<T>(
  items: readonly T[],
  fn: (item: T) => Promise<"done" | "skipped">,
  opts: { idOf: (item: T) => string; spacingMs?: number; signal?: AbortSignal; onProgress?: (done: number, total: number, doneIds: readonly string[]) => void; stopOnPermissionError?: boolean },
): Promise<BatchResult> {
  const spacing = opts.spacingMs ?? 300;
  const stopOnPermission = opts.stopOnPermissionError ?? true;
  const result: BatchResult = { done: 0, failed: 0, skipped: 0, firstError: null, doneIds: [] };
  let lastProgress = 0;
  const report = (force: boolean) => {
    if (!opts.onProgress) return;
    const now = Date.now();
    if (!force && now - lastProgress < PROGRESS_EVERY_MS) return;
    lastProgress = now;
    opts.onProgress(result.done, items.length, result.doneIds);
  };
  let index = 0;
  for (; index < items.length; index++) {
    if (opts.signal?.aborted) break;
    const paused = aiDiscordPausedUntil();
    if (paused) {
      result.firstError ??= pausedLine(paused);
      break;
    }
    const item = items[index]!;
    try {
      const outcome = await fn(item);
      if (outcome === "done") {
        result.done++;
        result.doneIds.push(opts.idOf(item));
      } else {
        result.skipped++;
      }
    } catch (err) {
      result.failed++;
      result.firstError ??= errorText(err);
      if (stopOnPermission && isDiscordPermissionError(err)) {
        index++;
        break;
      }
    }
    report(false);
    if (index < items.length - 1) await sleep(spacing, opts.signal);
  }
  result.skipped += items.length - index;
  report(true);
  return result;
}

// the ledger row of the step a context is running, so a mass step can save which ids it has done
const actionIds = new WeakMap<ToolContext, number>();

/** executeStep records the running row's id here before it calls execute() or undo() */
export function bindActionId(ctx: ToolContext, actionId: number | null): void {
  if (actionId === null) actionIds.delete(ctx);
  else actionIds.set(ctx, actionId);
}

/** saves a mass step's ids done so far on its ledger row (ai_actions.progress_ids); call it every chunk. Never throws */
export async function saveProgress(ctx: ToolContext, doneIds: readonly string[]): Promise<void> {
  const actionId = actionIds.get(ctx);
  if (actionId === undefined) return;
  await ctx.store.actions.progress(actionId, ctx.guild.id, [...doneIds]).catch((err: unknown) => ctx.log.warn({ err, actionId }, "could not save a mass step's progress"));
}

// ───────────────────────────────────────────────────────────── members

const MEMBER_REQUEST_GAP_MS = 30_000;
const MEMBER_CACHE_MS = 60_000;
const memberFetches = new Map<string, { at: number; pending: Promise<Collection<string, GuildMember>> | null; members: Collection<string, GuildMember> | null }>();

/**
 * At most one gateway member request per guild per 30 s (Discord's limit since Oct 2025); the result is cached 60 s. Never
 * a part of the list: right after a request that failed it refuses, unless ZARU knows every member anyway
 */
export async function fetchAllMembers(guild: Guild): Promise<Collection<string, GuildMember>> {
  const now = Date.now();
  const entry = memberFetches.get(guild.id);
  if (entry?.pending) return entry.pending;
  if (entry?.members && now >= entry.at && now - entry.at < MEMBER_CACHE_MS) return entry.members;
  if (entry && now >= entry.at && now - entry.at < MEMBER_REQUEST_GAP_MS) {
    if (guild.members.cache.size >= guild.memberCount) return guild.members.cache;
    throw new ToolRefusal("limit", `I can't read the whole member list right now; try again in ${Math.ceil((entry.at + MEMBER_REQUEST_GAP_MS - now) / 1000)} seconds.`);
  }
  const pending = guild.members.fetch();
  memberFetches.set(guild.id, { at: now, pending, members: null });
  try {
    const members = await pending;
    memberFetches.set(guild.id, { at: now, pending: null, members });
    return members;
  } catch (err) {
    // the request still counts against the 30 s gap
    memberFetches.set(guild.id, { at: now, pending: null, members: null });
    throw err;
  }
}

// ───────────────────────────────────────────────────────────── locks

const chains = new Map<string, Promise<void>>();

/** what a step says that was stopped before it ran */
export const STOPPED = "Stopped before this step ran.";

/** waits for `ready`, or for Stop, whichever comes first; true when it was Stop */
function stoppedWhileWaiting(ready: Promise<unknown>, signal: AbortSignal | undefined): Promise<boolean> {
  if (!signal) return ready.then(() => false);
  if (signal.aborted) return Promise.resolve(true);
  return new Promise((resolve) => {
    const onAbort = () => resolve(true);
    signal.addEventListener("abort", onAbort, { once: true });
    void ready.then(() => {
      signal.removeEventListener("abort", onAbort);
      resolve(signal.aborted);
    });
  });
}

/**
 * Runs fn after every earlier holder of any of these keys; registers for all keys at once, so it can't deadlock. Stop
 * ends the wait with a "limit" refusal and fn never runs
 */
async function withKeys<T>(keys: readonly string[], fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  const unique = [...new Set(keys)].sort();
  let release!: () => void;
  const mine = new Promise<void>((resolve) => {
    release = resolve;
  });
  const earlier = unique.map((key) => chains.get(key) ?? Promise.resolve());
  for (const key of unique) chains.set(key, mine);
  const free = () => {
    release();
    for (const key of unique) if (chains.get(key) === mine) chains.delete(key);
  };
  const ready = Promise.all(earlier);
  if (await stoppedWhileWaiting(ready, signal)) {
    // whoever waits behind this one still waits for the holders before it
    void ready.then(free);
    throw new ToolRefusal("limit", STOPPED);
  }
  try {
    return await fn();
  } finally {
    free();
  }
}

/** a mass job of this guild is running or waiting: the next one waits for it */
export function guildJobBusy(guildId: string): boolean {
  return chains.has(`job:${guildId}`);
}

/** mass jobs of one guild, one at a time; single-target steps never wait here */
export function withGuildJob<T>(guildId: string, fn: () => Promise<T>): Promise<T> {
  return withKeys([`job:${guildId}`], fn);
}

/** one step at a time per target id (members, channels, roles): risk is recomputed inside. Stop ends the wait */
export function withTargetLock<T>(ids: readonly string[], fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  return withKeys(
    ids.filter((id) => typeof id === "string" && id.length > 0).map((id) => `target:${id}`),
    fn,
    signal,
  );
}

/** one step at a time per requester in a guild: holds, velocity and the ledger row are checked and written in order. Stop ends the wait */
export function withRequesterLock<T>(guildId: string, requesterId: string, fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  return withKeys([`requester:${guildId}:${requesterId}`], fn, signal);
}

// ───────────────────────────────────────────────────────────── the AI read bucket

const BUCKET_SIZE = 10;
const REFILL_PER_SECOND = 10;
const bucket = { tokens: BUCKET_SIZE, at: Date.now() };

function refill(now: number): void {
  const elapsed = Math.max(0, now - bucket.at) / 1000;
  bucket.tokens = Math.min(BUCKET_SIZE, bucket.tokens + elapsed * REFILL_PER_SECOND);
  bucket.at = now;
}

/** a token bucket for AI read calls to Discord, so reads never crowd out moderation (default 10 per second per host) */
export async function aiReadSlot(signal?: AbortSignal): Promise<void> {
  for (;;) {
    const paused = aiDiscordPausedUntil();
    if (paused) throw new ToolRefusal("limit", pausedLine(paused));
    if (signal?.aborted) throw new ToolRefusal("limit", "Stopped.");
    refill(Date.now());
    if (bucket.tokens >= 1) {
      bucket.tokens -= 1;
      return;
    }
    await sleep(Math.ceil(((1 - bucket.tokens) / REFILL_PER_SECOND) * 1000), signal);
  }
}

/** tests only */
export function resetBatchStateForTests(): void {
  memberFetches.clear();
  chains.clear();
  bucket.tokens = BUCKET_SIZE;
  bucket.at = Date.now();
}
