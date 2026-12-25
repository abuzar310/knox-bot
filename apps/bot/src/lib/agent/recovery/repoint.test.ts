import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { guildSettingsSchema, type GuildSettings } from "@knox/config";
import { aiPolicies, applicationForms, auditLogs, bumpReminders, feedSubscriptions, giveaways, guildIncomeRoles, kbEntries, kbSettings, levelRewards, quarantineConfig, reactionPanels, scheduledPosts, shopItems, stickyMessages, stickyRoles, tempRoles } from "@knox/db";

vi.mock("../../../config/save-settings.js", async (original) => ({ ...(await original<object>()), persistGuildSettings: (await import("../tools/content/testing/settings.js")).saveInPlace }));

import { setQuarantineRole } from "../../role-guard.js";
import { clearAgentRuntimeForTests } from "../runtime.js";
import { contextFor } from "../testing/fakes.js";
import { recoveryWorld, type RecoveryWorld } from "../testing/recovery-store.js";
import { aiFreeAmong, pathsTo, recordedHelp, recordedPowers, repoint, type Pointing } from "./repoint.js";
import { channelShapeOf, roleShapeOf } from "./shapes.js";

const OLD = "700000000000000031";
const OLDER = "700000000000000030";
const OTHER = "700000000000000039";
const ID_KEY = { channel: /(?:Channel|Category)Ids?(?:\[\])?$|(?:^|\.)channelId$/, role: /RoleIds?(?:\[\])?$|(?:^|\.)roleId$/ };

let w: RecoveryWorld;
beforeEach(() => {
  w = recoveryWorld();
});
afterEach(() => {
  setQuarantineRole(w.guild.id, null);
  clearAgentRuntimeForTests();
});

const live = () => w.client.guildConfig.peek(w.guild.id)!.settings;
const tell = async (kind: Pointing, to: string, over: object = {}) => repoint(await contextFor(w, w.members.admin), kind, { from: [OLD, OLDER], to, ...over });
/** the first row of a table, and whether another server's row stayed as it was */
const first = (table: Parameters<RecoveryWorld["tables"]["rows"]>[0]) => w.tables.rows(table)[0]! as Record<string, unknown>;

/** settings with every list filled and `id` in each place that takes the id of this kind */
function filled(kind: Pointing, id: string): GuildSettings {
  const make = (schema: any, path: string): unknown => {
    const def = schema._def;
    if (def.typeName === "ZodObject") return Object.fromEntries(Object.entries(schema.shape).map(([key, item]) => [key, make(item, path ? `${path}.${key}` : key)]));
    if (def.typeName === "ZodArray") return [make(def.type, `${path}[]`)];
    if (def.innerType ?? def.schema) return make(def.innerType ?? def.schema, path);
    if (def.typeName === "ZodString") return ID_KEY[kind].test(path) ? id : "x";
    return def.typeName === "ZodNumber" ? 1 : def.typeName === "ZodBoolean" ? true : null;
  };
  return make(guildSettingsSchema, "") as GuildSettings;
}

/** every place for a channel or role, by what a restore does with it */
const MOVES = {
  channel: [
    "community.goodbyeChannelId", "community.invitesChannelId", "community.welcomeChannelId",
    "features.alwaysVoiceChannelId", "features.anniversaryChannelId", "features.announcementsChannelId", "features.autoPublishChannelIds[]", "features.autoThreadChannelIds[]", "features.birthdayChannelId", "features.confessionChannelId",
    "features.countingChannelId", "features.digestChannelId", "features.eventReminderChannelId", "features.freeGamesChannelId", "features.levelUpChannelId", "features.mediaOnlyChannelIds[]", "features.musicChannelId", "features.noXpChannelIds[]",
    "features.rulesChannelId", "features.scheduledPurges[].channelId", "features.selfRoleDraft.channelId", "features.starboardChannelId", "features.statsChannelId", "features.ticketCategoryId", "features.voiceHubChannelId",
    "moderation.automodRules[].ignoredChannelIds[]", "moderation.honeypotChannelId", "moderation.ignoredChannelIds[]", "moderation.lockdownChannelIds[]",
  ],
  role: [
    "community.autoRoleId",
    "features.bumpReminderRoleId", "features.delayedRoles[].roleId", "features.emojiRolePanels[].pairs[].roleId", "features.emojiRolePanels[].requiredRoleId", "features.eventReminderRoleId", "features.modmailPingRoleId", "features.pendingDelayedRoles[].roleId",
    "features.protectedRoleIds[]", "features.selfRoleDraft.pairs[].roleId", "features.verifyRoleId", "features.xpMultiplierRoles[].roleId",
    "moderation.automodRules[].ignoredRoleIds[]",
  ],
};
const STAYS = [
  "features.aiChatChannelId", "features.emojiRolePanels[].channelId", "features.logJoinChannelId", "features.logMemberChannelId", "features.logMessageChannelId", "features.logServerChannelId", "features.logVoiceChannelId",
  "features.modmailChannelId", "features.moneyLogChannelId", "features.ticketLogChannelId",
  "logChannelId",
];
/** those ZARU hands out by itself */
const HANDS_OUT = ["community.autoRoleId", "features.delayedRoles[].roleId", "features.emojiRolePanels[].pairs[].roleId", "features.pendingDelayedRoles[].roleId", "features.selfRoleDraft.pairs[].roleId", "features.verifyRoleId"];

describe("ZARU's settings", () => {
  it("every place for a channel or a role in them is on one of the lists", () => {
    expect(pathsTo(filled("channel", OLD), [OLD]).sort()).toEqual([...MOVES.channel, ...STAYS].sort());
    expect(pathsTo(filled("role", OLD), [OLD]).sort()).toEqual(MOVES.role);
  });

  it("a channel moves where ZARU works in it; the logs, modmail and the AI's channel stay and are named", async () => {
    w.home.setConfig({ settings: filled("channel", OLD) } as never);
    const notes = await tell("channel", w.channels.general.id);
    expect(pathsTo(live(), [w.channels.general.id]).sort()).toEqual(MOVES.channel);
    expect(pathsTo(live(), [OLD]).sort()).toEqual(STAYS);
    // each has its own words, with what sets it again
    expect(notes).toHaveLength(STAYS.length);
    expect(new Set(notes).size).toBe(STAYS.length);
    expect(notes).toContain("It was the log channel. Set it again with /setup logs if you want that.");
    expect(notes.filter((note) => !/ again\b/.test(note))).toEqual([]);
    // the card shows them as they are typed
    expect(notes.filter((note) => /[*`]/.test(note))).toEqual([]);
  });

  it("a role moves everywhere when ZARU may hand it out", async () => {
    w.home.setConfig({ settings: filled("role", OLD) } as never);
    expect(await tell("role", w.roles.member.id)).toEqual([]);
    expect(pathsTo(live(), [w.roles.member.id]).sort()).toEqual(MOVES.role);
    expect(pathsTo(live(), [OLD])).toEqual([]);
  });

  it("a powerful one doesn't move to where ZARU hands it out by itself", async () => {
    w.home.setConfig({ settings: filled("role", OLD) } as never);
    const strong = w.home.addRole({ name: "Strong", position: 1, perms: ["BanMembers"] });
    const notes = await tell("role", strong.id);
    expect(pathsTo(live(), [OLD]).sort()).toEqual(HANDS_OUT);
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatch(/^It was the role given on join, the verified role, .+, and stays off there: /);
  });

  it("every id it ever had moves, and a list never names one twice", async () => {
    Object.assign(live().features, { noXpChannelIds: [OLDER, OTHER, OLD], musicChannelId: OLDER, rulesChannelId: OTHER });
    await tell("channel", w.channels.general.id);
    expect(live().features).toMatchObject({ noXpChannelIds: [w.channels.general.id, OTHER], musicChannelId: w.channels.general.id, rulesChannelId: OTHER });
  });

  it("an Undo puts the old id back, also where a role is handed out, and says nothing", async () => {
    const made = "700000000000000099";
    w.home.setConfig({ settings: filled("role", made) } as never);
    expect(await repoint(await contextFor(w, w.members.admin), "role", { from: [made], to: OLD, back: true })).toEqual([]);
    expect(pathsTo(live(), [OLD]).sort()).toEqual(MOVES.role);
  });

  it("a setting that can't be saved is named, and the rest goes on", async () => {
    Object.assign(live().features, { musicChannelId: OLD });
    w.tables.add(bumpReminders, { guildId: w.guild.id, channelId: OLD, dueAt: new Date() });
    const ctx = await contextFor(w, w.members.admin);
    vi.spyOn(w.client.guildConfig, "get").mockRejectedValueOnce(new Error("the database is away"));
    expect(await repoint(ctx, "channel", { from: [OLD], to: w.channels.general.id })).toContain("I couldn't move ZARU's settings to the new one.");
    expect(first(bumpReminders).channelId).toBe(w.channels.general.id);
  });
});

describe("ZARU's tables", () => {
  const row = (over: object) => ({ guildId: w.guild.id, createdBy: "1", ...over });

  it("what a channel was used for moves along, on this server only", async () => {
    const to = w.channels.general.id;
    for (const guildId of [w.guild.id, OTHER]) {
      w.tables.add(feedSubscriptions, row({ guildId, channelId: OLD, kind: "rss", source: "https://example.com/feed", label: "News" }));
      w.tables.add(scheduledPosts, row({ guildId, channelId: OLD, content: "hi", repeat: "daily", nextRunAt: new Date() }));
      w.tables.add(bumpReminders, row({ guildId, channelId: OLDER, dueAt: new Date() }));
      w.tables.add(applicationForms, row({ guildId, name: "Staff", questions: [], reviewChannelId: OLD }));
      w.tables.add(quarantineConfig, row({ guildId, roleId: OTHER, appealChannelId: OLD, reviewChannelId: OLDER }));
      w.tables.add(auditLogs, row({ guildId, actorId: "1", action: "channel-lock", payload: { channelId: OLD, was: null } }));
    }
    w.tables.add(stickyMessages, row({ channelId: OLD, content: "read the rules", lastMessageId: "5" }));
    w.client.stickies.set(OLD, { guildId: w.guild.id, content: "read the rules", lastMessageId: "5" } as never);

    expect(await tell("channel", to)).toEqual([]);
    expect(first(feedSubscriptions)).toMatchObject({ channelId: to });
    expect(first(scheduledPosts)).toMatchObject({ channelId: to });
    expect(first(bumpReminders)).toMatchObject({ channelId: to });
    expect(first(applicationForms)).toMatchObject({ reviewChannelId: to });
    expect(first(quarantineConfig)).toMatchObject({ roleId: OTHER, appealChannelId: to, reviewChannelId: to });
    expect(first(auditLogs)).toMatchObject({ payload: { channelId: to, was: null } });
    // the old message went with the old channel, so the note is posted anew
    expect(first(stickyMessages)).toMatchObject({ channelId: to, lastMessageId: null });
    expect([...w.client.stickies].map(([id, note]) => [id, note.lastMessageId])).toEqual([[to, null]]);
    for (const table of [feedSubscriptions, scheduledPosts, bumpReminders, applicationForms, quarantineConfig, auditLogs]) expect(JSON.stringify(w.tables.rows(table)[1])).not.toContain(to);
  });

  const roleRows = () => {
    w.tables.add(feedSubscriptions, row({ channelId: OTHER, kind: "rss", source: "https://example.com/feed", label: "News", pingRoleId: OLD }));
    w.tables.add(tempRoles, row({ userId: "5", roleId: OLD, expiresAt: new Date(), grantedBy: "1" }));
    w.tables.add(giveaways, row({ channelId: OTHER, messageId: "1", prize: "p", hostId: "1", endsAt: new Date(), requiredRoleId: OLD, bonusRoleId: OLDER }));
    w.tables.add(giveaways, row({ channelId: OTHER, messageId: "2", prize: "p", hostId: "1", endsAt: new Date(), ended: true, requiredRoleId: OLD }));
    w.tables.add(levelRewards, row({ level: 5, roleId: OLD }));
    w.tables.add(shopItems, row({ name: "VIP", price: 5, roleId: OLD }));
    w.tables.add(guildIncomeRoles, row({ roleId: OLD, amount: 5 }));
    w.tables.add(applicationForms, row({ name: "Staff", questions: [], reviewChannelId: OTHER, roleId: OLD }));
    w.tables.add(stickyRoles, row({ userId: "5", roleIds: [OTHER, OLDER, OLD] }));
  };

  it("what a role was used for moves along", async () => {
    roleRows();
    const to = w.roles.member.id;
    expect(await tell("role", to)).toEqual([]);
    expect(first(feedSubscriptions).pingRoleId).toBe(to);
    expect(w.tables.rows(giveaways)).toMatchObject([{ requiredRoleId: to, bonusRoleId: to }, { requiredRoleId: OLD }]);
    for (const table of [tempRoles, levelRewards, shopItems, guildIncomeRoles, applicationForms]) expect(first(table).roleId).toBe(to);
    expect(first(stickyRoles).roleIds).toEqual([OTHER, to]);
  });

  it("a powerful role isn't sold, earned or given back by itself, and that is said once", async () => {
    roleRows();
    const strong = w.home.addRole({ name: "Strong", position: 1, perms: ["ManageRoles"] });
    const notes = await tell("role", strong.id);
    for (const table of [levelRewards, shopItems, guildIncomeRoles, applicationForms]) expect(first(table).roleId).toBe(OLD);
    expect(first(stickyRoles).roleIds).toEqual([OTHER, OLDER, OLD]);
    expect(first(tempRoles).roleId).toBe(strong.id);
    expect(notes).toEqual([expect.stringMatching(/^It isn't back in level rewards, the shop, role incomes, application forms and the roles people get back when they rejoin: /)]);
  });

  it("a table that refuses the write is named, and the others move", async () => {
    w.tables.add(scheduledPosts, row({ channelId: OLD, content: "hi", repeat: "daily", nextRunAt: new Date() }));
    w.tables.add(bumpReminders, row({ channelId: OLD, dueAt: new Date() }));
    w.tables.refuse(scheduledPosts);
    expect(await tell("channel", w.channels.general.id)).toEqual(["I couldn't move its scheduled posts to the new one."]);
    expect(first(bumpReminders).channelId).toBe(w.channels.general.id);
  });
});

describe("what only a person sets again", () => {
  const saved = (over: object) => ({ guildId: w.guild.id, kind: "saved", question: "Where?", body: "Here", audience: "public", authorId: "1", savedBy: "1", ...over });

  it("a rank, a command rule, the quarantine role, a role menu, the AI's settings and a saved answer are named and never written", async () => {
    w.home.mapRank(OLD, "dj");
    w.home.setConfig({ overrides: [{ commandName: "ban", allowType: "role", allowId: OLD }] } as never);
    setQuarantineRole(w.guild.id, OLD);
    w.tables.add(quarantineConfig, { guildId: w.guild.id, roleId: OLD });
    w.tables.add(reactionPanels, { guildId: w.guild.id, messageId: "1", channelId: OTHER, mapping: [{ roleId: OLD, label: "Red" }] });
    await w.aiSettings({ mfaTrustedRoleIds: [OLD] });
    w.tables.add(kbEntries, saved({ body: `Ask <@&${OLD}>` }));
    w.tables.add(kbSettings, { guildId: w.guild.id, helperRoleId: OLD, updatedBy: "1" });
    const tables = [quarantineConfig, reactionPanels, aiPolicies, kbSettings, kbEntries];
    const before = structuredClone(tables.map((table) => w.tables.rows(table)));
    const { permissionRows, overrides } = structuredClone(w.client.guildConfig.peek(w.guild.id)!);

    const notes = await tell("role", w.roles.member.id);
    expect(notes).toEqual([
      "It was trusted for moderation through the AI; the server's owner sets that again with /ai trust.",
      "It was mapped to ZARU rank dj. Set that again with /set-rank-role.",
      "1 command rule still names the old role: /ban. Set it again with /safety access.",
      "It was the quarantine role. Run /quarantine setup again.",
      "1 role menu still offers the old role. Post it again.",
      "The help desk's settings still name the old role. Set that again with /kb settings.",
      expect.stringMatching(/^1 saved answer still links to the old one: #\d+\. Change it with \/kb edit\.$/),
    ]);
    expect(tables.map((table) => w.tables.rows(table))).toEqual(before);
    expect(w.client.guildConfig.peek(w.guild.id)).toMatchObject({ permissionRows, overrides });
  });

  it("an AI-free channel is told first, with where the AI may read now; a category with its channels", async () => {
    const { general, category } = w.channels;
    const line = (id: string, more = "") => `ZARU's AI stayed out of the old one. It may read and answer in <#${id}>${more} until someone adds that in /ai channels.`;
    w.home.setConfig({ settings: filled("channel", OLD) } as never);
    await w.aiSettings({ aiFreeChannelIds: [OLDER], noFollowUpChannelIds: [OLD] });
    const notes = await tell("channel", general.id);
    expect(notes.slice(0, 2)).toEqual([line(general.id), "Plain replies to ZARU got no answer there; set that again with /ai channels."]);
    expect(notes).toHaveLength(2 + STAYS.length);
    expect((await tell("channel", category.id))[0]).toBe(line(category.id, " and its channels"));
    expect(first(aiPolicies).policy).toEqual({ aiFreeChannelIds: [OLDER], noFollowUpChannelIds: [OLD] });
    // one that is on the list by now, itself or through its category, stays AI-free
    const room = w.home.addChannel({ name: "room", parentId: category.id });
    await w.aiSettings({ aiFreeChannelIds: [OLD, category.id] });
    expect(await tell("channel", room.id)).not.toContain(line(room.id));
    // it was AI-free through its category, and has none now
    await w.aiSettings({ aiFreeChannelIds: [OTHER] });
    const top = w.home.addChannel({ name: "top" });
    expect((await tell("channel", top.id, { category: OTHER }))[0]).toBe(line(top.id));
    expect((await tell("channel", room.id, { category: OTHER }))[0]).not.toBe(line(room.id));
  });

  it("counts what comes back where the AI may read", async () => {
    const ctx = await contextFor(w, w.members.admin);
    const at = (id: string, category: string | null = null) => ({ ...channelShapeOf(w.channels.general), id, category });
    const links = { of: (id: string) => id };
    const count = (...shapes: ReturnType<typeof at>[]) => aiFreeAmong(ctx, shapes, links);
    await w.aiSettings({ aiFreeChannelIds: [OLD, w.channels.category.id] });
    expect(await count(at(OLD), at(OTHER, OLD), at(OLDER))).toBe(2);
    // back in a category that is on the list
    expect(await count(at(OLD, w.channels.category.id))).toBe(0);
    await w.aiSettings({});
    expect(await count(at(OLD))).toBe(0);
  });

  it("says so when the AI's settings can't be read", async () => {
    await w.aiSettings({ somethingNew: [OLD] });
    expect(await tell("channel", w.channels.general.id)).toEqual(["I couldn't read ZARU's own AI settings. If they name the old one, someone who may change them sets that again."]);
  });

  it("a help channel and the staff channel of the help desk have their own words", async () => {
    w.tables.add(kbSettings, { guildId: w.guild.id, helpChannels: [{ id: OLD, mode: "answer", since: new Date().toISOString(), askedAt: null }], staffChannelId: OLDER, updatedBy: "1" });
    const [help, desk] = ["It was a help channel (answer). Set it again with /kb channel.", "The help desk's settings still name the old channel. Set that again with /kb settings."];
    expect(await tell("channel", w.channels.general.id)).toEqual([help, desk]);
    // its record says the same once the setting is gone
    expect(recordedHelp({ ...channelShapeOf(w.channels.general), help: "answer" })).toEqual([help]);
    expect(recordedHelp(channelShapeOf(w.channels.general))).toEqual([]);
  });

  it("names at most five saved answers that link to it, and no page of a channel", async () => {
    const link = `Read <#${OLD}>`;
    for (let i = 0; i < 7; i++) w.tables.add(kbEntries, saved(i % 2 ? { body: link } : { question: link }));
    w.tables.add(kbEntries, saved({ kind: "page", body: link }));
    w.tables.add(kbEntries, saved({ guildId: OTHER, body: link }));
    w.tables.add(kbEntries, saved({}));
    expect(await tell("channel", w.channels.general.id)).toEqual([expect.stringMatching(/^7 saved answers still link to the old one: (?:#\d+, ){4}#\d+ and 2 more\. Change them with \/kb edit\.$/)]);
  });

  it("the record of a role names the rank and rules it had, unless they are set again by now", async () => {
    const ctx = await contextFor(w, w.members.admin);
    const shape = { ...roleShapeOf(w.roles.vip), id: OLD, ranks: ["dj", "mod"], commandRules: [{ command: "ban", effect: "allow" }] } as never;
    expect(recordedPowers(ctx, shape)).toEqual(["It was mapped to ZARU rank dj. Set that again with /set-rank-role.", "It had 1 command rule: /ban. Set it again with /safety access."]);
  });
});
