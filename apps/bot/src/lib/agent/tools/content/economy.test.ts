import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { memberProfiles } from "@knox/db";
import { applyLevelUp } from "../../../level-up.js";
import { levelFromXp } from "../../../profiles.js";
import { clearAgentRuntimeForTests } from "../../runtime.js";
import { contentWorld, perform, press, refusal, step, takeBack, type ContentWorld } from "./testing/harness.js";
import { memoryTables, type Tables } from "./testing/tables.js";

// the balance itself is changed by one SQL statement, which the tables in memory can't run
const CAP = 1_000_000;
vi.mock("../../../level-up.js", async (original) => ({ ...(await original<object>()), applyLevelUp: vi.fn(async () => undefined) }));
vi.mock("../../../xp.js", async (original) => {
  const change = async (db: any, guildId: string, userId: string, key: string, by: number) => {
    const { getProfile } = await import("../../../profiles.js");
    const { memberProfiles: table } = await import("@knox/db");
    const { and, eq } = await import("drizzle-orm");
    const now = ((await getProfile(db, guildId, userId)) as Record<string, any>)[key] as number;
    const next = Math.max(0, by > 0 ? Math.max(now, Math.min(1_000_000, now + by)) : now + by);
    await db.update(table).set({ [key]: next }).where(and(eq(table.guildId, guildId), eq(table.userId, userId)));
    return next;
  };
  return {
    ...(await original<object>()),
    addWallet: (db: any, g: string, u: string, n: number) => change(db, g, u, "wallet", n),
    takeWallet: async (db: any, g: string, u: string, n: number) => (await change(db, g, u, "wallet", -n), true),
    grantMoney: (db: any, g: string, u: string, n: number, bank?: boolean) => change(db, g, u, bank ? "bank" : "wallet", n),
    addXp: async (db: any, g: string, u: string, n: number) => {
      const { getProfile, levelFromXp: levelOf } = await import("../../../profiles.js");
      const previousLevel = (await getProfile(db, g, u)).level;
      const xp = await change(db, g, u, "xp", n);
      const level = levelOf(xp);
      if (level > previousLevel) await change(db, g, u, "level", level - previousLevel);
      return { xp, level: Math.max(level, previousLevel), previousLevel, leveled: level > previousLevel };
    },
  };
});

let w: ContentWorld;
let tables: Tables;
beforeEach(() => {
  w = contentWorld();
  tables = memoryTables(w);
  vi.mocked(applyLevelUp).mockClear();
});
afterEach(clearAgentRuntimeForTests);

const move = (kind: string, amount: number, member = w.members.member) => ({ member: `<@${member.id}>`, kind, amount });
const has = (over: object) => tables.add(memberProfiles, { guildId: w.guild.id, userId: w.members.member.id, ...over });
const profile = () => tables.rows(memberProfiles).find((r) => r.userId === w.members.member.id && r.guildId === w.guild.id)!;

describe("adjust_economy", () => {
  it("gives and takes, and the Undo moves the opposite amount", async () => {
    has({ wallet: 100, bank: 50 });
    const given = await perform(w, "adjust_economy", w.members.admin, move("wallet", 500));
    expect(given.prepared).toMatchObject({ risk: "low", targets: [{ kind: "zaru_row" }] });
    expect(profile().wallet).toBe(600);
    // coins earned since stay theirs
    profile().wallet += 25;
    await takeBack(w, given.row!.id, w.members.admin);
    expect(profile().wallet).toBe(125);
    const taken = await perform(w, "adjust_economy", w.members.admin, move("bank", -30));
    expect(profile().bank).toBe(20);
    await takeBack(w, taken.row!.id, w.members.admin);
    expect(profile().bank).toBe(50);
  });

  it("undoes only what a cap let through, and only what is left", async () => {
    has({ wallet: CAP - 100 });
    const done = await perform(w, "adjust_economy", w.members.admin, move("wallet", 5_000));
    expect(done.outcome!.summary).toContain("stopped it at 100");
    expect(done.outcome!.undo!.data).toMatchObject({ amount: -100 });
    profile().wallet = 40;
    const back = await press(w, done.row!.id, w.members.admin);
    expect(back).toMatchObject({ ok: true, prepared: { input: { amount: -40 }, warnings: [expect.stringContaining("spent some")] } });
    profile().wallet = 0;
    expect(await press(w, done.row!.id, w.members.admin)).toMatchObject({ ok: false, error: expect.stringContaining("already spent") });
  });

  it("brings the stored level down with taken XP", async () => {
    has({ xp: 1_000, level: 3 });
    const done = await perform(w, "adjust_economy", w.members.admin, move("xp", -900));
    expect(profile()).toMatchObject({ xp: 100, level: 1 });
    expect(done.outcome!.undo!.fidelity).toBe("partial");
  });

  it("puts taken XP back without celebrating a level nobody earned", async () => {
    has({ xp: 1_000, level: levelFromXp(1_000) });
    const done = await perform(w, "adjust_economy", w.members.admin, move("xp", -900));
    expect(profile().level).toBeLessThan(levelFromXp(1_000));
    await takeBack(w, done.row!.id, w.members.admin);
    expect(profile()).toMatchObject({ xp: 1_000, level: levelFromXp(1_000) });
    expect(applyLevelUp).not.toHaveBeenCalled();
    // a gift that lifts them a level still counts as one
    await perform(w, "adjust_economy", w.members.admin, move("xp", 20_000));
    expect(applyLevelUp).toHaveBeenCalledTimes(1);
  });

  it("needs a card for large amounts and refuses more than /eco moves", async () => {
    expect((await step(w, "adjust_economy", w.members.admin, move("wallet", 100_000))).risk).toBe("low");
    expect((await step(w, "adjust_economy", w.members.admin, move("wallet", 100_001))).risk).toBe("confirm");
    expect((await step(w, "adjust_economy", w.members.admin, move("xp", 50_001))).risk).toBe("confirm");
    for (const amount of [0, 10_000_001, 1.5]) expect(await refusal(w, "adjust_economy", w.members.admin, move("bank", amount))).toBeTruthy();
    has({ wallet: 10 });
    expect(await refusal(w, "adjust_economy", w.members.admin, move("wallet", -11))).toMatch(/only has 10/);
  });

  it("is not for the asker themselves, nor for a mod", async () => {
    expect(await refusal(w, "adjust_economy", w.members.admin, move("wallet", 5, w.members.admin))).toBeTruthy();
    expect(await refusal(w, "adjust_economy", w.members.owner, move("wallet", 5, w.members.owner))).toBeTruthy();
    expect(await refusal(w, "adjust_economy", w.members.mod, move("wallet", 5))).toMatch(/admin/i);
  });
});
