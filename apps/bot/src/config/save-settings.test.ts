import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { parseGuildSettings, type GuildSettings } from "@knox/config";
import type { KnoxClient } from "../client.js";
import { persistGuildSettings, SettingsNotLoadedError } from "./save-settings.js";
import { stampOrigin, stampStandIn } from "./settings-origin.js";

vi.mock("../logger.js", () => ({ logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const dialect = new PgDialect();
type Row = Record<string, unknown>;

/** a guild_settings row in memory: the upsert applies `col || patch` the way Postgres would */
function fakeClient(initial: Row | null, loaded?: GuildSettings) {
  const state = {
    row: initial ? structuredClone(initial) : null,
    sets: [] as Row[],
    merges: [] as string[],
    notified: 0,
    invalidated: 0,
    /** what the cache holds right now */
    live: loaded,
  };
  const db = {
    insert: () => ({
      values: (values: Row) => ({
        onConflictDoUpdate: (cfg: { set: Row }) => ({
          returning: async () => {
            if (!state.row) {
              state.row = { ...values };
            } else {
              state.sets.push(cfg.set);
              for (const [key, value] of Object.entries(cfg.set)) {
                if (value instanceof SQL) {
                  const query = dialect.sqlToQuery(value);
                  state.merges.push(query.sql);
                  state.row[key] = { ...(state.row[key] as Row), ...JSON.parse(String(query.params[0])) };
                } else {
                  state.row[key] = value;
                }
              }
            }
            return [state.row];
          },
        }),
      }),
    }),
  };
  const pool = async () => {
    state.notified++;
    return [];
  };
  const client = {
    db,
    pool,
    guildConfig: {
      peek: () => (state.live ? { settings: state.live, permissionRows: [], overrides: [] } : undefined),
      invalidate: () => void state.invalidated++,
    },
  } as unknown as KnoxClient;
  return { client, state };
}

function rowOf(settings: GuildSettings): Row {
  return {
    guildId: "g1",
    locale: settings.locale,
    embedColor: settings.embedColor,
    logChannelId: settings.logChannelId,
    moduleFlags: { ...settings.moduleFlags },
    moderation: { ...settings.moderation },
    community: { ...settings.community },
    features: { ...settings.features },
  };
}

let loaded: GuildSettings;
beforeEach(() => {
  loaded = stampOrigin("g1", parseGuildSettings({ features: { countingCurrent: 5 }, moderation: { raidMode: false } }));
});
afterEach(() => {
  vi.useRealTimers();
});

describe("persistGuildSettings", () => {
  it("writes only the keys the caller changed, so a concurrent writer's keys survive", async () => {
    // since the command loaded its settings, someone counted to 9 and switched raid mode on
    const live = rowOf(parseGuildSettings({ features: { countingCurrent: 9, futureKey: "kept" }, moderation: { raidMode: true } }));
    const { client, state } = fakeClient(live, loaded);
    const saved = await persistGuildSettings(client, "g1", {
      ...loaded,
      moderation: { ...loaded.moderation, lockdownChannelIds: ["c1"] },
    });
    expect(state.sets).toHaveLength(1);
    expect(Object.keys(state.sets[0]!).sort()).toEqual(["moderation", "updatedAt"]);
    expect(state.merges).toEqual(['"guild_settings"."moderation" || $1::jsonb']);
    const moderation = state.row!.moderation as Row;
    expect(moderation.raidMode).toBe(true);
    expect(moderation.lockdownChannelIds).toEqual(["c1"]);
    expect((state.row!.features as Row).countingCurrent).toBe(9);
    expect((state.row!.features as Row).futureKey).toBe("kept");
    // the answer is the row as saved, not the caller's stale copy
    expect(saved.moderation.raidMode).toBe(true);
    expect(saved.features.countingCurrent).toBe(9);
    expect(state.notified).toBe(1);
    expect(state.invalidated).toBe(1);
  });

  it("refuses settings built on stand-ins, even once the real row is cached", async () => {
    const standIn = stampStandIn(parseGuildSettings({}), "loading");
    const { client, state } = fakeClient(rowOf(loaded), loaded);
    await expect(
      persistGuildSettings(client, "g1", { ...standIn, features: { ...standIn.features, emojiRolePanels: [] } }),
    ).rejects.toBeInstanceOf(SettingsNotLoadedError);
    const unreadable = stampStandIn(parseGuildSettings({}), "unreadable");
    await expect(persistGuildSettings(client, "g1", structuredClone(unreadable))).rejects.toThrow(/can't read/);
    expect(state.sets).toHaveLength(0);
    expect(state.notified).toBe(0);
  });

  it("a second save from the same object writes only what changed after the first", async () => {
    const { client, state } = fakeClient(rowOf(loaded), loaded);
    const first = { ...loaded, features: { ...loaded.features, commandPrefix: "!" } };
    await persistGuildSettings(client, "g1", first);
    await persistGuildSettings(client, "g1", { ...first, features: { ...first.features, musicVolume: 50 } });
    expect(state.sets.map((set) => Object.keys(set).sort())).toEqual([
      ["features", "updatedAt"],
      ["features", "updatedAt"],
    ]);
    expect(state.merges[1]).toBe('"guild_settings"."features" || $1::jsonb');
    expect((state.row!.features as Row).commandPrefix).toBe("!");
    expect((state.row!.features as Row).musicVolume).toBe(50);
  });

  it("does nothing when nothing changed, and its answer can be saved from later", async () => {
    const { client, state } = fakeClient(rowOf(loaded), loaded);
    const same = await persistGuildSettings(client, "g1", { ...loaded, features: { ...loaded.features } });
    expect(state.sets).toHaveLength(0);
    expect(state.notified).toBe(0);
    await persistGuildSettings(client, "g1", { ...same, features: { ...same.features, commandPrefix: "!" } });
    expect(Object.keys(state.sets[0]!).sort()).toEqual(["features", "updatedAt"]);
  });

  it("without an origin, diffs against the loaded settings, and refuses when none are loaded", async () => {
    const rebuilt = parseGuildSettings({ features: { countingCurrent: 5, commandPrefix: "!" }, moderation: { raidMode: false } });
    const { client, state } = fakeClient(rowOf(loaded), loaded);
    await persistGuildSettings(client, "g1", rebuilt);
    expect(Object.keys(state.sets[0]!).sort()).toEqual(["features", "updatedAt"]);
    expect((state.row!.features as Row).commandPrefix).toBe("!");

    // (a fresh copy: the save above stamped `rebuilt` with what it wrote)
    const none = fakeClient(rowOf(loaded));
    const again = parseGuildSettings({ features: { commandPrefix: "z!" } });
    await expect(persistGuildSettings(none.client, "g1", again)).rejects.toBeInstanceOf(SettingsNotLoadedError);
  });

  it("takes an explicit base for settings rebuilt from scratch", async () => {
    const { client, state } = fakeClient(rowOf(loaded));
    const rebuilt = parseGuildSettings({ ...JSON.parse(JSON.stringify(parseGuildSettings(loaded))), locale: "de" });
    await persistGuildSettings(client, "g1", rebuilt, loaded);
    expect(state.sets[0]).toMatchObject({ locale: "de" });
    expect(Object.keys(state.sets[0]!).sort()).toEqual(["locale", "updatedAt"]);
  });

  it("a slow command's save still writes only its own key after many busy saves", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { client, state } = fakeClient(rowOf(loaded), loaded);
    // a lockdown starts from the loaded settings, then spends minutes on channels
    const slow = { ...loaded, moderation: { ...loaded.moderation, lockdownChannelIds: ["c1"] } };
    // meanwhile raid mode goes on and a counting channel saves every few seconds
    let current = await persistGuildSettings(client, "g1", { ...loaded, moderation: { ...loaded.moderation, raidMode: true } });
    for (let n = 6; n < 60; n++) {
      vi.advanceTimersByTime(5_000);
      current = await persistGuildSettings(client, "g1", { ...current, features: { ...current.features, countingCurrent: n } });
      state.live = current;
    }
    await persistGuildSettings(client, "g1", slow);
    expect(Object.keys(state.sets.at(-1)!).sort()).toEqual(["moderation", "updatedAt"]);
    const moderation = state.row!.moderation as Row;
    expect(moderation.raidMode).toBe(true);
    expect(moderation.lockdownChannelIds).toEqual(["c1"]);
    expect((state.row!.features as Row).countingCurrent).toBe(59);
  });

  it("refuses settings whose starting point was forgotten instead of diffing them against the live row", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    // a guild of its own, so the other tests' clocks don't matter
    const mine = stampOrigin("g-stale", parseGuildSettings({ features: { countingCurrent: 5 } }));
    const { client, state } = fakeClient(rowOf(mine), mine);
    const stale = { ...mine, features: { ...mine.features, commandPrefix: "!" } };
    vi.advanceTimersByTime(16 * 60_000);
    for (let i = 0; i < 40; i++) stampOrigin("g-stale", parseGuildSettings({ features: { countingCurrent: 100 + i } }));
    await expect(persistGuildSettings(client, "g-stale", stale)).rejects.toThrow(/changed many times/);
    expect(state.sets).toHaveLength(0);

    // with the settings it was built from given explicitly, only the difference to those is written
    await persistGuildSettings(client, "g-stale", stale, parseGuildSettings(mine));
    expect(Object.keys(state.sets[0]!).sort()).toEqual(["features", "updatedAt"]);
    expect(state.row!.features).toMatchObject({ commandPrefix: "!", countingCurrent: 5 });
  });

  it("saves around values this build can't read, and refuses to change them", async () => {
    const flagged = stampOrigin("g1", parseGuildSettings({ features: { countingCurrent: 5 } }), undefined, ["features.musicVolume"]);
    const stored = rowOf(flagged);
    const { client, state } = fakeClient({ ...stored, features: { ...(stored.features as Row), musicVolume: 500 } }, flagged);

    const saved = await persistGuildSettings(client, "g1", { ...flagged, features: { ...flagged.features, countingCurrent: 6 } });
    expect(state.sets).toHaveLength(1);
    expect(state.row!.features).toMatchObject({ countingCurrent: 6, musicVolume: 500 });

    // from the loaded settings, from what the save answered, and from settings rebuilt without an origin
    const louder = (from: GuildSettings) => ({ ...from, features: { ...from.features, musicVolume: 50 } });
    await expect(persistGuildSettings(client, "g1", louder(flagged))).rejects.toThrow(/can't read/);
    await expect(persistGuildSettings(client, "g1", louder(saved))).rejects.toBeInstanceOf(SettingsNotLoadedError);
    await expect(
      persistGuildSettings(client, "g1", parseGuildSettings({ features: { countingCurrent: 5, musicVolume: 50 } })),
    ).rejects.toBeInstanceOf(SettingsNotLoadedError);
    expect(state.sets).toHaveLength(1);
    expect((state.row!.features as Row).musicVolume).toBe(500);
  });

  it("writes the whole row for a guild that has none yet", async () => {
    const { client, state } = fakeClient(null, loaded);
    await persistGuildSettings(client, "g1", { ...loaded, embedColor: "#000000" });
    expect(state.row).toMatchObject({ guildId: "g1", embedColor: "#000000" });
    expect((state.row!.features as Row).countingCurrent).toBe(5);
  });
});
