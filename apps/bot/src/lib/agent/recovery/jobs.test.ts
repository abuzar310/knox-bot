import { ChannelType } from "discord.js";
import { applyMigrations, createDb, dailyRuns, guilds, type KnoxDb, type KnoxPool } from "@knox/db";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { withGuildJob } from "../batch.js";
import { clearAgentRuntimeForTests } from "../runtime.js";
import { recoveryWorld, type RecoveryWorld } from "../testing/recovery-store.js";
import { addEmoji } from "../tools/content/testing/harness.js";
import { MEMBERS_MAX, unpacked } from "./capture.js";
import { backupsOff, dailyBackups } from "./jobs.js";
import { recoveryStore } from "./store.js";

const pictures = vi.hoisted(() => ({ loaded: 0 }));
vi.mock("../../assistant/image.js", async (original) => ({
  ...(await original<object>()),
  downloadImage: vi.fn(async (url: string) => {
    pictures.loaded++;
    return { bytes: Buffer.from(url), type: "image/png" };
  }),
}));
vi.mock("../../../config/save-settings.js", async (original) => ({ ...(await original<object>()), persistGuildSettings: (await import("../tools/content/testing/settings.js")).saveInPlace }));

const SERVER = process.env.TEST_DATABASE_URL;
if (process.env.CI && !SERVER) throw new Error("TEST_DATABASE_URL must be set in CI: without it every test here that needs Postgres is skipped");
const LONG_UP = { upSince: 0 };
const DAY = 86_400_000;

let w: RecoveryWorld;
/** daily_runs as Postgres answers: a row only for the first run of a day. The last test asks the real one */
const days = new Map<string, string>();
beforeEach(() => {
  vi.stubEnv("AI_AGENT", "on");
  vi.stubEnv("AI_BACKUPS", "");
  vi.stubEnv("ANTHROPIC_API_KEY", "test");
  w = recoveryWorld();
  vi.stubEnv("AI_HOME_GUILDS", w.guild.id);
  days.clear();
  pictures.loaded = 0;
  const { insert } = w.client.db;
  w.client.db.insert = ((table: any) =>
    table !== dailyRuns
      ? insert.call(w.client.db, table)
      : { values: (row: { guildId: string; lastDate: string }) => ({ onConflictDoUpdate: () => ({ returning: async () => (days.get(row.guildId) === row.lastDate ? [] : (days.set(row.guildId, row.lastDate), [{ guildId: row.guildId }])) }) }) }) as never;
  const { delete: remove } = w.client.db;
  w.client.db.delete = ((table: any) => (table !== dailyRuns ? remove.call(w.client.db, table) : { where: async () => void days.delete(w.guild.id) })) as never;
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  clearAgentRuntimeForTests();
});

const kept = () => recoveryStore()!.backups.list(w.guild.id);
const run = () => dailyBackups(w.client, LONG_UP);
/** the next day, or `n` days on */
const later = (n = 1) => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(Date.now() + n * DAY);
};
const notes = () => w.rest.calls.filter((call) => call.method === "POST" && call.route === `/channels/${w.channels.log.id}/messages`).map((call) => call.body as any);
const gone = async (channels: readonly string[], roles: readonly string[] = []) => {
  for (const id of channels) await w.guild.channels.delete(id);
  for (const id of roles) await w.guild.roles.delete(id);
};
const town = (n: number) => Array.from({ length: n }, (_, i) => w.home.addChannel({ name: `room-${i}` }));

describe("the daily backup", () => {
  it("is made once a day for a server with the staff agent, and again only after a change or seven days", async () => {
    await run();
    await run();
    expect(await kept()).toMatchObject([{ kind: "daily", createdBy: null, counts: { channels: 6, roles: 6 } }]);
    later();
    await run();
    expect(await kept()).toHaveLength(1);
    w.home.addChannel({ name: "new" });
    later();
    await run();
    expect(await kept()).toHaveLength(2);
    later(7);
    await run();
    expect(await kept()).toHaveLength(3);
    expect(notes()).toEqual([]);
  });

  it("isn't made with AI_BACKUPS=off, without the Admin module, with the staff agent off, in another server, or where /ai mode allows no staff work", async () => {
    vi.stubEnv("AI_BACKUPS", " Off ");
    await run();
    vi.stubEnv("AI_BACKUPS", "on");
    w.settings.moduleFlags.admin = false;
    await run();
    w.settings.moduleFlags.admin = true;
    for (const mode of ["off", "answers"]) {
      await w.aiSettings({ mode });
      await run();
    }
    await w.aiSettings({});
    vi.stubEnv("AI_AGENT", "members");
    await run();
    vi.stubEnv("AI_AGENT", "on");
    vi.stubEnv("AI_HOME_GUILDS", w.away.guild.id);
    w.client.guilds.cache.delete(w.away.guild.id);
    await run();
    expect(await kept()).toEqual([]);
    expect(days.size).toBe(0);
    expect([undefined, "", "on", "1", "maybe", "off", "0", "FALSE"].map((value) => backupsOff({ AI_BACKUPS: value }))).toEqual([false, false, false, false, false, true, true, true]);
  });

  it("is made with /ai mode staff, and waits while the server's AI settings can't be read", async () => {
    await w.aiSettings({ somethingNew: true });
    await expect(run()).rejects.toThrow("1 server got no daily backup");
    expect([await kept(), days.size]).toEqual([[], 0]);
    await w.aiSettings({ mode: "staff" });
    await run();
    expect(await kept()).toHaveLength(1);
  });

  it("waits until the bot has been up for ten minutes", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    let over = false;
    const waiting = dailyBackups(w.client, { upSince: Date.now() - 10 * 60_000 + 200 }).then(() => (over = true));
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(over).toBe(false);
    await waiting;
    expect(await kept()).toHaveLength(1);
  });

  it("asks to be run again when a server got none, and then makes only that one", async () => {
    const add = vi.spyOn(recoveryStore()!.backups, "add").mockRejectedValueOnce(new Error("no connection"));
    await expect(run()).rejects.toThrow("1 server got no daily backup");
    expect(await kept()).toEqual([]);
    await run();
    expect(add).toHaveBeenCalledTimes(2);
    expect(await kept()).toHaveLength(1);

    later();
    let free!: () => void;
    const job = withGuildJob(w.guild.id, () => new Promise<void>((resolve) => (free = resolve)));
    await expect(run()).rejects.toThrow("got no daily backup");
    free();
    await job;
    (w.guild as { available: boolean }).available = false;
    await expect(run()).rejects.toThrow("got no daily backup");
  });

  it("asks for the member list a second time before it stores a copy without it, once a day", async () => {
    const anHour = () => vi.setSystemTime(Date.now() + DAY / 24);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Math.ceil(Date.now() / DAY) * DAY + DAY / 2);
    const all = w.guild.members.fetch.bind(w.guild.members);
    const fetch = vi.spyOn(w.guild.members, "fetch").mockRejectedValue(new Error("timed out"));
    await expect(run()).rejects.toThrow("1 server got no daily backup");
    expect(await kept()).toEqual([]);
    anHour();
    await run();
    const [first] = await kept();
    expect((await unpacked((await recoveryStore()!.backups.get(w.guild.id, first!.id))!.data)).without).toEqual(["holders"]);

    later();
    await expect(run()).rejects.toThrow("1 server got no daily backup");
    fetch.mockImplementation(all as never);
    anHour();
    await run();
    const [second] = await kept();
    expect((await unpacked((await recoveryStore()!.backups.get(w.guild.id, second!.id))!.data)).without).toEqual([]);

    // a server over the limit has no list to wait for
    later();
    (w.guild as { memberCount: number }).memberCount = MEMBERS_MAX + 1;
    await run();
    expect(await kept()).toHaveLength(3);
  });

  it("loads at most 50 new pictures in one run, and the rest in the next", async () => {
    for (let i = 0; i < 60; i++) addEmoji(w, `face${i}`);
    await run();
    expect(pictures.loaded).toBe(50);
    later();
    await run();
    expect(pictures.loaded).toBe(60);
    const [newest] = await kept();
    const { emojis } = await unpacked((await recoveryStore()!.backups.get(w.guild.id, newest!.id))!.data);
    expect(emojis.filter((one) => one.blob)).toHaveLength(60);
    expect(newest!.blobIds).toHaveLength(60);
  });

  it("takes less than five seconds for 500 channels, and never blocks the bot for long", async () => {
    const people = Array.from({ length: 10 }, (_, i) => w.home.addRole({ name: `Team ${i}`, position: 1 }));
    for (let i = 0; i < 500; i++) w.home.addChannel({ name: `room-${i}`, type: i % 10 ? ChannelType.GuildText : ChannelType.GuildVoice, overwrites: people.map((role) => ({ id: role.id, allow: ["ViewChannel"] })) });
    const start = performance.now();
    await run();
    expect(performance.now() - start).toBeLessThan(5_000);
    const [row] = await kept();
    expect(row!.counts.channels).toBe(506);
    expect(row!.size).toBeLessThan(200_000);
  });
});

describe("a big loss", () => {
  it("keeps the good backup for 30 days and tells staff once, with counts and no name", async () => {
    const rooms = town(12);
    const roles = Array.from({ length: 5 }, (_, i) => w.home.addRole({ name: `Fans ${i}`, position: 3 }));
    await run();
    const [good] = await kept();
    await gone(rooms.map((one) => one.id), roles.map((one) => one.id));
    later();
    await run();
    expect(await kept()).toHaveLength(2);
    expect((await recoveryStore()!.backups.get(w.guild.id, good!.id))!.row.keepUntil!.getTime()).toBeGreaterThan(Date.now() + 29 * DAY);
    const [note, ...more] = notes();
    expect(more).toEqual([]);
    expect(note.content).toBe(`🧯 12 channels and 5 roles from my backup of <t:${Math.floor(good!.createdAt.getTime() / 1_000)}:f> (#${good!.id}) are gone, and nobody had ZARU delete them. I'm keeping #${good!.id} for 30 days. The button shows the server's owner what would come back, or an admin when it is only a few things; nothing runs before it is approved.`);
    expect(note.components[0].components).toMatchObject([{ custom_id: `knox:ai:bk:${good!.id}`, label: "Preview restore" }]);
    expect(note.allowed_mentions).toMatchObject({ parse: [] });
    later();
    await run();
    expect(notes()).toHaveLength(1);
  });

  it("isn't one when it is few, when somebody had ZARU do it, or when it was an Undo", async () => {
    const rooms = town(9);
    await run();
    // two of fifteen
    await gone(rooms.slice(0, 2).map((one) => one.id));
    later();
    await run();
    for (const room of rooms.slice(2, 6)) await w.run("delete_channel", { channel: `<#${room.id}>` }, w.members.owner);
    later();
    await run();
    const made = [];
    for (let i = 0; i < 4; i++) made.push(await w.run("create_channel", { name: `event-${i}`, kind: "text", category: "", private_to_role: "", topic: "" }, w.members.owner));
    later();
    await run();
    vi.setSystemTime(Date.now() - DAY + 60_000);
    for (const one of made) expect(await w.undo(one, w.members.owner)).toMatchObject({ ok: true });
    later(2);
    await run();
    expect(notes()).toEqual([]);
    expect((await kept()).every((row) => !row.keepUntil)).toBe(true);
  });

  it("isn't one either when a big restore was undone after the copy", async () => {
    const rooms = town(30);
    await run();
    await gone(rooms.map((one) => one.id));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const soon = async <T>(work: Promise<T>): Promise<T> => {
      let over = false;
      const done = work.finally(() => (over = true));
      done.catch(() => undefined);
      while (!over) await vi.advanceTimersByTimeAsync(300);
      return done;
    };
    const restored = await soon(w.run("backup", { action: "restore", note: "", backup: "", what: "missing", only: [] }, w.members.owner));
    // the ledger row names 20 of them
    expect(restored.row!.createdIds.length).toBeLessThan(30);
    vi.setSystemTime(Math.ceil(Date.now() / DAY) * DAY + 60_000);
    await soon(run());
    expect(await soon(w.undo(restored, w.members.owner))).toMatchObject({ ok: true });
    vi.setSystemTime(Date.now() + DAY);
    await soon(run());
    expect(notes()).toEqual([]);
  });

  it("goes to the owner in words when there is no log channel any more", async () => {
    const rooms = town(5);
    await run();
    await gone([...rooms.map((one) => one.id), w.channels.log.id]);
    later();
    await run();
    const [dm] = w.discord.dmsTo(w.guild.ownerId);
    expect(dm!.content).toMatch(/^\*\*Home:\*\* 🧯 6 channels from my backup of <t:\d+:f> \(#\d+\) are gone, .* ask me in the server: "restore what is missing from backup #\d+"\.$/);
    expect(dm!.body.components ?? []).toEqual([]);
  });
});

describe.skipIf(!SERVER)("the daily backup on Postgres", () => {
  let name = "";
  let pool: KnoxPool;
  let db: KnoxDb;
  const serverSql = async (statement: string) => {
    const { pool: admin } = createDb(SERVER!);
    await admin.unsafe(statement).finally(() => admin.end());
  };
  beforeAll(async () => {
    name = `zaru_recjobs_${process.pid}_${Date.now().toString(36)}`;
    await serverSql(`create database ${name}`);
    const url = new URL(SERVER!);
    url.pathname = `/${name}`;
    await applyMigrations(url.href);
    ({ pool, db } = createDb(url.href));
  }, 120_000);
  afterAll(async () => {
    await pool?.end();
    if (name) await serverSql(`drop database if exists ${name} with (force)`);
  });

  it("books each day once, also after a restart, and gives the day back when it fails", async () => {
    w.client.db = db;
    for (const guild of [w.guild, w.away.guild]) await db.insert(guilds).values({ id: guild.id, name: "Test", ownerId: "1" });
    const add = vi.spyOn(recoveryStore()!.backups, "add").mockRejectedValueOnce(new Error("no connection"));
    await expect(run()).rejects.toThrow();
    await run();
    await run();
    expect(add).toHaveBeenCalledTimes(2);
    expect(await db.select().from(dailyRuns)).toEqual([{ guildId: w.guild.id, job: "ai_backup", lastDate: new Date().toISOString().slice(0, 10) }]);
  });
});
