import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const log = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }));
vi.mock("../logger.js", () => ({ logger: log }));

import { migrateAtStart, waitForMigrations } from "./migrate-start.js";

const failure = (code: string | undefined, cause?: unknown) => Object.assign(new Error(code ?? "no code"), { code, cause });

beforeEach(() => void vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe("the migrations at the start", () => {
  it("run once when the database is up, without a line of their own", async () => {
    const apply = vi.fn(async () => undefined);
    await migrateAtStart(apply);
    expect(apply).toHaveBeenCalledTimes(1);
    expect([log.info, log.error].flatMap((one) => one.mock.calls)).toEqual([]);
  });

  it("are tried again after 2, 10, 30 and 60 s and then every 5 minutes until it answers, with a line at the first failure and one at the end", async () => {
    const started = Date.now();
    const tries: number[] = [];
    // no connection, a lost one, Postgres still starting, no room, stopping, no answer
    const failures = [failure("ECONNREFUSED"), failure("CONNECTION_CLOSED"), failure("57P03"), failure("53300"), failure("08006"), failure("57P01"), failure("EPIPE"), failure(undefined, failure("57P03"))];
    const done = migrateAtStart(async () => {
      tries.push((Date.now() - started) / 1_000);
      const err = failures.shift();
      if (err) throw err;
    });
    await vi.runAllTimersAsync();
    await done;
    expect(tries).toEqual([0, 2, 12, 42, 102, 402, 702, 1_002, 1_302]);
    expect(log.error).toHaveBeenCalledTimes(1);
    expect(log.info).toHaveBeenCalledTimes(1);
  });

  it.each([["42P07", failure("42P07")], ["28P01", failure("28P01")], ["the cause's", failure(undefined, failure("42601"))]])("end with an answer to the SQL itself (%s), and leave the line about it to the start", async (_code, err) => {
    const apply = vi.fn(async () => Promise.reject(err));
    await expect(migrateAtStart(apply)).rejects.toBe(err);
    expect(apply).toHaveBeenCalledTimes(1);
    expect(log.error).not.toHaveBeenCalled();
  });

  it("say so themselves when that answer comes late", async () => {
    const failures = [failure("ECONNREFUSED"), failure("42P07")];
    const done = expect(migrateAtStart(async () => Promise.reject(failures.shift()))).rejects.toThrow("42P07");
    await vi.runAllTimersAsync();
    await done;
    expect(log.error).toHaveBeenCalledTimes(2);
  });
});

describe("the start", () => {
  const later = (ms: number, err?: unknown) => new Promise<void>((resolve, reject) => setTimeout(() => (err ? reject(err) : resolve()), ms));
  const lines = () => [log.info, log.warn, log.error].map((one) => one.mock.calls.map((call) => call.at(-1)));

  it("waits for the migrations and says that they are applied", async () => {
    const done = waitForMigrations(later(3_000));
    await vi.advanceTimersByTimeAsync(3_000);
    await done;
    expect(lines()).toEqual([["database migrations applied"], [], []]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("goes on after 8 s without calling it a failure, and says when they are applied after all", async () => {
    const done = waitForMigrations(later(14_000));
    await vi.advanceTimersByTimeAsync(8_000);
    await done;
    expect(lines()).toEqual([[], [expect.stringContaining("take longer")], []]);
    await vi.advanceTimersByTimeAsync(6_000);
    expect(lines()).toEqual([["database migrations applied"], [expect.stringContaining("take longer")], []]);
  });

  it("goes on when they fail, early or late", async () => {
    const early = waitForMigrations(later(10, new Error("no")));
    await vi.advanceTimersByTimeAsync(10);
    await early;
    expect(lines()).toEqual([[], [], ["database migrate failed"]]);
    const late = waitForMigrations(later(9_000, new Error("no")));
    await vi.advanceTimersByTimeAsync(9_000);
    await late;
    expect(log.error).toHaveBeenCalledTimes(2);
  });
});
