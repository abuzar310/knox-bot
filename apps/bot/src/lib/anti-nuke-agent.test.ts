import { AuditLogEvent, type GuildAuditLogsEntry } from "discord.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { agentTag, auditReason, beginAgentWrite, type AgentWriteInfo } from "./agent/audit.js";
import { stepEffect } from "./agent/policy.js";
import { createRegistry } from "./agent/registry.js";
import { targetOf } from "./agent/resolve.js";
import { clearAgentRuntimeForTests, setAgentRuntime } from "./agent/runtime.js";
import { executeStep, prepareCall, prepareUndoStep } from "./agent/step.js";
import { baseFor, contextFor, createWorld, fakeTool, nextId, type World } from "./agent/testing/fakes.js";
import type { Prepared } from "./agent/types.js";
import { guardAgainstNuke } from "./anti-nuke.js";
import { installRoleGuard, setQuarantineRole } from "./role-guard.js";

let w: World;

beforeEach(() => {
  w = createWorld();
  Object.assign(w.settings.moderation, { antiNuke: true, antiNukeBanLimit: 3, antiNukeChannelLimit: 3 });
});
afterEach(() => {
  vi.useRealTimers();
  clearAgentRuntimeForTests();
});

const guard = (reason: string | null, over: { executorId?: string; action?: AuditLogEvent; targetId?: string } = {}) =>
  guardAgainstNuke(w.client, { action: AuditLogEvent.MemberBanAdd, executorId: w.discord.botId, targetId: nextId(), reason, ...over } as unknown as GuildAuditLogsEntry, w.guild, w.settings);
const see = async (times: number, ...args: Parameters<typeof guard>) => {
  for (let i = 0; i < times; i++) await guard(...args);
};
/** a turn of its own per test, so no other test's write answers for it */
let turn = 0;
const tagFor = (askerId: string) => agentTag({ askerId, turnId: `t${++turn}` });
/** an agent write by this person, on one target per time; returns the tag */
async function agentDoes(askerId: string, times: number, action = AuditLogEvent.MemberBanAdd, about?: AgentWriteInfo): Promise<string> {
  const tag = tagFor(askerId);
  for (let i = 0; i < times; i++) {
    const targetId = nextId();
    const end = beginAgentWrite(tag, [targetId], about);
    await guard(auditReason(tag, "spam"), { action, targetId });
    end();
  }
  return tag;
}
const counted = () => [...w.client.nukeActions.entries()].map(([key, times]) => [key, times.length]);

describe("anti-nuke and ZARU's AI", () => {
  it("counts an agent ban against the person who asked, and stops them", async () => {
    const { mod } = w.members;
    await agentDoes(mod.id, 2);
    expect(counted()).toEqual([[`${w.guild.id}:${mod.id}:ban`, 2]]);
    expect(mod.roles.cache.has(w.roles.mod.id)).toBe(true);
    await agentDoes(mod.id, 1);
    expect(w.guild.members.cache.get(mod.id)!.roles.cache.has(w.roles.mod.id)).toBe(false);
    expect(w.discord.dmsTo(w.guild.ownerId)[0]!.content).toContain("Anti-nuke");
  });

  it("still takes the powers of someone who also holds the Quarantined role", async () => {
    const { mod } = w.members;
    const cage = w.home.addRole({ name: "Quarantined", position: 3 });
    setQuarantineRole(w.guild.id, cage.id);
    installRoleGuard();
    w.home.setRoles(mod.id, [w.roles.mod.id, cage.id]);
    await see(3, null, { executorId: mod.id });
    setQuarantineRole(w.guild.id, null);
    const roles = w.guild.members.cache.get(mod.id)!.roles.cache;
    expect([roles.has(w.roles.mod.id), roles.has(cage.id)]).toEqual([false, true]);
  });

  it("counts a real step's own entries, during the write and just after, and nothing later", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { mod, member } = w.members;
    const ctx = await contextFor(w, mod, { turnId: `t${++turn}` });
    let made = "";
    const tool = fakeTool({
      prepare: async () => ({ input: null, summary: "tidy up", risk: "low", targets: [targetOf(member)], effect: stepEffect({}) }),
      execute: async (_p, c) => {
        await guard(auditReason(c.auditReason, "spam"), { targetId: member.id });
        // a new channel's entry can arrive before Discord's answer says which id it got
        made = nextId();
        await guard(c.auditReason, { action: AuditLogEvent.ChannelCreate, targetId: made });
        return { ok: true, summary: "done", created: [{ kind: "channel", name: "x", id: made }] };
      },
    });
    const p = await prepareCall(tool, { id: "a" }, ctx);
    if (!p.ok) throw new Error(p.error);
    const { executed } = await executeStep({ tool, rawInput: p.rawInput, prepared: p.prepared, ctx, requesterId: mod.id });
    expect(executed.ok).toBe(true);
    const both = [[`${w.guild.id}:${mod.id}:ban`, 1], [`${w.guild.id}:${mod.id}:channel`, 1]];
    expect(counted()).toEqual(both);
    vi.setSystemTime(Date.now() + 5_000);
    await guard(ctx.auditReason, { action: AuditLogEvent.ChannelDelete, targetId: made });
    expect(counted()).toEqual([both[0], [`${w.guild.id}:${mod.id}:channel`, 2]]);
    vi.setSystemTime(Date.now() + 30_000);
    await guard(ctx.auditReason, { targetId: member.id });
    expect(counted()).toEqual([both[0], [`${w.guild.id}:${mod.id}:channel`, 2]]);
  });

  it("counts an undo against whoever pressed it, not the person whose action it was", async () => {
    const { mod, admin, member } = w.members;
    const channelId = w.channels.voice.id;
    // whoever deletes the room, the entry is ZARU's, with the reason its request carried
    w.rest.on("DELETE", new RegExp(`^/channels/${channelId}$`), async (call) => guard(call.reason, { action: AuditLogEvent.ChannelDelete, targetId: channelId }));
    const step: Prepared = { input: null, summary: "tidy up", risk: "low", targets: [{ kind: "channel", id: channelId, label: "Lounge" }], effect: stepEffect({}) };
    const tool = fakeTool({
      prepare: async () => step,
      execute: async (_p, c) => {
        await guard(auditReason(c.auditReason, "made it"), { action: AuditLogEvent.ChannelCreate, targetId: channelId });
        return { ok: true, summary: "made", undo: { tool: "fake_poke", data: null, summary: "delete it", fidelity: "full" } };
      },
      prepareUndo: async () => step,
      undo: async (_p, c) => {
        await c.guild.channels.delete(channelId, auditReason(c.auditReason, "undo"));
        return { ok: true, summary: "deleted" };
      },
    });
    setAgentRuntime({ registry: createRegistry([tool], { env: {} }), store: w.store });
    const ctx = await contextFor(w, mod, { turnId: `t${++turn}` });
    const { executed } = await executeStep({ tool, rawInput: { id: "a" }, prepared: step, ctx, requesterId: mod.id });
    const action = (await w.store.actions.get(w.guild.id, executed.actionId!))!;
    const undo = await prepareUndoStep({ action, base: await baseFor(w, admin, { turnId: `t${++turn}` }), presserId: admin.id, signal: new AbortController().signal, store: w.store });
    if (!undo.ok) throw new Error(undo.error);
    const undone = await executeStep({ tool: undo.tool, rawInput: null, prepared: undo.prepared, ctx: undo.ctx, requesterId: admin.id, undo: { actionId: action.id, data: null, claim: true } });
    expect(undone.executed.ok).toBe(true);
    expect(w.rest.find("DELETE", /^\/channels\//)!.reason).toMatch(new RegExp(`^ZARU AI · ${admin.id} `));
    expect(counted()).toEqual([[`${w.guild.id}:${mod.id}:channel`, 1], [`${w.guild.id}:${admin.id}:channel`, 1]]);
    expect(member.roles.cache.has(w.roles.member.id)).toBe(true);
  });

  it.each([AuditLogEvent.ChannelCreate, AuditLogEvent.RoleCreate, AuditLogEvent.WebhookCreate])("counts something new before Discord's answer names it (event %i)", async (action) => {
    const { mod } = w.members;
    const tag = tagFor(mod.id);
    const end = beginAgentWrite(tag, [w.guild.id]);
    await guard(tag, { action, targetId: nextId() });
    end();
    expect(counted()).toMatchObject([[expect.stringContaining(`:${mod.id}:`), 1]]);
  });

  it("leaves raid accounts to the agent's own limit, and still counts everyone else", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { mod } = w.members;
    let established = 0;
    const tool = fakeTool({
      prepare: async (input: { id: string }) => ({
        input: null, summary: "ban", risk: "low", targets: [{ kind: "user", id: input.id, label: "x" }], effect: stepEffect({}),
        velocity: [{ kind: "ban", established, fresh: 1 - established }],
      }),
      execute: async (p, c) => (await guard(c.auditReason, { targetId: p.targets[0]!.id }), { ok: true, summary: "banned" }),
    });
    const ban = async () => {
      const ctx = await contextFor(w, mod, { turnId: `t${++turn}` });
      const p = await prepareCall(tool, { id: nextId() }, ctx);
      if (!p.ok) throw new Error(p.error);
      expect((await executeStep({ tool, rawInput: p.rawInput, prepared: p.prepared, ctx, requesterId: mod.id })).executed.ok).toBe(true);
    };
    for (let i = 0; i < 30; i++) {
      await ban();
      vi.setSystemTime(Date.now() + 1_000);
    }
    expect(counted()).toEqual([]);
    // two a minute is what this server's limit of three lets the agent do
    established = 1;
    await ban();
    await ban();
    expect(counted()).toEqual([[`${w.guild.id}:${mod.id}:ban`, 2]]);
    // a third by hand makes three
    await guard("by hand", { executorId: mod.id });
    expect(w.guild.members.cache.get(mod.id)!.roles.cache.has(w.roles.mod.id)).toBe(false);
    // a step on both kinds of accounts counts in full
    await agentDoes(w.members.mod2.id, 1, AuditLogEvent.MemberKick, { freshOnly: new Set(["ban"]) });
    expect(counted()).toContainEqual([`${w.guild.id}:${w.members.mod2.id}:kick`, 1]);
  });

  it("doesn't count an Undo of what ZARU had just made and nobody used", async () => {
    const { mod } = w.members;
    await agentDoes(mod.id, 9, AuditLogEvent.ChannelDelete, { ownUnused: true });
    await agentDoes(mod.id, 9, AuditLogEvent.RoleDelete, { ownUnused: true });
    expect(counted()).toEqual([]);
    await agentDoes(mod.id, 1, AuditLogEvent.ChannelDelete);
    expect(counted()).toEqual([[`${w.guild.id}:${mod.id}:channel`, 1]]);
  });

  it("counts a step in the minute it was started in, however late Discord reports it", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    Object.assign(w.settings.moderation, { antiNukeBanLimit: 5 });
    const { mod } = w.members;
    const start = Date.now();
    const has = () => w.guild.members.cache.get(mod.id)!.roles.cache.has(w.roles.mod.id);
    // the first of five took 3 seconds: four in the first minute, one in the next
    for (const [startedAt, seenAt] of [[0, 3_000], [3_000, 3_100], [3_300, 3_400], [3_600, 3_700], [60_500, 60_600]] as const) {
      vi.setSystemTime(start + seenAt);
      await agentDoes(mod.id, 1, AuditLogEvent.MemberBanAdd, { startedAt: start + startedAt });
    }
    expect(has()).toBe(true);
    // a fifth inside one minute still trips it: 3.0, 3.3, 3.6, 60.5 and 60.8
    vi.setSystemTime(start + 60_900);
    await agentDoes(mod.id, 1, AuditLogEvent.MemberBanAdd, { startedAt: start + 60_800 });
    expect(has()).toBe(false);
  });

  it("adds a person's AI actions to the ones they did by hand", async () => {
    const { mod } = w.members;
    await agentDoes(mod.id, 1);
    await guard("by hand", { executorId: mod.id });
    expect(counted()).toEqual([[`${w.guild.id}:${mod.id}:ban`, 2]]);
  });

  it("holds nobody to a tag someone else typed", async () => {
    const { admin } = w.members;
    // a real tag, read in the audit log and used again once its write is over
    vi.useFakeTimers({ toFake: ["Date"] });
    const old = await agentDoes(admin.id, 1);
    expect(counted()).toEqual([[`${w.guild.id}:${admin.id}:ban`, 1]]);
    vi.setSystemTime(Date.now() + 31_000);
    await see(5, old);
    await see(5, auditReason(old, "spam"));
    // or while a step of that turn runs, on somebody else
    const target = nextId();
    const running = tagFor(admin.id);
    beginAgentWrite(running, [target]);
    await see(5, auditReason(running, "spam"));
    expect(counted()).toEqual([[`${w.guild.id}:${admin.id}:ban`, 1]]);
    expect(admin.roles.cache.has(w.roles.admin.id)).toBe(true);
    await guard(auditReason(running, "spam"), { targetId: target });
    expect(counted()).toEqual([[`${w.guild.id}:${admin.id}:ban`, 2]]);
  });

  it("still ignores ZARU's own actions, and tags ZARU never made", async () => {
    await see(5, null);
    await see(5, "Raid mode");
    await see(5, `ZARU AI · ${w.members.mod.id} · t:invented`);
    await see(5, `spam (asked by x) ${tagFor(w.members.mod.id)}`);
    expect(counted()).toEqual([]);
  });

  it("still ignores the owner and whitelisted people, also through ZARU", async () => {
    w.settings.moderation.antiNukeWhitelist = [w.members.admin.id];
    await agentDoes(w.guild.ownerId, 5);
    await agentDoes(w.members.admin.id, 5);
    expect(counted()).toEqual([]);
  });

  it("never reads a tag in someone else's reason", async () => {
    const tag = tagFor(w.members.mod.id);
    const targetId = nextId();
    beginAgentWrite(tag, [targetId]);
    await guard(tag, { executorId: w.members.admin.id, targetId });
    expect(counted()).toEqual([[`${w.guild.id}:${w.members.admin.id}:ban`, 1]]);
  });
});
