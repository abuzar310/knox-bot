// Undo helpers (design.md §2.0 "Undo kinds"). An Undo restores only what is still the way ZARU left it: a field
// whose live value changed since is skipped and named, an overwrite someone edited since is left alone, and a newer
// AI action or mod case on the same target refuses the whole undo ("changed since").
import { OverwriteType, PermissionFlagsBits, type NonThreadGuildBasedChannel } from "discord.js";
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

/** the touched overwrite entries of a channel: allow/deny as decimal strings, or absent */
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

/**
 * Puts back `before` for each entry whose live state still equals `after` (what ZARU set); entries someone changed
 * since are skipped and returned. Only the touched entries are written.
 */
export async function restoreOverwrites(
  channel: NonThreadGuildBasedChannel,
  before: readonly OverwriteSnapshot[],
  after: readonly OverwriteSnapshot[],
  reason: string,
): Promise<{ restored: number; skipped: string[] }> {
  const now = new Map(snapshotOverwrites(channel, before.map((b) => b.id)).map((s) => [s.id, s]));
  const expected = new Map(after.map((s) => [s.id, s]));
  let restored = 0;
  const skipped: string[] = [];
  for (const entry of before) {
    const live = now.get(entry.id);
    if (!sameOverwrite(live, expected.get(entry.id))) {
      skipped.push(entry.id);
      continue;
    }
    if (sameOverwrite(live, entry)) continue;
    if ("absent" in entry) {
      await channel.permissionOverwrites.delete(entry.id, reason);
    } else {
      const type = entry.type === "member" ? OverwriteType.Member : OverwriteType.Role;
      const options = Object.fromEntries([
        ...bitNames(BigInt(entry.allow)).map((name) => [name, true]),
        ...bitNames(BigInt(entry.deny)).map((name) => [name, false]),
      ]);
      // create() replaces the whole entry: exactly the recorded allow and deny, nothing merged
      await channel.permissionOverwrites.create(entry.id, options, { reason, type });
    }
    restored++;
  }
  return { restored, skipped };
}

function bitNames(bits: bigint): string[] {
  return Object.entries(PermissionFlagsBits)
    .filter(([name, bit]) => name !== "ManageEmojisAndStickers" && (bits & bit) === bit)
    .map(([name]) => name);
}

// ───────────────────────────────────────────────────────────── newer actions

/** cases the action itself made (a timeout's own case) come right after its ledger row; anything later is someone else's */
const OWN_CASE_WINDOW_MS = 60_000;
const SCAN_LIMIT = 500;

function touches(row: ActionRow, ids: ReadonlySet<string>): boolean {
  return row.targetIds.some((id) => ids.has(id));
}

/** refuses with "drift" when a newer ai_action or mod case touched any of these ids after the action */
export async function requireNoNewerAction(ctx: ToolContext, action: { id: number; createdAt: Date }, ids: readonly string[]): Promise<void> {
  const wanted = [...new Set(ids.filter(Boolean))];
  if (!wanted.length) return;
  const idSet = new Set(wanted);
  const guildId = ctx.guild.id;
  const cantCheck = () => new ToolRefusal("drift", "I can't check whether someone changed it since, so I won't undo it right now; try again in a minute.");

  let original: ActionRow | null;
  let newest: ActionRow | null;
  try {
    original = await ctx.store.actions.get(guildId, action.id);
    newest = await ctx.store.actions.newerTouching(guildId, action.id, wanted);
  } catch {
    throw cantCheck();
  }
  if (newest) {
    // a newer step that was itself undone (and the undo row that undid it) left things as this action set them,
    // which is what undoing a plan in reverse order relies on; anything else is a real change since
    const ignorable = (row: ActionRow) => row.undoState === "done" || (row.undoesActionId != null && row.undoesActionId > action.id);
    if (!ignorable(newest)) throw new ToolRefusal("drift", `Changed since: a newer ZARU action (#${newest.id}) touched it.`);
    const hours = Math.ceil((Date.now() - action.createdAt.getTime()) / 3_600_000) + 1;
    let rows: ActionRow[];
    try {
      rows = await ctx.store.actions.recent(guildId, { sinceHours: hours, limit: SCAN_LIMIT });
    } catch {
      throw cantCheck();
    }
    if (rows.length >= SCAN_LIMIT) throw cantCheck();
    const undone = new Set(rows.filter((r) => r.undoState === "done").map((r) => r.id));
    for (const row of rows) {
      if (row.id <= action.id || (row.status !== "done" && row.status !== "undo") || !touches(row, idSet)) continue;
      if (row.undoState === "done") continue;
      if (row.undoesActionId != null && row.undoesActionId > action.id && undone.has(row.undoesActionId)) continue;
      throw new ToolRefusal("drift", `Changed since: a newer ZARU action (#${row.id}) touched it.`);
    }
  }

  let cases: Array<{ caseNumber: number; moderatorId: string; targetId: string; createdAt: Date; guildId: string }>;
  try {
    cases = await ctx.client.db
      .select({ caseNumber: modCases.caseNumber, moderatorId: modCases.moderatorId, targetId: modCases.targetId, createdAt: modCases.createdAt, guildId: modCases.guildId })
      .from(modCases)
      .where(and(eq(modCases.guildId, guildId), inArray(modCases.targetId, wanted), gt(modCases.createdAt, action.createdAt)));
  } catch {
    throw cantCheck();
  }
  const requester = original?.requesterId ?? null;
  for (const c of cases) {
    if (c.guildId !== guildId || !idSet.has(c.targetId) || c.createdAt.getTime() <= action.createdAt.getTime()) continue;
    const ownCase = requester !== null && c.moderatorId === requester && c.createdAt.getTime() - action.createdAt.getTime() < OWN_CASE_WINDOW_MS;
    if (ownCase) continue;
    throw new ToolRefusal("drift", `Changed since: case #${c.caseNumber} acted on it after ZARU did.`);
  }
}
