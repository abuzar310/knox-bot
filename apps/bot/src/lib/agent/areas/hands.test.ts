import { afterEach, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  process.env.LOG_LEVEL = "silent";
});

import { AGENT_TOOLS } from "../tools/index.js";
import { createRegistry } from "../registry.js";
import { clearAgentRuntimeForTests } from "../runtime.js";
import { hands } from "./hands.js";

afterEach(clearAgentRuntimeForTests);

const flags = { strict: true, web: true, fallbacks: true };
const listFor = (mode: "agent" | "answer", rank: "member" | "mod" | "admin" | "owner") => createRegistry(AGENT_TOOLS, { onInvalid: "throw", env: {} }).toolset(mode, rank, { search: true, fetch: true }, flags);
const tokens = (tools: readonly object[]) => Math.ceil(JSON.stringify(tools).length / 3.5);
const named = (rank: "mod" | "admin", names: readonly string[]) => listFor("agent", rank).api.filter((tool) => "name" in tool && names.includes(tool.name));

const FOR_MODS = ["members_bulk", "dm_member", "voice_move_all", "manage_case", "edit_thread"];

describe("the tools of the area hands", () => {
  it("are six, for staff turns only; events are for admins, as creating one is", () => {
    const names = hands.tools!.map((tool) => tool.name);
    expect(names).toEqual([...FOR_MODS, "edit_event"]);
    const has = (mode: "agent" | "answer", rank: Parameters<typeof listFor>[1]) => names.filter((name) => listFor(mode, rank).byName.has(name));
    expect(has("agent", "mod")).toEqual(FOR_MODS);
    for (const rank of ["admin", "owner"] as const) expect(has("agent", rank)).toEqual(names);
    expect(has("answer", "member")).toEqual([]);
  });

  it("take at most 2,000 tokens of the admin list, with what the changed inputs added", () => {
    const mine = named("admin", hands.tools!.map((tool) => tool.name));
    expect(mine).toHaveLength(6);
    // these three took 718 tokens before a kick could delete messages, a purge reach every channel and a thread be a forum post
    const grown = tokens(named("admin", ["kick_member", "purge_messages", "create_thread"])) - 718;
    expect(tokens(mine) + grown).toBeLessThanOrEqual(2_000);
    expect(tokens(listFor("agent", "mod").api)).toBeLessThan(16_000);
  });
});
