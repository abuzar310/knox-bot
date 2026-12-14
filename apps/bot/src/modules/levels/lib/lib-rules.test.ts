// The pure rules this module leans on from src/lib (bets, caps, voice company, staff picks), tested from here.
import { describe, expect, it } from "vitest";
import { MAX_BET, MIN_BET, betProblem, isRouletteBet } from "../../../lib/gamble.js";
import { MAX_COINS, roomUnderCap } from "../../../lib/economy-caps.js";
import { listenersPerChannel } from "../../../lib/voice-xp.js";
import { mergeStaffPicks } from "../../../lib/rank-setup.js";

describe("bets from text commands", () => {
  it("turns away bets outside the game's range, fractions and nonsense", () => {
    expect(betProblem(MIN_BET)).toBeNull();
    expect(betProblem(MAX_BET)).toBeNull();
    expect(betProblem(MAX_BET + 1)).not.toBeNull();
    expect(betProblem(0)).not.toBeNull();
    expect(betProblem(-50)).not.toBeNull();
    expect(betProblem(12.5)).not.toBeNull();
    expect(betProblem(Number.NaN)).not.toBeNull();
    expect(betProblem(1, 1, 10_000_000)).toBeNull();
  });

  it("only takes roulette bets that can pay", () => {
    expect(isRouletteBet("red", null)).toBe(true);
    expect(isRouletteBet("number", 17)).toBe(true);
    expect(isRouletteBet("number", 0)).toBe(true);
    expect(isRouletteBet("number", null)).toBe(false);
    expect(isRouletteBet("number", 37)).toBe(false);
    expect(isRouletteBet("purple", null)).toBe(false);
  });
});

describe("room under a cap", () => {
  it("counts what still fits, never below zero, and stops at the integer limit", () => {
    expect(roomUnderCap(400, 1_000)).toBe(600);
    expect(roomUnderCap(5_000, 1_000)).toBe(0);
    expect(roomUnderCap(0, 0)).toBe(MAX_COINS);
    expect(roomUnderCap(MAX_COINS - 10, 0)).toBe(10);
  });
});

describe("voice company", () => {
  it("doesn't count deafened members, bots or the AFK channel", () => {
    const counts = listenersPerChannel(
      [
        { channelId: "talk", bot: false, deaf: false },
        { channelId: "talk", bot: false, deaf: true },
        { channelId: "talk", bot: true, deaf: false },
        { channelId: "duo", bot: false, deaf: false },
        { channelId: "duo", bot: false, deaf: false },
        { channelId: "afk", bot: false, deaf: false },
        { channelId: "afk", bot: false, deaf: false },
        { channelId: null, bot: false, deaf: false },
      ],
      "afk",
    );
    expect(counts.get("talk")).toBe(1);
    expect(counts.get("duo")).toBe(2);
    expect(counts.has("afk")).toBe(false);
  });
});

describe("staff picks", () => {
  it("keeps each admin's own choices over the pre-filled guesses", () => {
    const guessed = { admin: "a", mod: "m", dj: "d" };
    expect(mergeStaffPicks(guessed, undefined)).toEqual(guessed);
    expect(mergeStaffPicks(guessed, { mod: "m2" })).toEqual({ admin: "a", mod: "m2", dj: "d" });
    // a menu the admin cleared stays cleared
    expect(mergeStaffPicks(guessed, { dj: undefined })).toEqual({ admin: "a", mod: "m" });
  });
});
