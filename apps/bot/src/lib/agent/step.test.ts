import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { accessDiff } from "./access-diff.js";
import { resetBatchStateForTests, withRequesterLock, withTargetLock } from "./batch.js";
import { ToolRefusal } from "./errors.js";
import { contextConfig, requireMemberTarget } from "./gate.js";
import { riskForEffect, stepEffect } from "./policy.js";
import { createRegistry } from "./registry.js";
import { pendingTarget, resolveMember, resolveRole, targetOf } from "./resolve.js";
import { INVALID_TRIP, noteRestResponse, resetRestGuardForTests } from "./rest-guard.js";
import { clearAgentRuntimeForTests, setAgentRuntime } from "./runtime.js";
import { actionIdOf, contextBaseFor, createdRegistry, defaultRecheck, executeStep, makeToolContext, prepareCall, prepareUndoStep, recheckAndExecute } from "./step.js";
import { baseFor, bits, contextFor, createWorld, discordError, fakeTool, type World } from "./testing/fakes.js";
import { fieldUndo } from "./undo-kit.js";
import { RISK_ORDER, type ActionRow, type AnyAgentTool, type JsonValue, type NewPlan, type Prepared, type RiskClass, type StepEffect, type ToolContext } from "./types.js";

let w: World;
let ctx: ToolContext;

beforeEach(async () => {
  w = createWorld();
  ctx = await contextFor(w, w.members.mod);
  resetRestGuardForTests();
  resetBatchStateForTests();
});
afterEach(() => {
  resetRestGuardForTests();
  clearAgentRuntimeForTests();
  vi.restoreAllMocks();
});

const rows = (): Promise<ActionRow[]> => w.store.actions.recent(w.guild.id, { limit: 50 });

/** a tool whose one step does whatever the test says */
const tool = (step: Partial<Prepared>, over: Partial<AnyAgentTool> = {}): AnyAgentTool =>
  fakeTool({ prepare: async (input: { id: string }) => ({ input: { id: input.id }, summary: `poke ${input.id}`, risk: "low", targets: [{ kind: "zaru_row", id: input.id, label: input.id }], effect: stepEffect({}), ...step }), ...over });

async function prepared(t: AnyAgentTool, c: ToolContext = ctx, raw: JsonValue = { id: "a" }) {
  const result = await prepareCall(t, raw, c);
  if (!result.ok) throw new Error(result.error);
  return result;
}
/** prepares and runs one step the way an immediate write does */
async function runNow(t: AnyAgentTool, c: ToolContext = ctx, queuedRisk?: RiskClass, raw: JsonValue = { id: "a" }) {
  const p = await prepared(t, c, raw);
  return executeStep({ tool: t, rawInput: p.rawInput, prepared: p.prepared, ctx: c, requesterId: c.member.id, queuedRisk });
}

/** a ban as the members package will do it, for the paths that need real checks */
const banTool = (over: Partial<AnyAgentTool> = {}): AnyAgentTool =>
  fakeTool({
    name: "fake_ban",
    risk: "confirm",
    commands: ["ban"],
    askerPerms: ["BanMembers"],
    botPerms: ["BanMembers"],
    targetRule: "punish",
    prepare: async (input: { id: string }, c) => {
      const target = await resolveMember(c, input.id);
      requireMemberTarget(c, target, { rule: "punish", protectedApplies: true, botNeeds: "ban" });
      return { input: { id: target.id }, summary: `ban <@${target.id}>`, risk: "confirm", targets: [targetOf(target)], effect: stepEffect({ punishes: true }), velocity: [{ kind: "ban", established: 1, fresh: 0 }] };
    },
    execute: async (p, c) => {
      const id = (p.input as { id: string }).id;
      await c.guild.bans.create(id, { reason: c.auditReason });
      return { ok: true, summary: `banned <@${id}>`, undo: { tool: "fake_ban", data: { id }, summary: `unban <@${id}>`, fidelity: "partial" } };
    },
    prepareUndo: async (data) => {
      const { id } = data as { id: string };
      return { input: { id }, summary: `unban <@${id}>`, risk: "low", targets: [{ kind: "user", id, label: "x" }], effect: stepEffect({ lowers: true, restores: true }) };
    },
    undo: async (p, c) => {
      const id = (p.input as { id: string }).id;
      await c.guild.bans.remove(id, c.auditReason);
      return { ok: true, summary: `unbanned <@${id}>` };
    },
    ...over,
  });

describe("contexts", () => {
  it("keeps only the asker's own files", async () => {
    const file = (authorId: string) => ({ url: "https://cdn.test/x.png", name: "x.png", contentType: "image/png", size: 1, authorId, messageId: "1" });
    const base = await contextBaseFor({ client: w.client, guild: w.guild, channel: w.channels.general, member: w.members.mod, turnId: "t", instruction: "x", replyVisibility: "public", attachments: [file(w.members.mod.id), file(w.members.member.id)] });
    expect(base.attachments.map((a) => a.authorId)).toEqual([w.members.mod.id]);
    expect(base.asker).toMatchObject({ userId: w.members.mod.id, rank: "mod", mode: "agent" });
  });

  it("answers staff as anyone else where everyone only gets answers", async () => {
    const base = (member: typeof w.members.mod, mode: "answer" | "agent") =>
      contextBaseFor({ client: w.client, guild: w.guild, channel: w.channels.general, member, turnId: "t", instruction: "x", replyVisibility: "public", mode });
    expect((await base(w.members.mod, "answer")).asker).toMatchObject({ rank: "mod", mode: "answer" });
    // it takes away, and never adds
    expect((await base(w.members.mod, "agent")).asker.mode).toBe("agent");
    expect((await base(w.members.member, "agent")).asker.mode).toBe("answer");
  });

  it("takes rank and mode from the live member, not from the snapshot", async () => {
    const base = await baseFor(w, w.members.mod);
    w.home.setRoles(w.members.mod.id, []);
    const opts = { actorId: w.members.mod.id, planId: null, approverId: null, step: 1, created: createdRegistry(), signal: new AbortController().signal, taint: () => undefined, tainted: () => false, progress: () => undefined, store: w.store };
    const live = await makeToolContext(base, opts);
    expect(base.asker.rank).toBe("mod");
    expect(live).toMatchObject({ rank: "member", mode: "answer", seenIds: null, undoOf: null, degraded: false });
    expect(live.auditReason.startsWith(`ZARU AI · ${w.members.mod.id}`)).toBe(true);
    w.home.removeMember(w.members.mod.id);
    await expect(makeToolContext(base, opts)).rejects.toBeInstanceOf(ToolRefusal);
  });

  it("treats a /safety deny on zaru as no agent mode, except for the owner", async () => {
    w.home.override("zaru", "deny", { userId: w.members.mod.id });
    w.home.override("zaru", "deny", { userId: w.guild.ownerId });
    expect((await contextFor(w, w.members.mod)).mode).toBe("answer");
    expect((await contextFor(w, w.members.owner)).mode).toBe("agent");
  });

  it("remembers created names however they are typed", () => {
    const created = createdRegistry();
    created.set("channel", "#New Room", "pending");
    expect(created.get("channel", "new-room")).toBe("pending");
    created.set("channel", "new room", "1");
    expect(created.get("channel", "New_Room")).toBe("1");
    expect(created.get("role", "new room")).toBeUndefined();
  });
});

describe("prepareCall", () => {
  it("never returns a risk below the step's consequence", async () => {
    const effects: Partial<StepEffect>[] = [{ raises: true }, { grants: true }, { destroys: true }, { punishes: true }, { lowers: true }, { lowers: true, restores: true }, { alarm: true }, { fanout: 3 }, {}];
    for (const effect of effects) {
      const full = stepEffect(effect);
      const { risk, prepared: p } = await prepared(tool({ risk: "low", effect: full }));
      expect(RISK_ORDER[risk], JSON.stringify(effect)).toBeGreaterThanOrEqual(RISK_ORDER[riskForEffect(full)]);
      expect(p.risk).toBe(risk);
    }
    expect((await prepared(tool({}, { risk: "confirm" }))).risk).toBe("confirm");
  });

  it("counts the targets of a write that doesn't say what it does", async () => {
    const targets = ["1", "2"].map((id) => ({ kind: "zaru_row" as const, id, label: id }));
    expect((await prepared(tool({ effect: undefined, targets }))).risk).toBe("confirm");
    expect((await prepared(tool({ effect: undefined }))).risk).toBe("low");
    // a mass step that only gives a count
    expect((await prepared(tool({ effect: undefined, targets: [], count: 500 }))).risk).toBe("confirm");
  });

  it("takes a step's own count into account, whatever its effect says", async () => {
    expect((await prepared(tool({ count: 40 }))).risk).toBe("confirm");
    expect((await prepared(tool({ count: 1 }))).risk).toBe("low");
    // more of a tightening is still a tightening
    expect((await prepared(tool({ count: 40, effect: stepEffect({ raises: true }) }))).risk).toBe("low");
  });

  it("leaves a read a read", async () => {
    expect((await prepared(tool({ risk: "read", effect: undefined }, { risk: "read" }))).risk).toBe("read");
  });

  it("explains a malformed call and records nothing", async () => {
    const result = await prepareCall(fakeTool(), { id: 5, dry_run: true }, ctx);
    expect(result).toMatchObject({ ok: false, error: expect.stringMatching(/isn't valid.*id/) });
    expect(await rows()).toEqual([]);
  });

  it("records a refusal, with the candidates for the model", async () => {
    const t = tool({}, { prepare: async () => Promise.reject(new ToolRefusal("ambiguous", "2 members are called that", [{ id: "1", label: "@a", detail: "x" }])) });
    expect(await prepareCall(t, { id: "a" }, ctx)).toEqual({ ok: false, error: "2 members are called that", candidates: [{ id: "1", label: "@a", detail: "x" }] });
    expect(await rows()).toMatchObject([{ status: "refused", error: "2 members are called that", tool: "fake_poke", requesterId: ctx.member.id }]);
  });

  it("keeps the words of a refused DM out of the record", async () => {
    const t = fakeTool({ name: "dm_member", input: z.object({ member: z.string(), text: z.string() }), prepare: async () => Promise.reject(new ToolRefusal("limit", "not now")) });
    expect((await prepareCall(t, { member: "a", text: "your ticket is solved" }, ctx)).ok).toBe(false);
    expect(await rows()).toMatchObject([{ status: "refused", input: { member: "a" } }]);
    expect(JSON.stringify(await rows())).not.toContain("ticket");
  });

  it("refuses at the gate before prepare runs", async () => {
    const prepare = vi.fn();
    expect(await prepareCall(fakeTool({ askerPerms: ["ManageGuild"], prepare }), { id: "a" }, ctx)).toMatchObject({ ok: false, error: expect.stringContaining("Manage Server") });
    expect(prepare).not.toHaveBeenCalled();
  });

  it("refuses an alarm change once the turn has read others' text", async () => {
    const t = tool({ effect: stepEffect({ alarm: true, lowers: true }) });
    expect((await prepareCall(t, { id: "a" }, ctx)).ok).toBe(true);
    expect(await prepareCall(t, { id: "a" }, await contextFor(w, w.members.mod, { tainted: true }))).toMatchObject({ ok: false, error: expect.stringContaining("in a new message, without using reply") });
  });
});

describe("executeStep", () => {
  it("records a running row, runs, and finishes the row with undo and snapshot", async () => {
    let during: ActionRow | undefined;
    const undo = fieldUndo("fake_poke", { kind: "zaru_row", id: "a", label: "a" }, { x: 1 }, { x: 2 }, "put x back");
    const t = tool(
      {},
      {
        execute: async () => {
          during = (await rows())[0];
          return { ok: true, summary: "poked", undo, snapshot: { name: "old" }, created: [{ kind: "role", name: "New", id: "9" }], logLines: ["case #1"] };
        },
        prepareUndo: async () => ({ input: null, summary: "", risk: "low", targets: [] }),
        undo: async () => ({ ok: true, summary: "" }),
      },
    );
    const { executed, outcome, riskRose } = await runNow(t);
    expect(during).toMatchObject({ status: "running", summary: "poke a", input: { id: "a" }, targetIds: ["a"] });
    expect(executed).toMatchObject({ ok: true, line: "✅ poked", undoable: true, actionId: during!.id });
    expect(outcome?.summary).toBe("poked");
    expect(riskRose).toBe(false);
    expect((await rows())[0]).toMatchObject({ status: "done", resultSummary: "poked · case #1", undo, undoState: "available", snapshot: { name: "old" }, createdIds: ["9"] });
    expect(ctx.created.get("role", "new")).toBe("9");
  });

  it("records a failure with what Discord lacked, by name and place (Q10)", async () => {
    const t = fakeTool({
      botPerms: ["ManageChannels"],
      prepare: async () => ({ input: null, summary: "rename it", risk: "low", targets: [targetOf(w.channels.general)], effect: stepEffect({}) }),
      execute: async () => {
        w.home.setOverwrites(w.channels.general.id, [{ id: w.roles.zaru.id, deny: ["ManageChannels"] }]);
        throw discordError(50013, "Missing Permissions");
      },
    });
    const { executed } = await runNow(t);
    expect(executed.ok).toBe(false);
    expect(executed.line).toContain(`❌ rename it: ZARU is missing **Manage Channels** in <#${w.channels.general.id}>`);
    expect((await rows())[0]).toMatchObject({ status: "failed", error: expect.stringContaining("Manage Channels") });
  });

  it("names the role ZARU must sit above when Discord refuses over hierarchy", async () => {
    const t = fakeTool({
      prepare: async () => ({ input: null, summary: "rename the role", risk: "low", targets: [targetOf(w.roles.boss)], effect: stepEffect({}) }),
      execute: async () => Promise.reject(discordError(50013)),
    });
    expect((await runNow(t)).executed.line).toContain(`Drag ZARU's role above <@&${w.roles.boss.id}>`);
  });

  it("never throws, whatever breaks", async () => {
    expect((await runNow(tool({}, { execute: async () => Promise.reject(new Error("boom")) }))).executed).toMatchObject({ ok: false, line: "❌ poke a: boom" });
    expect((await runNow(tool({}, { execute: async () => ({ ok: false, summary: "nothing to do" }) }))).executed).toMatchObject({ ok: false, line: "❌ poke a: nothing to do" });
    const p = await prepared(fakeTool());
    for (const method of ["record", "finish"] as const) {
      const spy = vi.spyOn(w.store.actions, method).mockRejectedValue(new Error("down"));
      expect((await executeStep({ tool: fakeTool(), rawInput: p.rawInput, prepared: p.prepared, ctx, requesterId: ctx.member.id })).executed).toMatchObject({ ok: true, undoable: false });
      spy.mockRestore();
    }
  });

  it("tells a tool which ledger row its step has, and that there is none", async () => {
    const seen: Array<number | null> = [];
    const t = tool({}, { execute: async (_, c) => (seen.push(actionIdOf(c)), { ok: true, summary: "poked" }) });
    const [first, second] = [await runNow(t), await runNow(t)];
    vi.spyOn(w.store.actions, "record").mockRejectedValue(new Error("down"));
    expect((await runNow(t)).executed).toMatchObject({ ok: true, actionId: null });
    expect(seen).toEqual([first.executed.actionId, second.executed.actionId, null]);
    expect(new Set(seen).size).toBe(3);
    // a context whose step hasn't started has none either
    expect(actionIdOf(ctx)).toBeNull();
  });

  it("won't run a counted step it can't record", async () => {
    vi.spyOn(w.store.actions, "record").mockRejectedValue(new Error("down"));
    const execute = vi.fn();
    const result = await runNow(tool({ velocity: [{ kind: "channel", established: 1, fresh: 0 }] }, { execute }));
    expect(result.executed.ok).toBe(false);
    expect(execute).not.toHaveBeenCalled();
  });

  it("reserves the count before it runs, and keeps it when the step fails", async () => {
    let counted: unknown;
    const t = tool(
      { velocity: [{ kind: "channel", established: 1, fresh: 0 }] },
      {
        execute: async () => {
          counted = await w.store.velocity.sum(w.guild.id, ctx.member.id, new Date(0));
          throw new Error("x");
        },
      },
    );
    await runNow(t);
    expect(counted).toEqual({ channel: { established: 1, fresh: 0 } });
    expect(await w.store.velocity.sum(w.guild.id, ctx.member.id, new Date(0))).toEqual(counted);
  });

  it("refuses a held requester before asking Discord anything", async () => {
    const p = await prepared(fakeTool());
    await w.store.holds.add({ guildId: w.guild.id, userId: ctx.member.id, reason: "burst" });
    const prepare = vi.fn();
    const { executed } = await executeStep({ tool: fakeTool({ prepare }), rawInput: p.rawInput, prepared: p.prepared, ctx, requesterId: ctx.member.id });
    expect(executed).toMatchObject({ ok: false, line: expect.stringContaining("paused") });
    expect(prepare).not.toHaveBeenCalled();
    expect((await rows())[0]).toMatchObject({ status: "refused" });
  });

  it("returns riskRose and runs nothing when the step got riskier", async () => {
    let risky = false;
    const execute = vi.fn();
    const t = fakeTool({ prepare: async () => ({ input: null, summary: "poke", risk: "low", targets: [], effect: stepEffect(risky ? { lowers: true } : {}) }), execute });
    const p = await prepared(t);
    risky = true;
    const result = await executeStep({ tool: t, rawInput: p.rawInput, prepared: p.prepared, ctx, requesterId: ctx.member.id });
    expect(result).toMatchObject({ riskRose: true, outcome: null, executed: { ok: false, actionId: null } });
    expect(execute).not.toHaveBeenCalled();
    expect(await rows()).toEqual([]);
  });

  it("refuses a step that would act on something else now", async () => {
    let id = "a";
    const t = fakeTool({ prepare: async () => ({ input: null, summary: "poke", risk: "low", targets: [{ kind: "zaru_row", id, label: id }], effect: stepEffect({}) }) });
    const p = await prepared(t);
    id = "b";
    const result = await executeStep({ tool: t, rawInput: p.rawInput, prepared: p.prepared, ctx, requesterId: ctx.member.id });
    expect(result.executed).toMatchObject({ ok: false, line: expect.stringContaining("something else") });
  });

  it("says who gained or lost what, on a step that worked", async () => {
    const access = ["@everyone can now send messages in <#1>"];
    const effect = stepEffect({ raises: true, access });
    expect((await runNow(tool({ effect }))).executed).toMatchObject({ ok: true, access });
    expect((await runNow(tool({ effect }, { execute: async () => ({ ok: false, summary: "Discord said no" }) }))).executed).not.toHaveProperty("access");
    expect((await runNow(tool({}))).executed).not.toHaveProperty("access");
  });

  it("refuses an alarm change of a tainted plan, and tells the owner when one ran", async () => {
    const t = tool({ summary: "anti-phishing off", effect: stepEffect({ alarm: true, lowers: true }) });
    const p = await prepared(t);
    const dirty = await contextFor(w, w.members.mod, { tainted: true });
    const refused = await executeStep({ tool: t, rawInput: p.rawInput, prepared: p.prepared, ctx: dirty, requesterId: dirty.member.id, queuedRisk: "confirm" });
    expect(refused.executed).toMatchObject({ ok: false, line: expect.stringContaining("switch off logs or protections") });
    expect(w.discord.dmsTo(w.guild.ownerId)).toHaveLength(0);

    const { executed } = await runNow(t, ctx, "confirm");
    expect(executed.ok).toBe(true);
    const [dm] = w.discord.dmsTo(w.guild.ownerId);
    expect(dm!.content).toContain("anti-phishing off");
    expect(dm!.content).toContain(`#${executed.actionId}`);
    expect(w.discord.postsIn(w.channels.log.id)).toHaveLength(1);
  });

  it("tells the owner about an alarm change that went wrong half-way, and not about one the tool declined", async () => {
    const alarm = (execute: AnyAgentTool["execute"]) => runNow(tool({ summary: "anti-phishing off", effect: stepEffect({ alarm: true, lowers: true }) }, { execute }), ctx, "confirm");
    await alarm(async () => Promise.reject(new ToolRefusal("drift", "someone changed it")));
    expect(w.discord.dmsTo(w.guild.ownerId)).toHaveLength(0);
    expect((await alarm(async () => Promise.reject(new Error("socket hang up")))).executed.ok).toBe(false);
    expect(w.discord.dmsTo(w.guild.ownerId)).toMatchObject([{ content: expect.stringMatching(/anti-phishing off \(it reported an error, so it may or may not have happened\)/) }]);
    await alarm(async () => ({ ok: false, summary: "saved, but the panel wasn't updated" }));
    expect(w.discord.dmsTo(w.guild.ownerId)).toHaveLength(2);
  });

  it("tries a finished step's row again before it gives up its Undo", async () => {
    const undo = fieldUndo("fake_poke", { kind: "zaru_row", id: "a", label: "a" }, { x: 1 }, { x: 2 }, "put x back");
    const finish = vi.spyOn(w.store.actions, "finish").mockRejectedValueOnce(new Error("connection lost"));
    const { executed } = await runNow(tool({}, { execute: async () => ({ ok: true, summary: "poked", undo }) }));
    expect(finish).toHaveBeenCalledTimes(2);
    expect(executed).toMatchObject({ ok: true, undoable: true });
    expect((await rows())[0]).toMatchObject({ status: "done", undoState: "available" });
  });

  it("refuses everything while Discord calls are paused, after Stop, and for someone else's context", async () => {
    const p = await prepared(fakeTool());
    const go = (c: ToolContext, requesterId = c.member.id) => executeStep({ tool: fakeTool(), rawInput: p.rawInput, prepared: p.prepared, ctx: c, requesterId });
    expect((await go(await contextFor(w, w.members.mod, { signal: AbortSignal.abort() }))).executed.line).toContain("Stopped");
    expect((await go(ctx, w.members.admin.id)).executed.ok).toBe(false);
    for (let i = 0; i < INVALID_TRIP; i++) noteRestResponse(403);
    expect((await go(ctx)).executed.line).toContain("Discord is refusing a lot of requests");
  });

  it("keeps the ledger's input small and out of an oversized undo", async () => {
    const t = tool({ input: { text: "x".repeat(3_000), list: Array.from({ length: 90 }, () => "y".repeat(150)) } }, { execute: async () => ({ ok: true, summary: "ok", undo: { tool: "fake_poke", data: "z".repeat(70_000), summary: "", fidelity: "full" } }) });
    const { executed } = await runNow(t);
    expect(executed.undoable).toBe(false);
    const [row] = await rows();
    expect(JSON.stringify(row!.input).length).toBeLessThanOrEqual(4_096);
    expect(row!.undoState).toBe("none");
    await runNow(tool({}, { redact: () => ({ kept: "only this" }) }));
    expect((await rows())[0]!.input).toEqual({ kept: "only this" });
  });

  it("runs steps on one target in turn, and lets one person's other targets go on", async () => {
    const log: string[] = [];
    const slow = (name: string) => tool({}, { execute: async () => (log.push(`${name}+`), await new Promise((r) => setTimeout(r, 15)), log.push(`${name}-`), { ok: true, summary: "ok" }) });
    await Promise.all([runNow(slow("a"), ctx, "low", { id: "1" }), runNow(slow("b"), ctx, "low", { id: "1" }), runNow(slow("c"), ctx, "low", { id: "2" })]);
    const [first, second] = log.filter((l) => /^[ab]/.test(l)).map((l) => l[0]!).filter((v, i, all) => all.indexOf(v) === i);
    expect(log.indexOf(`${second}+`)).toBeGreaterThan(log.indexOf(`${first}-`));
    expect(log.indexOf("c+")).toBeLessThan(log.indexOf(`${first}-`));
  });
});

/** a lock someone else holds; free() lets the next one go */
function held(lock: (job: () => Promise<void>) => Promise<void>): { free: () => Promise<void> } {
  let open = (): void => undefined;
  const done = lock(() => new Promise<void>((resolve) => (open = resolve)));
  return {
    free: async () => {
      open();
      await done;
    },
  };
}
const holdTarget = (id: string) => held((job) => withTargetLock([`${w.guild.id}:${id}`], job));
const moment = (ms = 20): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

describe("a step that waited its turn", () => {
  const plain = () => {
    const role = w.home.addRole({ name: "Plain mod", position: 4 });
    w.home.mapRank(role.id, "mod");
    return role.id;
  };

  it.each<[string, () => unknown, RegExp]>([
    ["are blocked from the command", () => w.home.override("ban", "deny", { roleId: w.roles.mod.id }), /blocked from \/ban/],
    ["are blocked from ZARU's agent", () => w.home.override("zaru", "deny", { userId: w.members.mod.id }), /./],
    ["lose the permission", () => w.home.setRoles(w.members.mod.id, [plain()]), /Ban Members/],
    ["lose their rank", () => w.home.setRoles(w.members.mod.id, []), /./],
    ["leave", () => w.home.removeMember(w.members.mod.id), /isn't on this server any more/],
    ["are timed out", () => {
      w.home.raw.members.get(w.members.mod.id)!.communication_disabled_until = new Date(Date.now() + 60_000).toISOString();
      Object.assign(w.members.mod, { communicationDisabledUntilTimestamp: Date.now() + 60_000 });
    }, /timed out/],
    ["can't be read", () => vi.spyOn(w.client.guildConfig, "get").mockRejectedValue(new Error("down")), /settings/],
  ])("doesn't run when they %s meanwhile", async (_name, change, line) => {
    const t = banTool();
    const p = await prepared(t, ctx, { id: w.members.member.id });
    const { free } = holdTarget(w.members.member.id);
    const step = executeStep({ tool: t, rawInput: p.rawInput, prepared: p.prepared, ctx, requesterId: ctx.member.id, queuedRisk: "confirm" });
    await moment();
    await change();
    await free();
    const { executed } = await step;
    expect(executed.ok).toBe(false);
    expect(executed.line).toMatch(line);
    expect(w.rest.writes(/\/bans\//)).toEqual([]);
    expect((await rows())[0]).toMatchObject({ status: "refused", requesterId: ctx.member.id });
  });

  it("sees what the step before it changed in the settings", async () => {
    // the real cache answers with a new object after every save
    let live = { on: false };
    vi.spyOn(w.client.guildConfig, "get").mockImplementation(async (id) => ({ ...w.client.guildConfig.peek(id)!, settings: { ...w.settings, test: live } }) as never);
    ctx = await contextFor(w, w.members.mod);
    const nowOn = (c: ToolContext) => (c.settings as unknown as { test: { on: boolean } }).test.on;
    const set = (on: boolean): AnyAgentTool =>
      fakeTool({
        prepare: async (_input, c) => ({ input: null, summary: `switch ${on ? "on" : "off"}`, risk: "low", targets: [{ kind: "setting", id: "test", label: "test" }], effect: stepEffect(on || !nowOn(c) ? {} : { lowers: true }) }),
        execute: async () => ((live = { on }), { ok: true, summary: "ok" }),
      });
    const off = await prepared(set(false));
    // off is what it is already, so nothing gets weaker; then someone's step switches it on first
    const on = await prepared(set(true));
    const [first, second] = await Promise.all([on, off].map((p, i) => executeStep({ tool: set(i === 0), rawInput: p.rawInput, prepared: p.prepared, ctx, requesterId: ctx.member.id })));
    expect(first!.executed.ok).toBe(true);
    expect(second!).toMatchObject({ riskRose: true, executed: { ok: false } });
    expect(live).toEqual({ on: true });
  });

  it("stops at once when it is told to while it waits", async () => {
    const stop = new AbortController();
    const c = await contextFor(w, w.members.mod, { signal: stop.signal });
    const execute = vi.fn();
    const t = tool({}, { execute });
    const p = await prepared(t, c);
    const { free } = holdTarget("a");
    const step = executeStep({ tool: t, rawInput: p.rawInput, prepared: p.prepared, ctx: c, requesterId: c.member.id });
    await moment();
    stop.abort();
    expect((await step).executed).toMatchObject({ ok: false, line: expect.stringContaining("Stopped") });
    await free();
    expect(execute).not.toHaveBeenCalled();
  });

  it("doesn't run after Stop or a pause that came during its fresh check", async () => {
    const execute = vi.fn();
    const run = async (during: () => void, signal?: AbortSignal) => {
      const c = await contextFor(w, w.members.mod, { signal });
      const p = await prepared(tool({}), c);
      const t = tool({}, { execute, prepare: async () => (during(), p.prepared) });
      return (await executeStep({ tool: t, rawInput: p.rawInput, prepared: p.prepared, ctx: c, requesterId: c.member.id })).executed.line;
    };
    const stop = new AbortController();
    expect(await run(() => stop.abort(), stop.signal)).toContain("Stopped");
    const { free } = held((job) => withRequesterLock(w.guild.id, ctx.member.id, job));
    const waiting = run(() => undefined);
    await moment();
    for (let i = 0; i < INVALID_TRIP; i++) noteRestResponse(403);
    await free();
    expect(await waiting).toContain("Discord is refusing a lot of requests");
    expect(execute).not.toHaveBeenCalled();
  });

  it("isn't kept waiting for one person by a step on many people", async () => {
    const log: string[] = [];
    const on = (name: string, targets: Prepared["targets"]) => tool({ targets, risk: "confirm" }, { execute: async () => (log.push(`${name}+`), await moment(30), log.push(`${name}-`), { ok: true, summary: "ok" }) });
    const { vip, member } = w.members;
    const role = targetOf(w.roles.vip);
    await Promise.all([
      runNow(on("mass", [role, targetOf(vip), targetOf(member)]), ctx, "confirm"),
      runNow(on("one", [targetOf(vip)]), ctx, "confirm"),
      runNow(on("role", [role]), ctx, "confirm"),
    ]);
    expect(log.indexOf("one+")).toBeLessThan(log.indexOf("mass-"));
    // what the mass step shares with the others is still its own
    const spans = ["mass", "role"].map((name) => [log.indexOf(`${name}+`), log.indexOf(`${name}-`)] as const).sort((a, b) => a[0] - b[0]);
    expect(spans[1]![0]).toBeGreaterThan(spans[0]![1]);
  });

  it("locks what an earlier step created by its real id", async () => {
    const role = w.home.addRole({ name: "Helper", position: 1 });
    const execute = vi.fn(async () => ({ ok: true, summary: "ok" }));
    const t = tool({ targets: [pendingTarget("role", "Helper")] }, { execute });
    const p = await prepared(t);
    ctx.created.set("role", "Helper", role.id);
    const { free } = holdTarget(role.id);
    const step = executeStep({ tool: t, rawInput: p.rawInput, prepared: p.prepared, ctx, requesterId: ctx.member.id });
    await moment();
    expect(execute).not.toHaveBeenCalled();
    await free();
    expect((await step).executed.ok).toBe(true);
  });
});

describe("defaultRecheck", () => {
  const giveRole = (change: () => { id: string; perms: bigint }): AnyAgentTool =>
    fakeTool({
      prepare: async () => {
        const { id, perms } = change();
        const d = accessDiff(w.guild, { kind: "role_permissions", roleId: id, permissions: perms.toString() }, contextConfig(ctx)!.rows);
        return { input: null, summary: "edit role", risk: "low", targets: [{ kind: "role", id, label: "r" }], effect: stepEffect({ grants: d.grants, lowers: d.lowers, access: d.lines, gains: d.gains }) };
      },
    });

  it("passes an unchanged step", async () => {
    const t = fakeTool();
    const { prepared: p } = await prepared(t);
    expect(await defaultRecheck(t, { id: "a" }, p, ctx)).toEqual(p);
  });

  it("refuses other targets, more items and more risk", async () => {
    const t = fakeTool();
    const { prepared: p } = await prepared(t);
    await expect(defaultRecheck(t, { id: "b" }, p, ctx)).rejects.toMatchObject({ code: "drift" });
    await expect(defaultRecheck(tool({ count: 9 }), { id: "a" }, { ...p, count: 3 }, ctx)).rejects.toMatchObject({ code: "drift", reason: expect.stringContaining("9") });
    await expect(defaultRecheck(tool({ effect: stepEffect({ destroys: true }) }), { id: "a" }, p, ctx)).rejects.toMatchObject({ code: "drift" });
  });

  it("refuses a step that would touch more things, whichever way it says so", async () => {
    const mass = (step: Partial<Prepared>) => tool({ risk: "confirm", ...step });
    const { prepared: p } = await prepared(mass({ effect: stepEffect({ fanout: 2 }) }));
    await defaultRecheck(mass({ effect: stepEffect({ fanout: 1 }) }), { id: "a" }, p, ctx);
    await expect(defaultRecheck(mass({ effect: stepEffect({ fanout: 500 }) }), { id: "a" }, p, ctx)).rejects.toMatchObject({ code: "drift", reason: "it would touch 500 now, not 2." });
    await expect(defaultRecheck(mass({ count: 500 }), { id: "a" }, p, ctx)).rejects.toMatchObject({ code: "drift" });
    // and at the write itself, for a tool with its own recheck too
    const execute = vi.fn();
    const own = mass({ effect: stepEffect({ fanout: 2 }) });
    own.recheck = async (before) => ({ ...before, effect: stepEffect({ fanout: 500 }) });
    own.execute = execute;
    expect((await runNow(own, ctx, "confirm")).executed).toMatchObject({ ok: false, line: expect.stringContaining("500 now, not 2") });
    expect(execute).not.toHaveBeenCalled();
  });

  it("refuses an access diff that grants more than the card showed", async () => {
    let perms = BigInt(bits("BanMembers"));
    const t = giveRole(() => ({ id: w.roles.vip.id, perms }));
    const { prepared: p } = await prepared(t);
    expect(p.risk).toBe("confirm");
    await defaultRecheck(t, { id: "a" }, p, ctx);
    perms = BigInt(bits("BanMembers", "KickMembers"));
    await expect(defaultRecheck(t, { id: "a" }, p, ctx)).rejects.toMatchObject({ code: "drift", reason: expect.stringContaining("more access") });
  });

  it("refuses other access behind the same lines, and lets less of it through", async () => {
    const step = (gains?: string) => tool({ risk: "confirm", effect: stepEffect({ lowers: true, access: ["@everyone and 40 more changes"], gains }) });
    const { prepared: p } = await prepared(step("one"));
    await defaultRecheck(step("one"), { id: "a" }, p, ctx);
    await defaultRecheck(step(""), { id: "a" }, p, ctx);
    await expect(defaultRecheck(step("two"), { id: "a" }, p, ctx)).rejects.toMatchObject({ code: "drift", reason: "the access it gives isn't what the card showed." });
  });

  it("matches a target an earlier step created meanwhile", async () => {
    const planned: Prepared = { input: null, summary: "x", risk: "low", targets: [pendingTarget("role", "Helper")], effect: stepEffect({}) };
    const role = w.home.addRole({ name: "Helper", position: 1 });
    ctx.created.set("role", "Helper", role.id);
    const t = fakeTool({ prepare: async (_i, c) => ({ input: null, summary: "x", risk: "low", targets: [targetOf(resolveRole(c, "helper"))], effect: stepEffect({}) }) });
    expect((await defaultRecheck(t, { id: "a" }, planned, ctx)).targets[0]!.id).toBe(role.id);
  });
});

describe("recheckAndExecute", () => {
  const plan = (over: Partial<NewPlan> = {}): NewPlan => ({ id: "p1", guildId: w.guild.id, channelId: w.channels.general.id, requesterId: w.members.mod.id, turnId: "t", instruction: "ban", steps: [], tainted: false, taintSources: [], askedAt: 0, attachments: [], replyVisibility: "public", ttlMinutes: 10, ...over });

  async function approve(t: AnyAgentTool, change: () => unknown = () => undefined, over: Partial<NewPlan> = {}, raw: JsonValue = { id: w.members.member.id }) {
    const p = await prepared(t, ctx, raw);
    const base = await baseFor(w, w.members.mod);
    await w.store.plans.create(plan(over));
    await change();
    return recheckAndExecute({ tool: t, step: { step: 1, tool: t.name, rawInput: p.rawInput, prepared: p.prepared, why: "risk" }, base, requesterId: w.members.mod.id, approverId: w.members.mod.id, planId: "p1", created: createdRegistry(), signal: new AbortController().signal, progress: () => undefined, store: w.store });
  }

  it("runs an approved ban with the agent tag as Discord's reason", async () => {
    const { executed } = await approve(banTool());
    expect(executed).toMatchObject({ ok: true, line: `✅ banned <@${w.members.member.id}>`, undoable: true });
    expect(w.rest.find("PUT", /\/bans\//)!.reason).toMatch(new RegExp(`^ZARU AI · ${w.members.mod.id} · p:p1`));
    expect((await rows())[0]).toMatchObject({ status: "done", planId: "p1", approverId: w.members.mod.id });
  });

  it.each<[string, () => unknown, RegExp]>([
    ["was demoted", () => w.home.setRoles(w.members.mod.id, []), /changed since the card was made/],
    ["lost the permission", () => {
      const plain = w.home.addRole({ name: "Plain mod", position: 4 });
      w.home.mapRank(plain.id, "mod");
      w.home.setRoles(w.members.mod.id, [plain.id]);
    }, /changed since the card was made: You need \*\*Ban Members\*\*/],
    ["lost agent mode", () => w.home.override("zaru", "deny", { userId: w.members.mod.id }), /changed since the card was made/],
    ["got a new /safety deny", () => w.home.override("ban", "deny", { roleId: w.roles.mod.id }), /changed since the card was made: You're blocked from \/ban/],
    ["left the server", () => w.home.removeMember(w.members.mod.id), /isn't on this server any more/],
    ["now targets someone above them", () => w.home.setRoles(w.members.member.id, [w.roles.admin.id]), /changed since the card was made/],
  ])("refuses when the requester %s", async (_name, change, line) => {
    const { executed, outcome } = await approve(banTool(), change);
    expect(executed.ok).toBe(false);
    expect(executed.line).toMatch(line);
    expect(outcome).toBeNull();
    expect(w.rest.writes(/\/bans\//)).toHaveLength(0);
    // on the record, whoever is left to read it
    expect((await rows())[0]).toMatchObject({ id: executed.actionId, status: "refused", planId: "p1", step: 1, tool: "fake_ban", requesterId: w.members.mod.id, approverId: w.members.mod.id, targetIds: [w.members.member.id] });
  });

  it("says plainly that limits stopped it, not that something changed", async () => {
    const { executed } = await approve(banTool(), () => w.store.holds.add({ guildId: w.guild.id, userId: w.members.mod.id, reason: "burst" }));
    expect(executed.line).toContain("AI actions are paused");
    expect(executed.line).not.toContain("changed since the card");
  });

  it("refuses a step that got riskier than its card", async () => {
    let effect = stepEffect({});
    const t = fakeTool({ prepare: async () => ({ input: null, summary: "poke", risk: "low", targets: [], effect }) });
    const { executed } = await approve(t, () => (effect = stepEffect({ destroys: true })), {}, { id: "a" });
    expect(executed.line).toMatch(/changed since the card was made: it is riskier/);
  });

  it("refuses an alarm change when the plan is tainted or can't be read", async () => {
    const t = tool({ effect: stepEffect({ alarm: true, lowers: true }) });
    expect((await approve(t, undefined, { tainted: true }, { id: "a" })).executed.ok).toBe(false);
    w = createWorld();
    ctx = await contextFor(w, w.members.mod);
    expect((await approve(t, undefined, {}, { id: "a" })).executed.ok).toBe(true);
    w = createWorld();
    ctx = await contextFor(w, w.members.mod);
    expect((await approve(t, () => vi.spyOn(w.store.plans, "get").mockRejectedValue(new Error("down")), {}, { id: "a" })).executed.ok).toBe(false);
  });

  it("uses a tool's own recheck, whose list may only get shorter", async () => {
    const target = (id: string) => ({ kind: "message" as const, id, label: id });
    const bound = (now: string[]) => tool({ targets: ["1", "2"].map(target), effect: stepEffect({ destroys: true, fanout: 2 }) }, { bindsIds: true, recheck: async (p) => ({ ...p, targets: now.map(target) }) });
    expect((await approve(bound(["1"]), undefined, {}, { id: "a" })).executed.ok).toBe(true);
    w = createWorld();
    ctx = await contextFor(w, w.members.mod);
    expect((await approve(bound(["1", "3"]), undefined, {}, { id: "a" })).executed.ok).toBe(false);
  });
});

describe("Undo", () => {
  async function banned() {
    const t = banTool();
    setAgentRuntime({ registry: createRegistry([t], { env: {} }), store: w.store });
    const { executed } = await runNow(t, ctx, "confirm", { id: w.members.member.id });
    return (await w.store.actions.get(w.guild.id, executed.actionId!))!;
  }
  const press = async (action: ActionRow, presser = w.members.mod) => prepareUndoStep({ action, base: await baseFor(w, presser), presserId: presser.id, signal: new AbortController().signal, store: w.store });

  it("runs the reverse with the presser's authority and records it as an undo", async () => {
    const action = await banned();
    const step = await press(action);
    if (!step.ok) throw new Error(step.error);
    // the ban tool is confirm; putting it back is one restored thing, so it can run at once
    expect(step.prepared.risk).toBe("low");
    const claimed = await w.store.actions.claimUndo(w.guild.id, action.id, w.members.mod.id);
    const { executed } = await executeStep({ tool: step.tool, rawInput: null, prepared: step.prepared, ctx: step.ctx, requesterId: w.members.mod.id, undo: { actionId: action.id, data: claimed!.undo!.data } });
    expect(executed).toMatchObject({ ok: true, line: `✅ unbanned <@${w.members.member.id}>`, undoable: false });
    expect((await rows())[0]).toMatchObject({ status: "undo", undoesActionId: action.id });
    expect(w.rest.find("DELETE", /\/bans\//)!.reason).toMatch(new RegExp(`^ZARU AI · ${w.members.mod.id}`));
  });

  it("has a ledger row of its own, which the tool can read", async () => {
    const seen: Array<number | null> = [];
    const t = banTool();
    const { undo } = t;
    t.undo = async (p, c) => (seen.push(actionIdOf(c)), undo!(p, c));
    setAgentRuntime({ registry: createRegistry([t], { env: {} }), store: w.store });
    const { executed: ban } = await runNow(t, ctx, "confirm", { id: w.members.member.id });
    const step = await press((await w.store.actions.get(w.guild.id, ban.actionId!))!);
    if (!step.ok) throw new Error(step.error);
    const { executed } = await executeStep({ tool: step.tool, rawInput: null, prepared: step.prepared, ctx: step.ctx, requesterId: w.members.mod.id, undo: { actionId: ban.actionId!, data: { id: w.members.member.id } } });
    expect(executed.ok).toBe(true);
    expect(seen).toEqual([executed.actionId]);
    expect(executed.actionId).not.toBe(ban.actionId);
  });

  it("is for the requester or someone of strictly higher rank", async () => {
    const action = await banned();
    expect(await press(action, w.members.mod2)).toMatchObject({ ok: false, error: expect.stringContaining("higher rank") });
    expect((await press(action, w.members.admin)).ok).toBe(true);
    expect((await press(action, w.members.owner)).ok).toBe(true);
    w.home.removeMember(w.members.mod.id);
    expect((await press(action, w.members.mod2)).ok).toBe(true);
  });

  it("refuses a presser who may not use the tool any more, and an undo that is gone", async () => {
    const action = await banned();
    w.home.override("ban", "deny", { userId: w.members.mod.id });
    expect(await press(action)).toMatchObject({ ok: false, error: expect.stringContaining("/ban") });
    expect(await press({ ...action, undoState: "done" }, w.members.owner)).toMatchObject({ ok: false });
    expect(await press({ ...action, undoExpiresAt: new Date(0) }, w.members.owner)).toMatchObject({ ok: false, error: expect.stringContaining("expired") });
    expect(await press({ ...action, guildId: w.away.guild.id }, w.members.owner)).toMatchObject({ ok: false });
    clearAgentRuntimeForTests();
    expect(await press(action, w.members.owner)).toMatchObject({ ok: false });
  });

  it("waits for a card when it doesn't say what it does", async () => {
    const quiet = banTool({ prepareUndo: async (data) => ({ input: data, summary: "ban again", risk: "low", targets: [] }) });
    setAgentRuntime({ registry: createRegistry([quiet], { env: {} }), store: w.store });
    const { executed } = await runNow(quiet, ctx, "confirm", { id: w.members.member.id });
    const step = await press((await w.store.actions.get(w.guild.id, executed.actionId!))!);
    if (!step.ok) throw new Error(step.error);
    expect(step.prepared.risk).toBe("confirm");
    // pushed through as if it could run at once, it only asks for the card
    const pushed = await executeStep({ tool: step.tool, rawInput: null, prepared: step.prepared, ctx: step.ctx, requesterId: ctx.member.id, undo: { actionId: executed.actionId!, data: { id: w.members.member.id } } });
    expect(pushed).toMatchObject({ riskRose: true, outcome: null });
    expect(w.rest.writes(/\/bans\//).filter((c) => c.method === "DELETE")).toHaveLength(0);
  });

  it("on a card, the presser must still be allowed the action's own tool, not only the one that reverses it", async () => {
    const unban = banTool({ name: "fake_unban", commands: [], askerPerms: [] });
    const ban = banTool({
      execute: async (p, c) => {
        const { id } = p.input as { id: string };
        await c.guild.bans.create(id, { reason: c.auditReason });
        return { ok: true, summary: "banned", undo: { tool: "fake_unban", data: { id }, summary: "unban", fidelity: "partial" } };
      },
      prepareUndo: undefined,
      undo: undefined,
    });
    const use = (...tools: AnyAgentTool[]) => setAgentRuntime({ registry: createRegistry(tools, { env: {} }), store: w.store });
    use(ban, unban);
    const { executed: done } = await runNow(ban, ctx, "confirm", { id: w.members.member.id });
    const step = await press((await w.store.actions.get(w.guild.id, done.actionId!))!);
    if (!step.ok) throw new Error(step.error);
    expect(step.tool.name).toBe("fake_unban");
    const go = async (undoOf = done.actionId!) =>
      (await recheckAndExecute({ tool: step.tool, step: { step: 1, tool: step.tool.name, rawInput: null, prepared: step.prepared, why: "risk", undoOf }, base: await baseFor(w, w.members.mod), requesterId: w.members.mod.id, approverId: w.members.mod.id, planId: "p9", created: createdRegistry(), signal: new AbortController().signal, progress: () => undefined, store: w.store })).executed;
    w.home.override("ban", "deny", { roleId: w.roles.mod.id });
    expect(await go()).toMatchObject({ ok: false, line: expect.stringMatching(/changed since the card was made: You're blocked from \/ban/) });
    w.home.setConfig({ overrides: [] });
    w.home.setPerms(w.roles.mod.id, ["KickMembers"]);
    expect(await go()).toMatchObject({ ok: false, line: expect.stringContaining("Ban Members") });
    w.home.setPerms(w.roles.mod.id, ["BanMembers"]);
    use(unban);
    expect(await go()).toMatchObject({ ok: false, line: expect.stringContaining("can't undo that any more") });
    use(ban, unban);
    expect(await go(99_999)).toMatchObject({ ok: false, line: expect.stringContaining("can't find the action") });
    // none of that used the Undo up
    expect((await w.store.actions.get(w.guild.id, done.actionId!))?.undoState).toBe("available");
    expect(w.rest.writes(/\/bans\//).filter((c) => c.method === "DELETE")).toHaveLength(0);
    expect(await go()).toMatchObject({ ok: true });
  });

  it("queued on a card, it claims the undo once and finishes it", async () => {
    const action = await banned();
    const step = await press(action);
    if (!step.ok) throw new Error(step.error);
    const go = async () =>
      recheckAndExecute({ tool: step.tool, step: { step: 1, tool: step.tool.name, rawInput: { id: w.members.member.id }, prepared: step.prepared, why: "tainted", undoOf: action.id }, base: await baseFor(w, w.members.mod), requesterId: w.members.mod.id, approverId: w.members.mod.id, planId: "p9", created: createdRegistry(), signal: new AbortController().signal, progress: () => undefined, store: w.store });
    // a held presser doesn't use the Undo up
    const hold = await w.store.holds.add({ guildId: w.guild.id, userId: w.members.mod.id, reason: "burst" });
    expect((await go()).executed.ok).toBe(false);
    expect((await w.store.actions.get(w.guild.id, action.id))?.undoState).toBe("available");
    await w.store.holds.lift(w.guild.id, hold.id, w.guild.ownerId);
    expect((await go()).executed.ok).toBe(true);
    expect((await w.store.actions.get(w.guild.id, action.id))?.undoState).toBe("done");
    expect((await go()).executed.line).toMatch(/already undone/);
    expect(w.rest.writes(/\/bans\//).filter((c) => c.method === "DELETE")).toHaveLength(1);
  });
});

describe("an Undo on a card", () => {
  /** a ban, and Approve on the card that undoes it */
  async function setUp(over: Partial<AnyAgentTool> = {}) {
    const t = banTool(over);
    setAgentRuntime({ registry: createRegistry([t], { env: {} }), store: w.store });
    const { executed } = await runNow(t, ctx, "confirm", { id: w.members.member.id });
    const id = executed.actionId!;
    const p = { ...(await t.prepareUndo!({ id: w.members.member.id }, ctx)), risk: "confirm" as const };
    const approve = async (presser = w.members.mod) =>
      (await recheckAndExecute({ tool: t, step: { step: 1, tool: t.name, rawInput: null, prepared: p, why: "risk", undoOf: id }, base: await baseFor(w, presser), requesterId: presser.id, approverId: presser.id, planId: "p9", created: createdRegistry(), signal: new AbortController().signal, progress: () => undefined, store: w.store })).executed;
    return { t, id, approve, state: async () => (await w.store.actions.get(w.guild.id, id))! };
  }
  const unbans = () => w.rest.writes(/\/bans\//).filter((c) => c.method === "DELETE");

  it("takes the Undo only once everything else says yes", async () => {
    const { t, approve, state } = await setUp();
    const claim = vi.spyOn(w.store.actions, "claimUndo");
    const real = t.prepareUndo!;
    t.prepareUndo = async () => Promise.reject(new ToolRefusal("drift", "someone changed it since."));
    expect(await approve()).toMatchObject({ ok: false, line: expect.stringContaining("someone changed it since") });
    t.prepareUndo = async (data, c) => ({ ...(await real(data, c)), velocity: [{ kind: "ban", established: 99, fresh: 0 }] });
    expect((await approve()).ok).toBe(false);
    expect(claim).not.toHaveBeenCalled();
    expect((await state()).undoState).toBe("available");
    t.prepareUndo = real;
    expect((await approve()).ok).toBe(true);
    expect(await state()).toMatchObject({ undoState: "done", undoneBy: w.members.mod.id, undoNote: expect.stringContaining("unbanned") });
  });

  it("gives the Undo back when it fails, or can't be written down", async () => {
    const { t, approve, state } = await setUp();
    const real = t.undo!;
    t.undo = async () => Promise.reject(new Error("socket hang up"));
    expect((await approve()).ok).toBe(false);
    expect(await state()).toMatchObject({ undoState: "available", undoneBy: null, undoNote: expect.stringContaining("socket hang up") });
    t.undo = real;
    const counted = t.prepareUndo!;
    t.prepareUndo = async (data, c) => ({ ...(await counted(data, c)), velocity: [{ kind: "ban", established: 1, fresh: 0 }] });
    const record = vi.spyOn(w.store.actions, "record").mockRejectedValue(new Error("down"));
    expect((await approve()).ok).toBe(false);
    record.mockRestore();
    expect((await state()).undoState).toBe("available");
    expect(unbans()).toHaveLength(0);
    expect((await approve()).ok).toBe(true);
  });

  it("undoes it once when two people approve at the same moment", async () => {
    const { approve } = await setUp();
    const both = await Promise.all([approve(), approve(w.members.admin)]);
    expect(both.filter((e) => e.ok)).toHaveLength(1);
    expect(both.find((e) => !e.ok)!.line).toMatch(/already undone/);
    expect(unbans()).toHaveLength(1);
  });

  it("checks again who may undo it once it has the locks", async () => {
    const { t, id, state } = await setUp();
    const presser = w.members.admin;
    const step = await prepareUndoStep({ action: await state(), base: await baseFor(w, presser), presserId: presser.id, signal: new AbortController().signal, store: w.store });
    if (!step.ok) throw new Error(step.error);
    const claimed = (await w.store.actions.claimUndo(w.guild.id, id, presser.id))!;
    const { free } = holdTarget(w.members.member.id);
    const run = executeStep({ tool: t, rawInput: null, prepared: step.prepared, ctx: step.ctx, requesterId: presser.id, undo: { actionId: id, data: claimed.undo!.data } });
    await moment();
    w.home.setRoles(presser.id, [w.roles.mod.id]);
    await free();
    expect((await run).executed).toMatchObject({ ok: false, line: expect.stringContaining("higher rank") });
    expect(unbans()).toHaveLength(0);
  });
});

it("the fake tool's input is strict", () => {
  expect(fakeTool().input).toBeInstanceOf(z.ZodObject);
  expect(fakeTool().input.safeParse({ id: "a", confirmed: true }).success).toBe(false);
});

describe("a step that can't reach the database or Discord", () => {
  const PLAIN = "I can't reach something I need right now; try again in a minute.";
  const down = (code: string, over: object = {}) => Object.assign(new Error(`getaddrinfo ${code} db-host.invalid`), { code, ...over });

  it.each([
    ["a name that can't be found", down("ENOTFOUND")],
    ["a refused connection", down("ECONNREFUSED")],
    ["a closed connection", down("CONNECTION_CLOSED")],
    ["a call the store gave up on", down("DB_NO_ANSWER")],
    ["the database's own error", down("57P01", { name: "PostgresError" })],
  ])("says so in plain words: %s", async (_what, err) => {
    const done = await runNow(tool({}, { execute: async () => Promise.reject(err) }));
    expect(done.executed.line).toBe(`❌ poke a: ${PLAIN}`);
    const asked = await prepareCall(tool({}, { prepare: async () => Promise.reject(err) }), { id: "a" }, ctx);
    expect(asked).toMatchObject({ ok: false, error: PLAIN });
    expect(JSON.stringify(await rows())).not.toContain("db-host");
  });

  it("keeps what Discord and discord.js say", async () => {
    const said = async (err: Error) => (await runNow(tool({}, { execute: async () => Promise.reject(err) }))).executed.line;
    expect(await said(discordError(30005, "Maximum number of guild roles reached (250)"))).toContain("Maximum number of guild roles reached");
    expect(await said(Object.assign(new Error("The channel is not cached."), { code: "ChannelNotCached" }))).toContain("The channel is not cached.");
  });
});
