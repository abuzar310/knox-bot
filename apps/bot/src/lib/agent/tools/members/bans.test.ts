import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { memberDailyMessages, modCases } from "@knox/db";
import { dayKeyAgo } from "../../../stats.js";
import { clearAgentRuntimeForTests } from "../../runtime.js";
import { toolWorld, type ToolWorld } from "./testing/world.js";

let w: ToolWorld;
beforeEach(() => {
  w = toolWorld();
});
afterEach(() => clearAgentRuntimeForTests());

const at = (who: { id: string }) => `<@${who.id}>`;
const ban = (user: string, over: Record<string, unknown> = {}) => ({ user, reason: "scam", delete_message_days: 0, duration_hours: 0, ...over });
const cases = (type?: string) => w.tables.rows(modCases).filter((c) => !type || c.type === type);

describe("ban_user", () => {
  it("a mod with Ban Members bans through a card; without it they are refused", async () => {
    const step = await w.prepare("ban_user", ban(at(w.members.member), { delete_message_days: 1 }), w.members.mod);
    expect(step.prepared).toMatchObject({ risk: "confirm", effect: { punishes: true }, velocity: [{ kind: "ban" }], irreversible: expect.stringContaining("messages") });
    const ran = await w.approve(step);
    expect(ran.line).toBe(`✅ banned ${at(w.members.member)} (case #1)`);
    expect(w.rest.find("PUT", /\/bans\//)!.body).toMatchObject({ delete_message_seconds: 86_400 });
    expect(cases("ban")).toMatchObject([{ active: true, durationMs: null, moderatorId: w.members.mod.id }]);

    w.home.setPerms(w.roles.mod.id, ["KickMembers", "ModerateMembers"]);
    expect(await w.refusal("ban_user", ban(at(w.members.vip)), w.members.mod)).toContain("Ban Members");
    expect(await w.refusal("unban_user", { user: w.members.member.id, reason: "" }, w.members.mod)).toContain("Ban Members");
  });

  it("counts the messages it deletes of a long-time member, and none of a new account", async () => {
    const joined = w.home.addMember({ username: "raider", joinedAt: Date.now() - 60_000 });
    for (const who of [w.members.member, joined]) w.tables.add(memberDailyMessages, { guildId: w.guild.id, userId: who.id, day: dayKeyAgo(0), messages: 40 });
    const charges = async (who: { id: string }, days: number) => (await w.prepare("ban_user", ban(at(who), { delete_message_days: days }), w.members.mod)).prepared.velocity;
    expect(await charges(w.members.member, 7)).toEqual([{ kind: "ban", established: 1, fresh: 0 }, { kind: "messages", established: 40, fresh: 0 }]);
    expect(await charges(w.members.member, 0)).toEqual([{ kind: "ban", established: 1, fresh: 0 }]);
    expect(await charges(joined, 7)).toEqual([{ kind: "ban", established: 0, fresh: 1 }]);
  });

  it("refuses the owner, ZARU, bots, higher members and protected roles", async () => {
    const code = (who: { id: string }) => w.refusalCode("ban_user", ban(at(who)), w.members.mod);
    w.settings.features.protectedRoleIds = [w.roles.vip.id];
    expect(await code(w.members.owner)).toBe("owner");
    expect(await code(w.me)).toBe("protected");
    expect(await code(w.members.bot)).toBe("protected");
    expect(await code(w.members.mod2)).toBe("hierarchy");
    expect(await code(w.members.admin)).toBe("hierarchy");
    expect(await code(w.members.vip)).toBe("protected");
  });

  it("bans someone who isn't here only when Discord says so; any other answer refuses", async () => {
    const gone = w.discord.addUser({ username: "raider" });
    const step = await w.prepare("ban_user", ban(gone), w.members.mod);
    expect(step.prepared.warnings).toEqual(["ℹ️ They aren't on the server."]);
    expect(step.prepared.targets).toMatchObject([{ kind: "user", id: gone }]);
    expect((await w.approve(step)).ok).toBe(true);
    expect(w.home.raw.bans.has(gone)).toBe(true);

    const other = w.discord.addUser({ username: "unknown" });
    w.rest.fail("GET", new RegExp(`/members/${other}$`), 50001);
    await expect(w.prepare("ban_user", ban(other), w.members.mod)).rejects.toThrow();
    expect(w.home.raw.bans.has(other)).toBe(false);
  });

  it("a temporary ban writes its length on the case, or says that it will not end", async () => {
    const ran = await w.run("ban_user", ban(at(w.members.member), { duration_hours: 48 }), w.members.mod);
    expect(ran.line).toContain("for 2d");
    expect(cases("ban")).toMatchObject([{ durationMs: 48 * 3_600_000, active: true }]);
    w.tables.refuse(modCases);
    const lost = await w.run("ban_user", ban(at(w.members.vip), { duration_hours: 1 }), w.members.mod);
    expect(lost.line).toContain("will NOT end by itself");
  });

  it("refuses a second ban of someone banned for good", async () => {
    const id = w.home.addBan({ username: "old" }, "before");
    expect(await w.refusalCode("ban_user", ban(id), w.members.mod)).toBe("invalid");
    expect(await w.refusal("ban_user", ban(id, { duration_hours: 1 }), w.members.mod)).toContain("without an end date");
  });

  it("its Undo unbans at once, unless a newer ban case came since", async () => {
    const ran = await w.run("ban_user", ban(at(w.members.member)), w.members.mod);
    const undone = await w.undo(ran, w.members.mod);
    expect(undone).toMatchObject({ ok: true, risk: "low" });
    expect(w.home.raw.bans.size).toBe(0);
    expect(cases("ban")[0]!.active).toBe(false);
    expect(cases("unban")).toHaveLength(1);

    const again = await w.run("ban_user", ban(at(w.members.vip)), w.members.mod);
    w.tables.add(modCases, { guildId: w.guild.id, caseNumber: 50, type: "ban", targetId: w.members.vip.id, moderatorId: w.members.admin.id, reason: "again" });
    expect(await w.undoRefusal(again, w.members.mod)).toContain("newer ban");
  });

  it("four bans a minute are fine, the fifth is held", async () => {
    const people = Array.from({ length: 5 }, (_, i) => w.home.addMember({ username: `raider${i}` }));
    const ran = [];
    for (const person of people) ran.push(await w.run("ban_user", ban(at(person)), w.members.mod).catch((err: Error) => ({ ok: false, line: err.message })));
    expect(ran.map((r) => r.ok)).toEqual([true, true, true, true, false]);
  });
});

describe("a ban someone gave while the card waited", () => {
  const until = () => cases("ban").map((c) => c.durationMs);
  const HOUR = 3_600_000;

  it("isn't ended sooner by a shorter one; a permanent one still replaces it", async () => {
    const [short, forever] = [await w.prepare("ban_user", ban(at(w.members.member), { duration_hours: 1 }), w.members.mod), await w.prepare("ban_user", ban(at(w.members.member)), w.members.mod)];
    expect((await w.run("ban_user", ban(at(w.members.member), { duration_hours: 72 }), w.members.admin)).ok).toBe(true);
    const ran = await w.approve(short);
    expect(ran).toMatchObject({ ok: false, line: expect.stringContaining("(case #1), and this would end it sooner") });
    expect(until()).toEqual([72 * HOUR]);
    expect((await w.approve(forever)).ok).toBe(true);
    expect(cases("ban").filter((c) => c.active)).toMatchObject([{ durationMs: null }]);
  });

  it("a card that already named the running one may shorten it", async () => {
    await w.run("ban_user", ban(at(w.members.member), { duration_hours: 72 }), w.members.admin);
    const step = await w.prepare("ban_user", ban(at(w.members.member), { duration_hours: 1 }), w.members.mod);
    expect((await w.approve(step)).ok).toBe(true);
    expect(cases("ban").filter((c) => c.active)).toMatchObject([{ durationMs: HOUR }]);
  });
});

describe("unban_user", () => {
  it("shows the ban's case on a card and lifts it; the Undo bans again on a card", async () => {
    await w.run("ban_user", ban(at(w.members.member)), w.members.mod);
    const step = await w.prepare("unban_user", { user: "plainuser", reason: "appeal" }, w.members.mod2);
    expect(step.prepared).toMatchObject({ risk: "confirm", effect: { lowers: true, restores: false }, warnings: ["🧾 case #1: scam"] });
    const ran = await w.approve(step);
    expect(ran.ok).toBe(true);
    expect(w.home.raw.bans.size).toBe(0);
    const undone = await w.undo(ran, w.members.mod2);
    expect(undone).toMatchObject({ ok: true, risk: "confirm" });
    expect(w.home.raw.bans.has(w.members.member.id)).toBe(true);
  });

  it("asks when two banned people share the name, and refuses who isn't banned", async () => {
    w.home.addBan({ username: "twin" });
    w.home.addBan({ username: "twin" });
    expect(await w.refusalCode("unban_user", { user: "twin", reason: "" }, w.members.mod)).toBe("ambiguous");
    expect(await w.refusalCode("unban_user", { user: "nobody", reason: "" }, w.members.mod)).toBe("not_found");
    expect(await w.refusalCode("unban_user", { user: w.members.member.id, reason: "" }, w.members.mod)).toBe("invalid");
  });
});
