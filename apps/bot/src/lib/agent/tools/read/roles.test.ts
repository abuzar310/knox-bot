import { beforeEach, describe, expect, it } from "vitest";
import { applicationForms, guildIncomeRoles } from "@knox/db";
import { SAID, callAs, createReadWorld, trustedText, untrustedText, type ReadWorld } from "./testing/fixture.js";

let world: ReadWorld;
beforeEach(() => {
  world = createReadWorld();
});

type RoleRow = { id: string; name: string; members: number; keyPermissions?: string[]; managedBy?: string };
const rolesOf = (data: unknown) => (data as { roles: RoleRow[] }).roles;

describe("list_roles", () => {
  it("lists from the top down; only staff see powers, which makes the result staff-only", async () => {
    const member = await callAs(world, world.members.member, "list_roles", { query: "" });
    expect(rolesOf(member.data).map((row) => row.name)).toEqual(["Boss", "ZARU", "Admin", "Mod", "VIP", "Member"]);
    expect(rolesOf(member.data).every((row) => row.keyPermissions === undefined)).toBe(true);
    expect(member.sensitive).toBe(false);
    const mod = await callAs(world, world.members.mod, "list_roles", { query: "" });
    expect(rolesOf(mod.data).find((row) => row.name === "Mod")!.keyPermissions).toContain("Ban Members");
    expect(rolesOf(mod.data).find((row) => row.name === "Admin")!.keyPermissions).toEqual(["Administrator"]);
    expect(mod.sensitive).toBe(true);
  });

  it("gives staff a list without powers in it as openly as members", async () => {
    const [mod, member] = [await callAs(world, world.members.mod, "list_roles", { query: "vip" }), await callAs(world, world.members.member, "list_roles", { query: "vip" })];
    expect(rolesOf(mod.data)).toMatchObject([{ id: world.roles.vip.id, name: "VIP" }]);
    expect(mod.data).toEqual(member.data);
    expect(mod.sensitive).toBe(false);
    expect((await callAs(world, world.members.mod, "list_roles", { query: "nothing like it" })).sensitive).toBe(false);
    expect((await callAs(world, world.members.mod, "list_roles", { query: "mod" })).sensitive).toBe(true);
  });

  it("filters by a part of the name and asks Discord for the counts once a minute", async () => {
    const outcome = await callAs(world, world.members.member, "list_roles", { query: "@mod" });
    expect(rolesOf(outcome.data)).toMatchObject([{ id: world.roles.mod.id, members: 2 }]);
    await callAs(world, world.members.member, "list_roles", { query: "" });
    expect(world.rest.calls.filter((c) => c.route.endsWith("/roles/member-counts"))).toHaveLength(1);
    expect((await callAs(world, world.members.member, "list_roles", { query: "nothing like it" })).summary).toBe("No role has that in its name.");
  });

  it("falls back to the member cache when Discord doesn't answer", async () => {
    world.rest.fail("GET", /member-counts$/, 50013);
    const outcome = await callAs(world, world.members.member, "list_roles", { query: "VIP" });
    expect(rolesOf(outcome.data)).toMatchObject([{ name: "VIP", members: 1 }]);
  });
});

describe("role_info", () => {
  it("says how members get a role, with panels only where the asker can go and texts untrusted", async () => {
    const outcome = await callAs(world, world.members.member, "role_info", { role: "VIP" });
    expect(outcome.data).toMatchObject({
      id: world.roles.vip.id,
      howToGet: { atLevels: [5], shopItems: [{ id: 61, price: 900 }], salary: 50, panels: [{ channelId: world.channels.general.id, kind: "buttons", messageId: "111111111111111113" }] },
    });
    expect(outcome.sensitive).toBe(false);
    expect(outcome.sourceChannelIds).toEqual([world.channels.general.id]);
    expect(untrustedText(outcome)).toContain(SAID.shopItem);
    expect(untrustedText(outcome)).toContain(SAID.buttonLabel);
    expect(JSON.stringify(outcome)).not.toContain("doom button");
    expect(outcome.data).not.toHaveProperty("permissions");
    expect(outcome.data).not.toHaveProperty("holders");
  });

  it("tells staff the powers, who can manage it and who holds it, as ids with one names block", async () => {
    const outcome = await callAs(world, world.members.mod, "role_info", { role: `<@&${world.roles.vip.id}>` });
    expect(outcome.data).toMatchObject({ holders: [`<@${world.members.vip.id}>`], moreHolders: 0, askerCanManage: true, zaruCanManage: true, zaruRank: null });
    expect((outcome.data as { managedByRoles: string[] }).managedByRoles).toContain(`<@&${world.roles.mod.id}>`);
    expect(outcome.sensitive).toBe(true);
    expect(outcome.untrusted!.filter((block) => block.source === "names")).toHaveLength(1);
    expect(untrustedText(outcome)).toContain("Very Important (vipuser)");
    expect(trustedText(outcome)).not.toContain("vipuser");
  });

  it("knows the open application forms that give the role, by name in the untrusted part only", async () => {
    const guildId = world.guild.id;
    const form = (id: number, over: Record<string, unknown>) => ({ id, guildId, name: `walnut form ${id}`, questions: ["why?"], reviewChannelId: world.channels.staff.id, roleId: world.roles.member.id, open: true, createdBy: world.members.admin.id, ...over });
    world.db.rows.set(applicationForms, [form(1, {}), form(2, { open: false }), form(3, { roleId: world.roles.vip.id }), form(4, { guildId: world.away.guild.id })]);
    const outcome = await callAs(world, world.members.member, "role_info", { role: "Member" });
    expect(outcome.data).toMatchObject({ howToGet: { applications: 1 } });
    expect(outcome.summary).toContain("ZARU knows how members get it (howToGet)");
    expect(untrustedText(outcome)).toContain("application form: walnut form 1 (used with /apply)");
    expect(untrustedText(outcome)).not.toMatch(/walnut form [234]/);
    expect(trustedText(outcome)).not.toContain("walnut form");
    expect(JSON.stringify(outcome)).not.toContain(world.channels.staff.id);
  });

  it("doesn't guess that staff hand out a role it knows no way to get", async () => {
    const say = async (role: string) => (await callAs(world, world.members.member, "role_info", { role })).summary;
    expect(await say("Mod")).toMatch(/no automatic way to get it: staff know how/);
    expect(await say("everyone")).toMatch(/; everyone has it\.$/);
    Object.assign(world.roles.mod, { managed: true, tags: { botId: world.members.bot.id } });
    expect(await say("Mod")).toMatch(/managed by a bot, so nobody can hand it out/);
    // a role salary is what the role pays
    world.db.rows.set(guildIncomeRoles, [{ guildId: world.guild.id, roleId: world.roles.member.id, amount: 50 }]);
    expect(await say("Member")).toMatch(/no automatic way to get it/);
    for (const role of ["Mod", "Member", "everyone"]) expect(await say(role)).not.toMatch(/by hand/);
  });

  it("answers about @everyone without listing the whole server", async () => {
    const outcome = await callAs(world, world.members.mod, "role_info", { role: "everyone" });
    expect(outcome.data).toMatchObject({ name: "@everyone" });
    expect(outcome.data).not.toHaveProperty("holders");
  });
});
