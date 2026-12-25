import { gunzipSync } from "node:zlib";
import { ChannelType } from "discord.js";
import { tempRoles, tempVoiceChannels, tickets } from "@knox/db";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const image = vi.hoisted(() => ({ download: vi.fn() }));
vi.mock("../../assistant/image.js", async (original) => ({ ...(await original<object>()), downloadImage: image.download }));

import { clearAgentRuntimeForTests } from "../runtime.js";
import { channelRecord, emptyBackup } from "../testing/recovery-contract.js";
import { recoveryWorld, type RecoveryWorld } from "../testing/recovery-store.js";
import { addEmoji } from "../tools/content/testing/harness.js";
import { allShapes, backupWithout, blocksAgainst, capture, hashOf, packed, recordWithout, roleFrom, storeBackup, unpacked } from "./capture.js";

let w: RecoveryWorld;
beforeEach(() => {
  w = recoveryWorld();
  image.download.mockReset().mockImplementation(async (url: string) => ({ bytes: Buffer.from(url), type: "image/png" }));
});
afterEach(() => {
  vi.restoreAllMocks();
  clearAgentRuntimeForTests();
});

const server = () => ({ client: w.client, guild: w.guild, settings: w.client.guildConfig.peek(w.guild.id)!.settings });
const take = (newPictures = 10, signal?: AbortSignal) => capture(server(), { newPictures, ...(signal ? { signal } : {}) });
const text = (data: Buffer) => gunzipSync(data).toString("utf8");

describe("what a backup of a server holds", () => {
  it("its structure and who has which role, and nothing people wrote or are called", async () => {
    const { member, vip, admin } = w.members;
    const settings = server().settings;
    // what a busy server has beside its structure, each with a word of its own
    const secret = (what: string) => `plum-${what}`;
    w.home.addMember({ id: member.id, username: secret("username"), nick: secret("nick"), globalName: secret("globalname"), roles: [w.roles.member.id, w.roles.vip.id] });
    w.home.addMessage(w.channels.general.id, { authorId: member.id, content: secret("message") });
    const banned = w.home.addBan({ username: secret("banned") }, secret("ban-reason"));
    w.rest.on("GET", /^\/guilds\/\d+\/invites$/, () => [{ code: secret("invite") }]);
    w.rest.on("GET", /^\/guilds\/\d+\/webhooks$/, () => [{ id: "9", token: secret("webhook"), name: secret("hook-name") }]);
    w.home.addChannel({ name: secret("thread"), type: ChannelType.PublicThread, parentId: w.channels.general.id } as never);
    // a ticket the database knows, also a closed one; one it doesn't know; a room someone opened
    const rooms = ["ticket", "closed"].map((name) => w.home.addChannel({ name: secret(name), topic: secret("ticket-topic") }));
    rooms.forEach((room, i) => w.tables.add(tickets, { guildId: w.guild.id, channelId: room.id, openerId: member.id, reason: secret("ticket-reason"), open: i === 0 }));
    w.home.addChannel({ name: secret("ticket-by-topic"), topic: `Ticket · ${secret("subject")}` });
    const own = w.home.addChannel({ name: secret("room"), type: ChannelType.GuildVoice });
    w.tables.add(tempVoiceChannels, { channelId: own.id, guildId: w.guild.id, ownerId: member.id });
    Object.assign(settings.community, { welcomeMessage: secret("welcome") });
    Object.assign(settings.moderation, { bannedWords: [secret("setting")] });
    const until = new Date("2030-01-01T00:00:00Z");
    w.tables.add(tempRoles, { guildId: w.guild.id, userId: member.id, roleId: w.roles.vip.id, expiresAt: until, grantedBy: admin.id, reason: secret("temp-reason") });

    const { data, content, counts, hash } = await take();
    const all = text(data);
    expect(all).not.toContain("plum");
    expect(all).not.toContain(banned);
    for (const gone of [...rooms, own]) expect(all).not.toContain(gone.id);
    expect(w.rest.calls.map((call) => call.route).filter((route) => /invites|webhooks|bans|messages/.test(route))).toEqual([]);

    // and what it is for is there
    expect(content.channels.map((one) => one.name)).toEqual(expect.arrayContaining(["general", "staff"]));
    expect(content.roles.map((one) => one.name)).toEqual(expect.arrayContaining(["@everyone", "Admin", "Mod"]));
    expect(content.holders.find(([role]) => role === w.roles.vip.id)?.[1]).toEqual([member.id, vip.id].sort());
    expect(content.holderEnds).toEqual([[w.roles.vip.id, member.id, until.toISOString()]]);
    expect(content.server).toMatchObject({ name: w.guild.name });
    expect(counts).toMatchObject({ channels: content.channels.length, roles: content.roles.length - 1 });
    expect(await unpacked(data)).toEqual(JSON.parse(JSON.stringify(content)));
    expect(hash).toBe(hashOf(content));
  });

  it("the member counter by one name, and the roles that belong to a bot marked", async () => {
    const counter = w.home.addChannel({ name: "Members: 5 012", type: ChannelType.GuildVoice });
    server().settings.features.statsChannelId = counter.id;
    const bot = w.home.addRole({ name: "SomeBot", position: 2, managed: true } as never);
    w.home.addMember({ username: "somebot", bot: true, roles: [bot.id] });
    const { content } = await take();
    expect(content.channels.find((one) => one.id === counter.id)?.name).toBe("Members");
    expect(content.roles.find((one) => one.id === bot.id)).toMatchObject({ managed: true });
    expect(content.roles.find((one) => one.id === w.roles.vip.id)).not.toHaveProperty("managed");
    // Discord gives such a role by itself, so nobody is in its list
    expect(content.holders.map(([id]) => id)).not.toContain(bot.id);
    // the count went up: still the same backup
    const { hash } = await take();
    (counter as any).name = "Members: 5 013";
    expect((await take()).hash).toBe(hash);
  });

  it("no channel that Discord hides from ZARU", async () => {
    const hidden = w.home.addChannel({ name: "___hidden___" });
    expect((await take()).content.channels.map((one) => one.id)).not.toContain(hidden.id);
  });

  it("AutoMod only with Manage Server, and it says so", async () => {
    expect((await take()).content.without).toEqual([]);
    vi.spyOn(w.guild.members.me!, "permissions", "get").mockReturnValue({ has: () => false } as never);
    expect((await take()).content.without).toEqual(["automod"]);
  });

  it("who has which role is left out on a very big server, or when the list doesn't load", async () => {
    w.tables.add(tempRoles, { guildId: w.guild.id, userId: w.members.member.id, roleId: w.roles.vip.id, expiresAt: new Date(), grantedBy: "1" });
    const members = w.guild.memberCount;
    w.guild.memberCount = 10_001;
    expect((await take()).content).toMatchObject({ holders: [], holderEnds: [], without: ["holders"] });
    w.guild.memberCount = members;
    vi.spyOn(w.guild.members, "fetch").mockRejectedValue(new Error("timed out"));
    expect((await take()).content).toMatchObject({ holders: [], holderEnds: [], without: ["holders"] });
  });

  it("stops when it can't tell which channels are tickets", async () => {
    const select = w.client.db.select as any;
    w.client.db.select = (() => ({ from: (table: unknown) => (table === tickets ? { where: () => Promise.reject(new Error("the database is away")) } : select.call(w.client.db).from(table as never)) })) as never;
    await expect(take()).rejects.toThrow("the database is away");
  });
});

describe("pictures", () => {
  it("are downloaded a few at a time and never twice", async () => {
    for (let i = 0; i < 5; i++) addEmoji(w, `face${i}`);
    addEmoji(w, "from_twitch", { managed: true });
    const with_ = (found: Awaited<ReturnType<typeof take>>) => found.content.emojis.filter((one) => one.blob).length;
    const first = await take(2);
    expect([first.content.emojis.length, with_(first), first.blobIds.length, image.download.mock.calls.length]).toEqual([5, 2, 2, 2]);
    await storeBackup(server(), first, { kind: "daily", createdBy: null });
    const second = await take(2);
    expect([with_(second), image.download.mock.calls.length]).toEqual([4, 4]);
    await storeBackup(server(), second, { kind: "daily", createdBy: null });
    const third = await take(9);
    expect([with_(third), image.download.mock.calls.length]).toEqual([5, 5]);
  });

  it("none more once it is stopped", async () => {
    addEmoji(w, "face");
    expect((await take(5, AbortSignal.abort())).content.emojis).toMatchObject([{ blob: null }]);
    expect(image.download).not.toHaveBeenCalled();
  });
});

describe("reading one", () => {
  it("a backup that is broken, or no backup, is refused in words", async () => {
    await expect(unpacked(Buffer.from("not gzip"))).rejects.toThrow("I can't read that backup.");
    await expect(unpacked(await packed({ v: 2 } as never))).rejects.toThrow("I can't read that backup.");
  });

  it("a role comes with who had it, until when, and what it could do in single channels", () => {
    const role = { ...emptyRole(), id: "5" };
    const backup = emptyBackup({ roles: [role], channels: [channelRecord({ overwrites: [{ id: "5", type: "role", allow: "1024", deny: "0" }] })], holders: [["5", ["1", "2"]]], holderEnds: [["5", "2", "2030-01-01T00:00:00.000Z"], ["6", "1", "2030-01-01T00:00:00.000Z"]] });
    expect(roleFrom(backup, role)).toMatchObject({ holderCount: 2, holders: ["1", "2"], holderEnds: [["2", "2030-01-01T00:00:00.000Z"]], overwrites: [{ channel: channelRecord().id, allow: "1024", deny: "0" }] });
    expect(allShapes(backup).map((one) => one.what)).toEqual(["role", "channel"]);
  });
});

const emptyRole = () => ({ what: "role" as const, id: "5", name: "Fans", colors: { primary: 0, secondary: null, tertiary: null }, icon: null, emoji: null, permissions: "0", position: 1, hoist: false, mentionable: false, holderCount: 0, holders: [], overwrites: [] });

describe("without one person", () => {
  const overwrites = [
    { id: "1", type: "member" as const, allow: "1024", deny: "0" },
    { id: "2", type: "member" as const, allow: "2048", deny: "1024" },
    { id: "1", type: "role" as const, allow: "1024", deny: "0" },
  ];

  it("they are in no list of a backup; what only let them in goes, and a block against them stays", async () => {
    const backup = emptyBackup({ channels: [channelRecord({ overwrites })], holders: [["5", ["1", "2"]], ["6", ["1"]]], holderEnds: [["5", "1", "x"], ["5", "2", "x"]] });
    expect(backupWithout(backup, "1")).toMatchObject({ channels: [{ overwrites: [overwrites[1], overwrites[2]] }], holders: [["5", ["2"]]], holderEnds: [["5", "2", "x"]] });
    expect(backupWithout(backup, "2")).toMatchObject({ channels: [{ overwrites: [overwrites[0], { ...overwrites[1], allow: "0" }, overwrites[2]] }], holders: [["5", ["1"]], ["6", ["1"]]] });
    expect(backupWithout(backup, "3")).toBeNull();
    // it says that something was taken out, and reads like any other
    const without = backupWithout(backup, "1")!;
    expect(without.without).toEqual([...backup.without, "forgot"]);
    expect(await unpacked(await packed(without))).toEqual(without);
    expect(backupWithout(without, "1")).toBeNull();
    expect(backupWithout(without, "2")!.without).toEqual(without.without);
    expect([blocksAgainst(backup.channels, "1"), blocksAgainst(backup.channels, "2")]).toEqual([0, 1]);
  });

  it("the same for the record of one delete, also of an older shape", () => {
    expect(recordWithout({ name: "x", overwrites, holders: ["1", "2"], holderEnds: [["1", "x"]] }, "1")).toEqual({ name: "x", overwrites: [overwrites[1], overwrites[2]], holders: ["2"], holderEnds: [] });
    expect(recordWithout({ name: "x", holders: ["2"] }, "1")).toBeNull();
    expect([null, "1", { overwrites: "1" }].map((record) => recordWithout(record, "1"))).toEqual([null, null, null]);
  });
});
