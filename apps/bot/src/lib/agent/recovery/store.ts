// What bringing things back needs of the database (design-wave2.md §7.7): the records of deletes, pictures, backups and
// which new id stands for an old one. AgentStore stays as it is; this small store beside it is set when ZARU's AI
// starts. Until then, and with AI_AGENT=off, recoveryStore() is null. This file loads nothing heavy.
import { ToolRefusal } from "../errors.js";
import type { ActionRow } from "../types.js";
import type { ShapeKind } from "./shapes.js";

export type BackupKind = "daily" | "manual" | "before_restore";

/** a backup without its content */
export type BackupRow = {
  id: number;
  guildId: string;
  kind: BackupKind;
  /** null for the daily one */
  createdBy: string | null;
  note: string | null;
  counts: Record<string, number>;
  hash: string;
  size: number;
  blobIds: string[];
  keepUntil: Date | null;
  createdAt: Date;
};
/** `data` is packed by capture.ts */
export type NewBackup = Pick<BackupRow, "guildId" | "kind" | "createdBy" | "note" | "counts" | "hash" | "blobIds"> & { data: Buffer };

export type Forward = { kind: ShapeKind; oldId: string; newId: string };

/** how many of each kind a server keeps. They also go by age (retention.ts); nothing goes before its keepUntil */
export const BACKUPS_KEPT: Record<BackupKind, number> = { daily: 7, manual: 10, before_restore: 5 };
/** a restore's Undo lasts 24 hours and reads the copy made before it */
export const BEFORE_RESTORE_MS = 48 * 3_600_000;
export const BLOBS_MAX = 64 * 1024 * 1024;
/** old → new → newer: more hops than this is a circle */
export const HOPS_MAX = 10;

export interface RecoveryStore {
  /** ledger rows that worked and still hold a record, of a delete or of what a restore left out, newest first */
  deletes(guildId: string, opts: { sinceDays: number; limit: number }): Promise<ActionRow[]>;
  blobs: {
    /** the id is the SHA-256 of the bytes. Storing the same picture again only renews its time */
    put(guildId: string, bytes: Buffer, mime: string): Promise<{ id: string; size: number } | "full">;
    get(guildId: string, id: string): Promise<{ bytes: Buffer; mime: string } | null>;
  };
  forwards: {
    /** what stands for each id now; the id itself when nothing is recorded */
    current(guildId: string, ids: readonly string[]): Promise<Map<string, string>>;
    /** one row per old id: the same thing can be brought back, undone and brought back again */
    add(guildId: string, rows: ReadonlyArray<Forward & { actionId: number | null }>): Promise<void>;
    /** every earlier id that leads to this one, itself included: settings may still hold any of them */
    chain(guildId: string, id: string): Promise<string[]>;
    /** what one action made */
    madeBy(guildId: string, actionId: number): Promise<Forward[]>;
    /** after an Undo deleted the new thing */
    remove(guildId: string, newIds: readonly string[]): Promise<void>;
  };
  backups: {
    /** also drops what is over BACKUPS_KEPT, oldest first */
    add(row: NewBackup): Promise<BackupRow>;
    /** newest first */
    list(guildId: string): Promise<BackupRow[]>;
    get(guildId: string, id: number): Promise<{ row: BackupRow; data: Buffer } | null>;
    newest(guildId: string, kind?: BackupKind): Promise<BackupRow | null>;
    pin(guildId: string, id: number, days: number): Promise<void>;
  };
  /** takes a person out of every backup and every record of a delete; how many it changed */
  forgetMember(guildId: string, userId: string): Promise<number>;
}

let current: RecoveryStore | null = null;
export const recoveryStore = (): RecoveryStore | null => current;
export function setRecoveryStore(store: RecoveryStore | null): void {
  current = store;
}

/** for tools: the store, or a refusal */
export function needStore(): RecoveryStore {
  if (!current) throw new ToolRefusal("unsupported", "I can't reach my records of deleted things right now; try again in a minute.");
  return current;
}

/** the ids over the limit of their kind, oldest first; `rows` newest first */
export function overLimit(rows: readonly Pick<BackupRow, "id" | "kind" | "createdAt" | "keepUntil">[], kind: BackupKind, now: number): number[] {
  return rows
    .filter((row) => row.kind === kind)
    .slice(BACKUPS_KEPT[kind])
    .filter((row) => (row.keepUntil?.getTime() ?? 0) <= now && (kind !== "before_restore" || now - row.createdAt.getTime() > BEFORE_RESTORE_MS))
    .map((row) => row.id);
}

/** follows old → new through these rows */
export function follow(links: ReadonlyMap<string, string>, id: string): string {
  let at = id;
  for (let hop = 0; hop < HOPS_MAX; hop++) {
    const next = links.get(at);
    if (next === undefined || next === id) return at;
    at = next;
  }
  return at;
}
