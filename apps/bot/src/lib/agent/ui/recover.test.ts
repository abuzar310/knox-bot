import type { Message } from "discord.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRegistry } from "../registry.js";
import { clearAgentRuntimeForTests, setAgentRuntime } from "../runtime.js";
import { createWorld, type World } from "../testing/fakes.js";
import type { PlanRecord } from "../types.js";
import { approvalCard, rowsOf } from "./cards.js";
import { interruptedCard, recoverAfterRestart } from "./recover.js";
import { resetSchedulerForTests } from "./scheduler.js";

let w: World;
let message: Message;
/** the bot starts again after everything in these tests */
const later = () => new Date(Date.now() + 60_000);

beforeEach(() => {
  w = createWorld();
  resetSchedulerForTests();
  setAgentRuntime({ registry: createRegistry([], { env: {} }), store: w.store });
});
afterEach(() => {
  resetSchedulerForTests();
  clearAgentRuntimeForTests();
});

/** a plan of three steps that Approve had started; `count`: how many each one touches */
async function running(count?: number): Promise<PlanRecord> {
  const plan = await w.store.plans.create({
    id: "k3f9a2m1qz",
    guildId: w.guild.id,
    channelId: w.channels.general.id,
    requesterId: w.members.mod.id,
    turnId: "turn1",
    instruction: "x",
    steps: [1, 2, 3].map((step) => ({ step, tool: "t", rawInput: {}, prepared: { input: {}, summary: `poke ${step}`, risk: "confirm" as const, targets: [], ...(count ? { count } : {}) }, why: "risk" as const })),
    tainted: false,
    taintSources: [],
    askedAt: 0,
    attachments: [],
    replyVisibility: "public",
    ttlMinutes: 10,
  });
  const view = approvalCard(plan, {});
  message = await w.channels.general.send({ embeds: [view.embed], components: rowsOf(view.buttons) });
  await w.store.plans.setCard(plan.id, w.guild.id, message.channelId, message.id);
  await w.store.plans.claim({ id: plan.id, guildId: w.guild.id, userId: w.members.mod.id, cardMessageId: message.id });
  w.rest.clear();
  return plan;
}
async function ledger(step: number, end: "done" | "failed" | "running", undo = false): Promise<number> {
  const id = await w.store.actions.record({ guildId: w.guild.id, channelId: w.channels.general.id, turnId: "turn1", planId: "k3f9a2m1qz", step, tool: "t", requesterId: w.members.mod.id, approverId: null, input: {}, summary: `poke ${step}`, risk: "confirm", status: "running", error: null, resultSummary: null, undo: null, auditReason: "x", targetIds: [], createdIds: [] });
  if (end !== "running") {
    await w.store.actions.finish(id, w.guild.id, { status: end, error: end === "failed" ? "they outrank you" : null, resultSummary: "ok", undo: undo ? { tool: "t", data: {}, summary: "unpoke", fidelity: "full" } : null, createdIds: [], snapshot: null });
  }
  return id;
}
const card = () => w.rest.calls.filter((c) => c.method === "PATCH").at(-1)?.body;

describe("after a restart", () => {
  it("says honestly which step may have happened, and that nothing after it ran", async () => {
    const plan = await running();
    await ledger(1, "done", true);
    await ledger(2, "running");
    expect(await recoverAfterRestart(w.client, later())).toEqual({ plans: 1, actions: 1, undos: 0 });
    const text: string = card().embeds[0].description;
    expect(card().embeds[0].title).toBe("Interrupted");
    expect(text).toMatch(/^Interrupted by a restart during step 2: that step may or may not have happened, so check it before asking again; nothing after it ran\./);
    expect(text).toContain("1. ✅ poke 1\n2. ❔ poke 2\n3. ⏭ poke 3");
    // what was done can still be undone
    expect(card().components[0].components.map((c: any) => c.custom_id)).toEqual([`knox:ai:undo:p:${plan.id}`]);
    expect(await w.store.plans.get(w.guild.id, plan.id)).toMatchObject({ status: "failed" });
  });

  it("says how far a mass step had got", async () => {
    await running(30);
    const id = await ledger(1, "running");
    await w.store.actions.progress(id, w.guild.id, Array.from({ length: 17 }, (_, i) => `member${i}`));
    await recoverAfterRestart(w.client, later());
    expect(card().embeds[0].description).toContain("1. ❔ poke 1: at least 17 of 30 done before the restart\n2. ⏭ poke 2");
    const uncounted = await w.store.plans.create({ ...(await w.store.plans.get(w.guild.id, "k3f9a2m1qz"))!, id: "uncounted", steps: [{ step: 1, tool: "t", rawInput: {}, prepared: { input: {}, summary: "poke 1", risk: "confirm", targets: [] }, why: "risk" }], ttlMinutes: 10 });
    expect(interruptedCard(uncounted, [(await w.store.actions.get(w.guild.id, id))!]).results[0]!.line).toBe("❔ poke 1: at least 17 done before the restart");
  });

  it("names the next step when it broke off between two, and the first when none began", async () => {
    await running();
    await ledger(1, "done");
    await recoverAfterRestart(w.client, later());
    expect(card().embeds[0].description).toContain("during step 2");
    expect(card().components).toEqual([]);
  });

  it("doesn't claim a step is open when every step ran, or when one had failed", async () => {
    await running();
    for (const step of [1, 2, 3]) await ledger(step, "done");
    await recoverAfterRestart(w.client, later());
    expect(card().embeds[0].description).toMatch(/^Interrupted by a restart just after the last step/);
    w = createWorld();
    setAgentRuntime({ registry: createRegistry([], { env: {} }), store: w.store });
    resetSchedulerForTests();
    await running();
    await ledger(1, "failed");
    await recoverAfterRestart(w.client, later());
    expect(card().embeds[0].description).toMatch(/after step 1 failed; nothing after it ran/);
    expect(card().embeds[0].description).toContain("1. ❌ poke 1: they outrank you\n2. ⏭ poke 2\n3. ⏭ poke 3");
  });

  it("offers an undo that hung again", async () => {
    const id = await ledger(1, "done", true);
    await w.store.actions.claimUndo(w.guild.id, id, w.members.mod.id);
    expect((await w.store.actions.get(w.guild.id, id))?.undoState).toBe("running");
    expect(await recoverAfterRestart(w.client, later())).toEqual({ plans: 0, actions: 0, undos: 1 });
    expect((await w.store.actions.get(w.guild.id, id))?.undoState).toBe("available");
  });

  it("leaves cards alone that still wait: their Approve works as before", async () => {
    const plan = await running();
    const waiting = await w.store.plans.create({ ...plan, id: "waiting", ttlMinutes: 10 });
    await recoverAfterRestart(w.client, new Date(0));
    expect(await w.store.plans.get(w.guild.id, waiting.id)).toMatchObject({ status: "pending" });
    expect(card()).toBeUndefined();
  });

  it("tries again when the database comes up after the bot", async () => {
    const plan = await running();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const plans = vi.spyOn(w.store.plans, "failInterrupted").mockRejectedValueOnce(new Error("no database")).mockRejectedValueOnce(new Error("no database"));
      const recovered = recoverAfterRestart(w.client, later());
      await vi.advanceTimersByTimeAsync(15_000);
      expect(plans).toHaveBeenCalledTimes(3);
      expect(await recovered).toMatchObject({ plans: 1 });
      expect(await w.store.plans.get(w.guild.id, plan.id)).toMatchObject({ status: "failed" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("goes on when one part fails, and does nothing while the AI is off", async () => {
    await running();
    await ledger(1, "running");
    vi.spyOn(w.store.actions, "failInterrupted").mockRejectedValue(new Error("no database"));
    w.rest.fail("PATCH", /\/messages\//, 10008);
    expect(await recoverAfterRestart(w.client, later(), [])).toEqual({ plans: 1, actions: 0, undos: 0 });
    clearAgentRuntimeForTests();
    expect(await recoverAfterRestart(w.client, later())).toEqual({ plans: 0, actions: 0, undos: 0 });
  });
});
