import { describe, expect, it } from "vitest";
import { ROB_MAX_CHANCE, robChance, robLoot } from "./rob.js";

describe("rob odds", () => {
  it("never lets a nearly broke robber take a big wallet almost for sure", () => {
    // 100 coins against 10k used to be 99%
    expect(robChance(100, 10_000)).toBeCloseTo(ROB_MAX_CHANCE);
    expect(robChance(0, 1_000_000)).toBeCloseTo(ROB_MAX_CHANCE);
  });

  it("keeps the old formula once the robber is worth a third of the target's cash or more", () => {
    expect(robChance(10_000, 10_000)).toBeCloseTo(0.5);
    expect(robChance(90_000, 10_000)).toBeCloseTo(0.1);
  });

  it("gives no chance against an empty wallet", () => {
    expect(robChance(100, 0)).toBe(0);
  });
});

describe("rob loot", () => {
  it("takes 10-35% of the victim's cash when the robber risks as much", () => {
    expect(robLoot(10_000, 50_000, 1_000_000, 0)).toBe(1_000);
    expect(robLoot(10_000, 50_000, 1_000_000, 1)).toBe(3_500);
  });

  it("never takes more than the robber's own wallet", () => {
    expect(robLoot(10_000, 100, 1_000_000, 1)).toBe(100);
  });

  it("never takes more than fits under the robber's cash cap", () => {
    expect(robLoot(10_000, 5_000, 40, 1)).toBe(40);
  });

  it("takes at least 25 from a small wallet", () => {
    expect(robLoot(100, 500, 1_000, 0)).toBe(25);
  });
});
