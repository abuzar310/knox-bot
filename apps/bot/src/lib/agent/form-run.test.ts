// A form runs one tool with the same checks, records and Undo as a turn, for whoever sent it.
import type { GuildMember } from "discord.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runToolFor, type FormRun } from "./form-run.js";
import { stepEffect } from "./policy.js";
import { createRegistry } from "./registry.js";
import { clearAgentRuntimeForTests, setAgentRuntime } from "./runtime.js";
import { createWorld, fakeTool, type World } from "./testing/fakes.js";
import type { AnyAgentTool, Prepared, ToolContext } from "./types.js";

let w: World;
let tool: AnyAgentTool;
const execute = vi.fn(async (_prepared: Prepared, _ctx: ToolContext) => ({ ok: true, summary: "Poked it.", undo: { tool: "fake_poke", data: {}, summary: "unpoke", fidelity: "full" as const } }));
const setUp = (over: Partial<AnyAgentTool> = {}) => {
  tool = fakeTool({ execute, prepareUndo: async () => ({}) as never, undo: async () => ({}) as never, ...over });
  setAgentRuntime({ registry: createRegistry([tool]), store: w.store });
};
beforeEach(() => {
  vi.stubEnv("AI_AGENT", "");
  vi.stubEnv("ANTHROPIC_API_KEY", "test");
  w = createWorld();
  execute.mockClear();
  setUp();
});
afterEach(() => {
  vi.unstubAllEnvs();
  clearAgentRuntimeForTests();
});

const send = (over: Partial<FormRun> = {}, who: GuildMember = w.members.mod) => runToolFor({ client: w.client, guild: w.guild, channel: w.channels.general, presserId: who.id, tool: "fake_poke", input: { id: "a" }, origin: "own", instruction: "a form", ...over });
const ledger = () => w.store.actions.recent(w.guild.id, { limit: 10 });

describe("runToolFor", () => {
  it("runs a small step at once, with its ledger row, its Undo and a line in the mod log", async () => {
    const result = await send();
    expect(result).toMatchObject({ state: "done", executed: { ok: true, undoable: true, line: "✅ Poked it." } });
    expect(await ledger()).toMatchObject([{ tool: "fake_poke", status: "done", requesterId: w.members.mod.id, undoState: "available", planId: null }]);
    expect(JSON.stringify(w.discord.postsIn(w.channels.log.id))).toContain("Poked it.");
    expect(execute.mock.calls[0]![1]).toMatchObject({ replyVisibility: "private" });
  });

  it("shows a bigger one first and runs it on the second press, once", async () => {
    setUp({ prepare: async () => ({ input: { id: "a" }, summary: "poke a", risk: "confirm", targets: [], text: "the exact text", effect: stepEffect({}) }) });
    const result = await send();
    if (result.state !== "waits") throw new Error(result.state);
    expect(result.prepared.text).toBe("the exact text");
    expect(execute).not.toHaveBeenCalled();
    expect(await ledger()).toEqual([]);
    expect(await result.run()).toMatchObject({ state: "done", executed: { ok: true } });
    expect(await result.run()).toEqual({ state: "refused", line: "That already ran." });
    expect(execute).toHaveBeenCalledOnce();
  });

  it("counts words that began as somebody else's like a turn that read them", async () => {
    const seen: boolean[] = [];
    setUp({ prepare: async (_input, ctx: ToolContext) => (seen.push(ctx.tainted()), { input: { id: "a" }, summary: "poke a", risk: "low", targets: [], effect: stepEffect({}) }) });
    const result = await send({ origin: "others" });
    expect(result.state).toBe("waits");
    await send();
    expect(seen[0]).toBe(true);
    expect(seen.at(-1)).toBe(false);
    // @ts-expect-error whose words they were has to be said
    const without: FormRun = { client: w.client, guild: w.guild, channel: w.channels.general, presserId: "1", tool: "x", input: {}, instruction: "" };
    expect(without).toBeTruthy();
  });

  it("reads the rights again at the second press", async () => {
    const result = await send({ origin: "others" });
    if (result.state !== "waits") throw new Error(result.state);
    w.home.setRoles(w.members.mod.id, []);
    const late = await result.run();
    expect(late.state === "done" && late.executed.ok).toBe(false);
    expect(execute).not.toHaveBeenCalled();
    expect(await ledger()).toMatchObject([{ status: "refused" }]);
  });

  it("refuses like a turn does, and says why", async () => {
    expect(await send({}, w.members.member)).toMatchObject({ state: "refused" });
    expect(await send({ input: { nope: 1 } })).toMatchObject({ state: "refused", line: expect.stringContaining("isn't valid") });
    expect(await send({ tool: "nothing" })).toEqual({ state: "refused", line: "ZARU's AI is off right now." });
    w.settings.moduleFlags.admin = false;
    expect(await send()).toMatchObject({ state: "refused" });
    w.settings.moduleFlags.admin = true;
    clearAgentRuntimeForTests();
    expect(await send()).toEqual({ state: "refused", line: "ZARU's AI is off right now." });
    expect(execute).not.toHaveBeenCalled();
  });

  it("runs while only the members' part of the AI is on", async () => {
    vi.stubEnv("AI_AGENT", "members");
    expect(await send()).toMatchObject({ state: "done", executed: { ok: true } });
  });

  it("hands the tool what it has to know before it prepares, at both presses", async () => {
    const bind = vi.fn();
    const result = await send({ origin: "others", bind });
    if (result.state !== "waits") throw new Error(result.state);
    await result.run();
    expect(bind).toHaveBeenCalledTimes(2);
  });
});
