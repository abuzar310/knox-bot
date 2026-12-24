import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { tempRoles } from "@knox/db";
import { markQuarantined, setQuarantineRole } from "../../../role-guard.js";
import { createdRegistry } from "../../step.js";
import { clearAgentRuntimeForTests } from "../../runtime.js";
import { toolWorld, type ToolWorld } from "./testing/world.js";

let w: ToolWorld;
beforeEach(() => {
  w = toolWorld();
});
afterEach(() => {
  setQuarantineRole(w.guild.id, null);
  markQuarantined(w.guild.id, w.members.member.id, false);
  clearAgentRuntimeForTests();
});

const at = (who: { id: string }) => `<@${who.id}>`;
const role = (r: { id: string }) => `<@&${r.id}>`;
const has = (who: { roles: { cache: Map<string, unknown> } }, r: { id: string }) => who.roles.cache.has(r.id);

describe("member_role", () => {
  const change = (who: { id: string } | "me", r: { id: string }, action = "add") => ({ member: who === "me" ? "me" : at(who), role: role(r), action, reason: "" });

  it("a normal role is given at once, and the Undo takes it back", async () => {
    const ran = await w.run("member_role", change(w.members.member, w.roles.vip), w.members.admin);
    expect(ran.line).toBe(`✅ ${at(w.members.member)} now has ${role(w.roles.vip)}`);
    expect(has(w.members.member, w.roles.vip)).toBe(true);
    expect(await w.undo(ran, w.members.admin)).toMatchObject({ ok: true, risk: "low" });
    expect(has(w.members.member, w.roles.vip)).toBe(false);
  });

  it("a rank-mapped or protected role is the owner's to give, and nobody gives themselves a role", async () => {
    expect(await w.refusalCode("member_role", change(w.members.member, w.roles.mod), w.members.admin)).toBe("protected");
    w.settings.features.protectedRoleIds = [w.roles.vip.id];
    expect(await w.refusalCode("member_role", change(w.members.member, w.roles.vip), w.members.admin)).toBe("protected");
    w.settings.features.protectedRoleIds = [];
    expect(await w.refusalCode("member_role", change("me", w.roles.vip), w.members.admin)).toBe("asker_permission");
    expect(await w.refusal("member_role", change("me", w.roles.vip), w.members.mod)).toContain("admin");
    const step = await w.prepare("member_role", change(w.members.member, w.roles.mod), w.members.owner);
    expect(step.prepared).toMatchObject({ risk: "confirm", effect: { grants: true }, velocity: [{ kind: "grant" }] });
  });

  it("a role that opens a staff-only channel waits for a card that says so", async () => {
    // a staff role without a single power of its own: what it opens is all there is to tell
    const key = w.home.addRole({ name: "Team", position: 3 });
    w.home.mapRank(key.id, "mod");
    w.home.setOverwrites(w.channels.vault.id, [{ id: w.guild.id, deny: ["ViewChannel"] }, { id: key.id, allow: ["ViewChannel"] }, { id: w.roles.zaru.id, allow: ["ViewChannel"] }]);
    const step = await w.prepare("member_role", change(w.members.member, key), w.members.owner);
    expect(step.prepared).toMatchObject({ risk: "confirm", effect: { grants: true } });
    expect(step.prepared.effect!.access[0]).toMatch(new RegExp(`^${at(w.members.member)} gain View.* in <#${w.channels.vault.id}>$`));
    const powerful = w.home.addRole({ name: "Helper", position: 3, perms: ["ManageMessages"] });
    expect((await w.prepare("member_role", change(w.members.member, powerful), w.members.admin)).prepared).toMatchObject({ risk: "confirm", effect: { grants: true } });
  });

  it("Approve refuses when the role opens something else by then, also where the lines look the same", async () => {
    const helper = w.home.addRole({ name: "Helper", position: 3, perms: ["ManageMessages"] });
    const step = await w.prepare("member_role", change(w.members.member, helper), w.members.admin);
    w.home.setOverwrites(w.channels.voice.id, [{ id: helper.id, deny: ["ManageMessages"] }]);
    w.home.addChannel({ name: "another" });
    expect((await w.prepare("member_role", change(w.members.member, helper), w.members.admin)).prepared.effect!.access).toEqual(step.prepared.effect!.access);
    const ran = await w.approve(step);
    expect(ran.ok).toBe(false);
    expect(ran.line).toContain("isn't what the card showed");
    expect(has(w.members.member, helper)).toBe(false);
  });

  it("taking a role is a punishment on a card; the Undo gives it back at once unless it is powerful", async () => {
    const ran = await w.run("member_role", change(w.members.vip, w.roles.vip, "remove"), w.members.admin);
    expect(ran.ok).toBe(true);
    expect((await w.prepareUndo(ran, w.members.admin)).prepared).toMatchObject({ risk: "low", effect: { restores: true } });
    expect(await w.undo(ran, w.members.admin)).toMatchObject({ ok: true });
    expect(has(w.members.vip, w.roles.vip)).toBe(true);

    const helper = w.home.addRole({ name: "Helper", position: 3, perms: ["ManageMessages"] });
    w.home.setRoles(w.members.member.id, [helper.id]);
    const strong = await w.run("member_role", change(w.members.member, helper, "remove"), w.members.admin);
    expect((await w.prepareUndo(strong, w.members.admin)).prepared).toMatchObject({ risk: "confirm", effect: { grants: true } });
  });

  it("refuses taking roles from protected members, the owner, bots and higher members", async () => {
    w.settings.features.protectedRoleIds = [w.roles.vip.id];
    w.home.setRoles(w.members.vip.id, [w.roles.vip.id, w.roles.member.id]);
    expect(await w.refusalCode("member_role", change(w.members.vip, w.roles.member, "remove"), w.members.admin)).toBe("protected");
    expect(await w.refusalCode("member_role", change(w.members.owner, w.roles.member), w.members.admin)).toBe("owner");
    expect(await w.refusalCode("member_role", change(w.members.bot, w.roles.member), w.members.admin)).toBe("protected");
    expect(await w.refusalCode("member_role", change(w.members.boss, w.roles.member), w.members.admin)).toBe("hierarchy");
    expect(await w.refusalCode("member_role", change(w.members.member, w.roles.admin), w.members.admin)).toBe("hierarchy");
    expect(await w.refusalCode("member_role", change(w.members.member, w.roles.member), w.members.admin)).toBe("invalid");
    expect(await w.refusalCode("member_role", change(w.members.member, w.roles.vip, "remove"), w.members.admin)).toBe("invalid");
  });

  it("never moves the Quarantined role, and gives a quarantined member nothing", async () => {
    const cage = w.home.addRole({ name: "Quarantined", position: 3 });
    setQuarantineRole(w.guild.id, cage.id);
    expect(await w.refusalCode("member_role", change(w.members.member, cage), w.members.admin)).toBe("protected");
    markQuarantined(w.guild.id, w.members.member.id, true);
    expect(await w.refusalCode("member_role", change(w.members.member, w.roles.vip), w.members.admin)).toBe("protected");
    // their own roles are kept for them: "doesn't have it" would be wrong, as it comes back
    expect(await w.refusal("member_role", change(w.members.member, w.roles.vip, "remove"), w.members.admin)).toContain("Release them first");
  });

  it("the Undo is refused when someone changed it since", async () => {
    const ran = await w.run("member_role", change(w.members.member, w.roles.vip), w.members.admin);
    w.home.setRoles(w.members.member.id, [w.roles.member.id]);
    expect(await w.undoRefusal(ran, w.members.admin)).toContain("doesn't have");
  });

  it("can give a role an earlier step on the same card creates", async () => {
    const created = createdRegistry();
    created.set("role", "Builders", "pending");
    const step = await w.prepare("member_role", { member: at(w.members.member), role: "Builders", action: "add", reason: "" }, w.members.admin, { created });
    expect(step.prepared.summary).toContain('the new role "Builders"');
    const made = w.home.addRole({ name: "Builders", position: 1 });
    created.set("role", "Builders", made.id);
    expect((await w.approve(step)).line).toBe(`✅ ${at(w.members.member)} now has ${role(made)}`);
  });
});

describe("temp_role", () => {
  const temp = (r: { id: string }, hours = 24, who: { id: string } = w.members.member) => ({ member: at(who), role: role(r), hours, reason: "event" });

  it("gives it at once, remembers when to take it back, and the Undo takes it back now", async () => {
    const ran = await w.run("temp_role", temp(w.roles.vip), w.members.mod);
    expect(ran.line).toMatch(new RegExp(`^✅ ${at(w.members.member)} has ${role(w.roles.vip)} until <t:\\d+:f>$`));
    expect(w.tables.rows(tempRoles)).toMatchObject([{ userId: w.members.member.id, roleId: w.roles.vip.id, grantedBy: w.members.mod.id, reason: "event" }]);
    expect(await w.undo(ran, w.members.mod)).toMatchObject({ ok: true, risk: "low" });
    expect(has(w.members.member, w.roles.vip)).toBe(false);
    expect(w.tables.rows(tempRoles)).toEqual([]);
  });

  it("says what the role lets them do", async () => {
    w.home.setPerms(w.roles.vip.id, ["AttachFiles"]);
    const { effect } = (await w.prepare("temp_role", temp(w.roles.vip), w.members.admin)).prepared;
    expect(effect).toMatchObject({ grants: false, gains: expect.stringMatching(/^.+$/) });
    expect(effect!.access[0]).toBe(`${at(w.members.member)} gain Attach Files server-wide`);
  });

  it("giving it again moves the end; the Undo puts the first end back", async () => {
    await w.run("temp_role", temp(w.roles.vip, 1), w.members.mod);
    const first = w.tables.rows(tempRoles)[0]!.expiresAt.getTime();
    const ran = await w.run("temp_role", temp(w.roles.vip, 100), w.members.mod);
    expect(w.tables.rows(tempRoles)).toHaveLength(1);
    expect(await w.undo(ran, w.members.mod)).toMatchObject({ ok: true });
    expect(w.tables.rows(tempRoles)[0]!.expiresAt.getTime()).toBe(first);
    expect(has(w.members.member, w.roles.vip)).toBe(true);
  });

  it("refuses roles with power, staff roles, a role they have for good, and the asker", async () => {
    const helper = w.home.addRole({ name: "Helper", position: 3, perms: ["ManageMessages"] });
    expect(await w.refusalCode("temp_role", temp(helper), w.members.mod)).toBe("protected");
    expect(await w.refusalCode("temp_role", temp(w.roles.mod), w.members.admin)).toBe("protected");
    expect(await w.refusalCode("temp_role", temp(w.roles.member), w.members.mod)).toBe("invalid");
    expect(await w.refusalCode("temp_role", temp(w.roles.vip, 1, w.members.mod2), w.members.mod)).toBe("hierarchy");
    await expect(w.prepare("temp_role", { ...temp(w.roles.vip), member: "me" }, w.members.mod)).rejects.toThrow();
  });

  it("takes nothing back that isn't its own any more", async () => {
    const ran = await w.run("temp_role", temp(w.roles.vip), w.members.mod);
    w.tables.rows(tempRoles)[0]!.expiresAt = new Date(Date.now() + 9 * 86_400_000);
    expect(await w.undoRefusal(ran, w.members.mod)).toContain("Changed since");
  });

  it("taking the role away ends its timer, so one given for good later stays", async () => {
    await w.run("temp_role", temp(w.roles.vip), w.members.mod);
    const ran = await w.run("member_role", { member: at(w.members.member), role: role(w.roles.vip), action: "remove", reason: "" }, w.members.admin);
    expect(ran.ok).toBe(true);
    expect(has(w.members.member, w.roles.vip)).toBe(false);
    expect(w.tables.rows(tempRoles)).toEqual([]);
  });

  it("leaves no timer behind when Discord refuses the role", async () => {
    w.rest.fail("PUT", /\/roles\//, 50013);
    const ran = await w.run("temp_role", temp(w.roles.vip), w.members.mod);
    expect(ran.ok).toBe(false);
    expect(w.tables.rows(tempRoles)).toEqual([]);
  });
});
