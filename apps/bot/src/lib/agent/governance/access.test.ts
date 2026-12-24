// Who may change a server's AI settings, and how a change is saved: two at once, a new owner, the host's own accounts.
// The SQL runs on a scratch database when TEST_DATABASE_URL names a Postgres server.
import type { GuildMember } from "discord.js";
import { aiPolicies, applyMigrations, auditLogs, claimOwnerNotice, createDb, guilds, saveAiPolicy, type KnoxDb, type KnoxPool } from "@knox/db";
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { logger } from "../../../logger.js";
import { createWorld, type World } from "../testing/fakes.js";
import { snowflake } from "../testing/ids.js";
import { ADMINS_ONLY, CHANGED_MEANWHILE, changePolicy, editorOf, lookAgain, type Change } from "./access.js";
import { forgetGovernance, loadGovernance } from "./policy-cache.js";

const SERVER = process.env.TEST_DATABASE_URL;
if (process.env.CI && !SERVER) throw new Error("TEST_DATABASE_URL must be set in CI: without it every test here that needs Postgres is skipped");

describe.skipIf(!SERVER)("changing them, on Postgres", () => {
  const name = `zaru_policy_${process.pid}_${Date.now().toString(36)}`;
  const admin = SERVER ? createDb(SERVER) : null!;
  let pool: KnoxPool;
  let db: KnoxDb;
  let w: World;
  beforeAll(async () => {
    await admin.db.execute(sql.raw(`create database ${name}`));
    const url = new URL(SERVER!);
    url.pathname = `/${name}`;
    await applyMigrations(url.href);
    ({ db, pool } = createDb(url.href));
  }, 60_000);
  afterAll(async () => {
    await pool.end();
    await admin.db.execute(sql.raw(`drop database ${name} with (force)`));
    await admin.pool.end();
  }, 60_000);
  beforeEach(async () => {
    await db.delete(guilds);
    w = createWorld();
    w.client.db = db;
    vi.spyOn(logger, "warn").mockImplementation(() => undefined);
    vi.stubEnv("AI_HOME_GUILDS", "");
    vi.stubEnv("AI_POLICY_OWNER_IDS", "");
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  const now = async () => (await loadGovernance(w.client, w.guild.id))!;
  const change = async (member: GuildMember, what: Change, version?: number) => changePolicy(w.client, w.guild, (await editorOf(w.client, w.guild, member.id))!, version ?? (await now()).version, what, "Something changed.");
  const logged = () => w.discord.postsIn(w.channels.log.id).map((post) => post.embeds[0].description as string);

  it("an admin may, a mod and a member may not; every change is on the record and in the mod log", async () => {
    for (const member of [w.members.mod, w.members.member]) expect(await change(member, { mode: "off" })).toEqual({ ok: false, line: ADMINS_ONLY });
    expect(await change(w.members.admin, { mode: "off" })).toMatchObject({ ok: true, governance: { version: 1, policy: { mode: "off", ownerMode: null } } });
    expect((await now()).policy.mode).toBe("off");
    expect(await change(w.members.admin, { mode: "on" })).toMatchObject({ ok: true });
    const rows = await db.select().from(auditLogs).where(eq(auditLogs.guildId, w.guild.id));
    expect(rows.map(({ actorId, action, payload }) => [actorId, action, payload])).toEqual([
      [w.members.admin.id, "ai_policy", { before: {}, after: { mode: "off" }, version: 1 }],
      [w.members.admin.id, "ai_policy", { before: { mode: "off" }, after: {}, version: 2 }],
    ]);
    expect(logged()).toEqual(Array(2).fill(`Something changed.\nChanged by <@${w.members.admin.id}>`));
  });

  it("an admin can't go past what the owner chose, and the owner can do anything", async () => {
    await change(w.members.owner, { mode: "answers" });
    expect(await change(w.members.admin, { mode: "on" })).toMatchObject({ ok: false, line: expect.stringContaining("set this to **answers**") });
    expect(await change(w.members.admin, { mode: "staff" })).toMatchObject({ ok: false });
    expect(await change(w.members.admin, { mode: "off" })).toMatchObject({ ok: true });
    expect(await change(w.members.admin, { mode: "answers" })).toMatchObject({ ok: true });
    expect(await change(w.members.owner, { mode: "on" })).toMatchObject({ ok: true, governance: { policy: { ownerMode: "on" } } });
  });

  it("of two saves made to the same version one wins, and the other one hears it", async () => {
    const results = await Promise.all([change(w.members.owner, { mode: "off" }, 0), change(w.members.admin, { aiFreeChannelIds: [w.channels.general.id] }, 0)]);
    expect(results.filter((one) => one.ok)).toHaveLength(1);
    expect(results.find((one) => !one.ok)).toEqual({ ok: false, line: CHANGED_MEANWHILE, conflict: true });
    expect(await change(w.members.admin, { mode: "off" }, 0)).toMatchObject({ conflict: true });
    expect(await db.select().from(aiPolicies)).toHaveLength(1);
  });

  it("the store itself lets one of twenty through", async () => {
    const guild = { id: w.guild.id, name: "Home", ownerId: "1" };
    const save = (readVersion: number) => saveAiPolicy(db, { guild, readVersion, policy: { mode: "off" }, before: {}, by: "1" });
    for (const version of [0, 1]) expect((await Promise.all(Array.from({ length: 20 }, () => save(version)))).filter((saved) => saved !== null)).toEqual([version + 1]);
  });

  it("someone timed out, blocked in /safety or without Manage Server is no admin here", async () => {
    const editor = async (id: string) => (await editorOf(w.client, w.guild, id))!;
    expect(await editor(w.members.admin.id)).toMatchObject({ staff: true, admin: true, owner: false });
    w.home.setConfig({ overrides: [{ commandName: "zaru", allowType: "user", allowId: w.members.admin.id, effect: "deny" }] });
    expect(await editor(w.members.admin.id)).toMatchObject({ admin: false });
    w.home.setConfig({ overrides: [] });
    const mapped = w.home.addMember({ username: "mapped", roles: [w.home.addRole({ name: "Helper", position: 3 }).id] });
    w.home.mapRank(mapped.roles.highest.id, "admin");
    expect(await editor(mapped.id)).toMatchObject({ staff: true, admin: false });
  });

  it("the accounts ZARU's host names count as the owner in the home it names, and the owner hears of what they change", async () => {
    vi.stubEnv("AI_POLICY_OWNER_IDS", w.members.member.id);
    // no server is named as home, so the line counts nowhere
    expect(await editorOf(w.client, w.guild, w.members.member.id)).toMatchObject({ admin: false, owner: false });
    vi.stubEnv("AI_HOME_GUILDS", w.away.guild.id);
    expect(await editorOf(w.client, w.guild, w.members.member.id)).toMatchObject({ owner: false });
    vi.stubEnv("AI_HOME_GUILDS", w.guild.id);
    expect(await editorOf(w.client, w.guild, w.members.member.id)).toMatchObject({ admin: true, owner: true });
    expect(await change(w.members.member, { mode: "staff" })).toMatchObject({ ok: true, governance: { policy: { ownerMode: "staff" } } });
    expect(w.discord.dmsTo(w.guild.ownerId).map((dm) => dm.content)).toEqual([expect.stringContaining(`<@${w.members.member.id}> changed ZARU's AI settings. Something changed.`)]);
  });

  it("a co-owner counts as one right after a save too, when nothing is in memory yet", async () => {
    const { mayManage } = await import("../kb/run.js");
    const { webAccess } = await import("../web/access.js");
    w.home.setPerms(w.roles.mod.id, ["ManageGuild", "BanMembers"]);
    const each = async () => {
      const seen: boolean[] = [];
      for (const ask of [async () => (await editorOf(w.client, w.guild, w.members.mod.id))!.admin, () => mayManage(w.client, w.members.mod), async () => (await webAccess(w.client, w.guild.id, w.members.mod.id)).ok]) {
        forgetGovernance(w.client, w.guild.id);
        seen.push(await ask());
      }
      return seen;
    };
    expect(await each()).toEqual([false, false, false]);
    await change(w.members.owner, { coOwnerIds: [w.members.mod.id] });
    expect(await each()).toEqual([true, true, true]);
    expect((await editorOf(w.client, w.guild, w.members.mod.id))!.owner).toBe(false);
  });

  it("a new owner is told once that the last one's lists are paused", async () => {
    await saveAiPolicy(db, { guild: { id: w.guild.id, name: "Home", ownerId: "1" }, readVersion: 0, policy: { coOwnerIds: [w.members.mod.id] }, before: {}, by: "1", crown: snowflake(9) });
    await lookAgain(w.client);
    await lookAgain(w.client);
    expect(w.discord.dmsTo(w.guild.ownerId).map((dm) => dm.content)).toEqual([expect.stringMatching(/new owner: you\. .* paused until you save them/)]);
    expect(await claimOwnerNotice(db, w.guild.id, w.guild.ownerId)).toBe(false);
  });

  it("a database that goes away saves nothing and says so", async () => {
    const editor = (await editorOf(w.client, w.guild, w.members.owner.id))!;
    vi.spyOn(logger, "error").mockImplementation(() => undefined);
    vi.spyOn(db, "transaction").mockRejectedValue(new Error("gone"));
    expect(await changePolicy(w.client, w.guild, editor, 0, { mode: "off" }, "x")).toEqual({ ok: false, line: "I couldn't save that. Try again in a minute." });
    forgetGovernance(w.client, w.guild.id);
    expect((await now()).version).toBe(0);
  });
});
