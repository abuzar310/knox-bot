// The AgentStore on Postgres (design.md §1.6, §1.10). Every read and claim is bound to a guild, a claim is one
// UPDATE … RETURNING so two taps can never both win, and all stored times come from the database's clock.
// The AI's tables come from @knox/db only in files like this one, which are loaded dynamically: a stale @knox/db build
// must not stop the bot from starting (§4.6).
import {
  aiActions,
  aiBackups,
  aiBlobs,
  aiForwards,
  aiHolds,
  aiMemberPrefs,
  aiMemories,
  aiPlans,
  aiPolicies,
  aiTurnMessages,
  aiTurns,
  aiUsage,
  aiVelocity,
  aiWebRequests,
  kbEntries,
  kbQuestions,
  kbSettings,
  type KnoxDb,
} from "@knox/db";
import { PRIVATE_TEXT_TOOLS } from "@knox/config";
import { and, arrayContains, arrayOverlaps, asc, count, desc, eq, gt, gte, inArray, isNotNull, isNull, lt, lte, ne, or, sql, sum, type SQL } from "drizzle-orm";
import { logger } from "../../logger.js";
import { agentCaps } from "./flags.js";
import { cut } from "./sanitize.js";
import type { ActionRow, AgentMode, AgentStore, CutOffTurn, HoldRow, MemoryRow, MemoryScope, PlanRecord, StepResult, TurnRow, UndoPlan, VelocityKind } from "./types.js";

/** everything the AI stores, for retention.ts: each table has a guild_id and a created_at, and goes when ZARU has left the server */
export const agentTables = {
  aiActions,
  aiBackups,
  aiBlobs,
  aiForwards,
  aiHolds,
  aiMemberPrefs,
  aiMemories,
  aiPlans,
  aiPolicies,
  aiTurnMessages,
  aiTurns,
  aiUsage,
  aiVelocity,
  aiWebRequests,
  kbEntries,
  kbQuestions,
  kbSettings,
};

const INTERRUPTED = "interrupted by a restart";
const QUESTION_MAX = 300;
const ANSWER_MAX = 500;
const INSTRUCTION_MAX = 500;
const MEMORY_MAX = 300;

const now = sql`now()`;
const fromNow = (amount: number, unit: "minute" | "hour") => sql`now() + ${amount}::float8 * ${sql.raw(`interval '1 ${unit}'`)}`;
/** the start of the UTC day */
const today = sql`date_trunc('day', now(), 'UTC')`;

/**
 * A moment on the bot's clock as the same moment on the database's. Stored times are the database's, and the PC the
 * bot runs on may be fast or slow: compared directly, a clock a minute ahead would empty the one-minute speed limit.
 */
const onDatabaseClock = (at: Date) => sql`now() - ${Date.now() - at.getTime()}::float8 * interval '1 millisecond'`;

/**
 * What a row's serial id can be. Ids also come from the model and from buttons, and Postgres raises an error for a
 * number that doesn't fit the column instead of finding nothing.
 */
const isRowId = (id: number) => Number.isInteger(id) && id > 0 && id <= 2_147_483_647;
const idIs = (column: typeof aiActions.id | typeof aiMemories.id | typeof aiHolds.id, id: number): SQL => (isRowId(id) ? eq(column, id) : sql`false`);

/** Postgres refuses U+0000, and half an emoji inside JSON: such a character must not cost ZARU the whole row */
function storable<T>(value: T): T {
  if (typeof value === "string") return value.replace(/\0|\p{Surrogate}/gu, "\uFFFD") as T;
  if (Array.isArray(value)) return value.map(storable) as T;
  if (value !== null && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, inner]) => [storable(key), storable(inner)])) as T;
  return value;
}

// ───────────────────────────────────────────────────────────── turns that keep no words (design-wave2.md §7.6)

/** what is left of an emptied question: "[deep] " counts toward a daily limit and says nothing about the person */
export const onlyLabel = sql<string>`coalesce(substring(${aiTurns.question} from '^\\[[a-z]+\\] '), '')`;
export const usesTool = (tools: readonly string[]): SQL => sql`case when jsonb_typeof(${aiTurns.tools}) = 'array' then ${aiTurns.tools} else '[]'::jsonb end ?| ${sql.param([...tools], aiActions.targetIds)}::text[]`;
/** it goes on from a turn that kept no words, and may repeat them */
export const goesOnFromNothing: SQL = sql`exists (select 1 from ${aiTurns} as p where p.guild_id = ${aiTurns}.guild_id and p.id = ${aiTurns}.parent_turn_id and p.answer = '' and p.question = coalesce(substring(p.question from '^\\[[a-z]+\\] '), ''))`;

// ───────────────────────────────────────────────────────────── rows as the contract's types (JSON columns are cast here)

/** what a turn gains when it ends is absent, not null, until then */
const turnRow = (row: typeof aiTurns.$inferSelect): TurnRow => {
  const nullable = row.status === null ? ["parentTurnId"] : ["parentTurnId", "model", "planId"];
  return Object.fromEntries(Object.entries(row).filter(([key, value]) => value !== null || nullable.includes(key))) as TurnRow;
};
const planRecord = (row: typeof aiPlans.$inferSelect) => row as PlanRecord;
const actionRow = (row: typeof aiActions.$inferSelect) => row as ActionRow;
const memoryRow = (row: typeof aiMemories.$inferSelect) => row as MemoryRow;
const holdRow = (row: typeof aiHolds.$inferSelect): HoldRow => row;

/** a line to the database that went silent gives no answer and no error: after this long, waiting for one has failed */
const ANSWER_MS = 15_000;

/** the claims, and what gives a claimed row back */
type LateClaims = { "plans.claim"?: (row: PlanRecord) => Promise<void>; "actions.claimUndo"?: (row: ActionRow) => Promise<void> };

/**
 * The same store, whose every call settles within `ms`: its callers hold locks and turn slots while they wait. The
 * statement of a call that was given up on may still go through: a row claimed that late has nobody to work on it, so
 * `free` gives it back.
 */
export function withAnswerLimit(store: AgentStore, ms: number, free: LateClaims = {}): AgentStore {
  const limited = (name: string, run: (...args: unknown[]) => Promise<unknown>) => (...args: unknown[]) =>
    new Promise<unknown>((resolve, reject) => {
      let gaveUp = false;
      const timer = setTimeout(() => {
        gaveUp = true;
        reject(Object.assign(new Error(`the database did not answer ${name} within ${ms} ms`), { code: "DB_NO_ANSWER" }));
      }, ms);
      const settle = (answer: unknown) => {
        const giveBack = free[name as keyof LateClaims] as ((row: unknown) => Promise<void>) | undefined;
        if (!gaveUp) resolve(answer);
        else if (answer !== null) giveBack?.(answer).catch((err: unknown) => logger.error({ err, call: name }, "a claim the database answered too late could not be given back"));
      };
      run(...args).then(settle, reject).finally(() => clearTimeout(timer));
    });
  return Object.fromEntries(
    Object.entries(store).map(([group, methods]) => [group, Object.fromEntries(Object.entries(methods).map(([name, run]) => [name, limited(`${group}.${name}`, run as (...args: unknown[]) => Promise<unknown>)]))]),
  ) as unknown as AgentStore;
}

export function createDbStore(db: KnoxDb, opts: { answerMs?: number } = {}): AgentStore {
  const undoUntil = (undo: UndoPlan) => fromNow(undo.ttlHours ?? agentCaps().undoHours, "hour");
  const turnIs = (guildId: string, id: string) => and(eq(aiTurns.id, id), eq(aiTurns.guildId, guildId));
  const planIs = (guildId: string, id: string) => and(eq(aiPlans.id, id), eq(aiPlans.guildId, guildId));
  const actionIs = (guildId: string, id: number) => and(idIs(aiActions.id, id), eq(aiActions.guildId, guildId));
  const memoriesOf = (guildId: string, scope: MemoryScope, subjectId: string | null) =>
    and(eq(aiMemories.guildId, guildId), eq(aiMemories.scope, scope), subjectId === null ? isNull(aiMemories.subjectId) : eq(aiMemories.subjectId, subjectId));

  /** it did something, wholly or in part */
  const acted = or(inArray(aiActions.status, ["done", "undo"]), and(eq(aiActions.status, "failed"), or(ne(aiActions.undoState, "none"), sql`jsonb_array_length(${aiActions.progressIds}) > 0`)));
  /** an undo that didn't happen can be tried again until it expires */
  const offerAgain = { undoState: sql`case when ${aiActions.undoExpiresAt} > now() then 'available' else 'expired' end`, undoneBy: null, undoneAt: null };

  const newestAction = async (where: SQL | undefined) => {
    const [row] = await db.select().from(aiActions).where(where).orderBy(desc(aiActions.id)).limit(1);
    return row ? actionRow(row) : null;
  };

  const store: AgentStore = {
    turns: {
      async start(row) {
        await db.insert(aiTurns).values(storable({ ...row, question: cut(row.question, QUESTION_MAX) }));
      },
      async finish(id, guildId, patch) {
        const { answer, ...rest } = storable({ ...patch, answer: cut(patch.answer, ANSWER_MAX) });
        const quiet = patch.tools.some((tool) => PRIVATE_TEXT_TOOLS.has(tool)) ? sql`true` : goesOnFromNothing;
        await db
          .update(aiTurns)
          .set({ ...rest, question: sql`case when ${quiet} then ${onlyLabel} else ${aiTurns.question} end`, answer: sql`case when ${quiet} then '' else ${answer}::text end` })
          .where(turnIs(guildId, id));
      },
      async linkMessages(turnId, guildId, channelId, messageIds) {
        const rows = [...new Set(messageIds)].map((messageId) => ({ messageId, turnId, guildId, channelId }));
        if (!rows.length) return;
        await db
          .insert(aiTurnMessages)
          .values(rows)
          .onConflictDoUpdate({ target: aiTurnMessages.messageId, set: { turnId }, setWhere: eq(aiTurnMessages.guildId, guildId) });
      },
      async byMessage(guildId, messageId) {
        const [row] = await db
          .select({ turn: aiTurns })
          .from(aiTurnMessages)
          .innerJoin(aiTurns, eq(aiTurns.id, aiTurnMessages.turnId))
          .where(and(eq(aiTurnMessages.messageId, messageId), eq(aiTurnMessages.guildId, guildId), eq(aiTurns.guildId, guildId)));
        return row ? turnRow(row.turn) : null;
      },
      async get(guildId, id) {
        const [row] = await db.select().from(aiTurns).where(turnIs(guildId, id));
        return row ? turnRow(row) : null;
      },
      async recent(guildId, { userId, mode, sinceMinutes, limit }) {
        const rows = await db
          .select()
          .from(aiTurns)
          .where(and(eq(aiTurns.guildId, guildId), eq(aiTurns.userId, userId), eq(aiTurns.mode, mode), isNotNull(aiTurns.status), gte(aiTurns.createdAt, fromNow(-sinceMinutes, "minute"))))
          .orderBy(desc(aiTurns.createdAt))
          .limit(limit);
        return rows.map(turnRow);
      },
      async countToday(guildId, userId, mode) {
        const [row] = await db
          .select({ turns: count(), searchTurns: sql<number>`count(*) filter (where ${aiTurns.webSearches} > 0)`.mapWith(Number) })
          .from(aiTurns)
          .where(and(eq(aiTurns.guildId, guildId), eq(aiTurns.userId, userId), eq(aiTurns.mode, mode), gte(aiTurns.createdAt, today)));
        return row ?? { turns: 0, searchTurns: 0 };
      },
      async guildToday(guildId) {
        const [row] = await db
          .select({ costUsd: sum(aiTurns.costUsd).mapWith(Number), webSearches: sum(aiTurns.webSearches).mapWith(Number) })
          .from(aiTurns)
          .where(and(eq(aiTurns.guildId, guildId), gte(aiTurns.createdAt, today)));
        // every call of the server, the help desk's judge and the spam check among them; it comes up to 30 seconds late, so what the turns say counts too
        const [all] = await db
          .select({ costUsd: sum(aiUsage.costUsd).mapWith(Number) })
          .from(aiUsage)
          .where(and(eq(aiUsage.guildId, guildId), eq(aiUsage.day, sql`to_char(now() at time zone 'UTC', 'YYYY-MM-DD')`)));
        return { costUsd: Math.max(row?.costUsd ?? 0, all?.costUsd ?? 0), webSearches: row?.webSearches ?? 0 };
      },
      async failInterrupted(before) {
        const cutOff = () => and(isNull(aiTurns.status), lt(aiTurns.createdAt, onDatabaseClock(before)));
        // looked up first: a second try after an error would no longer find what the update closed
        const rows = await db
          .select({ id: aiTurns.id, guildId: aiTurns.guildId, mode: aiTurns.mode, channelId: aiTurnMessages.channelId, messageId: aiTurnMessages.messageId })
          .from(aiTurns)
          .leftJoin(aiTurnMessages, eq(aiTurnMessages.turnId, aiTurns.id))
          .where(cutOff());
        // nothing says what the turn had read or used by then: a turn that continues it must assume the worst, and no words of it stay
        await db.update(aiTurns).set({ status: "failed", tainted: true, sensitive: true, question: onlyLabel, answer: "" }).where(cutOff());
        const turns = new Map<string, CutOffTurn>();
        for (const { id, guildId, mode, channelId, messageId } of rows) {
          const turn = turns.get(id) ?? { id, guildId, mode: mode as AgentMode, messages: [] };
          if (channelId && messageId) turn.messages.push({ channelId, messageId });
          turns.set(id, turn);
        }
        return [...turns.values()];
      },
    },

    plans: {
      async create({ ttlMinutes, notAfter, ...plan }) {
        const own = fromNow(ttlMinutes, "minute");
        const [row] = await db
          .insert(aiPlans)
          .values({
            ...storable({ ...plan, instruction: cut(plan.instruction, INSTRUCTION_MAX) }),
            expiresAt: notAfter ? sql`least(${own}, ${notAfter.toISOString()}::timestamptz)` : own,
          })
          .returning();
        return planRecord(row!);
      },
      async setCard(id, guildId, channelId, messageId) {
        await db.update(aiPlans).set({ cardChannelId: channelId, cardMessageId: messageId }).where(planIs(guildId, id));
      },
      async claim({ id, guildId, userId, cardMessageId }) {
        const [row] = await db
          .update(aiPlans)
          .set({ status: "running", decidedBy: userId, decidedAt: now })
          .where(
            and(planIs(guildId, id), eq(aiPlans.requesterId, userId), eq(aiPlans.cardMessageId, cardMessageId), eq(aiPlans.status, "pending"), gt(aiPlans.expiresAt, now)),
          )
          .returning();
        return row ? planRecord(row) : null;
      },
      async finish(id, guildId, status, results) {
        await db
          .update(aiPlans)
          .set({ status, results: storable(results) })
          .where(and(planIs(guildId, id), eq(aiPlans.status, "running")));
      },
      async cancel(id, guildId, userId) {
        const rows = await db
          .update(aiPlans)
          .set({ status: "cancelled", decidedBy: userId, decidedAt: now })
          .where(and(planIs(guildId, id), eq(aiPlans.requesterId, userId), eq(aiPlans.status, "pending")))
          .returning({ id: aiPlans.id });
        return rows.length > 0;
      },
      async get(guildId, id) {
        const [row] = await db.select().from(aiPlans).where(planIs(guildId, id));
        return row ? planRecord(row) : null;
      },
      async recent(guildId, { requesterId, sinceMinutes, limit }) {
        const rows = await db
          .select({ plan: aiPlans, late: sql<boolean>`${aiPlans.expiresAt} <= now()` })
          .from(aiPlans)
          .where(and(eq(aiPlans.guildId, guildId), eq(aiPlans.requesterId, requesterId), gte(aiPlans.createdAt, fromNow(-sinceMinutes, "minute"))))
          .orderBy(desc(aiPlans.createdAt))
          .limit(limit);
        return rows.map(({ plan, late }) => planRecord(plan.status === "pending" && late ? { ...plan, status: "expired" } : plan));
      },
      async expireDue() {
        const rows = await db
          .update(aiPlans)
          .set({ status: "expired" })
          .where(and(eq(aiPlans.status, "pending"), lte(aiPlans.expiresAt, now)))
          .returning();
        return rows.map(planRecord);
      },
      async failInterrupted(before) {
        const results: StepResult[] = [{ step: 0, ok: false, line: `❌ ${INTERRUPTED}`, actionId: null }];
        const rows = await db
          .update(aiPlans)
          .set({ status: "failed", results: sql`case when ${aiPlans.results} = '[]'::jsonb then ${JSON.stringify(results)}::jsonb else ${aiPlans.results} end` })
          .where(and(eq(aiPlans.status, "running"), lt(aiPlans.decidedAt, onDatabaseClock(before))))
          .returning();
        return rows.map(planRecord);
      },
    },

    actions: {
      async record(row) {
        const undo = row.status === "done" ? row.undo : null;
        const [made] = await db
          .insert(aiActions)
          .values({ ...storable(row), ...(undo ? { undoState: "available", undoExpiresAt: undoUntil(undo) } : {}) })
          .returning({ id: aiActions.id });
        return made!.id;
      },
      async finish(id, guildId, { status, undo, ...patch }) {
        await db
          .update(aiActions)
          .set({
            ...storable({ ...patch, undo }),
            // the reverse of an earlier action ends as "undo" when it worked
            status: status === "done" ? sql`case when ${aiActions.undoesActionId} is null then 'done' else 'undo' end` : status,
            ...(undo ? { undoState: "available", undoExpiresAt: undoUntil(undo) } : {}),
          })
          .where(and(actionIs(guildId, id), eq(aiActions.status, "running")));
      },
      async progress(id, guildId, doneIds) {
        // the list only grows, and these writes can arrive out of order
        await db
          .update(aiActions)
          .set({ progressIds: doneIds })
          .where(and(actionIs(guildId, id), sql`jsonb_array_length(${aiActions.progressIds}) < ${doneIds.length}`));
      },
      async get(guildId, id) {
        return newestAction(actionIs(guildId, id));
      },
      async recent(guildId, f) {
        const rows = await db
          .select()
          .from(aiActions)
          .where(
            and(
              eq(aiActions.guildId, guildId),
              f.requesterId === undefined ? undefined : eq(aiActions.requesterId, f.requesterId),
              f.channelId === undefined ? undefined : eq(aiActions.channelId, f.channelId),
              f.planId === undefined ? undefined : eq(aiActions.planId, f.planId),
              f.turnId === undefined ? undefined : eq(aiActions.turnId, f.turnId),
              f.undoable ? and(eq(aiActions.undoState, "available"), gt(aiActions.undoExpiresAt, now)) : undefined,
              f.sinceHours === undefined ? undefined : gte(aiActions.createdAt, fromNow(-f.sinceHours, "hour")),
            ),
          )
          .orderBy(desc(aiActions.id))
          .limit(f.limit);
        return rows.map(actionRow);
      },
      async newerTouching(guildId, afterId, ids) {
        if (!ids.length) return null;
        const wanted = [...ids];
        return newestAction(
          and(
            eq(aiActions.guildId, guildId),
            gt(aiActions.id, afterId),
            or(isNull(aiActions.undoesActionId), ne(aiActions.undoesActionId, afterId)),
            acted,
            // progress_ids is JSON, so it has an operator of its own; either way the whole list is one text[] parameter
            or(arrayOverlaps(aiActions.targetIds, wanted), sql`${aiActions.progressIds} ?| ${sql.param(wanted, aiActions.targetIds)}::text[]`),
          ),
        );
      },
      async creatorOf(guildId, createdId) {
        return newestAction(and(eq(aiActions.guildId, guildId), eq(aiActions.status, "done"), arrayContains(aiActions.createdIds, [createdId])));
      },
      async claimUndo(guildId, id, by) {
        const [row] = await db
          .update(aiActions)
          .set({ undoState: "running", undoneBy: by, undoneAt: now })
          .where(and(actionIs(guildId, id), eq(aiActions.undoState, "available"), gt(aiActions.undoExpiresAt, now)))
          .returning();
        return row ? actionRow(row) : null;
      },
      async finishUndo(guildId, id, ok, note) {
        await db
          .update(aiActions)
          .set({ ...(ok ? { undoState: "done", undoneAt: now } : offerAgain), undoNote: storable(note) })
          .where(and(actionIs(guildId, id), eq(aiActions.undoState, "running")));
      },
      async failInterrupted(before) {
        const actions = await db
          .update(aiActions)
          .set({ status: "failed", error: INTERRUPTED })
          .where(and(eq(aiActions.status, "running"), lt(aiActions.createdAt, onDatabaseClock(before))))
          .returning({ id: aiActions.id });
        const reversed = sql`exists (select 1 from ${aiActions} as back where back.guild_id = ${aiActions}.guild_id and back.undoes_action_id = ${aiActions}.id and back.status = 'undo')`;
        const undos = await db
          .update(aiActions)
          .set({
            // its reverse had finished: only this row's own end is missing
            undoState: sql`case when ${reversed} then 'done' when ${aiActions.undoExpiresAt} > now() then 'available' else 'expired' end`,
            undoneBy: sql`case when ${reversed} then ${aiActions.undoneBy} end`,
            undoneAt: sql`case when ${reversed} then ${aiActions.undoneAt} end`,
          })
          .where(and(eq(aiActions.undoState, "running"), or(isNull(aiActions.undoneAt), lt(aiActions.undoneAt, onDatabaseClock(before)))))
          .returning({ id: aiActions.id });
        return { actions: actions.length, undos: undos.length };
      },
    },

    memories: {
      async add(row) {
        const [made] = await db
          .insert(aiMemories)
          .values(storable({ ...row, text: cut(row.text, MEMORY_MAX) }))
          .returning();
        return memoryRow(made!);
      },
      async list(guildId, scope, subjectId, { limit, audience }) {
        const rows = await db
          .select()
          .from(aiMemories)
          .where(and(memoriesOf(guildId, scope, subjectId), scope === "server" && audience ? eq(aiMemories.audience, audience) : undefined))
          .orderBy(desc(aiMemories.id))
          .limit(limit);
        return rows.map(memoryRow);
      },
      async remove(guildId, scope, subjectId, id) {
        const [row] = await db
          .delete(aiMemories)
          .where(and(idIs(aiMemories.id, id), memoriesOf(guildId, scope, subjectId)))
          .returning();
        return row ? memoryRow(row) : null;
      },
      async count(guildId, scope, subjectId) {
        return db.$count(aiMemories, memoriesOf(guildId, scope, subjectId));
      },
      async touch(guildId, ids) {
        const known = ids.filter(isRowId);
        if (!known.length) return;
        await db
          .update(aiMemories)
          .set({ lastUsedAt: now })
          .where(and(eq(aiMemories.guildId, guildId), inArray(aiMemories.id, known)));
      },
    },

    velocity: {
      async record({ guildId, requesterId, charges, actionId }) {
        const rows = charges.map(({ kind, established, fresh }) => ({ guildId, requesterId, kind, established, fresh, actionId }));
        if (rows.length) await db.insert(aiVelocity).values(rows);
      },
      async sum(guildId, requesterId, since) {
        const rows = await db
          .select({ kind: aiVelocity.kind, established: sum(aiVelocity.established).mapWith(Number), fresh: sum(aiVelocity.fresh).mapWith(Number) })
          .from(aiVelocity)
          .where(and(eq(aiVelocity.guildId, guildId), eq(aiVelocity.requesterId, requesterId), gte(aiVelocity.createdAt, onDatabaseClock(since))))
          .groupBy(aiVelocity.kind);
        return Object.fromEntries(rows.map(({ kind, established, fresh }) => [kind as VelocityKind, { established, fresh }]));
      },
    },

    holds: {
      async active(guildId, userId) {
        const [row] = await db
          .select()
          .from(aiHolds)
          .where(and(eq(aiHolds.guildId, guildId), eq(aiHolds.userId, userId), isNull(aiHolds.liftedAt)))
          .orderBy(asc(aiHolds.id))
          .limit(1);
        return row ? holdRow(row) : null;
      },
      async add(row) {
        const [made] = await db.insert(aiHolds).values(storable(row)).returning();
        return holdRow(made!);
      },
      async lift(guildId, id, by) {
        const rows = await db
          .update(aiHolds)
          .set({ liftedBy: by, liftedAt: now })
          .where(and(idIs(aiHolds.id, id), eq(aiHolds.guildId, guildId), isNull(aiHolds.liftedAt)))
          .returning({ id: aiHolds.id });
        return rows.length > 0;
      },
    },
  };
  return withAnswerLimit(store, opts.answerMs ?? ANSWER_MS, {
    // nobody else can claim a row while it is "running", so these are still the late claim's own
    "plans.claim": async ({ guildId, id }) => {
      await db
        .update(aiPlans)
        .set({ status: "pending", decidedBy: null, decidedAt: null })
        .where(and(planIs(guildId, id), eq(aiPlans.status, "running")));
    },
    "actions.claimUndo": ({ guildId, id }) => store.actions.finishUndo(guildId, id, false, "the database answered too late"),
  });
}
