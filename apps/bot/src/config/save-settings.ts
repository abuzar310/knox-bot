import { sql, type AnyColumn } from "drizzle-orm";
import {
  guildSettings,
  guilds,
  notifyGuildConfig,
} from "@knox/db";
import {
  diffGuildSettings,
  isEmptySettingsPatch,
  parseGuildSettings,
  salvageGuildSettings,
  settingsPatchTouches,
  type GuildSettings,
  type GuildSettingsPatch,
} from "@knox/config";
import { DEFAULT_MODULE_FLAGS } from "@knox/shared";
import type { KnoxClient } from "../client.js";
import { invalidateEconomyCaps } from "../lib/economy-caps.js";
import { logger } from "../logger.js";
import { isForgottenOrigin, originOf, shareOrigin, stampOrigin } from "./settings-origin.js";

export async function ensureGuildSettings(
  client: KnoxClient,
  guild: { id: string; name: string; icon: string | null; ownerId: string },
): Promise<GuildSettings> {
  await client.db
    .insert(guilds)
    .values({
      id: guild.id,
      name: guild.name,
      icon: guild.icon,
      ownerId: guild.ownerId,
    })
    .onConflictDoUpdate({
      target: guilds.id,
      set: {
        name: guild.name,
        icon: guild.icon,
        ownerId: guild.ownerId,
      },
    });

  // a missing row starts from plain defaults (what the cache serves for it anyway), never from stand-ins: those
  // switch modules off while the database is slow
  const defaults = parseGuildSettings({ moduleFlags: DEFAULT_MODULE_FLAGS });
  const created = await client.db
    .insert(guildSettings)
    .values({
      guildId: guild.id,
      locale: defaults.locale,
      embedColor: defaults.embedColor,
      logChannelId: defaults.logChannelId,
      moduleFlags: defaults.moduleFlags,
      moderation: defaults.moderation,
      community: defaults.community,
      features: defaults.features,
      updatedAt: new Date(),
    })
    .onConflictDoNothing({ target: guildSettings.guildId })
    .returning({ guildId: guildSettings.guildId });

  if (created.length) client.guildConfig.invalidate(guild.id);
  return (await client.guildConfig.get(guild.id)).settings;
}

/** thrown when a save would be built on stand-in settings (the database hadn't answered, or the row can't be read) */
export class SettingsNotLoadedError extends Error {
  constructor(
    message = "ZARU is still loading this server's settings from the database. Try again in a few seconds.",
  ) {
    super(message);
    this.name = "SettingsNotLoadedError";
  }
}

const UNREADABLE_MESSAGE =
  "ZARU can't read part of this server's saved settings (usually the dashboard is newer than this ZARU), so it won't save over them. Update ZARU, or save that page again on the dashboard.";

const STALE_MESSAGE =
  "This took long enough that the server's settings changed many times meanwhile, so ZARU didn't save it (that could undo those changes). Run it again.";

/** `column || patch`: Postgres merges the top-level keys in one statement, so keys nobody changed here stay put */
function mergeKeys(column: AnyColumn, changed: Record<string, unknown>) {
  return sql`${column} || ${JSON.stringify(changed)}::jsonb`;
}

/** the row as saved, with the values in it this build can't read (see salvageGuildSettings) */
async function writePatch(
  client: KnoxClient,
  guildId: string,
  full: GuildSettings,
  patch: GuildSettingsPatch,
  badKeys: string[],
): Promise<{ settings: GuildSettings; badKeys: string[] }> {
  const now = new Date();
  const [row] = await client.db
    .insert(guildSettings)
    // a guild without a row yet gets the whole thing
    .values({
      guildId,
      locale: full.locale,
      embedColor: full.embedColor,
      logChannelId: full.logChannelId,
      moduleFlags: full.moduleFlags,
      moderation: full.moderation,
      community: full.community,
      features: full.features,
      updatedAt: now,
    })
    // an existing row gets only what this writer changed
    .onConflictDoUpdate({
      target: guildSettings.guildId,
      set: {
        updatedAt: now,
        ...(patch.locale !== undefined ? { locale: patch.locale } : {}),
        ...(patch.embedColor !== undefined ? { embedColor: patch.embedColor } : {}),
        ...("logChannelId" in patch ? { logChannelId: patch.logChannelId ?? null } : {}),
        ...(patch.moduleFlags ? { moduleFlags: mergeKeys(guildSettings.moduleFlags, patch.moduleFlags) } : {}),
        ...(patch.moderation ? { moderation: mergeKeys(guildSettings.moderation, patch.moderation) } : {}),
        ...(patch.community ? { community: mergeKeys(guildSettings.community, patch.community) } : {}),
        ...(patch.features ? { features: mergeKeys(guildSettings.features, patch.features) } : {}),
      },
    })
    .returning();

  if (!row) return { settings: full, badKeys };
  const salvaged = salvageGuildSettings({
    locale: row.locale,
    embedColor: row.embedColor,
    logChannelId: row.logChannelId,
    moduleFlags: row.moduleFlags ?? DEFAULT_MODULE_FLAGS,
    moderation: row.moderation,
    community: row.community,
    features: row.features,
  });
  if (salvaged.problems.length) {
    // someone saved a value this build can't read meanwhile; our keys are in, and saves from here leave theirs be
    logger.warn({ guildId, problems: salvaged.problems.slice(0, 20) }, "saved settings, but the row has values this ZARU can't read");
  }
  return { settings: salvaged.settings, badKeys: salvaged.badKeys };
}

/**
 * saves `next`, which must be built from settings ZARU handed out (guildConfig.get, ensureGuildSettings, an
 * earlier save). Only the values that differ from what it was built from are written, one JSONB key at a time,
 * so a slow command can't undo what another writer saved meanwhile. Pass `base` when `next` was rebuilt in a way
 * that dropped its origin (it normally survives spreads, structuredClone and JSON copies). Throws
 * SettingsNotLoadedError for settings built on stand-ins, for a change to a stored value this build can't read,
 * and for settings whose starting point has been forgotten (built long ago on a busy server, with no `base`).
 */
export async function persistGuildSettings(
  client: KnoxClient,
  guildId: string,
  next: GuildSettings,
  base?: GuildSettings,
) {
  const own = originOf(guildId, next);
  if (!own && !base && isForgottenOrigin(guildId, next)) {
    // built so long ago (on a busy server) that its starting point is gone: the live row would be the wrong
    // thing to diff against, since every key changed since then would be written back
    logger.warn({ guildId }, "settings save refused: what it was built from has been forgotten");
    throw new SettingsNotLoadedError(STALE_MESSAGE);
  }
  const origin = own ?? (base ? (originOf(guildId, base) ?? { standIn: null, snapshot: base }) : null);
  // built on stand-ins: writing would put defaults over the real row
  if (origin?.standIn) {
    throw new SettingsNotLoadedError(origin.standIn === "unreadable" ? UNREADABLE_MESSAGE : undefined);
  }

  let from = origin?.snapshot;
  let badKeys = origin?.badKeys ?? [];
  if (!from) {
    // origin unknown (never stamped): diff against the settings loaded right now, and only if those are real
    const loaded = client.guildConfig.peek(guildId);
    if (!loaded) throw new SettingsNotLoadedError();
    const live = originOf(guildId, loaded.settings);
    from = live && !live.standIn ? live.snapshot : loaded.settings;
    badKeys = (live && !live.standIn ? live.badKeys : loaded.badKeys) ?? [];
  }

  const parsed = parseGuildSettings(next);
  const patch = diffGuildSettings(from, parsed);
  // the stored value there is one this build can't read (a newer dashboard's): it shows as a default here, and
  // writing over it would lose it. Every other key saves as usual.
  const touched = settingsPatchTouches(patch, badKeys);
  if (touched.length) {
    logger.warn({ guildId, keys: touched }, "settings save refused: it changes values this ZARU can't read");
    throw new SettingsNotLoadedError(UNREADABLE_MESSAGE);
  }
  if (isEmptySettingsPatch(patch)) {
    // nothing to write; the answer shares the caller's starting point instead of adding one
    const carrier = [next, base].find((s) => originOf(guildId, s)?.standIn === null);
    return carrier ? shareOrigin(carrier, parsed) : stampOrigin(guildId, parsed, parsed, badKeys);
  }

  const saved = await writePatch(client, guildId, parsed, patch, badKeys);
  await notifyGuildConfig(client.pool, guildId);
  client.guildConfig.invalidate(guildId);
  invalidateEconomyCaps(guildId);
  // the caller's object now matches what it saved, so a later save built from it writes only later changes
  stampOrigin(guildId, next, parsed, [...badKeys, ...saved.badKeys]);
  return stampOrigin(guildId, saved.settings, saved.settings, saved.badKeys);
}
