// An approved plan and an Undo in a process that ends at every single operation, then starts again.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { logger } from "../../../logger.js";
import { clearAgentRuntimeForTests, setAgentRuntime } from "../runtime.js";
import { toolWorld, type ToolWorld } from "../tools/members/testing/world.js";
import type { PlannedStep } from "../types.js";
import { handleAgentButton } from "../ui/buttons.js";
import { CARD_GONE } from "../ui/plan-runner.js";
import { recoverAfterRestart } from "../ui/recover.js";
import { LIMIT, mortal, newProcess, postCard, press, registryOf, within, wrapStore } from "./harness.js";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  for (const level of ["info", "warn", "error", "debug"] as const) vi.spyOn(logger, level).mockImplementation(() => undefined);
});
afterEach(() => {
  newProcess();
  clearAgentRuntimeForTests();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const WRITES = [/^PATCH \/channels\/\d+$/, /^PUT .*\/roles\//, /^PATCH .*\/members\//];

async function setUp() {
  newProcess();
  const w: ToolWorld = toolWorld();
  const asker = w.members.admin;
  const asks: Array<[string, Record<string, unknown>]> = [
    ["edit_channel", { channel: `<#${w.channels.general.id}>`, setting: "slowmode_seconds", value: "30" }],
    ["member_role", { member: `<@${w.members.member.id}>`, role: `<@&${w.roles.vip.id}>`, action: "add", reason: "" }],
    ["timeout_member", { member: `<@${w.members.member.id}>`, minutes: 10, reason: "test" }],
  ];
  const steps: PlannedStep[] = [];
  for (const [name, input] of asks) {
    const step = await w.prepare(name, input as never, asker);
    steps.push({ step: steps.length + 1, tool: name, rawInput: step.rawInput, prepared: step.prepared, why: "risk" });
  }
  const { plan, message } = await postCard(w, w.channels.staff, asker.id, steps);
  w.rest.clear();
  return { w, asker, plan, message };
}
/** how often each step reached Discord */
const reached = (w: ToolWorld): number[] => WRITES.map((pattern) => w.rest.calls.filter((c) => pattern.test(`${c.method} ${c.route}`)).length);

/** the process ends at this operation; the next one recovers */
async function endAt(at: number, when: "before" | "after", undo: boolean) {
  const s = await setUp();
  const { w, asker, plan, message } = s;
  const approve = () => handleAgentButton(press(w, asker, message, `knox:ai:ok:${plan.id}`).interaction, w.client);
  if (undo) expect(await within(approve(), 60_000)).toBe(true);
  const before = reached(w);
  const life = mortal(at, when);
  const rest = w.client.rest as unknown as { request: (o: { method: string }) => Promise<unknown> };
  const real = rest.request;
  rest.request = (o) => (o.method === "GET" ? real(o) : life.around(() => real(o)));
  setAgentRuntime({ registry: registryOf(), store: wrapStore(w.store, (_name, run) => life.around(run)) });
  const work = undo ? handleAgentButton(press(w, asker, message, `knox:ai:undo:p:${plan.id}`).interaction, w.client) : approve();
  const done = await within(Promise.race([work, life.ended]), 60_000);
  expect(done).toBe(true);
  await vi.advanceTimersByTimeAsync(1_000);
  const finished = !life.over();

  newProcess();
  rest.request = real;
  setAgentRuntime({ registry: registryOf(), store: w.store });
  await vi.advanceTimersByTimeAsync(10);
  const atEnd = reached(w);
  if (!finished) expect(await within(recoverAfterRestart(w.client, new Date()), 60_000)).toBe(true);
  await vi.advanceTimersByTimeAsync(6_000);
  return { ...s, finished, before, atEnd, operations: life.count(), rows: await w.store.actions.recent(w.guild.id, { planId: plan.id, limit: 50 }) };
}

describe("a process that ends at every operation", () => {
  it("leaves an approved plan with a true ledger and card, and never runs a step twice", async () => {
    const whole = await endAt(Number.MAX_SAFE_INTEGER, "before", false);
    expect(whole.finished).toBe(true);
    expect(reached(whole.w)).toEqual([1, 1, 1]);
    expect(whole.operations).toBeGreaterThan(15);
    for (let at = 1; at <= whole.operations; at++) {
      for (const when of ["before", "after"] as const) {
        const { w, asker, plan, message, rows, atEnd } = await endAt(at, when, false);
        const spot = `${when} operation ${at}`;
        const stored = (await w.store.plans.get(w.guild.id, plan.id))!;
        expect(rows.every((r) => r.status !== "running" && r.undoState !== "running"), spot).toBe(true);
        expect(stored.status, spot).not.toBe("running");
        expect(atEnd.every((n) => n <= 1), spot).toBe(true);
        // recovery itself changes nothing on the server
        expect(reached(w), spot).toEqual(atEnd);
        // whatever reached Discord is on the ledger
        atEnd.forEach((n, i) => n && expect(rows.some((r) => r.step === i + 1), `${spot}, step ${i + 1}`).toBe(true));
        if (stored.status === "pending") continue;
        const card = (await w.client.rest.get(`/channels/${message.channelId}/messages/${message.id}`)) as { embeds: Array<{ description: string }>; components: unknown[] };
        const text = card.embeds[0]!.description;
        atEnd.forEach((n, i) => {
          if (n) expect(text, `${spot}, step ${i + 1}`).not.toContain(`${i + 1}. ⏭`);
          else expect(text, `${spot}, step ${i + 1}`).not.toContain(`${i + 1}. ✅`);
        });
        const again = press(w, asker, message, `knox:ai:ok:${plan.id}`);
        expect(await within(handleAgentButton(again.interaction, w.client), 60_000)).toBe(true);
        expect(again.said, spot).toEqual([CARD_GONE]);
        expect(reached(w), spot).toEqual(atEnd);
      }
    }
  }, LIMIT);

  it("leaves an Undo that can be finished, and never reverses a step twice", async () => {
    const whole = await endAt(Number.MAX_SAFE_INTEGER, "before", true);
    expect(whole.finished).toBe(true);
    for (let at = 1; at <= whole.operations; at++) {
      for (const when of ["before", "after"] as const) {
        const { w, asker, plan, message, rows } = await endAt(at, when, true);
        const spot = `${when} operation ${at}`;
        expect(rows.every((r) => r.status !== "running" && r.undoState !== "running"), spot).toBe(true);
        const again = press(w, asker, message, `knox:ai:undo:p:${plan.id}`);
        expect(await within(handleAgentButton(again.interaction, w.client), 60_000), spot).toBe(true);
        await vi.advanceTimersByTimeAsync(6_000);
        const member = w.home.raw.members.get(w.members.member.id)!;
        // all of it is back, or the answer says why something stays
        expect(w.home.raw.channels.get(w.channels.general.id)!.rate_limit_per_user, spot).toBe(0);
        expect(member.communication_disabled_until, spot).toBeNull();
        if (member.roles.includes(w.roles.vip.id)) expect(again.said.join(" "), spot).toContain("Changed since");
      }
    }
  }, LIMIT);
});
