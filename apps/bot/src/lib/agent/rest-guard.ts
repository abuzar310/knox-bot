// Invalid requests (design.md §4.3, lesson 13). Discord blocks an IP for a while after 10,000 responses of 401, 403
// or 429 in 10 minutes, and ZARU runs on the owner's home connection. This counts the whole bot's invalid responses
// from client.rest's "response" event (a 429 whose X-RateLimit-Scope is "shared" doesn't count, as Discord says) and,
// at 1,000 in 10 minutes, pauses the AI's Discord reads and writes for 10 minutes.
import type { REST } from "discord.js";
import type { KnoxClient } from "../../client.js";
import { logger } from "../../logger.js";

export const INVALID_WINDOW_MS = 10 * 60_000;
export const INVALID_TRIP = 1_000;
export const PAUSE_MS = 10 * 60_000;
/** memory bound: far past the trip point, the oldest entries go */
const MAX_ENTRIES = 20_000;

type Entry = { at: number; status: number };

const state: { entries: Entry[]; pausedUntil: number; watched: WeakSet<object> } = { entries: [], pausedUntil: 0, watched: new WeakSet() };

function prune(now: number): void {
  // the newest is still to come: the PC's clock was set back since
  if ((state.entries.at(-1)?.at ?? 0) > now) state.entries = state.entries.filter((entry) => entry.at <= now);
  const cutoff = now - INVALID_WINDOW_MS;
  let drop = 0;
  while (drop < state.entries.length && state.entries[drop]!.at <= cutoff) drop++;
  if (drop) state.entries.splice(0, drop);
  if (state.entries.length > MAX_ENTRIES) state.entries.splice(0, state.entries.length - MAX_ENTRIES);
}

type HeaderBag = { get(name: string): string | null } | Record<string, unknown> | undefined;

function header(headers: HeaderBag, name: string): string | null {
  if (!headers) return null;
  if (typeof (headers as { get?: unknown }).get === "function") return (headers as { get(name: string): string | null }).get(name);
  const bag = headers as Record<string, unknown>;
  const value = bag[name] ?? bag[name.toLowerCase()];
  return typeof value === "string" ? value : null;
}

/** counts one response; returns true when it counted. Exported for tests and for code that sees responses elsewhere */
export function noteRestResponse(status: number, headers?: HeaderBag, now = Date.now()): boolean {
  if (status !== 401 && status !== 403 && status !== 429) return false;
  if (status === 429 && header(headers, "x-ratelimit-scope")?.toLowerCase() === "shared") return false;
  prune(now);
  state.entries.push({ at: now, status });
  if (state.entries.length >= INVALID_TRIP && aiDiscordPausedUntil(now) === null) {
    state.pausedUntil = now + PAUSE_MS;
    const byStatus: Record<string, number> = {};
    for (const entry of state.entries) byStatus[entry.status] = (byStatus[entry.status] ?? 0) + 1;
    logger.warn({ count: state.entries.length, byStatus, resumeAt: new Date(state.pausedUntil).toISOString() }, "Discord is refusing many requests from this PC: AI Discord reads and writes pause for 10 minutes");
  }
  return true;
}

/** counts the bot's 401, 403 and 429 responses (shared-scope 429s excepted) over a sliding 10 minutes, from client.rest's "response" event */
export function watchInvalidRequests(client: KnoxClient): void {
  const rest = client.rest as REST;
  if (state.watched.has(rest)) return;
  state.watched.add(rest);
  rest.on("response", (_request, response) => {
    noteRestResponse(response.status, response.headers as unknown as HeaderBag);
  });
}

/** while the count is at or over 1,000 (Discord blocks an IP at 10,000), AI Discord reads and writes pause: when they resume (10 minutes after the trip), else null */
export function aiDiscordPausedUntil(now: number = Date.now()): number | null {
  // further off than a pause lasts: the PC's clock was set back since
  return state.pausedUntil > now && state.pausedUntil - now <= PAUSE_MS ? state.pausedUntil : null;
}

/** how many invalid responses the last 10 minutes hold (for logs and get_settings) */
export function invalidRequestCount(now: number = Date.now()): number {
  prune(now);
  return state.entries.length;
}

/** the line a paused step or read gets */
export function pausedLine(until: number): string {
  return `Discord is refusing a lot of requests from this PC right now; AI actions resume <t:${Math.ceil(until / 1000)}:R>.`;
}

/** tests only */
export function resetRestGuardForTests(): void {
  state.entries = [];
  state.pausedUntil = 0;
  state.watched = new WeakSet();
}
