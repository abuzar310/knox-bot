// An AgentStore in memory with the database store's rules: every read and claim is bound to a guild, claims are
// atomic (JavaScript runs them in one step), and all times come from one clock a test can move. Rows are copied in
// and out, so a caller can never change a stored row by keeping a reference. Tests only.
import { PRIVATE_TEXT_TOOLS } from "@knox/config";
import { agentCaps } from "../flags.js";
import type { ActionRow, AgentStore, HoldRow, MemoryRow, PlanRecord, TurnRow, VelocityCharge, VelocityKind } from "../types.js";

export type MemoryStoreOptions = {
  /** the store's clock (the database's, in the real store); default Date.now */
  now?: () => number;
  /** how long an Undo is offered when the plan doesn't say; default AI_UNDO_HOURS */
  undoHours?: number;
};

const HOUR_MS = 3_600_000;
/** what stays of a question whose words aren't kept */
const labelOf = (question: string): string => /^\[[a-z]+\] /.exec(question)?.[0] ?? "";
const INTERRUPTED = "interrupted by a restart";

export function createMemoryStore(opts: MemoryStoreOptions = {}): AgentStore {
  const now = () => (opts.now ?? Date.now)();
  const undoHours = () => opts.undoHours ?? agentCaps().undoHours;
  const copy = <T>(value: T): T => structuredClone(value);

  const turns = new Map<string, TurnRow>();
  const links = new Map<string, { guildId: string; turnId: string; channelId: string; messageId: string }>();
  const plans = new Map<string, PlanRecord>();
  const actions = new Map<number, ActionRow>();
  const memories = new Map<number, MemoryRow>();
  const holds = new Map<number, HoldRow>();
  const velocity: Array<{ guildId: string; requesterId: string; charges: VelocityCharge[]; at: number }> = [];
  let ids = 0;

  const utcDay = (at: number) => Math.floor(at / (24 * HOUR_MS));
  const today = (row: { createdAt: Date }) => utcDay(row.createdAt.getTime()) === utcDay(now());
  const turnOf = (guildId: string, id: string) => {
    const row = turns.get(id);
    return row?.guildId === guildId ? row : undefined;
  };
  const planOf = (guildId: string, id: string) => {
    const row = plans.get(id);
    return row?.guildId === guildId ? row : undefined;
  };
  const actionOf = (guildId: string, id: number) => {
    const row = actions.get(id);
    return row?.guildId === guildId ? row : undefined;
  };
  const live = (at: Date | null) => at !== null && at.getTime() > now();
  /** it did something, wholly or in part */
  const acted = (a: ActionRow) => a.status === "done" || a.status === "undo" || (a.status === "failed" && (a.undoState !== "none" || a.progressIds.length > 0));
  /** an undo that didn't happen can be tried again until it expires */
  const offerAgain = (row: ActionRow) => Object.assign(row, { undoState: live(row.undoExpiresAt) ? "available" : "expired", undoneBy: null, undoneAt: null });

  return {
    turns: {
      async start(row) {
        if (turns.has(row.id)) throw new Error(`turn ${row.id} already exists`);
        turns.set(row.id, { ...copy(row), createdAt: new Date(now()) });
      },
      async finish(id, guildId, patch) {
        const row = turnOf(guildId, id);
        if (!row) return;
        const parent = row.parentTurnId ? turnOf(guildId, row.parentTurnId) : undefined;
        const quiet = patch.tools?.some((tool) => PRIVATE_TEXT_TOOLS.has(tool)) || (parent?.answer === "" && parent.question === labelOf(parent.question));
        Object.assign(row, copy(patch), quiet ? { question: labelOf(row.question), answer: "" } : {});
      },
      async linkMessages(turnId, guildId, channelId, messageIds) {
        for (const messageId of messageIds) links.set(`${guildId}:${messageId}`, { guildId, turnId, channelId, messageId });
      },
      async byMessage(guildId, messageId) {
        const id = links.get(`${guildId}:${messageId}`)?.turnId;
        return copy((id && turnOf(guildId, id)) || null);
      },
      async get(guildId, id) {
        return copy(turnOf(guildId, id) ?? null);
      },
      async recent(guildId, { userId, mode, sinceMinutes, limit }) {
        const rows = [...turns.values()].filter((t) => t.guildId === guildId && t.userId === userId && t.mode === mode && t.status !== undefined && t.createdAt.getTime() >= now() - sinceMinutes * 60_000);
        return copy(rows.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime()).slice(0, limit));
      },
      async countToday(guildId, userId, mode) {
        const rows = [...turns.values()].filter((t) => t.guildId === guildId && t.userId === userId && t.mode === mode && today(t));
        return { turns: rows.length, searchTurns: rows.filter((t) => (t.webSearches ?? 0) > 0).length };
      },
      async guildToday(guildId) {
        const rows = [...turns.values()].filter((t) => t.guildId === guildId && today(t));
        return { costUsd: rows.reduce((sum, t) => sum + (t.costUsd ?? 0), 0), webSearches: rows.reduce((sum, t) => sum + (t.webSearches ?? 0), 0) };
      },
      async failInterrupted(before) {
        const rows = [...turns.values()].filter((t) => t.status === undefined && t.createdAt < before);
        // nobody knows what it had read by then
        for (const row of rows) Object.assign(row, { status: "failed", tainted: true, sensitive: true, question: labelOf(row.question), answer: "" });
        return rows.map(({ id, guildId, mode }) => {
          const posted = [...links.values()].filter((link) => link.guildId === guildId && link.turnId === id);
          return { id, guildId, mode, messages: posted.map(({ channelId, messageId }) => ({ channelId, messageId })) };
        });
      },
    },

    plans: {
      async create(plan) {
        if (plans.has(plan.id)) throw new Error(`plan ${plan.id} already exists`);
        const { ttlMinutes, notAfter, ...rest } = copy(plan);
        const at = now();
        const row: PlanRecord = {
          ...rest,
          status: "pending",
          cardChannelId: null,
          cardMessageId: null,
          decidedBy: null,
          decidedAt: null,
          results: [],
          createdAt: new Date(at),
          expiresAt: new Date(Math.min(at + ttlMinutes * 60_000, notAfter?.getTime() ?? Infinity)),
        };
        plans.set(row.id, row);
        return copy(row);
      },
      async setCard(id, guildId, channelId, messageId) {
        const row = planOf(guildId, id);
        if (row) Object.assign(row, { cardChannelId: channelId, cardMessageId: messageId });
      },
      async claim({ id, guildId, userId, cardMessageId }) {
        const row = planOf(guildId, id);
        if (!row || row.status !== "pending" || row.requesterId !== userId || row.cardMessageId !== cardMessageId || !live(row.expiresAt)) return null;
        Object.assign(row, { status: "running", decidedBy: userId, decidedAt: new Date(now()) });
        return copy(row);
      },
      async finish(id, guildId, status, results) {
        const row = planOf(guildId, id);
        if (row?.status === "running") Object.assign(row, { status, results: copy(results) });
      },
      async cancel(id, guildId, userId) {
        const row = planOf(guildId, id);
        if (!row || row.status !== "pending" || row.requesterId !== userId) return false;
        Object.assign(row, { status: "cancelled", decidedBy: userId, decidedAt: new Date(now()) });
        return true;
      },
      async get(guildId, id) {
        return copy(planOf(guildId, id) ?? null);
      },
      async recent(guildId, { requesterId, sinceMinutes, limit }) {
        const rows = [...plans.values()].filter((p) => p.guildId === guildId && p.requesterId === requesterId && p.createdAt.getTime() >= now() - sinceMinutes * 60_000);
        // two made in the same millisecond: the later one first
        rows.reverse().sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
        return copy(rows.slice(0, limit)).map((p) => (p.status === "pending" && !live(p.expiresAt) ? { ...p, status: "expired" as const } : p));
      },
      async expireDue() {
        const rows = [...plans.values()].filter((p) => p.status === "pending" && !live(p.expiresAt));
        for (const row of rows) row.status = "expired";
        return copy(rows);
      },
      async failInterrupted(before) {
        const rows = [...plans.values()].filter((p) => p.status === "running" && p.decidedAt !== null && p.decidedAt < before);
        for (const row of rows) {
          row.status = "failed";
          if (!row.results.length) row.results = [{ step: 0, ok: false, line: `❌ ${INTERRUPTED}`, actionId: null }];
        }
        return copy(rows);
      },
    },

    actions: {
      async record(row) {
        const id = ++ids;
        const undo = row.undo && row.status === "done" ? row.undo : null;
        const at = now();
        actions.set(id, {
          ...copy(row),
          undoesActionId: row.undoesActionId ?? null,
          id,
          undoState: undo ? "available" : "none",
          undoExpiresAt: undo ? new Date(at + (undo.ttlHours ?? undoHours()) * HOUR_MS) : null,
          undoneBy: null,
          undoneAt: null,
          undoNote: null,
          progressIds: [],
          snapshot: null,
          createdAt: new Date(at),
        });
        return id;
      },
      async finish(id, guildId, patch) {
        const row = actionOf(guildId, id);
        if (row?.status !== "running") return;
        Object.assign(row, copy(patch));
        // the reverse of an earlier action ends as "undo" when it worked
        if (patch.status === "done" && row.undoesActionId != null) row.status = "undo";
        if (patch.undo) Object.assign(row, { undoState: "available", undoExpiresAt: new Date(now() + (patch.undo.ttlHours ?? undoHours()) * HOUR_MS) });
      },
      async progress(id, guildId, doneIds) {
        const row = actionOf(guildId, id);
        // the list only grows: a late, shorter one is an earlier save
        if (row && doneIds.length > row.progressIds.length) row.progressIds = [...doneIds];
      },
      async get(guildId, id) {
        return copy(actionOf(guildId, id) ?? null);
      },
      async recent(guildId, f) {
        const since = f.sinceHours === undefined ? null : now() - f.sinceHours * HOUR_MS;
        return copy(
          [...actions.values()]
            .filter(
              (a) =>
                a.guildId === guildId &&
                (f.requesterId === undefined || a.requesterId === f.requesterId) &&
                (f.channelId === undefined || a.channelId === f.channelId) &&
                (f.planId === undefined || a.planId === f.planId) &&
                (f.turnId === undefined || a.turnId === f.turnId) &&
                (!f.undoable || (a.undoState === "available" && live(a.undoExpiresAt))) &&
                (since === null || a.createdAt.getTime() >= since),
            )
            .sort((a, b) => b.id - a.id)
            .slice(0, f.limit),
        );
      },
      async newerTouching(guildId, afterId, wanted) {
        const set = new Set(wanted);
        const rows = [...actions.values()].filter((a) => a.guildId === guildId && a.id > afterId && a.undoesActionId !== afterId && acted(a) && [...a.targetIds, ...a.progressIds].some((id) => set.has(id)));
        return copy(rows.sort((a, b) => b.id - a.id)[0] ?? null);
      },
      async creatorOf(guildId, createdId) {
        const rows = [...actions.values()].filter((a) => a.guildId === guildId && a.status === "done" && a.createdIds.includes(createdId));
        return copy(rows.sort((a, b) => b.id - a.id)[0] ?? null);
      },
      async claimUndo(guildId, id, by) {
        const row = actionOf(guildId, id);
        if (!row || row.undoState !== "available" || !live(row.undoExpiresAt)) return null;
        Object.assign(row, { undoState: "running", undoneBy: by, undoneAt: new Date(now()) });
        return copy(row);
      },
      async finishUndo(guildId, id, ok, note) {
        const row = actionOf(guildId, id);
        if (row?.undoState !== "running") return;
        if (ok) Object.assign(row, { undoState: "done", undoneAt: new Date(now()) });
        else offerAgain(row);
        row.undoNote = note;
      },
      async failInterrupted(before) {
        const running = [...actions.values()].filter((a) => a.status === "running" && a.createdAt < before);
        for (const row of running) Object.assign(row, { status: "failed", error: INTERRUPTED });
        const undos = [...actions.values()].filter((a) => a.undoState === "running" && (a.undoneAt === null || a.undoneAt < before));
        for (const row of undos) {
          // its reverse had finished: only this row's own end is missing
          if ([...actions.values()].some((back) => back.guildId === row.guildId && back.undoesActionId === row.id && back.status === "undo")) row.undoState = "done";
          else offerAgain(row);
        }
        return { actions: running.length, undos: undos.length };
      },
    },

    memories: {
      async add(row) {
        const made: MemoryRow = { ...copy(row), id: ++ids, createdAt: new Date(now()), lastUsedAt: null };
        memories.set(made.id, made);
        return copy(made);
      },
      async list(guildId, scope, subjectId, { limit, audience }) {
        const rows = [...memories.values()].filter((m) => m.guildId === guildId && m.scope === scope && m.subjectId === subjectId && (scope === "self" || !audience || m.audience === audience));
        return copy(rows.sort((a, b) => b.id - a.id).slice(0, limit));
      },
      async remove(guildId, scope, subjectId, id) {
        const row = memories.get(id);
        if (!row || row.guildId !== guildId || row.scope !== scope || row.subjectId !== subjectId) return null;
        memories.delete(id);
        return copy(row);
      },
      async count(guildId, scope, subjectId) {
        return [...memories.values()].filter((m) => m.guildId === guildId && m.scope === scope && m.subjectId === subjectId).length;
      },
      async touch(guildId, wanted) {
        for (const id of wanted) {
          const row = memories.get(id);
          if (row?.guildId === guildId) row.lastUsedAt = new Date(now());
        }
      },
    },

    velocity: {
      async record({ guildId, requesterId, charges }) {
        velocity.push({ guildId, requesterId, charges: copy([...charges]), at: now() });
      },
      async sum(guildId, requesterId, since) {
        const sums: Partial<Record<VelocityKind, { established: number; fresh: number }>> = {};
        // `since` is on the caller's clock: the same distance back on this one
        const from = now() - (Date.now() - since.getTime());
        for (const row of velocity) {
          if (row.guildId !== guildId || row.requesterId !== requesterId || row.at < from) continue;
          for (const charge of row.charges) {
            const entry = (sums[charge.kind] ??= { established: 0, fresh: 0 });
            entry.established += charge.established;
            entry.fresh += charge.fresh;
          }
        }
        return sums;
      },
    },

    holds: {
      async active(guildId, userId) {
        return copy([...holds.values()].find((h) => h.guildId === guildId && h.userId === userId && h.liftedAt === null) ?? null);
      },
      async add(row) {
        const made: HoldRow = { ...copy(row), id: ++ids, createdAt: new Date(now()), liftedBy: null, liftedAt: null };
        holds.set(made.id, made);
        return copy(made);
      },
      async lift(guildId, id, by) {
        const row = holds.get(id);
        if (!row || row.guildId !== guildId || row.liftedAt !== null) return false;
        Object.assign(row, { liftedBy: by, liftedAt: new Date(now()) });
        return true;
      },
    },
  };
}
