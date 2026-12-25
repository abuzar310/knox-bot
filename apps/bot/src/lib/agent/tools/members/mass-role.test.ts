import type { GuildMember } from "discord.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { modCases, tempRoles } from "@knox/db";
import { runTempRoles } from "../../../../modules/moderation/lib/temp-roles.js";
import { markQuarantined } from "../../../role-guard.js";
import { clearAgentRuntimeForTests } from "../../runtime.js";
import { discordError } from "../../testing/fakes.js";
import { toolNamed, toolWorld, type ToolWorld } from "./testing/world.js";

let w: ToolWorld;
let newbie: string;
beforeEach(() => {
  w = toolWorld();
  newbie = w.home.addRole({ name: "Newbie", position: 1 }).id;
});
afterEach(() => clearAgentRuntimeForTests());

const HOUR = 3_600_000;
const mass = (over: Record<string, unknown> = {}) => ({
  role: `<@&${newbie}>`, action: "add", joined_within_hours: 0, account_younger_than_days: 0, has_role: "", lacks_role: "", no_roles: false, no_avatar: false, include_bots: false, members: [] as string[], limit: 500, ...over,
});
const joined = (name: string, hoursAgo: number, roles: string[] = [], bot = false) => w.home.addMember({ username: name, roles, bot, joinedAt: Date.now() - hoursAgo * HOUR });
const holders = () => [...w.guild.members.cache.values()].filter((m) => m.roles.cache.has(newbie)).map((m) => m.id).sort();

describe("mass_role", () => {
  it("binds who fits now, changes exactly those though more join before Approve, and undoes exactly those", async () => {
    const fits = [joined("n1", 1), joined("n2", 5), joined("n3", 23)];
    joined("old", 30);
    joined("roled", 2, [w.roles.vip.id]);
    joined("robot", 2, [], true);
    const step = await w.prepare("mass_role", mass({ joined_within_hours: 24, no_roles: true }), w.members.admin);
    expect(step.prepared).toMatchObject({ risk: "confirm", count: 3, velocity: [{ kind: "members" }] });
    expect(step.prepared.summary).toContain("joined in the last 24 hours, with no roles");
    // newest first, with when they joined for the card's sample
    expect(step.prepared.targets.map((t) => t.id)).toEqual([newbie, ...fits.map((m) => m.id)]);
    expect(step.prepared.targets[1]!.label).toMatch(/^@n1, joined <t:/);
    joined("late", 0);
    const progress: string[] = [];
    const ran = await w.approve(step, { progress: (line) => progress.push(line) });
    expect(ran.line).toBe(`✅ gave <@&${newbie}> to 3 members`);
    expect(holders()).toEqual(fits.map((m) => m.id).sort());

    w.home.setRoles(fits[1]!.id, []);
    const { prepared } = await w.prepareUndo(ran, w.members.admin);
    expect(prepared).toMatchObject({ risk: "confirm", count: 2 });
    expect(await w.undo(ran, w.members.admin)).toMatchObject({ ok: true });
    expect(holders()).toEqual([]);
  }, 20_000);

  it("a role given for good isn't taken away by the timer of an earlier temporary one", async () => {
    const [given, other] = [joined("n1", 1), joined("old", 100)];
    for (const { id } of [given, other]) w.tables.add(tempRoles, { guildId: w.guild.id, userId: id, roleId: newbie, expiresAt: new Date(Date.now() - 1_000), grantedBy: w.members.mod.id });
    expect((await w.run("mass_role", mass({ joined_within_hours: 24, no_roles: true }), w.members.admin)).ok).toBe(true);
    // only of those it gave the role to
    expect(w.tables.rows(tempRoles).map((row) => row.userId)).toEqual([other.id]);
    await runTempRoles(w.client);
    expect(holders()).toEqual([given.id]);
  });

  it("the Undo leaves out whoever something newer reached or who is quarantined, and says how many", async () => {
    const [again, cased, caged, plain] = ["a", "b", "c", "d"].map((name, i) => joined(name, i + 1)) as [GuildMember, GuildMember, GuildMember, GuildMember];
    const one = (action: string) => w.run("member_role", { member: `<@${again.id}>`, role: `<@&${newbie}>`, action, reason: "" }, w.members.admin);
    const ran = await w.run("mass_role", mass({ joined_within_hours: 24 }), w.members.admin);
    expect(holders()).toHaveLength(4);
    // a step that was itself undone doesn't count, one that stands does
    const taken = await one("remove");
    await w.undo(taken, w.members.admin);
    expect((await w.prepareUndo(ran, w.members.admin)).prepared).toMatchObject({ count: 4 });
    await one("remove");
    await one("add");
    w.tables.add(modCases, { guildId: w.guild.id, caseNumber: 7, type: "warn", targetId: cased.id, moderatorId: w.members.mod.id, reason: "x", createdAt: new Date(Date.now() + 1_000) });
    markQuarantined(w.guild.id, caged.id, true);
    try {
      const undone = await w.undo(ran, w.members.admin);
      expect(undone).toMatchObject({ ok: true, prepared: { count: 1, warnings: [expect.stringContaining("3 members left out")] } });
      expect(holders()).toEqual([again.id, cased.id, caged.id].sort());
      expect(plain.roles.cache.has(newbie)).toBe(false);
    } finally {
      markQuarantined(w.guild.id, caged.id, false);
    }
  });

  it("the Undo sees everyone a newer mass step changed, not only the first ones its record names", async () => {
    const [first, last] = [joined("a", 1), joined("b", 2)] as [GuildMember, GuildMember];
    const ran = await w.run("mass_role", mass({ joined_within_hours: 24 }), w.members.admin);
    const { id: _id, undoState: _state, undoExpiresAt: _expires, undoneBy: _by, undoneAt: _at, undoNote: _note, progressIds, snapshot: _snapshot, createdAt: _created, ...row } = ran.row!;
    expect([...progressIds].sort()).toEqual([first.id, last.id].sort());
    // also when it stopped half-way: whom it reached is what counts
    const newer = await w.store.actions.record({ ...row, status: "failed", targetIds: [newbie], undo: null });
    await w.store.actions.progress(newer, w.guild.id, [last.id]);
    expect((await w.prepareUndo(ran, w.members.admin)).prepared.targets.map((t) => t.id)).toEqual([newbie, first.id]);
  });

  it("the Undo is refused while it can't be checked what happened since", async () => {
    joined("a", 1);
    const ran = await w.run("mass_role", mass({ joined_within_hours: 24 }), w.members.admin);
    w.store.actions.newerTouching = async () => Promise.reject(new Error("down"));
    expect(await w.undoRefusal(ran, w.members.admin)).toContain("can't check");
    expect(holders()).toHaveLength(1);
  });

  it("skips the asker, members at or above them, and whoever already has it, and says how many", async () => {
    w.home.setRoles(w.members.vip.id, [w.roles.vip.id, newbie]);
    const step = await w.prepare("mass_role", mass(), w.members.admin);
    expect(step.prepared.targets.map((t) => t.id).sort()).toEqual([newbie, w.members.member.id, w.members.mod.id, w.members.mod2.id].sort());
    expect(step.prepared.warnings!.join("\n")).toMatch(/3 members skipped[\s\S]*1 member already had it/);
  });

  it("counts who joined since the last look at the member list", async () => {
    joined("n1", 1);
    expect((await w.prepare("mass_role", mass({ joined_within_hours: 24, no_roles: true }), w.members.admin)).prepared.count).toBe(1);
    const late = joined("late", 0);
    const again = await w.prepare("mass_role", mass({ joined_within_hours: 24, no_roles: true }), w.members.admin);
    expect(again.prepared.count).toBe(2);
    expect(again.prepared.targets.map((t) => t.id)).toContain(late.id);
  });

  it("takes a list instead of filters, and keeps the limit", async () => {
    const step = await w.prepare("mass_role", mass({ members: [`<@${w.members.member.id}>`, "vipuser"] }), w.members.admin);
    expect(step.prepared.summary).toBe(`give <@&${newbie}> to <@${w.members.member.id}> and <@${w.members.vip.id}> (from the list)`);
    for (let i = 0; i < 5; i++) joined(`m${i}`, i + 1);
    const limited = await w.prepare("mass_role", mass({ limit: 2, no_roles: true }), w.members.admin);
    expect(limited.prepared.count).toBe(2);
    expect(limited.prepared.summary).toContain("the first 2 of 5");
  });

  it("filters by role, missing role and account age", async () => {
    const count = async (over: Record<string, unknown>) => (await w.prepare("mass_role", mass(over), w.members.admin)).prepared.count;
    expect(await count({ has_role: "VIP" })).toBe(1);
    expect(await count({ lacks_role: "Mod" })).toBe(2);
    expect(await w.refusalCode("mass_role", mass({ account_younger_than_days: 5 }), w.members.admin)).toBe("not_found");
    expect(await count({ include_bots: true, no_roles: true })).toBe(1);
  });

  it("never hands out staff, protected or powerful roles, not even for the owner; taking away skips protected members", async () => {
    const helper = w.home.addRole({ name: "Helper", position: 1, perms: ["ManageMessages"] });
    expect(await w.refusalCode("mass_role", mass({ role: `<@&${w.roles.mod.id}>` }), w.members.admin)).toBe("protected");
    expect(await w.refusalCode("mass_role", mass({ role: `<@&${helper.id}>` }), w.members.owner)).toBe("protected");
    w.settings.features.protectedRoleIds = [w.roles.vip.id];
    w.home.setRoles(w.members.vip.id, [w.roles.vip.id, newbie]);
    w.home.setRoles(w.members.member.id, [newbie]);
    const step = await w.prepare("mass_role", mass({ action: "remove" }), w.members.admin);
    expect(step.prepared.targets.map((t) => t.id)).toEqual([newbie, w.members.member.id]);
    expect(step.prepared.effect).toMatchObject({ punishes: true });
  });

  it("taking a staff role names its rank and counts as a punishment for each; another role doesn't", async () => {
    const take = async (role: { id: string }) => (await w.prepare("mass_role", mass({ role: `<@&${role.id}>`, action: "remove" }), w.members.admin)).prepared;
    const staff = await take(w.roles.mod);
    expect(staff.warnings![0]).toContain("mapped to ZARU rank mod");
    expect(staff.velocity).toMatchObject([{ kind: "members", established: 2 }, { kind: "punish", established: 2 }]);
    expect((await take(w.roles.vip)).velocity).toMatchObject([{ kind: "members" }]);
  });

  it("says what the role opens, and Approve refuses when it opens more by then", async () => {
    w.home.setOverwrites(w.channels.vault.id, [{ id: w.guild.id, deny: ["ViewChannel"] }, { id: newbie, allow: ["ViewChannel"] }, { id: w.roles.zaru.id, allow: ["ViewChannel"] }]);
    const step = await w.prepare("mass_role", mass({ has_role: `<@&${w.roles.member.id}>` }), w.members.admin);
    expect(step.prepared.effect!.access).toEqual([expect.stringMatching(new RegExp(`^they gain View.* in <#${w.channels.vault.id}>$`))]);
    w.home.setOverwrites(w.channels.staff.id, [{ id: w.guild.id, deny: ["ViewChannel"] }, { id: newbie, allow: ["ViewChannel"] }, { id: w.roles.zaru.id, allow: ["ViewChannel"] }]);
    const ran = await w.approve(step);
    expect(ran.ok).toBe(false);
    expect(ran.line).toContain("changed since the card was made");
    expect(holders()).toEqual([]);
  });

  it("Approve refuses when the role opens something else by then, also where the lines look the same", async () => {
    w.home.setPerms(newbie, ["AttachFiles"]);
    const refused = async (change: () => void) => {
      const step = await w.prepare("mass_role", mass({ has_role: `<@&${w.roles.member.id}>` }), w.members.admin);
      change();
      const { effect } = (await w.prepare("mass_role", mass({ has_role: `<@&${w.roles.member.id}>` }), w.members.admin)).prepared;
      expect(effect!.access).toEqual(step.prepared.effect!.access);
      const ran = await w.approve(step);
      expect(ran.ok).toBe(false);
      expect(ran.line).toContain("isn't what the card showed");
    };
    // one more place, one place less: the lines count them and name the first few
    await refused(() => {
      w.home.setOverwrites(w.channels.voice.id, [{ id: newbie, deny: ["AttachFiles"] }]);
      w.home.addChannel({ name: "another" });
    });
    // a channel ZARU no longer sees: nobody can tell what the role opens there now
    const unseen = await w.prepare("mass_role", mass({ has_role: `<@&${w.roles.member.id}>` }), w.members.admin);
    w.home.setOverwrites(w.channels.staff.id, [{ id: w.guild.id, deny: ["ViewChannel"] }, { id: newbie, allow: ["ViewChannel"] }]);
    expect((await w.approve(unseen)).ok).toBe(false);
    w.home.setOverwrites(w.channels.staff.id, [{ id: w.guild.id, deny: ["ViewChannel"] }, { id: w.roles.mod.id, allow: ["ViewChannel"] }, { id: w.roles.zaru.id, allow: ["ViewChannel"] }]);
    // a way past another role's deny, which not everyone on the list has
    await refused(() => w.home.setOverwrites(w.channels.general.id, [{ id: w.roles.vip.id, deny: ["ReadMessageHistory"] }, { id: newbie, allow: ["ReadMessageHistory"] }]));
    expect(holders()).toEqual([]);
  });

  it("drops who left or was promoted since, and stops at Stop with an Undo for the ones done", async () => {
    const people = [joined("a", 1), joined("b", 2), joined("c", 3), joined("d", 4)];
    const step = await w.prepare("mass_role", mass({ no_roles: true }), w.members.admin);
    w.home.removeMember(people[3]!.id);
    w.home.setRoles(people[2]!.id, [w.roles.admin.id]);
    const stop = new AbortController();
    let done = 0;
    w.rest.on("PUT", new RegExp(`/members/${people[0]!.id}/roles/`), () => {
      done++;
      w.home.setRoles(people[0]!.id, [newbie]);
      stop.abort();
    });
    const ran = await w.approve(step, { signal: stop.signal });
    expect(done).toBe(1);
    expect(ran.line).toContain("gave");
    expect(ran.line).toContain("1 of 2 members");
    expect(ran.undoable).toBe(true);
    expect(holders()).toEqual([people[0]!.id]);
  });

  it("stops at the first permission error instead of repeating it", async () => {
    joined("a", 1);
    joined("b", 2);
    let tries = 0;
    w.rest.on("PUT", /\/roles\//, () => {
      tries++;
      throw discordError(50013, "Missing Permissions");
    });
    const ran = await w.run("mass_role", mass({ no_roles: true }), w.members.admin);
    expect(ran.ok).toBe(false);
    expect(tries).toBe(1);
  });

  it("keeps a short ledger record", async () => {
    const step = await w.prepare("mass_role", mass(), w.members.admin);
    expect(toolNamed("mass_role").redact!(step.prepared.input)).toMatchObject({ role: newbie, count: step.prepared.count });
  });
});
