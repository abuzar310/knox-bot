// The RecoveryStore in memory, and on a real Postgres when TEST_DATABASE_URL names a server this user may create
// databases on: the same contract for both, and what only the database can show.
import { aiActions, aiBackups, aiBlobs, applyMigrations, createDb, guilds, type KnoxDb, type KnoxPool } from "@knox/db";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createMemoryRecovery } from "../testing/recovery-store.js";
import { channelRecord, emptyBackup, recoveryStoreContract } from "../testing/recovery-contract.js";
import type { JsonValue } from "../types.js";
import { hashOf, packed } from "./capture.js";
import { countMember, createRecoveryStore, forgetMember } from "./store-db.js";
import { follow, needStore, recoveryStore, setRecoveryStore } from "./store.js";

const SERVER = process.env.TEST_DATABASE_URL;
if (process.env.CI && !SERVER) throw new Error("TEST_DATABASE_URL must be set in CI: without it every test here that needs Postgres is skipped");

let n = 0;
recoveryStoreContract("the recovery store in memory", async () => {
  let shift = 0;
  const store = createMemoryRecovery({ now: () => Date.now() + shift });
  return {
    store,
    guildA: `a${++n}`,
    guildB: `b${n}`,
    deleted: async (guildId, snapshot, { status = "done", daysAgo = 0 } = {}) => store.record({ guildId, snapshot, status, createdAt: new Date(Date.now() - daysAgo * 86_400_000) }).id,
    // one clock for all rows: moving it once makes every one of them older
    age: async (_id, hours) => {
      shift = hours * 3_600_000;
    },
  };
});

describe("the recovery store's helpers", () => {
  it("refuse plainly until the store is there", () => {
    setRecoveryStore(null);
    expect(recoveryStore()).toBeNull();
    expect(() => needStore()).toThrow("I can't reach my records of deleted things right now; try again in a minute.");
    const store = createMemoryRecovery();
    setRecoveryStore(store);
    expect(needStore()).toBe(store);
    setRecoveryStore(null);
  });

  it("stop after ten hops", () => {
    const links = new Map(Array.from({ length: 30 }, (_, i) => [String(i), String(i + 1)]));
    expect(follow(links, "0")).toBe("10");
  });
});

describe.skipIf(!SERVER)("the recovery store on Postgres", () => {
  let name = "";
  let pool: KnoxPool;
  let db: KnoxDb;
  const serverSql = async (statement: string) => {
    const { pool: admin } = createDb(SERVER!);
    await admin.unsafe(statement).finally(() => admin.end());
  };
  const guild = async (): Promise<string> => {
    const id = `g${++n}`;
    await db.insert(guilds).values({ id, name: "Test", ownerId: "1" });
    return id;
  };
  const deleted = async (guildId: string, snapshot: JsonValue | null, { status = "done", daysAgo = 0 }: { status?: string; daysAgo?: number } = {}) => {
    const [row] = await db
      .insert(aiActions)
      .values({ guildId, channelId: "1", step: 1, tool: "delete_channel", requesterId: "2", summary: "delete", risk: "confirm", status, snapshot, auditReason: "x", createdAt: new Date(Date.now() - daysAgo * 86_400_000) })
      .returning({ id: aiActions.id });
    return row!.id;
  };

  beforeAll(async () => {
    name = `zaru_rec_${process.pid}_${Date.now().toString(36)}`;
    await serverSql(`create database ${name}`);
    const url = new URL(SERVER!);
    url.pathname = `/${name}`;
    await applyMigrations(url.href);
    ({ db, pool } = createDb(url.href));
  }, 60_000);
  afterAll(async () => {
    await pool.end();
    await serverSql(`drop database ${name} with (force)`);
  }, 60_000);

  recoveryStoreContract("the recovery store on Postgres", async () => ({
    store: createRecoveryStore(db),
    guildA: await guild(),
    guildB: await guild(),
    deleted,
    age: async (id, hours) => void (await db.update(aiBackups).set({ createdAt: sql`now() - ${hours}::float8 * interval '1 hour'` }).where(eq(aiBackups.id, id))),
  }));

  it("renews the time of a picture that is stored again", async () => {
    const guildId = await guild();
    const store = createRecoveryStore(db);
    const { id } = (await store.blobs.put(guildId, Buffer.from("picture"), "image/png")) as { id: string };
    const one = and(eq(aiBlobs.guildId, guildId), eq(aiBlobs.id, id));
    await db.update(aiBlobs).set({ createdAt: new Date(0) }).where(one);
    await store.blobs.put(guildId, Buffer.from("picture"), "image/png");
    const rows = await db.select().from(aiBlobs).where(one);
    expect(rows).toHaveLength(1);
    expect(Date.now() - rows[0]!.createdAt.getTime()).toBeLessThan(60_000);
  });

  it("stores two backups at once without going over their number", async () => {
    const guildId = await guild();
    const store = createRecoveryStore(db);
    const content = emptyBackup();
    const data = await packed(content);
    await Promise.all(Array.from({ length: 12 }, () => store.backups.add({ guildId, kind: "daily", createdBy: null, note: null, counts: {}, hash: hashOf(content), blobIds: [], data })));
    expect(await store.backups.list(guildId)).toHaveLength(7);
  });

  it("counts a person for /privacy, and takes out what the caller's transaction then decides on", async () => {
    const guildId = await guild();
    const store = createRecoveryStore(db);
    const content = emptyBackup({ channels: [channelRecord({ overwrites: [{ id: "5", type: "member", allow: "0", deny: "1024" }] })], holders: [["6", ["5"]]] });
    await store.backups.add({ guildId, kind: "daily", createdBy: null, note: null, counts: {}, hash: "h", blobIds: [], data: await packed(content) });
    await deleted(guildId, { what: "role", id: "6", holders: ["5"] });
    expect(await countMember(db, guildId, "5")).toEqual({ backups: 1, records: 1, blocks: 1 });
    await expect(
      db.transaction(async (tx) => {
        expect(await forgetMember(tx, guildId, "5")).toEqual({ ai_backups: 1, ai_actions: 1 });
        throw new Error("changed my mind");
      }),
    ).rejects.toThrow("changed my mind");
    expect(await countMember(db, guildId, "5")).toEqual({ backups: 1, records: 1, blocks: 1 });
    await store.forgetMember(guildId, "5");
    expect(await countMember(db, guildId, "5")).toEqual({ backups: 0, records: 0, blocks: 1 });
  });

  it("removes a backup nobody can read when it can't tell who is in it", async () => {
    const guildId = await guild();
    const store = createRecoveryStore(db);
    await store.backups.add({ guildId, kind: "daily", createdBy: null, note: null, counts: {}, hash: "h", blobIds: [], data: Buffer.from("not a backup") });
    expect(await store.forgetMember(guildId, "5")).toBe(1);
    expect(await store.backups.list(guildId)).toEqual([]);
  });
});
