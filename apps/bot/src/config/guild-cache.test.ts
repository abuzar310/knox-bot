import { afterEach, describe, expect, it, vi } from "vitest";
import { commandOverrides, guildPermissionRoles, guildSettings, type KnoxDb } from "@knox/db";
import { GuildConfigCache, firstResolved } from "./guild-cache.js";
import { isConfigUnknown } from "../permissions/resolve.js";
import { originOf, standInReason } from "./settings-origin.js";

vi.mock("../logger.js", () => ({ logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

describe("firstResolved", () => {
  it("returns the fallback when the promise is slow", async () => {
    const slow = new Promise<string>((resolve) => {
      setTimeout(() => resolve("late"), 50);
    });
    await expect(firstResolved(slow, 10, "now")).resolves.toBe("now");
  });

  it("returns the promise when it wins", async () => {
    await expect(firstResolved(Promise.resolve("fast"), 50, "now")).resolves.toBe(
      "fast",
    );
  });
});

/** a stand-in for the three reads load() makes; counts settings reads */
function fakeDb(opts: { row?: Record<string, unknown> | null; rows?: unknown[]; delayMs?: number; fail?: boolean }) {
  const state = { loads: 0, row: opts.row ?? null };
  const db = {
    select: () => ({
      from: (table: unknown) => ({
        where: () => {
          if (table === guildSettings) state.loads++;
          const value = () =>
            table === guildSettings ? (state.row ? [state.row] : []) : table === guildPermissionRoles ? (opts.rows ?? []) : table === commandOverrides ? [] : [];
          const p = new Promise((resolve, reject) =>
            setTimeout(() => (opts.fail ? reject(new Error("db down")) : resolve(value())), opts.delayMs ?? 0),
          );
          return Object.assign(p, { limit: () => p });
        },
      }),
    }),
  };
  return { db: db as unknown as KnoxDb, state };
}

const row = (features: Record<string, unknown>) => ({
  locale: "en",
  embedColor: "#112233",
  logChannelId: null,
  moduleFlags: { music: false },
  moderation: {},
  community: {},
  features,
});

afterEach(() => {
  vi.useRealTimers();
});

describe("GuildConfigCache", () => {
  it("tells whoever else keeps something of a server that it changed", () => {
    const heard: string[] = [];
    const cache = new GuildConfigCache(fakeDb({}).db);
    cache.onInvalidate((guildId) => heard.push(guildId));
    cache.invalidate("g1");
    expect(heard).toEqual(["g1"]);
  });

  it("caches a readable row, stamped with where it came from, and loads it once for callers that overlap", async () => {
    const { db, state } = fakeDb({ row: row({ commandPrefix: "z!" }), rows: [{ rank: "mod", roleId: "r1" }] });
    const cache = new GuildConfigCache(db);
    const [a, b] = await Promise.all([cache.get("g1"), cache.get("g1")]);
    expect(state.loads).toBe(1);
    expect(a).toBe(b);
    expect(a.degraded).toBeUndefined();
    expect(a.settings.features.commandPrefix).toBe("z!");
    expect(a.settings.moduleFlags.music).toBe(false);
    expect(cache.peek("g1")).toBe(a);
    expect(originOf("g1", a.settings)?.standIn).toBeNull();
    expect(isConfigUnknown(a.permissionRows)).toBe(false);
  });

  it("serves a row with unreadable values for real, listing them, and reads it again after 30 s", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { db, state } = fakeDb({ row: row({ commandPrefix: "z!", musicVolume: 500 }), rows: [{ rank: "mod", roleId: "r1" }] });
    const cache = new GuildConfigCache(db);
    const first = await cache.get("g1");
    // not a stand-in: features that check `degraded` keep working, and saves that leave the bad value alone go through
    expect(first.degraded).toBeUndefined();
    expect(first.badKeys).toEqual(["features.musicVolume"]);
    expect(standInReason(first.settings)).toBeNull();
    const origin = originOf("g1", first.settings);
    expect(origin && !origin.standIn && origin.badKeys).toEqual(["features.musicVolume"]);
    expect(first.settings.features.commandPrefix).toBe("z!");
    expect(first.settings.features.musicVolume).toBe(100);
    expect(first.permissionRows).toEqual([{ rank: "mod", roleId: "r1" }]);
    expect(isConfigUnknown(first.permissionRows)).toBe(false);
    expect(cache.peek("g1")).toBe(first);

    // not read again on every call, but after a while, or at once on an invalidate (a fix on the dashboard)
    await cache.get("g1");
    expect(state.loads).toBe(1);
    vi.setSystemTime(Date.now() + 31_000);
    expect(cache.peek("g1")).toBeUndefined();
    await cache.get("g1");
    expect(state.loads).toBe(2);
    state.row = row({ commandPrefix: "z!", musicVolume: 50 });
    cache.invalidate("g1");
    const fixed = await cache.get("g1");
    expect(state.loads).toBe(3);
    expect(fixed.badKeys).toBeUndefined();
    expect(cache.peek("g1")).toBe(fixed);
    vi.setSystemTime(Date.now() + 31_000);
    expect(cache.peek("g1")).toBe(fixed);
  });

  it("fails closed while the database is slow, then caches the real thing", async () => {
    vi.useFakeTimers();
    const { db } = fakeDb({ row: row({}), delayMs: 5_000 });
    const cache = new GuildConfigCache(db);
    const pending = cache.get("g1");
    await vi.advanceTimersByTimeAsync(1_500);
    const standIn = await pending;
    expect(standIn.degraded).toBe(true);
    expect(standIn.degradedReason).toBe("loading");
    expect(standInReason(standIn.settings)).toBe("loading");
    expect(isConfigUnknown(standIn.permissionRows)).toBe(true);
    expect(isConfigUnknown(standIn.overrides)).toBe(true);
    expect(Object.entries(standIn.settings.moduleFlags).filter(([, on]) => on).map(([id]) => id)).toEqual(["core"]);
    expect(cache.peek("g1")).toBeUndefined();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(cache.peek("g1")?.degraded).toBeUndefined();
  });

  it("does not cache a load that an invalidate overtook", async () => {
    vi.useFakeTimers();
    const { db, state } = fakeDb({ row: row({ commandPrefix: "old" }), delayMs: 100 });
    const cache = new GuildConfigCache(db);
    const pending = cache.get("g1");
    cache.invalidate("g1");
    await vi.advanceTimersByTimeAsync(400); // three reads of 100ms each
    expect((await pending).settings.features.commandPrefix).toBe("old");
    expect(cache.peek("g1")).toBeUndefined();
    state.row = row({ commandPrefix: "new" });
    const fresh = cache.get("g1");
    await vi.advanceTimersByTimeAsync(400);
    expect((await fresh).settings.features.commandPrefix).toBe("new");
    expect(cache.peek("g1")?.settings.features.commandPrefix).toBe("new");
  });

  it("serves stand-ins when the database fails, and tries again next time", async () => {
    const { db, state } = fakeDb({ fail: true });
    const cache = new GuildConfigCache(db);
    const value = await cache.get("g1");
    expect(value.degradedReason).toBe("loading");
    await cache.get("g1");
    expect(state.loads).toBe(2);
  });
});
