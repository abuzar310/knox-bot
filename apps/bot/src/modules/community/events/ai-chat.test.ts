import { describe, expect, it } from "vitest";
import { onCooldown } from "./ai-chat.js";

describe("AI chat channel cooldown (ai-chat-20)", () => {
  it("holds a member for 3 s, then lets them talk again", () => {
    const map = new Map<string, number>();
    const t = 1_800_000_000_000;
    expect(onCooldown("c:u", t, map)).toBe(false);
    expect(onCooldown("c:u", t + 1_000, map)).toBe(true);
    expect(onCooldown("c:u", t + 3_000, map)).toBe(false);
  });

  it("drops cooldowns that ran out instead of keeping everyone who ever spoke", () => {
    const map = new Map<string, number>();
    const t = 1_800_000_000_000;
    for (let n = 0; n < 250; n += 1) onCooldown(`c:${n}`, t, map);
    expect(onCooldown("c:late", t + 10_000, map)).toBe(false);
    expect(map.size).toBe(1);
  });
});
