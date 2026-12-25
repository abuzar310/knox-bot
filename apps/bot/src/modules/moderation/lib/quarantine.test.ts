import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AuditLogEvent } from "discord.js";
import { modCases, quarantineConfig, quarantines } from "@knox/db";
import { createWorld, type World } from "../../../lib/agent/testing/fakes.js";
import { tableDb, type TableDb } from "../../../lib/agent/tools/members/testing/table-db.js";
import { markQuarantined, setQuarantineRole } from "../../../lib/role-guard.js";
import { canModerate } from "./modlog.js";
import { QuarantineError, ReleaseRefused, dropKeptRole, loadQuarantineState, quarantineMember, quarantineRoleByHand, releaseMember } from "./quarantine.js";

let w: World;
let tables: TableDb;
let cage: string;
beforeEach(() => {
  w = createWorld();
  tables = tableDb();
  w.client.db = tables.db;
  cage = w.home.addRole({ name: "Quarantined", position: 3 }).id;
  tables.add(quarantineConfig, { guildId: w.guild.id, roleId: cage });
  setQuarantineRole(w.guild.id, cage);
});
afterEach(() => {
  markQuarantined(w.guild.id, w.members.member.id, false);
  setQuarantineRole(w.guild.id, null);
});

/** quarantined in a voice channel, then released: the reasons Discord gets */
async function inAndOut(auditReason?: string): Promise<Array<string | null>> {
  const { member, mod } = w.members;
  (w.guild.voiceStates as any)._add({ user_id: member.id, channel_id: w.channels.voice.id, session_id: "s", mute: false, deaf: false, self_mute: false, self_deaf: false, suppress: false });
  await quarantineMember(w.client, w.guild, member, { moderator: mod.user, reason: "raid", ms: null, settings: w.settings, auditReason });
  expect([...member.roles.cache.keys()].sort()).toEqual([w.guild.id, cage].sort());
  const out = await releaseMember(w.client, w.guild, member.id, { moderator: mod.user, reason: "sorted out", settings: w.settings, auditReason });
  expect(out).toMatchObject({ ok: true, lost: [], left: false });
  expect(member.roles.cache.has(w.roles.member.id)).toBe(true);
  // the cases keep the moderator's own words either way
  expect(tables.rows(modCases).map((c) => c.reason)).toEqual(["raid", "sorted out"]);
  return w.rest.writes(/^\/guilds\/\d+\/members\//).map((c) => c.reason);
}

describe("what a quarantine says in Discord's audit log", () => {
  it("names the moderator and the reason", async () => {
    const { tag } = w.members.mod.user;
    expect(await inAndOut()).toEqual([`Quarantined by ${tag}: raid`, "Quarantined", `Released by ${tag}: sorted out`]);
  });

  it("is the reason it is given instead", async () => {
    expect(await inAndOut("tag · why")).toEqual(["tag · why", "tag · why", "tag · why"]);
  });
});

describe("the DM about a quarantine", () => {
  const order = async (dmFirst: boolean) => {
    const { member, mod } = w.members;
    const { told } = await quarantineMember(w.client, w.guild, member, { moderator: mod.user, reason: "raid", ms: null, settings: w.settings, dmFirst });
    const posts = w.rest.writes(/^\/channels\/\d+\/messages$/).map((call) => (call.route.includes(w.channels.log.id) ? "log" : "dm"));
    return { told, posts, note: JSON.stringify(w.discord.postsIn(w.channels.log.id)).includes("DM not delivered") };
  };

  it("goes after the mod log's post, as /quarantine has it", async () => {
    expect(await order(false)).toEqual({ told: true, posts: ["log", "dm"], note: false });
  });

  it("goes before it for the AI, so the post says when it didn't arrive", async () => {
    expect(await order(true)).toEqual({ told: true, posts: ["dm", "log"], note: false });
  });

  it.each([[true, true], [false, false]])("closed DMs: asked for first %s, noted %s", async (dmFirst, note) => {
    w.rest.fail("POST", /^\/users\/@me\/channels$/, 50007);
    expect(await order(dmFirst)).toEqual({ told: false, posts: ["log"], note });
  });
});

describe("who may end a quarantine", () => {
  const release = (who: { user: any }) => releaseMember(w.client, w.guild, w.members.member.id, { moderator: who.user, reason: "x", settings: w.settings });
  const unanswered = (code: number) => {
    w.guild.members.cache.delete(w.members.member.id);
    w.rest.fail("GET", new RegExp(`/members/${w.members.member.id}$`), code);
  };
  beforeEach(async () => {
    const senior = w.home.addRole({ name: "Senior", position: 6 });
    w.home.setRoles(w.members.member.id, [senior.id]);
    await quarantineMember(w.client, w.guild, w.members.member, { moderator: w.members.owner.user, reason: "raid", ms: null, settings: w.settings });
  });

  it("takes someone above the kept roles, also after the member left", async () => {
    await expect(release(w.members.mod)).rejects.toThrow(ReleaseRefused);
    unanswered(10007);
    await expect(release(w.members.mod)).rejects.toThrow(ReleaseRefused);
    expect(tables.rows(quarantines)).toHaveLength(1);
    expect(await release(w.members.owner)).toMatchObject({ ok: true, left: true });
    expect(tables.rows(quarantines)).toEqual([]);
  });

  it("keeps the record when Discord doesn't say whether they are still here", async () => {
    unanswered(0);
    await expect(release(w.members.owner)).rejects.toThrow(QuarantineError);
    expect(tables.rows(quarantines)).toHaveLength(1);
  });
});

describe("the rank of someone in quarantine", () => {
  const KEPT = "They are quarantined, and the roles they get back are equal to or higher than yours.";
  beforeEach(async () => {
    const senior = w.home.addRole({ name: "Senior", position: 6 });
    w.home.setRoles(w.members.member.id, [senior.id]);
    await quarantineMember(w.client, w.guild, w.members.member, { moderator: w.members.owner.user, reason: "raid", ms: null, settings: w.settings });
  });

  it("is that of the roles that come back, also after a restart, and ends with them", async () => {
    const { member, mod, admin, owner } = w.members;
    expect(canModerate(mod, member)).toBe(KEPT);
    for (const above of [admin, owner]) expect(canModerate(above, member)).toBeNull();
    markQuarantined(w.guild.id, member.id, false);
    await loadQuarantineState(w.client);
    expect(canModerate(mod, member)).toBe(KEPT);
    // a role that ended meanwhile doesn't come back, so it no longer counts
    await dropKeptRole(w.client, w.guild.id, member.id, tables.rows(quarantines)[0]!.roleIds[0]);
    expect(canModerate(mod, member)).toBeNull();
  });

  it("doesn't take the role off when someone gives it again by hand", async () => {
    const { member, mod } = w.members;
    w.client.users.cache.set(mod.id, mod.user);
    const entry = { action: AuditLogEvent.MemberRoleUpdate, targetId: member.id, executorId: mod.id, reason: null, changes: [{ key: "$add", new: [{ id: cage }] }] };
    expect(await quarantineRoleByHand(w.client, entry as never, w.guild, w.settings)).toBe(true);
    expect(member.roles.cache.has(cage)).toBe(true);
    expect(tables.rows(quarantines)).toHaveLength(1);
  });
});
