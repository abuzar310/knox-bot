import { AutoModerationActionType, ChannelType } from "discord.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearAgentRuntimeForTests } from "../runtime.js";
import { bits, contextFor, type OverwriteSpec } from "../testing/fakes.js";
import { channelRecord } from "../testing/recovery-contract.js";
import { recoveryWorld, type RecoveryWorld } from "../testing/recovery-store.js";
import type { ToolContext } from "../types.js";
import { aliveAs, checkChannel, checkRole, checkRule, checkShape, linksFor, rebuildShape, StillWaiting } from "./rebuild.js";
import { leftOutRecord, roleShapeOf, type ChannelShape, type EmojiShape, type RoleShape, type RuleShape, type Shape, type StickerShape } from "./shapes.js";
import { recoveryStore } from "./store.js";

const GONE = "700000000000000041";
const KINDS: ReadonlyArray<[kind: string, type: ChannelType, community: boolean]> = [
  ["text", ChannelType.GuildText, false],
  ["voice", ChannelType.GuildVoice, false],
  ["category", ChannelType.GuildCategory, false],
  ["stage", ChannelType.GuildStageVoice, true],
  ["forum", ChannelType.GuildForum, true],
];

let w: RecoveryWorld;
let ctx: ToolContext;
beforeEach(async () => {
  w = recoveryWorld();
  ctx = await contextFor(w, w.members.admin);
});
afterEach(() => {
  vi.useRealTimers();
  clearAgentRuntimeForTests();
});

const community = () => w.guild.features.push("COMMUNITY" as never);
const room = (over: Partial<ChannelShape> = {}, entries: OverwriteSpec[] = []): ChannelShape =>
  channelRecord({ id: GONE, name: "old-room", overwrites: entries.map(({ id, type = "role", allow = [], deny = [] }) => ({ id, type, allow: bits(...allow), deny: bits(...deny) })), ...over }) as ChannelShape;
const role = (over: Partial<RoleShape> = {}): RoleShape => ({ ...roleShapeOf(w.roles.vip), id: GONE, name: "Fans", position: 1, permissions: "0", holders: [], holderCount: 0, ...over });
const rule = (over: Partial<RuleShape> = {}): RuleShape => ({ what: "automod_rule", id: GONE, name: "no links", event: 1, trigger: 1, metadata: { keywords: ["spam"], regex: [], presets: [], allowList: [], mentionLimit: null, raidProtection: false }, actions: [{ type: AutoModerationActionType.BlockMessage, channel: null, seconds: null, message: null }], enabled: true, exemptRoles: [], exemptChannels: [], ...over });
const picture = async (over: Partial<EmojiShape> = {}): Promise<EmojiShape> => {
  const put = await recoveryStore()!.blobs.put(w.guild.id, Buffer.from("png"), "image/png");
  return { what: "emoji", id: GONE, name: "party", animated: false, roles: [], blob: put === "full" ? null : put.id, ...over };
};
const make = async (shape: Shape) => rebuildShape(ctx, shape, await linksFor(ctx, [shape]));
const check = async (shape: ChannelShape) => checkChannel(ctx, shape, await linksFor(ctx, [shape]));
const posts = (what: string) => w.rest.calls.filter((call) => call.method === "POST" && call.route === `/guilds/${w.guild.id}/${what}`).map((call) => call.body as any);
const channelOf = (id: string) => w.guild.channels.cache.get(id) as any;

describe("a channel", () => {
  it.each(KINDS)("of the kind %s comes back as one, in one request with its permissions on it", async (kind, type, needsCommunity) => {
    if (needsCommunity) {
      await expect(make(room({ kind: kind as never, type: type as never }))).rejects.toThrow(/Community/);
      expect(posts("channels")).toEqual([]);
      community();
    }
    const { newId, notes } = await make(room({ kind: kind as never, type: type as never }, [{ id: w.guild.id, deny: ["ViewChannel"] }, { id: w.roles.mod.id, allow: ["ViewChannel"] }]));
    expect(posts("channels")).toMatchObject([{ name: "old-room", type }]);
    expect(posts("channels")[0].permission_overwrites).toEqual(expect.arrayContaining([expect.objectContaining({ id: w.guild.id, deny: "1024" }), expect.objectContaining({ id: w.roles.mod.id, allow: "1024" })]));
    expect(channelOf(newId).type).toBe(type);
    expect(notes).toEqual([]);
    expect(await aliveAs(ctx, room(), await linksFor(ctx, [room()]))).toBe(`<#${newId}>`);
  });

  it("an announcement channel comes back as a text channel where Community is off, and that is said first", async () => {
    const news = room({ kind: "announcement" as never, type: ChannelType.GuildAnnouncement as never });
    expect((await check(news)).notes).toEqual(["it comes back as a text channel: announcement channels need Community"]);
    await make(news);
    community();
    await make({ ...news, id: "700000000000000042" });
    expect(posts("channels").map((body) => body.type)).toEqual([ChannelType.GuildText, ChannelType.GuildAnnouncement]);
  });

  it("keeps a forum's tags and defaults, and leaves out an emoji that is gone", async () => {
    community();
    await make(room({ kind: "forum" as never, type: ChannelType.GuildForum as never, forum: { tags: [{ name: "help", moderated: true, emoji: { id: null, name: "👍" } }, { name: "old", moderated: false, emoji: { id: "700000000000000050", name: "gone" } }], defaultReaction: { id: "700000000000000050", name: "gone" }, sortOrder: 1, layout: 2, threadSlowmode: 30, autoArchive: 1440 } as never }));
    expect(posts("channels")[0]).toMatchObject({ available_tags: [{ name: "help", moderated: true, emoji_name: "👍" }, { name: "old" }], default_sort_order: 1, default_forum_layout: 2, default_thread_rate_limit_per_user: 30, default_auto_archive_duration: 1440 });
    expect(JSON.stringify(posts("channels")[0])).not.toContain("700000000000000050");
  });

  it("keeps a voice channel's settings, with the bitrate this server has now", async () => {
    await make(room({ kind: "voice" as never, type: ChannelType.GuildVoice as never, userLimit: 5, bitrate: 384_000 } as never));
    expect(posts("channels")[0]).toMatchObject({ user_limit: 5, bitrate: w.guild.maximumBitrate });
  });

  it("goes back into its category, or to the top when that is gone or full", async () => {
    const { category } = w.channels;
    expect(channelOf((await make(room({ category: category.id }))).newId).parentId).toBe(category.id);
    const lost = await make(room({ id: "700000000000000043", category: "700000000000000051" }));
    expect(lost.notes).toEqual(["its category is gone, so it comes back at the top level"]);
    expect(channelOf(lost.newId).parentId).toBeNull();
    for (let i = (category as any).children.cache.size; i < 50; i++) w.home.addChannel({ name: `c${i}`, parentId: category.id });
    expect((await check(room({ category: category.id }))).notes).toEqual([`<#${category.id}> is full, so it comes back at the top level`]);
    // a category that comes in the same step counts as there
    const links = await linksFor(ctx, [room()], { coming: new Map([["700000000000000051", 0n]]) });
    expect(await checkChannel(ctx, room({ category: "700000000000000051" }), links)).toMatchObject({ parent: "700000000000000051", notes: [] });
  });

  it("follows a category and a role that came back with new ids", async () => {
    const [cat, fans] = [w.home.addChannel({ name: "New home", type: ChannelType.GuildCategory }), w.home.addRole({ name: "Fans", position: 2 })];
    await recoveryStore()!.forwards.add(w.guild.id, [{ kind: "channel", oldId: "700000000000000051", newId: cat.id, actionId: null }, { kind: "role", oldId: "700000000000000052", newId: fans.id, actionId: null }]);
    const { newId, notes } = await make(room({ category: "700000000000000051" }, [{ id: "700000000000000052", allow: ["SendMessages"] }]));
    expect(notes).toEqual([]);
    expect(channelOf(newId).parentId).toBe(cat.id);
    expect(posts("channels")[0].permission_overwrites).toContainEqual(expect.objectContaining({ id: fans.id, allow: bits("SendMessages") }));
  });

  it("without the permissions of a role that is gone, and with the block for someone who left", async () => {
    const away = w.foreign.member;
    const found = await check(room({}, [{ id: "700000000000000052", allow: ["SendMessages"] }, { id: "700000000000000053", deny: ["ViewChannel"] }, { id: away.id, type: "member", allow: ["SendMessages"], deny: ["ViewChannel"] }]));
    expect(found.notes).toEqual(["2 permissions in it for roles or people who are gone aren't put back", "1 block in it for a role that is gone comes back with that role"]);
    expect(found).toMatchObject({ grants: false, lowers: false, blockedAway: [away.id] });
    expect(found.entries.filter((one) => one.id !== w.me.id)).toEqual([{ id: away.id, type: "member", allow: "0", deny: "1024" }]);
  });

  it("a block Discord won't take stops it, and the next card shows it without that one", async () => {
    const shape = room({}, [{ id: w.foreign.member.id, type: "member", deny: ["ViewChannel"] }]);
    w.rest.fail("POST", /^\/guilds\/\d+\/channels$/, 50035);
    await expect(make(shape)).rejects.toThrow(`Discord won't take the block for <@${w.foreign.member.id}>, who left.`);
    expect(await check(shape)).toMatchObject({ lowers: true, blockedAway: [], access: [`<@${w.foreign.member.id}> gain View in it: Discord won't take the block for someone who left`] });
  });

  it("someone who asks gives back no more than they have, and a power is named as a gain", async () => {
    const keeper = w.home.addRole({ name: "Keeper", position: 7, perms: ["ViewChannel", "SendMessages", "ManageChannels", "ManageRoles", "ManageMessages"] });
    w.home.mapRank(keeper.id, "admin");
    ctx = await contextFor(w, w.home.addMember({ username: "helper", roles: [keeper.id] }));
    const found = await check(room({}, [{ id: w.roles.mod.id, allow: ["SendMessages", "ManageMessages", "MentionEveryone", "ManageRoles"] }]));
    const kept = found.entries.find((one) => one.id === w.roles.mod.id)!;
    expect(BigInt(kept.allow)).toBe(BigInt(bits("SendMessages", "ManageMessages")));
    expect(found.notes.join("\n")).toMatch(/you don't have that yourself/);
    expect(found.grants).toBe(true);
    expect(found.access).toEqual([`<@&${w.roles.mod.id}> gain Manage Messages in it`]);
  });

  it("ZARU can open what it makes, also when the record shuts everyone out", async () => {
    vi.spyOn(w.me, "permissions", "get").mockReturnValue(new (await import("discord.js")).PermissionsBitField(BigInt(bits("ViewChannel", "ManageChannels", "ManageRoles", "SendMessages"))) as never);
    const { entries } = await check(room({}, [{ id: w.guild.id, deny: ["ViewChannel"] }]));
    expect(entries.find((one) => one.id === w.me.id)).toMatchObject({ type: "member", allow: bits("ViewChannel", "ManageChannels") });
  });

  it("a full server is said in words, before the request and when Discord says it", async () => {
    w.rest.fail("POST", /^\/guilds\/\d+\/channels$/, 30013);
    await expect(make(room())).rejects.toThrow("The server is full: 500 channels. Delete some first.");
    const have = w.guild.channels.cache.filter((channel) => !channel.isThread()).size;
    for (let i = have; i < 500; i++) w.home.addChannel({ name: `c${i}` });
    await expect(check(room())).rejects.toThrow("The server is full: 500 channels. Delete some first.");
  });
});

describe("a role", () => {
  const checked = async (shape: RoleShape) => checkRole(ctx, shape, await linksFor(ctx, [shape]));

  it("comes back with its looks and permissions, below ZARU and below who asks", async () => {
    const { newId } = await make(role({ colors: { primary: 0xff0000, secondary: null, tertiary: null }, hoist: true, mentionable: true, permissions: bits("SendMessages"), position: 200 }));
    expect(posts("roles")).toMatchObject([{ name: "Fans", hoist: true, mentionable: true, permissions: bits("SendMessages") }]);
    const made = w.guild.roles.cache.get(newId)!;
    expect(made.position).toBeLessThan(w.members.admin.roles.highest.position);
    expect(made.position).toBeLessThan(w.me.roles.highest.position);
  });

  it("without what ZARU doesn't have, and a power is named as a gain", async () => {
    vi.spyOn(w.me, "permissions", "get").mockReturnValue(new (await import("discord.js")).PermissionsBitField(BigInt(bits("ManageRoles", "KickMembers"))) as never);
    expect(await checked(role({ permissions: bits("KickMembers", "BanMembers") }))).toMatchObject({ permissions: bits("KickMembers"), grants: true, notes: ["it comes back without Ban Members: ZARU doesn't have that itself"], access: ["people with it gain Kick Members server-wide"] });
  });

  it("says which of its looks this server can't have now", async () => {
    const { notes } = await checked(role({ colors: { primary: 1, secondary: 2, tertiary: null }, emoji: "🎉", icon: "abc" }));
    expect(notes).toEqual(["only its first colour comes back: this server doesn't have the others any more", "its icon doesn't come back: this server has no role icons now", "the picture it had as an icon isn't kept"]);
  });

  it("takes along what a channel that came back while it was gone left out, once and only what is newer than its own record", async () => {
    const before = new Date(Date.now() - 60_000);
    const { newId: place, leftOut } = await make(room({ id: "700000000000000044" }, [{ id: GONE, allow: ["AttachFiles"], deny: ["SendMessages"] }]));
    expect(leftOut).toEqual([{ channel: place, role: GONE, allow: bits("AttachFiles"), deny: bits("SendMessages") }]);
    w.recovery.record({ guildId: w.guild.id, snapshot: leftOutRecord(leftOut!) });
    expect((await checked(role())).channels).toEqual([]);

    const deletes = vi.spyOn(recoveryStore()!, "deletes");
    const links = await linksFor(ctx, [role()], { since: before });
    expect((await checkRole(ctx, role(), links)).channels).toEqual([{ channel: place, allow: bits("AttachFiles"), deny: bits("SendMessages") }]);
    const { newId } = await rebuildShape(ctx, role(), links);
    expect(deletes).toHaveBeenCalledTimes(1);
    expect(channelOf(place).permissionOverwrites.cache.get(newId)?.deny.bitfield.toString()).toBe(bits("SendMessages"));
  });

  it("a block that can't be set again is a lowering, with a line that says who gains what where", async () => {
    const { general, log } = w.channels;
    const hidden = w.home.addChannel({ name: "vault", overwrites: [{ id: w.guild.id, deny: ["ViewChannel"] }, { id: w.roles.zaru.id, allow: ["ViewChannel"] }] });
    const keeper = w.home.addRole({ name: "Keeper", position: 7, perms: ["ManageRoles"] });
    w.home.mapRank(keeper.id, "admin");
    ctx = await contextFor(w, w.home.addMember({ username: "helper", roles: [keeper.id] }));
    await general.permissionOverwrites.edit(keeper.id, { ManageRoles: false });
    const deny = bits("AddReactions");
    const found = await checked(role({ overwrites: [general, log, hidden].map((channel) => ({ channel: channel.id, allow: "0", deny })) }));
    expect(found).toMatchObject({ lowers: true, notes: [], channels: [] });
    expect(found.access).toEqual([
      `people with it gain Add Reactions in <#${general.id}>: you or ZARU can't set its block there`,
      `people with it gain Add Reactions in <#${log.id}>: ZARU logs there and changes nothing in it`,
      "people with it gain Add Reactions in a channel you can't open: you or ZARU can't set its block there",
    ]);
  });

  it("the full role list is said in words, before the request and when Discord says it", async () => {
    w.rest.fail("POST", /^\/guilds\/\d+\/roles$/, 30005);
    await expect(make(role())).rejects.toThrow("The server is full: 250 roles. Delete some first.");
    for (let i = w.guild.roles.cache.size; i < 250; i++) w.home.addRole({ name: `r${i}`, position: 1 });
    await expect(checked(role())).rejects.toThrow("The server is full: 250 roles. Delete some first.");
  });
});

describe("an emoji or a sticker", () => {
  it("comes back from the kept picture, for the roles that are there", async () => {
    const { newId } = await make(await picture({ roles: [w.roles.vip.id, "700000000000000052"] }));
    expect(posts("emojis")).toMatchObject([{ name: "party", roles: [w.roles.vip.id], image: expect.stringMatching(/^data:/) }]);
    expect(w.guild.emojis.cache.has(newId)).toBe(true);
    await expect(make(await picture({ roles: ["700000000000000052"] }))).rejects.toThrow("It was only for a role that is gone. Bring the role back first.");
  });

  it("without a picture it is refused in words", async () => {
    await expect(make(await picture({ blob: null }))).rejects.toThrow("I have no copy of its picture");
    await expect(make({ what: "sticker", id: GONE, name: "wave", description: "", tags: "wave", format: 1, blob: "0".repeat(64) } as unknown as StickerShape)).rejects.toThrow("I have no copy of its picture");
    expect(posts("emojis")).toEqual([]);
  });

  it("one that Discord keeps waiting ends the step after 30 seconds, and is stored when it comes", async () => {
    const shape = await picture();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let answer!: (made: { id: string }) => void;
    vi.spyOn(w.guild.emojis, "create").mockReturnValue(new Promise((resolve) => (answer = resolve)) as never);
    const waiting = expect(make(shape)).rejects.toBeInstanceOf(StillWaiting);
    await vi.advanceTimersByTimeAsync(30_000);
    await waiting;
    answer({ id: "700000000000000060" });
    vi.useRealTimers();
    await vi.waitFor(async () => expect((await linksFor(ctx, [shape])).of(GONE)).toBe("700000000000000060"));
  });
});

describe("an AutoMod rule", () => {
  it("comes back without an alert and exceptions for what is gone, and says so", async () => {
    const alert = { type: AutoModerationActionType.SendAlertMessage, channel: "700000000000000051", seconds: null, message: null };
    const shape = rule({ actions: [...rule().actions, alert], exemptRoles: [w.roles.mod.id, "700000000000000052"], exemptChannels: [w.channels.staff.id] });
    const { notes } = await make(shape);
    expect(notes).toEqual(["its alert went to a channel that is gone, so that part is left out", "1 exception for roles or channels that are gone is left out"]);
    expect(posts("auto-moderation/rules")).toMatchObject([{ name: "no links", trigger_metadata: { keyword_filter: ["spam"] }, actions: [{ type: 1 }], exempt_roles: [w.roles.mod.id], exempt_channels: [w.channels.staff.id] }]);
    const links = await linksFor(ctx, [shape]);
    expect(() => checkRule(ctx, rule({ actions: [alert] }), links)).toThrow("Bring that channel back first.");
    expect(await aliveAs(ctx, shape, links)).toMatch(/^the AutoMod rule with the id \d+$/);
  });

  it("an alert goes to the channel that came back", async () => {
    await recoveryStore()!.forwards.add(w.guild.id, [{ kind: "channel", oldId: "700000000000000051", newId: w.channels.staff.id, actionId: null }]);
    await make(rule({ actions: [{ type: AutoModerationActionType.SendAlertMessage, channel: "700000000000000051", seconds: null, message: null }] }));
    expect(posts("auto-moderation/rules")[0].actions).toMatchObject([{ type: 2, metadata: { channel_id: w.channels.staff.id } }]);
  });
});

describe("when something goes wrong", () => {
  it("the new id is stored at the second try, and what can't be stored is reported", async () => {
    const add = vi.spyOn(recoveryStore()!.forwards, "add").mockRejectedValueOnce(new Error("no connection"));
    const first = await make(room());
    expect(first.stored).toBe(true);
    expect((await linksFor(ctx, [room()])).of(GONE)).toBe(first.newId);
    add.mockRejectedValue(new Error("no connection"));
    expect((await make(role({ id: "700000000000000045" }))).stored).toBe(false);
  });

  it("a refusal without a missing permission says what it was about and where to look", async () => {
    const { category } = w.channels;
    w.rest.fail("POST", /^\/guilds\/\d+\/channels$/, 50013);
    await expect(make(room({ category: category.id }))).rejects.toThrow(`Discord didn't let ZARU make the channel with the old id ${GONE}. Look at ZARU's permissions in <#${category.id}> and at the place of ZARU's role in Server Settings → Roles.`);
  });
});

describe("the check that a card stands for", () => {
  it("changes when what would be allowed changes, and not with a note", async () => {
    const shape = room({}, [{ id: w.roles.mod.id, allow: ["SendMessages"] }]);
    const opens = async (one: Shape) => (await checkShape(ctx, one, await linksFor(ctx, [one]))).opens;
    const before = await opens(shape);
    expect(await opens({ ...shape, topic: "x", category: "700000000000000051" })).toEqual(before);
    expect(await opens(room({}, [{ id: w.roles.mod.id, allow: ["SendMessages", "ManageMessages"] }]))).not.toEqual(before);
  });
});
