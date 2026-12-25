// Discord calls made with the signed-in person's token. Every dashboard page and every save needs their server
// list; asked for fresh each time, a few quick clicks hit Discord's rate limit (429) and the page broke. Lists are
// kept for a short while and a 429 is waited out once or twice instead.
import { createHash } from "node:crypto";
import { redirect, unstable_rethrow } from "next/navigation";
import { getPermissionRoles, type DiscordGuild } from "@/lib/guilds";
import { TtlCache, discordRetryAfterMs, saveAccess, sharedLoad, type SaveAccess } from "./rules";

const API = "https://discord.com/api/v10";
/** how long a server list (or someone's roles) is reused: short, so a lost Manage Server stops working soon */
const CACHE_MS = 30_000;
const MAX_TRIES = 3;
/** a 429 asking for a longer pause than this is reported instead of holding the page */
const MAX_WAIT_MS = 5_000;
/** where a dead Discord login is sent; the login page explains it */
export const LOGIN_EXPIRED_PATH = "/login?error=expired";

// kept on globalThis: Next.js loads this file once for pages and once for saves, and a page should see what a save
// just learned
const shared = globalThis as unknown as {
  zaruGuildLists?: TtlCache<Promise<DiscordGuild[]>>;
  zaruMemberRoles?: TtlCache<Promise<string[] | null>>;
};
const guildLists = (shared.zaruGuildLists ??= new TtlCache());
const memberRoles = (shared.zaruMemberRoles ??= new TtlCache());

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

/** sharedLoad for Discord answers; a dead login goes to the login page */
async function cached<T>(cache: TtlCache<Promise<T>>, key: string, load: () => Promise<T>, fresh: boolean): Promise<T> {
  try {
    return await sharedLoad(cache, key, CACHE_MS, load, fresh);
  } catch (err) {
    if (err instanceof DiscordLoginExpired) redirect(LOGIN_EXPIRED_PATH);
    throw err;
  }
}

/** the servers the signed-in person is in (with their permissions there); sends them to log in again on a 401 */
export async function getUserGuilds(accessToken: string, { fresh = false } = {}): Promise<DiscordGuild[]> {
  return cached(guildLists, tokenKey(accessToken), async () => {
    return (await discordGet<DiscordGuild[]>("/users/@me/guilds", accessToken)) ?? [];
  }, fresh);
}

/**
 * Their role ids in one server, or null when Discord won't say: a login from before the dashboard asked for the
 * `guilds.members.read` scope gets 403 until they sign in again.
 */
export async function getMemberRoleIds(
  accessToken: string,
  guildId: string,
  { fresh = false } = {},
): Promise<string[] | null> {
  return cached(memberRoles, `${tokenKey(accessToken)}:${guildId}`, async () => {
    const member = await discordGet<{ roles?: string[] }>(
      `/users/@me/guilds/${encodeURIComponent(guildId)}/member`,
      accessToken,
      [403, 404],
    );
    return member?.roles ?? null;
  }, fresh);
}

/**
 * Whether they may save this server's settings. Pages use it to lock their forms; every save asks again with
 * `fresh`, so a rank taken away while a page was open counts at once.
 */
export async function getSaveAccess(
  guild: DiscordGuild,
  accessToken: string,
  { fresh = false } = {},
): Promise<SaveAccess> {
  // a failed lookup leaves the rank unknown (so: no); the redirect for a dead login still happens
  const orNull = async <T>(what: string, load: Promise<T>): Promise<T | null> => {
    try {
      return await load;
    } catch (err) {
      unstable_rethrow(err);
      console.warn(`couldn't read ${what}:`, err);
      return null;
    }
  };
  return saveAccess(guild, {
    rankRoles: () => orNull("rank roles from the database", getPermissionRoles(guild.id)),
    memberRoleIds: () => orNull("member roles from Discord", getMemberRoleIds(accessToken, guild.id, { fresh })),
  });
}
