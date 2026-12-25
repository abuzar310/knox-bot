import type { ButtonInteraction, GuildMember, Message } from "discord.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetBatchStateForTests, withGuildJob } from "../batch.js";
import { ToolRefusal } from "../errors.js";
import { stepEffect } from "../policy.js";
import { createRegistry } from "../registry.js";
import { INVALID_TRIP, noteRestResponse, resetRestGuardForTests } from "../rest-guard.js";
import { clearAgentRuntimeForTests, setAgentRuntime } from "../runtime.js";
import { createWorld, fakeTool, type World } from "../testing/fakes.js";
import type { AnyAgentTool, NewPlan, PlannedStep, PlanRecord, Prepared, ToolContext } from "../types.js";
import { approvalCard, rowsOf } from "./cards.js";
import { CARD_GONE, approvePlan, cancelPlan, resetPlansForTests, stopAllPlans, stopReason } from "./plan-runner.js";
import { resetRunningForTests, runningPlan } from "./running.js";
import { resetSchedulerForTests } from "./scheduler.js";

let w: World;
/** what the fake tools did, in order */
let ran: string[];

const poke = (over: Partial<AnyAgentTool> = {}): AnyAgentTool =>
  fakeTool({
    execute: async (prepared) => {
      const { id } = prepared.input as { id: string };
      if (id === "bad") throw new ToolRefusal("hierarchy", "they outrank you");
      ran.push(id);
      return { ok: true, summary: `poked ${id}`, cardLine: `case ${id}`, logLines: [`log ${id}`], undo: { tool: "fake_poke", data: { id }, summary: `unpoke ${id}`, fidelity: "full" } };
    },
    prepareUndo: async (data) => ({ input: data, summary: `unpoke ${(data as { id: string }).id}`, risk: "low", targets: [], effect: stepEffect({}) }),
    undo: async () => ({ ok: true, summary: "unpoked" }),
    ...over,
  });

/** as mass_role and purge_messages do, it works through a list of ids fixed on its card */
const massPoke = (over: Partial<AnyAgentTool> = {}): AnyAgentTool => poke({ name: "fake_mass", bindsIds: true, recheck: async (prepared) => prepared, ...over });

const use = (...tools: AnyAgentTool[]): void => setAgentRuntime({ registry: createRegistry(tools, { env: {} }), store: w.store });

beforeEach(() => {
  w = createWorld();
  ran = [];
  resetRestGuardForTests();
  resetBatchStateForTests();
  resetSchedulerForTests();
  resetRunningForTests();
  resetPlansForTests();
  use(poke());
});
afterEach(() => {
  resetSchedulerForTests();
  resetRestGuardForTests();
  clearAgentRuntimeForTests();
});

const stepOf = (n: number, id: string, prepared: Partial<Prepared> = {}): PlannedStep => ({
  step: n,
  tool: "fake_poke",
  rawInput: { id },
  prepared: { input: { id }, summary: `poke ${id}`, risk: "low", targets: [{ kind: "zaru_row", id, label: id }], effect: stepEffect({}), ...prepared },
  why: "forced",
});
const massStep = (n: number, id: string, count: number): PlannedStep => ({ ...stepOf(n, id, { count, risk: "confirm" }), tool: "fake_mass" });
let plans = 0;
/** a plan with its card posted in #general, as a finished turn leaves it */
async function card(steps: PlannedStep[], over: Partial<NewPlan> = {}): Promise<{ plan: PlanRecord; message: Message }> {
  const plan = await w.store.plans.create({
    id: `plan${++plans}`,
    guildId: w.guild.id,
    channelId: w.channels.general.id,
    requesterId: w.members.mod.id,
    turnId: "t0testturn",
    instruction: "poke them",
    steps,
    tainted: false,
    taintSources: [],
    askedAt: Date.now(),
    attachments: [],
    replyVisibility: "public",
    ttlMinutes: 10,
    ...over,
  });
  const view = approvalCard(plan, {});
  const message = await w.channels.general.send({ embeds: [view.embed], components: rowsOf(view.buttons) });
  await w.store.plans.setCard(plan.id, w.guild.id, message.channelId, message.id);
  w.rest.clear();
  return { plan, message };
}

function press(member: GuildMember, message: Message) {
  const said: string[] = [];
  const i: any = {
    customId: "x",
    user: member.user,
    member,
    guild: w.guild,
    guildId: w.guild.id,
    channel: message.channel,
    channelId: message.channelId,
    message,
    client: w.client,
    deferred: false,
    replied: false,
    deferUpdate: vi.fn(async () => void (i.deferred = true)),
    reply: async (body: any) => void said.push(body.content),
    followUp: async (body: any) => {
      expect(body.flags).toBe(64);
      said.push(body.content);
    },
  };
  return { said, i: i as ButtonInteraction<"cached"> };
}
async function approve(member: GuildMember, message: Message, planId: string): Promise<string[]> {
  const { i, said } = press(member, message);
  await approvePlan(i, w.client, planId);
  return said;
}
const edits = () => w.rest.calls.filter((c) => c.method === "PATCH" && c.route.includes("/messages/")).map((c) => c.body);
const lastCard = () => edits().at(-1);
const buttonIds = (body: any): string[] => body.components.flatMap((row: any) => row.components.map((c: any) => c.custom_id));
const stored = (plan: PlanRecord) => w.store.plans.get(w.guild.id, plan.id);

describe("Approve", () => {
  it("runs the steps in order and turns the card into the result", async () => {
    const { plan, message } = await card([stepOf(1, "a"), stepOf(2, "b")]);
    expect(await approve(w.members.mod, message, plan.id)).toEqual([]);
    expect(ran).toEqual(["a", "b"]);
    const body = lastCard();
    expect(body.embeds[0].title).toBe("Done");
    expect(body.embeds[0].description).toBe(`1. ✅ poked a\n   ↳ case a\n2. ✅ poked b\n   ↳ case b\n\nApproved by <@${w.members.mod.id}>`);
    expect(buttonIds(body)).toEqual([`knox:ai:undo:p:${plan.id}`]);
    expect(await stored(plan)).toMatchObject({ status: "done", results: [{ step: 1, ok: true, actionId: expect.any(Number) }, { step: 2, ok: true }] });
    for (const edit of edits()) expect(edit.allowed_mentions).toMatchObject({ parse: [] });
    // one mod-log embed for the plan
    const logs = w.discord.postsIn(w.channels.log.id);
    expect(logs).toHaveLength(1);
    expect(logs[0].embeds[0].description).toContain("log b");
  });

  it("leaves the requester's own notes and reminders out of the mod log", async () => {
    use(poke(), poke({ name: "fake_note", targetRule: "self_only" }));
    const note = (n: number): PlannedStep => ({ ...stepOf(n, "note"), tool: "fake_note" });
    const own = await card([note(1)]);
    expect(await approve(w.members.mod, own.message, own.plan.id)).toEqual([]);
    expect(lastCard().embeds[0].description).toContain("✅ poked note");
    expect(await stored(own.plan)).toMatchObject({ status: "done" });
    expect(w.discord.postsIn(w.channels.log.id)).toEqual([]);

    const both = await card([note(1), stepOf(2, "a")]);
    await approve(w.members.mod, both.message, both.plan.id);
    const logs = w.discord.postsIn(w.channels.log.id);
    expect(logs).toHaveLength(1);
    expect(logs[0].embeds[0].description).toContain("log a");
    expect(logs[0].embeds[0].description).not.toContain("note");
  });

  it("runs a plan once when Approve is pressed twice", async () => {
    const { plan, message } = await card([stepOf(1, "a")]);
    const said = await Promise.all([approve(w.members.mod, message, plan.id), approve(w.members.mod, message, plan.id)]);
    expect(ran).toEqual(["a"]);
    expect(said.flat()).toHaveLength(1);
    expect(await approve(w.members.mod, message, plan.id)).toEqual([CARD_GONE]);
    expect(ran).toEqual(["a"]);
    expect(lastCard().embeds[0].title).toBe("Done");
  });

  it("stops at the first failure and says what didn't run", async () => {
    const { plan, message } = await card([stepOf(1, "a"), stepOf(2, "bad"), stepOf(3, "c")]);
    await approve(w.members.mod, message, plan.id);
    expect(ran).toEqual(["a"]);
    const body = lastCard();
    expect(body.embeds[0].title).toBe("Stopped at step 2");
    expect(body.embeds[0].description).toContain("2. ❌ poke bad: they outrank you");
    expect(body.embeds[0].description).toContain("3. ⏭ poke c");
    expect(await stored(plan)).toMatchObject({ status: "failed", results: [{ ok: true }, { ok: false }, { ok: false, skipped: true }] });
  });

  it("checks the requester again: a demoted one runs nothing", async () => {
    const { plan, message } = await card([stepOf(1, "a")]);
    w.home.setRoles(w.members.mod.id, []);
    await approve(w.members.mod, message, plan.id);
    expect(ran).toEqual([]);
    expect(await stored(plan)).toMatchObject({ status: "failed" });
    expect(lastCard().embeds[0].description).toMatch(/1\. ❌ poke a/);
  });

  it("refuses a plan over the requester's limits before any step runs, and says why", async () => {
    const steps = Array.from({ length: 6 }, (_, i) => stepOf(i + 1, `x${i}`, { velocity: [{ kind: "ban", established: 1, fresh: 0 }] }));
    const { plan, message } = await card(steps);
    await approve(w.members.mod, message, plan.id);
    expect(ran).toEqual([]);
    const body = lastCard();
    expect(body.embeds[0].title).toBe("Not done");
    expect(body.embeds[0].description).toMatch(/^❌ Nothing ran\. That plan has 6 bans/);
    expect(body.embeds[0].description).toContain("6. ⏭ poke x5");
    expect(buttonIds(body)).toEqual([]);
    expect(await stored(plan)).toMatchObject({ status: "failed" });
    expect(await w.store.actions.recent(w.guild.id, { limit: 10 })).toEqual([]);
  });

  it("refuses everything while the requester is held", async () => {
    await w.store.holds.add({ guildId: w.guild.id, userId: w.members.mod.id, reason: "too many bans" });
    const { plan, message } = await card([stepOf(1, "a")]);
    await approve(w.members.mod, message, plan.id);
    expect(ran).toEqual([]);
    expect(lastCard().embeds[0].description).toContain("Only the server owner can lift it");
  });

  it("works after a restart between the card and the press", async () => {
    const { plan, message } = await card([stepOf(1, "a")]);
    resetRunningForTests();
    resetSchedulerForTests();
    resetBatchStateForTests();
    // the message comes with the press; nothing about the plan was in memory
    const again = await w.channels.general.messages.fetch({ message: message.id, force: true });
    await approve(w.members.mod, again, plan.id);
    expect(ran).toEqual(["a"]);
  });

  it("stops between steps when the bot goes down, says so, and takes no Approve any more", async () => {
    let release = (): void => undefined;
    const held = poke({
      execute: async (prepared) => {
        ran.push((prepared.input as { id: string }).id);
        await new Promise<void>((resolve) => (release = resolve));
        return { ok: true, summary: "poked" };
      },
    });
    for (const reaches of [true, false]) {
      resetPlansForTests();
      use(held);
      ran = [];
      const { plan, message } = await card([stepOf(1, "a"), stepOf(2, "b")]);
      const next = await card([stepOf(1, "c")]);
      const work = approve(w.members.mod, message, plan.id);
      await vi.waitFor(() => expect(ran).toEqual(["a"]));
      if (!reaches) w.rest.fail("PATCH", /\/messages\//, 50001);
      const down = stopAllPlans();
      release();
      await down;
      await work;
      expect(ran).toEqual(["a"]);
      if (reaches) expect(lastCard().embeds[0].description).toContain("A restart stopped this.");
      // a card that couldn't be closed any more is left to the next start
      expect((await w.store.plans.get(w.guild.id, plan.id))?.status).toBe(reaches ? "failed" : "running");
      expect(await approve(w.members.mod, next.message, next.plan.id)).toEqual(["I'm restarting. Press it again in a minute."]);
      expect((await w.store.plans.get(w.guild.id, next.plan.id))?.status).toBe("pending");
    }
  });

  it("fails a step whose tool is gone", async () => {
    const { plan, message } = await card([{ ...stepOf(1, "a"), tool: "gone_tool" }]);
    await approve(w.members.mod, message, plan.id);
    expect(lastCard().embeds[0].description).toContain("can't do that any more");
  });

  it("shows progress, and stops between steps", async () => {
    let contexts: ToolContext[] = [];
    let release = (): void => undefined;
    use(
      poke({
        execute: async (prepared, ctx) => {
          contexts = [...contexts, ctx];
          ctx.progress("Gave it to 120/500 members");
          await new Promise<void>((resolve) => (release = resolve));
          return { ok: true, summary: `poked ${(prepared.input as { id: string }).id}` };
        },
      }),
    );
    const { plan, message } = await card([stepOf(1, "a"), stepOf(2, "b")]);
    const work = approve(w.members.mod, message, plan.id);
    await vi.waitFor(() => expect(contexts).toHaveLength(1));
    await vi.waitFor(() => expect(edits().length).toBeGreaterThan(0));
    expect(edits()[0].embeds[0].description).toBe("1. ▸ poke a\n2. ▢ poke b");
    expect(buttonIds(edits()[0])).toEqual([`knox:ai:stop:p:${plan.id}`]);
    runningPlan(w.guild.id, plan.id)!.controller.abort(stopReason(w.members.admin.id));
    expect(contexts[0]!.signal.aborted).toBe(true);
    release();
    await work;
    expect(contexts).toHaveLength(1);
    const body = lastCard();
    expect(body.embeds[0].title).toBe("Stopped");
    expect(body.embeds[0].description).toContain(`Stopped by <@${w.members.admin.id}>`);
    expect(body.embeds[0].description).toContain("2. ⏭ poke b");
    expect(runningPlan(w.guild.id, plan.id)).toBeNull();
  });

  it("says who stopped a mass step that was the last one", async () => {
    let release: (() => void) | null = null;
    use(
      massPoke({
        execute: async () => {
          await new Promise<void>((resolve) => (release = resolve));
          return { ok: true, summary: "poked 2 of 8 members (6 not changed: stopped)" };
        },
      }),
    );
    const { plan, message } = await card([massStep(1, "mass", 8)]);
    const work = approve(w.members.mod, message, plan.id);
    await vi.waitFor(() => expect(release).not.toBeNull());
    runningPlan(w.guild.id, plan.id)!.controller.abort(stopReason(w.members.admin.id));
    release!();
    await work;
    const by = `<@${w.members.admin.id}> pressed Stop. What was done stays done.`;
    expect(lastCard().embeds[0].description).toMatch(new RegExp(`^${by}\n\n1\\. ✅ poked 2 of 8 members`));
    expect(w.discord.postsIn(w.channels.log.id)[0].embeds[0].description).toContain(by);
  });

  it("keeps a card for later while ZARU's AI may not call Discord", async () => {
    const { plan, message } = await card([stepOf(1, "a")]);
    for (let i = 0; i < INVALID_TRIP; i++) noteRestResponse(403);
    expect(await approve(w.members.mod, message, plan.id)).toEqual([expect.stringMatching(/^Discord is refusing a lot of requests.*AI actions resume <t:\d+:R>\.$/)]);
    expect(ran).toEqual([]);
    expect(edits()).toEqual([]);
    expect(await stored(plan)).toMatchObject({ status: "pending" });
    resetRestGuardForTests();
    expect(await approve(w.members.mod, message, plan.id)).toEqual([]);
    expect(ran).toEqual(["a"]);
  });

  it("ends at once when Stop came just before the wait for another job", async () => {
    use(massPoke());
    let free = (): void => undefined;
    void withGuildJob(w.guild.id, () => new Promise<void>((resolve) => (free = resolve)));
    const { plan, message } = await card([massStep(1, "a", 2)]);
    vi.spyOn(w.store.holds, "active").mockImplementationOnce(async () => {
      runningPlan(w.guild.id, plan.id)!.controller.abort(stopReason(w.members.mod.id));
      return null;
    });
    await approve(w.members.mod, message, plan.id);
    expect(ran).toEqual([]);
    expect(lastCard().embeds[0].title).toBe("Stopped");
    free();
  });

  it("doesn't wait with a step that touches many things but isn't a mass job: a lockdown", async () => {
    let free = (): void => undefined;
    const job = withGuildJob(w.guild.id, () => new Promise<void>((resolve) => (free = resolve)));
    const { plan, message } = await card([stepOf(1, "lockdown", { count: 40 })]);
    const work = approve(w.members.mod, message, plan.id);
    await vi.waitFor(() => expect(ran).toEqual(["lockdown"]));
    free();
    await Promise.all([work, job]);
    expect(lastCard().embeds[0].title).toBe("Done");
  });

  it("queues only mass plans behind the server's running job, and Stop works while one waits", async () => {
    use(poke(), massPoke());
    let free = (): void => undefined;
    const job = withGuildJob(w.guild.id, () => new Promise<void>((resolve) => (free = resolve)));
    const urgent = await card([stepOf(1, "urgent")]);
    await approve(w.members.mod, urgent.message, urgent.plan.id);
    const mass = await card([massStep(1, "mass", 40)]);
    const work = approve(w.members.mod, mass.message, mass.plan.id);
    await vi.waitFor(() => expect(edits().at(-1)?.embeds[0].description).toMatch(/Waiting for another big job/));
    expect(ran).toEqual(["urgent"]);
    runningPlan(w.guild.id, mass.plan.id)!.controller.abort(stopReason(w.members.mod.id));
    await work;
    expect(lastCard().embeds[0].title).toBe("Stopped");
    free();
    await job;
    expect(ran).toEqual(["urgent"]);
  });
});

describe("who may decide", () => {
  it("refuses anyone but the requester, another message and another server", async () => {
    const { plan, message } = await card([stepOf(1, "a")]);
    expect(await approve(w.members.admin, message, plan.id)).toEqual([`Only <@${w.members.mod.id}> can approve this.`]);
    const other = await w.channels.general.send("another message");
    expect((await approve(w.members.mod, other, plan.id))[0]).toMatch(/isn't that plan's own card/);
    const { i, said } = press(w.members.mod, message);
    Object.assign(i, { guild: w.away.guild, guildId: w.away.guild.id });
    await approvePlan(i, w.client, plan.id);
    expect(said).toEqual([CARD_GONE]);
    expect(ran).toEqual([]);
    expect(await stored(plan)).toMatchObject({ status: "pending" });
  });

  it("says a card expired and takes its buttons away", async () => {
    const { plan, message } = await card([stepOf(1, "a")], { ttlMinutes: -1 });
    expect(await approve(w.members.mod, message, plan.id)).toEqual([CARD_GONE]);
    await vi.waitFor(() => expect(edits()).toHaveLength(1));
    expect(lastCard()).toMatchObject({ embeds: [{ description: "Expired. Ask again." }], components: [] });
    expect(ran).toEqual([]);
  });

  it("asks for a second press when the card isn't stored yet", async () => {
    const { plan, message } = await card([stepOf(1, "a")]);
    await w.store.plans.setCard(plan.id, w.guild.id, null as never, null as never);
    expect((await approve(w.members.mod, message, plan.id))[0]).toMatch(/Press it again/);
    expect(edits()).toEqual([]);
  });

  it("lets only the requester cancel, and then nothing can run", async () => {
    const { plan, message } = await card([stepOf(1, "a")]);
    const admin = press(w.members.admin, message);
    await cancelPlan(admin.i, w.client, plan.id);
    expect(admin.said).toEqual([`Only <@${w.members.mod.id}> can cancel this.`]);
    const mod = press(w.members.mod, message);
    await cancelPlan(mod.i, w.client, plan.id);
    expect(mod.said).toEqual([]);
    expect(lastCard()).toMatchObject({ embeds: [{ description: "Cancelled." }], components: [] });
    expect(await approve(w.members.mod, message, plan.id)).toEqual([CARD_GONE]);
    expect(ran).toEqual([]);
  });
});
