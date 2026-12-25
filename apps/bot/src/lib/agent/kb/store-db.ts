// The knowledge base on Postgres (knowledge.md §4, §5.3). Every read and write names the server. The bot writes the
// search words itself (lexemes.ts), so no extension is needed. A fact that was copied from ai_memories takes the old row
// with it when it is removed, changed or narrowed, so the version before can't tell the old one again.
import { KB_LIMITS, kbSettingsSchema } from "@knox/config";
import { aiMemories, kbEntries, kbQuestions, kbSettings, type KnoxDb } from "@knox/db";
import { and, asc, count, desc, eq, gt, inArray, isNotNull, isNull, lt, lte, or, sql, type SQL } from "drizzle-orm";
import { logger } from "../../../logger.js";
import { cut } from "../sanitize.js";
import { queryOf, vectorOf } from "./lexemes.js";
import { KbFull, type KbEntry, type KbPlace, type KbQuestion, type KbStore } from "./types.js";
import { FOLD_VERSION } from "./words.js";

type Row = typeof kbEntries.$inferSelect;
type Tx = Parameters<Parameters<KnoxDb["transaction"]>[0]>[0];

const isRowId = (id: number): boolean => Number.isInteger(id) && id > 0 && id <= 2_147_483_647;
/** Postgres refuses U+0000 and half an emoji: such a character must not cost the whole row */
const storable = (text: string): string => text.replace(/\0|\p{Surrogate}/gu, "\uFFFD");
/** a JavaScript date holds milliseconds and the column microseconds, so a change always moves it by a whole one */
const changed = sql`greatest(date_trunc('milliseconds', clock_timestamp()), date_trunc('milliseconds', ${kbEntries.updatedAt}) + interval '1 millisecond')`;
const sameTime = (at: Date): SQL => sql`date_trunc('milliseconds', ${kbEntries.updatedAt}) = ${at.toISOString()}::timestamptz`;
const saved = eq(kbEntries.kind, "saved");
const entryIs = (guildId: string, id: number): SQL => (isRowId(id) ? and(eq(kbEntries.guildId, guildId), eq(kbEntries.id, id), saved)! : sql`false`);
/** the same rules as visibleHere in search.ts, before anything is counted or cut off */
const visible = (place: KbPlace): SQL => and(saved, or(isNull(kbEntries.validUntil), gt(kbEntries.validUntil, sql`now()`)), place.staff ? undefined : eq(kbEntries.audience, "public"))!;

function entryOf({ kind: _kind, search: _search, foldVersion: _fold, phrasedAt: _phrased, remindedAt: _reminded, lastUsedAt: _used, ...row }: Row): KbEntry {
  return { ...row, audience: row.audience === "public" ? "public" : "staff" };
}

function questionOf({ firstReplyAt: _first, handoffRef: _ref, ...row }: typeof kbQuestions.$inferSelect): KbQuestion {
  return { ...row, outcome: row.outcome as KbQuestion["outcome"] };
}

/** the fact this entry was copied from, as the version before knows it. Compared inside SQL: a JavaScript date is too coarse */
const dropOldFact = (tx: Tx, id: number): PromiseLike<unknown> =>
  tx.execute(sql`delete from ${aiMemories} using ${kbEntries} where ${kbEntries.id} = ${id} and ${aiMemories.guildId} = ${kbEntries.guildId} and ${aiMemories.scope} = 'server' and ${aiMemories.authorId} = ${kbEntries.authorId} and ${aiMemories.createdAt} = ${kbEntries.createdAt}`);

/** plain: a text with the names of the channels it mentions, for the search */
export function createKbStore(db: KnoxDb, plain: (guildId: string, text: string) => string = (_guildId, text) => text): KbStore {
  const vector = (guildId: string, entry: { question: string; phrasings: readonly string[]; body: string }): string =>
    vectorOf({ question: plain(guildId, entry.question), phrasings: entry.phrasings, body: plain(guildId, entry.body) });
  const indexed = (guildId: string, entry: Parameters<typeof vector>[1]) => ({ search: sql`${vector(guildId, entry)}::tsvector`, foldVersion: FOLD_VERSION });
  const patch = (guildId: string, id: number, set: Record<string, unknown>) => db.update(kbEntries).set(set).where(entryIs(guildId, id));

  return {
    async add({ guildId, ...entry }) {
      const texts = { question: storable(entry.question), body: storable(entry.body), phrasings: (entry.phrasings ?? []).map(storable) };
      return db.transaction(async (tx) => {
        // two at once count one after the other
        await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`kb:${guildId}`}))`);
        const [have] = await tx.select({ n: count() }).from(kbEntries).where(and(eq(kbEntries.guildId, guildId), saved));
        if ((have?.n ?? 0) >= KB_LIMITS.entries) throw new KbFull();
        const [row] = await tx
          .insert(kbEntries)
          .values({ ...entry, ...texts, guildId, kind: "saved", ...indexed(guildId, texts), ...(texts.phrasings.length ? { phrasedAt: sql`now()` } : {}) })
          .returning();
        return entryOf(row!);
      });
    },
    async get(guildId, id) {
      const [row] = await db.select().from(kbEntries).where(entryIs(guildId, id));
      return row ? entryOf(row) : null;
    },
    async edit(guildId, id, change, expect) {
      return db.transaction(async (tx) => {
        const [now] = await tx.select().from(kbEntries).where(and(entryIs(guildId, id), sameTime(expect))).for("update");
        if (!now) return null;
        const next = { ...now, ...change, question: storable(change.question ?? now.question), body: storable(change.body ?? now.body) };
        const newWords = next.question !== now.question || next.body !== now.body;
        if (next.body !== now.body || (now.audience === "public" && next.audience !== "public")) await dropOldFact(tx, id);
        const [row] = await tx
          .update(kbEntries)
          .set({
            ...change,
            question: next.question,
            body: next.body,
            updatedAt: changed,
            // what it was asked as belonged to the old words
            ...(newWords ? { phrasings: [], phrasedAt: null, ...indexed(guildId, { ...next, phrasings: [] }) } : {}),
            ...(change.validUntil === undefined ? {} : { remindedAt: null }),
            ...(change.sourceMessageId === undefined ? {} : { sourceChangedAt: null }),
          })
          .where(entryIs(guildId, id))
          .returning();
        return entryOf(row!);
      });
    },
    async remove(guildId, id, expect) {
      return db.transaction(async (tx) => {
        const [now] = await tx.select().from(kbEntries).where(and(entryIs(guildId, id), sameTime(expect))).for("update");
        if (!now) return null;
        await dropOldFact(tx, id);
        await tx.delete(kbEntries).where(entryIs(guildId, id));
        return entryOf(now);
      });
    },
    async list(guildId, { words, page, perPage }) {
      const query = queryOf(words);
      const where = and(eq(kbEntries.guildId, guildId), saved, query ? sql`${kbEntries.search} @@ ${query}::tsquery` : undefined);
      const [[all], rows] = await Promise.all([
        db.select({ n: count() }).from(kbEntries).where(where),
        db
          .select()
          .from(kbEntries)
          .where(where)
          .orderBy(...(query ? [sql`ts_rank('{0.1,0.3,0.6,1.0}', ${kbEntries.search}, ${query}::tsquery) desc`] : []), desc(kbEntries.id))
          .limit(perPage)
          .offset((page - 1) * perPage),
      ]);
      return { rows: rows.map(entryOf), total: all?.n ?? 0 };
    },
    async find(guildId, words, place, limit) {
      const query = queryOf(words);
      if (!query) return [];
      const rows = await db
        .select()
        .from(kbEntries)
        .where(and(eq(kbEntries.guildId, guildId), visible(place), sql`${kbEntries.search} @@ ${query}::tsquery`))
        .orderBy(sql`ts_rank('{0.1,0.3,0.6,1.0}', ${kbEntries.search}, ${query}::tsquery) desc`, desc(kbEntries.id))
        .limit(limit);
      return rows.map(entryOf);
    },
    async titles(guildId) {
      const rows = await db
        .select({ id: kbEntries.id, question: kbEntries.question, body: kbEntries.body, audience: kbEntries.audience, validUntil: kbEntries.validUntil })
        .from(kbEntries)
        .where(and(eq(kbEntries.guildId, guildId), saved))
        .orderBy(desc(kbEntries.uses), desc(kbEntries.id))
        .limit(KB_LIMITS.entries);
      return rows.map((row) => ({ ...row, audience: row.audience === "public" ? "public" : "staff" }));
    },
    async touch(guildId, ids, verdict) {
      const mine = ids.filter(isRowId);
      if (!mine.length) return;
      const set = verdict === "helped" ? { helped: sql`${kbEntries.helped} + 1` } : verdict === "not_helped" ? { notHelped: sql`${kbEntries.notHelped} + 1` } : { uses: sql`${kbEntries.uses} + 1`, lastUsedAt: sql`now()` };
      await db.update(kbEntries).set(set).where(and(eq(kbEntries.guildId, guildId), inArray(kbEntries.id, mine)));
    },
    async setPhrasings(guildId, id, phrasings, expect) {
      const now = await this.get(guildId, id);
      if (!now) return;
      const lines = phrasings.map(storable);
      await db
        .update(kbEntries)
        .set({ phrasings: lines, phrasedAt: sql`now()`, ...indexed(guildId, { ...now, phrasings: lines }) })
        .where(and(entryIs(guildId, id), sameTime(expect)));
    },
    async withoutPhrasings(guildIds, limit) {
      if (!guildIds.length) return [];
      const rows = await db.select().from(kbEntries).where(and(saved, inArray(kbEntries.guildId, [...guildIds]), isNull(kbEntries.phrasedAt), or(isNull(kbEntries.validUntil), gt(kbEntries.validUntil, sql`now()`)))).orderBy(asc(kbEntries.id)).limit(limit);
      return rows.map(entryOf);
    },
    async reindex(limit) {
      const rows = await db.select().from(kbEntries).where(lt(kbEntries.foldVersion, FOLD_VERSION)).orderBy(asc(kbEntries.id)).limit(limit);
      // one that changed meanwhile has new words already
      for (const row of rows) await db.update(kbEntries).set(indexed(row.guildId, row)).where(and(eq(kbEntries.id, row.id), eq(kbEntries.foldVersion, row.foldVersion), sameTime(row.updatedAt)));
      return rows.length;
    },
    async ending(hours) {
      const rows = await db
        .select()
        .from(kbEntries)
        .where(and(saved, isNull(kbEntries.remindedAt), gt(kbEntries.validUntil, sql`now()`), lte(kbEntries.validUntil, sql`now() + ${hours}::float8 * interval '1 hour'`)))
        .orderBy(asc(kbEntries.validUntil))
        .limit(200);
      return rows.map(entryOf);
    },
    async reminded(guildId, id) {
      await patch(guildId, id, { remindedAt: sql`now()` });
    },
    async messageIds(guildId) {
      const [entries, questions] = await Promise.all([
        db.selectDistinct({ id: kbEntries.sourceMessageId }).from(kbEntries).where(and(eq(kbEntries.guildId, guildId), isNotNull(kbEntries.sourceMessageId))),
        db.selectDistinct({ id: kbQuestions.messageId }).from(kbQuestions).where(and(eq(kbQuestions.guildId, guildId), isNotNull(kbQuestions.messageId))),
      ]);
      return [...entries, ...questions].flatMap((row) => row.id ?? []);
    },
    async messagesGone(guildId, messageIds) {
      if (!messageIds.length) return;
      const ids = [...messageIds];
      await db.delete(kbQuestions).where(and(eq(kbQuestions.guildId, guildId), inArray(kbQuestions.messageId, ids)));
      await db.update(kbEntries).set({ sourceChangedAt: sql`now()` }).where(and(eq(kbEntries.guildId, guildId), inArray(kbEntries.sourceMessageId, ids)));
    },
    async channelsGone(guildId, channelIds) {
      if (!channelIds.length) return;
      const ids = [...channelIds];
      await db.delete(kbQuestions).where(and(eq(kbQuestions.guildId, guildId), inArray(kbQuestions.channelId, ids)));
      await db.update(kbEntries).set({ sourceChangedAt: sql`now()` }).where(and(eq(kbEntries.guildId, guildId), inArray(kbEntries.sourceChannelId, ids)));
    },
    async messageEdited(guildId, messageId) {
      await db.update(kbEntries).set({ sourceChangedAt: sql`now()` }).where(and(eq(kbEntries.guildId, guildId), eq(kbEntries.sourceMessageId, messageId)));
    },

    questions: {
      async note(row) {
        const [made] = await db
          .insert(kbQuestions)
          .values({ ...row, question: row.question && cut(storable(row.question), 300), gist: cut(storable(row.gist), 120) })
          .onConflictDoNothing()
          .returning();
        return made ? questionOf(made) : null;
      },
      async get(guildId, id) {
        if (!isRowId(id)) return null;
        const [row] = await db.select().from(kbQuestions).where(and(eq(kbQuestions.guildId, guildId), eq(kbQuestions.id, id)));
        return row ? questionOf(row) : null;
      },
      async byMessage(guildId, messageId) {
        const [row] = await db.select().from(kbQuestions).where(and(eq(kbQuestions.guildId, guildId), eq(kbQuestions.messageId, messageId))).orderBy(desc(kbQuestions.id)).limit(1);
        return row ? questionOf(row) : null;
      },
      async update(guildId, id, { firstReplyAt, ...change }) {
        if (!isRowId(id)) return;
        await db
          .update(kbQuestions)
          .set({ ...change, ...(firstReplyAt ? { firstReplyAt: sql`coalesce(${kbQuestions.firstReplyAt}, ${firstReplyAt.toISOString()}::timestamptz)` } : {}) })
          .where(and(eq(kbQuestions.guildId, guildId), eq(kbQuestions.id, id)));
      },
      async since(guildId, days) {
        const rows = await db
          .select()
          .from(kbQuestions)
          .where(and(eq(kbQuestions.guildId, guildId), gt(kbQuestions.createdAt, sql`now() - ${days}::float8 * interval '1 day'`)))
          .orderBy(desc(kbQuestions.id))
          .limit(1_000);
        return rows.map(questionOf);
      },
      async channelIds(guildId) {
        return (await db.selectDistinct({ id: kbQuestions.channelId }).from(kbQuestions).where(eq(kbQuestions.guildId, guildId))).map((row) => row.id);
      },
      forgetUser: (guildId, userId) => forgetQuestions(db, guildId, userId),
    },

    settings: {
      async get(guildId) {
        const [row] = await db.select().from(kbSettings).where(eq(kbSettings.guildId, guildId));
        const read = kbSettingsSchema.safeParse(row ?? {});
        if (read.success) return read.data;
        logger.error({ guildId, issues: read.error.issues }, "the help desk's settings can't be read: they count as not set");
        return kbSettingsSchema.parse({});
      },
      async save(guildId, next, by) {
        const set = { ...kbSettingsSchema.parse(next), updatedBy: by, updatedAt: new Date() };
        await db.insert(kbSettings).values({ guildId, ...set }).onConflictDoUpdate({ target: kbSettings.guildId, set });
      },
      async guildIds() {
        return (await db.select({ id: kbSettings.guildId }).from(kbSettings).where(sql`jsonb_array_length(${kbSettings.helpChannels}) > 0`)).map((row) => row.id);
      },
    },
  };
}

type Handle = Pick<KnoxDb, "select" | "delete">;

export async function countQuestions(db: Handle, guildId: string, userId: string): Promise<number> {
  const [row] = await db.select({ n: count() }).from(kbQuestions).where(and(eq(kbQuestions.guildId, guildId), eq(kbQuestions.userId, userId)));
  return row?.n ?? 0;
}

export async function forgetQuestions(db: Handle, guildId: string, userId: string): Promise<number> {
  return (await db.delete(kbQuestions).where(and(eq(kbQuestions.guildId, guildId), eq(kbQuestions.userId, userId))).returning({ id: kbQuestions.id })).length;
}
