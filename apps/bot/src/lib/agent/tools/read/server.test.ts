import { beforeEach, describe, expect, it } from "vitest";
import { aiPolicies, channelDailyMessages, quarantineConfig } from "@knox/db";
import { audienceCovers } from "../../gate.js";
import { resetReachForTests, setReach } from "../../reach.js";
import { HOOK_TOKEN, SAID, callAs, createReadWorld, everything, refusalAs, today, trustedText, untrustedText, type ReadWorld } from "./testing/fixture.js";

let world: ReadWorld;
beforeEach(() => {
  world = createReadWorld();
});

describe("server_overview", () => {
  it("gives everyone the basics and staff a little more, without places the asker can't open", async () => {
    world.settings.features.rulesChannelId = world.places.lair.id;
    const member = await callAs(world, world.members.member, "server_overview", {});
    expect(member.data).toMatchObject({ name: "Home", owner: `<@${world.guild.ownerId}>`, modules: { community: expect.any(Boolean) } });
    expect(member.data).not.toHaveProperty("rulesChannel");
    expect(member.data).not.toHaveProperty("explicitFilter");
    expect(member.sensitive).toBe(false);
    world.settings.features.rulesChannelId = world.channels.general.id;
    const mod = await callAs(world, world.members.mod, "server_overview", {});
    expect(mod.data).toMatchObject({ explicitFilter: "off", rulesChannel: { id: world.channels.general.id, name: "general" } });
    expect(mod.sourceChannelIds).toEqual([world.channels.general.id]);
    expect(everything(mod)).not.toContain(HOOK_TOKEN);
  });
});

describe("server_stats", () => {
  it("shows members the channels they can open, and people as ids", async () => {
    type Stats = { mostActiveMembers: unknown[]; busyChannelsTheAskerCanOpen: Array<{ id: string }> };
    const member = await callAs(world, world.members.member, "server_stats", { days: 7 });
    expect(member.data).toMatchObject({ messages: 50, joins: 3, leaves: 1, voiceMinutes: 90 });
    expect((member.data as Stats).busyChannelsTheAskerCanOpen).toEqual([{ id: world.channels.general.id, name: "general", messages: 25 }]);
    expect((member.data as Stats).mostActiveMembers[0]).toEqual({ who: `<@${world.members.member.id}>`, messages: 30 });
    expect(member.sourceChannelIds).toEqual([world.channels.general.id]);
    expect(member.sensitive).toBe(false);
    const mod = await callAs(world, world.members.mod, "server_stats", { days: 7 });
    expect((mod.data as Stats).busyChannelsTheAskerCanOpen.map((row) => row.id)).toEqual([world.channels.general.id, world.places.vipOnly.id]);
    // VIPs aren't staff, so this isn't staff-only; the leak guard compares #vip-only with the reply's channel
    expect(mod.sensitive).toBe(false);
    expect(mod.sourceChannelIds).toContain(world.places.vipOnly.id);
    expect(everything(mod)).not.toContain(world.places.lair.id);
    world.db.rows.set(channelDailyMessages, [{ guildId: world.guild.id, day: today(), channelId: world.channels.staff.id, messages: 5 }]);
    expect((await callAs(world, world.members.mod, "server_stats", { days: 7 })).sensitive).toBeUndefined();
  });
});

describe("list_events", () => {
  type Events = { events: Array<{ id: string; elsewhere?: boolean; link: string; channel?: { id: string } }>; giveaways: Array<{ id: number }>; lottery: { channel?: unknown } | null; scheduledPosts?: unknown[] };

  it("carries #vip-only as a source when a VIP is told about its event", async () => {
    const outcome = await callAs(world, world.members.vip, "list_events", { include_past: false });
    const data = outcome.data as Events;
    expect(data.events.map((event) => event.id)).toEqual([world.events.open, world.events.vip]);
    expect(data.events[1]!.channel).toEqual({ id: world.places.vipOnly.id, name: "vip-only" });
    expect(outcome.sourceChannelIds).toContain(world.places.vipOnly.id);
    // so core's leak guard keeps it out of a public reply in #general
    expect(audienceCovers(world.places.vipOnly, world.channels.general)).toBe(false);
    expect(untrustedText(outcome)).toContain(SAID.vipEvent);
    expect(trustedText(outcome)).not.toContain(SAID.vipEvent);
    expect(outcome.summary).not.toContain("server_faq");
  });

  it("names no event, giveaway or post that stands in an AI-free channel, only that it is there", async () => {
    setReach({ aiAllowed: async () => true, aiStaysOut: async () => true, hiddenAuthors: async () => new Set<string>() });
    const member = await callAs(world, world.members.vip, "list_events", { include_past: false });
    const staff = await callAs(world, world.members.mod, "list_events", { include_past: false });
    resetReachForTests();
    expect((member.data as Events).events.map((event) => event.id)).toEqual([world.events.open, world.events.vip]);
    expect(everything(member)).not.toContain(SAID.vipEvent);
    expect((staff.data as Events).scheduledPosts).toMatchObject([{ text: expect.stringContaining("stays out of") }]);
    for (const text of [SAID.post, SAID.prize]) expect(everything(staff)).not.toContain(text);
  });

  it("points to the server's own knowledge when Discord has no event", async () => {
    world.rest.on("GET", /scheduled-events$/, () => []);
    const outcome = await callAs(world, world.members.member, "list_events", { include_past: false });
    expect(outcome.data).toMatchObject({ events: [] });
    expect(outcome.summary).toMatch(/^0 events coming up or happening, .*Regular events may be written down only in server_faq\./);
  });

  it("tells a member nothing about it, nor about posts and giveaways elsewhere", async () => {
    const outcome = await callAs(world, world.members.member, "list_events", { include_past: true });
    const data = outcome.data as Events;
    expect(data.events).toMatchObject([{ id: world.events.open, elsewhere: true, interested: 4 }]);
    expect(data.events[0]!.link).toContain(world.events.open);
    expect(data.giveaways.map((row) => row.id)).toEqual([7]);
    expect(data.lottery).toMatchObject({ pot: 500 });
    expect(data.lottery).not.toHaveProperty("channel");
    expect(data.scheduledPosts).toBeUndefined();
    expect(everything(outcome)).not.toMatch(/Champagne|Doom|doom/);
    expect(everything(outcome)).not.toContain(world.places.vipOnly.id);
    expect(outcome.sourceChannelIds).toEqual([world.channels.general.id]);
    expect(outcome.sensitive).toBe(false);
  });

  it("adds scheduled posts for staff, which makes the result staff-only, and survives Discord being away", async () => {
    world.rest.fail("GET", /scheduled-events$/, 50013);
    const outcome = await callAs(world, world.members.mod, "list_events", { include_past: false });
    expect((outcome.data as Events).scheduledPosts).toHaveLength(1);
    expect(outcome.data).toMatchObject({ eventsUnavailable: true, events: [] });
    expect(outcome.summary).toMatch(/^I couldn't read Discord's events right now, so there may be some\./);
    expect(outcome.summary).not.toContain("0 events");
    expect(untrustedText(outcome)).toContain(SAID.post);
    expect(outcome.sensitive).toBe(true);
  });
});

describe("list_events without the database", () => {
  it("says what it couldn't read instead of counting none", async () => {
    world.db.failing.on = true;
    const outcome = await callAs(world, world.members.mod, "list_events", { include_past: false });
    expect(outcome.summary).toMatch(/^I couldn't read the giveaways, the lottery, the scheduled posts right now, so there may be some\./);
    expect(outcome.summary).not.toMatch(/0 active|0 scheduled/);
    expect(outcome.data).toMatchObject({ giveawaysUnavailable: true, lotteryUnavailable: true, scheduledPostsUnavailable: true, lottery: null });
    const member = await callAs(world, world.members.member, "list_events", { include_past: false });
    expect(everything(member)).not.toMatch(/scheduled ?posts/i);
    world.db.failing.on = false;
    expect(trustedText(await callAs(world, world.members.mod, "list_events", { include_past: false }))).not.toMatch(/couldn't read|Unavailable/);
  });
});

describe("list_server_items", () => {
  it("takes what is looked for the way people write it", async () => {
    const one = async (kind: string, query: string) => items((await callAs(world, world.members.owner, "list_server_items", { kind, query })).data);
    expect(await one("bans", "@smuggler")).toHaveLength(1);
    expect(await one("emojis", `:${SAID.emojiName}:`)).toHaveLength(1);
    for (const query of ["openCODE", "discord.gg/openCODE", "https://discord.gg/openCODE", "https://discord.com/invite/openCODE"]) expect(await one("invites", query), query).toMatchObject([{ code: "openCODE" }]);
    expect(await one("invites", "https://discord.gg/otherCODE")).toEqual([]);
  });

  const items = (data: unknown) => (data as { items: Array<Record<string, unknown>> }).items;

  it("lets members list emojis and stickers only", async () => {
    const emojis = await callAs(world, world.members.member, "list_server_items", { kind: "emojis", query: "" });
    expect(items(emojis.data)).toEqual([{ id: "900000000000000001" }]);
    expect(untrustedText(emojis)).toContain(SAID.emojiName);
    expect(emojis.sensitive).toBe(false);
    for (const kind of ["invites", "webhooks", "automod_rules", "bans"]) expect(await refusalAs(world, world.members.member, "list_server_items", { kind, query: "" })).toMatch(/Only staff/);
  });

  it("needs the matching Discord permission for each other kind", async () => {
    const { mod } = world.members;
    expect(await refusalAs(world, mod, "list_server_items", { kind: "webhooks", query: "" })).toMatch(/Manage Webhooks/);
    expect(await refusalAs(world, mod, "list_server_items", { kind: "invites", query: "" })).toMatch(/Manage Server/);
    expect(await refusalAs(world, mod, "list_server_items", { kind: "automod_rules", query: "" })).toMatch(/Manage Server/);
    expect(await refusalAs(world, mod, "list_server_items", { kind: "bans", query: "" })).toBeNull();
  });

  it("lists webhooks without tokens or addresses, their names untrusted", async () => {
    world.home.setPerms(world.roles.mod.id, ["ManageWebhooks", "ManageGuild", "BanMembers"]);
    const mod = await callAs(world, world.members.mod, "list_server_items", { kind: "webhooks", query: "" });
    expect(items(mod.data)).toMatchObject([{ id: "700000000000000001", channel: { id: world.channels.general.id }, type: "incoming", by: `<@${world.members.mod.id}>` }]);
    expect(mod.data).toMatchObject({ notShown: 1 });
    const owner = await callAs(world, world.members.owner, "list_server_items", { kind: "webhooks", query: "" });
    expect(items(owner.data)).toHaveLength(2);
    for (const outcome of [mod, owner]) {
      expect(everything(outcome)).not.toContain(HOOK_TOKEN);
      expect(everything(outcome)).not.toMatch(/api\/webhooks|"url"|"token"/);
      expect(untrustedText(outcome)).toContain(SAID.hookName);
      expect(trustedText(outcome)).not.toContain(SAID.hookName);
    }
  });

  it("lists invites and AutoMod rules without channels hidden from the asker", async () => {
    world.home.setPerms(world.roles.mod.id, ["ManageGuild"]);
    const invites = await callAs(world, world.members.mod, "list_server_items", { kind: "invites", query: "" });
    expect(items(invites.data)).toMatchObject([{ code: "openCODE", uses: 3, by: `<@${world.members.mod.id}>`, expires: "never" }]);
    const rules = await callAs(world, world.members.mod, "list_server_items", { kind: "automod_rules", query: "" });
    expect(items(rules.data)).toMatchObject([{ on: true, exemptChannels: [`<#${world.channels.general.id}>`], then: ["block the message", "alert staff"] }]);
    expect(untrustedText(rules)).toContain("badwalnut");
    expect(everything(rules)).not.toContain(world.places.lair.id);
  });

  it("lists bans with reasons and names untrusted, and searches them", async () => {
    const outcome = await callAs(world, world.members.mod, "list_server_items", { kind: "bans", query: "smug" });
    expect(items(outcome.data)).toEqual([{ who: "<@500000000000000001>" }]);
    expect(outcome.sensitive).toBe(true);
    expect(outcome.untrusted!.find((block) => block.source === "ban_reason")!.text).toContain(SAID.banReason);
    expect(trustedText(outcome)).not.toMatch(/smuggler|smuggling/);
    expect(items((await callAs(world, world.members.mod, "list_server_items", { kind: "bans", query: "nobody" })).data)).toEqual([]);
  });
});

describe("list_server_items, further", () => {
  it("looks through every page of bans, and says when there are more", async () => {
    const all = Array.from({ length: 1_500 }, (_, i) => ({ reason: null, user: { id: String(600000000000000000n + BigInt(i)), username: `raider${i}`, global_name: null, discriminator: "0", avatar: null } }));
    let rows = all;
    world.rest.on("GET", /\/bans$/, (call) => rows.filter((ban) => BigInt(ban.user.id) > BigInt(call.query?.get("after") ?? 0)).slice(0, Number(call.query?.get("limit"))));
    const newest = await callAs(world, world.members.mod, "list_server_items", { kind: "bans", query: "raider1499" });
    expect(newest.data).toMatchObject({ items: [{ who: `<@${all[1_499]!.user.id}>` }] });
    expect((await callAs(world, world.members.mod, "list_server_items", { kind: "bans", query: "" })).summary).toMatch(/^1,?500 bans/);
    rows = Array.from({ length: 1_000 }, (_, i) => all[i]!);
    world.rest.on("GET", /\/bans$/, () => rows);
    expect(await callAs(world, world.members.mod, "list_server_items", { kind: "bans", query: "nobody" })).toMatchObject({ data: { partial: true }, summary: expect.stringContaining("Only the first 10000 bans") });
  });

  it("gives timed-out staff no staff list", async () => {
    world.members.mod.communicationDisabledUntilTimestamp = Date.now() + 600_000;
    expect(await refusalAs(world, world.members.mod, "list_server_items", { kind: "bans", query: "" })).toMatch(/timed out/);
    expect(await refusalAs(world, world.members.mod, "list_server_items", { kind: "emojis", query: "" })).toBeNull();
  });
});

describe("staff_list", () => {
  type Staff = { staff: Array<{ rank: string; roles: Array<{ name: string }>; people: Array<{ who: string; lastActive?: string }> }>; humanRoute: Record<string, unknown> };

  it("lists staff by rank from the mapped roles, and how members reach them", async () => {
    const outcome = await callAs(world, world.members.member, "staff_list", {});
    const { staff, humanRoute } = outcome.data as Staff;
    const mods = staff.find((group) => group.rank === "mod")!;
    expect(mods.roles).toMatchObject([{ name: "Mod" }]);
    expect(mods.people.map((row) => row.who).sort()).toEqual([`<@${world.members.mod.id}>`, `<@${world.members.mod2.id}>`].sort());
    // the modmail channel is staff-only: a member isn't given its id, but is told that a DM to ZARU works
    expect(humanRoute).toMatchObject({ tickets: true, modmail: true, modmailChannelId: null, appealChannelId: world.channels.general.id });
    expect(outcome.summary).toMatch(/DM.*modmail/);
    expect(outcome.sensitive).toBe(false);
    expect(everything(outcome)).not.toContain(world.channels.staff.id);
    expect((await callAs(world, world.members.mod, "staff_list", {})).data).toMatchObject({ humanRoute: { modmailChannelId: world.channels.staff.id } });
  });

  it("shows a co-owner of the AI with the rank people know them by", async () => {
    world.db.rows.set(aiPolicies, [{ guildId: world.guild.id, policy: { coOwnerIds: [world.members.mod.id] }, version: 1, ownerId: world.guild.ownerId, ownerTold: null, updatedBy: "1", updatedAt: new Date() }]);
    const { staff } = (await callAs(world, world.members.member, "staff_list", {})).data as Staff;
    expect(staff.filter((group) => group.people.some((row) => row.who === `<@${world.members.mod.id}>`)).map((group) => group.rank)).toEqual(["mod"]);
  });

  it("falls back on Discord's powers when no role is mapped, and says when nothing is set up", async () => {
    world.home.setConfig({ permissionRows: [] });
    world.settings.features.ticketCategoryId = null;
    world.settings.features.modmailChannelId = null;
    world.db.rows.set(quarantineConfig, []);
    const outcome = await callAs(world, world.members.member, "staff_list", {});
    expect((outcome.data as Staff).staff.flatMap((group) => group.people.map((row) => row.who))).toContain(`<@${world.members.admin.id}>`);
    expect(outcome.data).toMatchObject({ humanRoute: { tickets: false, modmail: false, modmailChannelId: null, appealChannelId: null } });
    expect(outcome.summary).toMatch(/no staff roles are mapped.*mention a mod/);
    expect(outcome.summary).not.toMatch(/ticket|modmail|appeal/);
  });
});
