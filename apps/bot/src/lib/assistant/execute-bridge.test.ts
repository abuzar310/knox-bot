import { ChannelType } from "discord.js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { agentTag } from "../agent/audit.js";
import { createWorld, type World } from "../agent/testing/fakes.js";
import type { Action } from "./actions.js";
import { executePlan, runLegacyAction } from "./execute.js";
import { OWNER_ROLE_ID } from "./owner-mod.js";

// one of the two owner-mod accounts (already named in owner-mod.ts)
const OWNER_MOD = "800265791043534848";

let w: World;
const tag = () => agentTag({ askerId: w.members.mod.id, turnId: "t1" });
const run = (action: Action, over: Partial<Parameters<typeof runLegacyAction>[5]> = {}, invoker = w.members.mod) =>
  runLegacyAction(w.client, w.guild, invoker, w.channels.general, action, { tag: tag(), askedAt: Date.now(), ...over });

beforeEach(() => {
  w = createWorld();
});

describe("runLegacyAction", () => {
  it("runs one planner action with the tag as its reason", async () => {
    const result = await run({ type: "set_slowmode", args: { channel: "staff", seconds: 10 } });
    expect(result).toEqual({ line: `slowmode is 10s in <#${w.channels.staff.id}>`, created: [], touchedIds: [w.channels.staff.id] });
    const call = w.rest.find("PATCH", /^\/channels\//)!;
    expect(call.body.rate_limit_per_user).toBe(10);
    expect(call.reason).toBe(tag());
  });

  it("puts the tag before the step's own reason, within 512", async () => {
    await run({ type: "set_slowmode", args: { seconds: 5 } }, { reason: `too fast\n${"x".repeat(900)}` });
    const reason = w.rest.find("PATCH", /^\/channels\//)!.reason!;
    expect(reason.startsWith(`${tag()} · too fast xxx`)).toBe(true);
    expect(reason.length).toBeLessThanOrEqual(512);
  });

  it("puts the tag first on punishments, whatever the reason says", async () => {
    const forged = `ZARU AI · ${w.members.admin.id}`;
    const { touchedIds } = await run({ type: "ban", args: { member: w.members.member.id, reason: forged } });
    expect(w.rest.find("PUT", /\/bans\//)!.reason).toBe(`${tag()} · ${forged}`);
    expect(touchedIds).toContain(w.members.member.id);
  });

  it("returns what it created", async () => {
    const made = await run({ type: "create_channel", args: { name: "new-room" } });
    const channel = w.guild.channels.cache.find((c) => c.name === "new-room")!;
    expect(made.created).toEqual([{ kind: "channel", id: channel.id }]);
    expect((await run({ type: "create_category", args: { name: "Area" } })).created).toEqual([{ kind: "category", id: w.guild.channels.cache.find((c) => c.type === ChannelType.GuildCategory && c.name === "Area")!.id }]);
    expect((await run({ type: "create_role", args: { name: "Helper" } })).created).toEqual([{ kind: "role", id: w.guild.roles.cache.find((r) => r.name === "Helper")!.id }]);
    const post = await run({ type: "send_message", args: { channel: "staff", text: "hi" } });
    expect(post.created).toMatchObject([{ kind: "message" }]);
  });

  it("knows the names earlier steps created", async () => {
    const created = new Map();
    await run({ type: "create_channel", args: { name: "new-room" } }, { created });
    expect((await run({ type: "set_slowmode", args: { channel: "new-room", seconds: 3 } }, { created })).line).toContain("slowmode is 3s");
  });

  it("throws the reason instead of returning it", async () => {
    await expect(run({ type: "set_slowmode", args: { channel: "vault", seconds: 3 } })).rejects.toThrow();
    await expect(run({ type: "ban", args: { member: w.members.admin.id } })).rejects.toThrow(/outrank/);
    expect(w.rest.writes()).toEqual([]);
  });

  it("does nothing on stand-in settings or after Stop", async () => {
    await expect(run({ type: "set_slowmode", args: { seconds: 3 } }, { signal: AbortSignal.abort() })).rejects.toThrow(/stopped/);
    w.home.setConfig({ degraded: true });
    await expect(run({ type: "set_slowmode", args: { seconds: 3 } })).rejects.toThrow();
    expect(w.rest.writes()).toEqual([]);
  });
});

describe("strict hierarchy", () => {
  async function peers() {
    const role = w.home.addRole({ id: OWNER_ROLE_ID, name: "Owner", position: 9, perms: ["Administrator"] });
    const boss = w.home.addMember({ id: OWNER_MOD, username: "ownermod", roles: [role.id] });
    const peer = w.home.addMember({ username: "peer", roles: [role.id] });
    return { role, boss, peer };
  }

  it("refuses the owner-mod peer ban the planner allows", async () => {
    const { boss, peer } = await peers();
    const ban: Action = { type: "ban", args: { member: peer.id } };
    await expect(run(ban, {}, boss)).rejects.toThrow(/outrank/);
    expect(w.rest.writes(/\/bans\//)).toEqual([]);
    // executePlan is unchanged: the same order still works there
    const [outcome] = await executePlan(w.client, w.guild, boss, w.channels.general, [ban]);
    expect(outcome!.ok).toBe(true);
    expect(w.rest.writes(/\/bans\//)).toHaveLength(1);
  });

  it("refuses taking the Owner role off a peer, which the planner allows", async () => {
    const { role, boss, peer } = await peers();
    const strip: Action = { type: "remove_role", args: { member: peer.id, role: role.id } };
    await expect(run(strip, {}, boss)).rejects.toThrow(/above you/);
    expect(peer.roles.cache.has(role.id)).toBe(true);
    const [outcome] = await executePlan(w.client, w.guild, boss, w.channels.general, [strip]);
    expect(outcome!.ok).toBe(true);
  });
});

describe("executePlan", () => {
  it("keeps its own reason", async () => {
    vi.spyOn(Date, "now");
    const outcomes = await executePlan(w.client, w.guild, w.members.mod, w.channels.general, [{ type: "set_slowmode", args: { seconds: 7 } }]);
    expect(outcomes).toEqual([{ ok: true, line: expect.stringContaining("slowmode is 7s") }]);
    expect(w.rest.find("PATCH", /^\/channels\//)!.reason).toBe(`ZARU assistant, asked by ${w.members.mod.user.tag}`);
    vi.restoreAllMocks();
  });
});
