// The server's AI settings in memory: what counts as saved, what as unknown, and for how long a copy is good.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { aiPolicySchema, modeFits, readPolicy, trimPolicy, type AiPolicy } from "@knox/config";
import { aiPolicies } from "@knox/db";
import { logger } from "../../../logger.js";
import { SETTINGS_LOADING_REASON } from "../../../permissions/resolve.js";
import { createWorld, type World } from "../testing/fakes.js";
import { forgetGovernance, listsPaused, loadGovernance, onList, peekGovernance, peekPolicy, policyFor, refreshGovernance, unknownLine } from "./policy-cache.js";

let w: World;
beforeEach(() => {
  w = createWorld();
  vi.spyOn(logger, "warn").mockImplementation(() => undefined);
  vi.spyOn(logger, "error").mockImplementation(() => undefined);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const row = (policy: object, over: object = {}) => ({ guildId: w.guild.id, policy, version: 3, ownerId: w.guild.ownerId, ownerTold: null, updatedBy: "1", updatedAt: new Date(), ...over });
const saved = (policy: object, over: object = {}) => void w.db.rows.set(aiPolicies, [row(policy, over)]);
const load = () => loadGovernance(w.client, w.guild.id);

describe("the shape", () => {
  it("stores only what differs from the defaults, and reads it back", () => {
    const all = aiPolicySchema.parse({});
    expect(trimPolicy(all)).toEqual({});
    const changed: AiPolicy = { ...all, mode: "staff", mfaTrustedRoleIds: [] };
    expect(trimPolicy(changed)).toEqual({ mode: "staff", mfaTrustedRoleIds: [] });
    expect(readPolicy(trimPolicy(changed))).toEqual({ ok: true, policy: changed });
  });

  it("tells a key it doesn't know from a value it can't read", () => {
    expect(readPolicy({ mode: "off", askFirst: true })).toEqual({ ok: false, why: "newer", keys: ["askFirst"] });
    expect(readPolicy({ mode: "loud", askFirst: true })).toMatchObject({ ok: false, why: "unreadable" });
    expect(readPolicy({ coOwnerIds: ["me"] })).toMatchObject({ ok: false, why: "unreadable" });
  });

  it("an admin goes up to what the owner chose, and no further", () => {
    const fits = (limit: "on" | "answers" | "staff" | "off") => (["on", "answers", "staff", "off"] as const).filter((mode) => modeFits(mode, limit));
    expect(fits("on")).toEqual(["on", "answers", "staff", "off"]);
    expect(fits("answers")).toEqual(["answers", "off"]);
    expect(fits("staff")).toEqual(["staff", "off"]);
    expect(fits("off")).toEqual(["off"]);
  });
});

describe("reading them", () => {
  it("no row, and no table yet, are the defaults", async () => {
    expect(await load()).toMatchObject({ version: 0, policy: { mode: "on", coOwnerIds: [] } });
    forgetGovernance(w.client, w.guild.id);
    vi.spyOn(w.client.db, "select").mockImplementation(() => {
      throw Object.assign(new Error("relation does not exist"), { code: "42P01" });
    });
    expect((await load())?.version).toBe(0);
  });

  it("a database that is down leaves them unknown, and the next question tries again", async () => {
    w.db.failing.on = true;
    expect(await load()).toBeNull();
    expect(peekPolicy(w.guild)).toBeNull();
    w.db.failing.on = false;
    saved({ mode: "off" });
    expect((await load())?.policy.mode).toBe("off");
  });

  it("one that never answers costs two seconds, and doesn't keep the next question from being asked", async () => {
    vi.useFakeTimers();
    const select = vi.spyOn(w.client.db, "select").mockReturnValue({ from: () => ({ where: () => new Promise(() => undefined) }) } as never);
    const waiting = load();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await waiting).toBeNull();
    select.mockRestore();
    expect((await load())?.version).toBe(0);
  });

  it("a newer version's settings are unknown, with a line of their own for staff and one entry in the log", async () => {
    saved({ mode: "on", askFirst: true });
    expect(await load()).toBeNull();
    expect(unknownLine(w.client, w.guild.id, true)).toMatch(/newer version of ZARU/);
    expect(unknownLine(w.client, w.guild.id, false)).toBe(SETTINGS_LOADING_REASON);
    await refreshGovernance(w.client);
    expect(vi.mocked(logger.error).mock.calls.map(([fields]) => (fields as unknown as { keys: string[] }).keys)).toEqual([["askFirst"]]);
  });

  it("are read once for several questions, and again after a change or a minute", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const select = vi.spyOn(w.client.db, "select");
    await Promise.all([load(), load(), load()]);
    expect(select).toHaveBeenCalledTimes(1);
    forgetGovernance(w.client, w.guild.id);
    expect(peekGovernance(w.client, w.guild.id)).toBeNull();
    await load();
    vi.setSystemTime(Date.now() + 61_000);
    expect(peekGovernance(w.client, w.guild.id)).toBeNull();
    await load();
    expect(select).toHaveBeenCalledTimes(3);
  });

  it("a read that began before a change is not kept", async () => {
    let answer = (_rows: unknown[]): void => undefined;
    const select = vi.spyOn(w.client.db, "select").mockReturnValue({ from: () => ({ where: () => new Promise((resolve) => (answer = resolve)) }) } as never);
    const old = load();
    await vi.waitFor(() => expect(select).toHaveBeenCalled());
    forgetGovernance(w.client, w.guild.id);
    answer([row({ mode: "on" })]);
    await old;
    expect(peekGovernance(w.client, w.guild.id)).toBeNull();
  });

  it("the tick reads every server's at once", async () => {
    saved({ mode: "answers" });
    const select = vi.spyOn(w.client.db, "select");
    await refreshGovernance(w.client);
    expect(select).toHaveBeenCalledTimes(1);
    expect([w.guild.id, w.away.guild.id].map((id) => peekGovernance(w.client, id)?.policy.mode)).toEqual(["answers", "on"]);
  });
});

describe("what counts now", () => {
  it("a new owner of the server pauses the co-owners and trusted roles, and nothing else", async () => {
    saved({ mode: "answers", coOwnerIds: [w.members.admin.id], mfaTrustedRoleIds: [w.roles.mod.id] }, { ownerId: w.members.boss.id });
    const governance = (await load())!;
    expect(listsPaused(w.guild, governance)).toBe(true);
    expect(policyFor(w.guild, governance)).toMatchObject({ mode: "answers", coOwnerIds: [], mfaTrustedRoleIds: [] });
    // a list nobody ever saved still follows the line in .env
    expect(policyFor(w.guild, { ...governance, policy: { ...governance.policy, mfaTrustedRoleIds: null } }).mfaTrustedRoleIds).toBeNull();
    expect(policyFor(w.guild, { ...governance, ownerId: w.guild.ownerId }).coOwnerIds).toEqual([w.members.admin.id]);
  });

  it("a list of channels covers threads and what is in a category", () => {
    const { general, category, staff } = w.channels;
    const on = (ids: string[], id: string) => onList(ids, w.guild, id);
    expect([general.id, w.threads.open.id, staff.id].map((id) => on([general.id], id))).toEqual([true, true, false]);
    expect([general.id, w.threads.open.id, category.id, staff.id].map((id) => on([category.id], id))).toEqual([true, true, true, false]);
    // a place nobody knows counts as listed, unless nothing is
    expect([on([general.id], "123"), on([], "123")]).toEqual([true, false]);
  });
});
