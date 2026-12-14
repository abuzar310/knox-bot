import { describe, expect, it } from "vitest";
import {
  diffGuildSettings,
  isEmptySettingsPatch,
  parseGuildSettings,
  salvageGuildSettings,
  sameSettingValue,
  settingsPatchTouches,
} from "./guild-settings.js";

describe("parseGuildSettings", () => {
  it("fills defaults when empty", () => {
    const settings = parseGuildSettings({});
    expect(settings.locale).toBe("en");
    expect(settings.embedColor).toBe("#E8FF47");
    expect(settings.logChannelId).toBeNull();
    expect(settings.moduleFlags.core).toBe(true);
    expect(settings.moduleFlags.moderation).toBe(true);
    expect(settings.moduleFlags.community).toBe(true);
    expect(settings.moduleFlags.levels).toBe(true);
    expect(settings.features.levelsEnabled).toBe(true);
    expect(settings.features.commandPrefix).toBe("?");
    expect(settings.features.musicMix).toEqual([]);
    expect(settings.features.protectedRoleIds).toEqual([]);
    expect(settings.features.staffLessons).toEqual([]);
    expect(settings.moderation.automodRules).toEqual([]);
    expect(settings.features.emojiRolePanels).toEqual([]);
    expect(settings.features.freeGamesChannelId).toBeNull();
    expect(settings.community.welcomeBackgroundUrl).toBeNull();
    expect(settings.features.moneyLogChannelId).toBeNull();
    expect(settings.community.welcomeEnabled).toBe(false);
    expect(settings.community.invitesEnabled).toBe(false);
  });

  it("fills musicMix when old feature json omits it", () => {
    const settings = parseGuildSettings({
      features: { commandPrefix: "?", levelsEnabled: true },
    });
    expect(settings.features.musicMix).toEqual([]);
    expect(settings.features.protectedRoleIds).toEqual([]);
    expect(settings.features.moneyLogChannelId).toBeNull();
    expect(settings.features.commandPrefix).toBe("?");
  });

  it("accepts a valid embed color", () => {
    const settings = parseGuildSettings({ embedColor: "#112233" });
    expect(settings.embedColor).toBe("#112233");
  });

  it("rejects an invalid embed color", () => {
    expect(() => parseGuildSettings({ embedColor: "green" })).toThrow();
  });
});

describe("unknown keys", () => {
  it("keeps section keys a newer build added", () => {
    const settings = parseGuildSettings({ features: { commandPrefix: "!", futureThing: { on: true } }, moduleFlags: { futureModule: false } });
    expect((settings.features as Record<string, unknown>).futureThing).toEqual({ on: true });
    expect((settings.moduleFlags as Record<string, unknown>).futureModule).toBe(false);
    expect(settings.features.commandPrefix).toBe("!");
  });

  it("never copies prototype keys", () => {
    const raw = JSON.parse('{"features":{"__proto__":{"polluted":true}}}');
    const settings = parseGuildSettings(raw);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(Object.getPrototypeOf(settings.features)).toBe(Object.prototype);
  });
});

describe("salvageGuildSettings", () => {
  it("returns no problems for a good row", () => {
    const { settings, problems } = salvageGuildSettings({ features: { commandPrefix: "z!" } });
    expect(problems).toEqual([]);
    expect(settings.features.commandPrefix).toBe("z!");
  });

  it("defaults only the values it can't read and lists them", () => {
    const { settings, problems, badKeys } = salvageGuildSettings({
      embedColor: "green",
      moduleFlags: { music: "yes", levels: false },
      features: { commandPrefix: "z!", musicVolume: 500, delayedRoles: [{ roleId: "x", delayMinutes: 0 }] },
      moderation: { antiInvite: false, joinGateAction: "jail" },
    });
    expect(settings.embedColor).toBe("#E8FF47");
    expect(settings.moduleFlags.music).toBe(true);
    expect(settings.moduleFlags.levels).toBe(false);
    expect(settings.features.commandPrefix).toBe("z!");
    expect(settings.features.musicVolume).toBe(100);
    expect(settings.features.delayedRoles).toEqual([]);
    expect(settings.moderation.antiInvite).toBe(false);
    expect(settings.moderation.joinGateAction).toBe("kick");
    expect(problems.map((p) => p.split(":")[0]).sort()).toEqual(
      ["embedColor", "features.delayedRoles.0.delayMinutes", "features.delayedRoles.0.roleId", "features.musicVolume", "moderation.joinGateAction", "moduleFlags.music"].sort(),
    );
    expect(badKeys.sort()).toEqual(
      ["embedColor", "features.delayedRoles", "features.musicVolume", "moderation.joinGateAction", "moduleFlags.music"].sort(),
    );
  });

  it("survives a section that isn't an object", () => {
    const { settings, problems, badKeys } = salvageGuildSettings({ features: "oops", community: { welcomeEnabled: true } });
    expect(settings.features.commandPrefix).toBe("?");
    expect(settings.community.welcomeEnabled).toBe(true);
    expect(problems.length).toBe(1);
    expect(badKeys).toEqual(["features"]);
  });

  it("has no bad keys for a good row, and every key for a row that isn't an object", () => {
    expect(salvageGuildSettings({ features: { commandPrefix: "z!" } }).badKeys).toEqual([]);
    expect(salvageGuildSettings("oops").badKeys.sort()).toEqual(
      ["community", "embedColor", "features", "locale", "logChannelId", "moderation", "moduleFlags"],
    );
  });
});

describe("settingsPatchTouches", () => {
  it("names the bad keys a patch would write over, by key or by whole section", () => {
    const bad = ["features.musicVolume", "embedColor", "moderation"];
    expect(settingsPatchTouches({ features: { countingCurrent: 6 } }, bad)).toEqual([]);
    expect(settingsPatchTouches({ features: { musicVolume: 50, countingCurrent: 6 } }, bad)).toEqual(["features.musicVolume"]);
    expect(settingsPatchTouches({ embedColor: "#000000" }, bad)).toEqual(["embedColor"]);
    expect(settingsPatchTouches({ moderation: { raidMode: true } }, bad)).toEqual(["moderation"]);
    expect(settingsPatchTouches({ locale: "de" }, [])).toEqual([]);
  });
});

describe("diffGuildSettings", () => {
  it("lists only the keys that changed", () => {
    const base = parseGuildSettings({ features: { countingCurrent: 5, musicMix: ["a"] } });
    const next = {
      ...base,
      features: { ...base.features, musicMix: ["a", "b"], countingCurrent: 5 },
      moderation: { ...base.moderation, xpMultiplierRoles: undefined } as typeof base.moderation,
    };
    expect(diffGuildSettings(base, next)).toEqual({ features: { musicMix: ["a", "b"] } });
  });

  it("sees plain columns and nested equality", () => {
    const base = parseGuildSettings({ features: { ticketTopics: [{ name: "Help", emoji: null, description: null }] } });
    const next = parseGuildSettings({
      embedColor: "#000000",
      logChannelId: null,
      features: { ticketTopics: [{ description: null, emoji: null, name: "Help" }] },
    });
    expect(diffGuildSettings(base, next)).toEqual({ embedColor: "#000000" });
    expect(isEmptySettingsPatch(diffGuildSettings(base, base))).toBe(true);
  });

  it("notices a change made in place on a copy", () => {
    const base = parseGuildSettings({});
    const next = structuredClone(base);
    next.features.commandPrefix = "!";
    next.moduleFlags.music = false;
    expect(diffGuildSettings(base, next)).toEqual({ features: { commandPrefix: "!" }, moduleFlags: { music: false } });
  });
});

describe("sameSettingValue", () => {
  it("compares JSON-shaped values", () => {
    expect(sameSettingValue({ a: [1, { b: 2 }] }, { a: [1, { b: 2 }] })).toBe(true);
    expect(sameSettingValue({ a: 1, b: undefined }, { a: 1 })).toBe(true);
    expect(sameSettingValue([1, 2], [2, 1])).toBe(false);
    expect(sameSettingValue(null, {})).toBe(false);
    expect(sameSettingValue({}, [])).toBe(false);
  });
});
