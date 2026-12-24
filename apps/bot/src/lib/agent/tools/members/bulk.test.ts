import type { GuildMember } from "discord.js";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { applyMigrations, createDb, guilds, memberDailyMessages, modCases, type KnoxDb, type KnoxPool } from "@knox/db";
import { sql } from "drizzle-orm";
import { createCase, createCases } from "../../../../modules/moderation/lib/cases.js";
import { dayKeyAgo } from "../../../stats.js";
import { loadGovernance } from "../../governance/policy-cache.js";
import { clearAgentRuntimeForTests } from "../../runtime.js";
import { createdRegistry } from "../../step.js";
import { contextFor, discordError, nextId } from "../../testing/fakes.js";
import type { Prepared } from "../../types.js";
import { checkPlanVelocity } from "../../velocity.js";
import { toolWorld, type ToolWorld } from "./testing/world.js";

vi.mock("./index.js", async (original) => {
  const real = await original<typeof import("./index.js")>();
  return { ...real, MEMBER_TOOLS: [...real.MEMBER_TOOLS, ...(await import("./bulk.js")).BULK_TOOLS] };
});

const SERVER = process.env.TEST_DATABASE_URL;
if (process.env.CI && !SERVER) throw new Error("TEST_DATABASE_URL must be set in CI: without it every test here that needs Postgres is skipped");
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
let w: ToolWorld;
beforeEach(() => void (w = toolWorld()));
afterEach(() => {
  clearAgentRuntimeForTests();
  vi.restoreAllMocks();
});

const bulk = (over: Record<string, unknown> = {}) => ({
  action: "ban", members: [] as string[], joined_within_minutes: 0, account_younger_than_days: 0, name_contains: "", has_role: "", no_avatar: false, limit: 200, minutes: 0, delete_message_days: 0, reason: "", ...over,
});
const raid = bulk({ joined_within_minutes: 10 });
const list = (action: string, people: readonly { id: string }[], over: Record<string, unknown> = {}) => bulk({ action, members: people.map((m) => `<@${m.id}>`), ...(action === "timeout" ? { minutes: 60 } : {}), ...over });
/** joined `ago` ms ago; `old`: they have been here for a month */
const joins = (n: number, name = "raider", ago = MINUTE) => Array.from({ length: n }, (_, i) => w.home.addMember({ id: nextId(Date.now() - HOUR), username: `${name}${i}`, joinedAt: Date.now() - ago - i * 1_000 }));
const regulars = (n: number, name = "regular") => joins(n, name, 30 * 24 * HOUR);
const bulkBanRights = () => w.home.setPerms(w.roles.mod.id, [...w.roles.mod.permissions.toArray(), "ManageGuild"]);
const banned = () => [...w.home.raw.bans.keys()].sort();
const ids = (people: readonly { id: string }[]) => people.map((m) => m.id).sort();
const cases = () => w.tables.rows(modCases).map((row) => [row.caseNumber, row.type, row.targetId, row.active]);
const logPosts = () => w.discord.postsIn(w.channels.log.id);
const bulkBans = () => w.rest.writes(/bulk-ban$/);

describe("a raid of 40 new accounts", () => {
  let raiders: GuildMember[];
  beforeEach(() => {
    raiders = joins(40);
    // all of these joined in the same ten minutes
    w.home.addMember({ username: "newmod", roles: [w.roles.mod.id], joinedAt: Date.now() - MINUTE });
    w.home.addMember({ username: "newbot", bot: true, joinedAt: Date.now() - MINUTE - 500 });
    bulkBanRights();
  });

  it("gives the server owner one card with all 40, one post and an Undo that unbans them all", async () => {
    const step = await w.prepare("members_bulk", raid, w.members.owner);
    expect(step.prepared).toMatchObject({ risk: "confirm", count: 40, velocity: [{ kind: "ban", established: 0, fresh: 40 }], warnings: ["ℹ️ Left out: 1 staff (<@" + w.guild.members.cache.find((m) => m.user.username === "newmod")!.id + ">) and 1 bot"] });
    expect(step.prepared.summary).toBe("ban 40 members (joined in the last 10m)");
    expect(ids(step.prepared.targets)).toEqual(ids(raiders));
    const ran = await w.approve(step);
    expect(ran).toMatchObject({ ok: true, line: "✅ banned 40 members (cases #1 to #40)" });
    expect(ran.outcome!.data).toEqual({ done: 40, failed: 0, skipped: 0, left: 0, cases: { from: 1, to: 40 } });
    expect(banned()).toEqual(ids(raiders));
    expect(bulkBans()).toHaveLength(1);
    expect(logPosts()).toHaveLength(1);
    expect(logPosts()[0].embeds[0]).toMatchObject({ title: "Members banned" });
    expect(cases().every(([, type, , active]) => type === "ban" && active)).toBe(true);
    expect(ran.row!.progressIds).toHaveLength(40);
    const undone = await w.undo(ran, w.members.owner);
    expect(undone).toMatchObject({ ok: true, risk: "confirm", outcome: { summary: "unbanned 40 members (cases #41 to #80)" } });
    expect(banned()).toEqual([]);
    expect(logPosts()).toHaveLength(2);
    expect(cases().filter(([, , , active]) => active)).toEqual([]);
  }, 30_000);

  it("gives a mod the first 10 and says how many are left; nobody else is touched", async () => {
    const step = await w.prepare("members_bulk", raid, w.members.mod);
    expect(step.prepared).toMatchObject({ count: 10, summary: "ban 10 members (joined in the last 10m; the first 10 of 40; ask again for the rest)" });
    // the newest joins first
    expect(ids(step.prepared.targets)).toEqual(ids(raiders.slice(0, 10)));
    const [late] = joins(1, "late", 0);
    const ran = await w.approve(step);
    expect(ran.outcome!.summary).toBe("banned 10 members (cases #1 to #10); 30 more fit, ask again for them");
    expect(banned()).toEqual(ids(raiders.slice(0, 10)));
    expect(banned()).not.toContain(late!.id);
    expect(logPosts()).toHaveLength(1);
  });

  it("needs the asker's own Manage Server for one request; else it is one ban each", async () => {
    w.home.setPerms(w.roles.mod.id, ["BanMembers"]);
    const ran = await w.run("members_bulk", { ...raid, limit: 3 }, w.members.mod);
    expect(ran.outcome!.summary).toBe("banned 3 members (cases #1 to #3)");
    expect(bulkBans()).toEqual([]);
    expect(w.rest.writes(/\/bans\/\d+$/)).toHaveLength(3);
  });

  it("asks for the way again when it runs", async () => {
    const step = await w.prepare("members_bulk", { ...raid, limit: 2 }, w.members.mod);
    w.home.setPerms(w.roles.mod.id, ["BanMembers"]);
    expect((await w.approve(step)).ok).toBe(true);
    expect(bulkBans()).toEqual([]);
  });

  it("reads the joins from what ZARU knows when it was here all along", async () => {
    const fetch = vi.spyOn(w.guild.members as unknown as { _fetchMany(o?: object): Promise<unknown> }, "_fetchMany");
    w.client.membersSince.set(w.guild.id, Date.now() - HOUR);
    expect((await w.prepare("members_bulk", raid, w.members.owner)).prepared.count).toBe(40);
    expect(fetch).not.toHaveBeenCalled();
    w.client.membersSince.set(w.guild.id, Date.now() - 3 * MINUTE);
    expect((await w.prepare("members_bulk", raid, w.members.owner)).prepared.count).toBe(40);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("goes on with whom it knows when the list can't be read, and the card says so", async () => {
    vi.spyOn(w.guild.members as unknown as { _fetchMany(o?: object): Promise<unknown> }, "_fetchMany").mockRejectedValue(new Error("rate limited"));
    const step = await w.prepare("members_bulk", raid, w.members.owner);
    expect(step.prepared.warnings).toContain("This list may be incomplete: I couldn't read all members just now. Ask again in 30 seconds for the rest.");
    // without a time of joining nobody can say who is missing
    w.guild.memberCount += 5;
    expect(await w.refusal("members_bulk", bulk({ name_contains: "raider" }), w.members.owner)).toContain("whole member list");
  });
});

describe("who is on the list", () => {
  it("takes a list or a filter, never both and never nothing", async () => {
    const no = (over: Record<string, unknown>) => w.refusal("members_bulk", bulk(over), w.members.owner);
    expect(await no({})).toBe("Say who: a list of people, or a filter such as when they joined.");
    expect(await no({ no_avatar: true })).toContain("Say who");
    expect(await no({ members: ["plainuser"], joined_within_minutes: 5 })).toBe("Give a list or filters, not both.");
    expect(await no({ name_contains: "ab" })).toContain("3 letters");
    expect(await no({ members: ["plainuser"], minutes: 5 })).toContain("timeout only");
    expect(await no({ action: "timeout", members: ["plainuser"] })).toContain("how many minutes");
    expect(await no({ action: "kick", members: ["plainuser"], delete_message_days: 1 })).toContain("Only a ban");
    expect(await no({ members: ["plainuser", "nobodyhere"] })).toContain("can't find a member");
  });

  it("matches names without case, account age, a role and a missing picture", async () => {
    const found = async (over: Record<string, unknown>) => ids((await w.prepare("members_bulk", bulk(over), w.members.owner)).prepared.targets);
    const [spam, other] = [w.home.addMember({ username: "Free-NITRO-1" }), w.home.addMember({ username: "x", nick: "get nitro here" })];
    expect(await found({ name_contains: "nitro" })).toEqual(ids([spam, other]));
    const young = joins(2, "young", 40 * 24 * HOUR);
    expect(await found({ account_younger_than_days: 2 })).toEqual(ids(young));
    expect(await found({ has_role: "VIP", no_avatar: true })).toEqual([w.members.vip.id]);
  });

  it("leaves out staff, bots, protected members and whoever is at or above the asker or ZARU", async () => {
    w.settings.features.protectedRoleIds = [w.roles.vip.id];
    const high = w.home.addMember({ username: "highup", roles: [w.home.addRole({ name: "High", position: 6 }).id] });
    const all = [w.members.owner, w.members.boss, w.members.admin, w.members.mod, w.members.mod2, w.members.vip, w.members.bot, high, w.me];
    expect(await w.refusal("members_bulk", list("ban", all), w.members.mod)).toBe("Nobody to ban: 5 staff, 1 with a protected role, 2 bots and 1 at or above you or ZARU fit, and I leave those out.");
    const step = await w.prepare("members_bulk", list("ban", [...all, w.members.member]), w.members.mod);
    expect(step.prepared.targets.map((t) => t.id)).toEqual([w.members.member.id]);
    expect(step.prepared.risk).toBe("confirm");
  });

  it("bans people by id who aren't here, except those who are banned already", async () => {
    const gone = w.discord.addUser({ id: nextId(Date.now() - HOUR), username: "leftearly" });
    const done = w.home.addBan({ username: "bannedbefore" });
    const step = await w.prepare("members_bulk", bulk({ members: [gone, `<@${done}>`] }), w.members.mod);
    expect(step.prepared).toMatchObject({ count: 1, velocity: [{ kind: "ban", established: 0, fresh: 1 }], targets: [{ kind: "user", id: gone, label: expect.stringMatching(/^not here · account /) }], warnings: ["ℹ️ Left out: 1 banned already"] });
    expect((await w.approve(step)).ok).toBe(true);
    expect(banned()).toEqual([done, gone].sort());
    // a kick or a timeout needs them here
    expect(await w.refusal("members_bulk", bulk({ action: "kick", members: [gone] }), w.members.mod)).toBe("Nobody to kick: 1 who isn't here fit, and I leave those out.");
    // an id nobody named isn't Claude's to give
    expect(await w.refusal("members_bulk", bulk({ members: [nextId()] }), w.members.mod, { seenIds: new Set() })).toBeTruthy();
  });

  it("shows who is most likely there by mistake first: most messages here, then the oldest account", async () => {
    const [a, b] = joins(2);
    const oldAccount = w.home.addMember({ username: "oldaccount", joinedAt: Date.now() - 2 * MINUTE });
    w.tables.add(memberDailyMessages, { guildId: w.guild.id, userId: b!.id, day: dayKeyAgo(0), messages: 4 });
    const { targets } = (await w.prepare("members_bulk", raid, w.members.mod)).prepared;
    expect(targets.map((t) => t.id)).toEqual([b!.id, oldAccount.id, a!.id]);
    expect(targets[0]!.label).toMatch(/^@raider1 · here 1m · account 60m|1h · 4 msgs$/);
  });
});

describe("limits", () => {
  it("are 10 people for the whole card, not for each step on it", async () => {
    joins(8, "first", MINUTE);
    joins(8, "second", 20 * MINUTE);
    const created = createdRegistry();
    const one = await w.prepare("members_bulk", bulk({ name_contains: "first" }), w.members.mod, { created });
    const two = await w.prepare("members_bulk", bulk({ action: "kick", name_contains: "second" }), w.members.mod, { created });
    expect([one.prepared.count, two.prepared.count]).toEqual([8, 2]);
    expect(await w.refusal("members_bulk", raid, w.members.mod, { created })).toMatch(/already on this card|already has the 10 people/);
    // steps that were prepared on their own and stand on one card share it again when it runs
    const alone = await w.prepare("members_bulk", bulk({ action: "kick", name_contains: "second" }), w.members.mod);
    expect(alone.prepared.count).toBe(8);
    bulkBanRights();
    const run = createdRegistry();
    expect((await w.approve({ ...one, opts: { created: run } })).outcome!.data).toMatchObject({ done: 8 });
    expect((await w.approve({ ...alone, opts: { created: run } })).outcome!.data).toMatchObject({ done: 2, skipped: 6 });
  }, 20_000);

  it("are 10 people for the whole card, whichever tools ban or kick them", async () => {
    const [one, ...rest] = joins(11) as [GuildMember, ...GuildMember[]];
    const about = { reason: "", delete_message_days: 0 };
    const single = [
      await w.prepare("kick_member", { member: `<@${one.id}>`, ...about }, w.members.mod),
      await w.prepare("kick_member", { member: `<@${one.id}>`, ...about, delete_message_days: 1 }, w.members.mod),
      await w.prepare("ban_user", { user: `<@${one.id}>`, ...about, duration_hours: 0 }, w.members.mod),
    ];
    const ten = await w.prepare("members_bulk", list("kick", rest), w.members.mod);
    const nine = await w.prepare("members_bulk", list("kick", rest.slice(1)), w.members.mod);
    expect([ten, nine].map((step) => step.prepared.count)).toEqual([10, 9]);
    // asked before the card is stored and again before Approve runs its first step
    const card = async (asker: GuildMember, ...steps: Array<{ prepared: Prepared<unknown> }>) => checkPlanVelocity(await contextFor(w, asker), steps.flatMap((step) => step.prepared.velocity ?? []));
    for (const step of single) {
      await card(w.members.mod, step, nine);
      for (const order of [[ten, step], [step, ten]]) await expect(card(w.members.mod, ...order)).rejects.toMatchObject({ reason: expect.stringContaining("11 people; one card takes 10") });
      await card(w.members.owner, ten, step);
    }
  });

  it("a step that was refused leaves the card's room as it was", async () => {
    const here = regulars(3);
    const created = createdRegistry();
    const ban = list("ban", here, { delete_message_days: 1 });
    // the server's AI settings are known: without them every step is refused sooner
    await loadGovernance(w.client, w.guild.id);
    const read = vi.spyOn(w.client.db as { select(): unknown }, "select").mockImplementation(() => {
      throw new Error("down");
    });
    expect(await w.refusal("members_bulk", ban, w.members.mod, { created })).toContain("can't check how many messages");
    read.mockRestore();
    expect((await w.prepare("members_bulk", ban, w.members.mod, { created })).prepared.count).toBe(3);
  });

  it("let long-time members through only within the normal limit; with more, the new accounts go alone", async () => {
    const [here] = regulars(1);
    const fresh = joins(3);
    const small = await w.prepare("members_bulk", list("ban", [here!, ...fresh]), w.members.mod);
    expect(small.prepared).toMatchObject({ count: 4, velocity: [{ kind: "ban", established: 4, fresh: 0 }] });
    const large = await w.prepare("members_bulk", list("ban", [here!, ...fresh, ...joins(2, "more")]), w.members.mod);
    expect(large.prepared).toMatchObject({ count: 5, velocity: [{ kind: "ban", established: 0, fresh: 5 }], warnings: [`1 left out: they have been here a while (<@${here!.id}>). Ban them one by one.`] });
    expect(await w.refusal("members_bulk", list("ban", regulars(12, "old")), w.members.mod)).toBe("That's 12 people who have been here a while; one person can ban 4 a minute through ZARU. The server owner can do all 12.");
    expect((await w.prepare("members_bulk", list("ban", regulars(12, "older")), w.members.owner)).prepared.count).toBe(12);
  });

  it("a second mixed card in the same minute takes its new accounts only, and nobody is paused", async () => {
    bulkBanRights();
    const steps = [];
    for (const name of ["a", "b"]) steps.push(await w.prepare("members_bulk", list("ban", [...regulars(1, `old${name}`), ...joins(3, `new${name}`)]), w.members.mod));
    expect((await w.approve(steps[0]!)).outcome!.data).toMatchObject({ done: 4 });
    expect((await w.approve(steps[1]!)).outcome!.data).toMatchObject({ done: 3, skipped: 1 });
    expect(await w.store.holds.active(w.guild.id, w.members.mod.id)).toBeNull();
  });

  it("timeouts take 25 new accounts and 10 long-time members", async () => {
    const step = await w.prepare("members_bulk", list("timeout", [...regulars(10), ...joins(30)]), w.members.mod);
    expect(step.prepared).toMatchObject({ count: 35, velocity: [{ kind: "punish", established: 10, fresh: 25 }] });
    expect(await w.refusal("members_bulk", list("timeout", regulars(11, "old")), w.members.mod)).toContain("time out 10 a minute");
  });

  it("deleting messages counts what long-time members wrote", async () => {
    const [here, other] = [...regulars(1), ...joins(1)];
    for (const [member, daysAgo] of [[here, 1], [here, 5], [other, 0]] as const) w.tables.add(memberDailyMessages, { guildId: w.guild.id, userId: member!.id, day: dayKeyAgo(daysAgo), messages: 30 });
    const step = await w.prepare("members_bulk", list("ban", [here!, other!], { delete_message_days: 2 }), w.members.mod);
    expect(step.prepared).toMatchObject({ velocity: [{ kind: "ban", established: 2 }, { kind: "messages", established: 30, fresh: 0 }], irreversible: "the deleted messages stay deleted" });
  });
});

describe("between the card and Approve", () => {
  it("whoever got a role, left and came back or is staff now is skipped and counted; who left is banned by id", async () => {
    bulkBanRights();
    const [staff, back, left, stays] = joins(4) as [GuildMember, GuildMember, GuildMember, GuildMember];
    const step = await w.prepare("members_bulk", raid, w.members.mod);
    w.home.setRoles(staff.id, [w.roles.mod.id]);
    w.home.removeMember(back.id);
    w.home.addMember({ id: back.id, username: "raider1", joinedAt: Date.now() });
    w.home.removeMember(left.id);
    const ran = await w.approve(step);
    expect(ran.outcome!.summary).toBe("banned 2 members (cases #1 to #2); 2 skipped: changed in the meantime");
    expect(banned()).toEqual(ids([left, stays]));
  });

  it.each([
    ["one request", true, null],
    ["one request", true, HOUR],
    ["one by one", false, null],
    ["one by one", false, HOUR],
  ])("a ban someone else made since stays theirs, also in the Undo (%s, all at once: %s, length: %s)", async (_way, atOnce, durationMs) => {
    if (atOnce) bulkBanRights();
    const [theirs, ours] = joins(2) as [GuildMember, GuildMember];
    const step = await w.prepare("members_bulk", raid, w.members.mod);
    w.home.addBan({ id: theirs.id, username: "raider0" }, "by an admin");
    w.home.removeMember(theirs.id);
    await createCase(w.client.db, { guildId: w.guild.id, type: "ban", targetId: theirs.id, moderatorId: w.members.admin.id, reason: "by an admin", durationMs, active: true });
    const ran = await w.approve(step);
    expect(ran.outcome!.summary).toBe("banned 1 member (case #2); 1 skipped: changed in the meantime");
    expect((await w.undo(ran, w.members.mod)).ok).toBe(true);
    expect(banned()).toEqual([theirs.id]);
    expect(cases()).toEqual([
      [1, "ban", theirs.id, true],
      [2, "ban", ours.id, false],
      [3, "unban", ours.id, false],
    ]);
  });

  it("a kick or a timeout drops who left", async () => {
    const [left, stays] = joins(2) as [GuildMember, GuildMember];
    const step = await w.prepare("members_bulk", list("kick", [left, stays]), w.members.mod);
    expect(step.prepared.irreversible).toBe("they can rejoin with an invite");
    w.home.removeMember(left.id);
    const ran = await w.approve(step);
    expect(ran.outcome!.data).toMatchObject({ done: 1, skipped: 1 });
    expect(ran.undoable).toBe(false);
    expect(w.guild.members.cache.has(stays.id)).toBe(false);
  });

  it("no answer from Discord reads as no answer, not as everyone having left", async () => {
    joins(3);
    const step = await w.prepare("members_bulk", raid, w.members.mod);
    vi.spyOn(w.guild.members as unknown as { _fetchMany(o?: object): Promise<unknown> }, "_fetchMany").mockRejectedValue(new Error("timeout"));
    expect((await w.approve(step)).line).toContain("I couldn't check who is still on the server, so I did nothing");
    expect(banned()).toEqual([]);
  });

  it("the asker's permission is asked for again", async () => {
    joins(3);
    const step = await w.prepare("members_bulk", raid, w.members.mod);
    w.home.setPerms(w.roles.mod.id, ["ModerateMembers"]);
    expect((await w.approve(step)).ok).toBe(false);
    expect(await w.refusal("members_bulk", raid, w.members.mod)).toContain("Ban Members");
    w.home.override("mute", "deny", { roleId: w.roles.mod.id });
    expect((await w.refusal("members_bulk", list("timeout", joins(2, "x")), w.members.mod)).toLowerCase()).toContain("mute");
  });

  it("someone who gets a staff role while it runs isn't reached", async () => {
    const people = joins(4);
    const step = await w.prepare("members_bulk", list("kick", people), w.members.mod);
    const order = step.prepared.input as { people: Array<{ id: string }> };
    const last = order.people[3]!.id;
    w.rest.on("DELETE", /^\/guilds\/\d+\/members\/(\d+)$/, (_c, m) => {
      w.home.removeMember(m[1]!);
      if (m[1] === order.people[0]!.id) w.home.setRoles(last, [w.roles.mod.id]);
    });
    expect((await w.approve(step)).outcome!.data).toMatchObject({ done: 3, skipped: 1 });
    expect(w.guild.members.cache.has(last)).toBe(true);
  });
});

describe("when it goes wrong half-way", () => {
  it("Stop keeps what is done, with its cases and an Undo for those", async () => {
    const people = joins(150);
    const step = await w.prepare("members_bulk", list("ban", people), w.members.owner);
    const stop = new AbortController();
    const ran = await w.approve(step, { signal: stop.signal, progress: (line) => line.includes("100/") && stop.abort() });
    expect(ran.outcome!.summary).toBe("banned 100 of 150 members (cases #1 to #100): stopped before the rest");
    expect(ran.row!.progressIds).toHaveLength(100);
    expect((ran.row!.undo!.data as { people: unknown[] }).people).toHaveLength(100);
    expect(bulkBans()).toHaveLength(1);
  });

  it("a missing permission ends it and the answer says how far it came", async () => {
    const people = joins(150);
    const step = await w.prepare("members_bulk", list("ban", people), w.members.owner);
    const ran = await w.approve(step, { progress: (line) => line.includes("100/") && w.home.setPerms(w.roles.zaru.id, ["BanMembers"]) });
    expect(ran.outcome!.summary).toMatch(/^banned 100 of 150 members \(cases #1 to #100\): Discord refused the rest \(Missing Permissions\)$/);
  });

  it("one by one too: nobody after the refused person is tried, wherever they stand", async () => {
    const people = joins(20);
    const step = await w.prepare("members_bulk", list("kick", people), w.members.owner);
    w.home.setRoles(people[0]!.id, [w.roles.mod.id]);
    let asked = 0;
    // the 2nd request fails for one person, the 9th (the last of the first ten people) for a permission
    w.rest.on("DELETE", /^\/guilds\/\d+\/members\/(\d+)$/, (_c, m) => {
      asked++;
      if (asked === 2) throw discordError(50035, "Invalid Form Body");
      if (asked >= 9) throw discordError(50013, "Missing Permissions");
      w.home.removeMember(m[1]!);
    });
    const ran = await w.approve(step);
    expect(asked).toBe(9);
    expect(ran.outcome!.summary).toBe("kicked 7 of 20 members (cases #1 to #7): 1 could not be kicked; 1 skipped: changed in the meantime; Discord refused the rest (Missing Permissions)");
    expect(ran.outcome!.data).toMatchObject({ done: 7, failed: 1, skipped: 1 });
  }, 20_000);

  it("nobody banned means no cases, no post and no Undo", async () => {
    bulkBanRights();
    joins(3);
    const step = await w.prepare("members_bulk", raid, w.members.mod);
    w.rest.on("POST", /bulk-ban$/, () => {
      throw discordError(500000, "Failed to ban users");
    });
    expect(await w.approve(step)).toMatchObject({ ok: false, undoable: false, outcome: { summary: "banned nobody; 3 could not be banned" } });
    expect([cases(), logPosts()]).toEqual([[], []]);
  });
});

describe("timeouts and Undo", () => {
  const until = (member: GuildMember) => w.guild.members.cache.get(member.id)!.communicationDisabledUntilTimestamp;

  it("a timeout never shortens one, and its Undo ends only what still stands and brings an earlier one back", async () => {
    const [longer, shorter, changed, plain] = regulars(4) as [GuildMember, GuildMember, GuildMember, GuildMember];
    await longer.timeout(5 * HOUR);
    await shorter.timeout(30 * MINUTE);
    const before = until(shorter)!;
    const step = await w.prepare("members_bulk", list("timeout", [longer, shorter, changed, plain], { reason: "spam" }), w.members.mod);
    expect(step.prepared).toMatchObject({ count: 3, summary: expect.stringMatching(/^time out .+ for 1h \(reason: spam\)$/), warnings: ["ℹ️ Left out: 1 timed out for longer already"] });
    const ran = await w.approve(step);
    expect(ran.outcome!.summary).toBe("timed out 3 members for 1h (cases #1 to #3)");
    expect(logPosts()).toHaveLength(1);
    await w.guild.members.cache.get(changed.id)!.timeout(3 * HOUR);
    const undone = await w.undo(ran, w.members.mod);
    expect(undone).toMatchObject({ ok: true, prepared: { count: 2, warnings: [expect.stringContaining("1 member left out")] } });
    expect(until(plain)).toBeNull();
    expect(Math.abs(until(shorter)! - before)).toBeLessThan(2_000);
    expect(until(changed)).toBeGreaterThan(Date.now() + 2 * HOUR);
    expect(until(longer)).toBeGreaterThan(Date.now() + 4 * HOUR);
  }, 20_000);

  it("the Undo is checked for whoever presses it", async () => {
    const [up, down] = regulars(2) as [GuildMember, GuildMember];
    const ran = await w.run("members_bulk", list("timeout", [up, down]), w.members.mod);
    w.home.setRoles(up.id, [w.roles.admin.id]);
    expect((await w.prepareUndo(ran, w.members.mod)).prepared.targets.map((t) => t.id)).toEqual([down.id]);
    w.home.setPerms(w.roles.mod.id, ["BanMembers"]);
    expect(await w.undoRefusal(ran, w.members.mod)).toBeTruthy();
  });

  it("the Undo of a ban leaves alone who was unbanned, banned again or reached by something newer", async () => {
    bulkBanRights();
    const [byHand, again, newer, plain] = joins(4) as [GuildMember, GuildMember, GuildMember, GuildMember];
    const ran = await w.run("members_bulk", raid, w.members.mod);
    w.home.raw.bans.delete(byHand.id);
    w.tables.add(modCases, { guildId: w.guild.id, caseNumber: 9, type: "ban", targetId: again.id, moderatorId: w.members.admin.id, reason: "x", createdAt: new Date(Date.now() - MINUTE) });
    w.tables.add(modCases, { guildId: w.guild.id, caseNumber: 10, type: "warn", targetId: newer.id, moderatorId: w.members.admin.id, reason: "x", createdAt: new Date(Date.now() + MINUTE) });
    const undone = await w.undo(ran, w.members.mod);
    expect(undone).toMatchObject({ ok: true, risk: "low", prepared: { count: 1, summary: `unban <@${plain.id}>` } });
    expect(banned()).toEqual(ids([again, newer]));
  });

  it("a mod without Ban Members can't undo a ban", async () => {
    joins(2);
    const ran = await w.run("members_bulk", raid, w.members.mod);
    w.home.setPerms(w.roles.mod.id, ["ModerateMembers"]);
    expect(await w.undoRefusal(ran, w.members.mod)).toContain("Ban Members");
    w.home.setPerms(w.roles.mod.id, ["BanMembers"]);
    w.home.override("ban", "deny", { roleId: w.roles.mod.id });
    expect(await w.undoRefusal(ran, w.members.mod)).toContain("ban");
  });

  it("the ledger keeps the first 20 ids, never 200", async () => {
    joins(30);
    const ran = await w.run("members_bulk", raid, w.members.owner);
    expect(ran.row!.input).toMatchObject({ action: "ban", count: 30, how: "joined in the last 10m" });
    expect((ran.row!.input as { first: string[] }).first).toHaveLength(20);
  });
});

describe.skipIf(!SERVER)("the numbers of many cases, on Postgres", () => {
  const name = `knox_cases_${process.pid}`;
  const GUILD = nextId();
  let admin: { db: KnoxDb; pool: KnoxPool };
  let db: KnoxDb;
  let pool: KnoxPool;
  beforeAll(async () => {
    admin = createDb(SERVER!);
    await admin.db.execute(sql.raw(`create database ${name}`));
    const url = new URL(SERVER!);
    url.pathname = `/${name}`;
    ({ db, pool } = createDb(url.toString()));
    await applyMigrations(url.href);
    await db.insert(guilds).values({ id: GUILD, name: "one", ownerId: nextId() });
  }, 60_000);
  afterAll(async () => {
    await pool?.end();
    await admin?.db.execute(sql.raw(`drop database if exists ${name} with (force)`));
    await admin?.pool.end();
  });

  const many = (n: number) => ({ guildId: GUILD, type: "ban" as const, moderatorId: "1", reason: "raid", active: true, targetIds: Array.from({ length: n }, () => nextId()) });

  it("follow one another in the order given, also when others write cases at the same time", async () => {
    const [first, second] = [many(40), many(30)];
    const [a, b, one] = await Promise.all([createCases(db, first), createCases(db, second), createCase(db, { guildId: GUILD, type: "warn", targetId: nextId(), moderatorId: "1", reason: "x" })]);
    for (const [made, asked] of [[a, first], [b, second]] as const) {
      expect(made.map((row) => row.targetId)).toEqual(asked.targetIds);
      expect(made.map((row) => row.caseNumber)).toEqual(made.map((_, i) => made[0]!.caseNumber + i));
    }
    const all = [...a, ...b, one!].map((row) => row.caseNumber).sort((x, y) => x - y);
    expect(all).toEqual(Array.from({ length: 71 }, (_, i) => i + 1));
    expect(await createCases(db, many(0))).toEqual([]);
  });
});
