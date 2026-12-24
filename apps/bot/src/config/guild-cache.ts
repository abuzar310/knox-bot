import { eq } from "drizzle-orm";
import {
  commandOverrides,
  guildPermissionRoles,
  guildSettings,
  type KnoxDb,
} from "@knox/db";
import { parseGuildSettings, salvageGuildSettings, type GuildSettings } from "@knox/config";
import { DEFAULT_MODULE_FLAGS, MODULE_IDS } from "@knox/shared";
import type { CommandOverrideRow, PermissionRoleRow } from "../types.js";
import { logger } from "../logger.js";
import { markConfigUnknown } from "../permissions/resolve.js";
import { stampOrigin, stampStandIn, type StandInReason } from "./settings-origin.js";

type CachedGuild = {
  settings: GuildSettings;
  permissionRows: PermissionRoleRow[];
  overrides: CommandOverrideRow[];
  /** true when these are stand-ins (the database was slow or down): never save them back */
  degraded?: boolean;
  /** why they are stand-ins */
  degradedReason?: StandInReason;
  /**
   * values of the stored row this build can't read ("section.key" or a top-level key), served as their defaults;
   * a save that would change one is refused, everything else saves normally
   */
  badKeys?: string[];
};

/** how long a row with unreadable values is served before it is read again (a fix on the dashboard clears it) */
const UNREADABLE_RETRY_MS = 30_000;

/**
 * what get() serves while the database hasn't answered. Nothing can be saved from it, ranks and command checks
 * fail closed (no staff list or overrides known), and every module but core is off, so nothing acts on defaults
 * the server may have switched off.
 */
export function loadingStandIn(): CachedGuild {
  const moduleFlags = Object.fromEntries(MODULE_IDS.map((id) => [id, id === "core"]));
  return {
    settings: stampStandIn(parseGuildSettings({ moduleFlags }), "loading"),
    permissionRows: markConfigUnknown([]),
    overrides: markConfigUnknown([]),
    degraded: true,
    degradedReason: "loading",
  };
}

export class GuildConfigCache {
  private cache = new Map<string, CachedGuild>();
  /** rows with values this build can't read: served for a short while, then read again (never cached for good) */
  private unreadable = new Map<string, { value: CachedGuild; until: number }>();
  /** one load per guild at a time */
  private loading = new Map<string, Promise<CachedGuild>>();
  /** bumped by every invalidate, so a load that started before it can't cache what it read */
  private generations = new Map<string, number>();

  /** others that keep something of a server which changes with its settings */
  private listeners: Array<(guildId: string) => void> = [];

  constructor(private readonly db: KnoxDb) {}

  onInvalidate(listener: (guildId: string) => void) {
    this.listeners.push(listener);
  }

  invalidate(guildId: string) {
    for (const listener of this.listeners) listener(guildId);
    this.cache.delete(guildId);
    this.unreadable.delete(guildId);
    this.loading.delete(guildId);
    this.generations.set(guildId, this.generation(guildId) + 1);
  }

  /** the real, loaded config if we have it (stand-ins are never cached; a row with unreadable values while fresh) */
  peek(guildId: string): CachedGuild | undefined {
    const hit = this.cache.get(guildId);
    if (hit) return hit;
    const broken = this.unreadable.get(guildId);
    return broken && broken.until > Date.now() ? broken.value : undefined;
  }

  async get(guildId: string): Promise<CachedGuild> {
    const known = this.peek(guildId);
    if (known) return known;

    // a cold database can exceed Discord's 3s ack: serve stand-ins now (marked degraded, not cached) and keep
    // loading in the background so the next call gets the real thing
    const pending = this.loading.get(guildId) ?? this.startLoad(guildId);
    return firstResolved(
      pending.catch(() => loadingStandIn()),
      1500,
      loadingStandIn(),
    );
  }

  private generation(guildId: string) {
    return this.generations.get(guildId) ?? 0;
  }

  private startLoad(guildId: string): Promise<CachedGuild> {
    const generation = this.generation(guildId);
    const promise: Promise<CachedGuild> = this.load(guildId)
      .then((value) => {
        // invalidated while this load ran: what it read may be older than the save that invalidated it, so it
        // only answers the callers already waiting
        if (this.generation(guildId) === generation) {
          if (value.badKeys?.length) this.unreadable.set(guildId, { value, until: Date.now() + UNREADABLE_RETRY_MS });
          else this.cache.set(guildId, value);
        }
        return value;
      })
      .catch((err: unknown) => {
        logger.warn({ err, guildId }, "guild settings load failed");
        throw err;
      })
      .finally(() => {
        if (this.loading.get(guildId) === promise) this.loading.delete(guildId);
      });
    this.loading.set(guildId, promise);
    return promise;
  }

  private async load(guildId: string): Promise<CachedGuild> {
    const [settingsRow] = await this.db
      .select()
      .from(guildSettings)
      .where(eq(guildSettings.guildId, guildId))
      .limit(1);

    const permissionRows = (await this.db
      .select({
        rank: guildPermissionRoles.rank,
        roleId: guildPermissionRoles.roleId,
      })
      .from(guildPermissionRoles)
      .where(eq(guildPermissionRoles.guildId, guildId))) as PermissionRoleRow[];

    const overrides = (await this.db
      .select({
        commandName: commandOverrides.commandName,
        allowType: commandOverrides.allowType,
        allowId: commandOverrides.allowId,
        effect: commandOverrides.effect,
      })
      .from(commandOverrides)
      .where(eq(commandOverrides.guildId, guildId))) as CommandOverrideRow[];

    const { settings, problems, badKeys } = salvageGuildSettings(
      settingsRow
        ? {
            locale: settingsRow.locale,
            embedColor: settingsRow.embedColor,
            logChannelId: settingsRow.logChannelId,
            moduleFlags: settingsRow.moduleFlags ?? DEFAULT_MODULE_FLAGS,
            moderation: settingsRow.moderation,
            community: settingsRow.community,
            features: settingsRow.features,
          }
        : {
            moduleFlags: DEFAULT_MODULE_FLAGS,
          },
    );

    if (problems.length) {
      // usually a newer dashboard saved a value this build rejects. The values that did parse are used and saved
      // as usual (a save writes only the keys it changed); the bad ones show as defaults and are never written
      // over, so the newer value stays until it is fixed or ZARU is updated
      logger.error(
        { guildId, problems: problems.slice(0, 20), badKeys },
        "guild settings row has values this ZARU can't read: using defaults for them and refusing saves that change them",
      );
      return { settings: stampOrigin(guildId, settings, settings, badKeys), permissionRows, overrides, badKeys };
    }

    return { settings: stampOrigin(guildId, settings), permissionRows, overrides };
  }
}

export async function firstResolved<T>(
  promise: Promise<T>,
  ms: number,
  fallback: T,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((resolve) => {
        timer = setTimeout(() => resolve(fallback), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
