import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { aiReadSlot, bindActionId, fetchAllMembers, resetBatchStateForTests, runBatch, saveProgress, withGuildJob, withRequesterLock, withTargetLock } from "./batch.js";
import { INVALID_TRIP, noteRestResponse, resetRestGuardForTests } from "./rest-guard.js";
import { contextFor, createWorld, discordError } from "./testing/fakes.js";

beforeEach(() => {
  vi.useFakeTimers();
  resetBatchStateForTests();
  resetRestGuardForTests();
});
afterEach(() => {
  resetRestGuardForTests();
  vi.useRealTimers();
});

const idOf = (n: number) => String(n);

describe("runBatch", () => {
  it("runs one at a time, 300 ms apart", async () => {
    const start = Date.now();
    const at: number[] = [];
    const run = runBatch([1, 2, 3], async () => (at.push(Date.now() - start), "done"), { idOf });
    await vi.runAllTimersAsync();
    expect(await run).toEqual({ done: 3, failed: 0, skipped: 0, firstError: null, doneIds: ["1", "2", "3"] });
    expect(at).toEqual([0, 300, 600]);
  });

  it.each([50013, 50001])("stops at the first permission error (%i) and never retries", async (code) => {
    const fn = vi.fn(async (n: number) => {
      if (n === 2) throw discordError(code, "Missing Permissions");
      return "done" as const;
    });
    const run = runBatch([1, 2, 3, 4], fn, { idOf });
    await vi.runAllTimersAsync();
    expect(await run).toMatchObject({ done: 1, failed: 1, skipped: 2, firstError: expect.stringContaining("Missing Permissions"), doneIds: ["1"] });
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it("goes on after other errors", async () => {
    const run = runBatch([1, 2, 3], async (n) => {
      if (n === 1) throw new Error("gone");
      return n === 2 ? "skipped" : "done";
    }, { idOf });
    await vi.runAllTimersAsync();
    expect(await run).toEqual({ done: 1, failed: 1, skipped: 1, firstError: "gone", doneIds: ["3"] });
  });

  it("stops on Stop and reports what it did", async () => {
    const stop = new AbortController();
    const progress = vi.fn();
    const run = runBatch([1, 2, 3], async (n) => {
      if (n === 2) stop.abort();
      return "done";
    }, { idOf, signal: stop.signal, onProgress: progress });
    await vi.runAllTimersAsync();
    expect(await run).toMatchObject({ done: 2, skipped: 1 });
    expect(progress).toHaveBeenLastCalledWith(2, 3, ["1", "2"]);
  });

  it("stops while Discord refuses many requests", async () => {
    const run = runBatch([1, 2, 3], async (n) => {
      if (n === 1) for (let i = 0; i < INVALID_TRIP; i++) noteRestResponse(403);
      return "done";
    }, { idOf });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await run).toMatchObject({ done: 1, skipped: 2, firstError: expect.stringContaining("Discord is refusing") });
  });
});

describe("locks", () => {
  const job = (log: string[], name: string, ms = 100) => async () => {
    log.push(`${name}+`);
    await new Promise((r) => setTimeout(r, ms));
    log.push(`${name}-`);
  };

  it("runs steps on the same target one after the other, others side by side", async () => {
    const log: string[] = [];
    const all = Promise.all([withTargetLock(["1", "2"], job(log, "a")), withTargetLock(["2", "3"], job(log, "b")), withTargetLock(["9"], job(log, "c", 10))]);
    await vi.runAllTimersAsync();
    await all;
    expect(log).toEqual(["a+", "c+", "c-", "a-", "b+", "b-"]);
  });

  it("never deadlocks on keys taken in opposite order, and frees them after an error", async () => {
    const log: string[] = [];
    const failing = withTargetLock(["1", "2"], async () => {
      throw new Error("x");
    }).catch(() => log.push("failed"));
    const rest = withTargetLock(["2", "1"], job(log, "b"));
    await vi.runAllTimersAsync();
    await Promise.all([failing, rest]);
    expect(log).toContain("b-");
  });

  it("Stop ends the wait at once, and who waits behind still waits for the holder", async () => {
    const log: string[] = [];
    const stop = new AbortController();
    const first = withTargetLock(["1"], job(log, "a"));
    const second = withTargetLock(["1"], job(log, "b"), stop.signal).catch((err: { code: string }) => log.push(`b ${err.code}`));
    const third = withTargetLock(["1"], job(log, "c"));
    await vi.advanceTimersByTimeAsync(20);
    stop.abort();
    await vi.advanceTimersByTimeAsync(0);
    expect(log).toEqual(["a+", "b limit"]);
    await vi.runAllTimersAsync();
    await Promise.all([first, second, third]);
    expect(log).toEqual(["a+", "b limit", "a-", "c+", "c-"]);
    await expect(withRequesterLock("g", "u", job(log, "d"), AbortSignal.abort())).rejects.toMatchObject({ code: "limit", reason: "Stopped before this step ran." });
    expect(log).not.toContain("d+");
  });

  it("keeps one mass job per guild and one step per requester", async () => {
    const log: string[] = [];
    const all = Promise.all([
      withGuildJob("g", job(log, "a")),
      withGuildJob("g", job(log, "b")),
      withRequesterLock("g", "u", job(log, "c", 10)),
      withRequesterLock("g", "u", job(log, "d", 10)),
    ]);
    await vi.runAllTimersAsync();
    await all;
    expect(log.indexOf("b+")).toBeGreaterThan(log.indexOf("a-"));
    expect(log.indexOf("d+")).toBeGreaterThan(log.indexOf("c-"));
    expect(log.indexOf("d-")).toBeLessThan(log.indexOf("a-"));
  });
});

describe("reads", () => {
  it("gives ten slots a second", async () => {
    const start = Date.now();
    const took: number[] = [];
    const all = Promise.all(Array.from({ length: 20 }, () => aiReadSlot().then(() => took.push(Date.now() - start))));
    await vi.runAllTimersAsync();
    await all;
    expect(took.filter((t) => t === 0)).toHaveLength(10);
    expect(Math.max(...took)).toBeGreaterThanOrEqual(900);
  });

  it("refuses while paused and after Stop", async () => {
    await expect(aiReadSlot(AbortSignal.abort())).rejects.toMatchObject({ code: "limit" });
    for (let i = 0; i < INVALID_TRIP; i++) noteRestResponse(429);
    await expect(aiReadSlot()).rejects.toMatchObject({ code: "limit" });
  });

  it("asks for the member list at most once per 30 seconds", async () => {
    const w = createWorld();
    const fetch = vi.spyOn(w.guild.members, "fetch");
    await Promise.all([fetchAllMembers(w.guild), fetchAllMembers(w.guild)]);
    await fetchAllMembers(w.guild);
    expect(fetch).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(61_000);
    await fetchAllMembers(w.guild);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("asks for the members again when the clock was set back", async () => {
    const w = createWorld();
    const fetch = vi.spyOn(w.guild.members, "fetch");
    await fetchAllMembers(w.guild);
    vi.setSystemTime(Date.now() - 24 * 3_600_000);
    await fetchAllMembers(w.guild);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("never passes part of the member list off as all of it", async () => {
    const w = createWorld();
    w.home.addMember({ username: "unseen" }, { cached: false });
    const fetch = vi.spyOn(w.guild.members, "fetch").mockRejectedValue(new Error("gateway"));
    await expect(fetchAllMembers(w.guild)).rejects.toThrow("gateway");
    vi.advanceTimersByTime(12_000);
    await expect(fetchAllMembers(w.guild)).rejects.toMatchObject({ code: "limit", reason: expect.stringContaining("try again in 18 seconds") });
    // once ZARU knows everyone, its own list is the whole list
    w.home.addMember({ username: "seen" });
    w.guild.memberCount = w.guild.members.cache.size;
    expect((await fetchAllMembers(w.guild)).size).toBe(w.guild.memberCount);
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});

describe("saveProgress", () => {
  it("writes to the running row, and does nothing without one", async () => {
    const w = createWorld();
    const ctx = await contextFor(w, w.members.mod);
    const progress = vi.spyOn(w.store.actions, "progress");
    await saveProgress(ctx, ["1"]);
    expect(progress).not.toHaveBeenCalled();
    bindActionId(ctx, 7);
    await saveProgress(ctx, ["1"]);
    expect(progress).toHaveBeenCalledWith(7, w.guild.id, ["1"]);
    progress.mockRejectedValueOnce(new Error("down"));
    await saveProgress(ctx, ["1", "2"]);
  });
});
