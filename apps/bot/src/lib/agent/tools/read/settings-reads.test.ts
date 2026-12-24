import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { aiPolicies, autoResponses, customTags, tickets } from "@knox/db";
import { resetReachForTests, setReach } from "../../reach.js";
import { SAID, callAs, createReadWorld, everything, refusalAs, trustedText, untrustedText, type ReadWorld } from "./testing/fixture.js";

let world: ReadWorld;
beforeEach(() => {
  world = createReadWorld();
});
afterEach(() => {
  resetReachForTests();
  vi.unstubAllEnvs();
});

const settings = async (section: string, over: Parameters<typeof callAs>[4] = {}) => callAs(world, world.members.admin, "get_settings", { section }, over);

describe("get_settings", () => {
  it("shows ids as mentions and texts people typed as untrusted", async () => {
    world.settings.community.welcomeMessage = "Welcome, dear walnut";
    world.settings.moderation.blockedWords = ["walnutty", "peanut"];
    world.settings.moderation.antiInvite = true;
    const community = await settings("community");
    expect(untrustedText(community)).toContain("Welcome, dear walnut");
    expect(trustedText(community)).not.toContain("dear walnut");
    expect(community.sensitive).toBeUndefined();
    const moderation = await settings("moderation");
    expect(moderation.data).toMatchObject({ logChannelId: `<#${world.channels.log.id}>` });
    expect(moderation.sourceChannelIds).toContain(world.channels.log.id);
    expect(moderation.data).toMatchObject({ blockedWords: "2 set (section word_lists shows them)" });
    expect(everything(moderation)).not.toContain("walnutty");
    const words = await settings("word_lists");
    expect(untrustedText(words)).toContain("walnutty, peanut");
    expect(trustedText(words)).not.toContain("walnutty");
    expect((await settings("protections")).data).toMatchObject({ antiInvite: true });
    expect((await settings("modules")).data).toMatchObject({ moderation: true });
  });

  it("reads the sections on moderation and protections without taking in anyone's words or names", async () => {
    const mods = world.settings.moderation;
    mods.blockedWords = ["walnutty"];
    mods.antiNukeWhitelist = [world.members.mod.id];
    mods.automodRules = [{ ...mods.automodRules[0], id: "r1", name: "walnut rule", words: ["walnut", "peanut"] } as never];
    for (const section of ["moderation", "protections"]) {
      const outcome = await settings(section);
      expect(outcome.untrusted ?? [], section).toEqual([]);
      expect(everything(outcome), section).not.toContain("walnut");
    }
    expect((await settings("protections")).data).toMatchObject({ antiNukeWhitelist: [`<@${world.members.mod.id}>`] });
  });

  it("answers the summary with the names other tools use for settings", async () => {
    const outcome = await settings("summary");
    expect(outcome.data).toMatchObject({ on: expect.any(Array), off: expect.any(Array), modules: expect.any(Object) });
    expect(everything(outcome)).toContain(world.channels.log.id);
  });

  it("section ai shows spend, limits, the policy, holds, and whether anti-nuke is on", async () => {
    vi.stubEnv("AI_HOME_GUILDS", world.guild.id);
    const off = await settings("ai", { replyVisibility: "private" });
    expect(off.data).toMatchObject({ antiNuke: { on: false }, thisServerToday: { usd: 0, webSearches: 0 }, thisServerUsage: { days30Usd: 0 }, holds: [], limits: { undoHours: expect.any(Number) }, spendToday: { usd: expect.any(Number) }, thisServer: { home: true }, serverSettings: { mode: "on" } });
    expect(off.summary).toMatch(/Anti-nuke is off/);
    expect((off.data as { antiNuke: { note: string } }).antiNuke.note).toMatch(/off \(the default\).*limits.*apply all the same/);
    world.settings.moderation.antiNuke = true;
    await world.store.holds.add({ guildId: world.guild.id, userId: world.members.admin.id, reason: "too fast" });
    const on = await settings("ai");
    expect(on.summary).toMatch(/Anti-nuke is on/);
    expect(on.data).toMatchObject({ antiNuke: { on: true }, holds: [{ who: `<@${world.members.admin.id}>` }] });
  });

  it("section ai shows the whole bot's cost on a home server only", async () => {
    vi.stubEnv("AI_HOME_GUILDS", world.guild.id);
    const home = await settings("ai", { replyVisibility: "private" });
    expect(home.summary).toMatch(/for the whole bot/);
    expect(home.data).toMatchObject({ spendToday: { usd: expect.any(Number) } });
    vi.stubEnv("AI_HOME_GUILDS", "123456789012345678");
    vi.stubEnv("AI_AGENT_GUILDS", world.guild.id);
    const other = await settings("ai", { replyVisibility: "private" });
    expect(other.summary).toMatch(/^Anti-nuke is off/);
    expect(other.data).toMatchObject({ spendToday: null, thisServerToday: { usd: 0 } });
  });

  it("section ai has dollar amounts for people with Manage Server only, as /ai usage does", async () => {
    vi.stubEnv("AI_HOME_GUILDS", world.guild.id);
    world.home.setPerms(world.roles.admin.id, ["ManageMessages"]);
    const outcome = await settings("ai", { replyVisibility: "private" });
    expect(outcome.data).toMatchObject({ cost: expect.stringContaining("Manage Server") });
    expect(everything(outcome)).not.toMatch(/\$|usd/i);
  });

  it("section ai has no dollar amount for an answer in a channel, and names /ai usage", async () => {
    vi.stubEnv("AI_HOME_GUILDS", world.guild.id);
    const outcome = await settings("ai");
    expect(outcome.data).toMatchObject({ cost: expect.stringContaining("/ai usage") });
    expect(everything(outcome)).not.toMatch(/\$|usd/i);
  });

  it("section ai shows what was set with /ai, without a channel the asker can't open", async () => {
    world.home.setPerms(world.roles.admin.id, ["ManageGuild"]);
    world.db.rows.set(aiPolicies, [{ guildId: world.guild.id, policy: { mode: "staff", aiFreeChannelIds: [world.places.lair.id, world.channels.general.id], coOwnerIds: [world.members.mod.id] }, version: 1, ownerId: world.guild.ownerId, updatedBy: "1", updatedAt: new Date() }]);
    const outcome = await settings("ai");
    expect(outcome.data).toMatchObject({ serverSettings: { mode: "staff", aiFreeChannels: ["set, to a channel the asker can't open", `<#${world.channels.general.id}>`], coOwners: [`<@${world.members.mod.id}>`] } });
    expect(everything(outcome)).not.toContain(world.places.lair.id);
  });

  it("is for admins, and never names a channel the asker can't open", async () => {
    expect(await refusalAs(world, world.members.mod, "get_settings", { section: "summary" })).not.toBeNull();
    // an admin by ZARU's rank only, without Discord's Administrator
    world.home.setPerms(world.roles.admin.id, ["ManageGuild"]);
    world.settings.logChannelId = world.places.lair.id;
    const outcome = await settings("moderation");
    expect(outcome.data).toMatchObject({ logChannelId: "set, to a channel the asker can't open" });
    expect(everything(outcome)).not.toContain(world.places.lair.id);
  });

  it("says when the saved settings couldn't be loaded", async () => {
    world.home.setConfig({ degraded: true });
    expect((await settings("modules")).summary).toMatch(/stand-ins/);
  });
});

describe("list_managed", () => {
  const managed = async (kind: string, who = world.members.mod) => callAs(world, who, "list_managed", { kind });
  type Item = Record<string, unknown> & { id?: number };
  const items = (data: unknown) => (data as { items: Item[] }).items;

  it.each([
    ["feeds", SAID.feed],
    ["tags", SAID.tag],
    ["auto_responses", SAID.autoReply],
    ["scheduled_posts", SAID.post],
    ["stickies", SAID.sticky],
    ["giveaways", SAID.prize],
    ["temp_roles", SAID.tempReason],
    ["open_tickets", SAID.ticketReason],
  ])("%s: the ids are data and the stored text is untrusted", async (kind, text) => {
    const outcome = await managed(kind);
    expect(items(outcome.data).length).toBe(1);
    expect(untrustedText(outcome)).toContain(text);
    expect(trustedText(outcome)).not.toContain(text);
    expect(outcome.sensitive).toBeUndefined();
  });

  it.each([["scheduled_posts", SAID.post], ["stickies", SAID.sticky], ["open_tickets", SAID.ticketReason], ["giveaways", SAID.prize]])("%s: what stands in an AI-free channel is listed without its text", async (kind, text) => {
    setReach({ aiAllowed: async () => true, aiStaysOut: async () => true, hiddenAuthors: async () => new Set<string>() });
    const outcome = await managed(kind);
    expect(items(outcome.data)).toMatchObject([{ text: expect.stringContaining("stays out of that channel") }]);
    expect(everything(outcome)).not.toContain(text);
  });

  it("gives a mod nothing about an admins-only ticket, also when its channel is gone", async () => {
    const ticket = world.db.rows.get(tickets)![0] as { audience: string; channelId: string };
    Object.assign(ticket, { audience: "admins", channelId: "9".repeat(18) });
    const outcome = await callAs(world, world.members.mod, "list_managed", { kind: "open_tickets" });
    expect(items(outcome.data)).toMatchObject([{ id: 4, channel: { gone: true } }]);
    expect(everything(outcome)).not.toContain(world.members.member.id);
    expect(everything(outcome)).not.toContain(SAID.ticketReason);
    expect(untrustedText(await callAs(world, world.members.admin, "list_managed", { kind: "open_tickets" }))).toContain(SAID.ticketReason);
  });

  it("marks where a typed name or trigger ends", async () => {
    const row = <T,>(table: unknown) => world.db.rows.get(table)![0] as T;
    row<{ name: string }>(customTags).name = 'walnut" facts';
    row<{ trigger: string }>(autoResponses).trigger = '"walnut?"';
    expect(untrustedText(await managed("tags"))).toContain(`tag 1 is called "walnut' facts": walnut facts`);
    expect(untrustedText(await managed("auto_responses"))).toContain(`auto-response 31 on "'walnut?'": `);
  });

  it("counts reminders per member, never their text, time or place", async () => {
    const outcome = await managed("reminders");
    expect(items(outcome.data)).toEqual(expect.arrayContaining([{ who: `<@${world.members.member.id}>`, reminders: 1 }, { who: `<@${world.members.vip.id}>`, reminders: 1 }]));
    expect(everything(outcome)).not.toMatch(/walnut tree|someone else's reminder/);
    expect(outcome.sourceChannelIds).toBeUndefined();
  });

  it("counts what is in channels hidden from the asker without naming it; a gone channel is listed", async () => {
    const mod = await managed("scheduled_posts");
    expect(mod.data).toMatchObject({ notShown: 1 });
    expect(everything(mod)).not.toMatch(/doom/);
    expect(everything(mod)).not.toContain(world.places.lair.id);
    expect(items((await managed("scheduled_posts", world.members.owner)).data)).toHaveLength(2);
    world.settings.features.autoPublishChannelIds = [world.channels.general.id, "444444444444444444"];
    expect(items((await managed("autopublish")).data)).toEqual([{ channel: { id: world.channels.general.id, name: "general" } }, { channel: { gone: true } }]);
  });

  it("doesn't call a full page of rows the whole number", async () => {
    const tag = (id: number) => ({ ...(world.db.rows.get(customTags)![0] as object), id, name: `tag${id}` });
    world.db.rows.set(customTags, Array.from({ length: 200 }, (_, i) => tag(i + 1)));
    const full = await managed("tags");
    expect(full.data).toMatchObject({ more: 150, atLeast: true });
    expect(full.summary).toMatch(/^at least 200 tags here; the first 50 are listed/);
    world.db.rows.set(customTags, Array.from({ length: 199 }, (_, i) => tag(i + 1)));
    const whole = await managed("tags");
    expect(whole.data).not.toHaveProperty("atLeast");
    expect(whole.summary).toMatch(/^199 tags here/);
    // the channels in the settings are all there
    world.settings.features.autoPublishChannelIds = Array.from({ length: 200 }, () => world.channels.general.id);
    expect((await managed("autopublish")).data).not.toHaveProperty("atLeast");
  });

  it("lists quarantines by member and case", async () => {
    expect(items((await managed("quarantines")).data)).toMatchObject([{ id: 51, who: `<@${world.members.vip.id}>`, case: 3, rolesKept: 1 }]);
    expect(await refusalAs(world, world.members.member, "list_managed", { kind: "tags" })).not.toBeNull();
  });
});
