import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { memberDailyMessages, modCases } from "@knox/db";
import { dayKeyAgo } from "../../../stats.js";
import { clearAgentRuntimeForTests } from "../../runtime.js";
import { discordError } from "../../testing/fakes.js";
import { toolNamed, toolWorld, type ToolWorld } from "./testing/world.js";

let w: ToolWorld;
beforeEach(() => {
  w = toolWorld();
});
afterEach(() => clearAgentRuntimeForTests());

const at = (who: { id: string }) => `<@${who.id}>`;
const cases = (type?: string) => w.tables.rows(modCases).filter((c) => !type || c.type === type);
const timeout = (who: { id: string }, minutes = 60) => ({ member: at(who), minutes, reason: "spam" });
const warn = (who: { id: string }, reason = "rude") => ({ member: at(who), reason });

describe("who can be punished", () => {
  it("never the owner, ZARU, a bot, oneself, or someone at or above the asker", async () => {
    const { mod, mod2, admin, bot, boss } = w.members;
    const code = (who: { id: string }, asker = mod) => w.refusalCode("timeout_member", timeout(who), asker);
    expect(await code(w.members.owner)).toBe("owner");
    expect(await code(w.me)).toBe("protected");
    expect(await code(bot)).toBe("protected");
    expect(await code(mod)).toBe("self");
    expect(await code(mod2)).toBe("hierarchy");
    expect(await code(admin)).toBe("hierarchy");
    expect(await w.refusal("timeout_member", timeout(admin), mod)).toContain("doesn't let anyone time out an administrator");
    // above ZARU: the asker outranks them, Discord won't let ZARU touch them
    expect(await code(boss, w.members.owner)).toBe("hierarchy");
  });

  it("never someone with a protected role, for warn, timeout, kick and nickname", async () => {
    w.settings.features.protectedRoleIds = [w.roles.vip.id];
    const vip = at(w.members.vip);
    expect(await w.refusalCode("warn_member", { member: vip, reason: "" }, w.members.admin)).toBe("protected");
    expect(await w.refusalCode("timeout_member", timeout(w.members.vip), w.members.admin)).toBe("protected");
    expect(await w.refusalCode("kick_member", { member: vip, reason: "" }, w.members.admin)).toBe("protected");
    expect(await w.refusalCode("set_nickname", { member: vip, nickname: "x" }, w.members.admin)).toBe("protected");
  });

  it("needs the exact name, and an id the turn has seen", async () => {
    expect((await w.prepare("kick_member", { member: "plainuser", reason: "" }, w.members.mod)).prepared.targets[0]!.id).toBe(w.members.member.id);
    expect(await w.refusalCode("kick_member", { member: "plainus", reason: "" }, w.members.mod)).toBe("not_found");
    expect(await w.refusalCode("kick_member", { member: w.members.member.id, reason: "" }, w.members.mod, { seenIds: new Set() })).toBe("not_found");
  });
});

describe("timeout_member", () => {
  it("tells the model what to do with more than 28 days", () => {
    const { description } = toolNamed("timeout_member");
    expect(description).toContain("28 days is Discord's limit");
    expect(description).toContain("never shorten it silently");
  });

  it("always waits for a card, makes a case and tells them", async () => {
    const step = await w.prepare("timeout_member", timeout(w.members.member), w.members.mod);
    expect(step.prepared).toMatchObject({ risk: "confirm", effect: { punishes: true }, velocity: [{ kind: "punish", established: 1 }], summary: `time out ${at(w.members.member)} for 1h (reason: spam)` });
    const ran = await w.approve(step);
    expect(ran.line).toMatch(new RegExp(`^✅ timed out ${at(w.members.member)} until <t:\\d+:f> \\(case #1\\)$`));
    expect(cases("mute")).toMatchObject([{ caseNumber: 1, moderatorId: w.members.mod.id, targetId: w.members.member.id, active: true }]);
    expect(w.discord.dmsTo(w.members.member.id).length).toBe(1);
    expect(w.rest.find("PATCH", new RegExp(`/members/${w.members.member.id}$`))!.reason).toMatch(new RegExp(`^ZARU AI · ${w.members.mod.id}`));
  });

  it("the card shows the whole reason, with links nobody can click", async () => {
    const reason = `${"long ".repeat(60)}see https://example.com/rules`;
    const step = await w.prepare("timeout_member", { ...timeout(w.members.member), reason }, w.members.mod);
    expect(step.prepared.summary).toContain("see https:⁄⁄example.com/rules)");
    await w.approve(step);
    expect(cases("mute")[0]!.reason).toContain("https:⁄⁄example.com/rules");
  });

  it("its Undo ends it at once; refused after an admin changed the end", async () => {
    const ran = await w.run("timeout_member", timeout(w.members.member), w.members.mod);
    const undone = await w.undo(ran, w.members.mod);
    expect(undone).toMatchObject({ ok: true, risk: "low" });
    expect(w.members.member.communicationDisabledUntil).toBeNull();
    expect(cases("mute")[0]!.active).toBe(false);

    const again = await w.run("timeout_member", timeout(w.members.vip), w.members.mod);
    await w.members.vip.timeout(3 * 3_600_000, "admin");
    expect(await w.undoRefusal(again, w.members.mod)).toContain("Changed since");
  });

  it("over a running timeout, its Undo puts the earlier end back", async () => {
    await w.members.member.timeout(3 * 3_600_000, "by hand");
    const until = w.members.member.communicationDisabledUntilTimestamp!;
    const step = await w.prepare("timeout_member", timeout(w.members.member, 10), w.members.mod);
    expect(step.prepared.warnings![0]).toContain("already timed out");
    const undone = await w.undo(await w.approve(step), w.members.mod);
    // longer again than now: that is a punishment, so it waits for a card
    expect(undone).toMatchObject({ ok: true, risk: "confirm" });
    expect(Math.abs(w.members.member.communicationDisabledUntilTimestamp! - until)).toBeLessThan(5_000);
  });

  it("is refused when they have left, and when Approve finds them promoted", async () => {
    const step = await w.prepare("timeout_member", timeout(w.members.member), w.members.mod);
    w.home.setRoles(w.members.member.id, [w.roles.admin.id]);
    expect((await w.approve(step)).ok).toBe(false);
    const other = await w.prepare("timeout_member", timeout(w.members.vip), w.members.mod);
    w.home.removeMember(w.members.vip.id);
    expect((await w.approve(other)).ok).toBe(false);
    expect(cases()).toEqual([]);
  });
});

describe("a timeout someone gave while the card waited", () => {
  const HOUR = 3_600_000;

  it("isn't ended sooner by a shorter one, but a longer one still goes on", async () => {
    const step = await w.prepare("timeout_member", timeout(w.members.member, 10), w.members.mod);
    await w.members.member.timeout(24 * HOUR, "admin");
    const until = w.members.member.communicationDisabledUntilTimestamp;
    const ran = await w.approve(step);
    expect(ran).toMatchObject({ ok: false, line: expect.stringContaining("would end it sooner") });
    expect(w.members.member.communicationDisabledUntilTimestamp).toBe(until);

    const longer = await w.prepare("timeout_member", timeout(w.members.vip, 24 * 60), w.members.mod);
    await w.members.vip.timeout(HOUR, "admin");
    expect((await w.approve(longer)).ok).toBe(true);
  });

  it("a card that already named the running one may shorten it", async () => {
    await w.members.member.timeout(24 * HOUR, "admin");
    expect((await w.approve(await w.prepare("timeout_member", timeout(w.members.member, 10), w.members.mod))).ok).toBe(true);
    expect(w.members.member.communicationDisabledUntilTimestamp!).toBeLessThan(Date.now() + HOUR);
  });

  it("isn't lifted by a card about the one before", async () => {
    await w.run("timeout_member", timeout(w.members.member, 10), w.members.mod);
    const step = await w.prepare("remove_timeout", { member: at(w.members.member), reason: "" }, w.members.mod2);
    await w.members.member.timeout(24 * HOUR, "admin");
    const ran = await w.approve(step);
    expect(ran).toMatchObject({ ok: false, line: expect.stringContaining("timeout runs until") });
    expect(w.members.member.isCommunicationDisabled()).toBe(true);
  });
});

describe("remove_timeout", () => {
  it("lifts a punishment: a card with the case, and the Undo puts the rest of the time back on a card", async () => {
    await w.run("timeout_member", timeout(w.members.member), w.members.mod);
    const step = await w.prepare("remove_timeout", { member: at(w.members.member), reason: "said sorry" }, w.members.mod2);
    expect(step.prepared).toMatchObject({ risk: "confirm", effect: { lowers: true, restores: false } });
    expect(step.prepared.warnings).toEqual(["🧾 case #1: spam"]);
    const ran = await w.approve(step);
    expect(ran.ok).toBe(true);
    expect(w.members.member.isCommunicationDisabled()).toBe(false);
    const undone = await w.undo(ran, w.members.mod2);
    expect(undone).toMatchObject({ ok: true, risk: "confirm" });
    expect(w.members.member.isCommunicationDisabled()).toBe(true);
  });

  it("is refused when nobody timed them out", async () => {
    expect(await w.refusalCode("remove_timeout", { member: at(w.members.member), reason: "" }, w.members.mod)).toBe("invalid");
  });
});

describe("kick_member", () => {
  it("kicks after a card, with no Undo", async () => {
    const step = await w.prepare("kick_member", { member: at(w.members.member), reason: "raid" }, w.members.mod);
    expect(step.prepared).toMatchObject({ risk: "confirm", irreversible: "they can rejoin with an invite", velocity: [{ kind: "kick" }] });
    const ran = await w.approve(step);
    expect(ran).toMatchObject({ ok: true, undoable: false });
    expect(w.guild.members.cache.has(w.members.member.id)).toBe(false);
    expect(cases("kick")).toHaveLength(1);
  });
});

describe("kick_member with their messages (a softban)", () => {
  const softban = (who: { id: string }, days = 1) => ({ member: at(who), reason: "raid", delete_message_days: days });
  const wrote = (messages: number) => w.tables.add(memberDailyMessages, { guildId: w.guild.id, userId: w.members.member.id, day: dayKeyAgo(0), messages });

  it("bans and unbans on a card, and counts as a ban and as the messages it deletes", async () => {
    wrote(40);
    const step = await w.prepare("kick_member", softban(w.members.member, 2), w.members.mod);
    expect(step.prepared).toMatchObject({ risk: "confirm", effect: { punishes: true }, velocity: [{ kind: "ban", established: 1 }, { kind: "messages", established: 40 }] });
    expect(step.prepared.summary).toBe(`remove ${at(w.members.member)} and delete their last 2 days of messages; they may rejoin (reason: raid)`);
    const ran = await w.approve(step);
    expect(ran).toMatchObject({ ok: true, undoable: false, line: `✅ removed ${at(w.members.member)} and deleted their last 2 days of messages (case #1)` });
    expect(w.rest.find("PUT", /\/bans\//)!.body).toMatchObject({ delete_message_seconds: 2 * 86_400 });
    expect(w.home.raw.bans.size).toBe(0);
    expect(cases()).toMatchObject([{ type: "kick", active: false }]);
  });

  it("never someone of their own rank", async () => {
    expect(await w.refusalCode("kick_member", softban(w.members.mod2), w.members.mod)).toBe("hierarchy");
  });

  it("takes Ban Members, and obeys a /safety deny of /ban, while a plain kick still works", async () => {
    w.home.override("ban", "deny", { userId: w.members.mod.id });
    expect(await w.refusal("kick_member", softban(w.members.member), w.members.mod)).toContain("/ban");
    expect((await w.prepare("kick_member", { member: at(w.members.member), reason: "" }, w.members.mod)).prepared.risk).toBe("confirm");
    w.home.setPerms(w.roles.mod.id, ["KickMembers", "ManageMessages"]);
    expect(await w.refusalCode("kick_member", softban(w.members.member), w.members.mod2)).toBe("asker_permission");
  });

  it("is refused for a mod without 2FA where the server asks for it", async () => {
    clearAgentRuntimeForTests();
    w = toolWorld({ mfa: true });
    expect(await w.refusal("kick_member", softban(w.members.member), w.members.mod)).toContain("requires 2FA");
  });

  it("is refused when nobody can tell how many messages it would delete", async () => {
    vi.spyOn(w.client.db, "select").mockImplementation(() => {
      throw new Error("down");
    });
    expect(await w.refusalCode("kick_member", softban(w.members.member), w.members.mod)).toBe("limit");
  });
});

describe("a member whose DMs are closed", () => {
  const notes = () => w.discord.postsIn(w.channels.log.id).map((post) => post.embeds[0].fields.find((field: { name: string }) => field.name === "Note")?.value);

  it.each([
    ["warn_member", { reason: "rude" }],
    ["timeout_member", { minutes: 60, reason: "spam" }],
  ])("%s says so in the answer and on the case's post", async (tool, input) => {
    const told = await w.run(tool, { member: at(w.members.vip), ...input }, w.members.mod);
    expect(told.outcome!.summary).not.toContain("DMs");
    w.rest.fail("POST", /^\/users\/@me\/channels$/, 50007);
    const untold = await w.run(tool, { member: at(w.members.member), ...input }, w.members.mod);
    expect(untold).toMatchObject({ ok: true });
    expect(untold.outcome!.summary).toContain("their DMs are closed, so they didn't get it");
    expect(notes()).toEqual([undefined, "DM not delivered"]);
  });
});

describe("warn_member", () => {
  beforeEach(() => {
    Object.assign(w.settings.moderation, { warnEscalation: true, warnWindowDays: 7, warnMuteAt: 3, warnMuteMinutes: 30, warnKickAt: 5, warnBanAt: 0 });
  });

  it("below a threshold it runs at once and counts as a punishment", async () => {
    const step = await w.prepare("warn_member", warn(w.members.member), w.members.mod);
    expect(step.prepared).toMatchObject({ risk: "low", effect: { punishes: false }, velocity: [{ kind: "punish" }] });
    const ran = await w.run("warn_member", warn(w.members.member), w.members.mod);
    expect(ran.line).toBe(`✅ warned ${at(w.members.member)} (case #1)`);
    expect(ran.undoable).toBe(true);
  });

  it("the warn that reaches a threshold says what follows and waits for a card", async () => {
    await w.run("warn_member", warn(w.members.member), w.members.mod);
    await w.run("warn_member", warn(w.members.member), w.members.mod);
    const step = await w.prepare("warn_member", warn(w.members.member), w.members.mod);
    expect(step.prepared).toMatchObject({ risk: "confirm", effect: { punishes: true } });
    expect(step.prepared.summary).toContain("ZARU will then time them out for 30m automatically (3 warns in 7 days)");
    const ran = await w.approve(step);
    expect(ran.summary).toContain("time them out");
    expect(ran.line).toContain("auto-muted for 30 min");
    expect(w.members.member.isCommunicationDisabled()).toBe(true);
    // taking back only the warn would hide why the timeout is there
    expect(ran.undoable).toBe(false);
  });

  it("Approve refuses when other warns made the automatic punishment a harsher one", async () => {
    w.settings.moderation.warnBanAt = 4;
    for (const reason of ["one", "two"]) await w.run("warn_member", warn(w.members.member, reason), w.members.mod);
    const step = await w.prepare("warn_member", warn(w.members.member, "three"), w.members.mod);
    w.tables.add(modCases, { guildId: w.guild.id, caseNumber: 9, type: "warn", targetId: w.members.member.id, moderatorId: w.members.mod2.id, reason: "meanwhile" });
    const ran = await w.approve(step);
    expect(ran).toMatchObject({ ok: false, line: expect.stringContaining("this warn would now ban them") });
    expect(w.home.raw.bans.size).toBe(0);
    expect(cases("warn")).toHaveLength(3);
  });

  it("a warn whose automatic timeout is shorter than the timeout on the same card leaves both to run", async () => {
    for (const reason of ["one", "two"]) await w.run("warn_member", warn(w.members.member, reason), w.members.mod);
    const steps = [await w.prepare("warn_member", warn(w.members.member, "three"), w.members.mod), await w.prepare("timeout_member", timeout(w.members.member, 60), w.members.mod)];
    for (const step of steps) expect((await w.approve(step)).ok).toBe(true);
    expect(w.members.member.communicationDisabledUntilTimestamp!).toBeGreaterThan(Date.now() + 45 * 60_000);
  });

  it("says so when the automatic punishment couldn't be confirmed, and offers no Undo", async () => {
    w.settings.moderation.warnBanAt = 1;
    w.rest.fail("PUT", /\/bans\//, 50013);
    const ran = await w.run("warn_member", warn(w.members.member), w.members.mod);
    expect(ran).toMatchObject({ ok: true, undoable: false });
    expect(ran.line).toBe(`✅ warned ${at(w.members.member)} (case #1); I couldn't confirm the automatic ban, so check them`);
  });

  it("two warns prepared at the same count: the second one learns the risk rose and waits for a tap", async () => {
    w.tables.add(modCases, { guildId: w.guild.id, caseNumber: 1, type: "warn", targetId: w.members.member.id, moderatorId: w.members.mod.id, reason: "old" });
    const both = await Promise.all([w.run("warn_member", warn(w.members.member, "one"), w.members.mod), w.run("warn_member", warn(w.members.member, "two"), w.members.mod2)]);
    expect(both.filter((r) => r.ok)).toHaveLength(1);
    expect(both.find((r) => !r.ok)!.line).toContain("needs a tap on a card");
    expect(cases("warn")).toHaveLength(2);
    expect(w.members.member.isCommunicationDisabled()).toBe(false);
  });

  it("its Undo voids the case: it says who did it and no longer counts", async () => {
    await w.run("warn_member", warn(w.members.member), w.members.mod);
    const second = await w.run("warn_member", warn(w.members.member, "second"), w.members.mod);
    const undone = await w.undo(second, w.members.mod);
    expect(undone).toMatchObject({ ok: true, risk: "low" });
    expect(cases("warn")[1]).toMatchObject({ active: false, reason: expect.stringMatching(new RegExp(`^\\[void by ${w.members.mod.id} \\d{4}-\\d\\d-\\d\\d\\] second$`)) });
    // one warn left: the next one is the second, not the third
    expect((await w.prepare("warn_member", warn(w.members.member), w.members.mod)).prepared.risk).toBe("low");
  });

  it("its Undo is refused when a newer case exists for them, and only ever voids a warn", async () => {
    const ran = await w.run("warn_member", warn(w.members.member), w.members.mod);
    const row = w.tables.add(modCases, { guildId: w.guild.id, caseNumber: 9, type: "mute", targetId: w.members.member.id, moderatorId: w.members.admin.id, reason: "later" });
    expect(await w.undoRefusal(ran, w.members.mod)).toContain("case #9 is newer");
    w.tables.rows(modCases).splice(w.tables.rows(modCases).indexOf(row), 1);
    cases("warn")[0]!.type = "ban";
    expect(await w.undoRefusal(ran, w.members.mod)).toContain("isn't that warn");
  });
});

describe("set_nickname", () => {
  it("drops extra spaces as Discord does, so the Undo knows the name", async () => {
    const ran = await w.run("set_nickname", { member: at(w.members.vip), nickname: " Big   Bob " }, w.members.admin);
    expect(w.members.vip.nickname).toBe("Big Bob");
    expect(await w.undo(ran, w.members.admin)).toMatchObject({ ok: true });
  });

  it("an admin renames someone, anyone listed renames themselves, and the Undo checks for changes", async () => {
    const ran = await w.run("set_nickname", { member: at(w.members.vip), nickname: "Sunny" }, w.members.admin);
    expect(ran).toMatchObject({ ok: true, undoable: true });
    expect(w.members.vip.nickname).toBe("Sunny");
    expect(await w.undo(ran, w.members.admin)).toMatchObject({ ok: true, risk: "low" });
    expect(w.members.vip.nickname).toBe("Very Important");

    const other = await w.run("set_nickname", { member: at(w.members.member), nickname: "A" }, w.members.admin);
    await w.members.member.setNickname("by hand");
    expect(await w.undoRefusal(other, w.members.admin)).toContain("another nickname");
    expect((await w.prepare("set_nickname", { member: "me", nickname: "Boss" }, w.members.admin)).prepared.risk).toBe("low");
  });

  it("refuses the owner, a mod, and a name that changes nothing", async () => {
    expect(await w.refusalCode("set_nickname", { member: at(w.members.owner), nickname: "x" }, w.members.admin)).toBe("owner");
    expect(await w.refusalCode("set_nickname", { member: "me", nickname: "x" }, w.members.owner)).toBe("owner");
    expect(await w.refusal("set_nickname", { member: "me", nickname: "x" }, w.members.mod)).toContain("admin");
    const plain = w.home.addMember({ username: "plain" });
    expect(await w.refusalCode("set_nickname", { member: at(plain), nickname: "" }, w.members.admin)).toBe("invalid");
    expect(await w.refusalCode("set_nickname", { member: at(w.members.member), nickname: "x".repeat(33) }, w.members.admin)).toBe("invalid");
  });
});

describe("a Discord refusal", () => {
  it("is a failed step with a readable reason, not a crash", async () => {
    w.rest.on("PATCH", new RegExp(`/members/${w.members.member.id}$`), () => {
      throw discordError(50013, "Missing Permissions");
    });
    const ran = await w.run("timeout_member", timeout(w.members.member), w.members.mod);
    expect(ran.ok).toBe(false);
    expect(ran.line).toMatch(/^❌ /);
  });
});
