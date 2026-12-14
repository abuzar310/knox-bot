// Small pure rules behind the dashboard: who may map ranks, how long Discord wants us to wait, which errors a
// person filling in a form should see. No imports, so `node --test` can run the tests without Next.js.

const ADMINISTRATOR = 0x8n;
const MANAGE_GUILD = 0x20n;

function hasPermission(permissions: string, bit: bigint): boolean {
  try {
    return (BigInt(permissions) & bit) === bit;
  } catch {
    return false;
  }
}

export type RankMappingAccess = "allowed" | "denied" | "need-roles";

/**
 * Whether this person may change which roles hold the ZARU ranks: the server owner, or someone who is already a
 * ZARU admin the way the bot counts it (permissions/resolve.ts). Without this, anyone with Manage Server could map
 * the admin rank to their own role and get /zaru, /config and /safety. "need-roles": the answer depends on their
 * roles in the server, which only a Discord lookup can tell.
 */
export function rankMappingAccess(input: {
  /** from Discord's list of their servers */
  owner: boolean;
  /** their permission bits in the server, from the same list */
  permissions: string;
  /** the saved rank → role rows of the server */
  rankRoles: ReadonlyArray<{ rank: string; roleId: string }>;
  /** their role ids in the server; null or missing when not looked up (or the lookup failed) */
  memberRoleIds?: readonly string[] | null;
}): RankMappingAccess {
  if (input.owner) return "allowed";
  // Discord Administrator is always a ZARU admin, so a server is never locked out of its own bot
  if (hasPermission(input.permissions, ADMINISTRATOR)) return "allowed";
  const staffMapped = input.rankRoles.some((row) => row.rank === "admin" || row.rank === "mod");
  // until an admin or mod role is saved, the bot treats Manage Server as admin (this is how ranks get set up)
  if (!staffMapped) return hasPermission(input.permissions, MANAGE_GUILD) ? "allowed" : "denied";
  const adminRoles = input.rankRoles.filter((row) => row.rank === "admin").map((row) => row.roleId);
  if (!adminRoles.length) return "denied";
  if (!input.memberRoleIds) return "need-roles";
  return adminRoles.some((roleId) => input.memberRoleIds?.includes(roleId)) ? "allowed" : "denied";
}

/** how long a 429 from Discord asks us to wait, in ms: the JSON body's retry_after, else the headers */
export function discordRetryAfterMs(body: unknown, headers: { get(name: string): string | null }): number {
  const fromBody = (body as { retry_after?: unknown } | null)?.retry_after;
  const seconds = [fromBody, headers.get("x-ratelimit-reset-after"), headers.get("retry-after")]
    .map((value) => (typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN))
    .find((value) => Number.isFinite(value) && value >= 0);
  return seconds === undefined ? 1_000 : Math.ceil(seconds * 1_000);
}

/** a problem with what was typed into a form: its message is shown to the person who sent it */
export class FormError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FormError";
  }
}

type ZodLikeIssue = { path?: ReadonlyArray<string | number>; message?: string };

/**
 * The message to show for an error a save threw, or null when it is not one to show (a database or Discord
 * failure, whose text can hold internal details). Zod errors are matched by shape, because @knox/config may
 * carry its own copy of zod.
 */
export function formErrorMessage(err: unknown): string | null {
  if (err instanceof FormError) return err.message;
  const issues = (err as { name?: unknown; issues?: unknown } | null)?.issues;
  if ((err as { name?: unknown } | null)?.name === "ZodError" && Array.isArray(issues) && issues.length) {
    return (issues as ZodLikeIssue[])
      .slice(0, 3)
      .map((issue) => {
        const field = issue.path?.length ? `${issue.path.join(".")}: ` : "";
        return `${field}${issue.message ?? "invalid value"}`;
      })
      .join("; ");
  }
  return null;
}

/** a small time-limited cache; the oldest entries go first once it is full */
export class TtlCache<V> {
  private readonly entries = new Map<string, { value: V; expires: number }>();
  private readonly maxEntries: number;
  private readonly now: () => number;

  constructor(maxEntries = 500, now: () => number = Date.now) {
    this.maxEntries = maxEntries;
    this.now = now;
  }

  get(key: string): V | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (entry.expires <= this.now()) {
      this.entries.delete(key);
      return undefined;
    }
    return entry.value;
  }

  set(key: string, value: V, ttlMs: number): void {
    this.entries.delete(key);
    this.entries.set(key, { value, expires: this.now() + ttlMs });
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }

  delete(key: string): void {
    this.entries.delete(key);
  }

  get size(): number {
    return this.entries.size;
  }
}
