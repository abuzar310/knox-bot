// What each member has set for ZARU's AI in one server: the language and length of their answers, whether it keeps notes
// about them, and whether other people's answers may use their messages. One row per person, read once per turn. The
// table is imported here, so this file is loaded only with the AI or when somebody uses it.
import { and, eq, isNotNull, or } from "drizzle-orm";
import { aiMemberPrefs, type KnoxDb } from "@knox/db";
import { soon } from "./agent/context/soon.js";
import { languageOf } from "./ai-languages.js";

export type AnswerLength = "short" | "detailed";

export type AiPrefs = {
  /** a code of ai-languages.ts; null: the language of each message */
  language: string | null;
  /** null: normal */
  length: AnswerLength | null;
  /** false: ZARU keeps no notes about them */
  memory: boolean;
  /** false: their messages are left out of what is read for other people's answers */
  readable: boolean;
};

type Db = Pick<KnoxDb, "select" | "insert" | "update" | "delete">;

export const DEFAULT_PREFS: Readonly<AiPrefs> = { language: null, length: null, memory: true, readable: true };
/** another process may change a row too (the website), so nothing is kept for long */
const KEEP_MS = 60_000;
const KEPT_MAX = 2_000;

const kept = new Map<string, { prefs: AiPrefs; until: number }>();
/** deleted in a transaction that may still be open: until then a read brings the old row, so for a while none is kept */
const deleted = new Map<string, number>();
/** who switched `readable` off, by server; a change by anyone here takes the server's list away */
const hiddenIn = new Map<string, { ids: ReadonlySet<string>; until: number }>();
/** counts the changes: a read that began before one may bring the old row, so it isn't kept */
let changes = 0;

const keyOf = (guildId: string, userId: string): string => `${guildId}:${userId}`;
const rowOf = (guildId: string, userId: string) => and(eq(aiMemberPrefs.guildId, guildId), eq(aiMemberPrefs.userId, userId));

/** a value that is on no list counts as not set */
function prefsFrom(row: Partial<typeof aiMemberPrefs.$inferSelect> | undefined): AiPrefs {
  const { language, answerLength, memory, readable } = row ?? {};
  return { language: languageOf(language)?.code ?? null, length: answerLength === "short" || answerLength === "detailed" ? answerLength : null, memory: memory !== false, readable: readable !== false };
}

function keep(key: string, prefs: AiPrefs): void {
  for (const [one, at] of deleted) if (Math.abs(Date.now() - at) >= KEEP_MS) deleted.delete(one);
  if (deleted.has(key)) return;
  kept.delete(key);
  kept.set(key, { prefs, until: Date.now() + KEEP_MS });
  for (const oldest of kept.keys()) {
    if (kept.size <= KEPT_MAX) break;
    kept.delete(oldest);
  }
}

/** fresh: from the database, whatever is in memory */
export async function prefsOf(db: Db, guildId: string, userId: string, opts: { fresh?: boolean } = {}): Promise<AiPrefs> {
  const key = keyOf(guildId, userId);
  const known = kept.get(key);
  // one further off than it is ever kept for is from before the clock was set back
  if (!opts.fresh && known && known.until > Date.now() && known.until <= Date.now() + KEEP_MS) return { ...known.prefs };
  const before = changes;
  const [row] = await db.select().from(aiMemberPrefs).where(rowOf(guildId, userId));
  const prefs = prefsFrom(row);
  if (before === changes) keep(key, prefs);
  return { ...prefs };
}

const inTime = (until: number): boolean => until > Date.now() && until <= Date.now() + KEEP_MS;
const NO_TABLE = "42P01";

/** an answer waits for this, so a database that hangs may not hold it up */
const MEMORY_MS = 2_000;

/** ZARU may keep notes about them and use what it kept. No when nobody can say */
export const memoryOn = (db: Db, guildId: string, userId: string): Promise<boolean> =>
  soon(prefsOf(db, guildId, userId), MEMORY_MS).then(
    (prefs) => prefs.memory,
    () => false,
  );

/** whose messages stay out of other people's answers. When it can't be read, the last list counts; without one this throws, and whoever asks leaves everybody out */
export async function aiHidden(db: Db, guildId: string): Promise<ReadonlySet<string>> {
  const known = hiddenIn.get(guildId);
  if (known && inTime(known.until)) return known.ids;
  const before = changes;
  try {
    const rows = await db.select({ guildId: aiMemberPrefs.guildId, userId: aiMemberPrefs.userId, readable: aiMemberPrefs.readable }).from(aiMemberPrefs).where(and(eq(aiMemberPrefs.guildId, guildId), eq(aiMemberPrefs.readable, false)));
    const ids = new Set(rows.filter((row) => row.guildId === guildId && row.readable === false).map((row) => row.userId));
    if (before === changes) hiddenIn.set(guildId, { ids, until: Date.now() + KEEP_MS });
    return ids;
  } catch (err) {
    // no table yet: nobody can have switched it off
    if (((err as { code?: unknown }).code ?? (err as { cause?: { code?: unknown } }).cause?.code) === NO_TABLE) return new Set();
    if (known) return known.ids;
    throw err;
  }
}

/** changes what is given and leaves the rest; answers with the whole row as it is then */
export async function setPref(db: Db, guildId: string, userId: string, patch: Partial<AiPrefs>): Promise<AiPrefs> {
  const { length, ...rest } = patch;
  const values = { ...rest, ...(length === undefined ? {} : { answerLength: length }), updatedAt: new Date() };
  const key = keyOf(guildId, userId);
  changes++;
  kept.delete(key);
  try {
    const [row] = await db
      .insert(aiMemberPrefs)
      .values({ guildId, userId, ...values })
      .onConflictDoUpdate({ target: [aiMemberPrefs.guildId, aiMemberPrefs.userId], set: values })
      .returning();
    if (!row) throw new Error("the setting was not saved");
    if ("readable" in patch) {
      // kept as known also when the next read fails
      const ids = new Set(hiddenIn.get(guildId)?.ids);
      if (row.readable) ids.delete(userId);
      else ids.add(userId);
      if (hiddenIn.has(guildId)) hiddenIn.set(guildId, { ids, until: 0 });
    }
    return prefsFrom(row);
  } finally {
    changes++;
    kept.delete(key);
  }
}

/** how someone's answers are set, taken back to automatic; their other switches stay. A row that then says nothing goes. How many rows it touched */
export async function forgetStyle(db: Db, guildId: string, userId: string): Promise<number> {
  const mine = and(rowOf(guildId, userId), or(isNotNull(aiMemberPrefs.language), isNotNull(aiMemberPrefs.answerLength)));
  changes++;
  try {
    const gone = await db.delete(aiMemberPrefs).where(and(mine, eq(aiMemberPrefs.memory, true), eq(aiMemberPrefs.readable, true))).returning({ userId: aiMemberPrefs.userId });
    if (gone.length) return gone.length;
    return (await db.update(aiMemberPrefs).set({ language: null, answerLength: null, updatedAt: new Date() }).where(mine).returning({ userId: aiMemberPrefs.userId })).length;
  } finally {
    changes++;
    kept.delete(keyOf(guildId, userId));
    deleted.set(keyOf(guildId, userId), Date.now());
  }
}

export function resetPrefsForTests(): void {
  kept.clear();
  deleted.clear();
  hiddenIn.clear();
}
