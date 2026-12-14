import type { Collection, Guild, Invite } from "discord.js";
import type { KnoxClient } from "../../../client.js";
import { logger } from "../../../logger.js";

// expiresAt: when the invite runs out of time (ms), null when it never does
type KnownInvite = { inviterId: string | null; uses: number; maxUses: number; expiresAt?: number | null };

// who made each invite and how many uses it allows, as last fetched. An invite that reaches its last use (every
// single-use invite) vanishes from Discord at once, so this is the only record of who made it.
const knownInvites = new Map<string, Map<string, KnownInvite>>();
// how often each server's vanity URL had been used when ZARU last looked
const vanityUses = new Map<string, number>();

type Detected = { inviterId: string | null; code: string | null };
const unknownInviter = (): Detected => ({ inviterId: null, code: null });

function knownFrom(invites: Collection<string, Invite>) {
  const map = new Map<string, KnownInvite>();
  for (const invite of invites.values()) {
    map.set(invite.code, knownInvite(invite));
  }
  return map;
}

function knownInvite(invite: Invite): KnownInvite {
  return {
    inviterId: invite.inviterId ?? invite.inviter?.id ?? null,
    uses: invite.uses ?? 0,
    maxUses: invite.maxUses ?? 0,
    expiresAt: invite.expiresTimestamp ?? null,
  };
}

/** remembers who made a new invite (for the InviteCreate event), so a used-up one can still be credited */
export function rememberInvite(invite: Invite) {
  if (!invite.guild) return;
  const map = knownInvites.get(invite.guild.id) ?? new Map<string, KnownInvite>();
  map.set(invite.code, knownInvite(invite));
  knownInvites.set(invite.guild.id, map);
}

/** the vanity URL and its use count, when the server has one ZARU can read */
async function vanityNow(guild: Guild) {
  if (!guild.vanityURLCode) return null;
  const vanity = await guild.fetchVanityData().catch(() => null);
  return vanity?.code ? { code: vanity.code, uses: vanity.uses } : null;
}

export async function snapshotGuildInvites(client: KnoxClient, guildId: string) {
  const guild = client.guilds.cache.get(guildId);
  if (!guild) return;
  try {
    const invites = await guild.invites.fetch();
    client.inviteCache.set(guildId, usesMap(invites));
    knownInvites.set(guildId, knownFrom(invites));
    const vanity = await vanityNow(guild);
    if (vanity) vanityUses.set(guildId, vanity.uses);
  } catch (err) {
    logger.warn({ err, guildId }, "could not fetch invites — grant Manage Server");
  }
}

export function usesMap(invites: Collection<string, Invite>) {
  const map = new Map<string, number>();
  for (const invite of invites.values()) {
    map.set(invite.code, invite.uses ?? 0);
  }
  return map;
}

export type SeenInvite = { code: string; uses: number; inviterId: string | null };

type UsedInvite = { code: string; inviterId: string | null };

/** an invite whose use count went up since `before`: direct evidence of which one the new member used */
export function inviteWithMoreUses(
  before: ReadonlyMap<string, number>,
  known: ReadonlyMap<string, KnownInvite>,
  now: readonly SeenInvite[],
): UsedInvite | null {
  for (const invite of now) {
    const earlier = before.get(invite.code) ?? known.get(invite.code)?.uses;
    // an invite ZARU never saw only counts on its first use; with more, earlier joins were missed
    if (earlier === undefined ? invite.uses === 1 : invite.uses > earlier) return { code: invite.code, inviterId: invite.inviterId };
  }
  return null;
}

/**
 * a limited invite that vanished on its last use (only when exactly one fits). Only a guess: a revoked or timed-out
 * invite vanishes the same way. One already expired at `at` never counts; a revoked one can't be told apart here.
 */
export function usedUpInvite(
  before: ReadonlyMap<string, number>,
  known: ReadonlyMap<string, KnownInvite>,
  now: readonly SeenInvite[],
  at = Date.now(),
): UsedInvite | null {
  const present = new Set(now.map((invite) => invite.code));
  const usedUp = [...known.entries()].filter(
    ([code, info]) =>
      !present.has(code) &&
      info.maxUses > 0 &&
      (before.get(code) ?? info.uses) + 1 >= info.maxUses &&
      (info.expiresAt ?? Infinity) > at,
  );
  if (usedUp.length === 1) {
    const [code, info] = usedUp[0]!;
    return { code, inviterId: info.inviterId };
  }
  return null;
}

/**
 * the invite a new member most likely used: one whose use count went up since `before`, else a limited invite
 * that vanished on its last use (only when exactly one fits). Null when it can't be told.
 */
export function findUsedInvite(
  before: ReadonlyMap<string, number>,
  known: ReadonlyMap<string, KnownInvite>,
  now: readonly SeenInvite[],
  at = Date.now(),
): UsedInvite | null {
  return inviteWithMoreUses(before, known, now) ?? usedUpInvite(before, known, now, at);
}

export async function detectInviter(client: KnoxClient, guildId: string): Promise<Detected> {
  const guild = client.guilds.cache.get(guildId);
  if (!guild) return unknownInviter();

  // the member joined before this ran, so an invite already expired by now can't be the one they used
  const startedAt = Date.now();
  // copied before the fetch: the InviteDelete for a used-up invite can arrive while it runs
  const cachedBefore = client.inviteCache.get(guildId);
  const before = cachedBefore ? new Map(cachedBefore) : null;
  const known = new Map(knownInvites.get(guildId) ?? []);

  try {
    const invites = await guild.invites.fetch();
    client.inviteCache.set(guildId, usesMap(invites));
    knownInvites.set(guildId, knownFrom(invites));

    // nothing to compare with (ZARU just joined, or couldn't read invites before): any guess would be wrong, so
    // this join stays unknown and the next one is measured from here
    if (!before) {
      const vanity = await vanityNow(guild);
      if (vanity) vanityUses.set(guildId, vanity.uses);
      return unknownInviter();
    }

    const seen = [...invites.values()].map((invite) => ({
      code: invite.code,
      uses: invite.uses ?? 0,
      inviterId: invite.inviterId ?? invite.inviter?.id ?? null,
    }));
    const used = inviteWithMoreUses(before, known, seen);
    if (used) return used;

    // the vanity URL, but only when its own count went up. That is direct evidence, so it is checked before the
    // used-up guess below (a revoked or timed-out invite vanishes too, and must not take a vanity join's credit)
    const vanity = await vanityNow(guild);
    if (vanity) {
      const earlier = vanityUses.get(guildId);
      vanityUses.set(guildId, vanity.uses);
      if (earlier !== undefined && vanity.uses > earlier) return { inviterId: "vanity", code: vanity.code };
    }
    return usedUpInvite(before, known, seen, startedAt) ?? unknownInviter();
  } catch (err) {
    logger.warn({ err, guildId }, "invite detect failed");
    return unknownInviter();
  }
}
