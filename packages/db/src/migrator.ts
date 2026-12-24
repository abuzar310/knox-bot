import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";
import path from "node:path";
import { fileURLToPath } from "node:url";

// The bot and the dashboard both migrate when they start, often at the same moment after a deploy. Without a lock
// both see a migration as missing, both run it, and the slower one fails halfway ("already exists"). They take turns
// on this advisory lock instead; the second one then finds nothing left to do. (731, 1) is the bot's instance lock.
const LOCK_CLASS = 731;
const LOCK_OBJ = 2;
const LOCK_WAIT_MS = 60_000;
const LOCK_POLL_MS = 1_000;

export async function applyMigrations(connectionString: string) {
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const migrationsFolder = path.join(__dirname, "..", "drizzle");
  // one connection: the lock is held by this session, and the migrations run on the same session
  const pool = postgres(connectionString, { max: 1 });
  try {
    const locked = await takeMigrationLock(pool);
    const db = drizzle(pool);
    await migrate(db, { migrationsFolder });
    // closing the connection below frees the lock too; unlocking first frees it even if closing is slow
    if (locked) await pool`select pg_advisory_unlock(${LOCK_CLASS}, ${LOCK_OBJ})`.catch(() => undefined);
  } finally {
    // after a lost connection there may be nobody left to answer the goodbye
    await pool.end({ timeout: 5 });
  }
}

/** true once this session holds the lock; false if it stayed taken for a minute (migrate anyway, as before the lock) */
async function takeMigrationLock(pool: postgres.Sql): Promise<boolean> {
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    const [row] = await pool`select pg_try_advisory_lock(${LOCK_CLASS}, ${LOCK_OBJ}) as ok`;
    if (row?.ok) return true;
    // polled rather than a blocking pg_advisory_lock: a lock left behind on a transaction pooler's server connection
    // must not stop every start, so after a minute this goes ahead without it
    if (Date.now() > deadline) {
      console.warn(`Knox migrations: the migration lock was still taken after ${LOCK_WAIT_MS / 1000} s; migrating without it`);
      return false;
    }
    await new Promise((resolve) => setTimeout(resolve, LOCK_POLL_MS));
  }
}
