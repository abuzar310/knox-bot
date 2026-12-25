import { describe, expect, it } from "vitest";
import { REP_COOLDOWN_MS, isRealBirthday, returnRepTurn, takeRepTurn } from "./social.js";

describe("birthdays", () => {
  it("accepts real dates, leap day included, and refuses impossible ones", () => {
    expect(isRealBirthday(1, 31)).toBe(true);
    expect(isRealBirthday(2, 29)).toBe(true);
    expect(isRealBirthday(2, 30)).toBe(false);
    expect(isRealBirthday(2, 31)).toBe(false);
    expect(isRealBirthday(4, 31)).toBe(false);
    expect(isRealBirthday(13, 1)).toBe(false);
    expect(isRealBirthday(6, 0)).toBe(false);
  });
});

describe("rep turns", () => {
  it("lets each member give rep once a day, per server", () => {
    const now = 1_000_000_000;
    expect(takeRepTurn("g1", "u1", now)).toBe(0);
    expect(takeRepTurn("g1", "u1", now + 60_000)).toBe(REP_COOLDOWN_MS - 60_000);
    expect(takeRepTurn("g2", "u1", now + 60_000)).toBe(0);
    expect(takeRepTurn("g1", "u1", now + REP_COOLDOWN_MS)).toBe(0);
  });

  it("gives the turn back when the rep didn't go through", () => {
    const now = 2_000_000_000;
    expect(takeRepTurn("g3", "u1", now)).toBe(0);
    returnRepTurn("g3", "u1");
    expect(takeRepTurn("g3", "u1", now + 1)).toBe(0);
  });
});
