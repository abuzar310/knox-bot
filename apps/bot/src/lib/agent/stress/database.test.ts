// The database store behind a line that is slow or breaks. Needs TEST_DATABASE_URL (CI has it).
import net from "node:net";
import { applyMigrations, createDb, guilds, type KnoxPool } from "@knox/db";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { logger } from "../../../logger.js";
import { resetBatchStateForTests } from "../batch.js";
import { clearAgentRuntimeForTests } from "../runtime.js";
import { executeStep, prepareCall } from "../step.js";
import { createDbStore } from "../store-db.js";
import { contextFor } from "../testing/fakes.js";
import { toolWorld, type ToolWorld } from "../tools/members/testing/world.js";
import type { AgentStore } from "../types.js";
import { handleAgentButton } from "../ui/buttons.js";
import { LIMIT, SCALE, newProcess, pause, postCard, press, registryOf, useRuntime } from "./harness.js";

const SERVER = process.env.TEST_DATABASE_URL;

/** a TCP line to the database that can be cut or slowed */
async function line(to: URL) {
  const open = new Set<net.Socket>();
  const state = { delayMs: 0 };
  const server = net.createServer((near) => {
    const far = net.connect(Number(to.port || 5432), to.hostname);
    for (const [from, into] of [[near, far], [far, near]] as const) {
      open.add(from);
      from.on("data", (data) => (state.delayMs ? setTimeout(() => into.destroyed || into.write(data), state.delayMs) : into.write(data)));
      from.on("close", () => (open.delete(from), into.destroy()));
      from.on("error", () => into.destroy());
    }
  });
  const listen = (port: number) => new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
  await listen(0);
  const { port } = server.address() as net.AddressInfo;
  const url = new URL(to.href);
  url.hostname = "127.0.0.1";
  url.port = String(port);
  return {
    url: url.href,
    slow: (ms: number) => void (state.delayMs = ms),
    cut: () => {
      for (const socket of open) socket.destroy();
      return new Promise<void>((resolve) => server.close(() => resolve()));
    },
    mend: async () => void (server.listening || (await listen(port))),
    close: () => new Promise<void>((resolve) => (open.forEach((s) => s.destroy()), server.close(() => resolve()))),
  };
}

describe.skipIf(!SERVER)("the store when the database has a bad day", () => {
  const name = `zaru_stress_${process.pid}_${Date.now().toString(36)}`;
  let wire: Awaited<ReturnType<typeof line>>;
  let pool: KnoxPool;
  let store: AgentStore;
  let w: ToolWorld;

  const admin = async (statement: string) => {
    const { pool: one } = createDb(SERVER!);
    await one.unsafe(statement).finally(() => one.end());
  };
  beforeAll(async () => {
    await admin(`create database ${name}`);
    const url = new URL(SERVER!);
    url.pathname = `/${name}`;
    await applyMigrations(url.href);
    wire = await line(url);
    const made = createDb(wire.url);
    pool = made.pool;
    store = createDbStore(made.db);
  }, LIMIT);
  afterAll(async () => {
    await pool?.end({ timeout: 1 });
    await wire?.close();
    await admin(`drop database if exists ${name} with (force)`);
  }, LIMIT);
  beforeEach(async () => {
    for (const level of ["info", "warn", "error", "debug"] as const) vi.spyOn(logger, level).mockImplementation(() => undefined);
    newProcess();
    await wire.mend();
    wire.slow(0);
    w = toolWorld();
    const { db, pool: one } = createDb(wire.url);
    await db.insert(guilds).values({ id: w.guild.id, name: "Home", ownerId: w.guild.ownerId }).onConflictDoNothing();
    await one.end();
    useRuntime(store);
  });
  afterEach(() => {
    clearAgentRuntimeForTests();
    newProcess();
    vi.restoreAllMocks();
  });

  const giveVip = async (who: string) => {
    const tool = registryOf().get("member_role")!;
    const ctx = await contextFor(w, w.members.admin, { store });
    const made = await prepareCall(tool, { member: `<@${who}>`, role: `<@&${w.roles.vip.id}>`, action: "add", reason: "" }, ctx);
    if (!made.ok) throw new Error(made.error);
    return { tool, ctx, prepared: made.prepared, rawInput: made.rawInput, requesterId: w.members.admin.id };
  };
  const has = (who: string) => w.home.raw.members.get(who)!.roles.includes(w.roles.vip.id);

  it("gives one of many simultaneous Approves the plan while the line is slow", async () => {
    wire.slow(15);
    const step = await giveVip(w.members.member.id);
    const { plan, message } = await postCard({ client: w.client, guild: w.guild, store }, w.channels.staff, w.members.admin.id, [{ step: 1, tool: "member_role", rawInput: step.rawInput, prepared: step.prepared, why: "risk" }]);
    const presses = Array.from({ length: 12 }, () => press(w, w.members.admin, message, `knox:ai:ok:${plan.id}`));
    await Promise.all(presses.map((p) => handleAgentButton(p.interaction, w.client)));
    expect(presses.filter((p) => !p.said.length)).toHaveLength(1);
    expect(w.rest.writes(/\/roles\//)).toHaveLength(1);
    expect((await store.plans.get(w.guild.id, plan.id))?.status).toBe("done");
  }, LIMIT);

  it("refuses counted steps while it is away, and works again on its own", async () => {
    await wire.cut();
    const punish = async () => {
      const tool = registryOf().get("timeout_member")!;
      const ctx = await contextFor(w, w.members.mod, { store });
      const made = await prepareCall(tool, { member: `<@${w.members.member.id}>`, minutes: 5, reason: "" }, ctx);
      if (!made.ok) throw new Error(made.error);
      return executeStep({ tool, ctx, prepared: made.prepared, rawInput: made.rawInput, requesterId: w.members.mod.id, queuedRisk: "confirm" });
    };
    const refused = await punish();
    expect(refused.executed).toMatchObject({ ok: false, actionId: null });
    expect(refused.executed.line).toContain("safety limits");
    expect(w.home.raw.members.get(w.members.member.id)!.communication_disabled_until).toBeNull();
    await wire.mend();
    let after = await punish();
    for (let i = 0; !after.executed.ok && i < 20; i++) {
      await pause(200);
      after = await punish();
    }
    expect(after.executed.ok).toBe(true);
  }, LIMIT);

  it("keeps many steps by many people straight", async () => {
    const people = Array.from({ length: 40 * SCALE }, (_, i) => w.home.addMember({ username: `p${i}` }));
    wire.slow(3);
    const steps = await Promise.all(people.map((m) => giveVip(m.id)));
    const ran = await Promise.all(steps.map((s) => executeStep(s)));
    expect(ran.every((r) => r.executed.ok && r.executed.undoable)).toBe(true);
    expect(people.every((m) => has(m.id))).toBe(true);
    const rows = await store.actions.recent(w.guild.id, { limit: 500 });
    expect(new Set(rows.filter((r) => r.status === "done").map((r) => r.id)).size).toBeGreaterThanOrEqual(people.length);
    resetBatchStateForTests();
  }, LIMIT);
});
