import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { modCases, quarantineConfig, quarantines } from "@knox/db";
import { createWorld, type World } from "../../../lib/agent/testing/fakes.js";
import { tableDb, type TableDb } from "../../../lib/agent/tools/members/testing/table-db.js";
import { markQuarantined, setQuarantineRole } from "../../../lib/role-guard.js";
import { QuarantineError, ReleaseRefused, quarantineMember, releaseMember } from "./quarantine.js";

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
