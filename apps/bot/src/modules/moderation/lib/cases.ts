import { desc, eq, and, gt, inArray, sql } from "drizzle-orm";
import { modCases, type KnoxDb } from "@knox/db";

export type ModCaseType =
  | "warn"
  | "mute"
  | "unmute"
  | "kick"
  | "ban"
  | "unban"
  | "quarantine"
  | "unquarantine";

export async function nextCaseNumber(db: KnoxDb, guildId: string) {
  const [row] = await db
    .select({
      max: sql<number>`coalesce(max(${modCases.caseNumber}), 0)`,
    })
    .from(modCases)
    .where(eq(modCases.guildId, guildId));
  return Number(row?.max ?? 0) + 1;
}

export async function createCase(
  db: KnoxDb,
  input: {
    guildId: string;
    type: ModCaseType;
    targetId: string;
    moderatorId: string;
    reason: string;
    durationMs?: number | null;
    active?: boolean;
    evidence?: string | null;
  },
) {
  // case numbers are max+1 under a unique index, so two moderators acting at the same moment collide: retry
  for (let attempt = 0; ; attempt++) {
    const caseNumber = await nextCaseNumber(db, input.guildId);
    try {
      const [created] = await db
        .insert(modCases)
        .values({
          guildId: input.guildId,
          caseNumber,
          type: input.type,
          targetId: input.targetId,
          moderatorId: input.moderatorId,
          reason: (input.reason || "No reason provided").slice(0, 1000),
          durationMs: input.durationMs ?? null,
          active: input.active ?? true,
          evidence: input.evidence?.trim() ? input.evidence.trim().slice(0, 1000) : null,
        })
        .returning();
      return created;
    } catch (error) {
      if ((error as { code?: string }).code !== "23505" || attempt >= 5) throw error;
    }
  }
}

/** many cases in one insert, numbered one after another in the order given; a taken number retries like createCase */
export async function createCases(
  db: KnoxDb,
  input: { guildId: string; type: ModCaseType; moderatorId: string; reason: string; durationMs?: number | null; active: boolean; targetIds: readonly string[] },
): Promise<Array<{ caseNumber: number; targetId: string }>> {
  if (!input.targetIds.length) return [];
  for (let attempt = 0; ; attempt++) {
    const first = await nextCaseNumber(db, input.guildId);
    const rows = input.targetIds.map((targetId, i) => ({
      guildId: input.guildId,
      caseNumber: first + i,
      type: input.type,
      targetId,
      moderatorId: input.moderatorId,
      reason: (input.reason || "No reason provided").slice(0, 1000),
      durationMs: input.durationMs ?? null,
      active: input.active,
    }));
    try {
      await db.insert(modCases).values(rows);
      return rows.map(({ caseNumber, targetId }) => ({ caseNumber, targetId }));
    } catch (error) {
      if ((error as { code?: string }).code !== "23505" || attempt >= 5) throw error;
    }
  }
}

/**
 * A case for an action seen in Discord's audit log, made once per entry: null when that entry already has its
 * case (a replayed event, a second process, a restart in between).
 */
export async function createAuditCase(
  db: KnoxDb,
  input: {
    guildId: string;
    type: ModCaseType;
    targetId: string;
    moderatorId: string;
    reason: string;
    durationMs: number | null;
    active: boolean;
    auditEntryId: string;
  },
) {
  for (let attempt = 0; ; attempt++) {
    const [seen] = await db
      .select({ id: modCases.id })
      .from(modCases)
      .where(and(eq(modCases.guildId, input.guildId), eq(modCases.auditEntryId, input.auditEntryId)))
      .limit(1);
    if (seen) return null;
    const caseNumber = await nextCaseNumber(db, input.guildId);
    try {
      const [created] = await db
        .insert(modCases)
        .values({
          guildId: input.guildId,
          caseNumber,
          type: input.type,
          targetId: input.targetId,
          moderatorId: input.moderatorId,
          reason: (input.reason || "No reason provided").slice(0, 1000),
          durationMs: input.durationMs,
          active: input.active,
          source: "audit",
          auditEntryId: input.auditEntryId,
        })
        .returning();
      return created ?? null;
    } catch (error) {
      // a clash on the case number retries; a clash on the entry is caught by the look-up at the top of the next turn
      if ((error as { code?: string }).code !== "23505" || attempt >= 5) throw error;
    }
  }
}

export async function getCase(db: KnoxDb, guildId: string, caseNumber: number) {
  const [row] = await db
    .select()
    .from(modCases)
    .where(
      and(eq(modCases.guildId, guildId), eq(modCases.caseNumber, caseNumber)),
    )
    .limit(1);
  return row ?? null;
}

export async function getUserHistory(
  db: KnoxDb,
  guildId: string,
  targetId: string,
  limit = 10,
) {
  return db
    .select()
    .from(modCases)
    .where(and(eq(modCases.guildId, guildId), eq(modCases.targetId, targetId)))
    .orderBy(desc(modCases.createdAt))
    .limit(limit);
}

/**
 * A ban that was lifted is no longer in force. Also called before a new ban's case is written: an older temporary
 * ban left open would otherwise lift the new ban when its time runs out.
 */
export async function deactivateActiveBans(db: KnoxDb, guildId: string, targetId: string) {
  await db
    .update(modCases)
    .set({ active: false })
    .where(and(eq(modCases.guildId, guildId), eq(modCases.targetId, targetId), eq(modCases.type, "ban"), eq(modCases.active, true)));
}

/** the ban cases still in force for this user, newest first */
export async function activeBanCases(db: KnoxDb, guildId: string, targetId: string) {
  return db
    .select()
    .from(modCases)
    .where(and(eq(modCases.guildId, guildId), eq(modCases.targetId, targetId), eq(modCases.type, "ban"), eq(modCases.active, true)))
    .orderBy(desc(modCases.caseNumber));
}

/** true when a ban or unban came after this case: then that one decides, and this case must not lift anything */
export async function hasNewerBanCase(db: KnoxDb, guildId: string, targetId: string, caseNumber: number) {
  const [row] = await db
    .select({ id: modCases.id })
    .from(modCases)
    .where(
      and(
        eq(modCases.guildId, guildId),
        eq(modCases.targetId, targetId),
        inArray(modCases.type, ["ban", "unban"]),
        gt(modCases.caseNumber, caseNumber),
      ),
    )
    .limit(1);
  return Boolean(row);
}

export async function deactivateActiveMutes(
  db: KnoxDb,
  guildId: string,
  targetId: string,
) {
  await db
    .update(modCases)
    .set({ active: false })
    .where(
      and(
        eq(modCases.guildId, guildId),
        eq(modCases.targetId, targetId),
        eq(modCases.type, "mute"),
        eq(modCases.active, true),
      ),
    );
}

/** closes the open ban cases of these people (deactivateActiveBans for many) */
export async function deactivateActiveBansOf(db: KnoxDb, guildId: string, targetIds: readonly string[]): Promise<void> {
  if (!targetIds.length) return;
  await db
    .update(modCases)
    .set({ active: false })
    .where(and(eq(modCases.guildId, guildId), inArray(modCases.targetId, [...targetIds]), eq(modCases.type, "ban"), eq(modCases.active, true)));
}

/** of these people, who has a ban or unban case newer than the one given (hasNewerBanCase for many) */
export async function newerBanCases(db: KnoxDb, guildId: string, cases: ReadonlyArray<{ targetId: string; caseNumber: number }>): Promise<ReadonlySet<string>> {
  if (!cases.length) return new Set();
  const own = new Map(cases.map((c) => [c.targetId, c.caseNumber]));
  const rows = await db
    .select({ targetId: modCases.targetId, caseNumber: modCases.caseNumber })
    .from(modCases)
    .where(
      and(
        eq(modCases.guildId, guildId),
        inArray(modCases.targetId, [...own.keys()]),
        inArray(modCases.type, ["ban", "unban"]),
        gt(modCases.caseNumber, Math.min(...own.values())),
      ),
    );
  return new Set(rows.filter((row) => row.caseNumber > own.get(row.targetId)!).map((row) => row.targetId));
}

/** what a voided warn's reason starts with. An inactive warn without it is a filter's own note, which stands */
export const VOID_MARK = /^\s*\[void by\b/i;

/** marks a warn void, only while it is active: the reason before and as written, or null when it is no active warn */
export async function voidWarn(db: KnoxDb, guildId: string, caseNumber: number, by: string): Promise<{ before: string; after: string } | null> {
  const row = await getCase(db, guildId, caseNumber);
  if (!row || row.type !== "warn" || !row.active) return null;
  const after = `[void by ${by} ${new Date().toISOString().slice(0, 10)}] ${row.reason}`.slice(0, 1000);
  const [changed] = await db
    .update(modCases)
    .set({ active: false, reason: after })
    .where(and(eq(modCases.guildId, guildId), eq(modCases.caseNumber, caseNumber), eq(modCases.type, "warn"), eq(modCases.active, true)))
    .returning({ id: modCases.id });
  return changed ? { before: row.reason, after } : null;
}

/** why this case can't be voided, or null: only a warn that still counts can */
export function voidRefusal(modCase: { type: string; active: boolean; reason: string }): string | null {
  if (modCase.type !== "warn") return "Only a warn can be voided. A ban ends with an unban, and a timeout by taking it off.";
  if (modCase.active) return null;
  return VOID_MARK.test(modCase.reason) ? "This warn was voided already." : "This warn is a filter's own note: it doesn't count, so there is nothing to void.";
}

/** why this case's reason can't be changed to this text, or null: the void mark decides whether a warn counts */
export function reasonEditRefusal(modCase: { type: string; active: boolean; reason: string }, text: string): string | null {
  if (modCase.type === "warn" && !modCase.active && VOID_MARK.test(modCase.reason)) return "This warn was voided, so its reason stays as it is.";
  if (VOID_MARK.test(text)) return "A reason can't start with that; use void for a mistaken warn.";
  return null;
}
