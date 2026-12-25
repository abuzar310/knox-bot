// Small pure rules behind the dashboard: who may save, how long Discord wants us to wait, which errors a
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

export type ZaruAdminAnswer = "allowed" | "denied" | "need-roles";

/**
 * Whether this person is the server owner or a ZARU admin, the way the bot counts it (permissions/resolve.ts).
 * "need-roles": the answer depends on their roles in the server, which only a Discord lookup can tell.
 */
export function zaruAdminAnswer(input: {
  /** from Discord's list of their servers */
  owner: boolean;
  /** their permission bits in the server, from the same list */
  permissions: string;
  /** the saved rank → role rows of the server */
  rankRoles: ReadonlyArray<{ rank: string; roleId: string }>;
  /** their role ids in the server; null or missing when not looked up (or the lookup failed) */
  memberRoleIds?: readonly string[] | null;
}): ZaruAdminAnswer {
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

/** whether someone may save a server's settings; "unknown" (their rank couldn't be read) saves nothing either */
export type SaveAccess = "allowed" | "denied" | "unknown";

/**
 * Who may save dashboard settings: the server owner and ZARU admins. The two lookups give null when the database
 * or Discord doesn't answer; the owner is settled before either, so neither can keep the owner out.
 */
export async function saveAccess(
  guild: { owner: boolean; permissions: string },
  lookup: {
    rankRoles: () => Promise<ReadonlyArray<{ rank: string; roleId: string }> | null>;
    memberRoleIds: () => Promise<readonly string[] | null>;
  },
): Promise<SaveAccess> {
  if (guild.owner) return "allowed";
  const rankRoles = await lookup.rankRoles();
  if (!rankRoles) return "unknown";
  const base = { owner: guild.owner, permissions: guild.permissions, rankRoles };
  let answer = zaruAdminAnswer(base);
  if (answer === "need-roles") answer = zaruAdminAnswer({ ...base, memberRoleIds: await lookup.memberRoleIds() });
  return answer === "need-roles" ? "unknown" : answer;
}

/** what a refused save says */
export function saveRefusal(access: SaveAccess): string | null {
  if (access === "allowed") return null;
  if (access === "denied") return "Only the server owner and ZARU admins can save changes.";
  return "ZARU couldn't check your rank in this server, so nothing was saved. Try again in a minute, or sign out and back in.";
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

const DISCORD_ID = /^\d{17,20}$/;

/** a whole number from a form field; anything else is refused (never rounded, clamped or swapped for a default) */
export function formInt(raw: unknown, field: { label: string; min: number; max: number }): number {
  const typed = String(raw ?? "").trim();
  const n = /^\d+$/.test(typed) ? Number(typed) : NaN;
  if (!(n >= field.min && n <= field.max)) {
    throw new FormError(`${field.label}: use a whole number between ${field.min} and ${field.max}`);
  }
  return n;
}

/** a trimmed text field; one that is too long is refused, because cutting it could split an emoji in half */
export function formText(raw: unknown, field: { label: string; max: number }): string {
  const typed = String(raw ?? "").trim();
  if (typed.length > field.max) throw new FormError(`${field.label}: use at most ${field.max} characters`);
  return typed;
}

/** a Discord id, or null for an empty field */
export function formId(raw: unknown, label: string): string | null {
  const typed = String(raw ?? "").trim();
  if (!typed) return null;
  if (!DISCORD_ID.test(typed)) throw new FormError(`${label}: that doesn't look like a Discord id (17 to 20 digits)`);
  return typed;
}

/** comma separated Discord ids, each kept once */
export function formIdList(raw: unknown, field: { label: string; max?: number }): string[] {
  const ids = [...new Set(splitList(raw))];
  if (ids.some((id) => !DISCORD_ID.test(id))) {
    throw new FormError(`${field.label}: use Discord ids (17 to 20 digits), comma separated`);
  }
  if (field.max !== undefined && ids.length > field.max) throw new FormError(`${field.label}: ${field.max} is the limit`);
  return ids;
}

const splitList = (raw: unknown) =>
  String(raw ?? "")
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);

/** the words of an automod rule; the detector skips one-letter words, so they are refused instead of dropped */
export function formWords(raw: unknown): string[] {
  const words = [...new Set(splitList(raw))];
  const wrong = words.find((word) => word.length < 2 || word.length > 40);
  if (wrong !== undefined) throw new FormError(`Words: "${wrong.slice(0, 60)}" must be 2 to 40 characters`);
  if (words.length > 30) throw new FormError("Words: 30 is the limit");
  return words;
}

/** a self-role message's lines, "emoji role-id" each; a line that can't be used is named instead of dropped */
export function formRolePairs(raw: unknown): Array<{ emoji: string; roleId: string }> {
  const pairs = String(raw ?? "")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const [emoji = "", roleId = "", ...rest] = line.split(/\s+/);
      if (rest.length || emoji.length > 64 || !DISCORD_ID.test(roleId)) {
        throw new FormError(`Pairs: "${line.slice(0, 60)}" should be an emoji, a space, then a role id`);
      }
      return { emoji, roleId };
    });
  if (!pairs.length) throw new FormError("Add one pair per line: emoji then role id");
  if (pairs.length > 20) throw new FormError("Pairs: 20 is the limit");
  return pairs;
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

/**
 * One shared request per key while it is fresh; a failed one is forgotten at once so the next try asks again.
 * `fresh` skips the kept answer (and replaces it): a save asks what is true now, not what was true a moment ago.
 */
export function sharedLoad<T>(
  cache: TtlCache<Promise<T>>,
  key: string,
  ttlMs: number,
  load: () => Promise<T>,
  fresh = false,
): Promise<T> {
  const kept = fresh ? undefined : cache.get(key);
  if (kept) return kept;
  const loading = load();
  cache.set(key, loading, ttlMs);
  loading.catch(() => {
    if (cache.get(key) === loading) cache.delete(key);
  });
  return loading;
}
