import type { GuildMember } from "discord.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearAgentRuntimeForTests } from "../../runtime.js";
import { contextFor, nextId } from "../../testing/fakes.js";
import type { ToolContext } from "../../types.js";
import { Skipped, bannedOf, chargeOf, fitLimits, freshMembers, noteOnCard, outsider, requireAction, whyNot, type BulkAction, type Person } from "./bulk-kit.js";
import { toolWorld, type ToolWorld } from "./testing/world.js";

let w: ToolWorld;
let ctx: ToolContext;
beforeEach(async () => {
  w = toolWorld();
  ctx = await contextFor(w, w.members.mod);
});
afterEach(() => {
  clearAgentRuntimeForTests();
  vi.restoreAllMocks();
});

const people = (n: number, fresh: boolean, from = 0): Person[] => Array.from({ length: n }, (_, i) => ({ id: `${fresh ? 1 : 2}${String(from + i).padStart(17, "0")}`, fresh, joined: 1 }));
const fit = async (action: BulkAction, list: Person[], context = ctx) => {
  const skipped = new Skipped();
  return fitLimits(context, action, list, skipped).then(
    ({ people: chosen, more }) => ({ fresh: chosen.filter((p) => p.fresh).length, old: chosen.filter((p) => !p.fresh).length, more, lines: skipped.lines("ban").length }),
    (err: { reason: string }) => err.reason,
  );
};
const used = (kind: "ban" | "kick" | "punish", established: number, fresh: number) =>
  vi.spyOn(w.store.velocity, "sum").mockResolvedValue({ [kind]: { established, fresh } });

describe("how many one step takes", () => {
  it("10 people for a ban or kick, 200 for the server owner", async () => {
    for (const action of ["ban", "kick"] as const) {
      expect(await fit(action, people(84, true))).toEqual({ fresh: 10, old: 0, more: 74, lines: 0 });
      expect(await fit(action, [...people(3, true), ...people(1, false)])).toMatchObject({ fresh: 3, old: 1 });
      expect(await fit(action, [...people(12, true), ...people(1, false)])).toEqual({ fresh: 10, old: 0, more: 2, lines: 1 });
    }
    const owner = await contextFor(w, w.members.owner);
    expect(await fit("ban", [...people(150, true), ...people(80, false)], owner)).toEqual({ fresh: 150, old: 50, more: 30, lines: 0 });
    noteOnCard(owner, people(200, true, 500));
    expect(await fit("ban", people(1, true), owner)).toContain("already has the 200 people");
    expect(await fit("timeout", people(1, true), owner)).toMatchObject({ fresh: 1 });
  });

  it("what is left of a card another step is on already", async () => {
    noteOnCard(ctx, people(8, true, 500));
    expect(await fit("kick", people(5, true))).toMatchObject({ fresh: 2, more: 3 });
    // long-time members are never cut down to fit; the minute would take three of them
    expect(await fit("kick", people(3, false))).toContain("room for 2 more people");
    expect(await fit("kick", people(2, false))).toMatchObject({ old: 2 });
    expect(await fit("kick", people(5, false))).toContain("can kick 4 a minute");
  });

  it("25 new accounts and 10 long-time members for a timeout", async () => {
    expect(await fit("timeout", [...people(30, true), ...people(10, false)])).toEqual({ fresh: 25, old: 10, more: 5, lines: 0 });
    expect(await fit("timeout", [...people(30, true), ...people(11, false)])).toEqual({ fresh: 25, old: 0, more: 5, lines: 1 });
  });

  it("no more than the minute leaves, less five for single bans", async () => {
    used("ban", 0, 21);
    expect(await fit("ban", people(20, true))).toMatchObject({ fresh: 4, more: 16 });
    used("ban", 0, 25);
    expect(await fit("ban", people(20, true))).toContain("ask again in a minute");
    used("ban", 3, 0);
    expect(await fit("ban", [...people(2, true), ...people(1, false)])).toMatchObject({ fresh: 2, old: 0, lines: 1 });
    // long-time members alone are judged by the limit itself, as with single bans
    expect(await fit("ban", people(3, false))).toMatchObject({ old: 3 });
    vi.spyOn(w.store.velocity, "sum").mockRejectedValue(new Error("down"));
    expect(await fit("ban", people(1, true))).toContain("can't check my safety limits");
  });

  it("a ban of both kinds counts everyone as here a while, a timeout each on its own", () => {
    const both = [...people(3, true), ...people(1, false)];
    expect(chargeOf("ban", both)).toEqual({ kind: "ban", established: 4, fresh: 0 });
    expect(chargeOf("kick", people(3, true))).toEqual({ kind: "kick", established: 0, fresh: 3 });
    expect(chargeOf("timeout", both)).toEqual({ kind: "punish", established: 1, fresh: 3 });
  });
});

describe("who and what Discord says", () => {
  it("why someone is left alone", () => {
    const why = (member: GuildMember, until?: number) => whyNot(ctx, member, until);
    const { owner, admin, mod, mod2, member, bot } = w.members;
    expect([owner, admin, mod, mod2, bot, w.me].map((m) => why(m))).toEqual(["staff", "staff", "staff", "staff", "bot", "bot"]);
    expect(why(member)).toBeNull();
    w.settings.features.protectedRoleIds = [w.roles.member.id];
    expect(why(member)).toBe("protected");
  });

  it("who has left comes only from a whole answer", async () => {
    const gone = nextId();
    const found = await freshMembers(ctx, [w.members.member.id, gone]);
    expect([...found.keys()]).toEqual([w.members.member.id]);
    const fetch = vi.spyOn(w.guild.members, "fetch").mockRejectedValue(new Error("no answer"));
    await expect(freshMembers(ctx, [w.members.member.id])).rejects.toMatchObject({ reason: expect.stringContaining("I did nothing") });
    expect(fetch).toHaveBeenCalledWith({ user: [w.members.member.id], time: 10_000 });
  });

  it("who is banned already; an unread list refuses", async () => {
    const banned = w.home.addBan({ username: "gone" });
    expect([...(await bannedOf(ctx, [banned, nextId()]))]).toEqual([banned]);
    w.rest.fail("GET", /\/bans$/, 50013);
    await expect(bannedOf(ctx, [banned])).rejects.toMatchObject({ reason: expect.stringContaining("ban list") });
  });

  it("someone who isn't here is a new account while it is under 30 days old", () => {
    const day = 86_400_000;
    expect(outsider(nextId(Date.now() - day))).toMatchObject({ fresh: true, joined: null });
    expect(outsider(nextId(Date.now() - 31 * day)).fresh).toBe(false);
  });

  it("the right depends on the action, for the asker and for ZARU", () => {
    const refusal = (action: BulkAction) => {
      try {
        requireAction(ctx, action);
        return null;
      } catch (err) {
        return (err as { code: string }).code;
      }
    };
    expect([refusal("ban"), refusal("kick"), refusal("timeout")]).toEqual([null, null, null]);
    w.home.setPerms(w.roles.mod.id, ["KickMembers"]);
    expect([refusal("ban"), refusal("kick"), refusal("timeout")]).toEqual(["asker_permission", null, "asker_permission"]);
    w.home.setPerms(w.roles.zaru.id, ["BanMembers"]);
    expect(refusal("kick")).toBe("bot_permission");
  });
});
