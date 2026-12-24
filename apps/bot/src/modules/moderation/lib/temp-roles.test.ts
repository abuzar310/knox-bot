import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { quarantineConfig, quarantines, tempRoles } from "@knox/db";
import { createWorld, type World } from "../../../lib/agent/testing/fakes.js";
import { tableDb, type TableDb } from "../../../lib/agent/tools/members/testing/table-db.js";
import { markQuarantined, setQuarantineRole } from "../../../lib/role-guard.js";
import { quarantineMember, releaseMember } from "./quarantine.js";
import { runTempRoles } from "./temp-roles.js";

let w: World;
let tables: TableDb;
beforeEach(() => {
  w = createWorld();
  tables = tableDb();
  w.client.db = tables.db;
  const cage = w.home.addRole({ name: "Quarantined", position: 3 }).id;
  tables.add(quarantineConfig, { guildId: w.guild.id, roleId: cage });
  setQuarantineRole(w.guild.id, cage);
});
afterEach(() => {
  markQuarantined(w.guild.id, w.members.member.id, false);
  setQuarantineRole(w.guild.id, null);
});

describe("runTempRoles", () => {
  it("a temporary role that ends during a quarantine doesn't come back with the release", async () => {
    const { member, mod } = w.members;
    const event = w.home.addRole({ name: "Event", position: 1 });
    w.home.setRoles(member.id, [w.roles.member.id, event.id]);
    await quarantineMember(w.client, w.guild, member, { moderator: mod.user, reason: "raid", ms: null, settings: w.settings });
    expect(tables.rows(quarantines)[0]!.roleIds).toEqual(expect.arrayContaining([w.roles.member.id, event.id]));
    tables.add(tempRoles, { guildId: w.guild.id, userId: member.id, roleId: event.id, expiresAt: new Date(Date.now() - 1_000) });
    await runTempRoles(w.client);
    expect(tables.rows(tempRoles)).toEqual([]);
    await releaseMember(w.client, w.guild, member.id, { moderator: mod.user, reason: "sorted out", settings: w.settings });
    expect(member.roles.cache.has(w.roles.member.id)).toBe(true);
    expect(member.roles.cache.has(event.id)).toBe(false);
  });
});
