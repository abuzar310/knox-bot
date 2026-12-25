// Mod-mail status: each conversation's thread says at a glance who is waiting for whom, and the staff are told
// about members who have waited too long. The rules follow Kira, Horizon's Discord bot (MIT licence,
// github.com/horizon-rust/kira, src/modcase-kit.js). Pure: tested without Discord (modmail-kit.test.ts).

export type MailStatus = "open" | "waiting" | "closed";

/** in front of the thread's name: the member wrote last, the staff answered, or it is over */
export const MAIL_MARK: Record<MailStatus, string> = { open: "🟢", waiting: "🟡", closed: "🔒" };
/** a member waiting this long for an answer is brought up */
export const STALE_MS = 12 * 3_600_000;
/** and not again for the same conversation within this time */
export const REMIND_GAP_MS = 24 * 3_600_000;
/**
 * Discord allows a thread two renames in ten minutes. A status change may use one of them per ten minutes,
 * which always leaves the other for the rename that marks the conversation closed.
 */
export const RENAME_GAP_MS = 10 * 60_000;
export const STALE_LIST_MAX = 20;

/** the status after someone spoke: a member's message opens it, a staff answer that reached them makes it waiting */
export function mailAfter(current: MailStatus, speaker: "member" | "staff", delivered = true): MailStatus {
  if (current === "closed") return "closed";
  if (speaker === "member") return "open";
  return delivered ? "waiting" : current;
}

/** the thread's name with its status in front, replacing an earlier mark */
export function mailName(name: string, status: MailStatus): string {
  const bare = name.replace(/^(?:🟢|🟡|🔒|⚪)\s*/u, "");
  return `${MAIL_MARK[status]} ${bare}`.slice(0, 100);
}

/** the conversations whose member has waited too long and was not brought up lately: oldest first, a screenful at most */
export function staleMail<T extends { status: string; statusAt: Date; remindedAt: Date | null }>(rows: readonly T[], now: number): T[] {
  return rows
    .filter((row) => row.status === "open" && now - row.statusAt.getTime() >= STALE_MS && (!row.remindedAt || now - row.remindedAt.getTime() >= REMIND_GAP_MS))
    .sort((a, b) => a.statusAt.getTime() - b.statusAt.getTime())
    .slice(0, STALE_LIST_MAX);
}

/**
 * staleMail for each server on its own. One list for every server let the oldest twenty, from servers whose reminder
 * can't go out (ZARU left, the channel is gone), take every slot, so no other server was ever reminded.
 */
export function staleMailByGuild<T extends { guildId: string; status: string; statusAt: Date; remindedAt: Date | null }>(
  rows: readonly T[],
  now: number,
): Map<string, T[]> {
  const byGuild = new Map<string, T[]>();
  for (const row of rows) {
    const list = byGuild.get(row.guildId) ?? [];
    list.push(row);
    byGuild.set(row.guildId, list);
  }
  const out = new Map<string, T[]>();
  for (const [guildId, list] of byGuild) {
    const stale = staleMail(list, now);
    if (stale.length) out.set(guildId, stale);
  }
  return out;
}

/**
 * One open conversation per server, the newest when there are more. Two quick DMs once opened two threads for the
 * same server; listing both put the same server twice in the picker, which Discord rejects.
 */
export function onePerGuild<T extends { id: number; guildId: string }>(rows: readonly T[]): T[] {
  const byGuild = new Map<string, T>();
  for (const row of rows) {
    const kept = byGuild.get(row.guildId);
    if (!kept || row.id > kept.id) byGuild.set(row.guildId, row);
  }
  return [...byGuild.values()];
}

/**
 * Runs tasks with the same key one after another, in the order they were asked for, and tasks with different keys
 * side by side. A task that fails does not stop the ones behind it.
 */
export function makeKeyedQueue() {
  const tails = new Map<string, Promise<void>>();
  return {
    run<T>(key: string, task: () => Promise<T>): Promise<T> {
      const before = tails.get(key) ?? Promise.resolve();
      const result = before.then(task);
      const tail = result.then(
        () => undefined,
        () => undefined,
      );
      tails.set(key, tail);
      void tail.then(() => {
        if (tails.get(key) === tail) tails.delete(key);
      });
      return result;
    },
    /** keys with work queued or running */
    get size() {
      return tails.size;
    },
  };
}

/** Discord's "Unknown Channel" (deleted), "Missing Access" and "Missing Permissions" error codes */
const THREAD_LOST_CODES = new Set([10003, 50001, 50013]);

/**
 * Whether a Discord error means the conversation's thread is out of ZARU's reach for good: deleted, or ZARU may no
 * longer see or write in it. The conversation is then over, and the member's next DM is routed afresh. Anything
 * else (Discord slow or down, a rate limit) may pass, so the conversation stays open.
 */
export function threadLost(err: unknown): boolean {
  const { code, status } = (err ?? {}) as { code?: unknown; status?: unknown };
  return (typeof code === "number" && THREAD_LOST_CODES.has(code)) || status === 404;
}

/** the reminder's text */
export function staleLine(rows: readonly { threadId: string; statusAt: Date }[]): string {
  const lines = rows.map((row) => `<#${row.threadId}> · waiting since <t:${Math.floor(row.statusAt.getTime() / 1000)}:R>`);
  return `**Mod-mail waiting for an answer for more than 12 hours:**\n${lines.join("\n")}`.slice(0, 1900);
}

/**
 * Renames within Discord's limit: the first rename of a thread goes out at once, later ones wait for the gap,
 * and only the last name asked for is used.
 */
export function makeRenamer(
  rename: (threadId: string, name: string) => Promise<void>,
  options: { gapMs?: number; now?: () => number; later?: (run: () => void, ms: number) => unknown } = {},
) {
  const gapMs = options.gapMs ?? RENAME_GAP_MS;
  const now = options.now ?? Date.now;
  const later = options.later ?? ((run: () => void, ms: number) => setTimeout(run, ms));
  const state = new Map<string, { lastAt: number; wanted: string | null }>();
  const send = (threadId: string, name: string) => {
    state.set(threadId, { lastAt: now(), wanted: null });
    void rename(threadId, name).catch(() => undefined);
  };
  return {
    /** asks for a name; true when it went out at once */
    want(threadId: string, name: string): boolean {
      const entry = state.get(threadId);
      if (!entry || now() - entry.lastAt >= gapMs) {
        send(threadId, name);
        return true;
      }
      const queued = entry.wanted !== null;
      entry.wanted = name;
      if (!queued) {
        later(() => {
          const due = state.get(threadId);
          if (due?.wanted) send(threadId, due.wanted);
        }, gapMs - (now() - entry.lastAt));
      }
      return false;
    },
    /** a thread that is gone needs no pending name */
    forget(threadId: string) {
      state.delete(threadId);
    },
  };
}
