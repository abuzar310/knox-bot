// A card takes the place of one that waits: by taking steps out, or by saying what to change. Whatever happens on the
// way, at most one of the two can be approved.
import { MessageFlags, type GuildMember, type Message } from "discord.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const ai = vi.hoisted(() => {
  process.env.LOG_LEVEL = "silent";
  return { start: vi.fn() };
});
vi.mock("../entry.js", async (original) => ({ ...(await original<object>()), startAgentTurn: ai.start }));

import type { Continuation } from "../context/content.js";
import { forgetAnswersForTests, knownAnswer } from "../entry.js";
import { createRegistry } from "../registry.js";
import { pendingTarget } from "../resolve.js";
import { clearAgentRuntimeForTests, setAgentRuntime } from "../runtime.js";
import { createWorld, discordError, fakeTool, nextId, plannedStep, waitingPlan, type World } from "../testing/fakes.js";
import { createMemoryStore } from "../testing/memory-store.js";
import type { AgentStore, NewPlan, PlannedStep, PlanRecord } from "../types.js";
import { handleAgentButton } from "./buttons.js";
import { cancelsCard, editForm, keepSteps, openEditForm, replaceCard, replyToCard, sendEditForm } from "./plan-edit.js";
import { approvePlan, resetPlansForTests } from "./plan-runner.js";
import { resetSchedulerForTests } from "./scheduler.js";

let w: World;
let store: AgentStore;
const poked = vi.fn();

beforeEach(() => {
  w = createWorld();
  store = w.store;
  const tool = fakeTool({
    execute: async (prepared) => {
      poked((prepared.input as { id: string }).id);
      return { ok: true, summary: "poked" };
    },
  });
  setAgentRuntime({ registry: createRegistry([tool], { onInvalid: "throw", env: {} }), store });
  ai.start.mockResolvedValue("handled");
});
afterEach(() => {
  resetSchedulerForTests();
  resetPlansForTests();
  clearAgentRuntimeForTests();
  forgetAnswersForTests();
  vi.restoreAllMocks();
  ai.start.mockReset();
  poked.mockReset();
});

// ───────────────────────────────────────────────────────────── helpers

const POKE = "poke";
/** a step whose card and whose fresh look agree, so it can really be approved */
const step = (n: number, over: Partial<PlannedStep["prepared"]> = {}): PlannedStep => plannedStep(n, { targets: [{ kind: "zaru_row", id: `thing${n}`, label: `thing${n}` }], ...over });
const three = () => [step(1), step(2), step(3)];
const ticks = (values: Array<number | string>, group = 0) => ({ [`steps${group}`]: { type: 22, values: values.map(String) } });
const text = async (message: Message | string): Promise<string> => (await w.channels.general.messages.fetch({ message: typeof message === "string" ? message : message.id, force: true })).embeds.map((e) => e.description).join("\n");
const buttonsOf = async (id: string): Promise<string[]> => ((await w.channels.general.messages.fetch({ message: id, force: true })).toJSON() as { components: Array<{ components: Array<{ custom_id?: string; customId?: string; data?: { custom_id?: string } }> }> }).components.flatMap((row) => row.components.map((c) => c.customId ?? c.custom_id ?? c.data?.custom_id ?? ""));
const statusOf = async (id: string) => (await store.plans.get(w.guild.id, id))!.status;
/** the plan whose card was posted last */
async function newest(): Promise<{ plan: PlanRecord; card: Message }> {
  const [plan] = await store.plans.recent(w.guild.id, { requesterId: w.members.mod.id, sinceMinutes: 60, limit: 1 });
  return { plan: plan!, card: await w.channels.general.messages.fetch({ message: plan!.cardMessageId!, force: true }) };
}
const plans = () => store.plans.recent(w.guild.id, { requesterId: w.members.mod.id, sinceMinutes: 60, limit: 20 });
/** how many cards a press on Approve would run right now */
const approvable = async () => (await plans()).filter((plan) => plan.status === "pending" && plan.cardMessageId).length;

async function send(card: Message, plan: PlanRecord, fields: Parameters<World["discord"]["sendForm"]>[0]["fields"], member: GuildMember = w.members.mod) {
  const press = w.discord.sendForm({ member, message: card, customId: `knox:ai:em:${plan.id}`, fields });
  await sendEditForm(press.interaction as never, plan.id, w.client);
  return { press, said: press.seen().at(-1)?.content ?? null };
}
async function open(card: Message, plan: PlanRecord, member: GuildMember = w.members.mod) {
  const press = w.discord.pressButton({ member, message: card, customId: `knox:ai:edit:${plan.id}` });
  await openEditForm(press.interaction as never, plan.id, w.client);
  return press;
}
async function approve(card: Message, plan: PlanRecord) {
  const press = w.discord.pressButton({ member: w.members.mod, message: card, customId: `knox:ai:ok:${plan.id}` });
  await approvePlan(press.interaction as never, w.client, plan.id);
  return press.seen().at(-1)?.content ?? null;
}

// ───────────────────────────────────────────────────────────── the form

describe("the form", () => {
  it("lists every step ticked, written without mentions, and one line for words", async () => {
    const { member, mod } = w.members;
    const steps = [
      step(1, { summary: `time out <@${member.id}> in <#${w.channels.general.id}> until <t:1700000000:f>` }),
      step(2, { summary: `give <@&${w.roles.vip.id}> to <@${nextId()}> \\*now\\* ${"x".repeat(200)}`, targets: [] }),
    ];
    const { plan, card } = await waitingPlan(w, { steps });
    const press = await open(card, plan, mod);
    const form = press.form();
    expect(form).toMatchObject({ custom_id: `knox:ai:em:${plan.id}`, title: "Change this plan" });
    const [group, words] = form.components;
    expect(group).toMatchObject({ label: "Steps to run", component: { type: 22, custom_id: "steps0", required: false, min_values: 0 } });
    expect(group.component.options).toMatchObject([
      { value: "1", default: true, label: "1. time out @plainuser in #general until 2023-11-14 22:13 UTC" },
      { value: "2", default: true },
    ]);
    expect(group.component.options[1].label).toMatch(/^2\. give @VIP to @\d+ \*now\* x+…$/);
    expect(group.component.options[1].label).toHaveLength(100);
    expect(words).toMatchObject({ label: "Or say what to change (optional)", component: { custom_id: "words", required: false } });
  });

  it("takes 25 steps in groups of 10, 10 and 5", async () => {
    const { plan } = await waitingPlan(w, { steps: Array.from({ length: 25 }, (_, i) => step(i + 1)) });
    const form = editForm(plan, w.guild).toJSON() as unknown as { components: Array<{ label: string; component: { options?: unknown[] } }> };
    expect(form.components.map((c) => [c.label, c.component.options?.length])).toEqual([["Steps to run (1 to 10)", 10], ["Steps to run (11 to 20)", 10], ["Steps to run (21 to 25)", 5], ["Or say what to change (optional)", undefined]]);
  });

  it("opens for the asker alone, on the card itself, while it waits", async () => {
    const { plan, card } = await waitingPlan(w, { steps: three() });
    const refused = async (press: Awaited<ReturnType<typeof open>>) => {
      expect(press.steps).toEqual(["reply"]);
      expect(press.seen()).toMatchObject([{ alone: true }]);
      return press.seen()[0]!.content;
    };
    expect(await refused(await open(card, plan, w.members.mod2))).toBe(`Only <@${w.members.mod.id}> can change this.`);
    expect(await refused(await open(card, plan, w.members.owner))).toContain("Only <@");
    const elsewhere = await waitingPlan(w, { steps: three() });
    expect(await refused(await open(elsewhere.card, plan))).toContain("isn't that plan's own card");
    const single = await waitingPlan(w, { steps: [step(1)] });
    expect(await refused(await open(single.card, single.plan))).toContain("only one step");
    const undo = await waitingPlan(w, { steps: three().map((s) => ({ ...s, undoOf: s.step })) });
    expect(await refused(await open(undo.card, undo.plan))).toContain("takes back");
    const posted = await waitingPlan(w, { steps: three() }, { bound: false });
    expect(await refused(await open(posted.card, posted.plan))).toContain("still setting this card up");
    await store.plans.cancel(plan.id, w.guild.id, w.members.mod.id);
    expect(await refused(await open(card, plan))).toBe("This card has expired or already ran.");
    await vi.waitFor(async () => expect([await text(card), await buttonsOf(card.id)]).toEqual(["Cancelled.", []]));
    const old = await waitingPlan(w, { steps: three(), notAfter: new Date(Date.now() - 1_000) });
    expect(await refused(await open(old.card, old.plan))).toBe("This card has expired or already ran.");
    await vi.waitFor(async () => expect(await text(old.card)).toBe("Expired. Ask again."));
  });
});

// ───────────────────────────────────────────────────────────── only ticks

describe("taking steps out", () => {
  it("makes a new card of the steps that stay, copied as they were, and asks no Claude", async () => {
    const asked = w.home.addMessage(w.channels.general.id, { authorId: w.members.mod.id, content: "zaru, poke three things" });
    const file = { url: "https://cdn.discordapp.com/a.png", name: "a.png", contentType: "image/png", size: 1, authorId: w.members.mod.id, messageId: "1" };
    const { plan, card } = await waitingPlan(w, { steps: three(), instruction: "poke three things", attachments: [file], tainted: true, taintSources: ["messages in <#1>"] }, { replyTo: asked });
    const { press, said } = await send(card, plan, { ...ticks([1, 3]), words: "" });
    expect(ai.start).not.toHaveBeenCalled();
    expect(press.steps[0]).toBe("deferReply");
    expect(press.seen()).toMatchObject([{ alone: true }]);

    const next = await newest();
    expect(said).toBe(`The new card: ${next.card.url}`);
    expect(next.plan).toMatchObject({ turnId: plan.turnId, instruction: plan.instruction, tainted: true, taintSources: plan.taintSources, askedAt: plan.askedAt, attachments: [file], replyVisibility: "public", channelId: plan.channelId });
    // byte for byte, with new numbers only
    expect(JSON.stringify(next.plan.steps)).toBe(JSON.stringify([plan.steps[0], { ...plan.steps[2]!, step: 2 }]));
    expect(next.card.reference?.messageId).toBe(asked);
    expect([await statusOf(plan.id), await text(card), await buttonsOf(card.id)]).toEqual(["cancelled", "Replaced by the card below.", []]);
    expect(await approvable()).toBe(1);
    // a reply to it goes on from here
    expect(knownAnswer(next.card.id)).toMatchObject({ turnId: plan.turnId, userId: w.members.mod.id });
    expect(await approve(next.card, next.plan)).toBeNull();
    expect(poked.mock.calls).toEqual([["thing1"], ["thing3"]]);
  });

  it("lives exactly as long as the old card had left, whatever this PC's clock says", async () => {
    for (const minutes of [-10, 0, 10]) {
      resetSchedulerForTests();
      let ahead = minutes * 60_000;
      store = createMemoryStore({ now: () => Date.now() + ahead });
      setAgentRuntime({ registry: createRegistry([], { env: {} }), store });
      const { plan, card } = await waitingPlan(w, { steps: three(), ttlMinutes: 5 }, { store });
      ahead += 3 * 60_000;
      await send(card, plan, ticks([1, 2]));
      const next = (await newest()).plan;
      expect([minutes, next.id === plan.id, next.expiresAt]).toEqual([minutes, false, plan.expiresAt]);
      // and once the old one's time is over there is nothing to pass on
      ahead += 3 * 60_000;
      const { said } = await send((await newest()).card, next, ticks([1]));
      expect([minutes, said]).toEqual([minutes, "This card has expired or already ran."]);
    }
  });

  it("posts no card when the time runs out while the new one is stored", async () => {
    const { plan, card } = await waitingPlan(w, { steps: three() });
    const create = store.plans.create.bind(store.plans);
    vi.spyOn(store.plans, "create").mockImplementation((next) => create({ ...next, notAfter: new Date(Date.now() - 1) }));
    const posts = w.discord.postsIn(w.channels.general.id).length;
    expect((await send(card, plan, ticks([1]))).said).toBe("This card has expired or already ran.");
    expect([w.discord.postsIn(w.channels.general.id).length, await statusOf(plan.id)]).toEqual([posts, "pending"]);
  });

  it("nothing changed leaves the card; everything unticked cancels it", async () => {
    const { plan, card } = await waitingPlan(w, { steps: three() });
    expect((await send(card, plan, { ...ticks([1, 2, 3]), words: "  " })).said).toBe("Nothing changed. The card still waits.");
    expect(await statusOf(plan.id)).toBe("pending");
    expect((await send(card, plan, ticks([]))).said).toBe("Cancelled.");
    expect(await statusOf(plan.id)).toBe("cancelled");
    await vi.waitFor(async () => expect(await text(card)).toBe("Cancelled."));
  });

  it("knows only the step numbers of this plan", async () => {
    const { plan, card } = await waitingPlan(w, { steps: three() });
    await send(card, plan, { ...ticks([2, 4, 99, "x", "-1"]), ...ticks([11], 1) });
    expect((await newest()).plan.steps.map((s) => s.rawInput)).toEqual([plan.steps[1]!.rawInput]);
    // somebody else's form changes nothing
    const next = await newest();
    expect((await send(next.card, next.plan, ticks([]), w.members.mod2)).said).toContain("Only <@");
    expect(await statusOf(next.plan.id)).toBe("pending");
  });

  it("checks the asker's limits again, and tells only them", async () => {
    const { plan, card } = await waitingPlan(w, { steps: three().map((s) => ({ ...s, prepared: { ...s.prepared, velocity: [{ kind: "ban", count: 1 }] } })) as PlannedStep[] });
    await store.holds.add({ guildId: w.guild.id, userId: w.members.mod.id, reason: "too fast" });
    const { press, said } = await send(card, plan, ticks([1, 2]));
    expect(said).toContain("Your card still waits.");
    expect(press.seen()).toMatchObject([{ alone: true }]);
    expect((await plans()).map((one) => one.id)).toEqual([plan.id]);
    expect(await statusOf(plan.id)).toBe("pending");
  });

  it("shows a private request's own text in private before the new card counts", async () => {
    const note = fakeTool({ name: "fake_note", targetRule: "self_only" });
    setAgentRuntime({ registry: createRegistry([fakeTool(), note], { onInvalid: "throw", env: {} }), store });
    const steps = [step(1), { ...step(2, { text: "Call the dentist" }), tool: "fake_note" }, step(3)];
    const { plan, card } = await waitingPlan(w, { steps, replyVisibility: "private" });
    let shownFirst = false;
    const cancel = store.plans.cancel.bind(store.plans);
    vi.spyOn(store.plans, "cancel").mockImplementation(async (...args) => {
      shownFirst = JSON.stringify(w.rest.calls.at(-1)!.body).includes("Call the dentist");
      return cancel(...args);
    });
    const { press } = await send(card, plan, ticks([1, 2]));
    expect(shownFirst).toBe(true);
    expect(press.seen()).toMatchObject([{ alone: true }]);
    const next = await newest();
    expect(next.plan.replyVisibility).toBe("private");
    expect(await text(next.card)).not.toContain("dentist");

    // not shown: the old card stays, and the new one can't be approved
    vi.restoreAllMocks();
    w.rest.on("PATCH", /^\/webhooks\//, (c) => {
      if (JSON.stringify(c.body).includes("dentist")) throw discordError(50006);
      return { id: nextId(), channel_id: w.channels.general.id, author: { id: w.me.id, username: "ZARU", discriminator: "0", avatar: null }, content: "", timestamp: new Date().toISOString(), edited_timestamp: null, tts: false, mention_everyone: false, mentions: [], mention_roles: [], attachments: [], embeds: [], components: [], pinned: false, type: 0, flags: 64 };
    });
    await send(next.card, next.plan, ticks([2]));
    expect(await statusOf(next.plan.id)).toBe("pending");
    expect(await approvable()).toBe(1);
  });

  it("can be done again, and the new card can be changed like the first", async () => {
    const { plan, card } = await waitingPlan(w, { steps: three() });
    await send(card, plan, ticks([1, 2]));
    const second = await newest();
    await send(second.card, second.plan, ticks([2]));
    const third = await newest();
    expect(third.plan.steps.map((s) => s.rawInput)).toEqual([plan.steps[1]!.rawInput]);
    expect(await approvable()).toBe(1);
    expect([await text(card), await text(second.card)]).toEqual(["Replaced by the card below.", "Replaced by the card below."]);
  });
});

describe("answers to save that don't fit on the new card", () => {
  it("come as a file with it, so it can be approved like the old one", async () => {
    const answers = ["a", "b", "c"].map((c) => `${c} long answer `.repeat(140));
    const { plan, card } = await waitingPlan(w, { steps: answers.map((text, i) => ({ ...step(i + 1, { text }), tool: "knowledge" })) });
    const posted = vi.spyOn(w.channels.general, "send");
    await send(card, plan, { ...ticks([1, 3]), words: "" });
    const [file] = (posted.mock.calls[0]![0] as unknown as { files: Array<{ attachment: Buffer }> }).files;
    expect(file!.attachment.toString()).toContain(answers[0]);
    expect(file!.attachment.toString()).toContain(answers[2]);
    expect(file!.attachment.toString()).not.toContain(answers[1]);
    const next = await newest();
    expect(await buttonsOf(next.card.id)).toContain(`knox:ai:ok:${next.plan.id}`);
  });
});

describe("steps that need one that was taken out", () => {
  const makes = (n: number, kind: "channel" | "role", name: string, over: Partial<PlannedStep["prepared"]> = {}) => plannedStep(n, { creates: [{ kind, name }], summary: `create ${name}`, ...over });
  const needs = (n: number, kind: "channel" | "role", name: string, over: Partial<PlannedStep["prepared"]> = {}) => plannedStep(n, { targets: [pendingTarget(kind, name)], summary: `post in ${name}`, ...over });
  const left = (steps: PlannedStep[], ticked: number[]) => {
    const { kept, notes } = keepSteps(steps, new Set(ticked));
    return { kept: kept.map((s) => (s.rawInput as { id: string }).id), notes };
  };

  it("go too, and the card names them by what they do, because its own steps have new numbers", async () => {
    const steps = [makes(1, "channel", "Tournament Hall"), step(2), step(3), needs(4, "channel", "tournament-hall"), step(5), step(6)];
    const why = "Also left out: post in tournament-hall, because it needed: create Tournament Hall.";
    expect(left(steps, [2, 3, 4, 5, 6])).toEqual({ kept: ["thing2", "thing3", "thing5", "thing6"], notes: [why] });
    expect(left(steps, [1, 2, 4])).toEqual({ kept: ["thing1", "thing2", "thing4"], notes: [] });
    const { plan, card } = await waitingPlan(w, { steps });
    const { said } = await send(card, plan, ticks([2, 3, 4, 5, 6]));
    expect(said).toContain(why);
    const shown = await text((await newest()).card);
    expect(shown).toContain(why);
    expect(shown).toMatch(/1\. 🔶 poke thing2\n2\. 🔶 poke thing3\n3\. 🔶 poke thing5\n4\. 🔶 poke thing6/);
    expect(shown).not.toMatch(/left out:[^\n]*step \d/);
  });

  it("are counted on one line when they are many", async () => {
    const steps = [makes(1, "channel", "hall"), ...Array.from({ length: 23 }, (_, i) => needs(i + 2, "channel", "hall", { summary: `post number ${i + 1} ${"with a long text ".repeat(20)}` })), step(25)];
    const { notes } = keepSteps(steps, new Set(steps.slice(1).map((s) => s.step)));
    expect(notes).toEqual([expect.stringMatching(/^Also left out: 23 steps \(post number 1 .*; post number 2 .*; post number 3 .* and 20 more\), because they needed: create hall\.$/)]);
    const { plan, card } = await waitingPlan(w, { steps });
    const { said } = await send(card, plan, { ...ticks([2, 3, 4, 5, 6, 7, 8, 9, 10]), ...ticks([11, 12, 13, 14, 15, 16, 17, 18, 19, 20], 1), ...ticks([21, 22, 23, 24, 25], 2) });
    expect(said).toContain("23 steps");
    expect(await text((await newest()).card)).toContain("because they needed: create hall.");
  });

  it("are said to the asker in the room one message has", async () => {
    const pairs = Array.from({ length: 12 }, (_, i) => [makes(2 * i + 1, "channel", `room${i}`, { summary: `create ${"a big room ".repeat(20)}` }), needs(2 * i + 2, "channel", `room${i}`, { summary: `post ${"a long text ".repeat(20)}` })]).flat();
    const { plan, card } = await waitingPlan(w, { steps: [...pairs, step(25)] });
    const even = pairs.filter((s) => s.step % 2 === 0).map((s) => s.step);
    const { said } = await send(card, plan, { ...ticks(even.filter((n) => n <= 10)), ...ticks(even.filter((n) => n > 10 && n <= 20), 1), ...ticks([22, 24, 25], 2) });
    expect(said!.length).toBeLessThanOrEqual(2_000);
    expect(said).toContain("Also left out");
    expect((await newest()).plan.steps).toHaveLength(1);
  });

  it("in a chain, down to the last one", () => {
    const chain = [makes(1, "channel", "a"), needs(2, "channel", "a", { creates: [{ kind: "role", name: "b" }] }), needs(3, "role", "b", { creates: [{ kind: "channel", name: "c" }] }), needs(4, "channel", "c"), step(5)];
    expect(left(chain, [2, 3, 4, 5])).toEqual({ kept: ["thing5"], notes: ["Also left out: 3 steps (post in a; post in b; post in c), because they needed: create a."] });
    expect(left(chain, [1, 2, 3, 5]).notes).toEqual([]);
  });

  it("also when something of that name is there already: the step was about the new one", () => {
    expect(left([makes(1, "channel", "general"), needs(2, "channel", "general"), step(3)], [2, 3])).toEqual({ kept: ["thing3"], notes: ["Also left out: post in general, because it needed: create general."] });
    // a role of the same name is another thing
    expect(left([makes(1, "channel", "vip"), makes(2, "role", "vip"), needs(3, "role", "vip")], [2, 3])).toEqual({ kept: ["thing2", "thing3"], notes: [] });
  });

  it("leaves the old card when nothing would be left of the new one", async () => {
    const { plan, card } = await waitingPlan(w, { steps: [makes(1, "channel", "a"), needs(2, "channel", "a")] });
    expect((await send(card, plan, ticks([2]))).said).toContain("nothing changed");
    expect(await statusOf(plan.id)).toBe("pending");
  });
});

// ───────────────────────────────────────────────────────────── the order

describe("one card for another", () => {
  const next = (old: PlanRecord): NewPlan => {
    const { status: _s, cardChannelId: _c, cardMessageId: _m, decidedBy: _b, decidedAt: _d, results: _r, createdAt: _a, expiresAt, ...same } = old;
    return { ...same, id: `next${old.id}`, steps: [old.steps[0]!], ttlMinutes: 10, notAfter: expiresAt };
  };
  const swap = (old: PlanRecord, over: object = {}) => replaceCard({ guild: w.guild, channel: w.channels.general, store, old, next: next(old), ...over });

  it("the new plan can't be stored: the old card stays", async () => {
    const { plan, card } = await waitingPlan(w);
    vi.spyOn(store.plans, "create").mockRejectedValueOnce(new Error("down"));
    expect(await swap(plan)).toEqual({ ok: false, line: "I couldn't save the change. Your card still waits." });
    expect([await statusOf(plan.id), await approvable()]).toEqual(["pending", 1]);
    expect(await buttonsOf(card.id)).toContain(`knox:ai:ok:${plan.id}`);
  });

  it("its card can't be posted: the new plan is dropped, the old card stays", async () => {
    const { plan } = await waitingPlan(w);
    w.rest.fail("POST", /^\/channels\/\d+\/messages$/, 50013);
    expect(await swap(plan)).toMatchObject({ ok: false, line: expect.stringContaining("Your card still waits.") });
    expect([await statusOf(plan.id), await statusOf(`next${plan.id}`)]).toEqual(["pending", "cancelled"]);
  });

  it("the old card ran in the meantime, or the database doesn't answer: the change is dropped, and its card says so", async () => {
    for (const how of ["ran", "no answer"] as const) {
      const { plan, card } = await waitingPlan(w);
      if (how === "ran") await store.plans.claim({ id: plan.id, guildId: w.guild.id, userId: w.members.mod.id, cardMessageId: card.id });
      else vi.spyOn(store.plans, "cancel").mockRejectedValueOnce(new Error("down"));
      expect(await swap(plan)).toEqual({ ok: false, line: "That card already ran or expired, so I dropped the change." });
      expect([how, await statusOf(`next${plan.id}`)]).toEqual([how, "cancelled"]);
      const [posted] = w.discord.postsIn(w.channels.general.id).slice(-1);
      expect(JSON.stringify(posted)).toContain(`next${plan.id}`);
      const [last] = [...(await w.channels.general.messages.fetch({ limit: 1 })).values()];
      expect([await text(last!), await buttonsOf(last!.id)]).toEqual(["That card already ran or expired, so I dropped the change.", []]);
    }
  });

  it("the new card can't be bound: neither counts, and both say so", async () => {
    const { plan, card } = await waitingPlan(w);
    const bind = vi.spyOn(store.plans, "setCard").mockRejectedValue(new Error("down"));
    expect(await swap(plan)).toEqual({ ok: false, line: "I couldn't save the new card; ask again." });
    expect(bind).toHaveBeenCalledTimes(2);
    expect([await statusOf(plan.id), await statusOf(`next${plan.id}`), await approvable()]).toEqual(["cancelled", "cancelled", 0]);
    const [last] = [...(await w.channels.general.messages.fetch({ limit: 1 })).values()];
    expect([await text(card), await text(last!)]).toEqual(["Cancelled.", "I couldn't save the new card; ask again."]);
  });

  it("the old message is gone, or can't be edited: the new card stands all the same", async () => {
    const { plan, card } = await waitingPlan(w);
    w.rest.fail("PATCH", new RegExp(`/messages/${card.id}$`), 10008);
    vi.spyOn(store.turns, "linkMessages").mockRejectedValueOnce(new Error("down"));
    expect(await swap(plan)).toMatchObject({ ok: true });
    expect([await statusOf(plan.id), await statusOf(`next${plan.id}`), await approvable()]).toEqual(["cancelled", "pending", 1]);
  });

  it("never has two cards that can be approved, wherever the bot stops", async () => {
    for (const stopAt of ["send", "cancel", "setCard"] as const) {
      const { plan } = await waitingPlan(w);
      const never = new Promise<never>(() => undefined);
      if (stopAt === "send") vi.spyOn(w.channels.general, "send").mockReturnValueOnce(never);
      else vi.spyOn(store.plans, stopAt).mockReturnValueOnce(never);
      void swap(plan);
      await new Promise((resolve) => setTimeout(resolve, 20));
      const mine = (await plans()).filter((one) => one.id.endsWith(plan.id) && one.status === "pending" && one.cardMessageId);
      expect([stopAt, mine.map((one) => one.id)]).toEqual([stopAt, stopAt === "setCard" ? [] : [plan.id]]);
      vi.restoreAllMocks();
    }
  });

  it("a press on the new card before it counts is told to wait, and runs nothing", async () => {
    const { plan, card } = await waitingPlan(w, { steps: three() });
    let early: string | null = null;
    const cancel = store.plans.cancel.bind(store.plans);
    vi.spyOn(store.plans, "cancel").mockImplementationOnce(async (...args) => {
      const [last] = [...(await w.channels.general.messages.fetch({ limit: 1 })).values()];
      const id = (await buttonsOf(last!.id)).find((one) => one.startsWith("knox:ai:ok:"))!.slice("knox:ai:ok:".length);
      const press = w.discord.pressButton({ member: w.members.mod, message: last!, customId: `knox:ai:ok:${id}` });
      await handleAgentButton(press.interaction, w.client);
      early = press.seen().at(-1)!.content;
      return cancel(...args);
    });
    await send(card, plan, ticks([1]));
    expect(early).toContain("still setting this card up");
    expect(poked).not.toHaveBeenCalled();
    expect(await approvable()).toBe(1);
  });

  it("Approve and a change at the same moment: one of them wins, in either order", async () => {
    for (const first of ["approve", "change"] as const) {
      poked.mockReset();
      const { plan, card } = await waitingPlan(w, { steps: three() });
      const run = { approve: () => approve(card, plan), change: () => send(card, plan, ticks([1, 2])).then(({ said }) => said) };
      const [a, b] = first === "approve" ? [run.approve(), run.change()] : [run.change(), run.approve()];
      await Promise.all([a, b]);
      const ran = poked.mock.calls.length;
      const waiting = (await plans()).filter((one) => one.turnId === plan.turnId && one.status === "pending");
      // three steps ran and no card is left, or none ran and the new card waits
      expect([first, ran, waiting.length]).toEqual(ran ? [first, 3, 0] : [first, 0, 1]);
      await Promise.all(waiting.map((one) => store.plans.cancel(one.id, w.guild.id, w.members.mod.id)));
    }
  });
});

// ───────────────────────────────────────────────────────────── words

describe("saying what to change", () => {
  const source = (): Continuation => ai.start.mock.calls[0]![0].source;

  it("works by a reply to a card that already took the place of another", async () => {
    const { plan, card } = await waitingPlan(w, { steps: three() });
    await send(card, plan, ticks([1, 3]));
    const next = await newest();
    const id = w.home.addMessage(w.channels.general.id, { authorId: w.members.mod.id, content: "only the first one" });
    const message = (await w.channels.general.messages.fetch(id)) as Message<true>;
    expect(await replyToCard({ client: w.client, store, plan: next.plan, card: next.card, message, words: "only the first one" })).toBe(true);
    expect(source()).toMatchObject({ from: message, editsPlan: next.plan.id, parentTurnId: plan.turnId, instruction: "do the thing / changed: only the first one", forceCard: true });
    // Claude gets the steps of the new card, not those of the first
    expect(source().earlier!.text).toContain("thing3");
    expect(source().earlier!.text).not.toContain("thing2");
    expect([await statusOf(plan.id), await statusOf(next.plan.id)]).toEqual(["cancelled", "pending"]);
  });

  it("starts a turn with the new words, and the old steps to go by", async () => {
    const [target, inText] = [w.members.member.id, nextId()];
    const asked = w.home.addMessage(w.channels.general.id, { authorId: w.members.mod.id, content: "zaru, poke them" });
    const steps = [plannedStep(1, { targets: [{ kind: "member", id: target, label: "x" }] }, { rawInput: { id: target, note: `see ${inText}` } }), step(2)];
    const { plan, card } = await waitingPlan(w, { steps, instruction: `poke <@${target}>`, taintSources: [] }, { replyTo: asked });
    await store.turns.start({ id: plan.turnId, guildId: w.guild.id, channelId: w.channels.general.id, userId: w.members.mod.id, mode: "agent", entry: "zaru_word", parentTurnId: null, question: "q" });
    await store.turns.finish(plan.turnId, w.guild.id, { status: "queued", answer: "", model: null, requests: 1, tools: [], webSearches: 0, costUsd: 0, tainted: false, sensitive: false, planId: plan.id, ms: 1 });
    const { press } = await send(card, plan, { ...ticks([1]), words: "make it 2 hours" });
    expect(ai.start).toHaveBeenCalledTimes(1);
    expect(ai.start.mock.calls[0]![0]).toMatchObject({ client: w.client, text: "make it 2 hours", entry: "reply", private: false, acknowledged: true });
    expect(press.steps[0]).toBe("deferReply");
    expect(press.interaction.ephemeral).toBe(false);
    const from = source();
    expect(from).toMatchObject({ kind: "continuation", from: press.interaction, original: { id: asked }, instruction: `poke <@${target}> / changed: make it 2 hours`, parentTurnId: plan.turnId, tainted: false, sensitive: false, forceCard: true, editsPlan: plan.id, askedAt: plan.askedAt });
    expect(from.seenIds).toEqual([target]);
    expect(from.facts.join("\n")).toContain(`the asker is changing the waiting card ${plan.id}`);
    expect(from.facts.join("\n")).toContain(`1. fake_poke on ${target}`);
    expect(from.facts.join("\n")).not.toContain(inText);
    expect(from.facts).toContain("the asker took these steps out: 2");
    expect(from.earlier!.text).toContain(`1. {"tool":"fake_poke","input":{"id":"${target}","note":"see ${inText}"}`);
    expect(from.earlier!.tainted).toBe(false);
    // the old card waits until the new one stands
    expect(await statusOf(plan.id)).toBe("pending");
  });

  it("stays private when the request was, and tainted when the card was", async () => {
    const { plan, card } = await waitingPlan(w, { steps: three(), replyVisibility: "private", tainted: true, taintSources: ["names people chose"] });
    const { press } = await send(card, plan, { ...ticks([1, 2, 3]), words: "not the last one" });
    expect(w.rest.calls.find((c) => c.route.includes("/callback"))!.body.data.flags & MessageFlags.Ephemeral).toBeTruthy();
    expect(press.interaction.ephemeral).toBe(true);
    // nobody can say what the old turn had read
    expect(source()).toMatchObject({ tainted: true, taintSources: ["names people chose"], sensitive: true, earlier: { tainted: true }, original: null });
  });

  it("only brings the message the card replies to when the asker wrote it", async () => {
    const theirs = w.home.addMessage(w.channels.general.id, { authorId: w.members.member.id, content: "hi" });
    const { plan, card } = await waitingPlan(w, { steps: three() }, { replyTo: theirs });
    await send(card, plan, { words: "x y z" });
    expect(source().original).toBeNull();
  });

  it("cancels on the words that say so, and says when the AI is off", async () => {
    const { plan, card } = await waitingPlan(w, { steps: three() });
    ai.start.mockResolvedValueOnce("legacy");
    expect((await send(card, plan, { ...ticks([1, 2, 3]), words: "make it 2" })).said).toContain("AI is off");
    ai.start.mockClear();
    expect((await send(card, plan, { ...ticks([1, 2, 3]), words: "cancel" })).said).toBe("Cancelled.");
    expect([ai.start.mock.calls.length, await statusOf(plan.id)]).toEqual([0, "cancelled"]);
    expect((await send(card, plan, { ...ticks([1, 2, 3]), words: "make it 2" })).said).toBe("This card has expired or already ran.");
  });

  it("knows what cancels a card, and that nothing else does", () => {
    for (const words of ["cancel", "Cancel it!", "stop", "never mind", "nevermind yaar", "nvm", "rehne do", "mat karo", "zaru cancel please", "ok cancel kar do", "cancel the card"]) expect([words, cancelsCard(words)]).toEqual([words, true]);
    for (const words of ["yes", "ok", "haan kar do", "cancel the second one", "stop the timeout after 1 hour", "don't cancel", "never mind the last step", "", POKE]) expect([words, cancelsCard(words)]).toEqual([words, false]);
  });
});
