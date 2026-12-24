import type { ButtonInteraction, GuildMember, Message } from "discord.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { moduleOffMessage } from "../../../permissions/resolve.js";
import { hands } from "../areas/hands.js";
import { createRegistry } from "../registry.js";
import { clearAgentRuntimeForTests, setAgentRuntime } from "../runtime.js";
import { createWorld, fakeTool, type World } from "../testing/fakes.js";
import { handleAgentButton, handleAgentPress, parseAgentButton } from "./buttons.js";
import { approvalCard, rowsOf, showButton, stopButton } from "./cards.js";
import { HOLD_EXPIRED, HOLD_GONE, HOLD_MS, holdAnswer, resetLeakGuardForTests } from "./leak-guard.js";
import { registerRunningPlan, registerRunningTurn, resetRunningForTests } from "./running.js";
import { resetSchedulerForTests } from "./scheduler.js";

let w: World;
let message: Message;
let ran: number;

beforeEach(async () => {
  w = createWorld();
  ran = 0;
  resetSchedulerForTests();
  resetRunningForTests();
  resetLeakGuardForTests();
  const tool = fakeTool({ execute: async () => (ran++, { ok: true, summary: "poked" }) });
  setAgentRuntime({ registry: createRegistry([tool], { env: {} }), store: w.store });
  message = await w.channels.general.send({ content: "x", components: rowsOf([showButton("turn1"), stopButton("t", "turn1")]) });
  w.rest.clear();
});
afterEach(() => {
  vi.useRealTimers();
  resetSchedulerForTests();
  clearAgentRuntimeForTests();
});

type Said = { how: "reply" | "followUp" | "update"; body: any };
async function press(member: GuildMember, customId: string, over: Record<string, unknown> = {}): Promise<Said[]> {
  const said: Said[] = [];
  const answer = (how: Said["how"]) => async (body: any) => {
    said.push({ how, body });
    i.replied = true;
  };
  const i: any = {
    customId,
    user: member.user,
    member,
    guild: w.guild,
    guildId: w.guild.id,
    channel: w.channels.general,
    channelId: w.channels.general.id,
    message,
    client: w.client,
    deferred: false,
    replied: false,
    inCachedGuild: () => i.guild !== null,
    deferUpdate: async () => void (i.deferred = true),
    deferReply: async () => void (i.deferred = true),
    editReply: answer("reply"),
    reply: answer("reply"),
    followUp: answer("followUp"),
    update: answer("update"),
    ...over,
  };
  await handleAgentButton(i as ButtonInteraction, w.client);
  return said;
}
const texts = (said: Said[]) => said.map((s) => s.body.content);
const edits = () => w.rest.calls.filter((c) => c.method === "PATCH").map((c) => c.body);
const buttonIds = (body: any): string[] => body.components.flatMap((row: any) => row.components.map((c: any) => c.custom_id));

describe("button ids", () => {
  it("reads only its own, in their exact form", () => {
    expect(parseAgentButton("knox:ai:ok:k3f9a2m1qz")).toEqual({ kind: "ok", planId: "k3f9a2m1qz" });
    expect(parseAgentButton("knox:ai:undo:a:12")).toEqual({ kind: "undo", scope: { kind: "a", id: 12 } });
    expect(parseAgentButton("knox:ai:undo:t:turn1")).toEqual({ kind: "undo", scope: { kind: "t", id: "turn1" } });
    expect(parseAgentButton("knox:ai:stop:p:abc")).toEqual({ kind: "stop", what: "p", id: "abc" });
    expect(parseAgentButton("knox:ai:lift:7:123456789012345678")).toEqual({ kind: "lift", holdId: 7, guildId: "123456789012345678" });
    for (const id of ["knox:ticket:open", "knox:agent:yes", "knox:ai:", "knox:ai:ok:", "knox:ai:undo:a:x", "knox:ai:ok:a:b", "knox:ai:lift:1:2", "knox:ai:drop:1"]) expect(parseAgentButton(id)).toBeNull();
  });
});

describe("an area's button, menu or form", () => {
  const run = vi.fn(async (..._given: unknown[]) => undefined);
  const own = hands.presses;
  beforeEach(() => {
    run.mockReset();
    hands.presses = { zz: { run }, zy: { run, always: true } };
  });
  afterEach(() => void (hands.presses = own));
  const by = (customId: string) => ({ member: w.members.member, channel: w.channels.general, customId });

  it("goes to the area that claimed its word", async () => {
    expect(await press(w.members.member, "knox:ai:zz:1:two")).toEqual([]);
    expect(run.mock.calls[0]).toMatchObject([{ customId: "knox:ai:zz:1:two" }, ["1", "two"], w.client]);
    const menu = w.discord.pickFromMenu({ ...by("knox:ai:zz:m"), values: ["a"] });
    await handleAgentPress(menu.interaction, w.client);
    expect(run).toHaveBeenLastCalledWith(menu.interaction, ["m"], w.client);
    const form = w.discord.sendForm({ ...by("knox:ai:zz:f"), fields: { words: "x" } });
    await handleAgentPress(form.interaction, w.client);
    expect(run).toHaveBeenLastCalledWith(form.interaction, ["f"], w.client);
  });

  it("is checked like the core's own: in a server, with the Admin module on, and by a word somebody knows", async () => {
    expect(texts(await press(w.members.member, "knox:ai:zz:1", { guild: null, guildId: null }))).toEqual(["This button only works in the server it was posted in."]);
    expect(texts(await press(w.members.member, "knox:ai:nobody:1"))).toEqual([HOLD_GONE]);
    w.settings.moduleFlags.admin = false;
    expect(texts(await press(w.members.member, "knox:ai:zz:1"))).toEqual([moduleOffMessage(w.settings, "admin")]);
    expect(run).not.toHaveBeenCalled();
    await press(w.members.member, "knox:ai:zy:1");
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("answers when something breaks", async () => {
    run.mockRejectedValue(new Error("broken"));
    const menu = w.discord.pickFromMenu({ ...by("knox:ai:zz:m"), values: ["a"] });
    await handleAgentPress(menu.interaction, w.client);
    expect(menu.seen()).toMatchObject([{ content: "Something went wrong on my side. Try again in a moment.", alone: true }]);
  });
});

/** a one-step plan of the mod, with its card posted */
async function plan(ttlMinutes = 10) {
  const made = await w.store.plans.create({
    id: "k3f9a2m1qz",
    guildId: w.guild.id,
    channelId: w.channels.general.id,
    requesterId: w.members.mod.id,
    turnId: "turn1",
    instruction: "x",
    steps: [{ step: 1, tool: "fake_poke", rawInput: { id: "a" }, prepared: { input: { id: "a" }, summary: "poke a", risk: "low", targets: [{ kind: "zaru_row", id: "a", label: "a" }] }, why: "forced" }],
    tainted: false,
    taintSources: [],
    askedAt: Date.now(),
    attachments: [],
    replyVisibility: "public",
    ttlMinutes,
  });
  const view = approvalCard(made, {});
  message = await w.channels.general.send({ embeds: [view.embed], components: rowsOf(view.buttons) });
  await w.store.plans.setCard(made.id, w.guild.id, message.channelId, message.id);
  return made;
}

describe("Approve through the router", () => {
  it("runs for the requester only", async () => {
    const made = await plan();
    const refused = await press(w.members.admin, `knox:ai:ok:${made.id}`);
    expect(texts(refused)).toEqual([`Only <@${w.members.mod.id}> can approve this.`]);
    expect(refused[0]!.body.flags).toBe(64);
    expect(ran).toBe(0);
    await press(w.members.mod, `knox:ai:ok:${made.id}`);
    expect(ran).toBe(1);
  });

  it("does nothing from another server", async () => {
    const made = await plan();
    await press(w.members.mod, `knox:ai:ok:${made.id}`, { guild: w.away.guild, guildId: w.away.guild.id });
    expect(ran).toBe(0);
    expect((await w.store.plans.get(w.guild.id, made.id))?.status).toBe("pending");
  });

  it("says an expired card expired", async () => {
    const made = await plan(-1);
    expect(texts(await press(w.members.mod, `knox:ai:ok:${made.id}`))).toEqual(["This card has expired or already ran."]);
    await vi.waitFor(() => expect(edits().at(-1)?.components).toEqual([]));
  });

  it("does nothing while the AI is off", async () => {
    const made = await plan();
    clearAgentRuntimeForTests();
    expect(texts(await press(w.members.mod, `knox:ai:ok:${made.id}`))[0]).toMatch(/AI is off/);
    expect(ran).toBe(0);
  });

  it("answers when something breaks", async () => {
    const made = await plan();
    vi.spyOn(w.store.plans, "claim").mockRejectedValue(new Error("no database"));
    expect(texts(await press(w.members.mod, `knox:ai:ok:${made.id}`))).toEqual(["Something went wrong on my side. Try again in a moment."]);
  });
});

describe("with AI_AGENT=members", () => {
  const NO = /does no staff work right now/;
  const own = fakeTool({ name: "own_note", targetRule: "self_only", execute: async () => (ran++, { ok: true, summary: "noted" }) });
  const staff = fakeTool({ execute: async () => (ran++, { ok: true, summary: "poked" }) });
  afterEach(() => vi.unstubAllEnvs());
  /** what a press on Approve says when the plan has these steps; the card was made before the switch */
  const approve = async (...steps: Array<{ tool: string; undoOf?: number }>): Promise<Said[]> => {
    setAgentRuntime({ registry: createRegistry([own, staff], { env: {} }), store: w.store });
    const made = await plan();
    const list = steps.map((step, i) => ({ ...made.steps[0]!, step: i + 1, ...step }));
    vi.spyOn(w.store.plans, "get").mockResolvedValue({ ...made, steps: list });
    vi.stubEnv("AI_AGENT", "members");
    return press(w.members.mod, `knox:ai:ok:${made.id}`);
  };

  it("approves no staff work any more, and the card can still be cancelled", async () => {
    expect(texts(await approve({ tool: "own_note" }, { tool: "fake_poke" }))).toEqual([expect.stringMatching(NO)]);
    expect(ran).toBe(0);
    vi.mocked(w.store.plans.get).mockRestore();
    expect(await w.store.plans.get(w.guild.id, "k3f9a2m1qz")).toMatchObject({ status: "pending" });
    await press(w.members.mod, "knox:ai:no:k3f9a2m1qz");
    expect(await w.store.plans.get(w.guild.id, "k3f9a2m1qz")).toMatchObject({ status: "cancelled" });
  });

  it("still takes changes back and sets a member's own things", async () => {
    for (const steps of [[{ tool: "fake_poke", undoOf: 7 }], [{ tool: "own_note" }]]) {
      const said = await approve(...steps);
      expect(texts(said).join(" ")).not.toMatch(NO);
      vi.mocked(w.store.plans.get).mockRestore();
      expect((await w.store.plans.get(w.guild.id, "k3f9a2m1qz"))!.status).not.toBe("pending");
      w = createWorld();
    }
  });
});

describe("with the Admin module switched off", () => {
  const OFF = "The admin module is off in this server.";

  it("runs nothing from Approve, and the card stays as it was", async () => {
    const made = await plan();
    w.settings.moduleFlags.admin = false;
    expect(texts(await press(w.members.mod, `knox:ai:ok:${made.id}`))).toEqual([OFF]);
    expect(ran).toBe(0);
    expect((await w.store.plans.get(w.guild.id, made.id))?.status).toBe("pending");
    w.settings.moduleFlags.admin = true;
    await press(w.members.mod, `knox:ai:ok:${made.id}`);
    expect(ran).toBe(1);
  });

  it("undoes nothing", async () => {
    w.settings.moduleFlags.admin = false;
    const recent = vi.spyOn(w.store.actions, "recent");
    for (const id of ["knox:ai:undo:t:turn1", "knox:ai:undo:p:k3f9a2m1qz", "knox:ai:undo:a:1"]) expect(texts(await press(w.members.mod, id))).toEqual([OFF]);
    expect(recent).not.toHaveBeenCalled();
  });

  it("still cancels, stops and lifts", async () => {
    const made = await plan();
    w.settings.moduleFlags.admin = false;
    await press(w.members.mod, `knox:ai:no:${made.id}`);
    expect((await w.store.plans.get(w.guild.id, made.id))?.status).toBe("cancelled");
    const controller = new AbortController();
    registerRunningTurn("turn1", w.members.mod.id, controller);
    await press(w.members.mod, "knox:ai:stop:t:turn1");
    expect(controller.signal.aborted).toBe(true);
    const hold = await w.store.holds.add({ guildId: w.guild.id, userId: w.members.mod.id, reason: "too many bans" });
    await press(w.members.owner, `knox:ai:lift:${hold.id}`);
    expect(await w.store.holds.active(w.guild.id, w.members.mod.id)).toBeNull();
  });
});

describe("Stop", () => {
  it("stops a turn for its asker only", async () => {
    const controller = new AbortController();
    const ended = registerRunningTurn("turn1", w.members.mod.id, controller);
    expect(texts(await press(w.members.admin, "knox:ai:stop:t:turn1"))).toEqual([`Only <@${w.members.mod.id}> can stop this.`]);
    expect(controller.signal.aborted).toBe(false);
    expect(texts(await press(w.members.mod, "knox:ai:stop:t:turn1"))[0]).toMatch(/^Stopping/);
    expect(controller.signal.aborted).toBe(true);
    ended();
    expect(texts(await press(w.members.mod, "knox:ai:stop:t:turn1"))).toEqual(["That already finished."]);
  });

  it("stops a plan for its requester or someone of strictly higher rank, in its own server", async () => {
    const controller = new AbortController();
    registerRunningPlan("p1", { guildId: w.guild.id, requesterId: w.members.mod.id, controller });
    expect(texts(await press(w.members.mod2, "knox:ai:stop:p:p1"))[0]).toMatch(/or someone of higher rank/);
    expect(texts(await press(w.members.member, "knox:ai:stop:p:p1"))[0]).toMatch(/or someone of higher rank/);
    expect(texts(await press(w.members.mod, "knox:ai:stop:p:p1", { guild: w.away.guild, guildId: w.away.guild.id }))).toEqual([HOLD_GONE]);
    expect(controller.signal.aborted).toBe(false);
    await press(w.members.admin, "knox:ai:stop:p:p1");
    expect(controller.signal.reason).toBe(`stopped by ${w.members.admin.id}`);
  });

  it("says so when the turn ran before a restart, and takes the button away", async () => {
    expect(texts(await press(w.members.mod, "knox:ai:stop:t:turn1"))).toEqual([HOLD_GONE]);
    await vi.waitFor(() => expect(buttonIds(edits().at(-1))).toEqual(["knox:ai:show:turn1"]));
  });
});

describe("Show me", () => {
  it("opens for the asker only, privately", async () => {
    holdAnswer({ turnId: "turn1", guildId: w.guild.id, askerId: w.members.mod.id, pages: ["secret one", "secret two"], attachment: "the rest" });
    const refused = await press(w.members.admin, "knox:ai:show:turn1");
    expect(texts(refused)).toEqual([`Only <@${w.members.mod.id}> can open this.`]);
    const shown = await press(w.members.mod, "knox:ai:show:turn1");
    expect(texts(shown)).toEqual(["secret one", "secret two"]);
    for (const { body } of shown) expect(body).toMatchObject({ flags: 64, allowedMentions: { parse: [] } });
    expect(shown[1]!.body.files).toHaveLength(1);
    expect(w.rest.writes()).toEqual([]);
  });

  it("is gone after half an hour, and after a restart", async () => {
    holdAnswer({ turnId: "turn1", guildId: w.guild.id, askerId: w.members.mod.id, pages: ["secret"], attachment: null }, Date.now() - HOLD_MS - 1);
    expect(texts(await press(w.members.mod, "knox:ai:show:turn1"))).toEqual([HOLD_EXPIRED]);
    resetLeakGuardForTests();
    expect(texts(await press(w.members.mod, "knox:ai:show:turn1"))).toEqual([HOLD_GONE]);
  });
});

describe("Lift", () => {
  const held = () => w.store.holds.add({ guildId: w.guild.id, userId: w.members.mod.id, reason: "too many bans" });

  it("works for the server owner only", async () => {
    const hold = await held();
    for (const who of [w.members.boss, w.members.admin, w.members.mod]) expect(texts(await press(who, `knox:ai:lift:${hold.id}`))).toEqual(["Only the server owner can lift this."]);
    expect(await w.store.holds.active(w.guild.id, w.members.mod.id)).not.toBeNull();
    const [said] = await press(w.members.owner, `knox:ai:lift:${hold.id}`);
    expect(said).toMatchObject({ how: "reply", body: { content: `x\nLifted by <@${w.members.owner.id}>`, components: [] } });
    expect(await w.store.holds.active(w.guild.id, w.members.mod.id)).toBeNull();
    expect(texts(await press(w.members.owner, `knox:ai:lift:${hold.id}`))[0]).toMatch(/lifted already/);
  });

  it("answers Discord before it does the work", async () => {
    const hold = await held();
    const order: string[] = [];
    const lift = w.store.holds.lift.bind(w.store.holds);
    vi.spyOn(w.store.holds, "lift").mockImplementation(async (...args) => (order.push("lift"), lift(...args)));
    await press(w.members.owner, `knox:ai:lift:${hold.id}`, { deferUpdate: async () => void order.push("answered") });
    expect(order).toEqual(["answered", "lift"]);
    const controller = new AbortController();
    registerRunningPlan("p1", { guildId: w.guild.id, requesterId: w.members.mod.id, controller });
    let asked = -1;
    w.rest.clear();
    await press(w.members.admin, "knox:ai:stop:p:p1", { deferUpdate: async () => void (asked = w.rest.calls.length) });
    expect([asked, controller.signal.aborted]).toEqual([0, true]);
  });

  it("works from the owner's DM, for that server only", async () => {
    const hold = await held();
    const dm = { guild: null, guildId: null };
    expect(texts(await press(w.members.owner, `knox:ai:lift:${hold.id}`, dm))[0]).toMatch(/only works in the server/);
    expect(texts(await press(w.members.owner, `knox:ai:lift:${hold.id}:${w.away.guild.id}`, dm))).toEqual(["Only the server owner can lift this."]);
    await press(w.members.owner, `knox:ai:lift:${hold.id}:${w.guild.id}`, dm);
    expect(await w.store.holds.active(w.guild.id, w.members.mod.id)).toBeNull();
  });

  it("goes by the server of the press, whatever the button names", async () => {
    const hold = await held();
    const owner = w.away.guild.members.cache.get(w.away.guild.ownerId)!;
    await press(owner, `knox:ai:lift:${hold.id}:${w.guild.id}`, { guild: w.away.guild, guildId: w.away.guild.id });
    expect(await w.store.holds.active(w.guild.id, w.members.mod.id)).not.toBeNull();
  });

  it("keeps every other button out of DMs", async () => {
    expect(texts(await press(w.members.mod, "knox:ai:undo:t:turn1", { guild: null, guildId: null }))[0]).toMatch(/only works in the server/);
  });
});
