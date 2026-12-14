import { afterEach, describe, expect, it, vi } from "vitest";
import { CHICKEN_MAX_STRENGTH, chickenChance, chickenMultiplier, chickenWinPayout, randomStartStrength } from "./chicken.js";

describe("chicken fight odds", () => {
  it("pays fair odds less the house cut: a stronger chicken wins more often and pays less", () => {
    expect(chickenMultiplier(50)).toBe(1.9);
    expect(chickenMultiplier(70)).toBe(1.35);
    expect(chickenMultiplier(90)).toBe(1.05);
    expect(chickenMultiplier(1)).toBe(95);
  });

  it("never lets a fight win money on average, at any strength or bet", () => {
    for (let strength = 1; strength <= 99; strength += 1) {
      for (const bet of [1, 7, 10, 999, 10_000, 10_000_000]) {
        const payout = chickenWinPayout(bet, strength);
        expect(payout).toBeGreaterThanOrEqual(bet);
        // expected coins back per coin bet: the win chance times what a win pays
        const expectedReturn = (chickenChance(strength) / 100) * (payout / bet);
        expect(expectedReturn).toBeLessThanOrEqual(0.951);
      }
    }
  });

  it("caps strength, including chickens that grew to 99 before the cap", () => {
    expect(chickenChance(99)).toBe(CHICKEN_MAX_STRENGTH);
    expect(chickenChance(0)).toBe(1);
    expect(chickenWinPayout(100, 99)).toBe(chickenWinPayout(100, CHICKEN_MAX_STRENGTH));
  });
});

describe("randomStartStrength", () => {
  afterEach(() => vi.restoreAllMocks());

  it("stays inside the server's range and under the cap", () => {
    vi.spyOn(Math, "random").mockReturnValue(0.999);
    expect(randomStartStrength(50, 70)).toBe(70);
    expect(randomStartStrength(95, 99)).toBe(CHICKEN_MAX_STRENGTH);
    expect(randomStartStrength(70, 50)).toBe(70);
    vi.spyOn(Math, "random").mockReturnValue(0);
    expect(randomStartStrength(50, 70)).toBe(50);
    expect(randomStartStrength(95, 99)).toBe(CHICKEN_MAX_STRENGTH);
  });
});
