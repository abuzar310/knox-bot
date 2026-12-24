import { AuditLogEvent, type GuildAuditLogsEntry } from "discord.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { agentTag, auditReason, beginAgentWrite } from "./agent/audit.js";
import { stepEffect } from "./agent/policy.js";
import { targetOf } from "./agent/resolve.js";
import { executeStep, prepareCall } from "./agent/step.js";
import { contextFor, createWorld, fakeTool, nextId, type World } from "./agent/testing/fakes.js";
import { guardAgainstNuke } from "./anti-nuke.js";

let w: World;

beforeEach(() => {
  w = createWorld();
  Object.assign(w.settings.moderation, { antiNuke: true, antiNukeBanLimit: 3, antiNukeChannelLimit: 3 });
});
afterEach(() => {
  vi.useRealTimers();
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
async function agentDoes(askerId: string, times: number, action = AuditLogEvent.MemberBanAdd): Promise<string> {
  const tag = tagFor(askerId);
  for (let i = 0; i < times; i++) {
    const targetId = nextId();
    const end = beginAgentWrite(tag, [targetId]);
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

  it("counts an undo against whoever pressed it", async () => {
    // an Undo's context is the presser's, so its tag starts with their id
    const presser = w.members.admin.id;
    await agentDoes(presser, 1, AuditLogEvent.ChannelDelete);
    expect(counted()).toEqual([[`${w.guild.id}:${presser}:channel`, 1]]);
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
