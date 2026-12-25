import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { modCases, quarantineConfig, quarantines } from "@knox/db";
import { markQuarantined, setQuarantineRole } from "../../../role-guard.js";
import { clearAgentRuntimeForTests } from "../../runtime.js";
import { toolWorld, type ToolWorld } from "./testing/world.js";

let w: ToolWorld;
let cage: string;
beforeEach(() => {
  w = toolWorld();
  cage = w.home.addRole({ name: "Quarantined", position: 3 }).id;
  w.tables.add(quarantineConfig, { guildId: w.guild.id, roleId: cage });
  setQuarantineRole(w.guild.id, cage);
});
afterEach(() => {
  for (const member of Object.values(w.members)) markQuarantined(w.guild.id, member.id, false);
  setQuarantineRole(w.guild.id, null);
  clearAgentRuntimeForTests();
});

const at = (who: { id: string }) => `<@${who.id}>`;
const q = (who: { id: string }, hours = 0) => ({ member: at(who), reason: "raid account", hours });
const rolesOf = (who: { roles: { cache: Map<string, unknown> } }) => [...who.roles.cache.keys()].filter((id) => id !== w.guild.id);

describe("quarantine_member", () => {
  it("takes the roles on a card, with the asker as the moderator; the Undo gives them back at once", async () => {
    const step = await w.prepare("quarantine_member", q(w.members.member), w.members.mod);
    expect(step.prepared).toMatchObject({ risk: "confirm", effect: { punishes: true }, velocity: [{ kind: "punish" }] });
    expect(step.prepared.summary).toBe(`quarantine ${at(w.members.member)} until someone releases them (reason: raid account)`);
    const ran = await w.approve(step);
    expect(ran.ok).toBe(true);
    expect(rolesOf(w.members.member)).toEqual([cage]);
    expect(w.tables.rows(modCases)).toMatchObject([{ type: "quarantine", moderatorId: w.members.mod.id }]);

    const undone = await w.undo(ran, w.members.mod);
    expect(undone).toMatchObject({ ok: true, risk: "low" });
    expect(rolesOf(w.members.member)).toEqual([w.roles.member.id]);
    expect(w.tables.rows(modCases)[1]).toMatchObject({ type: "unquarantine", moderatorId: w.members.mod.id });
    // the audit log says who asked for each of the two, and why
    const reasons = w.rest.writes(new RegExp(`/members/${w.members.member.id}$`)).filter((call) => "roles" in call.body).map((call) => call.reason);
    expect(reasons).toEqual([expect.stringMatching(new RegExp(`^ZARU AI · ${w.members.mod.id} .* · raid account$`)), expect.stringMatching(new RegExp(`^ZARU AI · ${w.members.mod.id} .* · Undo of case #1$`))]);
  });

  it("says so when their DMs are closed, also on the case's post", async () => {
    const notes = () => w.discord.postsIn(w.channels.log.id).map((post) => post.embeds[0].fields.find((field: { name: string }) => field.name === "Note")?.value);
    expect((await w.run("quarantine_member", q(w.members.vip), w.members.mod)).outcome!.summary).not.toContain("DMs");
    w.rest.fail("POST", /^\/users\/@me\/channels$/, 50007);
    expect((await w.run("quarantine_member", q(w.members.member), w.members.mod)).outcome!.summary).toContain("their DMs are closed, so they didn't get it");
    expect(notes()).toEqual([undefined, "DM not delivered"]);
  });

  it("the Undo is refused when a role that comes back is above the presser, and when the quarantine changed", async () => {
    const helper = w.home.addRole({ name: "Senior", position: 6 });
    w.home.setRoles(w.members.member.id, [helper.id]);
    const ran = await w.run("quarantine_member", q(w.members.member), w.members.admin);
    // the kept role sits above the mod's own
    expect(await w.refusal("release_member", { member: at(w.members.member), reason: "" }, w.members.mod)).toContain("above your own top role");
    w.tables.rows(quarantines)[0]!.caseNumber = 77;
    expect(await w.undoRefusal(ran, w.members.admin)).toContain("Changed since");
  });

  it("a dangerous role coming back keeps the card on the Undo", async () => {
    const helper = w.home.addRole({ name: "Helper", position: 3, perms: ["ManageMessages"] });
    w.home.setRoles(w.members.member.id, [helper.id]);
    const ran = await w.run("quarantine_member", q(w.members.member), w.members.admin);
    const { prepared } = await w.prepareUndo(ran, w.members.admin);
    expect(prepared).toMatchObject({ risk: "confirm", effect: { grants: true, access: [`${at(w.members.member)} will gain back <@&${helper.id}>`] }, velocity: [{ kind: "grant" }] });
    expect((await w.prepare("release_member", { member: at(w.members.member), reason: "" }, w.members.admin)).prepared.velocity).toMatchObject([{ kind: "grant" }]);
  });

  it("a role mapped to staff since keeps the card on the Undo too", async () => {
    const team = w.home.addRole({ name: "Team", position: 3 });
    w.home.setRoles(w.members.member.id, [team.id]);
    const ran = await w.run("quarantine_member", q(w.members.member), w.members.admin);
    expect((await w.prepareUndo(ran, w.members.admin)).prepared.risk).toBe("low");
    w.home.mapRank(team.id, "mod");
    expect((await w.prepareUndo(ran, w.members.admin)).prepared).toMatchObject({ risk: "confirm", effect: { grants: true }, velocity: [{ kind: "grant" }] });
  });

  it("refuses the owner, bots, higher members and protected roles, and a server without a quarantine", async () => {
    const code = (who: { id: string }) => w.refusalCode("quarantine_member", q(who), w.members.mod);
    expect(await code(w.members.owner)).toBe("owner");
    expect(await code(w.members.bot)).toBe("protected");
    expect(await code(w.members.mod2)).toBe("hierarchy");
    w.settings.features.protectedRoleIds = [w.roles.vip.id];
    expect(await code(w.members.vip)).toBe("protected");
    w.tables.rows(quarantineConfig).length = 0;
    expect(await w.refusal("quarantine_member", q(w.members.member), w.members.mod)).toContain("/quarantine setup");
  });

  it("a second quarantine warns and has no Undo; a long one is 28 days", async () => {
    await w.run("quarantine_member", q(w.members.member), w.members.mod);
    const step = await w.prepare("quarantine_member", q(w.members.member, 8_760), w.members.mod);
    expect(step.prepared.warnings![0]).toContain("already quarantined");
    expect(step.prepared.summary).toMatch(/for (28d|4w)/);
    expect((await w.approve(step)).undoable).toBe(false);
  });

  it("a new end needs someone above every role that comes back, as a release does", async () => {
    const senior = w.home.addRole({ name: "Senior", position: 6 });
    w.home.setRoles(w.members.member.id, [senior.id]);
    await w.run("quarantine_member", q(w.members.member), w.members.admin);
    expect(await w.refusalCode("quarantine_member", q(w.members.member, 1), w.members.mod)).toBe("hierarchy");
    expect(w.tables.rows(quarantines)).toMatchObject([{ until: null, roleIds: [senior.id] }]);
    // whoever is above those roles can still change it
    const ran = await w.run("quarantine_member", q(w.members.member, 1), w.members.admin);
    expect(ran.ok).toBe(true);
    expect(w.tables.rows(quarantines)[0]!.until).toBeInstanceOf(Date);
  });
});

describe("a quarantine someone gave while the card waited", () => {
  it("isn't ended sooner by a shorter one, but one without an end still replaces it", async () => {
    const step = await w.prepare("quarantine_member", q(w.members.member, 1), w.members.mod);
    await w.run("quarantine_member", q(w.members.member), w.members.admin);
    const ran = await w.approve(step);
    expect(ran).toMatchObject({ ok: false, line: expect.stringContaining("quarantined until someone releases them by now (case #1), and this would end it sooner") });
    expect(w.tables.rows(quarantines)).toMatchObject([{ until: null, caseNumber: 1 }]);

    const timed = await w.prepare("quarantine_member", q(w.members.vip, 1), w.members.mod);
    const forever = await w.prepare("quarantine_member", q(w.members.vip), w.members.mod);
    await w.run("quarantine_member", q(w.members.vip, 48), w.members.admin);
    expect((await w.approve(timed)).ok).toBe(false);
    expect((await w.approve(forever)).ok).toBe(true);
    expect(w.tables.rows(quarantines).find((row) => row.userId === w.members.vip.id)).toMatchObject({ until: null });
  });

  it("a card that already named the running one may shorten it", async () => {
    await w.run("quarantine_member", q(w.members.member), w.members.admin);
    expect((await w.approve(await w.prepare("quarantine_member", q(w.members.member, 1), w.members.mod))).ok).toBe(true);
    expect(w.tables.rows(quarantines)[0]!.until).toBeInstanceOf(Date);
  });
});

describe("dangerous roles that come back", () => {
  it("count as one grant, for a release and for the Undo of a quarantine", async () => {
    const helpers = ["Helper", "Keeper"].map((name) => w.home.addRole({ name, position: 3, perms: ["ManageMessages"] }).id);
    w.home.setRoles(w.members.member.id, helpers);
    const ran = await w.run("quarantine_member", q(w.members.member), w.members.admin);
    const one = [{ kind: "grant", established: 1, fresh: 0 }];
    expect((await w.prepareUndo(ran, w.members.admin)).prepared).toMatchObject({ effect: { grants: true }, velocity: one });
    const release = { member: at(w.members.member), reason: "" };
    expect((await w.prepare("release_member", release, w.members.admin)).prepared).toMatchObject({ effect: { grants: true }, velocity: one });
    // ordinary roles count for nothing
    for (const id of helpers) w.home.setPerms(id, []);
    expect((await w.prepare("release_member", release, w.members.admin)).prepared.velocity).toBeUndefined();
  });
});

describe("someone in quarantine", () => {
  it("keeps the rank of the roles that come back, for whoever acts on them", async () => {
    const { owner, admin, mod, member } = w.members;
    expect((await w.run("quarantine_member", q(admin), owner)).ok).toBe(true);
    for (const [tool, input] of [
      ["warn_member", { member: at(admin), reason: "x" }],
      ["timeout_member", { member: at(admin), minutes: 10, reason: "" }],
      ["kick_member", { member: at(admin), reason: "" }],
    ] as const) expect(await w.refusal(tool, input, mod), tool).toContain(`gets <@&${w.roles.admin.id}> back after it`);
    expect((await w.prepare("kick_member", { member: at(admin), reason: "" }, owner)).prepared.risk).toBe("confirm");
    // roles below the mod's own change nothing
    expect((await w.run("quarantine_member", q(member), mod)).ok).toBe(true);
    expect((await w.run("kick_member", { member: at(member), reason: "" }, mod)).ok).toBe(true);
  });
});

describe("release_member", () => {
  it("lifts it on a card that names the roles coming back; the Undo quarantines again on a card", async () => {
    await w.run("quarantine_member", q(w.members.member), w.members.mod);
    const step = await w.prepare("release_member", { member: at(w.members.member), reason: "cleared" }, w.members.mod2);
    expect(step.prepared).toMatchObject({ risk: "confirm", effect: { lowers: true, restores: false, access: [`${at(w.members.member)} will gain back <@&${w.roles.member.id}>`] } });
    expect(step.prepared.warnings).toEqual(["🧾 case #1: raid account"]);
    const ran = await w.approve(step);
    expect(rolesOf(w.members.member)).toEqual([w.roles.member.id]);
    expect(w.rest.writes(/\/members\//).filter((call) => "roles" in (call.body ?? {})).at(-1)!.reason).toMatch(new RegExp(`^ZARU AI · ${w.members.mod2.id} .* · cleared$`));
    expect(await w.undo(ran, w.members.mod2)).toMatchObject({ ok: true, risk: "confirm" });
    expect(rolesOf(w.members.member)).toEqual([cage]);
  });

  it("ending it for someone who left takes the same rank, as they come back quarantined", async () => {
    const senior = w.home.addRole({ name: "Senior", position: 6 });
    w.home.setRoles(w.members.member.id, [senior.id]);
    await w.run("quarantine_member", q(w.members.member), w.members.admin);
    w.guild.members.cache.delete(w.members.member.id);
    w.rest.fail("GET", new RegExp(`/members/${w.members.member.id}$`), 10007);
    expect(await w.refusalCode("release_member", { member: at(w.members.member), reason: "" }, w.members.mod)).toBe("hierarchy");
  });

  it("Approve refuses when a role that comes back can do more than when the card was made", async () => {
    const helper = w.home.addRole({ name: "Helper", position: 3 });
    w.home.setRoles(w.members.member.id, [helper.id]);
    await w.run("quarantine_member", q(w.members.member), w.members.mod);
    const step = await w.prepare("release_member", { member: at(w.members.member), reason: "" }, w.members.mod2);
    w.home.setPerms(helper.id, ["AttachFiles"]);
    const ran = await w.approve(step);
    expect(ran.ok).toBe(false);
    expect(ran.line).toContain("isn't what the card showed");
    expect(rolesOf(w.members.member)).toEqual([cage]);
  });

  it("is refused for someone who isn't quarantined", async () => {
    expect(await w.refusalCode("release_member", { member: at(w.members.member), reason: "" }, w.members.mod)).toBe("invalid");
  });
});
