import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createRegistry } from "../registry.js";
import { clearAgentRuntimeForTests, setAgentRuntime } from "../runtime.js";
import { createWorld, fakeTool, type World } from "../testing/fakes.js";
import { approvalCard, doneBlock, rowsOf } from "./cards.js";
import { sweepExpiredPlans } from "./expiry.js";
import { resetSchedulerForTests } from "./scheduler.js";

let w: World;

beforeEach(() => {
  w = createWorld();
  resetSchedulerForTests();
  setAgentRuntime({ registry: createRegistry([], { env: {} }), store: w.store });
});
afterEach(() => {
  delete process.env.AI_LOG_EXPIRED;
  resetSchedulerForTests();
  clearAgentRuntimeForTests();
});

async function card(id: string, ttlMinutes: number, tools = ["t"]) {
  const plan = await w.store.plans.create({
    id,
    guildId: w.guild.id,
    channelId: w.channels.general.id,
    requesterId: w.members.mod.id,
    turnId: "turn1",
    instruction: "x",
    steps: tools.map((tool, i) => ({ step: i + 1, tool, rawInput: {}, prepared: { input: {}, summary: tool === "t" ? "poke a" : "keep my note", risk: "confirm", targets: [] }, why: "risk" })),
    tainted: false,
    taintSources: [],
    askedAt: 0,
    attachments: [],
    replyVisibility: "public",
    ttlMinutes,
  });
  const view = approvalCard(plan, {});
  const done = doneBlock([{ step: 1, tool: "t", summary: "s", ok: true, line: "✅ did it", actionId: 1, undoable: true }], { turnId: "turn1" })!;
  const message = await w.channels.general.send({ embeds: [view.embed, done.embed], components: rowsOf([...view.buttons, ...done.buttons]) });
  await w.store.plans.setCard(id, w.guild.id, message.channelId, message.id);
  return message;
}
const edits = () => w.rest.calls.filter((c) => c.method === "PATCH");

describe("expired cards", () => {
  it("say so and lose their buttons; what the turn did stays, with its Undo", async () => {
    const old = await card("old", -1);
    await card("fresh", 10);
    expect(await sweepExpiredPlans(w.client)).toBe(1);
    expect(edits()).toHaveLength(1);
    expect(edits()[0]!.route).toContain(old.id);
    expect(edits()[0]!.body.embeds.map((e: any) => e.description)).toEqual(["Expired. Ask again.", "✅ did it"]);
    expect(edits()[0]!.body.components[0].components.map((c: any) => c.custom_id)).toEqual(["knox:ai:undo:t:turn1"]);
    expect(await w.store.plans.get(w.guild.id, "old")).toMatchObject({ status: "expired" });
    expect(await w.store.plans.get(w.guild.id, "fresh")).toMatchObject({ status: "pending" });
    expect(await sweepExpiredPlans(w.client)).toBe(0);
    expect(w.discord.postsIn(w.channels.log.id)).toEqual([]);
  });

  it("are logged only when the owner asked for it", async () => {
    process.env.AI_LOG_EXPIRED = "on";
    await card("old", -1);
    await sweepExpiredPlans(w.client);
    expect(w.discord.postsIn(w.channels.log.id)).toHaveLength(1);
  });

  it("are logged without the requester's own notes and reminders", async () => {
    process.env.AI_LOG_EXPIRED = "on";
    setAgentRuntime({ registry: createRegistry([fakeTool({ name: "fake_note", targetRule: "self_only" })], { env: {} }), store: w.store });
    await card("own", -1, ["fake_note"]);
    expect(await sweepExpiredPlans(w.client)).toBe(1);
    expect(w.discord.postsIn(w.channels.log.id)).toEqual([]);
    await card("both", -1, ["fake_note", "t"]);
    await sweepExpiredPlans(w.client);
    const logs = w.discord.postsIn(w.channels.log.id);
    expect(logs).toHaveLength(1);
    expect(logs[0].embeds[0].description).toContain("poke a");
    expect(logs[0].embeds[0].description).not.toContain("my note");
  });

  it("survive a deleted message and a missing channel", async () => {
    await card("one", -1);
    await card("two", -1);
    w.rest.fail("PATCH", /\/messages\//, 10008);
    await w.store.plans.setCard("two", w.guild.id, "123456789012345678", "123456789012345679");
    expect(await sweepExpiredPlans(w.client)).toBe(2);
  });

  it("do nothing while the AI is off", async () => {
    await card("old", -1);
    clearAgentRuntimeForTests();
    expect(await sweepExpiredPlans(w.client)).toBe(0);
    expect(edits()).toEqual([]);
  });
});
