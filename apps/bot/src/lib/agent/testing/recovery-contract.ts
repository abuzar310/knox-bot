// What every RecoveryStore must do: the one in memory and the one on Postgres both run this. Tests only.
import { randomBytes } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { hashOf, packed, unpacked, type Backup } from "../recovery/capture.js";
import type { BackupKind, NewBackup, RecoveryStore } from "../recovery/store.js";
import type { JsonValue } from "../types.js";

export type RecoveryHarness = {
  store: RecoveryStore;
  guildA: string;
  guildB: string;
  /** a ledger row of a delete, with its record and its age */
  deleted(guildId: string, snapshot: JsonValue | null, over?: { status?: "done" | "failed"; daysAgo?: number }): Promise<number>;
  /** makes a stored backup older */
  age(id: number, hours: number): Promise<void>;
};

const PERSON = "700000000000000001";
const OTHER = "700000000000000002";
const ROLE = "700000000000000011";
const PLACE = "700000000000000021";

export const emptyBackup = (over: Partial<Backup> = {}): Backup => ({
  v: 1,
  server: { name: "Home", verification: 1, contentFilter: 0, notifications: 0, afk: null, system: null, rules: null, updates: null },
  roles: [],
  channels: [],
  emojis: [],
  stickers: [],
  automod: [],
  holders: [],
  holderEnds: [],
  without: [],
  ...over,
});

export const channelRecord = (over: Record<string, unknown> = {}) => ({ what: "channel" as const, id: PLACE, type: 0, kind: "text", name: "memes", category: null, position: 1, overwrites: [], topic: null, slowmode: 0, nsfw: false, ...over });

export function recoveryStoreContract(name: string, make: () => Promise<RecoveryHarness>): void {
  describe(`${name} keeps the contract`, () => {
    let h: RecoveryHarness;
    let s: RecoveryStore;
    beforeEach(async () => {
      h = await make();
      s = h.store;
    });
    const backup = async (over: Partial<NewBackup> = {}, content = emptyBackup()): Promise<NewBackup> => ({ guildId: h.guildA, kind: "daily", createdBy: null, note: null, counts: { channels: 2 }, hash: hashOf(content), blobIds: [], data: await packed(content), ...over });
    const numbers = async (guildId = h.guildA) => (await s.backups.list(guildId)).map((row) => row.id);

    it("lists the deletes that worked and have a record, newest first, of one server only", async () => {
      const first = await h.deleted(h.guildA, channelRecord());
      const second = await h.deleted(h.guildA, channelRecord({ name: "clips" }));
      await h.deleted(h.guildA, null);
      await h.deleted(h.guildA, channelRecord(), { status: "failed" });
      await h.deleted(h.guildA, channelRecord(), { daysAgo: 91 });
      await h.deleted(h.guildB, channelRecord());
      const rows = await s.deletes(h.guildA, { sinceDays: 90, limit: 10 });
      expect(rows.map((row) => row.id)).toEqual([second, first]);
      expect(rows[0]!.snapshot).toMatchObject({ what: "channel", name: "clips" });
      expect(await s.deletes(h.guildA, { sinceDays: 90, limit: 1 })).toHaveLength(1);
    });

    it("keeps a picture byte for byte, once for each server", async () => {
      const bytes = randomBytes(5_000);
      const kept = await s.blobs.put(h.guildA, bytes, "image/png");
      expect(kept).toMatchObject({ size: 5_000, id: expect.stringMatching(/^[0-9a-f]{64}$/) });
      expect(await s.blobs.put(h.guildA, Buffer.from(bytes), "image/png")).toEqual(kept);
      const { id } = kept as { id: string };
      expect(await s.blobs.get(h.guildA, id)).toEqual({ bytes, mime: "image/png" });
      expect(await s.blobs.get(h.guildB, id)).toBeNull();
      expect(await s.blobs.get(h.guildA, "nothing")).toBeNull();
    });

    it("says when a server has no more room for pictures, and still renews one it has", async () => {
      const big = Buffer.alloc(33 * 1024 * 1024, 1);
      expect(await s.blobs.put(h.guildA, big, "image/png")).toMatchObject({ size: big.length });
      expect(await s.blobs.put(h.guildA, Buffer.alloc(33 * 1024 * 1024, 2), "image/png")).toBe("full");
      expect(await s.blobs.put(h.guildA, big, "image/png")).toMatchObject({ size: big.length });
      expect(await s.blobs.put(h.guildB, Buffer.alloc(33 * 1024 * 1024, 2), "image/png")).toMatchObject({ size: big.length });
    }, 60_000);

    it("follows a thing from its first id to its newest, and back", async () => {
      await s.forwards.add(h.guildA, [{ kind: "channel", oldId: "1", newId: "2", actionId: 5 }]);
      await s.forwards.add(h.guildA, [{ kind: "channel", oldId: "2", newId: "3", actionId: 6 }, { kind: "role", oldId: "8", newId: "9", actionId: 6 }]);
      expect(await s.forwards.current(h.guildA, ["1", "2", "3", "8", "77"])).toEqual(new Map([["1", "3"], ["2", "3"], ["3", "3"], ["8", "9"], ["77", "77"]]));
      expect((await s.forwards.chain(h.guildA, "3")).sort()).toEqual(["1", "2", "3"]);
      expect(await s.forwards.chain(h.guildA, "77")).toEqual(["77"]);
      expect(await s.forwards.madeBy(h.guildA, 6)).toHaveLength(2);
      expect(await s.forwards.madeBy(h.guildA, 5)).toEqual([{ kind: "channel", oldId: "1", newId: "2" }]);
      // another server's
      expect(await s.forwards.current(h.guildB, ["1"])).toEqual(new Map([["1", "1"]]));
      expect(await s.forwards.madeBy(h.guildB, 6)).toEqual([]);
      await s.forwards.remove(h.guildB, ["3"]);
      expect((await s.forwards.current(h.guildA, ["1"])).get("1")).toBe("3");
    });

    it("has one row for an old id: brought back, undone and brought back again points to the last one", async () => {
      await s.forwards.add(h.guildA, [{ kind: "channel", oldId: "1", newId: "2", actionId: 5 }]);
      await s.forwards.remove(h.guildA, ["2"]);
      expect((await s.forwards.current(h.guildA, ["1"])).get("1")).toBe("1");
      await s.forwards.add(h.guildA, [{ kind: "channel", oldId: "1", newId: "3", actionId: 7 }]);
      await s.forwards.add(h.guildA, [{ kind: "channel", oldId: "1", newId: "4", actionId: 8 }]);
      expect((await s.forwards.current(h.guildA, ["1"])).get("1")).toBe("4");
      expect(await s.forwards.madeBy(h.guildA, 7)).toEqual([]);
    });

    it("comes to an end on a circle", async () => {
      await s.forwards.add(h.guildA, [{ kind: "channel", oldId: "1", newId: "2", actionId: null }, { kind: "channel", oldId: "2", newId: "1", actionId: null }, { kind: "channel", oldId: "5", newId: "5", actionId: null }]);
      expect((await s.forwards.current(h.guildA, ["1"])).get("1")).toBe("2");
      expect((await s.forwards.chain(h.guildA, "1")).sort()).toEqual(["1", "2"]);
    });

    it("gives a backup back as it was stored, to its own server only", async () => {
      const content = emptyBackup({ channels: [channelRecord()] });
      const row = await s.backups.add(await backup({ kind: "manual", createdBy: PERSON, note: "before the event", blobIds: ["a"] }, content));
      expect(row).toMatchObject({ guildId: h.guildA, kind: "manual", createdBy: PERSON, note: "before the event", counts: { channels: 2 }, blobIds: ["a"], keepUntil: null });
      expect(row).not.toHaveProperty("data");
      const got = await s.backups.get(h.guildA, row.id);
      expect(got!.row).toEqual(row);
      expect(await unpacked(got!.data)).toEqual(content);
      expect(await s.backups.get(h.guildB, row.id)).toBeNull();
      expect(await s.backups.list(h.guildB)).toEqual([]);
      for (const id of [0, -1, 1.5, 2_147_483_648]) expect(await s.backups.get(h.guildA, id)).toBeNull();
      expect((await s.backups.newest(h.guildA))!.id).toBe(row.id);
      expect(await s.backups.newest(h.guildA, "daily")).toBeNull();
      expect(await s.backups.newest(h.guildB)).toBeNull();
    });

    it.each<[BackupKind, number]>([["daily", 7], ["manual", 10]])("keeps the newest %s ones, %i of them, and each kind for itself", async (kind, kept) => {
      const other = await s.backups.add(await backup({ kind: kind === "daily" ? "manual" : "daily" }));
      const made: number[] = [];
      for (let i = 0; i < kept + 2; i++) made.push((await s.backups.add(await backup({ kind }))).id);
      expect(await numbers()).toEqual([...made.slice(2).reverse(), other.id]);
    });

    it("keeps a pinned one over its number", async () => {
      const pinned = await s.backups.add(await backup());
      await s.backups.pin(h.guildB, pinned.id, 30);
      expect((await s.backups.newest(h.guildA))!.keepUntil).toBeNull();
      await s.backups.pin(h.guildA, pinned.id, 30);
      await s.backups.pin(h.guildA, pinned.id, 1);
      const until = (await s.backups.newest(h.guildA))!.keepUntil!.getTime();
      expect(Math.abs(until - Date.now() - 30 * 86_400_000)).toBeLessThan(60_000);
      for (let i = 0; i < 9; i++) await s.backups.add(await backup());
      expect(await numbers()).toHaveLength(8);
      expect(await numbers()).toContain(pinned.id);
    });

    it("keeps every copy from before a restore for two days, and then five of them", async () => {
      const made: number[] = [];
      for (let i = 0; i < 7; i++) made.push((await s.backups.add(await backup({ kind: "before_restore", createdBy: PERSON }))).id);
      expect(await numbers()).toHaveLength(7);
      for (const id of made) await h.age(id, 49);
      const last = await s.backups.add(await backup({ kind: "before_restore", createdBy: PERSON }));
      expect(await numbers()).toEqual([last.id, ...made.slice(3).reverse()]);
    });

    it("takes a person out of every backup and record: roles, ends and what a channel allowed them; a block against them stays", async () => {
      const entries = [
        { id: PERSON, type: "member" as const, allow: "1024", deny: "0" },
        { id: OTHER, type: "member" as const, allow: "1024", deny: "0" },
        { id: ROLE, type: "role" as const, allow: "0", deny: "1024" },
      ];
      const blocked = [{ id: PERSON, type: "member" as const, allow: "64", deny: "2048" }];
      const until = new Date(Date.now() + 86_400_000).toISOString();
      const content = emptyBackup({ channels: [channelRecord({ overwrites: entries }), channelRecord({ id: "700000000000000022", overwrites: blocked })], holders: [[ROLE, [PERSON, OTHER]], ["700000000000000012", [PERSON]]], holderEnds: [[ROLE, PERSON, until], [ROLE, OTHER, until]] });
      const a = await s.backups.add(await backup({}, content));
      const own = await s.backups.add(await backup({ kind: "manual", createdBy: PERSON, note: "mine" }, content));
      const untouched = await s.backups.add(await backup({}, emptyBackup()));
      const elsewhere = await s.backups.add(await backup({ guildId: h.guildB }, content));
      await h.deleted(h.guildA, channelRecord({ overwrites: entries }));
      await h.deleted(h.guildA, channelRecord({ overwrites: blocked }));
      await h.deleted(h.guildA, { what: "role", id: ROLE, holders: [PERSON, OTHER], holderEnds: [[PERSON, until]], holderCount: 2, overwrites: [{ channel: PLACE, allow: "0", deny: "1024" }] });
      await h.deleted(h.guildA, channelRecord());

      expect(await s.forgetMember(h.guildA, PERSON)).toBe(5);

      for (const { id } of [a, own]) {
        const { row, data } = (await s.backups.get(h.guildA, id))!;
        const next = await unpacked(data);
        expect(next.holders).toEqual([[ROLE, [OTHER]]]);
        expect(next.holderEnds).toEqual([[ROLE, OTHER, until]]);
        expect(next.channels.map((channel) => channel.overwrites)).toEqual([entries.slice(1), [{ ...blocked[0]!, allow: "0" }]]);
        expect(row).toMatchObject({ hash: hashOf(next), size: data.length, createdBy: null, note: null });
      }
      expect((await s.backups.get(h.guildA, untouched.id))!.row).toEqual(untouched);
      expect(await unpacked((await s.backups.get(h.guildB, elsewhere.id))!.data)).toEqual(content);
      const [, role, block, open] = (await s.deletes(h.guildA, { sinceDays: 90, limit: 10 })).map((row) => row.snapshot);
      expect(role).toMatchObject({ holders: [OTHER], holderEnds: [], overwrites: [{ channel: PLACE }] });
      expect(block).toMatchObject({ overwrites: [{ id: PERSON, allow: "0", deny: "2048" }] });
      expect(open).toMatchObject({ overwrites: entries.slice(1) });
      expect(await s.forgetMember(h.guildA, PERSON)).toBe(0);
    });
  });
}
