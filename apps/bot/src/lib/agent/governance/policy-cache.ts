// A server's own settings for ZARU's AI, as they count right now (design-wave2.md §7.6). They are read with the bot's
// own connection, so they also hold before the AI is ready. A server without a row has the defaults; one whose row
// can't be read has none at all, and then no turn starts and no write runs. The checks themselves are in entry.ts,
// turn.ts and gate.ts. This file loads the table when it is asked for the first time, never with the bot.
import type { Guild, GuildBasedChannel } from "discord.js";
import { eq } from "drizzle-orm";
import { DEFAULT_AI_POLICY, readPolicy, type AiPolicy } from "@knox/config";
import type { KnoxClient } from "../../../client.js";
import { logger } from "../../../logger.js";
import { SETTINGS_LOADING_REASON } from "../../../permissions/resolve.js";
import { soon } from "../context/soon.js";

export type Governance = {
  policy: AiPolicy;
  /** 0: nothing was ever saved */
  version: number;
  /** who had the crown when the co-owners and trusted roles were last saved */
  ownerId: string | null;
  updatedBy: string | null;
  updatedAt: Date | null;
};
export type PolicyRow = { guildId: string; policy: unknown; version: number; ownerId: string | null; ownerTold: string | null; updatedBy: string; updatedAt: Date };
/** null: the row is there, and this version of ZARU can't read it */
type Known = { governance: Governance | null; newer: boolean; at: number };

/** how old a copy may get when nobody told the bot of a change; the area's job reads all of them again before that */
const KEEP_MS = 60_000;
const READ_MS = 2_000;
const NO_TABLE = "42P01";
const NOTHING_SAVED: Governance = { policy: DEFAULT_AI_POLICY, version: 0, ownerId: null, updatedBy: null, updatedAt: null };
const NEWER = "These AI settings were saved by a newer version of ZARU. Update ZARU on the PC it runs on.";

type Book = { known: Map<string, Known>; loading: Map<string, Promise<Known>>; /** goes up with every change: a read that began before it is not kept */ changes: number };
/** by client, like everything that belongs to one running bot */
const books = new WeakMap<object, Book>();
function bookOf(client: object): Book {
  let book = books.get(client);
  if (!book) books.set(client, (book = { known: new Map(), loading: new Map(), changes: 0 }));
  return book;
}

const codeOf = (err: unknown): unknown => (err as { code?: unknown; cause?: { code?: unknown } } | null)?.code ?? (err as { cause?: { code?: unknown } } | null)?.cause?.code;

/** null: every server's */
async function rowsOf(client: KnoxClient, guildId: string | null): Promise<PolicyRow[]> {
  const { aiPolicies } = await import("@knox/db");
  try {
    const all = client.db.select().from(aiPolicies);
    return ((await (guildId ? all.where(eq(aiPolicies.guildId, guildId)) : all)) as PolicyRow[]).filter((row) => !guildId || row.guildId === guildId);
  } catch (err) {
    // before the first update with this table nobody can have saved anything
    if (codeOf(err) === NO_TABLE) return [];
    throw err;
  }
}

/** saves the log has named */
const told = new Set<string>();

function knownFrom(guildId: string, row: PolicyRow | undefined): Known {
  const at = Date.now();
  if (!row) return { governance: NOTHING_SAVED, newer: false, at };
  const read = readPolicy(row.policy);
  if (read.ok) return { governance: { policy: read.policy, version: row.version, ownerId: row.ownerId, updatedBy: row.updatedBy, updatedAt: row.updatedAt }, newer: false, at };
  if (!told.has(`${guildId}:${row.version}`)) logger.error({ guildId, why: read.why, keys: read.keys }, "this server's AI settings can't be read by this version of ZARU: its AI rests there until they can");
  told.add(`${guildId}:${row.version}`);
  return { governance: null, newer: read.why === "newer", at };
}

const fresh = (known: Known | undefined): Known | null => (known && Math.abs(Date.now() - known.at) < KEEP_MS ? known : null);

/** null: they can't be read right now. Never waits longer than `ms` */
export async function loadGovernance(client: KnoxClient, guildId: string, ms = READ_MS): Promise<Governance | null> {
  const book = bookOf(client);
  const known = fresh(book.known.get(guildId));
  if (known) return known.governance;
  let loading = book.loading.get(guildId);
  if (!loading) {
    const { changes } = book;
    const mine = rowsOf(client, guildId)
      .then(([row]) => {
        const read = knownFrom(guildId, row);
        if (book.changes === changes) book.known.set(guildId, read);
        return read;
      })
      .finally(() => {
        if (book.loading.get(guildId) === mine) book.loading.delete(guildId);
      });
    book.loading.set(guildId, (loading = mine));
  }
  try {
    return (await soon(loading, ms)).governance;
  } catch (err) {
    // one that never answers must not keep the next question from being asked
    if (book.loading.get(guildId) === loading) book.loading.delete(guildId);
    logger.warn({ err, guildId }, "this server's AI settings could not be read: its AI rests until they can");
    return null;
  }
}

/** what is in memory, without waiting; null: not read yet, too old, or unreadable */
export const peekGovernance = (client: object, guildId: string): Governance | null => fresh(books.get(client)?.known.get(guildId))?.governance ?? null;

export function forgetGovernance(client: object, guildId: string): void {
  const book = bookOf(client);
  book.changes++;
  book.known.delete(guildId);
  book.loading.delete(guildId);
}

/** all servers at once, with one question to the database: so what is in memory never gets old. The rows, for whoever has to tell something */
export async function refreshGovernance(client: KnoxClient): Promise<PolicyRow[]> {
  const book = bookOf(client);
  const { changes } = book;
  const rows = await rowsOf(client, null);
  if (book.changes !== changes) return [];
  const byGuild = new Map(rows.map((row) => [row.guildId, row]));
  for (const guildId of client.guilds.cache.keys()) book.known.set(guildId, knownFrom(guildId, byGuild.get(guildId)));
  return rows;
}

/** what to say while the settings are unknown */
export function unknownLine(client: object, guildId: string, staff: boolean): string {
  return staff && fresh(books.get(client)?.known.get(guildId))?.newer ? NEWER : SETTINGS_LOADING_REASON;
}

/** the server has another owner than the one who chose the co-owners and trusted roles: those two rest until this one saves them */
export const listsPaused = (guild: Guild, { ownerId, policy }: Governance): boolean => ownerId !== guild.ownerId && (policy.coOwnerIds.length > 0 || policy.mfaTrustedRoleIds !== null);

/** the settings as they count now */
export function policyFor(guild: Guild, governance: Governance): AiPolicy {
  const { policy } = governance;
  // a list that was saved counts as empty, not as never set: the line in .env doesn't step in for it
  return listsPaused(guild, governance) ? { ...policy, coOwnerIds: [], mfaTrustedRoleIds: policy.mfaTrustedRoleIds && [] } : policy;
}

export function peekPolicy(guild: Guild): AiPolicy | null {
  const governance = peekGovernance(guild.client, guild.id);
  return governance && policyFor(guild, governance);
}

/** the channel is on this list itself, or through its category; a thread follows its channel. One whose channel isn't known counts as on it */
export function onList(ids: readonly string[], guild: Guild, channelId: string): boolean {
  if (!ids.length) return false;
  let channel: GuildBasedChannel | null | undefined = guild.channels.cache.get(channelId);
  for (let up = 0; channel && up < 3; up++) {
    if (ids.includes(channel.id)) return true;
    if (!channel.parentId) return false;
    channel = guild.channels.cache.get(channel.parentId);
  }
  return true;
}
