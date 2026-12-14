// Discord calls made with the signed-in person's token. Every dashboard page and every save needs their server
// list; asked for fresh each time, a few quick clicks hit Discord's rate limit (429) and the page broke. Lists are
// kept for a short while and a 429 is waited out once or twice instead.
import { createHash } from "node:crypto";
import { redirect, unstable_rethrow } from "next/navigation";
import type { DiscordGuild } from "@/lib/guilds";
import { TtlCache, discordRetryAfterMs, rankMappingAccess, type RankMappingAccess } from "./rules";

const API = "https://discord.com/api/v10";
/** how long a server list (or someone's roles) is reused: short, so a lost Manage Server stops working soon */
const CACHE_MS = 30_000;
const MAX_TRIES = 3;
/** a 429 asking for a longer pause than this is reported instead of holding the page */
const MAX_WAIT_MS = 5_000;
/** where a dead Discord login is sent; the login page explains it */
export const LOGIN_EXPIRED_PATH = "/login?error=expired";

const guildLists = new TtlCache<Promise<DiscordGuild[]>>();
const memberRoles = new TtlCache<Promise<string[] | null>>();

/** Discord said 401: the token ran out or was revoked, and only signing in again helps */
class DiscordLoginExpired extends Error {}

/** the token itself is never kept as a key, only its hash */
const tokenKey = (accessToken: string) => createHash("sha256").update(accessToken).digest("hex");

/** GET a Discord API path with the person's token; null for the statuses listed in `nullOn` */
async function discordGet<T>(path: string, accessToken: string, nullOn: number[] = []): Promise<T | null> {
  for (let attempt = 1; ; attempt++) {
    const res = await fetch(`${API}${path}`, {
      headers: { Authorization: `Bearer ${accessToken}` },
      cache: "no-store",
      signal: AbortSignal.timeout(10_000),
    });
    if (res.status === 401) throw new DiscordLoginExpired();
    if (res.status === 429) {
      const wait = discordRetryAfterMs(await res.json().catch(() => null), res.headers);
      if (attempt >= MAX_TRIES || wait > MAX_WAIT_MS) {
        throw new Error(`Discord is rate limiting ${path}; try again in ${Math.ceil(wait / 1000)} s`);
      }
      await new Promise((resolve) => setTimeout(resolve, wait));
      continue;
    }
    if (nullOn.includes(res.status)) return null;
    if (!res.ok) throw new Error(`Discord ${path} failed: ${res.status}`);
    return (await res.json()) as T;
  }
}

/** one shared request per key while it is fresh; a failed one is forgotten at once so the next try asks again */
async function cached<T>(cache: TtlCache<Promise<T>>, key: string, load: () => Promise<T>): Promise<T> {
  let pending = cache.get(key);
  if (!pending) {
    const loading = load();
    pending = loading;
    cache.set(key, loading, CACHE_MS);
    loading.catch(() => {
      if (cache.get(key) === loading) cache.delete(key);
    });
  }
  try {
    return await pending;
  } catch (err) {
    if (err instanceof DiscordLoginExpired) redirect(LOGIN_EXPIRED_PATH);
    throw err;
  }
}

/** the servers the signed-in person is in (with their permissions there); sends them to log in again on a 401 */
export async function getUserGuilds(accessToken: string): Promise<DiscordGuild[]> {
  return cached(guildLists, tokenKey(accessToken), async () => {
    return (await discordGet<DiscordGuild[]>("/users/@me/guilds", accessToken)) ?? [];
  });
}

/**
 * Their role ids in one server, or null when Discord won't say: a login from before the dashboard asked for the
 * `guilds.members.read` scope gets 403 until they sign in again.
 */
export async function getMemberRoleIds(accessToken: string, guildId: string): Promise<string[] | null> {
  return cached(memberRoles, `${tokenKey(accessToken)}:${guildId}`, async () => {
    const member = await discordGet<{ roles?: string[] }>(
      `/users/@me/guilds/${encodeURIComponent(guildId)}/member`,
      accessToken,
      [403, 404],
    );
    return member?.roles ?? null;
  });
}

/** rankMappingAccess, looking their roles up on Discord only when the answer depends on them */
export async function checkRankMappingAccess(
  guild: DiscordGuild,
  accessToken: string,
  rankRoles: ReadonlyArray<{ rank: string; roleId: string }>,
): Promise<RankMappingAccess> {
  const base = { owner: guild.owner, permissions: guild.permissions, rankRoles };
  const first = rankMappingAccess(base);
  if (first !== "need-roles") return first;
  const memberRoleIds = await getMemberRoleIds(accessToken, guild.id).catch((err: unknown) => {
    // the redirect for a dead login still happens; any other failure just leaves the roles unknown (so: no)
    unstable_rethrow(err);
    console.warn("couldn't read member roles from Discord:", err);
    return null;
  });
  return rankMappingAccess({ ...base, memberRoleIds });
}
