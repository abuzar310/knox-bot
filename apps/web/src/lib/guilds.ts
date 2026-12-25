import { eq, sql, type AnyColumn } from "drizzle-orm";
import {
  guildPermissionRoles,
  guildSettings,
  guilds,
  type KnoxDb,
} from "@knox/db";
import {
  mergeModuleFlags,
  parseGuildSettings,
  salvageGuildSettings,
  type FeatureConfig,
  type CommunityConfig,
  type GuildSettings,
  type ModerationConfig,
} from "@knox/config";
import { DEFAULT_MODULE_FLAGS, type KnoxRank, type ModuleId } from "@knox/shared";
import {
  DEFAULT_COMMUNITY_CONFIG,
  DEFAULT_FEATURE_CONFIG,
  DEFAULT_MODERATION_CONFIG,
} from "@knox/db";
import { bumpGuildConfig } from "./notify";
import { getDb } from "./db";

export type DiscordGuild = {
  id: string;
  name: string;
  icon: string | null;
  owner: boolean;
  permissions: string;
};

const MANAGE_GUILD = 0x20n;

export async function fetchUserGuilds(accessToken: string): Promise<DiscordGuild[]> {
  const res = await fetch("https://discord.com/api/users/@me/guilds", {
    headers: { Authorization: `Bearer ${accessToken}` },
    next: { revalidate: 0 },
  });
  if (!res.ok) {
    throw new Error(`Discord guilds fetch failed: ${res.status}`);
  }
  return (await res.json()) as DiscordGuild[];
}

export function canManageGuild(guild: DiscordGuild) {
  if (guild.owner) return true;
  try {
    return (BigInt(guild.permissions) & MANAGE_GUILD) === MANAGE_GUILD;
  } catch {
    return false;
  }
}

export async function fetchBotGuildIds(): Promise<Set<string>> {
  const { db } = getDb();
  const rows = await db.select({ id: guilds.id }).from(guilds);
  return new Set(rows.map((r) => r.id));
}

export async function ensureGuildRow(
  db: KnoxDb,
  guild: { id: string; name: string; icon: string | null; ownerId?: string },
) {
  await db
    .insert(guilds)
    .values({
      id: guild.id,
      name: guild.name,
      icon: guild.icon,
      ownerId: guild.ownerId ?? "unknown",
    })
    .onConflictDoUpdate({
      target: guilds.id,
      set: {
        name: guild.name,
        icon: guild.icon,
      },
    });

  const [existing] = await db
    .select()
    .from(guildSettings)
    .where(eq(guildSettings.guildId, guild.id))
    .limit(1);

  if (!existing) {
    // the bot may create the row at the same moment; theirs wins
    await db
      .insert(guildSettings)
      .values({
        guildId: guild.id,
        moduleFlags: DEFAULT_MODULE_FLAGS,
        moderation: DEFAULT_MODERATION_CONFIG,
        community: DEFAULT_COMMUNITY_CONFIG,
        features: DEFAULT_FEATURE_CONFIG,
      })
      .onConflictDoNothing({ target: guildSettings.guildId });
  }
}

export async function getGuildSettings(guildId: string): Promise<GuildSettings> {
  return (await loadGuildSettings(guildId)).settings;
}

/** the settings, plus the keys whose stored value this build can't read (they show as their defaults) */
export async function loadGuildSettings(guildId: string): Promise<{ settings: GuildSettings; badKeys: string[] }> {
  const { db } = getDb();
  const [row] = await db
    .select()
    .from(guildSettings)
    .where(eq(guildSettings.guildId, guildId))
    .limit(1);

  if (!row) {
    return { settings: parseGuildSettings({ moduleFlags: DEFAULT_MODULE_FLAGS }), badKeys: [] };
  }

  // a value this build rejects (a bot or dashboard on another version wrote it) shows as its default instead of
  // breaking every page; saving that page writes a valid value over it, and nothing else on the row is touched
  const { settings, problems, badKeys } = salvageGuildSettings({
    locale: row.locale,
    embedColor: row.embedColor,
    logChannelId: row.logChannelId,
    moduleFlags: mergeModuleFlags(row.moduleFlags),
    moderation: row.moderation ?? DEFAULT_MODERATION_CONFIG,
    community: row.community ?? DEFAULT_COMMUNITY_CONFIG,
    features: row.features ?? DEFAULT_FEATURE_CONFIG,
  });
  if (problems.length) {
    console.warn(`guild ${guildId} settings have values this dashboard can't read:`, problems.slice(0, 20));
  }
  return { settings, badKeys };
}

/** `column || changed`: Postgres merges the top-level keys in one statement, so keys this save didn't touch stay as they are */
function mergeKeys(column: AnyColumn, changed: Record<string, unknown>) {
  return sql`${column} || ${JSON.stringify(changed)}::jsonb`;
}

/** the patched keys of one section, with the validated values from `next` */
function pickKeys(patch: object | undefined, next: object): Record<string, unknown> | null {
  if (!patch) return null;
  const keys = Object.entries(patch)
    .filter(([, value]) => value !== undefined)
    .map(([key]) => key);
  if (!keys.length) return null;
  const parsed = next as Record<string, unknown>;
  return Object.fromEntries(keys.map((key) => [key, parsed[key]]));
}

export async function updateGuildSettings(
  guildId: string,
  patch: {
    embedColor?: string;
    logChannelId?: string | null;
    moduleFlags?: Partial<Record<ModuleId, boolean>>;
    locale?: string;
    moderation?: Partial<ModerationConfig>;
    community?: Partial<CommunityConfig>;
    features?: Partial<FeatureConfig>;
  },
  actorId: string,
) {
  const { db } = getDb();
  // `current` is only for validating the merged result; the write below touches just the patched keys, so the
  // bot's live state (counting, raid mode, pending roles) and keys a newer bot added are never overwritten
  const current = await getGuildSettings(guildId);
  const next = parseGuildSettings({
    locale: patch.locale ?? current.locale,
    embedColor: patch.embedColor ?? current.embedColor,
    logChannelId:
      patch.logChannelId === undefined ? current.logChannelId : patch.logChannelId,
    moduleFlags: mergeModuleFlags({
      ...current.moduleFlags,
      ...(patch.moduleFlags ?? {}),
    }),
    moderation: {
      ...current.moderation,
      ...(patch.moderation ?? {}),
    },
    community: {
      ...current.community,
      ...(patch.community ?? {}),
    },
    features: {
      ...current.features,
      ...(patch.features ?? {}),
    },
  });

  const moduleFlags = pickKeys(patch.moduleFlags, next.moduleFlags);
  const moderation = pickKeys(patch.moderation, next.moderation);
  const community = pickKeys(patch.community, next.community);
  const features = pickKeys(patch.features, next.features);
  const now = new Date();
  await db
    .insert(guildSettings)
    .values({
      guildId,
      locale: next.locale,
      embedColor: next.embedColor,
      logChannelId: next.logChannelId,
      moduleFlags: next.moduleFlags,
      moderation: next.moderation,
      community: next.community,
      features: next.features,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: guildSettings.guildId,
      set: {
        updatedAt: now,
        ...(patch.locale !== undefined ? { locale: next.locale } : {}),
        ...(patch.embedColor !== undefined ? { embedColor: next.embedColor } : {}),
        ...(patch.logChannelId !== undefined ? { logChannelId: next.logChannelId } : {}),
        ...(moduleFlags ? { moduleFlags: mergeKeys(guildSettings.moduleFlags, moduleFlags) } : {}),
        ...(moderation ? { moderation: mergeKeys(guildSettings.moderation, moderation) } : {}),
        ...(community ? { community: mergeKeys(guildSettings.community, community) } : {}),
        ...(features ? { features: mergeKeys(guildSettings.features, features) } : {}),
      },
    });

  await bumpGuildConfig(guildId);
  void actorId;
  return next;
}

export async function getPermissionRoles(guildId: string) {
  const { db } = getDb();
  return db
    .select()
    .from(guildPermissionRoles)
    .where(eq(guildPermissionRoles.guildId, guildId));
}

export async function setPermissionRole(
  guildId: string,
  rank: KnoxRank,
  roleId: string,
) {
  const { db } = getDb();
  // one statement on the (guild, rank) unique index: never a moment with the rank unmapped, and two saves at
  // once can't both insert
  await db
    .insert(guildPermissionRoles)
    .values({ guildId, rank, roleId })
    .onConflictDoUpdate({
      target: [guildPermissionRoles.guildId, guildPermissionRoles.rank],
      set: { roleId },
    });
  await bumpGuildConfig(guildId);
}
