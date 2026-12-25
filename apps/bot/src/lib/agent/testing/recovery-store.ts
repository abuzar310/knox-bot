// A RecoveryStore in memory with the database store's rules (the records of deletes are the rows of an AgentStore; rows
// are copied in and out), and the world the recovery tools run in. Tests only.
import { createHash } from "node:crypto";
import type { GuildMember } from "discord.js";
import { aiPolicies } from "@knox/db";
import { forgetGovernance, loadGovernance } from "../governance/policy-cache.js";
import { backupWithout, hashOf, packed, recordWithout, unpacked } from "../recovery/capture.js";
import { forgetRefusedBlocks } from "../recovery/rebuild.js";
import { BACKUPS_KEPT, BLOBS_MAX, follow, overLimit, setRecoveryStore, type BackupRow, type Forward, type RecoveryStore } from "../recovery/store.js";
import { createRegistry } from "../registry.js";
import { setAgentRuntime } from "../runtime.js";
import { executeStep, prepareCall, prepareUndoStep } from "../step.js";
import { CONTENT_TOOLS } from "../tools/content/index.js";
import { MEMBER_TOOLS } from "../tools/members/index.js";
import { preparedProblems, toolWorld, type ToolWorld } from "../tools/members/testing/world.js";
import { RECOVERY_TOOLS } from "../tools/recovery/index.js";
import type { ActionRow, AgentStore, AnyAgentTool, JsonValue, Prepared } from "../types.js";
import { baseFor, contextFor, type ContextOptions } from "./fakes.js";

export type MemoryRecovery = RecoveryStore & {
  /** a delete recorded by an older version, or one the test makes up */
  record(row: Partial<ActionRow> & Pick<ActionRow, "guildId" | "snapshot">): ActionRow;
};

const DAY_MS = 86_400_000;

export function createMemoryRecovery(opts: { actions?: Pick<AgentStore["actions"], "recent">; now?: () => number; blobsMax?: number } = {}): MemoryRecovery {
  const now = () => (opts.now ?? Date.now)();
  const copy = <T>(value: T): T => structuredClone(value);
  const records: ActionRow[] = [];
  /** snapshots that "Delete my data" changed; the AgentStore's own rows are copies */
  const cleaned = new Map<number, JsonValue>();
  const blobs = new Map<string, { bytes: Buffer; mime: string }>();
  const forwards = new Map<string, Map<string, Forward & { actionId: number | null }>>();
  const backups: Array<{ row: BackupRow; data: Buffer }> = [];
  let ids = 0;
  const linksOf = (guildId: string) => forwards.get(guildId) ?? new Map<string, Forward & { actionId: number | null }>();
  const mine = (guildId: string) => backups.filter((one) => one.row.guildId === guildId).sort((a, b) => b.row.id - a.row.id);

  const deletes = async (guildId: string, { sinceDays, limit }: { sinceDays: number; limit: number }): Promise<ActionRow[]> => {
    const stored = (await opts.actions?.recent(guildId, { limit: 1_000, sinceHours: sinceDays * 24 })) ?? [];
    return [...stored, ...copy(records.filter((row) => row.guildId === guildId && row.createdAt.getTime() > now() - sinceDays * DAY_MS))]
      .filter((row) => row.status === "done" && row.snapshot !== null)
      .map((row) => ({ ...row, snapshot: copy(cleaned.get(row.id) ?? row.snapshot) }))
      .sort((a, b) => b.id - a.id)
      .slice(0, limit);
  };

  return {
    record(row) {
      const made = { id: 900_000 + records.length, status: "done", tool: "delete_channel", requesterId: "0", channelId: "0", turnId: null, planId: null, step: 1, targetIds: [], createdIds: [], progressIds: [], undo: null, undoState: "none", summary: "", createdAt: new Date(now()), ...copy(row) } as unknown as ActionRow;
      records.push(made);
      return copy(made);
    },
    deletes,
    blobs: {
      async put(guildId, bytes, mime) {
        const id = createHash("sha256").update(bytes).digest("hex");
        const key = `${guildId}:${id}`;
        const have = [...blobs].filter(([at]) => at.startsWith(`${guildId}:`)).reduce((all, [, one]) => all + one.bytes.length, 0);
        if (!blobs.has(key) && have + bytes.length > (opts.blobsMax ?? BLOBS_MAX)) return "full";
        if (!blobs.has(key)) blobs.set(key, { bytes: Buffer.from(bytes), mime });
        return { id, size: bytes.length };
      },
      get: async (guildId, id) => {
        const found = blobs.get(`${guildId}:${id}`);
        return found ? { bytes: Buffer.from(found.bytes), mime: found.mime } : null;
      },
    },
    forwards: {
      current: async (guildId, asked) => {
        const links = new Map([...linksOf(guildId)].map(([oldId, one]) => [oldId, one.newId]));
        return new Map(asked.map((id) => [id, follow(links, id)]));
      },
      async add(guildId, rows) {
        const links = linksOf(guildId);
        for (const row of rows) if (row.oldId !== row.newId) links.set(row.oldId, copy(row));
        forwards.set(guildId, links);
      },
      async chain(guildId, id) {
        const found = [id];
        for (const at of found) for (const one of linksOf(guildId).values()) if (one.newId === at && !found.includes(one.oldId)) found.push(one.oldId);
        return found;
      },
      madeBy: async (guildId, actionId) => [...linksOf(guildId).values()].filter((one) => one.actionId === actionId).map(({ kind, oldId, newId }) => ({ kind, oldId, newId })),
      async remove(guildId, newIds) {
        for (const [oldId, one] of [...linksOf(guildId)]) if (newIds.includes(one.newId)) linksOf(guildId).delete(oldId);
      },
    },
    backups: {
      async add({ data, ...row }) {
        const made: BackupRow = { ...copy(row), id: ++ids, size: data.length, keepUntil: null, createdAt: new Date(now()) };
        backups.push({ row: made, data: Buffer.from(data) });
        const all = mine(row.guildId).map((one) => one.row);
        if (all.filter((one) => one.kind === row.kind).length > BACKUPS_KEPT[row.kind]) {
          const gone = overLimit(all, row.kind, now());
          for (const id of gone) backups.splice(backups.findIndex((one) => one.row.id === id), 1);
        }
        return copy(made);
      },
      list: async (guildId) => copy(mine(guildId).map((one) => one.row)),
      async get(guildId, id) {
        const found = mine(guildId).find((one) => one.row.id === id);
        return found ? { row: copy(found.row), data: Buffer.from(found.data) } : null;
      },
      newest: async (guildId, kind) => copy(mine(guildId).find((one) => !kind || one.row.kind === kind)?.row ?? null),
      async pin(guildId, id, days) {
        const row = mine(guildId).find((one) => one.row.id === id)?.row;
        if (row) row.keepUntil = new Date(Math.max(row.keepUntil?.getTime() ?? 0, now() + days * DAY_MS));
      },
    },
    async forgetMember(guildId, userId) {
      let n = 0;
      for (const one of mine(guildId)) {
        const next = backupWithout(await unpacked(one.data), userId);
        if (!next && one.row.createdBy !== userId) continue;
        if (next) {
          one.data = await packed(next);
          Object.assign(one.row, { hash: hashOf(next), size: one.data.length });
        }
        if (one.row.createdBy === userId) Object.assign(one.row, { createdBy: null, note: null });
        n++;
      }
      for (const row of await deletes(guildId, { sinceDays: 36_500, limit: 100_000 })) {
        const next = recordWithout(row.snapshot, userId);
        if (!next) continue;
        cleaned.set(row.id, next as JsonValue);
        n++;
      }
      return n;
    },
  };
}

const TOOLS: readonly AnyAgentTool[] = [...MEMBER_TOOLS, ...CONTENT_TOOLS, ...RECOVERY_TOOLS];

export type RecoveryWorld = ToolWorld & {
  recovery: MemoryRecovery;
  /** the server's settings for ZARU's AI, as /ai saves them */
  aiSettings(policy: object): Promise<void>;
};

/** the member tools' world with the recovery tools and an emoji's delete in it, and the records of deletes */
export function recoveryWorld(opts: { mfa?: boolean } = {}): RecoveryWorld {
  const w = toolWorld(opts);
  const recovery = createMemoryRecovery({ actions: w.store.actions });
  setRecoveryStore(recovery);
  forgetRefusedBlocks();
  setAgentRuntime({ registry: createRegistry(TOOLS, { env: {} }), store: w.store });
  // a record the test made up is a row of the ledger like any other, and one that "Delete my data" changed stays changed
  const get = w.store.actions.get.bind(w.store.actions);
  w.store.actions.get = async (guildId, id) => (await recovery.deletes(guildId, { sinceDays: 36_500, limit: 100_000 })).find((row) => row.id === id) ?? get(guildId, id);
  const say = async (name: string, input: JsonValue, asker: GuildMember, o: ContextOptions) => {
    const tool = TOOLS.find((one) => one.name === name);
    if (!tool) throw new Error(`no tool ${name}`);
    const ctx = await contextFor(w, asker, o);
    return { tool, ctx, call: await prepareCall(tool, input, ctx) };
  };
  const sound = (tool: AnyAgentTool, prepared: Prepared): void => {
    if (tool.risk === "read") return;
    // the limits count channels, roles and people, not pictures and rules
    const counted = prepared.creates?.some((made) => ["channel", "category", "role"].includes(made.kind)) || prepared.effect?.punishes;
    const problems = preparedProblems(tool, prepared).filter((problem) => counted || problem !== "no velocity");
    if (problems.length) throw new Error(`${tool.name}: ${problems.join("; ")}`);
  };
  const more: Partial<ToolWorld> = {
    async prepare(name, input, asker, o = {}) {
      const { tool, call } = await say(name, input, asker, o);
      if (!call.ok) throw new Error(call.error);
      sound(tool, call.prepared);
      return { tool, rawInput: call.rawInput, prepared: call.prepared, asker, opts: o };
    },
    async refusal(name, input, asker, o = {}) {
      const { call } = await say(name, input, asker, o);
      if (call.ok) throw new Error(`${name} was not refused: ${call.prepared.summary}`);
      return call.error;
    },
    async run(name, input, asker, o = {}) {
      const step = await w.prepare(name, input, asker, o);
      if (step.prepared.risk === "confirm") return w.approve(step);
      const { executed, outcome } = await executeStep({ tool: step.tool, rawInput: step.rawInput, prepared: step.prepared, ctx: await contextFor(w, asker, o), requesterId: asker.id });
      return { ...executed, outcome, row: executed.actionId === null ? null : await w.store.actions.get(w.guild.id, executed.actionId) };
    },
    async prepareUndo(ran, presser) {
      if (!ran.row) throw new Error("nothing was recorded");
      const action = (await w.store.actions.get(w.guild.id, ran.row.id))!;
      const step = await prepareUndoStep({ action, base: await baseFor(w, presser), presserId: presser.id, signal: new AbortController().signal, store: w.store });
      if (!step.ok) throw new Error(step.error);
      sound(step.tool, step.prepared);
      return step;
    },
  };
  // in place: the world's own helpers call each other through it
  const aiSettings = async (policy: object): Promise<void> => {
    w.tables.rows(aiPolicies).length = 0;
    w.tables.add(aiPolicies, { guildId: w.guild.id, policy, ownerId: w.guild.ownerId, updatedBy: w.guild.ownerId });
    forgetGovernance(w.client, w.guild.id);
    await loadGovernance(w.client, w.guild.id);
  };
  return Object.assign(w, more, { recovery, aiSettings });
}
