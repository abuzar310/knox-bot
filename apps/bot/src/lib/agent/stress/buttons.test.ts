// Approve, Undo and Stop pressed twice, together and at every moment; long mass jobs beside single bans.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  // claude.ts reads this when it is loaded: its ledger must never be the bot's real one
  process.env.AI_SPEND_FILE = `${process.env.TMPDIR ?? process.env.TEMP ?? "/tmp"}/zaru-stress-buttons-${process.pid}.json`;
});

import { logger } from "../../../logger.js";
import { clearAgentRuntimeForTests } from "../runtime.js";
import { calls, says, scriptedClaude, toolUse } from "../testing/fake-claude.js";
import { contextFor } from "../testing/fakes.js";
import { toolWorld, type ToolWorld } from "../tools/members/testing/world.js";
import { executeStep, prepareCall } from "../step.js";
import type { JsonValue, PlannedStep } from "../types.js";
import { handleAgentButton } from "../ui/buttons.js";
import { runningPlan, runningTurn } from "../ui/running.js";
import { LIMIT, SCALE, askZaru, newProcess, postCard, press, registryOf, seeded, slowRest, useRuntime, within, wrapStore } from "./harness.js";

let w: ToolWorld;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  for (const level of ["info", "warn", "error", "debug"] as const) vi.spyOn(logger, level).mockImplementation(() => undefined);
  newProcess();
  w = toolWorld();
  useRuntime(w.store);
});
afterEach(() => {
  newProcess();
  clearAgentRuntimeForTests();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const writes = (pattern: RegExp) => w.rest.calls.filter((c) => pattern.test(`${c.method} ${c.route}`)).length;
const step = async (name: string, input: JsonValue, n = 1): Promise<PlannedStep> => {
  const made = await w.prepare(name, input, w.members.admin);
  return { step: n, tool: name, rawInput: made.rawInput, prepared: made.prepared, why: "risk" };
};
const role = (n: number, id: string, action = "add") => step("member_role", { member: `<@${id}>`, role: `<@&${w.roles.vip.id}>`, action, reason: "" }, n);
const mass = (roleId: string): JsonValue => ({ role: `<@&${roleId}>`, action: "add", joined_within_hours: 24, account_younger_than_days: 0, has_role: "", lacks_role: "", no_roles: false, no_avatar: false, include_bots: false, members: [], limit: 500 });
const button = (member: ToolWorld["members"]["admin"], message: Awaited<ReturnType<typeof postCard>>["message"], id: string) => {
  const p = press(w, member, message, id);
  return { ...p, done: handleAgentButton(p.interaction, w.client) };
};

describe("one card, many presses", () => {
  it("runs once however many press Approve and Cancel together", async () => {
    slowRest(w.discord, seeded(3), { maxMs: 40 });
    for (let round = 0; round < 10 * SCALE; round++) {
      const who = w.home.addMember({ username: `r${round}`, roles: [] });
      const posting = role(1, who.id).then((one) => postCard(w, w.channels.staff, w.members.admin.id, [one]));
      expect(await within(posting, 10_000)).toBe(true);
      const { plan, message } = await posting;
      const before = writes(/^PUT .*\/roles\//);
      const presses = [...Array.from({ length: 5 }, () => button(w.members.admin, message, `knox:ai:ok:${plan.id}`)), button(w.members.admin, message, `knox:ai:no:${plan.id}`), button(w.members.mod, message, `knox:ai:ok:${plan.id}`)];
      expect(await within(Promise.all(presses.map((p) => p.done)), 60_000)).toBe(true);
      const stored = (await w.store.plans.get(w.guild.id, plan.id))!;
      expect(["done", "cancelled"]).toContain(stored.status);
      expect(writes(/^PUT .*\/roles\//) - before).toBe(stored.status === "done" ? 1 : 0);
      expect(presses.filter((p) => !p.said.length)).toHaveLength(1);
    }
  }, LIMIT);

  it("undoes once however many press Undo together", async () => {
    const { plan, message } = await postCard(w, w.channels.staff, w.members.admin.id, [await role(1, w.members.member.id), await role(2, w.members.mod2.id)]);
    expect(await within(button(w.members.admin, message, `knox:ai:ok:${plan.id}`).done, 60_000)).toBe(true);
    slowRest(w.discord, seeded(5), { maxMs: 40 });
    const presses = Array.from({ length: 6 }, (_, i) => button(i % 2 ? w.members.owner : w.members.admin, message, `knox:ai:undo:p:${plan.id}`));
    expect(await within(Promise.all(presses.map((p) => p.done)), 60_000)).toBe(true);
    expect(writes(/^DELETE .*\/roles\//)).toBe(2);
    expect(presses.every((p) => p.said.length === 1)).toBe(true);
    expect((await w.store.actions.recent(w.guild.id, { undoable: true, limit: 10 }))).toEqual([]);
  }, LIMIT);
});

describe("Stop at every moment", () => {
  it("ends a plan between its steps and says what ran", async () => {
    // one operation later each time: a press while it checks, waits, runs and closes
    for (let at = 1; ; at++) {
      newProcess();
      w = toolWorld();
      const people = [w.members.member.id, w.members.mod2.id];
      const { plan, message } = await postCard(w, w.channels.staff, w.members.admin.id, [await role(1, people[0]!), await role(2, people[1]!)]);
      let count = 0;
      let stopping: Promise<void> | null = null;
      const store = w.store;
      useRuntime(
        wrapStore(store, async (_name, run) => {
          if (++count === at && runningPlan(w.guild.id, plan.id)) stopping = button(w.members.admin, message, `knox:ai:stop:p:${plan.id}`).done;
          return run();
        }),
      );
      expect(await within(button(w.members.admin, message, `knox:ai:ok:${plan.id}`).done, 60_000), `operation ${at}`).toBe(true);
      await stopping;
      await vi.advanceTimersByTimeAsync(6_000);
      const stored = (await store.plans.get(w.guild.id, plan.id))!;
      expect(["done", "failed"], `operation ${at}`).toContain(stored.status);
      expect(stored.results.filter((r) => r.ok), `operation ${at}`).toHaveLength(writes(/^PUT .*\/roles\//));
      expect(stored.results, `operation ${at}`).toHaveLength(2);
      if (count < at) break;
    }
  }, LIMIT);

  it("ends a turn at any request and queues nothing", async () => {
    for (let at = 1; at <= 3; at++) {
      newProcess();
      w = toolWorld();
      const registry = useRuntime(w.store);
      const who = `<@${w.members.member.id}>`;
      let turnId = "";
      const halt = (n: number, reply: ReturnType<typeof says>) => () => {
        if (n === at) runningTurn(turnId)!.controller.abort("stop");
        return n === at ? ("hang" as const) : reply;
      };
      const claude = scriptedClaude([
        halt(1, calls(toolUse("timeout_member", { member: who, minutes: 5, reason: "" }))),
        halt(2, calls(toolUse("member_role", { member: who, role: `<@&${w.roles.vip.id}>`, action: "add", reason: "" }))),
        halt(3, says("done")),
      ]);
      const asked = askZaru({ discord: w.discord, store: w.store, registry, member: w.members.admin, channel: w.channels.staff, words: `mute ${who} and give <@&${w.roles.vip.id}>`, request: claude.request, onStart: (id) => (turnId = id) });
      expect(await within(asked, 60_000)).toBe(true);
      const got = await asked;
      if (!got.ok) throw new Error("no turn");
      expect(got.result).toMatchObject({ status: "stopped", plan: null });
      expect(runningTurn(turnId)).toBeNull();
    }
  }, LIMIT);
});

describe("a long mass job", () => {
  it("never keeps a ban waiting, not even of someone on its list", async () => {
    const newbie = w.home.addRole({ name: "Newbie", position: 1 }).id;
    const crowd = Array.from({ length: 200 }, (_, i) => w.home.addMember({ username: `crowd${i}`, joinedAt: Date.now() - 3_600_000 - i }));
    const { plan, message } = await postCard(w, w.channels.staff, w.members.admin.id, [await step("mass_role", mass(newbie))]);
    const job = button(w.members.admin, message, `knox:ai:ok:${plan.id}`);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(runningPlan(w.guild.id, plan.id)).not.toBeNull();

    const target = crowd[190]!;
    const ban = registryOf().get("ban_user")!;
    const ctx = await contextFor(w, w.members.mod);
    const prepared = await prepareCall(ban, { user: `<@${target.id}>`, delete_message_days: 0, duration_hours: 0, reason: "spam" }, ctx);
    if (!prepared.ok) throw new Error(prepared.error);
    const started = Date.now();
    const banned = executeStep({ tool: ban, rawInput: prepared.rawInput, prepared: prepared.prepared, ctx, requesterId: w.members.mod.id, queuedRisk: "confirm" });
    expect(await within(banned, 3_000, 10)).toBe(true);
    expect((await banned).executed).toMatchObject({ ok: true });
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(runningPlan(w.guild.id, plan.id)).not.toBeNull();

    expect(await within(job.done, 300_000, 1_000)).toBe(true);
    const row = (await w.store.actions.recent(w.guild.id, { planId: plan.id, limit: 1 }))[0]!;
    expect(row.status).toBe("done");
    expect(crowd.filter((m) => w.home.raw.members.get(m.id)?.roles.includes(newbie))).toHaveLength(199);
  }, LIMIT);
});

describe("one person's limits", () => {
  it("hold however many steps start together", async () => {
    const targets = Array.from({ length: 12 }, (_, i) => w.home.addMember({ username: `t${i}` }));
    const ban = registryOf().get("ban_user")!;
    const ready = [];
    for (const t of targets) {
      const ctx = await contextFor(w, w.members.mod);
      const made = await prepareCall(ban, { user: `<@${t.id}>`, delete_message_days: 0, duration_hours: 0, reason: "" }, ctx);
      if (!made.ok) throw new Error(made.error);
      ready.push({ tool: ban, rawInput: made.rawInput, prepared: made.prepared, ctx, requesterId: w.members.mod.id, queuedRisk: "confirm" as const });
    }
    slowRest(w.discord, seeded(9), { maxMs: 200 });
    const all = Promise.all(ready.map((r) => executeStep(r)));
    expect(await within(all, 60_000)).toBe(true);
    expect((await all).filter((r) => r.executed.ok)).toHaveLength(4);
    expect(w.home.raw.bans.size).toBe(4);
    expect(await w.store.holds.active(w.guild.id, w.members.mod.id)).not.toBeNull();
  }, LIMIT);
});
