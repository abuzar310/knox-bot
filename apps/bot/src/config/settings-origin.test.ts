import { afterEach, describe, expect, it, vi } from "vitest";
import { parseGuildSettings } from "@knox/config";
import {
  SETTINGS_ORIGIN_KEY,
  isForgottenOrigin,
  originOf,
  stampOrigin,
  stampStandIn,
  standInReason,
} from "./settings-origin.js";

afterEach(() => {
  vi.useRealTimers();
});

/** settings that differ from each other, so each stamp is a new starting point */
const nth = (i: number) => parseGuildSettings({ features: { countingCurrent: i } });
const idOf = (settings: object) => (settings as Record<string, unknown>)[SETTINGS_ORIGIN_KEY];

describe("settings origin", () => {
  it("survives spreads, structuredClone and JSON copies, and keeps the snapshot as it was", () => {
    const loaded = stampOrigin("g1", parseGuildSettings({ features: { commandPrefix: "!" } }));
    loaded.features.commandPrefix = "changed in place";
    for (const copy of [{ ...loaded }, structuredClone(loaded), JSON.parse(JSON.stringify(loaded))]) {
      const origin = originOf("g1", copy);
      expect(origin && !origin.standIn && origin.snapshot.features.commandPrefix).toBe("!");
    }
  });

  it("never reaches the parsed settings", () => {
    const loaded = stampOrigin("g1", parseGuildSettings({}));
    expect(SETTINGS_ORIGIN_KEY in parseGuildSettings(loaded)).toBe(false);
  });

  it("is unknown for another guild or for unstamped settings", () => {
    const loaded = stampOrigin("g1", parseGuildSettings({}));
    expect(originOf("g2", loaded)).toBeNull();
    expect(originOf("g1", parseGuildSettings({}))).toBeNull();
    expect(originOf("g1", null)).toBeNull();
  });

  it("marks stand-ins so anything built from them is recognised", () => {
    const standIn = stampStandIn(parseGuildSettings({}), "loading");
    expect(originOf("any", { ...standIn, features: { ...standIn.features } })).toEqual({ standIn: "loading" });
    expect(standInReason(structuredClone(stampStandIn(parseGuildSettings({}), "unreadable")))).toBe("unreadable");
    expect(standInReason(stampOrigin("g1", parseGuildSettings({})))).toBeNull();
  });

  it("keeps every starting point from the last 15 minutes, however busy the guild", () => {
    vi.useFakeTimers();
    const first = stampOrigin("counting", nth(1000));
    for (let i = 0; i < 40; i++) {
      vi.advanceTimersByTime(10_000);
      stampOrigin("counting", nth(i));
    }
    const origin = originOf("counting", first);
    expect(origin && !origin.standIn && origin.snapshot.features.countingCurrent).toBe(1000);
    expect(isForgottenOrigin("counting", first)).toBe(false);
  });

  it("forgets old ones past the newest few, per guild, and never keeps more than the cap", () => {
    vi.useFakeTimers();
    const first = stampOrigin("busy", nth(1000));
    const other = stampOrigin("quiet", nth(1000));
    vi.advanceTimersByTime(16 * 60_000);
    for (let i = 0; i < 40; i++) stampOrigin("busy", nth(i));
    expect(originOf("busy", first)).toBeNull();
    expect(isForgottenOrigin("busy", first)).toBe(true);
    // a quiet guild's settings stay known however old, so its cached settings can always be saved from
    expect(originOf("quiet", other)).not.toBeNull();

    const early = stampOrigin("flood", nth(1000));
    for (let i = 0; i < 500; i++) stampOrigin("flood", nth(i));
    expect(originOf("flood", early)).toBeNull();
  });

  it("reuses the newest starting point for equal settings, so loads and quiet saves add none", () => {
    const loaded = stampOrigin("same", nth(1));
    const reloaded = stampOrigin("same", nth(1));
    expect(idOf(reloaded)).toBe(idOf(loaded));
    const changed = stampOrigin("same", nth(2));
    expect(idOf(changed)).not.toBe(idOf(loaded));
    // the same values with different unreadable keys are a different starting point
    const flagged = stampOrigin("same", nth(2), nth(2), ["features.musicVolume"]);
    expect(idOf(flagged)).not.toBe(idOf(changed));
  });

  it("shares unchanged values between snapshots and keeps each one as it was", () => {
    const panels = { ticketTopics: [{ name: "Help", emoji: null, description: null }] };
    const a = stampOrigin("shared", parseGuildSettings({ features: { ...panels, countingCurrent: 1 } }));
    const b = stampOrigin("shared", parseGuildSettings({ features: { ...panels, countingCurrent: 2 } }));
    const snapA = originOf("shared", a);
    const snapB = originOf("shared", b);
    if (!snapA || snapA.standIn || !snapB || snapB.standIn) throw new Error("origins missing");
    expect(snapB.snapshot.moderation).toBe(snapA.snapshot.moderation);
    expect(snapB.snapshot.features.ticketTopics).toBe(snapA.snapshot.features.ticketTopics);
    expect(snapA.snapshot.features.countingCurrent).toBe(1);
    expect(snapB.snapshot.features.countingCurrent).toBe(2);
  });

  it("carries the unreadable keys with the starting point", () => {
    const loaded = stampOrigin("bad", nth(1), nth(1), ["features.musicVolume"]);
    const origin = originOf("bad", { ...loaded });
    expect(origin && !origin.standIn && origin.badKeys).toEqual(["features.musicVolume"]);
  });

  it("only calls real ids it has lost forgotten", () => {
    const known = stampOrigin("g1", parseGuildSettings({}));
    expect(isForgottenOrigin("g1", known)).toBe(false);
    expect(isForgottenOrigin("other-guild", known)).toBe(true);
    expect(isForgottenOrigin("g1", parseGuildSettings({}))).toBe(false);
    expect(isForgottenOrigin("g1", stampStandIn(parseGuildSettings({}), "loading"))).toBe(false);
  });

  it("can stamp an object with a different snapshot and never throws on odd values", () => {
    const next = parseGuildSettings({ features: { commandPrefix: "?" } });
    const snapshot = parseGuildSettings({ features: { commandPrefix: "z!" } });
    stampOrigin("g1", next, snapshot);
    const origin = originOf("g1", next);
    expect(origin && !origin.standIn && origin.snapshot.features.commandPrefix).toBe("z!");
    const odd = { ...parseGuildSettings({}), fn: () => 1 };
    expect(() => stampOrigin("g1", odd)).not.toThrow();
  });
});
