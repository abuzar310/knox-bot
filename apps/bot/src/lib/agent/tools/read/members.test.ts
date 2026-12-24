import { beforeEach, describe, expect, it } from "vitest";
import { memberDailyMessages, modCases } from "@knox/db";
import { resetBatchStateForTests } from "../../batch.js";
import { snowflake } from "../../testing/fakes.js";
import { SAID, callAs, createReadWorld, everything, refusalAs, today, trustedText, untrustedText, type ReadWorld } from "./testing/fixture.js";

let world: ReadWorld;
beforeEach(() => {
  world = createReadWorld();
});

/** more cases of the plain member, by the moderator unless it says otherwise */
const addCases = (...cases: Array<{ caseNumber: number } & Record<string, unknown>>) =>
  world.db.rows.set(modCases, [
    ...world.db.rows.get(modCases)!,
    ...cases.map((over) => ({ id: over.caseNumber, guildId: world.guild.id, type: "warn", targetId: world.members.member.id, moderatorId: world.members.mod.id, reason: "spam", durationMs: null, active: true, source: "command", evidence: null, createdAt: new Date(), ...over })),
  ]);
/** how undoing a warn writes it down */
const VOIDED = (by: string) => `[void by ${by} 2026-12-01] shouting in general`;

describe("member_info", () => {
  it("gives a member the public card only, never a case, a nickname outside the names block, or voice", async () => {
    const outcome = await callAs(world, world.members.vip, "member_info", { member: `<@${world.members.member.id}>` });
    expect(outcome.data).toMatchObject({ who: `<@${world.members.member.id}>`, level: 3, rep: 2, birthday: "9 April", topRoles: [{ id: world.roles.member.id, name: "Member" }] });
    // dates show in each reader's own time zone
    expect(outcome.data).toMatchObject({ joined: expect.stringMatching(/^<t:\d+:F>/), accountMade: expect.stringMatching(/^<t:\d+:F>/) });
    expect(outcome.data).not.toHaveProperty("staffOnly");
    expect(outcome.sensitive).toBe(false);
    expect(everything(outcome)).not.toMatch(/walnut|case|warn/i);
    expect(outcome.untrusted).toEqual([{ source: "names", text: `<@${world.members.member.id}> = Plain (plainuser)` }]);
  });

  it("adds the record for staff, with reasons and the nickname untrusted", async () => {
    const outcome = await callAs(world, world.members.mod, "member_info", { member: `<@${world.members.member.id}>` });
    const { staffOnly } = outcome.data as { staffOnly: Record<string, any> };
    expect(staffOnly).toMatchObject({ zaruRank: "member", warnings: 1, warningsThatCount: 1, cases: 2, invitedBy: `<@${world.members.vip.id}>`, inviteCode: "abcDEF", lastActiveDay: today(), voice: { channel: { id: world.channels.voice.id } } });
    expect(staffOnly.recentCases.map((row: { number: number }) => row.number)).toEqual([2, 1]);
    expect(staffOnly.temporaryRoles).toMatchObject([{ id: 41, role: `<@&${world.roles.vip.id}>` }]);
    expect(outcome.sensitive).toBe(true);
    expect(outcome.sourceChannelIds).toEqual([world.channels.voice.id]);
    expect(outcome.untrusted!.find((block) => block.source === "case")!.text).toContain(SAID.caseReason);
    const vip = await callAs(world, world.members.mod, "member_info", { member: "vipuser" });
    expect(vip.data).toMatchObject({ staffOnly: { hasNickname: true, quarantined: { case: 3 } } });
    expect(untrustedText(vip)).toContain(`nickname of <@${world.members.vip.id}>: ${SAID.nick}`);
    expect(trustedText(vip)).not.toContain(SAID.nick);
  });

  it("counts the warns that are in force, and marks a voided one", async () => {
    addCases({ caseNumber: 5, active: false, reason: VOIDED(world.members.mod2.id) }, { caseNumber: 6, active: false, reason: "Automod: links" });
    const outcome = await callAs(world, world.members.mod, "member_info", { member: `<@${world.members.member.id}>` });
    const { staffOnly } = outcome.data as { staffOnly: Record<string, any> };
    expect(staffOnly).toMatchObject({ warnings: 1, warningsThatCount: 1, voidedWarnings: 1, filterWarnings: 1, cases: 4 });
    expect(staffOnly.recentCases.filter((row: { voided?: boolean }) => row.voided).map((row: { number: number }) => row.number)).toEqual([5]);
    // staff do see who voided it
    expect(untrustedText(outcome)).toContain(world.members.mod2.id);
  });

  it("keeps a voice room the asker can't open to itself", async () => {
    const asked = { member: `<@${world.members.boss.id}>` };
    expect(((await callAs(world, world.members.mod, "member_info", asked)).data as { staffOnly: object }).staffOnly).not.toHaveProperty("voice");
    expect((await callAs(world, world.members.owner, "member_info", asked)).data).toMatchObject({ staffOnly: { voice: { channel: { id: world.places.lairRoom.id } } } });
  });

  it("answers staff about someone who isn't here, and never makes a profile row by looking", async () => {
    const gone = world.discord.addUser({ username: "goner" });
    const outcome = await callAs(world, world.members.mod, "member_info", { member: gone });
    expect(outcome.data).toMatchObject({ who: `<@${gone}>`, onThisServer: false });
    expect(untrustedText(outcome)).toContain("goner");
    expect(trustedText(outcome)).not.toContain("goner");
    expect(await refusalAs(world, world.members.member, "member_info", { member: gone })).not.toBeNull();
    expect(world.db.writes).toEqual([]);
  });
});

describe("list_members", () => {
  type Found = { total: number; members: Array<{ who: string; in?: string }>; more: number; bots: number };
  const list = async (filter: string, value = "", limit = 100) => (await callAs(world, world.members.mod, "list_members", { filter, value, limit })).data as Found;
  const ids = (found: Found) => found.members.map((row) => row.who.slice(2, -1)).sort();

  it("runs each filter", async () => {
    const { members, roles } = world;
    expect(ids(await list("has_role", "VIP"))).toEqual([members.vip.id]);
    expect(ids(await list("bots"))).toEqual([members.bot.id, world.me.id].sort());
    expect(ids(await list("name_contains", "important"))).toEqual([members.vip.id]);
    expect(ids(await list("no_roles"))).toEqual([members.bot.id, members.owner.id].sort());
    expect(ids(await list("active_within_days", "7"))).toEqual([members.member.id, members.vip.id].sort());
    expect((await list("no_avatar")).total).toBe(world.guild.members.cache.size);
    expect((await list("timed_out")).total).toBe(0);
    expect((await list("boosters")).total).toBe(0);
    // the member list is kept for a minute
    resetBatchStateForTests();
    const fresh = world.home.addMember({ username: "justcame", joinedAt: Date.now() - 1000, roles: [roles.member.id] });
    expect(ids(await list("joined_within_days", "1"))).toContain(fresh.id);
    world.home.setRoles(members.member.id, [roles.vip.id]);
    expect((await list("has_role", `<@&${roles.vip.id}>`)).total).toBe(2);
  });

  it("knows who joined, left or changed roles since the list was last asked for", async () => {
    const { members, roles } = world;
    expect((await list("has_role", "VIP")).total).toBe(1);
    const fresh = world.home.addMember({ username: "justcame", joinedAt: Date.now() - 1000, roles: [roles.vip.id] });
    expect(ids(await list("joined_within_days", "1"))).toEqual([fresh.id]);
    expect(ids(await list("has_role", "VIP"))).toEqual([fresh.id, members.vip.id].sort());
    world.home.removeMember(members.vip.id);
    expect(ids(await list("has_role", "VIP"))).toEqual([fresh.id]);
  });

  it("only counts voice rooms the asker can see, and lists them as sources", async () => {
    const outcome = await callAs(world, world.members.mod, "list_members", { filter: "in_voice", value: "", limit: 100 });
    expect(ids(outcome.data as Found)).toEqual([world.members.member.id, world.members.vip.id].sort());
    expect(outcome.sourceChannelIds!.sort()).toEqual([world.channels.voice.id, world.places.tempRoom.id].sort());
    expect(((await callAs(world, world.members.owner, "list_members", { filter: "in_voice", value: "", limit: 100 })).data as Found).total).toBe(3);
  });

  it("counts everyone but lists at most the limit, with names in one untrusted block", async () => {
    for (let i = 0; i < 120; i++) world.home.addMember({ username: `crowd${i}` });
    const outcome = await callAs(world, world.members.mod, "list_members", { filter: "name_contains", value: "crowd", limit: 100 });
    expect(outcome.data).toMatchObject({ total: 120, more: 20 });
    expect(outcome.untrusted).toHaveLength(1);
    expect(outcome.untrusted![0]!.text.split("\n")).toHaveLength(100);
    expect(trustedText(outcome)).not.toContain("crowd");
  });

  it("gives times as codes that show in each reader's own time zone, with the ISO time beside them", async () => {
    const [joinedAt, made] = [Date.now() - 2 * 3_600_000, Date.now() - 40 * 86_400_000];
    const fresh = world.home.addMember({ id: snowflake(1, made), username: "justcame", joinedAt });
    const until = Date.now() + 3_600_000;
    fresh.communicationDisabledUntilTimestamp = until;
    const [seconds, end] = [joinedAt, until].map((ms) => Math.floor(ms / 1000));
    const isoOf = (ms: number) => `${new Date(ms).toISOString().slice(0, 19)}Z`;
    const joined = { who: `<@${fresh.id}>`, joined: `<t:${seconds}:f>`, joinedIso: isoOf(joinedAt), accountDays: 40 };
    expect((await list("joined_within_days", "1")).members).toEqual([joined]);
    expect((await list("timed_out")).members).toEqual([{ ...joined, timedOutUntil: `<t:${end}:f>`, timedOutUntilIso: isoOf(until) }]);
  });

  it("gives the age of an account in days up to a year, then in years", async () => {
    const day = 86_400_000;
    const ages = [364, 365, 800].map((days, i) => world.home.addMember({ id: snowflake(i, Date.now() - days * day - 60_000), username: `aged${i}` }).id);
    const rows = (await list("name_contains", "aged")).members as Array<{ who: string; accountDays?: number; accountYears?: number }>;
    const age = (id: string) => {
      const { accountDays, accountYears } = rows.find((row) => row.who === `<@${id}>`)!;
      return { accountDays, accountYears };
    };
    expect(ages.map(age)).toEqual([{ accountDays: 364 }, { accountYears: 1 }, { accountYears: 2 }]);
  });

  it("refuses a value that doesn't fit, and members altogether", async () => {
    expect(await refusalAs(world, world.members.mod, "list_members", { filter: "joined_within_days", value: "soon", limit: 5 })).toMatch(/number of days/);
    expect(await refusalAs(world, world.members.mod, "list_members", { filter: "name_contains", value: "a", limit: 5 })).toMatch(/two characters/);
    expect(await refusalAs(world, world.members.mod, "list_members", { filter: "bots", value: "", limit: 101 })).not.toBeNull();
    expect(await refusalAs(world, world.members.member, "list_members", { filter: "bots", value: "", limit: 5 })).not.toBeNull();
    world.db.rows.set(memberDailyMessages, []);
    expect((await list("active_within_days", "3")).total).toBe(0);
  });
});

describe("my_status", () => {
  it("shows the asker's own numbers in public, and points to a private reply for the record", async () => {
    const outcome = await callAs(world, world.members.member, "my_status", {}, { replyVisibility: "public" });
    expect(outcome.data).toMatchObject({ level: 3, xp: 900, xpToNextLevel: 700, rep: 2, birthday: "9 April", reminders: 1, afk: false, money: { wallet: 120, bank: 40 } });
    expect(outcome.data).not.toHaveProperty("record");
    expect(outcome.summary).toContain("the asker sees theirs with /ask private:True");
    expect(outcome.data).toMatchObject({ timedOut: "no" });
    expect(outcome.sensitive).toBe(false);
    expect(outcome.untrusted).toBeUndefined();
    expect(everything(outcome)).not.toMatch(/walnut|"cases"|warnings":/);
  });

  it("says until when the asker is timed out, and names /ask only where the server has it", async () => {
    const { member } = world.members;
    const until = Date.now() + 3_600_000;
    member.communicationDisabledUntilTimestamp = until;
    world.settings.moduleFlags.admin = false;
    const outcome = await callAs(world, member, "my_status", {}, { replyVisibility: "public" });
    expect(outcome.data).toMatchObject({ timedOut: expect.stringMatching(new RegExp(`^until <t:${Math.floor(until / 1000)}:F>`)) });
    expect(outcome.summary).toMatch(/only shown in private\.$/);
  });

  it("shows the asker's own cases in a private reply, reasons untrusted, never the moderator", async () => {
    const { mod, member } = world.members;
    world.db.rows.set(modCases, [
      ...world.db.rows.get(modCases)!,
      { id: 5, guildId: world.guild.id, caseNumber: 5, type: "warn", targetId: member.id, moderatorId: mod.id, reason: `moduser says stop, ask <@${mod.id}>`, durationMs: null, active: true, source: "command", evidence: null, createdAt: new Date() },
    ]);
    const outcome = await callAs(world, member, "my_status", {}, { replyVisibility: "private" });
    const { record } = outcome.data as { record: { warnings: number; cases: Array<Record<string, unknown>>; appealChannelId: string } };
    expect(record.warnings).toBe(2);
    expect(record.cases.map((row) => row.number)).toEqual([5, 2, 1]);
    expect(record.appealChannelId).toBe(world.channels.general.id);
    expect(outcome.sourceChannelIds).toEqual([world.channels.general.id]);
    const text = everything(outcome);
    expect(text).not.toContain(mod.id);
    expect(text).not.toContain("moduser");
    expect(text).not.toContain("a vip secret");
    expect(text).not.toContain("another server");
    expect(outcome.untrusted).toEqual([expect.objectContaining({ source: "case" })]);
    expect(untrustedText(outcome)).toContain(SAID.caseReason);
    expect(trustedText(outcome)).not.toContain(SAID.caseReason);
    expect(outcome.sensitive).toBeUndefined();
  });

  it("doesn't count a voided warn, and leaves out who voided it", async () => {
    const { mod2, member } = world.members;
    addCases({ caseNumber: 5, active: false, reason: VOIDED(mod2.id) }, { caseNumber: 6, active: false, reason: "Automod: links" });
    const outcome = await callAs(world, member, "my_status", {}, { replyVisibility: "private" });
    const { record } = outcome.data as { record: { warnings: number; cases: Array<Record<string, unknown>> } };
    expect(record.warnings).toBe(1);
    expect(outcome.summary).toMatch(/1 warning in force/);
    expect(record.cases[0]).toMatchObject({ number: 6, doesNotCount: true });
    expect(record.cases[1]).toMatchObject({ number: 5, voided: true });
    expect(record.cases.slice(2).every((row) => !("voided" in row) && !("doesNotCount" in row))).toBe(true);
    expect(untrustedText(outcome)).toContain("shouting in general");
    expect(everything(outcome)).not.toContain(mod2.id);
    expect(everything(outcome)).not.toMatch(/void by/);
  });

  it("names nobody who handled a case, whatever way the reason names them", async () => {
    const { mod, mod2, member } = world.members;
    const left = "311111111111111111";
    world.rest.on("GET", new RegExp(`^/users/${left}$`), () => ({ id: left, username: "goneguard", global_name: "Old Guard", discriminator: "0", avatar: null }));
    addCases(
      { caseNumber: 5, moderatorId: left, reason: "asked by goneguard" },
      { caseNumber: 6, moderatorId: left, reason: "rude to Old Guard in voice" },
      { caseNumber: 7, reason: "asked by moduser: posting links" },
      { caseNumber: 8, reason: `told by ${mod2.id} and <@!${mod.id}> in <#${world.channels.general.id}>, not you <@${member.id}>` },
      { caseNumber: 9, reason: "secondmod said so" },
      { caseNumber: 10, moderatorId: "", reason: "asked by Some One#1234" },
      { caseNumber: 11, moderatorId: "knox", reason: `[void by ${mod2.id} 2026-12-01]`, active: false },
    );
    const outcome = await callAs(world, member, "my_status", {}, { replyVisibility: "private" });
    const said = untrustedText(outcome);
    for (const id of [mod.id, mod2.id, left]) expect(everything(outcome)).not.toContain(id);
    expect(everything(outcome)).not.toMatch(/goneguard|old guard|moduser|secondmod|some one/i);
    expect(said).toContain("asked by a moderator: posting links");
    expect(said).toContain("rude to a moderator in voice");
    expect(said).toContain(`told by someone and a moderator in <#${world.channels.general.id}>, not you <@${member.id}>`);
    expect(said).toContain("a moderator said so");
    expect(said).toContain("(no reason given)");
  });

  it("still answers when a moderator who left can't be looked up", async () => {
    addCases({ caseNumber: 5, moderatorId: "322222222222222222", reason: "asked by vanished: no shouting" });
    world.rest.fail("GET", /^\/users\/322222222222222222$/, 10013);
    const outcome = await callAs(world, world.members.member, "my_status", {}, { replyVisibility: "private" });
    expect(untrustedText(outcome)).toContain("asked by a moderator: no shouting");
    expect(everything(outcome)).not.toContain("vanished");
  });

  it("lists ten cases at most, the newest first", async () => {
    const { member } = world.members;
    world.db.rows.set(modCases, Array.from({ length: 14 }, (_, i) => ({ id: i, guildId: world.guild.id, caseNumber: i + 1, type: "warn", targetId: member.id, moderatorId: "1", reason: `r${i}`, durationMs: null, active: true, evidence: null, createdAt: new Date(Date.now() - (20 - i) * 60_000) })));
    const { record } = (await callAs(world, member, "my_status", {}, { replyVisibility: "private" })).data as { record: { cases: Array<{ number: number }>; more: number } };
    expect(record.cases).toHaveLength(10);
    expect(record.cases[0]!.number).toBe(14);
    expect(record.more).toBe(4);
  });

  it("doesn't name an appeal channel the asker can't open", async () => {
    world.home.setOverwrites(world.channels.general.id, [{ id: world.guild.id, deny: ["ViewChannel"] }]);
    const outcome = await callAs(world, world.members.member, "my_status", {}, { replyVisibility: "private" });
    expect(outcome.data).toMatchObject({ record: { appealChannelId: null } });
    expect(outcome.sourceChannelIds).toBeUndefined();
  });
});
