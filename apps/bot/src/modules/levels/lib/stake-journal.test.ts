import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createStakeJournal, isOpenStake, type OpenStake } from "./stake-journal.js";

let dir: string;
let file: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "stakes-"));
  file = path.join(dir, "bin", "open-stakes.json");
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

const bet = (userId: string, amount: number): OpenStake => ({ guildId: "100", userId, bet: amount });

describe("open bets list", () => {
  it("keeps a bet listed only while its game is open", () => {
    const journal = createStakeJournal(file);
    journal.hold("bj:a", bet("1", 50));
    journal.hold("hl:b", bet("2", 70));
    journal.release("bj:a");
    expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual({ "hl:b": bet("2", 70) });
  });

  it("pays back what the last run left open, once", async () => {
    const before = createStakeJournal(file);
    before.hold("bj:a", bet("1", 50));
    before.hold("hl:b", bet("2", 70));
    before.release("hl:b");
    // the process dies here; the next start reads the file
    const after = createStakeJournal(file);
    const paid: OpenStake[] = [];
    expect(await after.refundLeftovers(async (s) => paid.push(s))).toEqual({ refunded: 1, failed: 0 });
    expect(paid).toEqual([bet("1", 50)]);
    expect(await after.refundLeftovers(async (s) => paid.push(s))).toEqual({ refunded: 0, failed: 0 });
    expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual({});
  });

  it("never pays back this run's own open games", async () => {
    createStakeJournal(file).hold("bj:old", bet("1", 50));
    const journal = createStakeJournal(file);
    journal.hold("bj:new", bet("2", 80));
    const paid: OpenStake[] = [];
    await journal.refundLeftovers(async (s) => paid.push(s));
    expect(paid).toEqual([bet("1", 50)]);
    expect(Object.values(JSON.parse(fs.readFileSync(file, "utf8")))).toEqual([bet("2", 80)]);
  });

  it("keeps a refund that failed for the next try", async () => {
    createStakeJournal(file).hold("bj:a", bet("1", 50));
    const journal = createStakeJournal(file);
    expect(await journal.refundLeftovers(async () => Promise.reject(new Error("db down")))).toEqual({ refunded: 0, failed: 1 });
    expect(Object.values(JSON.parse(fs.readFileSync(file, "utf8")))).toEqual([bet("1", 50)]);
    const paid: OpenStake[] = [];
    expect(await journal.refundLeftovers(async (s) => paid.push(s))).toEqual({ refunded: 1, failed: 0 });
    expect(paid).toEqual([bet("1", 50)]);
  });

  it("ignores a broken file and anything that isn't a bet", async () => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "{not json");
    const paid: OpenStake[] = [];
    expect(await createStakeJournal(file).refundLeftovers(async (s) => paid.push(s))).toEqual({ refunded: 0, failed: 0 });
    fs.writeFileSync(file, JSON.stringify({ a: bet("1", 50), b: { guildId: "x", userId: "1", bet: 5 }, c: bet("1", -5), d: bet("1", 1.5) }));
    await createStakeJournal(file).refundLeftovers(async (s) => paid.push(s));
    expect(paid).toEqual([bet("1", 50)]);
  });

  it("checks what a stake looks like", () => {
    expect(isOpenStake(bet("1", 50))).toBe(true);
    expect(isOpenStake(null)).toBe(false);
    expect(isOpenStake({ guildId: "1", userId: "2", bet: "50" })).toBe(false);
  });
});
