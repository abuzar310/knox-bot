// Chicken fight — UnbelievaBoat's "cock-fight". You buy a chicken, then bet it in fights. Its STRENGTH is its win
// chance in percent. A win pays by the odds and raises strength by 1; a loss takes the bet and the chicken dies, so you
// have to buy another. Every money move is one conditional UPDATE so a double tap can't buy two or fight twice.
// The odds keep a 5% house edge at every strength: paying the bet back double while strength climbed to 99% made every
// fight above 50% a sure profit, and a 10-million bet turned that into a money printer.
import { and, eq, isNull } from "drizzle-orm";
import { memberProfiles, type KnoxDb } from "@knox/db";
import { getProfile } from "../../../lib/profiles.js";
import { addWallet, takeWallet } from "../../../lib/xp.js";

const whose = (g: string, u: string) => and(eq(memberProfiles.guildId, g), eq(memberProfiles.userId, u));

/** the strongest a chicken gets: past this a win would pay back less than a fair cut over the bet */
export const CHICKEN_MAX_STRENGTH = 90;
/** the percent of a fair payout a win returns (95 = the house keeps 5% on average) */
const CHICKEN_HOUSE_PERCENT = 95;

/** a fresh chicken's starting strength: a random whole percent in the server's [min, max] range */
export function randomStartStrength(min: number, max: number): number {
  const hi = Math.min(CHICKEN_MAX_STRENGTH, Math.max(1, min, max));
  const lo = Math.min(hi, Math.max(1, Math.min(min, max)));
  return lo + Math.floor(Math.random() * (hi - lo + 1));
}

/** the win chance a strength gives, inside 1–CHICKEN_MAX_STRENGTH (older chickens may have grown to 99) */
export const chickenChance = (strength: number) => Math.min(CHICKEN_MAX_STRENGTH, Math.max(1, Math.round(strength)));

/** a win's multiplier in hundredths, rounded down: fair odds less the house cut, so a stronger chicken pays less */
const hundredths = (strength: number) => Math.floor((CHICKEN_HOUSE_PERCENT * 100) / chickenChance(strength));

/** what a win at this strength multiplies the bet by (×1.90 at 50%, ×1.05 at 90%) */
export function chickenMultiplier(strength: number): number {
  return hundredths(strength) / 100;
}

/** coins a won fight pays back, bet included; never less than the bet */
export function chickenWinPayout(bet: number, strength: number): number {
  return Math.max(bet, Math.floor((bet * hundredths(strength)) / 100));
}

export type Chicken = { strength: number | null; wins: number };

export async function getChicken(db: KnoxDb, guildId: string, userId: string): Promise<Chicken> {
  const [row] = await db
    .select({ strength: memberProfiles.chickenStrength, wins: memberProfiles.chickenWins })
    .from(memberProfiles)
    .where(whose(guildId, userId))
    .limit(1);
  return { strength: row?.strength ?? null, wins: row?.wins ?? 0 };
}

export type BuyResult = "ok" | "has" | "broke";

/** buy a chicken: claims the slot only when there's no living chicken, then charges; refunds the claim if too poor */
export async function buyChicken(db: KnoxDb, guildId: string, userId: string, price: number, start: number): Promise<BuyResult> {
  await getProfile(db, guildId, userId);
  const claimed = await db
    .update(memberProfiles)
    .set({ chickenStrength: start, chickenWins: 0 })
    .where(and(whose(guildId, userId), isNull(memberProfiles.chickenStrength)))
    .returning({ s: memberProfiles.chickenStrength });
  if (!claimed.length) return "has";
  const paid = await takeWallet(db, guildId, userId, price);
  if (!paid) {
    await db.update(memberProfiles).set({ chickenStrength: null, chickenWins: 0 }).where(whose(guildId, userId));
    return "broke";
  }
  return "ok";
}

export type FightResult =
  | { result: "nochicken" }
  | { result: "broke" }
  | { result: "win"; strength: number; wins: number; wallet: number; payout: number }
  | { result: "loss"; strength: number; wins: number; wallet: number };

/** fight the chicken for `bet`: win → paid by the odds and strength +1; loss → -bet and the chicken dies */
export async function fightChicken(db: KnoxDb, guildId: string, userId: string, bet: number): Promise<FightResult> {
  await getProfile(db, guildId, userId);
  const { strength: stored, wins } = await getChicken(db, guildId, userId);
  if (stored === null) return { result: "nochicken" };
  const strength = chickenChance(stored);
  const paid = await takeWallet(db, guildId, userId, bet);
  if (!paid) return { result: "broke" };
  const won = Math.floor(Math.random() * 100) + 1 <= strength;
  if (won) {
    const newStrength = Math.min(CHICKEN_MAX_STRENGTH, strength + 1);
    const newWins = wins + 1;
    await db.update(memberProfiles).set({ chickenStrength: newStrength, chickenWins: newWins }).where(whose(guildId, userId));
    const payout = chickenWinPayout(bet, strength);
    const wallet = await addWallet(db, guildId, userId, payout, bet);
    return { result: "win", strength: newStrength, wins: newWins, wallet, payout };
  }
  // lost: the chicken dies, win streak resets
  await db.update(memberProfiles).set({ chickenStrength: null, chickenWins: 0 }).where(whose(guildId, userId));
  const wallet = await addWallet(db, guildId, userId, 0);
  return { result: "loss", strength, wins, wallet };
}
