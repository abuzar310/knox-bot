import { afterEach, describe, expect, it, vi } from "vitest";
import type { KnoxPool } from "@knox/db";

const warn = vi.fn();
vi.mock("../logger.js", () => ({
  logger: { info: vi.fn(), warn: (...args: unknown[]) => warn(...args), fatal: vi.fn() },
}));

const { acquireInstanceLock, isDeadLocalPeer, lockVerdict, processGone } = await import("./instance-lock.js");

const errno = (code: string) => Object.assign(new Error(code), { code });

describe("processGone", () => {
  it("is true only when the process does not exist (ESRCH)", () => {
    expect(processGone(1, () => { throw errno("ESRCH"); })).toBe(true);
  });

  it("treats EPERM as alive: the process exists, it just isn't ours to signal", () => {
    expect(processGone(1, () => { throw errno("EPERM"); })).toBe(false);
  });

  it("is false when the signal goes through", () => {
    expect(processGone(1, () => true)).toBe(false);
  });
});

describe("isDeadLocalPeer", () => {
  it("only clears ZARU sessions from this machine whose process is gone", () => {
    const gone = (pid: number) => pid === 42;
    expect(isDeadLocalPeer({ application_name: "zaru@pc#42" }, "pc", gone)).toBe(true);
    expect(isDeadLocalPeer({ application_name: "zaru@pc#43" }, "pc", gone)).toBe(false);
    expect(isDeadLocalPeer({ application_name: "zaru@render#42" }, "pc", gone)).toBe(false);
    expect(isDeadLocalPeer({ application_name: "psql" }, "pc", gone)).toBe(false);
    expect(isDeadLocalPeer({ application_name: null }, "pc", gone)).toBe(false);
  });
});

describe("lockVerdict", () => {
  it("tells held, taken and free apart", () => {
    expect(lockVerdict([{ pid: 7 }], 7)).toBe("held");
    expect(lockVerdict([{ pid: 8 }], 7)).toBe("taken");
    expect(lockVerdict([], 7)).toBe("free");
  });
});

type Row = { pid: number; application_name: string | null };

/** a database with one advisory lock, enough for acquireInstanceLock */
function fakeDb() {
  const state = { holders: [] as Row[], nextPid: 100, released: 0, unlocked: 0 };
  const holdersQuery = (sql: string) => sql.includes("from pg_locks");
  const pool = {
    async reserve() {
      const pid = state.nextPid++;
      let name: string | null = null;
      return {
        async unsafe(sql: string) {
          if (sql.startsWith("set application_name")) {
            name = sql.match(/'(.*)'/)?.[1] ?? null;
            return [];
          }
          if (sql.includes("pg_try_advisory_lock")) {
            if (state.holders.some((row) => row.pid !== pid)) return [{ ok: false, pid }];
            if (!state.holders.length) state.holders.push({ pid, application_name: name });
            return [{ ok: true, pid }];
          }
          if (sql.includes("pg_advisory_unlock")) {
            state.unlocked++;
            state.holders = state.holders.filter((row) => row.pid !== pid);
            return [];
          }
          if (holdersQuery(sql)) return state.holders;
          return [];
        },
        release() {
          state.released++;
        },
      };
    },
    async unsafe(sql: string) {
      return holdersQuery(sql) ? state.holders : [];
    },
  };
  return { state, pool: pool as unknown as KnoxPool };
}

describe("acquireInstanceLock", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("takes the lock again when its connection dropped and nobody else has it", async () => {
    vi.useFakeTimers();
    const { state, pool } = fakeDb();
    const onLost = vi.fn();
    await acquireInstanceLock(pool, { onLost, checkEveryMs: 1_000 });
    expect(state.holders.map((row) => row.pid)).toEqual([100]);

    state.holders = []; // the session that held it is gone
    await vi.advanceTimersByTimeAsync(1_000);
    expect(state.holders.map((row) => row.pid)).toEqual([101]);
    expect(onLost).not.toHaveBeenCalled();
  });

  it("stops chasing a lock that keeps slipping within minutes (a transaction pooler)", async () => {
    vi.useFakeTimers();
    const { state, pool } = fakeDb();
    const onLost = vi.fn();
    await acquireInstanceLock(pool, { onLost, checkEveryMs: 1_000 });
    for (const pid of [101, 102, 103]) {
      state.holders = [];
      await vi.advanceTimersByTimeAsync(1_000);
      expect(state.holders.map((row) => row.pid)).toEqual([pid]);
    }
    state.holders = [];
    await vi.advanceTimersByTimeAsync(3_000);
    expect(state.holders).toEqual([]);
    expect(onLost).not.toHaveBeenCalled();
  });

  it("keeps taking the lock back when the drops are hours apart", async () => {
    vi.useFakeTimers();
    const { state, pool } = fakeDb();
    const onLost = vi.fn();
    await acquireInstanceLock(pool, { onLost, checkEveryMs: 60_000 });
    for (const pid of [101, 102, 103, 104, 105]) {
      state.holders = []; // a Postgres restart or the PC waking from sleep
      await vi.advanceTimersByTimeAsync(60_000);
      expect(state.holders.map((row) => row.pid)).toEqual([pid]);
      await vi.advanceTimersByTimeAsync(61 * 60_000); // held steadily for over an hour
    }
    expect(onLost).not.toHaveBeenCalled();
  });

  it("stops (once) when another copy holds the lock", async () => {
    vi.useFakeTimers();
    const { state, pool } = fakeDb();
    const onLost = vi.fn();
    await acquireInstanceLock(pool, { onLost, checkEveryMs: 1_000 });

    state.holders = [{ pid: 999, application_name: "zaru@render#7" }];
    await vi.advanceTimersByTimeAsync(3_000);
    expect(onLost).toHaveBeenCalledTimes(1);
    expect(onLost.mock.calls[0]?.[0]).toContain("zaru@render#7");
  });

  it("keeps running while the database can't be asked", async () => {
    vi.useFakeTimers();
    const { pool } = fakeDb();
    const onLost = vi.fn();
    await acquireInstanceLock(pool, { onLost, checkEveryMs: 1_000 });
    (pool as unknown as { unsafe: () => Promise<never> }).unsafe = async () => {
      throw new Error("connection refused");
    };
    warn.mockClear();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(onLost).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(1); // once per outage, not every check
  });

  it("unlocks and hands the connection back on release, and stops checking", async () => {
    vi.useFakeTimers();
    const { state, pool } = fakeDb();
    const onLost = vi.fn();
    const lock = await acquireInstanceLock(pool, { onLost, checkEveryMs: 1_000 });
    await lock.release();
    expect(state.unlocked).toBe(1);
    expect(state.released).toBe(1);

    state.holders = [{ pid: 999, application_name: "zaru@render#7" }];
    await vi.advanceTimersByTimeAsync(3_000);
    expect(onLost).not.toHaveBeenCalled();
  });

  it("does not touch a connection whose session is gone on release", async () => {
    vi.useFakeTimers();
    const { state, pool } = fakeDb();
    const lock = await acquireInstanceLock(pool, { onLost: vi.fn(), checkEveryMs: 60_000 });
    state.holders = [];
    await lock.release();
    expect(state.unlocked).toBe(0);
    expect(state.released).toBe(0);
  });
});
