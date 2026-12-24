import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { INVALID_TRIP, PAUSE_MS, aiDiscordPausedUntil, invalidRequestCount, noteRestResponse, resetRestGuardForTests, watchInvalidRequests } from "./rest-guard.js";
import { createFakeDiscord } from "./testing/fakes.js";

const START = Date.UTC(2026, 0, 1);

beforeEach(() => {
  vi.useFakeTimers({ now: START });
  resetRestGuardForTests();
});
afterEach(() => {
  resetRestGuardForTests();
  vi.useRealTimers();
});

describe("the invalid-request guard", () => {
  it("counts 401, 403 and 429, but not shared rate limits or anything else", () => {
    for (const status of [401, 403, 429]) expect(noteRestResponse(status)).toBe(true);
    for (const status of [200, 204, 400, 404, 500]) expect(noteRestResponse(status)).toBe(false);
    expect(noteRestResponse(429, new Headers({ "X-RateLimit-Scope": "shared" }))).toBe(false);
    expect(noteRestResponse(429, new Headers({ "X-RateLimit-Scope": "user" }))).toBe(true);
    expect(invalidRequestCount()).toBe(4);
  });

  it("pauses at 1,000 in ten minutes and clears ten minutes later", () => {
    for (let i = 0; i < INVALID_TRIP - 1; i++) noteRestResponse(403);
    expect(aiDiscordPausedUntil()).toBeNull();
    noteRestResponse(403);
    expect(aiDiscordPausedUntil()).toBe(START + PAUSE_MS);
    vi.advanceTimersByTime(PAUSE_MS - 1);
    expect(aiDiscordPausedUntil()).toBe(START + PAUSE_MS);
    vi.advanceTimersByTime(1);
    expect(aiDiscordPausedUntil()).toBeNull();
    noteRestResponse(403);
    expect(aiDiscordPausedUntil()).toBeNull();
  });

  it("lets old responses slide out of the window", () => {
    for (let i = 0; i < INVALID_TRIP - 1; i++) noteRestResponse(403);
    vi.advanceTimersByTime(10 * 60_000);
    noteRestResponse(403);
    expect(invalidRequestCount()).toBe(1);
    expect(aiDiscordPausedUntil()).toBeNull();
  });

  it("pauses for ten minutes when the clock was set back too, and counts afresh from there", () => {
    for (let i = 0; i < INVALID_TRIP; i++) noteRestResponse(403);
    vi.setSystemTime(START - 24 * 3_600_000);
    expect(aiDiscordPausedUntil()).toBeNull();
    noteRestResponse(403);
    expect(invalidRequestCount()).toBe(1);
  });

  it("listens to the bot's own REST responses, once", () => {
    const { client } = createFakeDiscord();
    watchInvalidRequests(client);
    watchInvalidRequests(client);
    client.rest.emit("response", {} as never, new Response(null, { status: 403 }) as never);
    client.rest.emit("response", {} as never, new Response(null, { status: 429, headers: { "x-ratelimit-scope": "shared" } }) as never);
    expect(invalidRequestCount()).toBe(1);
  });
});
