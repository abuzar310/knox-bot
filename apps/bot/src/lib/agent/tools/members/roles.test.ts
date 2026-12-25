import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { setQuarantineRole } from "../../../role-guard.js";
import { clearAgentRuntimeForTests } from "../../runtime.js";
import { bits } from "../../testing/fakes.js";
import { toolWorld, type ToolWorld } from "./testing/world.js";

let w: ToolWorld;
beforeEach(() => {
  w = toolWorld();
});
afterEach(() => clearAgentRuntimeForTests());

const ref = (role: { id: string }) => `<@&${role.id}>`;
const named = (name: string) => w.guild.roles.cache.find((r) => r.name === name)!;
const unmapped = () => w.home.setConfig({ permissionRows: [] });

describe("create_role", () => {
  const create = (over: Record<string, unknown> = {}) => ({ name: "Artists", color: "#5865F2", hoist: true, mentionable: false, ...over });

  it("creates at once; the Undo deletes it while nobody has it", async () => {
    const ran = await w.run("create_role", create(), w.members.admin);
    const role = named("Artists");
    expect(ran.outcome!.created).toEqual([{ kind: "role", name: "Artists", id: role.id }]);
    expect(await w.undo(ran, w.members.admin)).toMatchObject({ ok: true, risk: "low" });
    expect(w.home.raw.roles.has(role.id)).toBe(false);
  });

  it("the Undo leaves a role someone has, or that was given powers", async () => {
    const ran = await w.run("create_role", create(), w.members.admin);
    w.home.setRoles(w.members.member.id, [named("Artists").id]);
    expect(await w.undoRefusal(ran, w.members.admin)).toContain("1 member has it now");
    const other = await w.run("create_role", create({ name: "Poets" }), w.members.admin);
    w.home.setPerms(named("Poets").id, ["ManageMessages"]);
    expect(await w.undoRefusal(other, w.members.admin)).toContain("Changed since");
  });

  it("the Undo asks first where Discord hides channels from ZARU", async () => {
    w.home.addChannel({ name: "___hidden___" });
    const ran = await w.run("create_role", create(), w.members.admin);
    const { prepared } = await w.prepareUndo(ran, w.members.admin);
    expect(prepared).toMatchObject({ risk: "confirm", warnings: [expect.stringContaining("can't see 1 channel here")] });
  });

  it("a staff name in a server without a staff mapping waits for a card with a warning", async () => {
    expect((await w.prepare("create_role", create({ name: "Moderator" }), w.members.admin)).prepared.risk).toBe("low");
    unmapped();
    const step = await w.prepare("create_role", create({ name: "Moderator" }), w.members.owner);
    expect(step.prepared.risk).toBe("confirm");
    expect(step.prepared.warnings![0]).toContain("commands treat a role with this name as a mod role");
    expect((await w.prepare("create_role", create({ name: "Artists" }), w.members.owner)).prepared.risk).toBe("low");
  });

  it("refuses a colour that isn't one, and @everyone as a name", async () => {
    expect(await w.refusalCode("create_role", create({ color: "blurple" }), w.members.admin)).toBe("invalid");
    expect(await w.refusalCode("create_role", create({ name: "@everyone" }), w.members.admin)).toBe("invalid");
  });
});

describe("edit_role", () => {
  const edit = (role: { id: string }, setting: string, value: string) => ({ role: ref(role), setting, value });

  it("changes one thing and puts it back, unless it was changed since", async () => {
    const ran = await w.run("edit_role", edit(w.roles.vip, "color", "#ff0000"), w.members.admin);
    expect(w.roles.vip.colors.primaryColor).toBe(0xff0000);
    expect(await w.undo(ran, w.members.admin)).toMatchObject({ ok: true, risk: "low" });
    expect(w.roles.vip.colors.primaryColor).toBe(0);
    const renamed = await w.run("edit_role", edit(w.roles.vip, "name", "Gold"), w.members.admin);
    await w.roles.vip.setName("Platinum");
    expect(await w.undoRefusal(renamed, w.members.admin)).toContain("Changed since");
    expect((await w.run("edit_role", edit(w.roles.vip, "hoist", "yes"), w.members.admin)).ok).toBe(true);
    expect((await w.run("edit_role", edit(w.roles.vip, "mentionable", "true"), w.members.admin)).ok).toBe(true);
    expect(await w.refusalCode("edit_role", edit(w.roles.vip, "mentionable", "true"), w.members.admin)).toBe("invalid");
  });

  it("moves a role and moves it back; a staff or protected role only on a card", async () => {
    const place = () => w.guild.roles.cache.get(w.roles.member.id)!.position;
    const before = place();
    const ran = await w.run("edit_role", edit(w.roles.member, "move_above", ref(w.roles.vip)), w.members.admin);
    expect(ran.ok).toBe(true);
    expect(place()).toBeGreaterThan(w.guild.roles.cache.get(w.roles.vip.id)!.position);
    expect(await w.undo(ran, w.members.admin)).toMatchObject({ ok: true, risk: "low" });
    expect(place()).toBe(before);

    const staff = await w.prepare("edit_role", edit(w.roles.mod, "move_below", ref(w.roles.vip)), w.members.admin);
    expect(staff.prepared.risk).toBe("confirm");
    expect(staff.prepared.warnings![0]).toContain("mapped to ZARU rank mod");
    w.settings.features.protectedRoleIds = [w.roles.vip.id];
    expect((await w.prepare("edit_role", edit(w.roles.vip, "move_below", ref(w.roles.member)), w.members.admin)).prepared.risk).toBe("confirm");
    expect(await w.refusalCode("edit_role", edit(w.roles.vip, "move_above", ref(w.roles.admin)), w.members.admin)).toBe("hierarchy");
  });

  it("letting everyone mention a role that many people hold waits for a card that says how many", async () => {
    const mention = (value: string) => w.prepare("edit_role", edit(w.roles.vip, "mentionable", value), w.members.admin);
    expect((await mention("true")).prepared.risk).toBe("low");
    for (let i = 0; i < 49; i++) w.home.addMember({ username: `fan${i}`, roles: [w.roles.vip.id] });
    expect((await mention("true")).prepared).toMatchObject({ risk: "confirm", warnings: [expect.stringContaining("its 50 members")] });
  });

  it("a staff name in an unmapped server waits for a card; roles out of reach are refused", async () => {
    unmapped();
    expect((await w.prepare("edit_role", edit(w.roles.vip, "name", "Admin team"), w.members.owner)).prepared.risk).toBe("confirm");
    expect((await w.prepare("edit_role", edit(w.roles.vip, "name", "Friends"), w.members.owner)).prepared.risk).toBe("low");
    expect(await w.refusalCode("edit_role", edit(w.roles.boss, "name", "x"), w.members.owner)).toBe("hierarchy");
    expect(await w.refusalCode("edit_role", edit(w.roles.zaru, "name", "x"), w.members.owner)).toBe("protected");
  });
});

describe("set_role_permissions", () => {
  const perms = (role: { id: string } | "everyone", over: { add?: string[]; remove?: string[] }) => ({ role: role === "everyone" ? role : ref(role), add: [], remove: [], ...over });

  it("adding waits for a card with the lines and how many hold the role; the Undo restores the exact bits", async () => {
    const before = w.roles.vip.permissions.bitfield;
    const step = await w.prepare("set_role_permissions", perms(w.roles.vip, { add: ["manage_messages"] }), w.members.admin);
    expect(step.prepared).toMatchObject({ risk: "confirm", effect: { grants: true, lowers: true }, velocity: [{ kind: "grant" }] });
    expect(step.prepared.effect!.access).toEqual(expect.arrayContaining([expect.stringMatching(/gain Manage Messages/), "held by about 1 member"]));
    const ran = await w.approve(step);
    expect(w.roles.vip.permissions.has("ManageMessages")).toBe(true);
    expect(await w.undo(ran, w.members.admin)).toMatchObject({ ok: true, risk: "low" });
    expect(w.roles.vip.permissions.bitfield).toBe(before);
    expect((await w.prepare("set_role_permissions", perms(w.roles.vip, { add: ["embed"] }), w.members.admin)).prepared).toMatchObject({ risk: "confirm" });
  });

  it("Approve refuses when it would open something else by then, also where the lines look the same", async () => {
    const step = await w.prepare("set_role_permissions", perms(w.roles.vip, { add: ["attach"] }), w.members.admin);
    w.home.setOverwrites(w.channels.voice.id, [{ id: w.roles.vip.id, deny: ["AttachFiles"] }]);
    w.home.addChannel({ name: "another" });
    expect((await w.prepare("set_role_permissions", perms(w.roles.vip, { add: ["attach"] }), w.members.admin)).prepared.effect!.access).toEqual(step.prepared.effect!.access);
    const ran = await w.approve(step);
    expect(ran.ok).toBe(false);
    expect(ran.line).toContain("isn't what the card showed");
    expect(w.roles.vip.permissions.has("AttachFiles")).toBe(false);
  });

  it("taking from @everyone runs at once, from a role several hold on a card, from one holder at once", async () => {
    expect((await w.prepare("set_role_permissions", perms("everyone", { remove: ["invite"] }), w.members.admin)).prepared).toMatchObject({ risk: "low", effect: { raises: true } });
    const both = await w.prepare("set_role_permissions", perms(w.roles.mod, { remove: ["manage_messages"] }), w.members.admin);
    expect(both.prepared).toMatchObject({ risk: "confirm" });
    expect(both.prepared.effect!.access).toContain("held by about 2 members");
    w.home.setPerms(w.roles.vip.id, ["AttachFiles"]);
    expect((await w.prepare("set_role_permissions", perms(w.roles.vip, { remove: ["attach"] }), w.members.admin)).prepared.risk).toBe("low");
  });

  it("taking a power from the one holder waits for a card and counts as a punishment; from a protected role only the owner does", async () => {
    w.home.setPerms(w.roles.vip.id, ["ManageMessages"]);
    const step = perms(w.roles.vip, { remove: ["manage_messages"] });
    expect((await w.prepare("set_role_permissions", step, w.members.admin)).prepared).toMatchObject({ risk: "confirm", effect: { punishes: true }, velocity: [{ kind: "punish" }] });
    w.settings.features.protectedRoleIds = [w.roles.vip.id];
    expect(await w.refusalCode("set_role_permissions", step, w.members.admin)).toBe("protected");
    expect((await w.prepare("set_role_permissions", step, w.members.owner)).prepared.risk).toBe("confirm");
    const mapped = await w.prepare("set_role_permissions", perms(w.roles.mod, { remove: ["manage_messages"] }), w.members.admin);
    expect(mapped.prepared.warnings).toEqual([expect.stringContaining("mapped to ZARU rank mod")]);
  });

  it("leaves a power ZARU has only through that role, and deleting the role says ZARU loses it", async () => {
    const extra = w.home.addRole({ name: "Extra", position: 3, perms: ["ManageEvents", "AttachFiles"] });
    w.home.setPerms(w.roles.zaru.id, ["ManageRoles", "ViewChannel"]);
    w.home.setRoles(w.me.id, [w.roles.zaru.id, extra.id]);
    expect(await w.refusal("set_role_permissions", perms(extra, { remove: ["manage_events"] }), w.members.admin)).toContain("ZARU gets Manage Events from this role");
    expect((await w.prepare("set_role_permissions", perms(extra, { remove: ["attach"] }), w.members.admin)).prepared.risk).toBe("low");
    expect((await w.prepare("delete_role", { role: ref(extra) }, w.members.admin)).prepared.warnings).toEqual([expect.stringContaining("ZARU itself gets Manage Events"), expect.stringContaining("new id")]);
  });

  it("a powerful permission coming back through Undo waits for a card, and drift refuses it", async () => {
    const ran = await w.run("set_role_permissions", perms(w.roles.mod, { remove: ["manage_messages"] }), w.members.admin);
    expect((await w.prepareUndo(ran, w.members.admin)).prepared).toMatchObject({ risk: "confirm", effect: { grants: true, restores: true } });
    w.home.setPerms(w.roles.mod.id, ["KickMembers"]);
    expect(await w.undoRefusal(ran, w.members.admin)).toContain("Changed since");
  });

  it("gives the Quarantined role nothing", async () => {
    const cage = w.home.addRole({ name: "Quarantined", position: 3 });
    setQuarantineRole(w.guild.id, cage.id);
    try {
      expect(await w.refusal("set_role_permissions", { role: `<@&${cage.id}>`, add: ["attach_files"], remove: [] }, w.members.owner)).toContain("Quarantined role");
    } finally {
      setQuarantineRole(w.guild.id, null);
    }
  });

  it("nobody hands out what they or ZARU don't have, or edits a role out of reach", async () => {
    const lead = w.home.addRole({ name: "Lead", position: 7, perms: ["ManageRoles"] });
    w.home.mapRank(lead.id, "admin");
    const person = w.home.addMember({ username: "leader", roles: [lead.id] });
    expect(await w.refusalCode("set_role_permissions", perms(w.roles.vip, { add: ["ban"] }), person)).toBe("asker_permission");
    expect(await w.refusalCode("set_role_permissions", perms(w.roles.vip, { add: ["administrator"] }), w.members.owner)).toBe("bot_permission");
    expect(await w.refusalCode("set_role_permissions", perms(w.roles.admin, { add: ["ban"] }), w.members.admin)).toBe("hierarchy");
    expect(await w.refusalCode("set_role_permissions", perms(w.roles.vip, {}), w.members.admin)).toBe("invalid");
    expect(await w.refusalCode("set_role_permissions", perms("everyone", { add: ["view"] }), w.members.admin)).toBe("invalid");
  });

  it("two changes in a row build on each other", async () => {
    await w.run("set_role_permissions", perms("everyone", { remove: ["invite"] }), w.members.admin);
    await w.run("set_role_permissions", perms("everyone", { remove: ["react"] }), w.members.admin);
    const everyone = w.guild.roles.everyone.permissions;
    expect([everyone.has("CreateInstantInvite"), everyone.has("AddReactions"), everyone.has("ViewChannel")]).toEqual([false, false, true]);
  });
});

describe("delete_role", () => {
  it("shows how many hold it, and leaves a snapshot with the holders and what named it", async () => {
    w.home.setOverwrites(w.channels.general.id, [{ id: w.roles.vip.id, allow: ["AttachFiles"] }]);
    w.settings.features.protectedRoleIds = [];
    (w.settings.features as any).muteRoleId = w.roles.vip.id;
    w.home.override("ban", "allow", { roleId: w.roles.vip.id });
    const step = await w.prepare("delete_role", { role: ref(w.roles.vip) }, w.members.admin);
    expect(step.prepared).toMatchObject({ risk: "confirm", effect: { destroys: true, access: ["held by about 1 member"] } });
    expect(step.prepared.irreversible).toBeUndefined();
    expect(step.prepared.velocity!.map((v) => v.kind)).toEqual(["role", "role_delete"]);
    expect(step.prepared.warnings![0]).toContain("features.muteRoleId");
    const ran = await w.approve(step);
    expect(ran).toMatchObject({ ok: true, undoable: true, row: { undo: { tool: "restore_deleted", data: { do: "bring_back", kind: "role", id: w.roles.vip.id } } } });
    expect(ran.outcome!.snapshot).toMatchObject({
      what: "role", id: w.roles.vip.id, name: "VIP", permissions: "0", holderCount: 1, holders: [w.members.vip.id],
      overwrites: [{ channel: w.channels.general.id, allow: bits("AttachFiles"), deny: "0" }],
      settings: ["features.muteRoleId"], ranks: [], commandRules: [{ command: "ban", effect: "allow" }],
    });
    expect(ran.row!.snapshot).toMatchObject({ name: "VIP" });
  });

  it("staff and protected roles are the owner's to delete, @everyone nobody's", async () => {
    expect(await w.refusalCode("delete_role", { role: ref(w.roles.mod) }, w.members.admin)).toBe("protected");
    w.settings.features.protectedRoleIds = [w.roles.vip.id];
    expect(await w.refusalCode("delete_role", { role: ref(w.roles.vip) }, w.members.admin)).toBe("protected");
    expect((await w.prepare("delete_role", { role: ref(w.roles.mod) }, w.members.owner)).prepared.warnings![0]).toContain("rank mod");
    expect(await w.refusalCode("delete_role", { role: "everyone" }, w.members.owner)).toBe("protected");
  });
});
