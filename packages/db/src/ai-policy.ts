// Saving a server's settings for ZARU's AI, for the bot and the website. The caller has checked who may change what.
import { and, eq, sql } from "drizzle-orm";
import type { KnoxDb } from "./client.js";
import { aiPolicies, auditLogs, guilds } from "./schema.js";

export type AiPolicySave = {
  guild: { id: string; name: string; ownerId: string };
  /** the version the change was made to; 0: nothing was saved then */
  readVersion: number;
  /** only what differs from the defaults (trimPolicy) */
  policy: Record<string, unknown>;
  before: Record<string, unknown>;
  by: string;
  /** the save of the co-owners and trusted roles: they count for as long as this person owns the server */
  crown?: string;
};

/** the new version, or null when somebody else saved meanwhile. One transaction, with a line in audit_logs; the bot hears of it once it stands */
export async function saveAiPolicy(db: KnoxDb, { guild, readVersion, policy, before, by, crown }: AiPolicySave): Promise<number | null> {
  return db.transaction(async (tx) => {
    await tx.insert(guilds).values(guild).onConflictDoNothing({ target: guilds.id });
    const version = readVersion + 1;
    // /ai writes the line in the mod log itself, so this version counts as told
    const row = { policy, version, loggedVersion: version, updatedBy: by, ...(crown ? { ownerId: crown, ownerTold: null } : {}) };
    const saved = readVersion
      ? await tx
          .update(aiPolicies)
          .set({ ...row, updatedAt: sql`now()` })
          .where(and(eq(aiPolicies.guildId, guild.id), eq(aiPolicies.version, readVersion)))
          .returning({ version: aiPolicies.version })
      : await tx.insert(aiPolicies).values({ guildId: guild.id, ...row }).onConflictDoNothing({ target: aiPolicies.guildId }).returning({ version: aiPolicies.version });
    if (!saved.length) return null;
    await tx.insert(auditLogs).values({ guildId: guild.id, actorId: by, action: "ai_policy", payload: { before, after: policy, version } });
    await tx.execute(sql`select pg_notify('knox_guild_config', ${guild.id})`);
    return version;
  });
}

/** true for the one who may tell this new owner that the last one's co-owners and trusted roles are paused */
export async function claimOwnerNotice(db: KnoxDb, guildId: string, ownerId: string): Promise<boolean> {
  const rows = await db
    .update(aiPolicies)
    .set({ ownerTold: ownerId })
    .where(and(eq(aiPolicies.guildId, guildId), sql`${aiPolicies.ownerTold} is distinct from ${ownerId}`))
    .returning({ guildId: aiPolicies.guildId });
  return rows.length > 0;
}
