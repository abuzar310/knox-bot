// The RecoveryStore on Postgres (design-wave2.md §7.7). Every read and write names the server. Loaded dynamically, like
// the agent's store: a stale @knox/db build must not stop the bot from starting.
import { createHash } from "node:crypto";
import { aiActions, aiBackups, aiBlobs, aiForwards, type KnoxDb } from "@knox/db";
import { and, desc, eq, getTableColumns, inArray, isNotNull, sql, sum } from "drizzle-orm";
import { logger } from "../../../logger.js";
import type { KnoxTx } from "../areas/types.js";
import type { ActionRow } from "../types.js";
import { backupWithout, blocksAgainst, hashOf, packed, recordWithout, unpacked } from "./capture.js";
import type { ShapeKind } from "./shapes.js";
import { BACKUPS_KEPT, BLOBS_MAX, HOPS_MAX, follow, overLimit, type BackupKind, type BackupRow, type Forward, type RecoveryStore } from "./store.js";

const DAY_MS = 86_400_000;
const isRowId = (id: number): boolean => Number.isInteger(id) && id > 0 && id <= 2_147_483_647;
/** two at once for one server run one after the other */
const oneByOne = (tx: Pick<KnoxTx, "execute">, what: string, guildId: string): PromiseLike<unknown> => tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`recovery:${what}:${guildId}`}))`);

/** a backup without its content */
const { data: _data, ...rowColumns } = getTableColumns(aiBackups);
const rowOf = (row: Omit<typeof aiBackups.$inferSelect, "data">): BackupRow => ({ ...row, kind: row.kind as BackupKind });

export function createRecoveryStore(db: KnoxDb): RecoveryStore {
  const backupIs = (guildId: string, id: number) => and(eq(aiBackups.guildId, guildId), isRowId(id) ? eq(aiBackups.id, id) : sql`false`);

  return {
    async deletes(guildId, { sinceDays, limit }) {
      const rows = await db
        .select()
        .from(aiActions)
        .where(and(eq(aiActions.guildId, guildId), eq(aiActions.status, "done"), isNotNull(aiActions.snapshot), sql`${aiActions.createdAt} > now() - ${sinceDays}::float8 * interval '1 day'`))
        .orderBy(desc(aiActions.id))
        .limit(limit);
      return rows as ActionRow[];
    },

    blobs: {
      async put(guildId, bytes, mime) {
        const id = createHash("sha256").update(bytes).digest("hex");
        return db.transaction(async (tx) => {
          await oneByOne(tx, "blobs", guildId);
          const renewed = await tx.update(aiBlobs).set({ createdAt: sql`now()` }).where(and(eq(aiBlobs.guildId, guildId), eq(aiBlobs.id, id))).returning({ size: aiBlobs.size });
          if (renewed.length) return { id, size: bytes.length };
          const [have] = await tx.select({ size: sum(aiBlobs.size) }).from(aiBlobs).where(eq(aiBlobs.guildId, guildId));
          if (Number(have?.size ?? 0) + bytes.length > BLOBS_MAX) return "full" as const;
          await tx.insert(aiBlobs).values({ guildId, id, mime, size: bytes.length, data: bytes });
          return { id, size: bytes.length };
        });
      },
      async get(guildId, id) {
        const [row] = await db.select({ bytes: aiBlobs.data, mime: aiBlobs.mime }).from(aiBlobs).where(and(eq(aiBlobs.guildId, guildId), eq(aiBlobs.id, id)));
        return row ?? null;
      },
    },

    forwards: {
      async current(guildId, ids) {
        const links = new Map<string, string>();
        let ask = [...new Set(ids)];
        for (let hop = 0; hop < HOPS_MAX && ask.length; hop++) {
          const rows = await db.select().from(aiForwards).where(and(eq(aiForwards.guildId, guildId), inArray(aiForwards.oldId, ask)));
          for (const row of rows) links.set(row.oldId, row.newId);
          ask = rows.map((row) => row.newId).filter((id) => !links.has(id));
        }
        return new Map(ids.map((id) => [id, follow(links, id)]));
      },
      async add(guildId, rows) {
        const values = rows.filter((row) => row.oldId !== row.newId).map((row) => ({ guildId, ...row }));
        if (!values.length) return;
        await db
          .insert(aiForwards)
          .values(values)
          .onConflictDoUpdate({ target: [aiForwards.guildId, aiForwards.oldId], set: { newId: sql`excluded.new_id`, kind: sql`excluded.kind`, actionId: sql`excluded.action_id`, createdAt: sql`now()` } });
      },
      async chain(guildId, id) {
        const found = [id];
        let ask = [id];
        for (let hop = 0; hop < HOPS_MAX && ask.length; hop++) {
          const rows = await db.select({ oldId: aiForwards.oldId }).from(aiForwards).where(and(eq(aiForwards.guildId, guildId), inArray(aiForwards.newId, ask)));
          ask = rows.map((row) => row.oldId).filter((one) => !found.includes(one));
          found.push(...ask);
        }
        return found;
      },
      async madeBy(guildId, actionId) {
        if (!isRowId(actionId)) return [];
        const rows = await db.select().from(aiForwards).where(and(eq(aiForwards.guildId, guildId), eq(aiForwards.actionId, actionId))).orderBy(aiForwards.createdAt, aiForwards.oldId);
        return rows.map((row): Forward => ({ kind: row.kind as ShapeKind, oldId: row.oldId, newId: row.newId }));
      },
      async remove(guildId, newIds) {
        if (newIds.length) await db.delete(aiForwards).where(and(eq(aiForwards.guildId, guildId), inArray(aiForwards.newId, [...newIds])));
      },
    },

    backups: {
      async add(row) {
        return db.transaction(async (tx) => {
          await oneByOne(tx, "backups", row.guildId);
          const [made] = await tx.insert(aiBackups).values({ ...row, size: row.data.length }).returning(rowColumns);
          const all = await tx.select({ ...rowColumns, now: sql<string>`now()` }).from(aiBackups).where(and(eq(aiBackups.guildId, row.guildId), eq(aiBackups.kind, row.kind))).orderBy(desc(aiBackups.id));
          const gone = all.length > BACKUPS_KEPT[row.kind] ? overLimit(all.map(rowOf), row.kind, new Date(all[0]!.now).getTime()) : [];
          if (gone.length) await tx.delete(aiBackups).where(and(eq(aiBackups.guildId, row.guildId), inArray(aiBackups.id, gone)));
          return rowOf(made!);
        });
      },
      async list(guildId) {
        return (await db.select(rowColumns).from(aiBackups).where(eq(aiBackups.guildId, guildId)).orderBy(desc(aiBackups.id))).map(rowOf);
      },
      async get(guildId, id) {
        const [found] = await db.select().from(aiBackups).where(backupIs(guildId, id));
        if (!found) return null;
        const { data, ...row } = found;
        return { row: rowOf(row), data };
      },
      async newest(guildId, kind) {
        const [row] = await db.select(rowColumns).from(aiBackups).where(and(eq(aiBackups.guildId, guildId), kind && eq(aiBackups.kind, kind))).orderBy(desc(aiBackups.id)).limit(1);
        return row ? rowOf(row) : null;
      },
      async pin(guildId, id, days) {
        await db
          .update(aiBackups)
          .set({ keepUntil: sql`greatest(${aiBackups.keepUntil}, now() + ${days * DAY_MS}::float8 * interval '1 millisecond')` })
          .where(backupIs(guildId, id));
      },
    },

    async forgetMember(guildId, userId) {
      const { ai_backups, ai_actions } = await db.transaction((tx) => forgetMember(tx, guildId, userId));
      return ai_backups! + ai_actions!;
    },
  };
}

/** the records of deletes that may name this person: looked for as text, because every kind keeps ids elsewhere */
const recordsNaming = (guildId: string, userId: string) => and(eq(aiActions.guildId, guildId), isNotNull(aiActions.snapshot), sql`position(${`"${userId}"`} in ${aiActions.snapshot}::text) > 0`);

/** "Delete my data" (areas/recovery.ts), in the caller's transaction: every backup and every record of a delete */
export async function forgetMember(tx: KnoxDb | KnoxTx, guildId: string, userId: string): Promise<Record<string, number>> {
  await oneByOne(tx, "backups", guildId);
  const done = { ai_backups: 0, ai_actions: 0 };
  const ids = await tx.select({ id: aiBackups.id, createdBy: aiBackups.createdBy }).from(aiBackups).where(eq(aiBackups.guildId, guildId));
  // one after another: a backup is a few MB when it is unpacked
  for (const { id, createdBy } of ids) {
    const [row] = await tx.select({ data: aiBackups.data }).from(aiBackups).where(eq(aiBackups.id, id));
    const content = row && (await unpacked(row.data).catch(() => null));
    if (!content) {
      // nobody can restore from it either, and who is in it can't be told
      if (row) done.ai_backups += (await tx.delete(aiBackups).where(eq(aiBackups.id, id)).returning({ id: aiBackups.id })).length;
      continue;
    }
    const next = backupWithout(content, userId);
    if (!next && createdBy !== userId) continue;
    const data = next && (await packed(next));
    await tx
      .update(aiBackups)
      .set({ ...(data ? { data, size: data.length, hash: hashOf(next) } : {}), ...(createdBy === userId ? { createdBy: null, note: null } : {}) })
      .where(eq(aiBackups.id, id));
    done.ai_backups++;
  }
  const rows = await tx.select({ id: aiActions.id, snapshot: aiActions.snapshot }).from(aiActions).where(recordsNaming(guildId, userId));
  for (const { id, snapshot } of rows) {
    const next = recordWithout(snapshot, userId);
    if (!next) continue;
    await tx.update(aiActions).set({ snapshot: next }).where(eq(aiActions.id, id));
    done.ai_actions++;
  }
  return done;
}

/** for /privacy: in how many backups and records of deletes this person is, and how many blocks against them those hold */
export async function countMember(db: Pick<KnoxDb, "select">, guildId: string, userId: string): Promise<{ backups: number; records: number; blocks: number }> {
  const found = { backups: 0, records: 0, blocks: 0 };
  for (const { id } of await db.select({ id: aiBackups.id }).from(aiBackups).where(eq(aiBackups.guildId, guildId))) {
    const [row] = await db.select({ data: aiBackups.data }).from(aiBackups).where(eq(aiBackups.id, id));
    const content = row && (await unpacked(row.data).catch((err: unknown) => void logger.debug({ err, id }, "a backup could not be looked through")));
    if (!content) continue;
    if (backupWithout(content, userId)) found.backups++;
    found.blocks += blocksAgainst(content.channels, userId);
  }
  for (const { snapshot } of await db.select({ snapshot: aiActions.snapshot }).from(aiActions).where(recordsNaming(guildId, userId))) {
    if (recordWithout(snapshot, userId)) found.records++;
    found.blocks += blocksAgainst([snapshot as Parameters<typeof blocksAgainst>[0][number]], userId);
  }
  return found;
}
