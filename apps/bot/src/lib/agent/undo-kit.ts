// Undo helpers (design.md §2.0 "Undo kinds"). An Undo restores only what is still the way ZARU left it: a field
// whose live value changed since is skipped and named, an overwrite someone edited since is left alone, and a newer
// AI action or mod case on the same target refuses the whole undo ("changed since").
import { OverwriteType, PermissionFlagsBits, type NonThreadGuildBasedChannel, type PermissionOverwriteOptions } from "discord.js";
import { and, eq, gt, inArray } from "drizzle-orm";
import { modCases } from "@knox/db";
import { ToolRefusal } from "./errors.js";
import type { ActionRow, JsonObject, JsonValue, TargetRef, ToolContext, UndoPlan } from "./types.js";

export type FieldUndoData = { target: TargetRef; before: JsonObject; after: JsonObject };

/** deep equality for JSON values; a key holding undefined counts as missing */
export function sameJson(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => sameJson(v, b[i]));
  }
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  const ka = Object.keys(a).filter((k) => (a as Record<string, unknown>)[k] !== undefined);
  const kb = Object.keys(b).filter((k) => (b as Record<string, unknown>)[k] !== undefined);
  return ka.length === kb.length && ka.every((k) => Object.prototype.hasOwnProperty.call(b, k) && sameJson((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
}

export function fieldUndo(tool: string, target: TargetRef, before: JsonObject, after: JsonObject, summary: string): UndoPlan {
  const data: FieldUndoData = { target: { ...target }, before: { ...before }, after: { ...after } };
  return { tool, data: data as unknown as JsonValue, summary, fidelity: "full" };
}

/** the fields still the way ZARU set them go back to their before-values; the rest were changed by someone since and are skipped */
export function driftFields(current: JsonObject, data: FieldUndoData): { restore: JsonObject; skipped: string[] } {
  const restore: JsonObject = {};
  const skipped: string[] = [];
  for (const key of Object.keys(data.before)) {
    if (sameJson(current[key] ?? null, data.after[key] ?? null)) restore[key] = data.before[key] ?? null;
    else skipped.push(key);
  }
  return { restore, skipped };
}

// ───────────────────────────────────────────────────────────── overwrites

export type OverwriteSnapshot = { id: string; type: "role" | "member"; allow: string; deny: string } | { id: string; type: "role" | "member"; absent: true };

/**
 * The touched overwrite entries of a channel, as ZARU's own list has them: allow/deny as decimal strings, or absent.
 * Right after a write that list may not have the change yet, so fetch the channel again before taking an "after"
 */
export function snapshotOverwrites(channel: NonThreadGuildBasedChannel, ids?: readonly string[]): OverwriteSnapshot[] {
  const cache = channel.permissionOverwrites.cache;
  const wanted = ids ? [...new Set(ids)] : [...cache.keys()];
  return wanted.map((id) => {
    const ow = cache.get(id);
    if (!ow) return { id, type: channel.guild.roles.cache.has(id) ? "role" : "member", absent: true } as const;
    return { id, type: ow.type === OverwriteType.Member ? "member" : "role", allow: ow.allow.bitfield.toString(), deny: ow.deny.bitfield.toString() } as const;
  });
}

function sameOverwrite(a: OverwriteSnapshot | undefined, b: OverwriteSnapshot | undefined): boolean {
  if (!a || !b) return !a && !b;
  if ("absent" in a || "absent" in b) return "absent" in a && "absent" in b;
  return a.allow === b.allow && a.deny === b.deny;
}

const viewIn = (o: OverwriteSnapshot | undefined): number => {
  if (!o || "absent" in o) return 0;
  return (BigInt(o.allow) & PermissionFlagsBits.ViewChannel ? 1 : 0) - (BigInt(o.deny) & PermissionFlagsBits.ViewChannel ? 1 : 0);
};

/**
 * The order in which ZARU keeps seeing the channel for as long as it can, because Discord takes no change to a channel
 * ZARU can't see: what lets ZARU see it goes first (its own entry before its roles'), what hides it from ZARU goes last
 */
function keepingSight(channel: NonThreadGuildBasedChannel, entries: readonly OverwriteSnapshot[], now: ReadonlyMap<string, OverwriteSnapshot>): OverwriteSnapshot[] {
  const me = channel.guild.members.me;
  const place = (entry: OverwriteSnapshot): number => {
    if (!me || (entry.id !== me.id && !me.roles.cache.has(entry.id))) return 0;
    return Math.sign(viewIn(entry) - viewIn(now.get(entry.id))) * (entry.id === me.id ? -2 : -1);
  };
  return [...entries].sort((a, b) => place(a) - place(b));
}

/**
 * Puts back `before` for each entry whose live state still equals `after` (what ZARU set); entries someone changed
 * since are skipped and returned, unless they are back at `before` already. Only the touched entries are written. The
 * live state is asked from Discord, not read from ZARU's own list.
 */
export async function restoreOverwrites(
  place: NonThreadGuildBasedChannel,
  before: readonly OverwriteSnapshot[],
  after: readonly OverwriteSnapshot[],
  reason: string,
): Promise<{ restored: number; skipped: string[] }> {
  const channel = ((await place.guild.channels.fetch(place.id, { force: true })) ?? place) as NonThreadGuildBasedChannel;
  const now = new Map(snapshotOverwrites(channel, before.map((b) => b.id)).map((s) => [s.id, s]));
  const expected = new Map(after.map((s) => [s.id, s]));
  let restored = 0;
  const skipped: string[] = [];
  for (const entry of keepingSight(channel, before, now)) {
    const live = now.get(entry.id);
    if (sameOverwrite(live, entry)) continue;
    if (!sameOverwrite(live, expected.get(entry.id))) {
      skipped.push(entry.id);
      continue;
    }
    if ("absent" in entry) {
      await channel.permissionOverwrites.delete(entry.id, reason);
    } else {
      const type = entry.type === "member" ? OverwriteType.Member : OverwriteType.Role;
      // create() replaces the whole entry. The recorded numbers go in as they are, so a permission discord.js has no name for yet comes back too
      const options = { [entry.allow]: true, [entry.deny]: false } as PermissionOverwriteOptions;
      await channel.permissionOverwrites.create(entry.id, options, { reason, type });
    }
    restored++;
  }
  return { restored, skipped };
}

// ───────────────────────────────────────────────────────────── newer actions

/** a case a step itself made (a timeout's own case) comes right after its ledger row, in its requester's name; any other is someone else's */
const OWN_CASE_WINDOW_MS = 60_000;
const SCAN_LIMIT = 500;

function touches(row: ActionRow, ids: ReadonlySet<string>): boolean {
  return row.targetIds.some((id) => ids.has(id)) || row.progressIds.some((id) => ids.has(id));
}

/** it changed something, wholly or in part: done, an undo, or failed with an Undo kept or with progress */
const acted = (row: ActionRow): boolean => row.status === "done" || row.status === "undo" || (row.status === "failed" && (row.undoState !== "none" || row.progressIds.length > 0));

function madeBy(row: { requesterId: string; createdAt: Date }, c: { moderatorId: string; createdAt: Date }): boolean {
  const after = c.createdAt.getTime() - row.createdAt.getTime();
  return c.moderatorId === row.requesterId && after >= 0 && after < OWN_CASE_WINDOW_MS;
}

type Since = { id: number; createdAt: Date };
type LaterCase = { caseNumber: number; moderatorId: string; targetId: string; createdAt: Date; guildId: string };

const cantCheck = () => new ToolRefusal("drift", "I can't check whether someone changed it since, so I won't undo it right now; try again in a minute.");

/** the ZARU actions and mod cases that reached any of these ids after the action and still count; each is read once, when asked for */
function changesSince(ctx: ToolContext, action: Since, wanted: readonly string[], ownCases: ReadonlySet<number> = new Set()) {
  const idSet = new Set(wanted);
  const guildId = ctx.guild.id;
  const { actions } = ctx.store;

  const newest = async (): Promise<ActionRow | null> => {
    try {
      return await actions.newerTouching(guildId, action.id, [...wanted]);
    } catch {
      throw cantCheck();
    }
  };

  let read: Promise<{ rows: ActionRow[]; undone: ReadonlySet<number> }> | null = null;
  /** every newer row that changed one of the ids */
  const newer = () =>
    (read ??= (async () => {
      let rows: ActionRow[];
      try {
        rows = await actions.recent(guildId, { limit: SCAN_LIMIT });
      } catch {
        throw cantCheck();
      }
      // newest first: the scan is whole once it is back at the action itself, or out of rows
      if (rows.length >= SCAN_LIMIT && rows.at(-1)!.id > action.id) throw cantCheck();
      return {
        rows: rows.filter((r) => r.id > action.id && acted(r) && touches(r, idSet)),
        undone: new Set(rows.filter((r) => r.undoState === "done").map((r) => r.id)),
      };
    })());

  /**
   * The newer rows that count. Not a newer step that was itself undone, nor the undo row that undid it, which is what
   * undoing a plan in reverse order relies on; nor an earlier go at undoing this very action
   */
  const real = async (): Promise<ActionRow[]> => {
    const { rows, undone } = await newer();
    return rows.filter((r) => !(r.undoState === "done" || r.undoesActionId === action.id || (r.undoesActionId != null && undone.has(r.undoesActionId) && r.undoesActionId > action.id)));
  };

  /** the later cases that count. Not the action's own case, nor one made by a newer step or undo on the same member */
  const cases = async (): Promise<LaterCase[]> => {
    let original: ActionRow | null;
    let found: LaterCase[];
    try {
      original = await actions.get(guildId, action.id);
      found = await ctx.client.db
        .select({ caseNumber: modCases.caseNumber, moderatorId: modCases.moderatorId, targetId: modCases.targetId, createdAt: modCases.createdAt, guildId: modCases.guildId })
        .from(modCases)
        .where(and(eq(modCases.guildId, guildId), inArray(modCases.targetId, [...wanted]), gt(modCases.createdAt, action.createdAt)));
    } catch {
      throw cantCheck();
    }
    const later = found.filter(
      (c) =>
        c.guildId === guildId &&
        idSet.has(c.targetId) &&
        !ownCases.has(c.caseNumber) &&
        c.createdAt.getTime() > action.createdAt.getTime() &&
        !(original && madeBy({ requesterId: original.requesterId, createdAt: action.createdAt }, c)),
    );
    if (!later.length) return [];
    const others = await newer().then(({ rows }) => rows, () => []);
    return later.filter((c) => !others.some((row) => madeBy(row, c) && touches(row, new Set([c.targetId]))));
  };

  return { newest, real, cases };
}

/** refuses with "drift" when a newer ai_action or mod case touched any of these ids after the action */
export async function requireNoNewerAction(ctx: ToolContext, action: Since, ids: readonly string[]): Promise<void> {
  const wanted = [...new Set(ids.filter(Boolean))];
  if (!wanted.length) return;
  const since = changesSince(ctx, action, wanted);
  const changedBy = (row: ActionRow) => new ToolRefusal("drift", `Changed since: a newer ZARU action (#${row.id}) touched it.`);
  const newest = await since.newest();
  if (newest) {
    if (newest.undoState !== "done" && !(newest.undoesActionId != null && newest.undoesActionId > action.id)) throw changedBy(newest);
    const [row] = await since.real();
    if (row) throw changedBy(row);
  }
  const [later] = await since.cases();
  if (later) throw new ToolRefusal("drift", `Changed since: case #${later.caseNumber} acted on it after ZARU did.`);
}

/**
 * Which of these ids a newer ai_action or mod case touched after the action: the rule of requireNoNewerAction for each
 * one, read once for all of them, so the Undo of a mass step can leave those out and still do the rest. Refuses with
 * "drift" when it can't be checked. `ownCases`: the numbers of the cases the action wrote itself, however long it took
 */
export async function changedSince(ctx: ToolContext, action: Since, ids: readonly string[], ownCases?: readonly number[]): Promise<ReadonlySet<string>> {
  const wanted = [...new Set(ids.filter(Boolean))];
  const changed = new Set<string>();
  if (!wanted.length) return changed;
  const idSet = new Set(wanted);
  const since = changesSince(ctx, action, wanted, new Set(ownCases));
  if (await since.newest()) {
    for (const row of await since.real()) for (const id of [...row.targetIds, ...row.progressIds]) if (idSet.has(id)) changed.add(id);
  }
  for (const { targetId } of await since.cases()) changed.add(targetId);
  return changed;
}
