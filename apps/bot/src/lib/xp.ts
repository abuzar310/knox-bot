import { and, desc, eq, gt, gte, inArray, isNull, lt, or, sql, type AnyColumn, type SQL } from "drizzle-orm";
import { memberProfiles, type KnoxDb } from "@knox/db";
import { MAX_COINS, getEconomyCaps } from "./economy-caps.js";
import { getProfile, levelFromXp } from "./profiles.js";

// Every change here is one UPDATE with its condition inside (a member-to-member transfer is one locked transaction),
// so two messages, two taps or two commands at the same moment can't both count (the old read-then-write let coins be
// duplicated and cooldowns be skipped).
// A cap only limits a rise: a balance above a cap an admin lowered later is never cut. Sums run in bigint and stop at
// MAX_COINS, because the columns are 32-bit and an overflow would fail the payout after the bet was already taken.

const whoseRow = (guildId: string, userId: string) =>
  and(eq(memberProfiles.guildId, guildId), eq(memberProfiles.userId, userId));

/** a whole number of coins inside what the integer columns can hold */
const coins = (n: number) => Math.max(-MAX_COINS, Math.min(MAX_COINS, Math.trunc(n) || 0));

/** `column + amount`, never past `ceiling` (a cap, 0 = none) or the integer limit */
const raised = (column: AnyColumn, amount: number, ceiling = 0): SQL =>
  sql`least(${ceiling > 0 ? Math.min(ceiling, MAX_COINS) : MAX_COINS}, ${column}::bigint + ${amount})`;

export async function addXp(
  db: KnoxDb,
  guildId: string,
  userId: string,
  amount: number,
  cooldownSec: number,
  applyBoost = false,
) {
  const profile = await getProfile(db, guildId, userId);
  // a bought XP boost multiplies earned XP while it lasts (uses the profile already fetched, so no extra read)
  if (applyBoost && profile.xpBoostUntil && new Date(profile.xpBoostUntil) > new Date() && profile.xpBoostPercent > 0) {
    amount = Math.round(amount * (1 + profile.xpBoostPercent / 100));
  }
  amount = coins(amount);
  const cutoff = new Date(Date.now() - cooldownSec * 1000);
  const [row] = await db
    .update(memberProfiles)
    .set({ xp: raised(memberProfiles.xp, amount), lastXpAt: new Date() })
    .where(and(whoseRow(guildId, userId), or(isNull(memberProfiles.lastXpAt), lt(memberProfiles.lastXpAt, cutoff))))
    .returning({ xp: memberProfiles.xp, level: memberProfiles.level });
  if (!row) return { ...profile, leveled: false, gained: 0, previousLevel: profile.level };
  const level = levelFromXp(row.xp);
  const leveled = level > row.level && (await raiseLevel(db, guildId, userId, level));
  // previousLevel lets the caller hand out the rewards of every level passed, not only the last one
  return { ...profile, xp: row.xp, level, leveled, gained: amount, previousLevel: row.level };
}

/** stores a higher level; true only for the call that actually moved it, so two XP grants at once can't both announce */
async function raiseLevel(db: KnoxDb, guildId: string, userId: string, level: number): Promise<boolean> {
  const moved = await db
    .update(memberProfiles)
    .set({ level })
    .where(and(whoseRow(guildId, userId), lt(memberProfiles.level, level)))
    .returning({ level: memberProfiles.level });
  return moved.length > 0;
}

/** turn on a rob shield for a number of hours (used by /shop use) */
export async function activateRobShield(db: KnoxDb, guildId: string, userId: string, hours: number) {
  await getProfile(db, guildId, userId);
  await db
    .update(memberProfiles)
    .set({ robShieldUntil: new Date(Date.now() + hours * 3_600_000) })
    .where(whoseRow(guildId, userId));
}

/** turn on an XP boost of a percent for a number of hours (used by /shop use) */
export async function activateXpBoost(db: KnoxDb, guildId: string, userId: string, percent: number, hours: number) {
  await getProfile(db, guildId, userId);
  await db
    .update(memberProfiles)
    .set({ xpBoostUntil: new Date(Date.now() + hours * 3_600_000), xpBoostPercent: percent })
    .where(whoseRow(guildId, userId));
}

/**
 * adds coins (a negative amount takes them); the wallet never goes below zero. The cash cap only limits the rise,
 * and `stake` (the member's own bet coming back inside a payout) always lands, so a capped win never costs the bet.
 */
export async function addWallet(db: KnoxDb, guildId: string, userId: string, amount: number, stake = 0) {
  amount = coins(amount);
  await getProfile(db, guildId, userId);
  let walletExpr: SQL;
  if (amount <= 0) {
    walletExpr = sql`greatest(0, ${memberProfiles.wallet} + ${amount})`;
  } else {
    const { maxWallet } = await getEconomyCaps(db, guildId);
    const back = Math.min(amount, Math.max(0, coins(stake)));
    walletExpr = sql`greatest(${raised(memberProfiles.wallet, back)}, ${raised(memberProfiles.wallet, amount, maxWallet)})`;
  }
  const [row] = await db
    .update(memberProfiles)
    .set({ wallet: walletExpr })
    .where(whoseRow(guildId, userId))
    .returning({ wallet: memberProfiles.wallet });
  return row?.wallet ?? 0;
}

/** takes coins only if they are all there: true when taken, false when the wallet was short (nothing changes) */
export async function takeWallet(db: KnoxDb, guildId: string, userId: string, amount: number): Promise<boolean> {
  if (!Number.isInteger(amount) || amount <= 0 || amount > MAX_COINS) return false;
  await getProfile(db, guildId, userId);
  const rows = await db
    .update(memberProfiles)
    .set({ wallet: sql`${memberProfiles.wallet} - ${amount}` })
    .where(and(whoseRow(guildId, userId), gte(memberProfiles.wallet, amount)))
    .returning({ wallet: memberProfiles.wallet });
  return rows.length > 0;
}

export type TransferResult = { ok: true; receiverWallet: number } | { ok: false; reason: "short" | "full" };

/**
 * member → member, all or nothing: "short" when the sender doesn't have it, "full" when the receiver's cash cap has
 * no room for all of it. Both rows are locked and changed in one transaction, so a dropped connection halfway rolls
 * the whole move back (the coins can't leave the sender without reaching the receiver), and two of these at once
 * can't pay out coins that were only there once.
 */
export async function transferWallet(db: KnoxDb, guildId: string, fromId: string, toId: string, amount: number): Promise<TransferResult> {
  if (!Number.isInteger(amount) || amount <= 0 || amount > MAX_COINS) return { ok: false, reason: "short" };
  await getProfile(db, guildId, fromId);
  await getProfile(db, guildId, toId);
  const { maxWallet } = await getEconomyCaps(db, guildId);
  const ceiling = maxWallet > 0 ? Math.min(maxWallet, MAX_COINS) : MAX_COINS;
  return db.transaction(async (tx): Promise<TransferResult> => {
    // both rows locked in one fixed order, so a payment each way between the same two members waits instead of deadlocking
    const rows = await tx
      .select({ userId: memberProfiles.userId, wallet: memberProfiles.wallet })
      .from(memberProfiles)
      .where(and(eq(memberProfiles.guildId, guildId), inArray(memberProfiles.userId, [fromId, toId])))
      .orderBy(memberProfiles.userId)
      .for("update");
    const from = rows.find((r) => r.userId === fromId);
    const to = rows.find((r) => r.userId === toId);
    if (!from || from.wallet < amount) return { ok: false, reason: "short" };
    if (fromId === toId) return { ok: true, receiverWallet: from.wallet };
    if (!to || to.wallet + amount > ceiling) return { ok: false, reason: "full" };
    await tx
      .update(memberProfiles)
      .set({ wallet: sql`${memberProfiles.wallet} - ${amount}` })
      .where(whoseRow(guildId, fromId));
    const [row] = await tx
      .update(memberProfiles)
      .set({ wallet: sql`${memberProfiles.wallet} + ${amount}` })
      .where(whoseRow(guildId, toId))
      .returning({ wallet: memberProfiles.wallet });
    return { ok: true, receiverWallet: row?.wallet ?? to.wallet + amount };
  });
}

/** a timed payout (daily, work): paid only when the last claim is older than `minHours`; null when too soon */
export async function claimTimed(
  db: KnoxDb,
  guildId: string,
  userId: string,
  field: "lastDailyAt" | "lastWorkAt",
  minHours: number,
  amount: number,
): Promise<number | null> {
  await getProfile(db, guildId, userId);
  const column = field === "lastDailyAt" ? memberProfiles.lastDailyAt : memberProfiles.lastWorkAt;
  const stamp = field === "lastDailyAt" ? { lastDailyAt: new Date() } : { lastWorkAt: new Date() };
  const cutoff = new Date(Date.now() - minHours * 3_600_000);
  const { maxWallet } = await getEconomyCaps(db, guildId);
  const walletExpr = sql`greatest(${memberProfiles.wallet}, ${raised(memberProfiles.wallet, coins(amount), maxWallet)})`;
  const [row] = await db
    .update(memberProfiles)
    .set({ wallet: walletExpr, ...stamp })
    .where(and(whoseRow(guildId, userId), or(isNull(column), lt(column, cutoff))))
    .returning({ wallet: memberProfiles.wallet });
  return row ? row.wallet : null;
}

const COOLDOWN_COLS = {
  lastFishAt: memberProfiles.lastFishAt,
  lastHuntAt: memberProfiles.lastHuntAt,
  lastCrimeAt: memberProfiles.lastCrimeAt,
  lastSlutAt: memberProfiles.lastSlutAt,
  lastRobAt: memberProfiles.lastRobAt,
  lastCollectAt: memberProfiles.lastCollectAt,
} as const;
export type CooldownField = keyof typeof COOLDOWN_COLS;

/** stamps the cooldown and says go — or false when it hasn't passed yet (nothing changes) */
export async function tryCooldown(db: KnoxDb, guildId: string, userId: string, field: CooldownField, minMinutes: number): Promise<boolean> {
  await getProfile(db, guildId, userId);
  const column = COOLDOWN_COLS[field];
  const cutoff = new Date(Date.now() - minMinutes * 60_000);
  const rows = await db
    .update(memberProfiles)
    .set({ [field]: new Date() })
    .where(and(whoseRow(guildId, userId), or(isNull(column), lt(column, cutoff))))
    .returning({ userId: memberProfiles.userId });
  return rows.length > 0;
}

/** how much of `amount` can move from one balance to the other: what's there, and what fits under the cap */
const movable = (amount: number, from: AnyColumn, to: AnyColumn, cap: number): SQL =>
  sql`least(${amount}, ${from}, greatest(0, ${cap > 0 ? Math.min(cap, MAX_COINS) : MAX_COINS} - ${to}))`;

/**
 * wallet → bank: moves what the wallet holds and the bank cap allows, up to `amount` (with `exact`, all of `amount` or
 * nothing). Returns the new bank, or null when nothing moved.
 */
export async function depositCoins(db: KnoxDb, guildId: string, userId: string, amount: number, exact = false): Promise<number | null> {
  if (!Number.isInteger(amount) || amount <= 0 || amount > MAX_COINS) return null;
  await getProfile(db, guildId, userId);
  const { maxBank } = await getEconomyCaps(db, guildId);
  const move = movable(amount, memberProfiles.wallet, memberProfiles.bank, maxBank);
  const [row] = await db
    .update(memberProfiles)
    .set({ wallet: sql`${memberProfiles.wallet} - ${move}`, bank: sql`${memberProfiles.bank} + ${move}` })
    .where(and(whoseRow(guildId, userId), gte(memberProfiles.wallet, 1), exact ? sql`${move} = ${amount}` : sql`${move} > 0`))
    .returning({ bank: memberProfiles.bank });
  return row?.bank ?? null;
}

/** bank → wallet, the mirror of depositCoins (the cash cap limits it); returns the new wallet or null */
export async function withdrawCoins(db: KnoxDb, guildId: string, userId: string, amount: number, exact = false): Promise<number | null> {
  if (!Number.isInteger(amount) || amount <= 0 || amount > MAX_COINS) return null;
  await getProfile(db, guildId, userId);
  const { maxWallet } = await getEconomyCaps(db, guildId);
  const move = movable(amount, memberProfiles.bank, memberProfiles.wallet, maxWallet);
  const [row] = await db
    .update(memberProfiles)
    .set({ bank: sql`${memberProfiles.bank} - ${move}`, wallet: sql`${memberProfiles.wallet} + ${move}` })
    .where(and(whoseRow(guildId, userId), gte(memberProfiles.bank, 1), exact ? sql`${move} = ${amount}` : sql`${move} > 0`))
    .returning({ wallet: memberProfiles.wallet });
  return row?.wallet ?? null;
}

export async function topXp(db: KnoxDb, guildId: string, limit = 10) {
  return db
    .select()
    .from(memberProfiles)
    .where(eq(memberProfiles.guildId, guildId))
    .orderBy(desc(memberProfiles.xp))
    .limit(limit);
}

// bigint: wallet + bank can pass what a 32-bit integer holds
const netExpr = sql<number>`(${memberProfiles.wallet}::bigint + ${memberProfiles.bank})`;

export async function topWallet(db: KnoxDb, guildId: string, limit = 10, by: "total" | "cash" | "bank" = "total") {
  const order = by === "cash" ? sql`${memberProfiles.wallet}` : by === "bank" ? sql`${memberProfiles.bank}` : netExpr;
  return db.select().from(memberProfiles).where(eq(memberProfiles.guildId, guildId)).orderBy(desc(order)).limit(limit);
}

/** UnbelievaBoat !money: leaderboard rank by net worth (1 = richest) */
export async function wealthRank(db: KnoxDb, guildId: string, userId: string, by: "total" | "cash" | "bank" = "total") {
  const profile = await getProfile(db, guildId, userId);
  const mine = by === "cash" ? profile.wallet : by === "bank" ? profile.bank : profile.wallet + profile.bank;
  const [row] =
    by === "total"
      ? await db
          .select({ n: sql<number>`count(*)::int` })
          .from(memberProfiles)
          .where(and(eq(memberProfiles.guildId, guildId), gt(netExpr, mine)))
      : await db
          .select({ n: sql<number>`count(*)::int` })
          .from(memberProfiles)
          .where(
            and(eq(memberProfiles.guildId, guildId), gt(by === "cash" ? memberProfiles.wallet : memberProfiles.bank, mine)),
          );
  return (row?.n ?? 0) + 1;
}

export async function economyTotals(db: KnoxDb, guildId: string) {
  const [row] = await db
    .select({
      members: sql<number>`count(*)::int`,
      // float8, not int: a server's total can pass 2.1 billion, and a float comes back as a JS number
      cash: sql<number>`coalesce(sum(${memberProfiles.wallet}), 0)::float8`,
      bank: sql<number>`coalesce(sum(${memberProfiles.bank}), 0)::float8`,
    })
    .from(memberProfiles)
    .where(eq(memberProfiles.guildId, guildId));
  return { members: row?.members ?? 0, cash: Number(row?.cash ?? 0), bank: Number(row?.bank ?? 0) };
}

/** admin top-up or deduction straight to cash or bank; the balance never goes below zero */
export async function grantMoney(db: KnoxDb, guildId: string, userId: string, amount: number, toBank = false) {
  amount = coins(amount);
  await getProfile(db, guildId, userId);
  const col = toBank ? memberProfiles.bank : memberProfiles.wallet;
  let expr: SQL;
  if (amount <= 0) {
    expr = sql`greatest(0, ${col} + ${amount})`;
  } else {
    const { maxWallet, maxBank } = await getEconomyCaps(db, guildId);
    // a top-up stops at the cap but never lowers a balance that is already above it
    expr = sql`greatest(${col}, ${raised(col, amount, toBank ? maxBank : maxWallet)})`;
  }
  const [row] = await db
    .update(memberProfiles)
    .set(toBank ? { bank: expr } : { wallet: expr })
    .where(whoseRow(guildId, userId))
    .returning({ value: col });
  return row?.value ?? 0;
}

/** a minute in voice: XP and voice time in one UPDATE; null when the row vanished */
export async function addVoiceMinute(db: KnoxDb, guildId: string, userId: string, xpAmount: number) {
  await getProfile(db, guildId, userId);
  const [row] = await db
    .update(memberProfiles)
    .set({ xp: raised(memberProfiles.xp, coins(xpAmount)), voiceSeconds: raised(memberProfiles.voiceSeconds, 60) })
    .where(whoseRow(guildId, userId))
    .returning({ xp: memberProfiles.xp, level: memberProfiles.level });
  if (!row) return null;
  const level = levelFromXp(row.xp);
  const leveled = level > row.level && (await raiseLevel(db, guildId, userId, level));
  return { xp: row.xp, level, leveled, previousLevel: row.level };
}

export async function topVoice(db: KnoxDb, guildId: string, limit = 10) {
  return db
    .select()
    .from(memberProfiles)
    .where(eq(memberProfiles.guildId, guildId))
    .orderBy(desc(memberProfiles.voiceSeconds))
    .limit(limit);
}
