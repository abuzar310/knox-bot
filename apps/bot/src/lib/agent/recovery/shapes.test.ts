import { ChannelType } from "discord.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { clearAgentRuntimeForTests } from "../runtime.js";
import { bits, contextFor, createWorld, type OverwriteSpec, type World } from "../testing/fakes.js";
import { channelRecord } from "../testing/recovery-contract.js";
import { audienceCouldSee, bringBackPlan, channelShapeOf, couldSee, emojiShapeOf, isPowerful, kindWord, requireShapeGrantable, roleShapeOf, shapeOf, type ChannelShape, type RoleShape, type RuleShape } from "./shapes.js";

let w: World;
beforeEach(() => {
  w = createWorld();
});
afterEach(clearAgentRuntimeForTests);

const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const record = (overwrites: Array<Partial<OverwriteSpec> & { id: string }>, over: object = {}): ChannelShape =>
  channelRecord({ overwrites: overwrites.map(({ id, type = "role", allow = [], deny = [] }) => ({ id, type, allow: bits(...allow), deny: bits(...deny) })), ...over }) as ChannelShape;
const roleRecord = (over: Partial<RoleShape> = {}): RoleShape => ({ ...roleShapeOf(w.roles.vip), id: "700000000000000099", ...over });

describe("a shape of the live server", () => {
  it("reads back the same after the database, for each kind of channel", async () => {
    const rooms = [
      w.home.addChannel({ name: "text", topic: "hi", slowmode: 5, parentId: w.channels.category.id, overwrites: [{ id: w.members.member.id, type: "member", deny: ["ViewChannel"] }] }),
      w.home.addChannel({ name: "Talk", type: ChannelType.GuildVoice }),
      w.home.addChannel({ name: "Stage", type: ChannelType.GuildStageVoice }),
      w.home.addChannel({ name: "news", type: ChannelType.GuildAnnouncement }),
      w.home.addChannel({ name: "ask", type: ChannelType.GuildForum }),
      w.channels.category,
    ];
    await (rooms[0] as any).edit({ nsfw: true });
    const shapes = rooms.map((room) => channelShapeOf(room as never));
    expect(shapes.map((shape) => shapeOf(plain(shape)))).toEqual(plain(shapes));
    expect(shapes[0]).toMatchObject({ topic: "hi", slowmode: 5, nsfw: true, category: w.channels.category.id, overwrites: [{ id: w.members.member.id, type: "member", allow: "0", deny: "1024" }] });
    expect(shapes[1]).toMatchObject({ kind: "voice", bitrate: expect.any(Number), userLimit: expect.any(Number) });
    expect(shapes[4]!.forum).toMatchObject({ tags: [] });
    expect(shapes.map(kindWord)).toEqual(["channel", "channel", "channel", "channel", "channel", "category"]);
  });

  it("a role and an emoji too, and what is no record is none", () => {
    expect(shapeOf(plain(roleShapeOf(w.roles.mod)))).toMatchObject({ what: "role", name: "Mod", permissions: w.roles.mod.permissions.bitfield.toString() });
    expect(shapeOf(plain(emojiShapeOf({ id: "1", name: "party", animated: false, roles: { cache: new Map() } } as never, null)))).toMatchObject({ what: "emoji", blob: null });
    for (const none of [null, "x", 5, [], {}, { what: "channel" }, { what: "server" }, { ...channelRecord(), overwrites: [{ id: "1", type: "role", allow: "-1", deny: "0" }] }]) expect(shapeOf(none as never)).toBeNull();
  });

  it("a record without the fields that came later is read as it is", () => {
    const { what, id, type, kind, name, category, position, overwrites, topic, slowmode, nsfw } = channelRecord();
    expect(shapeOf({ what, id, type, kind, name, category, position, overwrites, topic, slowmode, nsfw } as never)).toMatchObject({ name: "memes" });
  });

  it("the Undo of a delete says what to bring back and no name", () => {
    expect(bringBackPlan("role", "5")).toEqual({ tool: "restore_deleted", data: { do: "bring_back", kind: "role", id: "5" }, summary: "bring the deleted role back", fidelity: "partial" });
  });
});

describe("who could see something that is gone", () => {
  const staff = () => record([{ id: w.guild.id, deny: ["ViewChannel"] }, { id: w.roles.mod.id, allow: ["ViewChannel"] }]);
  const same = { of: (id: string) => id };

  it("goes by the permissions on record, for this person as they are now", async () => {
    const [mod, member, admin, owner] = await Promise.all([w.members.mod, w.members.member, w.members.admin, w.members.owner].map((one) => contextFor(w, one)));
    expect([mod, member, admin, owner].map((ctx) => couldSee(ctx!, staff(), same))).toEqual([true, false, true, true]);
    // whoever had ZARU delete it knows it
    expect(couldSee(member!, staff(), same, w.members.member.id)).toBe(true);
    expect(couldSee(member!, record([]), same)).toBe(true);
    // everyone sees roles and emojis; AutoMod rules are for who manages the server
    expect(couldSee(member!, roleRecord(), same)).toBe(true);
    expect([member, admin].map((ctx) => couldSee(ctx!, { what: "automod_rule" } as RuleShape, same))).toEqual([false, true]);
  });

  it("a name stands only where everyone who reads along could have opened it", async () => {
    const ctx = await contextFor(w, w.members.admin);
    const { general, staff: room } = w.channels;
    expect(audienceCouldSee(ctx, record([]), general, same)).toBe(true);
    expect(audienceCouldSee(ctx, staff(), general, same)).toBe(false);
    expect(audienceCouldSee(ctx, staff(), room, same)).toBe(true);
    expect(audienceCouldSee(ctx, record([{ id: w.members.member.id, type: "member", deny: ["ViewChannel"] }]), general, same)).toBe(false);
    expect(audienceCouldSee(ctx, record([{ id: w.roles.vip.id, deny: ["ViewChannel"] }]), general, same)).toBe(false);
    // a thread is read by whoever reads its channel
    expect(audienceCouldSee(ctx, record([]), w.threads.open as never, same)).toBe(true);
    expect(audienceCouldSee(ctx, { what: "automod_rule" } as RuleShape, general, same)).toBe(false);
  });

  it("reads a record with the roles that stand for the old ones now", async () => {
    const [old, gone] = ["700000000000000061", "700000000000000062"];
    const back = { of: (id: string) => (id === old ? w.roles.vip.id : id) };
    const [vip, admin] = await Promise.all([contextFor(w, w.members.vip), contextFor(w, w.members.admin)]);
    const club = record([{ id: w.guild.id, deny: ["ViewChannel"] }, { id: old, allow: ["ViewChannel"] }]);
    expect([couldSee(vip, club, same), couldSee(vip, club, back)]).toEqual([false, true]);
    const { general } = w.channels;
    expect(audienceCouldSee(admin, record([{ id: old, deny: ["ViewChannel"] }]), general, back)).toBe(false);
    // nobody can tell any more who had this one
    expect(audienceCouldSee(admin, record([{ id: gone, deny: ["ViewChannel"] }]), general, back)).toBe(false);
    expect(audienceCouldSee(admin, record([{ id: gone, deny: ["SendMessages"] }]), general, back)).toBe(true);
  });
});

describe("bringing a role back", () => {
  it("one with a rank, a protected one, or one that was either is the server owner's", async () => {
    const [admin, owner] = await Promise.all([contextFor(w, w.members.admin), contextFor(w, w.members.owner)]);
    const marked = [roleRecord({ ranks: ["mod"] }), roleRecord({ settings: ["features.protectedRoleIds.0"] })];
    for (const shape of marked) {
      expect(() => requireShapeGrantable(admin, shape, [shape.id])).toThrow("only the server owner can bring it back");
      expect(() => requireShapeGrantable(owner, shape, [shape.id])).not.toThrow();
    }
    // the mapping of today counts for every id it ever had
    expect(() => requireShapeGrantable(admin, roleRecord(), [roleRecord().id, w.roles.mod.id])).toThrow("mapped to ZARU rank **mod**");
    expect(() => requireShapeGrantable(admin, roleRecord(), [roleRecord().id])).not.toThrow();
  });

  it("needs every permission it had", async () => {
    const keeper = w.home.addRole({ name: "Keeper", position: 7, perms: ["ManageRoles"] });
    w.home.mapRank(keeper.id, "admin");
    const ctx = await contextFor(w, w.home.addMember({ username: "helper", roles: [keeper.id] }));
    expect(() => requireShapeGrantable(ctx, roleRecord({ permissions: bits("ManageRoles") }), [])).not.toThrow();
    expect(() => requireShapeGrantable(ctx, roleRecord({ permissions: bits("BanMembers") }), [])).toThrow(/Ban Members/);
    expect([bits("BanMembers"), bits("SendMessages")].map((permissions) => isPowerful({ permissions }))).toEqual([true, false]);
  });
});
