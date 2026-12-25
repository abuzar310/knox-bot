// Ids for tests, in a file of its own so the store contract doesn't load discord.js. Tests only.

const EPOCH = 1420070400000;

/** a snowflake made at `at` (ms); the same n and time always give the same id */
export function snowflake(n: number, at: number = Date.UTC(2022, 0, 1)): string {
  return ((BigInt(at - EPOCH) << 22n) + BigInt(n)).toString();
}
