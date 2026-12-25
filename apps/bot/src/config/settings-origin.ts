// Where a settings object came from. Every settings object the cache (or a save) hands out carries a small id
// under a plain top-level key, so `{ ...settings }`, structuredClone and JSON copies all keep it. A save looks
// the id up, diffs against the settings it names and writes only what the caller changed; settings built on
// stand-in defaults carry a fixed id instead, and a save refuses them.
import { sameSettingValue, type GuildSettings } from "@knox/config";

/** the hidden key; parseGuildSettings drops it, so it never reaches the database */
export const SETTINGS_ORIGIN_KEY = "__settingsOrigin";

/** why settings are stand-ins: the database hasn't answered yet ("unreadable" is no longer handed out: rows with
 * values this build rejects are served for real, with those values listed as badKeys) */
export type StandInReason = "loading" | "unreadable";

const STAND_IN_IDS: Record<StandInReason, number> = { loading: -1, unreadable: -2 };

export type SettingsOrigin =
  | { standIn: StandInReason }
  /** `badKeys`: values of the stored row this build couldn't read (served as defaults); a save must not touch them */
  | { standIn: null; snapshot: GuildSettings; badKeys?: string[] };

// A starting point is kept while a command or job may still hold settings built from it: always the guild's
// newest few (the cached settings' own is among them), and anything stamped in the last 15 minutes, so a slow
// lockdown or assistant run survives a busy counting channel. The hard cap only bounds memory.
const KEEP_NEWEST = 32;
const KEEP_FOR_MS = 15 * 60_000;
const MAX_PER_GUILD = 500;
type Entry = { guildId: string; snapshot: GuildSettings; badKeys: string[]; at: number };
const origins = new Map<number, Entry>();
const idsByGuild = new Map<string, number[]>();
let lastId = 0;

type Stampable = Record<string, unknown>;

function idOf(settings: unknown): number | null {
  if (typeof settings !== "object" || settings === null) return null;
  const id = (settings as Stampable)[SETTINGS_ORIGIN_KEY];
  return typeof id === "number" ? id : null;
}

function setId(target: object, id: number) {
  if (!Object.isExtensible(target)) return;
  (target as Stampable)[SETTINGS_ORIGIN_KEY] = id;
}

/** a deep copy of JSON-shaped settings; null if something in them can't be copied (then nothing is stamped) */
function copyOf(value: object): Stampable | null {
  try {
    return structuredClone(value) as Stampable;
  } catch {
    try {
      return JSON.parse(JSON.stringify(value)) as Stampable;
    } catch {
      return null;
    }
  }
}

function isBag(value: unknown): value is Stampable {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** points `copy`'s unchanged values (and each section's unchanged keys) at `newest`'s, so snapshots share them */
function shareUnchanged(copy: Stampable, newest: Stampable) {
  for (const [key, value] of Object.entries(copy)) {
    const before = newest[key];
    if (sameSettingValue(value, before)) copy[key] = before;
    else if (isBag(value) && isBag(before)) {
      for (const [inner, v] of Object.entries(value)) if (sameSettingValue(v, before[inner])) value[inner] = before[inner];
    }
  }
}

/**
 * remembers `snapshot` (by default the settings themselves, as they are now) as the starting point of `settings`
 * and stamps them with its id; `badKeys` are the snapshot's unreadable values (see SettingsOrigin). Returns
 * `settings`; never throws.
 */
export function stampOrigin<T extends object>(
  guildId: string,
  settings: T,
  snapshot: object = settings,
  badKeys: readonly string[] = [],
): T {
  const copy = copyOf(snapshot);
  if (!copy) return settings;
  delete copy[SETTINGS_ORIGIN_KEY];
  const bad = [...new Set(badKeys)].sort();
  const now = Date.now();
  const ids = idsByGuild.get(guildId) ?? [];
  const newestId = ids[ids.length - 1];
  const newest = newestId === undefined ? undefined : origins.get(newestId);
  try {
    if (newest) {
      shareUnchanged(copy, newest.snapshot as unknown as Stampable);
      // a load right after a save, or a save nobody else wrote around, starts where the newest one does
      if (sameSettingValue(copy, newest.snapshot) && sameSettingValue(bad, newest.badKeys)) {
        newest.at = now;
        setId(settings, newestId!);
        return settings;
      }
    }
  } catch {
    // something odd in the settings (they are JSON-shaped normally): keep a copy of its own
  }
  const id = ++lastId;
  origins.set(id, { guildId, snapshot: copy as unknown as GuildSettings, badKeys: bad, at: now });
  ids.push(id);
  while (ids.length > MAX_PER_GUILD || (ids.length > KEEP_NEWEST && now - (origins.get(ids[0]!)?.at ?? 0) > KEEP_FOR_MS)) {
    origins.delete(ids.shift()!);
  }
  idsByGuild.set(guildId, ids);
  setId(settings, id);
  return settings;
}

/** gives `to` the same starting point as `from` (when it has one); returns `to` */
export function shareOrigin<T extends object>(from: unknown, to: T): T {
  const id = idOf(from);
  if (id !== null) setId(to, id);
  return to;
}

/** marks stand-in settings; anything built from them (spread, cloned) is refused by a save */
export function stampStandIn<T extends object>(settings: T, why: StandInReason): T {
  setId(settings, STAND_IN_IDS[why]);
  return settings;
}

/** what these settings were built from, or null when they carry no id this process knows (for this guild) */
export function originOf(guildId: string, settings: unknown): SettingsOrigin | null {
  const id = idOf(settings);
  if (id === null) return null;
  if (id === STAND_IN_IDS.loading) return { standIn: "loading" };
  if (id === STAND_IN_IDS.unreadable) return { standIn: "unreadable" };
  const found = origins.get(id);
  if (!found || found.guildId !== guildId) return null;
  return { standIn: null, snapshot: found.snapshot, badKeys: found.badKeys };
}

/**
 * true when the settings carry a real starting point this process no longer knows (forgotten after a long, busy
 * while, or another guild's): diffing them against anything else could undo other writers' saves
 */
export function isForgottenOrigin(guildId: string, settings: unknown): boolean {
  const id = idOf(settings);
  return id !== null && id > 0 && originOf(guildId, settings) === null;
}

/** the stand-in reason, or null for real settings (or settings of unknown origin) */
export function standInReason(settings: unknown): StandInReason | null {
  const id = idOf(settings);
  if (id === STAND_IN_IDS.loading) return "loading";
  if (id === STAND_IN_IDS.unreadable) return "unreadable";
  return null;
}
