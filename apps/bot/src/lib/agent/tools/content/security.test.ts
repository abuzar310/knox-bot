import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TextChannel } from "discord.js";
import { clearAgentRuntimeForTests } from "../../runtime.js";
import { contentWorld, perform, press, refusal, step, takeBack, type ContentWorld } from "./testing/harness.js";

vi.mock("../../../../config/save-settings.js", async (original) => ({ ...(await original<object>()), persistGuildSettings: (await import("./testing/settings.js")).saveInPlace }));

let w: ContentWorld;
/** a public channel this mod can't manage, though ZARU can */
let news: TextChannel;
beforeEach(() => {
  w = contentWorld();
  w.home.setPerms(w.roles.mod.id, ["ManageGuild", "ManageChannels", "ManageRoles", "ManageMessages"]);
  news = w.home.addChannel({ name: "news", overwrites: [{ id: w.roles.mod.id, deny: ["ManageRoles"] }] }) as TextChannel;
});
afterEach(() => {
  clearAgentRuntimeForTests();
  vi.useRealTimers();
});

const act = (action: string, over: object = {}) => ({ action, hours: 0, reason: "", ...over });
const locks = () => w.rest.writes(/\/permissions\//).filter((c) => c.body);
const recorded = () => w.live().moderation.lockdownChannelIds;
const isOpen = (id: string) => w.guild.channels.cache.get(id)!.permissionsFor(w.roles.member)!.has("SendMessages");

describe("a lockdown", () => {
  it("by a mod runs at once, skips and lists the channels they can't manage", async () => {
    const done = await perform(w, "security_action", w.members.mod, act("lockdown", { reason: "raid" }));
    expect(done.prepared).toMatchObject({ risk: "low", effect: { raises: true, lowers: false }, text: "raid" });
    expect(done.prepared.warnings).toEqual([expect.stringContaining(`<#${news.id}>`)]);
    expect(done.outcome!.summary).toContain(`<#${news.id}>`);
    expect(isOpen(w.channels.general.id)).toBe(false);
    expect(isOpen(news.id)).toBe(true);
    expect(recorded()).toContain(w.channels.general.id);
    expect(recorded()).not.toContain(news.id);
    for (const call of locks()) expect(call.reason).toMatch(new RegExp(`^ZARU AI · ${w.members.mod.id}.*raid`));
  });

  it("hides the name of a skipped channel the asker can't see", async () => {
    const open = w.home.addChannel({ name: "hidden", overwrites: [{ id: w.roles.mod.id, deny: ["ViewChannel"] }] });
    const [warning] = (await step(w, "security_action", w.members.mod, act("lockdown"))).warnings!;
    expect(warning).not.toContain(open.id);
    expect(warning).toContain("1 more");
  });

  it("ended needs an admin and a card, which says who can write where again", async () => {
    await perform(w, "security_action", w.members.mod, act("lockdown"));
    expect(await refusal(w, "security_action", w.members.mod, act("end_lockdown"))).toMatch(/admin/);
    const done = await perform(w, "security_action", w.members.admin, act("end_lockdown"));
    expect(done.prepared).toMatchObject({ risk: "confirm", effect: { lowers: true, access: expect.arrayContaining([`@everyone can now send messages in <#${w.channels.general.id}>`]) } });
    expect(isOpen(w.channels.general.id)).toBe(true);
    expect(recorded()).toEqual([]);
    expect(await refusal(w, "security_action", w.members.admin, act("end_lockdown"))).toMatch(/No lockdown/);
  });

  it("undone opens only the channels it locked, for an admin, on a card", async () => {
    const done = await perform(w, "security_action", w.members.mod, act("lockdown"));
    expect(await press(w, done.row!.id, w.members.mod)).toMatchObject({ ok: false, error: expect.stringContaining("admin") });
    // someone else's channel is in the record too
    w.live().moderation.lockdownChannelIds.push(news.id);
    const back = await takeBack(w, done.row!.id, w.members.admin);
    expect(back.prepared.risk).toBe("confirm");
    expect(isOpen(w.channels.general.id)).toBe(true);
    expect(recorded()).toEqual([news.id]);
  });

  it("leaves a channel alone while ZARU logs there or in one of its threads", async () => {
    w.live().logChannelId = w.threads.open.id;
    const done = await perform(w, "security_action", w.members.admin, act("lockdown"));
    expect(done.prepared.warnings).toEqual([expect.stringContaining(`<#${w.channels.general.id}>`)]);
    expect(isOpen(w.channels.general.id)).toBe(true);
    expect(recorded()).not.toContain(w.channels.general.id);
    expect(recorded()).toContain(news.id);
  });

  it("opens exactly the channels its card was made for, also those the card only counts", async () => {
    const more = Array.from({ length: 9 }, (_, i) => w.home.addChannel({ name: `room-${i}` }).id);
    await perform(w, "security_action", w.members.admin, act("lockdown"));
    const all = [...recorded()];
    const spare = all.pop()!;
    w.live().moderation.lockdownChannelIds = all;
    const swap = () => {
      w.live().moderation.lockdownChannelIds = [...all.slice(0, -1), spare];
    };
    const other = await perform(w, "security_action", w.members.admin, act("end_lockdown"), {}, swap);
    expect(other.prepared.effect!.access).toHaveLength(8);
    expect(other.prepared.effect!.access.at(-1)).toMatch(/more changes\)$/);
    expect(other.prepared.effect!.access.join()).not.toContain(all.at(-1));
    expect(other.executed.ok).toBe(false);
    expect(more.filter(isOpen)).toEqual([]);
    // asked again, the card is for these and they open
    expect((await perform(w, "security_action", w.members.admin, act("end_lockdown"))).executed.ok).toBe(true);
    expect(isOpen(spare)).toBe(true);
  });

  it("needs a channel both can manage, and safe words", async () => {
    w.home.setPerms(w.roles.mod.id, ["ManageGuild", "ManageMessages"]);
    expect(await refusal(w, "security_action", w.members.mod, act("lockdown"))).toMatch(/Manage Channels/);
    w.home.setPerms(w.roles.mod.id, ["ManageGuild", "ManageChannels", "ManageRoles"]);
    expect(await refusal(w, "security_action", w.members.mod, act("lockdown", { reason: "see https://dlscord-gift.com" }))).toMatch(/scam/);
    for (const id of [w.channels.general.id, w.channels.voice.id]) w.home.setOverwrites(id, [{ id: w.roles.mod.id, deny: ["ManageRoles"] }]);
    expect(await refusal(w, "security_action", w.members.mod, act("lockdown"))).toMatch(/no channel left/);
  });
});

describe("raid mode", () => {
  it("goes on at once for a mod; undoing that posts a card for an admin", async () => {
    const done = await perform(w, "security_action", w.members.mod, act("raid_mode_on", { hours: 2 }));
    expect(done.prepared).toMatchObject({ risk: "low", effect: { raises: true }, summary: expect.stringContaining("120 min") });
    expect(w.live().moderation).toMatchObject({ raidMode: true, raidModeUntil: expect.any(String) });
    expect(await press(w, done.row!.id, w.members.mod)).toMatchObject({ ok: false });
    const reverse = await press(w, done.row!.id, w.members.admin);
    expect(reverse).toMatchObject({ ok: true, prepared: { risk: "confirm", effect: { lowers: true } } });
    await takeBack(w, done.row!.id, w.members.admin);
    expect(w.live().moderation.raidMode).toBe(false);
  });

  it("pauses invites and lets them work again in the asker's name", async () => {
    const edits = () => w.rest.calls.filter((c) => c.method === "PATCH" && /^\/guilds\/\d+$/.test(c.route)).map((c) => ({ features: c.body.features, reason: c.reason }));
    const done = await perform(w, "security_action", w.members.mod, act("raid_mode_on", { reason: "bots joining" }));
    expect(edits()).toEqual([{ features: ["INVITES_DISABLED"], reason: expect.stringMatching(new RegExp(`^ZARU AI · ${w.members.mod.id} · .*bots joining`)) }]);
    await takeBack(w, done.row!.id, w.members.admin);
    expect(edits().slice(1)).toEqual([{ features: [], reason: expect.stringMatching(new RegExp(`^ZARU AI · ${w.members.admin.id} · `)) }]);
  });

  it("defaults to 30 minutes, and isn't undone once it was set again", async () => {
    const done = await perform(w, "security_action", w.members.mod, act("raid_mode_on"));
    expect(done.prepared.summary).toContain("30 min");
    expect(await refusal(w, "security_action", w.members.mod, act("raid_mode_on"))).toMatch(/already on/);
    w.live().moderation.raidModeUntil = new Date(Date.now() + 9_000_000).toISOString();
    expect(await press(w, done.row!.id, w.members.admin)).toMatchObject({ ok: false, error: expect.stringContaining("Changed since") });
  });

  it("goes off on an admin's card; undoing that puts it on again at once, for the time that was left", async () => {
    expect(await refusal(w, "security_action", w.members.admin, act("raid_mode_off"))).toMatch(/isn't on/);
    Object.assign(w.live().moderation, { raidMode: true, raidModeUntil: new Date(Date.now() + 40 * 60_000).toISOString() });
    expect(await refusal(w, "security_action", w.members.mod, act("raid_mode_off"))).toMatch(/admin/);
    const done = await perform(w, "security_action", w.members.admin, act("raid_mode_off"));
    expect(done.prepared.risk).toBe("confirm");
    const back = await takeBack(w, done.row!.id, w.members.admin);
    expect(back.prepared).toMatchObject({ risk: "low", summary: expect.stringContaining("40 min") });
    expect(w.live().moderation.raidMode).toBe(true);
  });
});

describe("Discord's incident actions", () => {
  const inHours = (h: number) => new Date(Date.now() + h * 3_600_000).toISOString();
  const hoursLeft = (at: string | null) => Math.round((Date.parse(at ?? "") - Date.now()) / 3_600_000);

  it("pauses for a mod at once, keeping the other pause as it is", async () => {
    w.incidents.dms_disabled_until = inHours(5);
    const { dms_disabled_until } = w.incidents;
    const done = await perform(w, "security_action", w.members.mod, act("pause_invites", { hours: 3 }));
    expect(done.prepared).toMatchObject({ risk: "low", effect: { raises: true } });
    expect(hoursLeft(w.incidents.invites_disabled_until)).toBe(3);
    expect(w.incidents.dms_disabled_until).toBe(dms_disabled_until);
    await perform(w, "security_action", w.members.mod, act("pause_dms", { hours: 24 }));
    expect(hoursLeft(w.incidents.dms_disabled_until)).toBe(24);
    expect(hoursLeft(w.incidents.invites_disabled_until)).toBe(3);
  });

  it("never shortens a pause that way, and stops at 24 hours", async () => {
    w.incidents.invites_disabled_until = inHours(10);
    expect(await refusal(w, "security_action", w.members.mod, act("pause_invites", { hours: 1 }))).toMatch(/already paused/);
    expect(await refusal(w, "security_action", w.members.mod, act("pause_dms", { hours: 25 }))).toMatch(/24 hours/);
  });

  it("resumes on an admin's card", async () => {
    expect(await refusal(w, "security_action", w.members.admin, act("resume_invites"))).toMatch(/aren't paused/);
    w.guildRaw.features = ["INVITES_DISABLED"];
    expect(await refusal(w, "security_action", w.members.admin, act("resume_invites"))).toMatch(/without an end time/);
    w.guildRaw.features = [];
    w.incidents.invites_disabled_until = inHours(4);
    expect(await refusal(w, "security_action", w.members.mod, act("resume_invites"))).toMatch(/admin/);
    const done = await perform(w, "security_action", w.members.admin, act("resume_invites"));
    expect(done.prepared).toMatchObject({ risk: "confirm", effect: { lowers: true } });
    expect(w.incidents.invites_disabled_until).toBeNull();
    const back = await takeBack(w, done.row!.id, w.members.admin);
    expect(back.prepared.risk).toBe("low");
    expect(hoursLeft(w.incidents.invites_disabled_until)).toBe(4);
  });

  it("undoing a longer pause goes back to the shorter one, on a card", async () => {
    w.incidents.dms_disabled_until = inHours(2);
    const done = await perform(w, "security_action", w.members.mod, act("pause_dms", { hours: 12 }));
    expect(hoursLeft(w.incidents.dms_disabled_until)).toBe(12);
    const back = await takeBack(w, done.row!.id, w.members.admin);
    expect(back.prepared.risk).toBe("confirm");
    expect(hoursLeft(w.incidents.dms_disabled_until)).toBe(2);
  });

  it("won't undo a pause someone set to another time, or act when Discord can't be asked", async () => {
    const done = await perform(w, "security_action", w.members.mod, act("pause_invites", { hours: 2 }));
    w.incidents.invites_disabled_until = inHours(6);
    expect(await press(w, done.row!.id, w.members.admin)).toMatchObject({ ok: false, error: expect.stringContaining("Changed since") });
    w.rest.fail("GET", /^\/guilds\/\d+$/, 0);
    expect(await refusal(w, "security_action", w.members.mod, act("pause_invites", { hours: 20 }))).toMatch(/couldn't check/);
  });
});

it("needs a mod with the server permission for it", async () => {
  expect(await refusal(w, "security_action", w.members.vip, act("lockdown"))).toMatch(/staff/);
  w.home.setPerms(w.roles.mod.id, ["ManageMessages"]);
  expect(await refusal(w, "security_action", w.members.mod, act("raid_mode_on"))).toMatch(/Manage Server/);
  expect(await refusal(w, "security_action", w.members.mod, act("melt_down"))).toBeTruthy();
});
