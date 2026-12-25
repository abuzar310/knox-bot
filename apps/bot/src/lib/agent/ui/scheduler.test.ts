import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EDIT_LIMIT, EDIT_WINDOW_MS, LIVE_GAP_MS, dropLiveEdit, openStream, resetSchedulerForTests, scheduleEdit, schedulerLanesForTests } from "./scheduler.js";

beforeEach(() => {
  vi.useFakeTimers();
  resetSchedulerForTests();
});
afterEach(() => {
  resetSchedulerForTests();
  vi.useRealTimers();
});

/** the most edits any 5-second stretch holds */
function busiest(times: readonly number[]): number {
  return Math.max(0, ...times.map((start) => times.filter((t) => t >= start && t < start + EDIT_WINDOW_MS).length));
}

describe("the edit scheduler", () => {
  it("sends at most 4 edits per 5 seconds in a channel, whoever asks", async () => {
    const times: number[] = [];
    const edit = async () => void times.push(Date.now());
    for (let i = 0; i < 100; i++) {
      for (const key of ["a", "b", "c"]) void scheduleEdit("ch", key, edit);
      if (i % 25 === 0) void scheduleEdit("ch", `card${i}`, edit, { final: true });
      await vi.advanceTimersByTimeAsync(200);
    }
    await vi.advanceTimersByTimeAsync(10_000);
    expect(times.length).toBeGreaterThan(12);
    expect(busiest(times)).toBeLessThanOrEqual(EDIT_LIMIT);
  });

  it("counts each channel on its own", async () => {
    const sent: string[] = [];
    for (const channel of ["one", "two"]) for (let i = 0; i < 6; i++) void scheduleEdit(channel, `m${i}`, async () => void sent.push(channel), { final: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(sent.filter((c) => c === "one")).toHaveLength(EDIT_LIMIT);
    expect(sent.filter((c) => c === "two")).toHaveLength(EDIT_LIMIT);
    await vi.advanceTimersByTimeAsync(EDIT_WINDOW_MS);
    expect(sent).toHaveLength(12);
  });

  it("keeps only the newest snapshot of a message that waits", async () => {
    const shown: string[] = [];
    const snapshot = (text: string) => scheduleEdit("ch", "m", async () => void shown.push(text));
    const first = snapshot("1");
    const waiting = [snapshot("2"), snapshot("3"), snapshot("4")];
    await vi.advanceTimersByTimeAsync(LIVE_GAP_MS + 1);
    expect(shown).toEqual(["1", "4"]);
    // everyone who asked hears that their text, or a newer one, is up
    expect(await Promise.all([first, ...waiting])).toEqual([true, true, true, true]);
  });

  it("never lets a live snapshot replace a final edit", async () => {
    const shown: string[] = [];
    for (let i = 0; i < EDIT_LIMIT; i++) void scheduleEdit("ch", `x${i}`, async () => undefined, { final: true });
    void scheduleEdit("ch", "m", async () => void shown.push("final"), { final: true });
    void scheduleEdit("ch", "m", async () => void shown.push("late snapshot"));
    await vi.advanceTimersByTimeAsync(EDIT_WINDOW_MS + 1);
    expect(shown).toEqual(["final"]);
  });

  it("keeps room for a final edit while others stream", async () => {
    const times: Array<[string, number]> = [];
    for (let i = 0; i < 6; i++) void scheduleEdit("ch", `live${i}`, async () => void times.push([`live${i}`, Date.now()]));
    await vi.advanceTimersByTimeAsync(0);
    expect(times).toHaveLength(EDIT_LIMIT - 1);
    const at = Date.now();
    void scheduleEdit("ch", "card", async () => void times.push(["card", Date.now()]), { final: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(times.at(-1)).toEqual(["card", at]);
  });

  it("waits for an edit on its way before sending the next one of that message", async () => {
    const shown: string[] = [];
    let land = (): void => undefined;
    void scheduleEdit("ch", "m", () => new Promise<void>((resolve) => (land = () => (shown.push("old"), resolve()))), { final: true });
    void scheduleEdit("ch", "m", async () => void shown.push("new"), { final: true });
    await vi.advanceTimersByTimeAsync(EDIT_WINDOW_MS);
    expect(shown).toEqual([]);
    land();
    await vi.advanceTimersByTimeAsync(0);
    expect(shown).toEqual(["old", "new"]);
  });

  it("reports a refused edit and goes on", async () => {
    const failed = scheduleEdit("ch", "m", async () => Promise.reject(new Error("Unknown Message")), { final: true });
    const next = scheduleEdit("ch", "n", async () => undefined, { final: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(await failed).toBe(false);
    expect(await next).toBe(true);
  });

  it("drops a waiting snapshot, but not a final edit", async () => {
    const shown: string[] = [];
    void scheduleEdit("ch", "m", async () => void shown.push("first"));
    const waiting = scheduleEdit("ch", "m", async () => void shown.push("second"));
    dropLiveEdit("ch", "m");
    expect(await waiting).toBe(true);
    await vi.advanceTimersByTimeAsync(EDIT_WINDOW_MS);
    expect(shown).toEqual(["first"]);
  });

  it("lets two streams of a channel be live, and frees a place once", () => {
    const [a, b, c] = [openStream("ch"), openStream("ch"), openStream("ch")];
    expect([a.live, b.live, c.live, openStream("other").live]).toEqual([true, true, false, true]);
    c.close();
    expect(openStream("ch").live).toBe(false);
    a.close();
    a.close();
    expect(openStream("ch").live).toBe(true);
    expect(openStream("ch").live).toBe(false);
  });

  it("sends the next edit when the clock was set back", async () => {
    await Promise.all(["a", "b", "c", "d"].map((key) => scheduleEdit("ch", key, async () => undefined, { final: true })));
    vi.setSystemTime(Date.now() - 3_600_000);
    const edit = vi.fn(async () => undefined);
    void scheduleEdit("ch", "e", edit, { final: true });
    await vi.advanceTimersByTimeAsync(EDIT_WINDOW_MS);
    expect(edit).toHaveBeenCalledTimes(1);
  });

  it("tries a final edit again while Discord is down, and nothing else", async () => {
    const away = Object.assign(new Error("Service Unavailable"), { status: 503 });
    const end = vi.fn().mockRejectedValueOnce(away).mockRejectedValueOnce(away).mockResolvedValue(undefined);
    const ended = scheduleEdit("ch", "answer", end, { final: true });
    const live = vi.fn().mockRejectedValue(away);
    void scheduleEdit("ch", "live", live);
    const refused = vi.fn().mockRejectedValue(Object.assign(new Error("Unknown Message"), { status: 404, code: 10008 }));
    expect(await scheduleEdit("ch", "gone", refused, { final: true })).toBe(false);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(end).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await ended).toBe(true);
    expect([end, live, refused].map((run) => run.mock.calls.length)).toEqual([3, 1, 1]);
  });

  it("lets a newer edit take over from one that waits for Discord", async () => {
    const shown: string[] = [];
    const old = vi.fn().mockRejectedValue(Object.assign(new Error("Bad Gateway"), { status: 502 }));
    void scheduleEdit("ch", "m", old, { final: true });
    await vi.advanceTimersByTimeAsync(100);
    void scheduleEdit("ch", "m", async () => void shown.push("new"), { final: true });
    await vi.advanceTimersByTimeAsync(2_500);
    expect(shown).toEqual(["new"]);
    expect(old).toHaveBeenCalledTimes(1);
  });

  it("forgets a quiet channel", async () => {
    void scheduleEdit("ch", "m", async () => undefined);
    await vi.advanceTimersByTimeAsync(0);
    expect(schedulerLanesForTests()).toBe(1);
    await vi.advanceTimersByTimeAsync(EDIT_WINDOW_MS + 1);
    expect(schedulerLanesForTests()).toBe(0);
  });
});
