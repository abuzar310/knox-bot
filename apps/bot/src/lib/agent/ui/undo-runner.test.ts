import type { ButtonInteraction, GuildMember, Message } from "discord.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetBatchStateForTests } from "../batch.js";
import { ToolRefusal } from "../errors.js";
import { stepEffect } from "../policy.js";
import { createRegistry, jsonRoundTripProblems, validateToolDefinition } from "../registry.js";
import { resetRestGuardForTests } from "../rest-guard.js";
import { clearAgentRuntimeForTests, setAgentRuntime } from "../runtime.js";
import { executeStep, prepareCall } from "../step.js";
import { contextFor, createWorld, fakeTool, type World } from "../testing/fakes.js";
import type { ActionRow, JsonValue, Prepared, RiskClass, VelocityCharge } from "../types.js";
import { requireNoNewerAction } from "../undo-kit.js";
import { doneBlock, resultCard, rowsOf } from "./cards.js";
import { approvePlan } from "./plan-runner.js";
import { resetSchedulerForTests } from "./scheduler.js";
import { pressUndo, type UndoScope } from "./undo-runner.js";
import { UNDO_TOOLS } from "./undo-tools.js";

let w: World;
/** the "server": what each thing is set to */
let state: Map<string, number>;
let undone: string[];
/** how risky it is to put a thing back, and what that counts as */
let risks: Record<string, RiskClass>;
let charge: VelocityCharge[];
/** what else the reverse of a thing says on a card */
let extras: Record<string, Partial<Prepared>>;
const [undoRecent] = UNDO_TOOLS;

type Change = { id: string; before: number; after: number };
const setTool = fakeTool({
  name: "fake_set",
  prepareUndo: async (data, ctx) => {
    const { id, before, after } = data as Change;
    if (state.get(id) !== after) throw new ToolRefusal("drift", `Changed since: ${id} is ${state.get(id)} now.`);
    // as the real tools do: a newer action on the same thing refuses the undo
    const row = (await ctx.store.actions.get(ctx.guild.id, ctx.undoOf!))!;
    await requireNoNewerAction(ctx, row, row.targetIds);
    const risk = risks[id] ?? "low";
    return { input: { id, before }, summary: `set ${id} back to ${before}`, risk, targets: row.targetIds.map((target) => ({ kind: "setting" as const, id: target, label: target })), effect: stepEffect(risk === "confirm" ? { punishes: true } : {}), velocity: charge, ...extras[id] };
  },
  undo: async (prepared) => {
    const { id, before } = prepared.input as { id: string; before: number };
    state.set(id, before);
    undone.push(id);
    return { ok: true, summary: `set ${id} back to ${before}` };
  },
});

beforeEach(() => {
  w = createWorld();
  state = new Map();
  undone = [];
  risks = {};
  charge = [];
  extras = {};
  resetRestGuardForTests();
  resetBatchStateForTests();
  resetSchedulerForTests();
  setAgentRuntime({ registry: createRegistry([setTool, ...UNDO_TOOLS], { env: {} }), store: w.store });
});
afterEach(() => {
  resetSchedulerForTests();
  clearAgentRuntimeForTests();
  vi.useRealTimers();
});

/** ZARU set something for someone, as the ledger has it */
async function did(id: string, over: { by?: GuildMember; step?: number; turnId?: string; planId?: string; undo?: boolean; ttlHours?: number; on?: GuildMember } = {}): Promise<ActionRow> {
  const before = state.get(id) ?? 0;
  const change: Change = { id, before, after: before + 1 };
  state.set(id, change.after);
  const actionId = await w.store.actions.record({
    guildId: w.guild.id,
    channelId: w.channels.general.id,
    turnId: over.turnId ?? "turn1",
    planId: over.planId ?? null,
    step: over.step ?? 1,
    tool: "fake_set",
    requesterId: (over.by ?? w.members.mod).id,
    approverId: null,
    input: { id },
    summary: `set ${id}`,
    risk: "low",
    status: "running",
    error: null,
    resultSummary: null,
    undo: null,
    auditReason: "x",
    targetIds: [over.on?.id ?? id],
    createdIds: [],
  });
  const undo = over.undo === false ? null : { tool: "fake_set", data: change as unknown as JsonValue, summary: `set ${id} back`, fidelity: "full" as const, ...(over.ttlHours === undefined ? {} : { ttlHours: over.ttlHours }) };
  await w.store.actions.finish(actionId, w.guild.id, { status: "done", error: null, resultSummary: "ok", undo, createdIds: [], snapshot: null });
  return (await w.store.actions.get(w.guild.id, actionId))!;
}
/** the answer that did it, with its Done block and Undo */
async function doneMessage(rows: ActionRow[]): Promise<Message> {
  const block = doneBlock(rows.map((r) => ({ step: r.step, tool: r.tool, summary: r.summary, ok: true, line: `✅ ${r.summary}`, actionId: r.id, undoable: true })), { turnId: "turn1" })!;
  const message = await w.channels.general.send({ embeds: [block.embed], components: rowsOf(block.buttons) });
  w.rest.clear();
  return message;
}
async function press(member: GuildMember, message: Message, scope: UndoScope): Promise<string> {
  const said: string[] = [];
  const i: any = {
    customId: `knox:ai:undo:${scope.kind}:${scope.id}`,
    user: member.user,
    member,
    guild: w.guild,
    guildId: w.guild.id,
    channel: message.channel,
    channelId: message.channelId,
    message,
    client: w.client,
    deferReply: async (body: any) => void expect(body.flags).toBe(64),
    editReply: async (body: any) => void said.push(body.content),
    reply: async (body: any) => void said.push(body.content),
  };
  await pressUndo(i as ButtonInteraction<"cached">, w.client, scope);
  return said.join("\n");
}
/** Approve on a card in #general, by its place among the cards there */
async function approve(member: GuildMember, body: any): Promise<string[]> {
  const planId = buttonIds(body)[0]!.split(":").at(-1)!;
  const plan = (await w.store.plans.get(w.guild.id, planId))!;
  const said: string[] = [];
  const answer = async (b: any) => void said.push(b.content);
  const i: any = { user: member.user, guild: w.guild, message: await w.channels.general.messages.fetch(plan.cardMessageId!), client: w.client, deferUpdate: async () => undefined, followUp: answer, reply: answer };
  await approvePlan(i, w.client, planId);
  return said;
}
const planOf = async (body: any) => (await w.store.plans.get(w.guild.id, buttonIds(body)[0]!.split(":").at(-1)!))!;
/** a call that was refused, as the ledger keeps it */
async function refusedCalls(n: number, by = w.members.mod): Promise<void> {
  for (let i = 0; i < n; i++) {
    await w.store.actions.record({ guildId: w.guild.id, channelId: w.channels.general.id, turnId: "turn1", planId: null, step: 1, tool: "fake_set", requesterId: by.id, approverId: null, input: {}, summary: `refused ${i}`, risk: "low", status: "refused", error: "no", resultSummary: null, undo: null, auditReason: "x", targetIds: [], createdIds: [] });
  }
}
const deletedCards = () => w.rest.calls.filter((c) => c.method === "DELETE" && /\/messages\/\d+$/.test(c.route));
const TURN: UndoScope = { kind: "t", id: "turn1" };
const edits = () => w.rest.calls.filter((c) => c.method === "PATCH").map((c) => c.body);
const cardsIn = () => w.discord.postsIn(w.channels.general.id);
const buttonIds = (body: any): string[] => body.components.flatMap((row: any) => row.components.map((c: any) => c.custom_id));

describe("the Undo button", () => {
  it("undoes a turn in reverse step order, marks its lines and logs once", async () => {
    const rows = [await did("a"), await did("b", { step: 2 })];
    const message = await doneMessage(rows);
    const said = await press(w.members.mod, message, TURN);
    expect(undone).toEqual(["b", "a"]);
    expect(said).toBe("↩️ Undone: set b back to 0; set a back to 0.");
    const by = `↩️ undone by <@${w.members.mod.id}>`;
    await vi.waitFor(() => expect(edits()).toHaveLength(1));
    expect(edits()[0].embeds[0].description).toBe(`1. ✅ set a · ${by}\n2. ✅ set b · ${by}`);
    expect(buttonIds(edits()[0])).toEqual([]);
    expect(await w.store.actions.get(w.guild.id, rows[0]!.id)).toMatchObject({ undoState: "done", undoneBy: w.members.mod.id });
    expect(w.discord.postsIn(w.channels.log.id)).toHaveLength(1);
  });

  it("puts back in turn what one turn changed twice", async () => {
    const rows = [await did("a"), await did("a", { step: 2 })];
    await press(w.members.mod, await doneMessage(rows), TURN);
    expect(state.get("a")).toBe(0);
  });

  it("refuses someone of equal rank, allows someone of higher rank", async () => {
    const message = await doneMessage([await did("a")]);
    expect(await press(w.members.mod2, message, TURN)).toBe(`Only <@${w.members.mod.id}>, or someone of higher rank, can undo that.`);
    expect(undone).toEqual([]);
    expect(await press(w.members.admin, message, TURN)).toMatch(/^↩️ Undone/);
    expect(undone).toEqual(["a"]);
  });

  it("refuses a member, and an action of another server", async () => {
    const row = await did("a");
    const message = await doneMessage([row]);
    expect(await press(w.members.member, message, TURN)).not.toMatch(/Undone/);
    const elsewhere = await w.store.actions.record({ ...row, guildId: w.away.guild.id, status: "done", undo: row.undo });
    expect(await press(w.members.admin, message, { kind: "a", id: elsewhere })).toBe("Undo has expired for this.");
    expect(undone).toEqual([]);
  });

  it("skips what someone changed since, and names it", async () => {
    const rows = [await did("a"), await did("b", { step: 2 })];
    state.set("b", 99);
    const said = await press(w.members.mod, await doneMessage(rows), TURN);
    expect(undone).toEqual(["a"]);
    expect(state.get("b")).toBe(99);
    expect(said).toContain("Undone: set a back to 0.");
    expect(said).toContain(`Skipped: set b (action #${rows[1]!.id}): Changed since: b is 99 now.`);
    // b can still be tried later
    await vi.waitFor(() => expect(buttonIds(edits().at(-1))).toEqual(["knox:ai:undo:t:turn1"]));
  });

  it("works once: a second press hears it was undone", async () => {
    const message = await doneMessage([await did("a")]);
    const said = await Promise.all([press(w.members.mod, message, TURN), press(w.members.mod, message, TURN)]);
    expect(undone).toEqual(["a"]);
    expect(said.filter((s) => s.includes("Undone"))).toHaveLength(1);
    expect(await press(w.members.mod, message, TURN)).toMatch(/already undone/);
  });

  it("says it expired after 24 hours and takes the button away", async () => {
    const message = await doneMessage([await did("a", { ttlHours: -1 })]);
    expect(await press(w.members.mod, message, TURN)).toBe("Undo has expired for this.");
    await vi.waitFor(() => expect(buttonIds(edits().at(-1))).toEqual([]));
    expect(undone).toEqual([]);
  });

  it("asks for a tap when undoing is itself risky, and Approve then undoes it", async () => {
    risks = { a: "confirm" };
    const row = await did("a", { planId: "oldplan" });
    // the plan's own card, whose line gets the mark
    const old = await w.store.plans.create({ id: "oldplan", guildId: w.guild.id, channelId: w.channels.general.id, requesterId: w.members.mod.id, turnId: "turn1", instruction: "x", steps: [{ step: 1, tool: "fake_set", rawInput: {}, prepared: { input: {}, summary: "set a", risk: "confirm", targets: [] }, why: "risk" }], tainted: false, taintSources: [], askedAt: 0, attachments: [], replyVisibility: "public", ttlMinutes: 10 });
    const view = resultCard(old, { title: "Done", results: [{ step: 1, ok: true, line: "✅ set a", actionId: row.id }], undoable: true });
    const message = await w.channels.general.send({ embeds: [view.embed], components: rowsOf(view.buttons) });
    await w.store.plans.setCard("oldplan", w.guild.id, message.channelId, message.id);
    w.rest.clear();

    const said = await press(w.members.admin, message, { kind: "p", id: "oldplan" });
    expect(undone).toEqual([]);
    expect(said).toMatch(/1 undo step needs an OK on a card/);
    const [card] = cardsIn();
    expect(card.embeds[0].description).toContain(`Acting as <@${w.members.admin.id}>`);
    expect(card.embeds[0].description).toContain(`1. ⛔ set a back to 0 · undoes action #${row.id}`);
    expect(card.allowed_mentions).toMatchObject({ parse: [] });

    expect(await planOf(card)).toMatchObject({ requesterId: w.members.admin.id, steps: [{ undoOf: row.id }] });
    await approve(w.members.admin, card);
    expect(undone).toEqual(["a"]);
    expect(await w.store.actions.get(w.guild.id, row.id)).toMatchObject({ undoState: "done", undoneBy: w.members.admin.id });
    await vi.waitFor(() => expect(edits().some((e) => e.embeds?.[0]?.description?.includes(`✅ set a · ↩️ undone by <@${w.members.admin.id}>`))).toBe(true));
  });

  it("keeps the order when a risky one is in between", async () => {
    risks = { b: "confirm" };
    const rows = [await did("a"), await did("b", { step: 2 }), await did("c", { step: 3 })];
    await press(w.members.mod, await doneMessage(rows), TURN);
    expect(undone).toEqual(["c"]);
    const steps = cardsIn()[0].embeds[0].description.match(/^\d\. .*$/gm);
    expect(steps).toEqual([`1. ⛔ set b back to 0 · undoes action #${rows[1]!.id}`, `2. 🔶 set a back to 0 · undoes action #${rows[0]!.id}`]);
  });

  describe("when the card can't be kept", () => {
    const CANT = "I can't keep an approval card right now; try again in a minute";
    /** c is undone at once, b and a wait for a card */
    async function pressed(): Promise<{ rows: ActionRow[]; said: string }> {
      risks = { b: "confirm" };
      const rows = [await did("a"), await did("b", { step: 2 }), await did("c", { step: 3 })];
      return { rows, said: await press(w.members.mod, await doneMessage(rows), TURN) };
    }
    const reportsAll = (rows: ActionRow[], said: string, why: string) => {
      expect(undone).toEqual(["c"]);
      expect(said).toContain("Undone: set c back to 0.");
      expect(said).toContain(`Skipped: ${why}: set b (action #${rows[1]!.id}), set a (action #${rows[0]!.id}).`);
      const [log] = w.discord.postsIn(w.channels.log.id);
      expect(JSON.stringify(log)).toContain("set c back to 0");
      expect(JSON.stringify(log)).toContain(why);
    };

    it("still reports and logs what ran when the plan can't be stored", async () => {
      vi.spyOn(w.store.plans, "create").mockRejectedValue(new Error("db down"));
      const cancel = vi.spyOn(w.store.plans, "cancel");
      const { rows, said } = await pressed();
      reportsAll(rows, said, CANT);
      expect(cardsIn()).toEqual([]);
      expect(cancel).not.toHaveBeenCalled();
      // they can still be undone later
      expect((await w.store.actions.get(w.guild.id, rows[0]!.id))!.undoState).toBe("available");
    });

    it("says so when the limits can't be checked after some ran", async () => {
      charge = [{ kind: "ban", established: 1, fresh: 0 }];
      const sum = w.store.velocity.sum.bind(w.store.velocity);
      vi.spyOn(w.store.velocity, "sum").mockImplementation(async (...args) => {
        if (undone.length) throw new Error("db down");
        return sum(...args);
      });
      const { rows, said } = await pressed();
      reportsAll(rows, said, "I can't check my safety limits right now, so I won't do that; try again in a minute");
      expect(cardsIn()).toEqual([]);
    });

    it("cancels the plan and takes the card away when its place can't be stored", async () => {
      const create = vi.spyOn(w.store.plans, "create");
      const setCard = vi.spyOn(w.store.plans, "setCard").mockRejectedValue(new Error("db down"));
      const { rows, said } = await pressed();
      reportsAll(rows, said, CANT);
      expect(setCard).toHaveBeenCalledTimes(2);
      expect((await w.store.plans.get(w.guild.id, create.mock.calls[0]![0].id))!.status).toBe("cancelled");
      expect(deletedCards()).toHaveLength(1);
    });

    it("takes the buttons away when Discord won't delete the card", async () => {
      vi.spyOn(w.store.plans, "setCard").mockRejectedValue(new Error("db down"));
      w.rest.fail("DELETE", /\/messages\/\d+$/, 50001);
      const { rows, said } = await pressed();
      reportsAll(rows, said, CANT);
      await vi.waitFor(() => expect(edits().some((e) => e.embeds[0].description === `${CANT}.` && e.components.length === 0)).toBe(true));
    });

    it("keeps the card when storing its place works the second time", async () => {
      vi.spyOn(w.store.plans, "setCard").mockRejectedValueOnce(new Error("connection reset"));
      const { said } = await pressed();
      expect(said).toMatch(/2 undo steps need an OK on a card/);
      expect((await planOf(cardsIn()[0])).cardMessageId).toEqual(expect.any(String));
      await approve(w.members.mod, cardsIn()[0]);
      expect(undone).toEqual(["c", "b", "a"]);
    });

    it("says so when the channel refuses the card", async () => {
      risks = { a: "confirm" };
      const row = await did("a");
      const message = await doneMessage([row]);
      w.rest.fail("POST", new RegExp(`/channels/${w.channels.general.id}/messages$`), 50013);
      expect(await press(w.members.mod, message, TURN)).toBe("I couldn't post its card in this channel");
    });
  });
});

describe("undo_recent", () => {
  const args = (over: Record<string, unknown> = {}) => ({ scope: "last", action_id: 0, requester: "", hours: 0, ...over });
  async function run(member: GuildMember, input: Record<string, unknown>, tainted = false) {
    const ctx = await contextFor(w, member, { tainted });
    const prepared = await prepareCall(undoRecent!, args(input), ctx);
    if (!prepared.ok) return { refused: prepared.error, prepared: null, step: null };
    expect(jsonRoundTripProblems(prepared.prepared)).toEqual([]);
    const step = await executeStep({ tool: undoRecent!, rawInput: prepared.rawInput, prepared: prepared.prepared, ctx, requesterId: member.id });
    return { refused: null, prepared: prepared.prepared, step };
  }

  it("is a valid tool", () => {
    expect(UNDO_TOOLS).toHaveLength(1);
    expect(validateToolDefinition(undoRecent!)).toEqual([]);
    expect(undoRecent).toMatchObject({ name: "undo_recent", minRank: "mod", risk: "low", strict: true, modes: ["agent"] });
    expect(undoRecent!.input.safeParse(args({ scope: "WINDOW", hours: 25 })).success).toBe(false);
    expect(undoRecent!.input.safeParse(args({ scope: "action" })).success).toBe(false);
  });

  it("last: the asker's own newest undoable action", async () => {
    await did("mine");
    await did("theirs", { by: w.members.admin });
    const { step } = await run(w.members.mod, {});
    expect(step!.executed.ok).toBe(true);
    expect(undone).toEqual(["mine"]);
    expect(step!.executed.line).toContain("Undone: set mine back to 0");
    expect((await run(w.members.mod, {})).refused).toMatch(/nothing left to undo/);
  });

  it("turn: the asker's last request, newest first", async () => {
    await did("old", { turnId: "turn0" });
    await did("a", { step: 1 });
    await did("b", { step: 2 });
    await run(w.members.mod, { scope: "turn" });
    expect(undone).toEqual(["b", "a"]);
  });

  it("action: by number, only on this server and only when allowed", async () => {
    const row = await did("a", { by: w.members.admin });
    expect((await run(w.members.mod, { scope: "action", action_id: row.id })).refused).toBe(`Only <@${w.members.admin.id}>, or someone of higher rank, can undo that.`);
    expect((await run(w.members.mod, { scope: "action", action_id: 999 })).refused).toMatch(/can't find action #999/);
    expect((await run(w.members.admin, { scope: "action", action_id: row.id })).step!.executed.ok).toBe(true);
  });

  it("joins the turn's card when undoing is risky", async () => {
    risks = { a: "confirm" };
    await did("a");
    const { prepared, step } = await run(w.members.mod, {});
    expect(prepared).toMatchObject({ risk: "confirm", summary: "undo: set a back to 0", effect: { punishes: true } });
    // an immediate run refuses a confirm step: it belongs on the card
    expect(step!.riskRose).toBe(true);
    expect(undone).toEqual([]);
  });

  it("window: one card with a mod's actions of the last hours, newest first, naming what stays", async () => {
    const rows = [await did("a"), await did("kick", { undo: false }), await did("b"), await did("c")];
    await did("other", { by: w.members.mod2 });
    state.set("b", 42);
    const { step } = await run(w.members.admin, { scope: "window", requester: `<@${w.members.mod.id}>`, hours: 6 });
    expect(step!.executed.ok).toBe(true);
    // nothing is undone before the tap
    expect(undone).toEqual([]);
    expect(cardsIn()).toHaveLength(1);
    const text: string = cardsIn()[0].embeds[0].description;
    expect(text.match(/^\d\. .*$/gm)).toEqual([`1. 🔶 set c back to 0 · undoes action #${rows[3]!.id}`, `2. 🔶 set a back to 0 · undoes action #${rows[0]!.id}`]);
    expect(text).toContain(`Left out: set b (action #${rows[2]!.id}): Changed since`);
    expect(text).toContain(`Left out: set kick (action #${rows[1]!.id}): it can't be undone`);
    expect(text).not.toContain("other");
    const plan = await w.store.plans.get(w.guild.id, buttonIds(cardsIn()[0])[0]!.split(":").at(-1)!);
    expect(plan).toMatchObject({ requesterId: w.members.admin.id, steps: [{ undoOf: rows[3]!.id }, { undoOf: rows[0]!.id }] });
  });

  it("window: a step on the requester themself doesn't stop the others, nor a later undo of it", async () => {
    await did("a");
    const onThem = await did("their role", { on: w.members.mod });
    await did("c");
    const { step } = await run(w.members.admin, { scope: "window", requester: `<@${w.members.mod.id}>`, hours: 6 });
    // no member id in this step's own record
    expect((await w.store.actions.get(w.guild.id, step!.executed.actionId!))!.targetIds).toEqual([`window:${w.members.mod.id}`]);
    await approve(w.members.admin, cardsIn()[0]);
    expect(undone).toEqual(["c", "their role", "a"]);
    expect((await planOf(cardsIn()[0])).status).toBe("done");

    // mod asks for a window of their own first, then undoes the one action on them
    const again = await did("another role", { on: w.members.mod });
    await run(w.members.mod, { scope: "window", hours: 6 });
    expect((await run(w.members.mod, { scope: "action", action_id: again.id })).step!.executed.ok).toBe(true);
    expect((await w.store.actions.get(w.guild.id, onThem.id))!.undoState).toBe("done");
  });

  it("window: finds an older action behind a hundred refused calls", async () => {
    const row = await did("a");
    await refusedCalls(100);
    const { refused, step } = await run(w.members.mod, { scope: "window", hours: 6 });
    expect(refused).toBeNull();
    expect(step!.executed.ok).toBe(true);
    const text: string = cardsIn()[0].embeds[0].description;
    expect(text).toContain(`1. 🔶 set a back to 0 · undoes action #${row.id}`);
    expect(text).toContain("I only looked at the newest 100 records for what can't be undone; there may be older ones.");
    expect(text).not.toContain("refused 1");
  });

  it("window: says there may be older ones when there are more than it looks at", async () => {
    for (let i = 0; i < 130; i++) await did(`x${i}`);
    const { step } = await run(w.members.mod, { scope: "window", hours: 6 });
    const text: string = cardsIn()[0].embeds[0].description;
    expect(text.match(/^\d+\. /gm)).toHaveLength(25);
    expect(text).toMatch(/Left out: one card holds 25 steps[^\n]* and \d+ more\n/);
    expect(text).toContain("There may be older ones; ask again after this card.");
    expect(text.length).toBeLessThanOrEqual(4_096);
    expect(step!.outcome!.summary).toContain("There may be older ones; ask again after this card.");
  });

  it("window: names the most common reasons and counts the rest", async () => {
    for (let i = 0; i < 9; i++) {
      await did(`x${i}`);
      state.set(`x${i}`, 50 + i);
    }
    await did("fine");
    await run(w.members.mod, { scope: "window", hours: 6 });
    const text: string = cardsIn()[0].embeds[0].description;
    expect(text.match(/^Left out: set x\d/gm)).toHaveLength(5);
    expect(text).toContain("Left out: 4 more, for other reasons");
  });

  it("window: refused for someone of equal rank", async () => {
    await did("a");
    expect((await run(w.members.mod2, { scope: "window", requester: `<@${w.members.mod.id}>`, hours: 6 })).refused).toMatch(/or someone of higher rank/);
    expect((await run(w.members.admin, { scope: "window", requester: `<@${w.members.mod2.id}>`, hours: 6 })).refused).toMatch(/asked for nothing in the last 6 hours/);
    expect(cardsIn()).toEqual([]);
  });

  it("window: at most 25 steps, and no more than the presser's own limits allow", async () => {
    for (let i = 0; i < 28; i++) await did(`x${i}`);
    await run(w.members.mod, { scope: "window", hours: 1 });
    let text: string = cardsIn()[0].embeds[0].description;
    expect(text.match(/^\d+\. /gm)).toHaveLength(25);
    expect(text).toContain("one card holds 25 steps");

    charge = [{ kind: "ban", established: 1, fresh: 0 }];
    w.rest.clear();
    await run(w.members.mod, { scope: "window", hours: 1 });
    text = cardsIn()[0].embeds[0].description;
    expect(text.match(/^\d+\. /gm)!.length).toBeLessThan(25);
    // one line per reason, with everything it left out
    expect(text).toMatch(/Left out: one card holds 25 steps[^\n]*: set x2 \(action #3\), set x1 \(action #2\), set x0 \(action #1\)/);
    expect(text).toMatch(/Left out: That plan has \d+ bans[^\n]*: set x23 \(action #24\), /);
    expect(text.match(/^Left out/gm)).toHaveLength(2);
  });

  describe("more than one step can show", () => {
    /** what a queued undo_recent step looks like once it is on the turn's card */
    const names = Array.from({ length: 15 }, (_, i) => `thing number ${i}`);

    it("turn: fifteen risky reverses get a card of their own, a step for each", async () => {
      const rows: ActionRow[] = [];
      for (const [i, name] of names.entries()) {
        risks[name] = "confirm";
        rows.push(await did(name, { step: i + 1 }));
      }
      const { prepared, step } = await run(w.members.mod, { scope: "turn" });
      expect(prepared).toMatchObject({ risk: "low", summary: "post one card for undoing 15 steps, newest first" });
      expect(step!.executed.ok).toBe(true);
      expect(undone).toEqual([]);
      const [card] = cardsIn();
      const newest = [...rows].reverse();
      expect(card.embeds[0].description.match(/^\d+\. .*$/gm)).toEqual(newest.map((row, i) => `${i + 1}. ⛔ ${row.summary} back to 0 · undoes action #${row.id}`));
      await approve(w.members.mod, card);
      expect(undone).toEqual([...names].reverse());
    });

    it("turn: the card names what it leaves out", async () => {
      for (const [i, name] of names.entries()) {
        risks[name] = "confirm";
        await did(name, { step: i + 1 });
      }
      state.set("thing number 3", 77);
      await run(w.members.mod, { scope: "turn" });
      const text: string = cardsIn()[0].embeds[0].description;
      expect(text.match(/^\d+\. /gm)).toHaveLength(14);
      expect(text).toContain("Left out: set thing number 3 (action #4): Changed since: thing number 3 is 77 now");
    });

    it("turn: a few risky ones that fit stay one step", async () => {
      risks = { a: "confirm" };
      await did("a");
      await did("b", { step: 2 });
      const { prepared } = await run(w.members.mod, { scope: "turn" });
      expect(prepared).toMatchObject({ risk: "confirm", summary: "undo: set b back to 0; set a back to 0" });
      expect(cardsIn()).toEqual([]);
    });

    it("turn: access lines that don't fit get a card of their own, with every one of them", async () => {
      const gains = (name: string) => Array.from({ length: 6 }, (_, i) => `<@&${name}${i}> gain View Channel`);
      risks = { a: "confirm", b: "confirm" };
      extras = { a: { effect: stepEffect({ grants: true, access: gains("1") }) }, b: { effect: stepEffect({ grants: true, access: gains("2") }) } };
      await did("a");
      await did("b", { step: 2 });
      await run(w.members.mod, { scope: "turn" });
      const text: string = cardsIn()[0].embeds[0].description;
      for (const line of [...gains("1"), ...gains("2")]) expect(text).toContain(line);
    });

    it("one reverse with twelve access lines shows seven and counts the rest, gains first", async () => {
      const lost = Array.from({ length: 4 }, (_, i) => `<@&${i}> lose View Channel`);
      const gained = Array.from({ length: 8 }, (_, i) => `<@&1${i}> gain View Channel`);
      risks = { a: "confirm" };
      extras = { a: { effect: stepEffect({ grants: true, access: [...lost, ...gained] }), text: "the old welcome" } };
      await did("a");
      const { prepared } = await run(w.members.mod, {});
      expect(prepared!.effect!.access).toEqual([...gained.slice(0, 7), "(and 5 more changes)"]);
      expect(prepared!.text).toBe("the old welcome");

      // a list the tool cut itself keeps its own count
      extras = { a: { effect: stepEffect({ grants: true, access: [...gained.slice(0, 7), "(and 9 more changes)"] }) } };
      expect((await run(w.members.mod, {})).prepared!.effect!.access).toEqual([...gained.slice(0, 7), "(and 9 more changes)"]);
    });

    it("runs on Approve when nothing changed, and refuses when the counted rest did", async () => {
      const gains = (n: number) => Array.from({ length: n }, (_, i) => `<@&1${i}> gain View Channel`);
      risks = { a: "confirm" };
      extras = { a: { effect: stepEffect({ grants: true, access: gains(12) }) } };
      await did("a");
      const ctx = await contextFor(w, w.members.mod);
      const made = await prepareCall(undoRecent!, args(), ctx);
      if (!made.ok) throw new Error(made.error);
      const go = () => executeStep({ tool: undoRecent!, rawInput: made.rawInput, prepared: made.prepared, ctx, requesterId: w.members.mod.id, queuedRisk: "confirm" });
      extras = { a: { effect: stepEffect({ grants: true, access: gains(13) }) } };
      expect((await go()).executed.line).toMatch(/more access than the card showed/);
      extras = { a: { effect: stepEffect({ grants: true, access: gains(12) }) } };
      expect((await go()).executed.ok).toBe(true);
      expect(undone).toEqual(["a"]);
    });

    it("counts the warnings and the steps left out that one step can't show", async () => {
      risks = { fine: "confirm" };
      extras = { fine: { warnings: Array.from({ length: 12 }, (_, i) => `warning ${i}`) } };
      await did("fine");
      for (let i = 0; i < 9; i++) {
        await did(`x${i}`, { step: i + 2 });
        state.set(`x${i}`, 50 + i);
      }
      const { prepared } = await run(w.members.mod, { scope: "turn" });
      const warnings = prepared!.warnings!;
      expect(warnings).toHaveLength(10);
      expect(warnings[3]).toBe("and 9 more warnings");
      expect(warnings.filter((line) => /^Not undone: set x\d/.test(line))).toHaveLength(5);
      expect(warnings.at(-1)).toBe("Not undone: 4 more, for other reasons");
    });

    it("runs a long turn of harmless ones at once, counts them on the line and still names what it skipped", async () => {
      for (const [i, name] of names.entries()) await did(name, { step: i + 1 });
      state.set("thing number 14", 77);
      const { prepared, step } = await run(w.members.mod, { scope: "turn" });
      expect(prepared!.risk).toBe("low");
      expect(prepared!.summary).toMatch(/^undo: set thing number 13 back to 0; .* and \d+ more$/);
      expect(undone).toHaveLength(14);
      expect(cardsIn()).toEqual([]);
      const line = step!.executed.line;
      expect(line).toMatch(/Undone: set thing number 13 back to 0; .* and \d+ more\. Skipped: set thing number 14 \(action #15\): Changed since: thing number 14 is 77 now\.$/);
      expect(line.length).toBeLessThanOrEqual(500);
      expect(prepared!.warnings).toEqual([expect.stringContaining("Not undone: set thing number 14")]);
    });

    it("shows every harmless one on a card of its own when the turn read others' text", async () => {
      for (const [i, name] of names.entries()) await did(name, { step: i + 1 });
      const { prepared } = await run(w.members.mod, { scope: "turn" }, true);
      expect(prepared!.summary).toBe("post one card for undoing 15 steps, newest first");
      expect((await planOf(cardsIn()[0])).tainted).toBe(true);
    });

    it("still refuses a turn whose undo switches off an alarm once it read others' text", async () => {
      extras = { "thing number 2": { effect: stepEffect({ alarm: true }) } };
      for (const [i, name] of names.entries()) await did(name, { step: i + 1 });
      expect((await run(w.members.mod, { scope: "turn" }, true)).refused).toMatch(/won't switch off logs or protections/);
      expect(cardsIn()).toEqual([]);
    });
  });

  it("binds the ids it showed, whatever happens before Approve", async () => {
    const row = await did("a");
    const ctx = await contextFor(w, w.members.mod);
    const prepared = await prepareCall(undoRecent!, args(), ctx);
    if (!prepared.ok) throw new Error(prepared.error);
    await did("later");
    await executeStep({ tool: undoRecent!, rawInput: prepared.rawInput, prepared: prepared.prepared, ctx, requesterId: w.members.mod.id });
    expect(undone).toEqual(["a"]);
    expect((await w.store.actions.get(w.guild.id, row.id))!.undoState).toBe("done");
  });
});
