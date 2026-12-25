import { describe, expect, it } from "vitest";
import { pickWinner, nextDraw, splitJackpot } from "./lottery.js";

describe("lottery", () => {
  it("picks a winner proportional to tickets", () => {
    const entries = [
      { userId: "a", tickets: 1 },
      { userId: "b", tickets: 9 },
    ];
    expect(pickWinner(entries, 0)).toBe("a"); // first slice
    expect(pickWinner(entries, 0.05)).toBe("a"); // still within a's single ticket (0–0.1)
    expect(pickWinner(entries, 0.5)).toBe("b");
    expect(pickWinner(entries, 0.999)).toBe("b");
  });

  it("returns null when nobody has tickets", () => {
    expect(pickWinner([], 0.5)).toBeNull();
    expect(pickWinner([{ userId: "a", tickets: 0 }], 0.5)).toBeNull();
  });

  it("schedules the next draw by the interval", () => {
    const from = new Date("2026-10-27T00:00:00Z");
    expect(nextDraw(24, from).toISOString()).toBe("2026-10-28T00:00:00.000Z");
    expect(nextDraw(1, from).toISOString()).toBe("2026-10-27T01:00:00.000Z");
  });

  it("pays the jackpot into the wallet, then the bank, and keeps what doesn't fit in the pot", () => {
    const none = { maxWallet: 0, maxBank: 0 };
    expect(splitJackpot(5_000, 100, 0, none)).toEqual({ toWallet: 5_000, toBank: 0, left: 0 });
    expect(splitJackpot(5_000, 9_000, 0, { maxWallet: 10_000, maxBank: 0 })).toEqual({ toWallet: 1_000, toBank: 4_000, left: 0 });
    expect(splitJackpot(5_000, 9_000, 8_000, { maxWallet: 10_000, maxBank: 10_000 })).toEqual({ toWallet: 1_000, toBank: 2_000, left: 2_000 });
    // a balance above a cap that was lowered later takes nothing more, and loses nothing
    expect(splitJackpot(500, 20_000, 20_000, { maxWallet: 10_000, maxBank: 10_000 })).toEqual({ toWallet: 0, toBank: 0, left: 500 });
  });

  it("never pays past what a 32-bit balance holds", () => {
    const { toWallet, left } = splitJackpot(1_000, 2_147_483_000, 2_147_483_647, { maxWallet: 0, maxBank: 0 });
    expect(toWallet).toBe(647);
    expect(left).toBe(353);
  });
});
