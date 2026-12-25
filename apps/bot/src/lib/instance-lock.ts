// Only one ZARU may be logged in at a time: two copies with the same token answer every command twice. Every copy
// shares the database, so a session-level advisory lock on one reserved connection is the referee. A copy that finds
// the lock taken waits (logging who holds it) instead of logging in to Discord.
import { hostname } from "node:os";
import type { KnoxPool } from "@knox/db";
import { logger } from "../logger.js";

const CLASS_ID = 731;
const OBJ_ID = 1;
const RETRY_MS = 10_000;
/** how often a running bot makes sure the lock is still its own */
const CHECK_MS = 30_000;
/** a lock that keeps slipping (a transaction pooler recycling its server connections) is not chased forever */
const MAX_RETAKES = 3;
/** slips further apart than this are ordinary drops (a database restart, the PC waking up), so the count starts over */
const RETAKE_WINDOW_MS = 60 * 60_000;

export type InstanceLock = { holder: string; release: () => Promise<void> };

export type InstanceLockOptions = {
  /**
   * Called once when another copy has taken the lock while this one runs. By default the error is thrown so the
   * process stops (index.ts's uncaughtException handler shuts down with exit code 1, and the supervisor starts a
   * fresh copy, which then waits for the lock).
   */
  onLost?: (why: string) => void;
  checkEveryMs?: number;
};

type Holder = { pid: number; application_name: string | null; addr: string | null; backend_start: string | null };
type Reserved = Awaited<ReturnType<KnoxPool["reserve"]>>;

/**
 * true only when no process with this id exists (ESRCH). EPERM means it exists but we may not signal it (another
 * user's process, or an elevated one on Windows): that is a live peer, and treating it as dead ended its session.
 */
export function processGone(pid: number, kill: (pid: number, signal: 0) => unknown = (id, signal) => process.kill(id, signal)): boolean {
  try {
    kill(pid, 0);
    return false;
  } catch (err) {
    return (err as { code?: string } | null)?.code === "ESRCH";
  }
}

/** a holder like zaru@<this machine>#<pid> whose process no longer exists is a ghost of a hard-killed bot */
export function isDeadLocalPeer(
  holder: Pick<Holder, "application_name">,
  host: string = hostname(),
  gone: (pid: number) => boolean = processGone,
): boolean {
  const m = holder.application_name?.match(/^zaru@(.+)#(\d+)$/);
  if (!m || m[1] !== host) return false;
  return gone(Number(m[2]));
}

/** what the lock's holders say about the session that took it: still ours, taken by another copy, or free */
export function lockVerdict(holders: Array<Pick<Holder, "pid">>, lockPid: number): "held" | "taken" | "free" {
  if (holders.some((row) => Number(row.pid) === lockPid)) return "held";
  return holders.length ? "taken" : "free";
}

const HOLDERS_SQL = `select a.pid, a.application_name, a.client_addr::text as addr, a.backend_start::text as backend_start
   from pg_locks l join pg_stat_activity a on a.pid = l.pid
   where l.locktype = 'advisory' and l.classid = ${CLASS_ID} and l.objid = ${OBJ_ID} and l.granted`;

/** the backend pid that now holds the lock, or null when someone else has it */
async function tryLock(conn: Reserved): Promise<number | null> {
  // one statement, so the pid is the session that took the lock
  const rows = (await conn.unsafe(
    `select pg_try_advisory_lock(${CLASS_ID}, ${OBJ_ID}) as ok, pg_backend_pid() as pid`,
  )) as unknown as Array<{ ok: boolean; pid: number }>;
  return rows[0]?.ok ? Number(rows[0].pid) : null;
}

async function reserveNamed(pool: KnoxPool, appName: string): Promise<Reserved> {
  const conn = await pool.reserve();
  try {
    await conn.unsafe(`set application_name = '${appName}'`);
  } catch (err) {
    conn.release();
    throw err;
  }
  return conn;
}

export async function acquireInstanceLock(pool: KnoxPool, options: InstanceLockOptions = {}): Promise<InstanceLock> {
  const holder = `zaru@${hostname()}#${process.pid}`;
  const appName = holder.replace(/[^a-zA-Z0-9@#._-]/g, "");
  let reserved: Reserved;
  try {
    reserved = await reserveNamed(pool, appName);
  } catch (err) {
    // no database, no referee: better one bot than none
    logger.warn({ err }, "instance lock unavailable; starting without it");
    return { holder, release: async () => undefined };
  }
  for (let attempt = 1; ; attempt++) {
    const lockPid = await tryLock(reserved);
    if (lockPid !== null) {
      logger.info({ holder, attempt }, "instance lock held");
      return keepLock(pool, reserved, lockPid, holder, appName, options);
    }
    const holders = (await reserved.unsafe(HOLDERS_SQL).catch(() => [])) as unknown as Holder[];
    // a bot killed hard (Stop ZARU.vbs) leaves its database session, and the lock, dangling for minutes;
    // when the holder is this very machine and its process is gone, clear the ghost and take over at once
    const ghosts = holders.filter((row) => isDeadLocalPeer(row));
    if (ghosts.length) {
      for (const ghost of ghosts) {
        await reserved.unsafe(`select pg_terminate_backend(${ghost.pid})`).catch(() => undefined);
        logger.info({ ghost: ghost.application_name }, "cleared a dead ZARU's lock session");
      }
      continue;
    }
    logger.warn({ attempt, holders }, `another ZARU is already running with this database; waiting ${RETRY_MS / 1000} s before trying again`);
    await new Promise((resolve) => setTimeout(resolve, RETRY_MS));
  }
}

/**
 * Keeps checking that the lock is still held by the session that took it. The lock lives only as long as that one
 * connection: a dropped connection or a database restart frees it without a word, and a second copy that was
 * waiting would then log in too. The check asks through the pool, never through the reserved connection, because
 * a query on a connection that has already dropped crashes postgres.js.
 */
function keepLock(
  pool: KnoxPool,
  first: Reserved,
  firstPid: number,
  holder: string,
  appName: string,
  options: InstanceLockOptions,
): InstanceLock {
  let conn = first;
  let lockPid = firstPid;
  let retakes = 0;
  let lastRetakeAt = 0;
  let stopped = false;
  let busy = false;
  /** said once per outage, not every 30 s */
  let unreachable = false;
  const onLost =
    options.onLost ??
    ((why: string) => {
      // thrown outside any promise, so it reaches the process's uncaughtException handler instead of being logged
      setImmediate(() => {
        throw new Error(`instance lock lost: ${why}`);
      });
    });

  async function holders(): Promise<Holder[]> {
    return (await pool.unsafe(HOLDERS_SQL)) as unknown as Holder[];
  }

  async function check() {
    let verdict: ReturnType<typeof lockVerdict>;
    let rows: Holder[];
    try {
      rows = await holders();
      verdict = lockVerdict(rows, lockPid);
    } catch (err) {
      // the database is unreachable: so it is for every other copy, which can't take the lock either
      if (!unreachable) logger.warn({ err }, "couldn't check the instance lock; still running, checking again soon");
      unreachable = true;
      return;
    }
    unreachable = false;
    if (verdict === "held") {
      // held for a good while since it was last taken back: a bot that runs for weeks shouldn't run out of retakes
      // over a few drops days apart, and then lose its place to the next copy that starts
      if (retakes && Date.now() - lastRetakeAt > RETAKE_WINDOW_MS) retakes = 0;
      return;
    }
    if (verdict === "taken") return lost(`held by ${rows.map((row) => row.application_name ?? row.pid).join(", ")}`);
    // free: the session that held it is gone. Its connection closed with it, and postgres.js puts a closed connection
    // back in the pool by itself, so the old handle is dropped (releasing a closed one would break the pool).
    if (retakes >= MAX_RETAKES) {
      if (retakes === MAX_RETAKES) {
        retakes++;
        logger.warn(
          "the instance lock keeps slipping (a transaction pooler? use a direct or session-mode DATABASE_URL); not taking it again, but still stopping if another ZARU takes it",
        );
      }
      return;
    }
    let next: Reserved;
    try {
      next = await reserveNamed(pool, appName);
    } catch (err) {
      logger.warn({ err }, "the instance lock slipped and the database is unreachable; trying again soon");
      return;
    }
    const pid = await tryLock(next).catch(() => null);
    if (pid === null) {
      next.release();
      // someone else was quicker, or the query failed: the next check tells which
      const now = await holders().catch(() => null);
      if (now && lockVerdict(now, lockPid) === "taken") lost("another ZARU took it while the connection was down");
      return;
    }
    retakes++;
    lastRetakeAt = Date.now();
    conn = next;
    lockPid = pid;
    logger.warn({ holder, retakes }, "the instance lock slipped (database connection dropped); took it again");
  }

  function lost(why: string) {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
    logger.fatal({ holder, why }, "another ZARU now holds the instance lock; this copy must stop");
    onLost(why);
  }

  const timer = setInterval(() => {
    if (busy || stopped) return;
    busy = true;
    void check()
      .catch((err) => logger.warn({ err }, "instance lock check failed"))
      .finally(() => {
        busy = false;
      });
  }, options.checkEveryMs ?? CHECK_MS);
  timer.unref();

  return {
    holder,
    release: async () => {
      stopped = true;
      clearInterval(timer);
      // only a connection whose session still holds the lock is known to be alive and safe to query
      const rows = await holders().catch(() => null);
      if (!rows || lockVerdict(rows, lockPid) !== "held") return;
      await conn.unsafe(`select pg_advisory_unlock(${CLASS_ID}, ${OBJ_ID})`).catch(() => undefined);
      conn.release();
    },
  };
}
