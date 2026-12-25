// The migrations when ZARU starts. A PC that has just been switched on may start ZARU before its network or Postgres is
// up, so they are tried again until the database answers. drizzle runs all that are due in one transaction, so a try that
// was cut off leaves nothing behind.
import { logger } from "../logger.js";

/** how long to wait before the next try, and the last of these from then on */
const AGAIN_MS = [2_000, 10_000, 30_000, 60_000, 300_000];
/** Postgres's own codes always hold a digit; a code of the network (EPIPE) doesn't */
const SQLSTATE = /^(?=.*\d)[0-9A-Z]{5}$/;
/** no connection, no room for one, or Postgres starting or stopping */
const NOT_YET = /^(?:08|53|57P)/;

/** the database read the SQL and said no: the same SQL again changes nothing */
function isFinal(err: unknown): boolean {
  const codes = [err, (err as Error | null)?.cause].map((e) => String((e as { code?: unknown } | null | undefined)?.code ?? ""));
  return codes.some((code) => SQLSTATE.test(code) && !NOT_YET.test(code));
}

/** resolves once `apply` went through, however long the database takes; rejects when it refuses the migrations themselves */
export async function migrateAtStart(apply: () => Promise<void>, waits: readonly number[] = AGAIN_MS): Promise<void> {
  for (let tried = 0; ; tried++) {
    try {
      await apply();
      if (tried) logger.info({ tried: tried + 1 }, "the database answers now: its migrations are applied");
      return;
    } catch (err) {
      if (isFinal(err)) {
        // the start has gone on by now, so nobody else would say it
        if (tried) logger.error({ err }, "the database answers now, but its migrations failed");
        throw err;
      }
      if (!tried) logger.error({ err }, "the database migrations could not run: they are tried again until the database answers");
      await new Promise((resolve) => setTimeout(resolve, waits[Math.min(tried, waits.length - 1)]));
    }
  }
}

/** how long the start waits for the migrations before it goes on without them */
const START_WAITS_MS = 8_000;

/** resolves when the migrations are done, have failed or take too long; the log says which, also when the end comes after the start */
export async function waitForMigrations(migrated: Promise<void>, waitMs = START_WAITS_MS): Promise<void> {
  const ended = migrated.then(
    () => logger.info("database migrations applied"),
    (err: unknown) => logger.error({ err }, "database migrate failed"),
  );
  let timer: NodeJS.Timeout | undefined;
  const slow = new Promise<"slow">((resolve) => (timer = setTimeout(() => resolve("slow"), waitMs)));
  const first = await Promise.race([ended, slow]);
  clearTimeout(timer);
  if (first === "slow") logger.warn({ waitedMs: waitMs }, "the database migrations take longer: the start goes on, and a line follows when they are done");
}
