import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CARD_BAN_MAX, VELOCITY_KINDS, checkPlanVelocity, checkVelocity, roomLeft, velocityLimits } from "./velocity.js";
import { contextFor, createWorld, type World } from "./testing/fakes.js";
import { createMemoryStore } from "./testing/memory-store.js";
import type { ToolContext, VelocityCharge, VelocityKind } from "./types.js";

let w: World;
let mod: ToolContext;
let owner: ToolContext;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: Date.UTC(2026, 5, 1, 12) });
  w = createWorld();
  mod = await contextFor(w, w.members.mod);
  owner = await contextFor(w, w.members.owner);
});
afterEach(() => vi.useRealTimers());

const charge = (kind: VelocityKind, established = 1, fresh = 0): VelocityCharge[] => [{ kind, established, fresh }];
const wait = (ms: number) => vi.setSystemTime(Date.now() + ms);
const sums = (ctx: ToolContext) => w.store.velocity.sum(w.guild.id, ctx.member.id, new Date(0));

describe("velocityLimits", () => {
  it("follows anti-nuke, takes the lower value, and reads 0 as the default", () => {
    const base = velocityLimits(w.settings);
    expect(Object.keys(base).sort()).toEqual([...VELOCITY_KINDS].sort());
    expect(base.ban).toMatchObject({ perMinute: 4, perMinuteFresh: 30, perHour: { established: 20, fresh: 200 } });
    expect(base.channel.perMinute).toBe(3);
    const mods = w.settings.moderation;
    Object.assign(mods, { antiNuke: true, antiNukeBanLimit: 0, antiNukeKickLimit: 3, antiNukeChannelLimit: 50 });
    const own = velocityLimits(w.settings);
    expect(own.ban.perMinute).toBe(4);
    expect(own.kick.perMinute).toBe(2);
    expect(own.channel.perMinute).toBe(3);
  });
});

describe("checkVelocity", () => {
  it("counts per affected item, fresh and established apart", async () => {
    await checkVelocity(mod, [...charge("ban", 2, 5), ...charge("messages", 40)]);
    await checkVelocity(mod, charge("ban", 1));
    expect(await sums(mod)).toEqual({ ban: { established: 3, fresh: 5 }, messages: { established: 40, fresh: 0 } });
  });

  it("holds a burst, tells the owner and the mod log, and refuses everything after", async () => {
    for (let i = 0; i < 4; i++) await checkVelocity(mod, charge("ban"));
    await expect(checkVelocity(mod, charge("ban"))).rejects.toMatchObject({ code: "held" });
    const hold = await w.store.holds.active(w.guild.id, mod.member.id);
    expect(hold?.reason).toBe("5 bans in a minute");
    const [dm] = w.discord.dmsTo(w.guild.ownerId);
    expect(dm!.content).toContain(`<@${mod.member.id}>`);
    expect(dm!.body.components[0].components[0].custom_id).toBe(`knox:ai:lift:${hold!.id}:${w.guild.id}`);
    const [post] = w.discord.postsIn(w.channels.log.id);
    expect(post.components[0].components[0].custom_id).toBe(`knox:ai:lift:${hold!.id}`);
    wait(3 * 3_600_000);
    await expect(checkVelocity(mod, charge("channel"))).rejects.toMatchObject({ code: "held", reason: expect.stringContaining("Only the server owner can lift it") });
    await expect(checkVelocity(mod, [])).rejects.toMatchObject({ code: "held" });
    await w.store.holds.lift(w.guild.id, hold!.id, w.guild.ownerId);
    await checkVelocity(mod, charge("channel"));
  });

  it("lets a raid clean-up of fresh accounts go much faster", async () => {
    for (let i = 0; i < 30; i++) await checkVelocity(mod, charge("ban", 0, 1));
    await expect(checkVelocity(mod, charge("ban", 0, 1))).rejects.toMatchObject({ code: "held" });
  });

  it("refuses over the hourly ceiling without a hold, until the hour passes", async () => {
    for (let i = 0; i < 5; i++) {
      await checkVelocity(mod, charge("channel_delete"));
      wait(61_000);
    }
    await expect(checkVelocity(mod, charge("channel_delete"))).rejects.toMatchObject({ code: "limit", reason: expect.stringContaining("hourly limit") });
    expect(await w.store.holds.active(w.guild.id, mod.member.id)).toBeNull();
    wait(3_600_000);
    await checkVelocity(mod, charge("channel_delete"));
  });

  it.each(["channel", "role"] as const)("lets someone who only makes %ss wait, and holds them once deletes are mixed in", async (kind) => {
    const made = charge(kind);
    const deleted = [...charge(kind), ...charge(`${kind}_delete`)];
    for (let i = 0; i < 3; i++) await checkVelocity(mod, made);
    await expect(checkVelocity(mod, made)).rejects.toMatchObject({ code: "limit", reason: expect.stringContaining("ask again in a minute") });
    expect(await w.store.holds.active(w.guild.id, mod.member.id)).toBeNull();
    await checkVelocity(mod, charge("ban"));
    // waiting helps up to the hour's ceiling, and what was refused doesn't count towards it
    for (let i = 3; i < 10; i++) {
      if (i % 3 === 0) wait(61_000);
      await checkVelocity(mod, made);
    }
    wait(61_000);
    await expect(checkVelocity(mod, made)).rejects.toMatchObject({ code: "limit", reason: expect.stringContaining("hourly limit") });
    expect(await w.store.holds.active(w.guild.id, mod.member.id)).toBeNull();
    // a delete in this step, or one earlier in the minute
    const other = await contextFor(w, w.members.mod2);
    for (let i = 0; i < 3; i++) await checkVelocity(other, made);
    await expect(checkVelocity(other, deleted)).rejects.toMatchObject({ code: "held" });
    const third = await contextFor(w, w.members.admin);
    await checkVelocity(third, deleted);
    for (let i = 0; i < 2; i++) await checkVelocity(third, made);
    await expect(checkVelocity(third, made)).rejects.toMatchObject({ code: "held" });
  });

  it("refuses one step that is too big, without a hold", async () => {
    await expect(checkVelocity(mod, charge("ban", 10))).rejects.toMatchObject({ code: "limit" });
    expect(await w.store.holds.active(w.guild.id, mod.member.id)).toBeNull();
    expect(await sums(mod)).toEqual({});
  });

  it("exempts only the guild owner, not a co-owner or an admin", async () => {
    for (let i = 0; i < 30; i++) await checkVelocity(owner, charge("ban"));
    w.home.mapRank(w.roles.boss.id, "owner");
    const coOwner = await contextFor(w, w.members.boss);
    expect(coOwner.rank).toBe("owner");
    for (let i = 0; i < 4; i++) await checkVelocity(coOwner, charge("ban"));
    await expect(checkVelocity(coOwner, charge("ban"))).rejects.toMatchObject({ code: "held" });
  });

  it.each([2, -2])("counts the same when the database's clock is %i hours off", async (hours) => {
    const store = createMemoryStore({ now: () => Date.now() + hours * 3_600_000 });
    const apart = { ...mod, store };
    for (let i = 0; i < 4; i++) await checkVelocity(apart, charge("ban"));
    wait(61_000);
    // the first four are more than a minute old
    for (let i = 0; i < 4; i++) await checkVelocity(apart, charge("ban"));
    await expect(checkVelocity(apart, charge("ban"))).rejects.toMatchObject({ code: "held" });
    const plan = Array.from({ length: 4 }, () => charge("channel_delete")[0]!);
    const other = { ...(await contextFor(w, w.members.mod2)), store };
    for (let i = 0; i < 2; i++) await checkVelocity(other, charge("channel_delete"));
    await expect(checkPlanVelocity(other, plan)).rejects.toMatchObject({ code: "limit" });
    wait(3_601_000);
    await checkPlanVelocity(other, plan);
  });

  it("refuses when it can't check", async () => {
    vi.spyOn(w.store.velocity, "sum").mockRejectedValue(new Error("down"));
    await expect(checkVelocity(mod, charge("ban"))).rejects.toMatchObject({ code: "limit" });
    vi.spyOn(w.store.holds, "active").mockRejectedValue(new Error("down"));
    await expect(checkVelocity(mod, [])).rejects.toMatchObject({ code: "limit" });
  });
});

describe("roomLeft", () => {
  it("is what the minute and the hour leave, the lower of the two", async () => {
    expect(await roomLeft(mod, "ban")).toEqual({ established: 4, fresh: 30 });
    await checkVelocity(mod, charge("ban", 3, 12));
    expect(await roomLeft(mod, "ban")).toEqual({ established: 1, fresh: 18 });
    expect(await roomLeft(mod, "kick")).toEqual(await roomLeft(await contextFor(w, w.members.mod2), "kick"));
    for (let i = 0; i < 5; i++) {
      wait(61_000);
      await checkVelocity(mod, charge("ban", 3));
    }
    wait(61_000);
    // 18 in the hour already
    expect((await roomLeft(mod, "ban")).established).toBe(2);
  });

  it("records nothing, has no end for the guild owner, and refuses when it can't tell", async () => {
    await roomLeft(mod, "punish");
    expect(await sums(mod)).toEqual({});
    expect(await roomLeft(owner, "ban")).toEqual({ established: Infinity, fresh: Infinity });
    vi.spyOn(w.store.velocity, "sum").mockRejectedValue(new Error("down"));
    await expect(roomLeft(mod, "ban")).rejects.toMatchObject({ code: "limit" });
  });
});

describe("checkPlanVelocity", () => {
  const deletes = (n: number) => Array.from({ length: n }, () => charge("channel_delete")[0]!);

  it("refuses 3 channel deletes after 3 earlier ones in the hour", async () => {
    for (let i = 0; i < 3; i++) {
      await checkVelocity(mod, charge("channel_delete"));
      wait(61_000);
    }
    await expect(checkPlanVelocity(mod, deletes(3))).rejects.toMatchObject({ code: "limit", reason: expect.stringMatching(/3 channel deletes and you had 3 channel deletes in the last hour/) });
    await checkPlanVelocity(mod, deletes(2));
  });

  it("refuses a plan that alone passes a per-minute limit", async () => {
    await expect(checkPlanVelocity(mod, Array.from({ length: 5 }, () => charge("ban")[0]!))).rejects.toMatchObject({ code: "limit", reason: expect.stringContaining("5 bans") });
    await checkPlanVelocity(mod, Array.from({ length: 4 }, () => charge("ban")[0]!));
  });

  it("takes 10 people to ban or kick on one card, new accounts too, and more only from the owner", async () => {
    expect(CARD_BAN_MAX).toEqual({ owner: 200, others: 10 });
    const both = (bans: number, kicks: number) => [...charge("ban", 0, bans), ...charge("kick", 0, kicks)];
    await checkPlanVelocity(mod, both(6, 4));
    await checkPlanVelocity(mod, [...both(5, 1), ...charge("ban", 4)]);
    for (const plan of [both(10, 1), both(0, 11), [...both(7, 0), ...charge("kick", 4)]]) {
      await expect(checkPlanVelocity(mod, plan)).rejects.toMatchObject({ code: "limit", reason: expect.stringContaining("bans or kicks 11 people; one card takes 10") });
    }
    await checkPlanVelocity(mod, [...both(10, 0), ...charge("punish", 0, 20)]);
    await checkPlanVelocity(owner, both(150, 50));
  });

  it("refuses a held requester, passes the owner and records nothing", async () => {
    await checkPlanVelocity(owner, deletes(20));
    await checkPlanVelocity(mod, deletes(5));
    expect(await sums(mod)).toEqual({});
    await w.store.holds.add({ guildId: w.guild.id, userId: mod.member.id, reason: "x" });
    await expect(checkPlanVelocity(mod, [])).rejects.toMatchObject({ code: "held" });
  });
});
