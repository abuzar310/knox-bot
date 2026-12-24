// discord.js's own request queue (not a stand-in for it) against a Discord that says "too many", "try later" and 500.
import { REST } from "discord.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { logger } from "../../../logger.js";
import { INVALID_TRIP, aiDiscordPausedUntil, invalidRequestCount, watchInvalidRequests } from "../rest-guard.js";
import { clearAgentRuntimeForTests } from "../runtime.js";
import { nextId } from "../testing/fakes.js";
import { toolWorld, type ToolWorld } from "../tools/members/testing/world.js";
import type { JsonValue, PlannedStep } from "../types.js";
import { handleAgentButton } from "../ui/buttons.js";
import { LIMIT, newProcess, postCard, press, seeded, useRuntime, within } from "./harness.js";

let w: ToolWorld;
let trouble: (method: string, route: string) => { status: number; body: unknown; headers?: Record<string, string> } | null;
let sent: string[];

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  for (const level of ["info", "warn", "error", "debug"] as const) vi.spyOn(logger, level).mockImplementation(() => undefined);
  newProcess();
  w = toolWorld();
  useRuntime(w.store);
  trouble = () => null;
  sent = [];
  realQueue(w);
});
afterEach(() => {
  newProcess();
  clearAgentRuntimeForTests();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** puts discord.js's REST back, with the fake Discord where the network would be */
function realQueue(world: ToolWorld): void {
  const client = world.client as unknown as { rest: any };
  const answer = client.rest.request as (o: unknown) => Promise<unknown>;
  const rest = new REST({
    version: "10",
    makeRequest: (async (url: string, init: { method: string; body?: string; headers: Record<string, string> }) => {
      const at = new URL(url);
      const fullRoute = at.pathname.replace(/^\/api\/v10/, "");
      sent.push(`${init.method} ${fullRoute}`);
      const reply = (status: number, body: unknown, headers: Record<string, string> = {}) =>
        status === 204 ? new Response(null, { status }) : new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
      const bad = trouble(init.method, fullRoute);
      if (bad) return reply(bad.status, bad.body, bad.headers);
      const reason = new Headers(init.headers).get("x-audit-log-reason");
      try {
        const got = await answer({ method: init.method, fullRoute, body: init.body ? JSON.parse(init.body) : undefined, reason: reason ? decodeURIComponent(reason) : undefined, query: at.searchParams });
        return got === undefined ? reply(204, null) : reply(200, got);
      } catch (err) {
        const { status, code, message } = err as { status?: number; code?: number; message: string };
        if (!status) throw err;
        return reply(status, { code, message });
      }
    }) as never,
  });
  rest.setToken("test");
  client.rest = rest;
  watchInvalidRequests(world.client);
}

const again = (seconds: number, scope = "user") => ({ status: 429, body: { message: "slow down", retry_after: seconds, global: false }, headers: { "retry-after": String(seconds), "x-ratelimit-scope": scope } });
const giveVip = async (n: number, id: string): Promise<PlannedStep> => {
  const input: JsonValue = { member: `<@${id}>`, role: `<@&${w.roles.vip.id}>`, action: "add", reason: "" };
  const made = await w.prepare("member_role", input, w.members.admin);
  return { step: n, tool: "member_role", rawInput: made.rawInput, prepared: made.prepared, why: "risk" };
};
async function approve(steps: number): Promise<{ status: string; ok: number; roles: number }> {
  const people = [w.members.member.id, w.members.mod2.id].slice(0, steps);
  const posting = Promise.all(people.map((id, i) => giveVip(i + 1, id))).then((list) => postCard(w, w.channels.staff, w.members.admin.id, list));
  expect(await within(posting, 60_000)).toBe(true);
  const { plan, message } = await posting;
  const p = press(w, w.members.admin, message, `knox:ai:ok:${plan.id}`);
  expect(await within(handleAgentButton(p.interaction, w.client), 300_000)).toBe(true);
  const stored = (await w.store.plans.get(w.guild.id, plan.id))!;
  return { status: stored.status, ok: stored.results.filter((r) => r.ok).length, roles: people.filter((id) => w.home.raw.members.get(id)!.roles.includes(w.roles.vip.id)).length };
}

describe("a busy Discord", () => {
  it("waits out 429s and still does each step once", async () => {
    const random = seeded(11);
    trouble = (method) => (method !== "GET" && random() < 0.4 ? again(0.5) : null);
    expect(await approve(2)).toEqual({ status: "done", ok: 2, roles: 2 });
    expect(sent.filter((s) => /^PUT .*\/roles\//.test(s)).length).toBeGreaterThanOrEqual(2);
  }, LIMIT);

  it("rides out a few 500s, and says so when they don't stop", async () => {
    let left = 2;
    trouble = (method, route) => (method === "PUT" && /\/roles\//.test(route) && left-- > 0 ? { status: 502, body: { message: "bad gateway" } } : null);
    expect(await approve(1)).toEqual({ status: "done", ok: 1, roles: 1 });
    trouble = (method, route) => (method === "PUT" && /\/roles\//.test(route) ? { status: 503, body: { message: "unavailable" } } : null);
    w.home.setRoles(w.members.member.id, [w.roles.member.id]);
    expect(await approve(2)).toMatchObject({ status: "failed", ok: 0, roles: 0 });
    const rows = await w.store.actions.recent(w.guild.id, { limit: 10 });
    expect(rows.every((r) => r.status !== "running")).toBe(true);
  }, LIMIT);

  it("finishes a plan whose card can't be edited", async () => {
    trouble = (method, route) => (method === "PATCH" && /\/messages\//.test(route) ? { status: 500, body: { message: "no" } } : null);
    expect(await approve(2)).toEqual({ status: "done", ok: 2, roles: 2 });
  }, LIMIT);

  it("pauses the AI's calls at the trip point, for ten minutes, and never on shared limits", async () => {
    const ask = async (n: number) => {
      const calls = Promise.all(Array.from({ length: n }, () => w.client.rest.get(`/channels/${nextId()}`).catch(() => undefined)));
      expect(await within(calls, 600_000, 1_000)).toBe(true);
    };
    let shared = 50;
    trouble = () => (shared-- > 0 ? again(0.01, "shared") : null);
    await ask(20);
    expect(invalidRequestCount()).toBe(0);
    trouble = () => ({ status: 403, body: { code: 50013, message: "Missing Permissions" } });
    await ask(INVALID_TRIP - 1);
    expect(aiDiscordPausedUntil()).toBeNull();
    await ask(1);
    expect(aiDiscordPausedUntil()).not.toBeNull();
    trouble = () => null;
    const { status, roles } = await approve(1);
    expect({ status, roles }).toEqual({ status: "pending", roles: 0 });
    await vi.advanceTimersByTimeAsync(10 * 60_000 + 1_000);
    expect(await approve(1)).toEqual({ status: "done", ok: 1, roles: 1 });
  }, LIMIT);
});
