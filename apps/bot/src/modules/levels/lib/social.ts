// Small rules behind /rep and /birthday, kept pure so they can be tested.

/** days in a month (1–12); February counts 29 so a leap-day birthday can be saved */
export function daysInMonth(month: number): number {
  return [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1] ?? 0;
}

/** a date that exists in some year: 2/29 yes, 2/31 or 4/31 no (they would never be wished) */
export function isRealBirthday(month: number, day: number): boolean {
  return Number.isInteger(month) && Number.isInteger(day) && day >= 1 && day <= daysInMonth(month);
}

/** one rep from each member a day */
export const REP_COOLDOWN_MS = 24 * 60 * 60_000;

/**
 * per giver (`guildId:userId`), when they last gave rep. In memory: a restart forgets it, which at worst lets someone
 * give one extra rep that day (a column for it would need a migration).
 */
const lastRep = new Map<string, number>();

/** how long until this member may give rep again, in ms (0 = now); stamps the time when it is allowed */
export function takeRepTurn(guildId: string, userId: string, now = Date.now()): number {
  const key = `${guildId}:${userId}`;
  const wait = (lastRep.get(key) ?? 0) + REP_COOLDOWN_MS - now;
  if (wait > 0) return wait;
  lastRep.set(key, now);
  // old turns are dropped so the map only holds today's givers
  if (lastRep.size > 1_000) for (const [k, at] of lastRep) if (now - at > REP_COOLDOWN_MS) lastRep.delete(k);
  return 0;
}

/** puts a turn back when the rep couldn't be given after all */
export function returnRepTurn(guildId: string, userId: string) {
  lastRep.delete(`${guildId}:${userId}`);
}
