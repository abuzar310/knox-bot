import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  process.env.LOG_LEVEL = "silent";
});

import { AGENT_TOOLS } from "../tools/index.js";
import { createRegistry } from "../registry.js";
import { clearAgentRuntimeForTests, setAgentRuntime } from "../runtime.js";
import { createWorld, plannedStep, waitingPlan, type World } from "../testing/fakes.js";
import { handleAgentButton, handleAgentPress } from "../ui/buttons.js";
import { cards } from "./cards.js";

let w: World;
beforeEach(() => {
  w = createWorld();
  setAgentRuntime({ registry: createRegistry([], { env: {} }), store: w.store });
});
afterEach(clearAgentRuntimeForTests);

const flags = { strict: true, web: true, fallbacks: true };
const listFor = (mode: "agent" | "answer", rank: "member" | "mod" | "admin") => createRegistry(AGENT_TOOLS, { onInvalid: "throw", env: {} }).toolset(mode, rank, { search: true, fetch: true }, flags);

describe("the tools of the area cards", () => {
  it("are change_card and edit_message, for staff turns only", () => {
    const names = cards.tools!.map((tool) => tool.name);
    expect(names).toEqual(["change_card", "edit_message"]);
    for (const rank of ["mod", "admin"] as const) expect(listFor("agent", rank).tools.map((tool) => tool.name)).toEqual(expect.arrayContaining(names));
    for (const name of names) expect(listFor("answer", "member").byName.has(name)).toBe(false);
  });

  it("take at most 400 tokens of the admin list", () => {
    const names = new Set(cards.tools!.map((tool) => tool.name));
    const mine = listFor("agent", "admin").api.filter((tool) => "name" in tool && names.has(tool.name));
    expect(mine).toHaveLength(2);
    expect(Math.ceil(JSON.stringify(mine).length / 3.5)).toBeLessThanOrEqual(400);
  });
});

describe("its presses", () => {
  const two = { steps: [plannedStep(1), plannedStep(2)] };

  it("reach the form and what it sends", async () => {
    const { plan, card } = await waitingPlan(w, two);
    const press = w.discord.pressButton({ member: w.members.mod, message: card, customId: `knox:ai:edit:${plan.id}` });
    await handleAgentButton(press.interaction, w.client);
    expect(press.steps).toEqual(["form"]);
    expect(press.form()).toMatchObject({ custom_id: `knox:ai:em:${plan.id}`, title: "Change this plan" });
    const sent = w.discord.sendForm({ member: w.members.mod, message: card, customId: `knox:ai:em:${plan.id}`, fields: { words: "" } });
    await handleAgentPress(sent.interaction, w.client);
    // nothing is ticked and nothing is said: that takes every step off the card
    expect(sent.seen()).toEqual([{ id: expect.any(String), content: "Cancelled.", alone: true }]);
    expect((await w.store.plans.get(w.guild.id, plan.id))!.status).toBe("cancelled");
  });

  it("say so while the AI or the Admin module is off", async () => {
    const { plan, card } = await waitingPlan(w, two);
    const pressed = async () => {
      const press = w.discord.pressButton({ member: w.members.mod, message: card, customId: `knox:ai:edit:${plan.id}` });
      await handleAgentButton(press.interaction, w.client);
      expect(press.seen()).toMatchObject([{ alone: true }]);
      return press.seen()[0]!.content;
    };
    w.settings.moduleFlags.admin = false;
    expect(await pressed()).toContain("admin module is off");
    w.settings.moduleFlags.admin = true;
    clearAgentRuntimeForTests();
    expect(await pressed()).toContain("AI is off");
  });
});
