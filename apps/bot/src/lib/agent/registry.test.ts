import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { STRICT_BUDGET, createRegistry, jsonRoundTripProblems, lowerEnum, maxRisk, p, readTool, strictToolNames, toolSchema, validateToolDefinition } from "./registry.js";
import { stepEffect } from "./policy.js";
import { fakeTool } from "./testing/fakes.js";
import type { ApiFlags } from "./types.js";

const FLAGS: ApiFlags = { strict: true, web: true, fallbacks: true };
const WEB = { search: true, fetch: true };
const env = {};
const lookup = (name: string, over: object = {}) =>
  readTool({
    name,
    group: "lookup",
    description: "Looks something up.",
    inputSchema: toolSchema({ query: p.str("what") }),
    input: z.object({ query: z.string() }).strict(),
    modes: ["agent", "answer"],
    minRank: "member",
    askerPerms: [],
    botPerms: [],
    run: async () => ({ ok: true, summary: "found" }),
    ...over,
  });

describe("validateToolDefinition", () => {
  it("accepts a sound write tool and a read tool", () => {
    expect(validateToolDefinition(fakeTool())).toEqual([]);
    expect(validateToolDefinition(lookup("find_thing"))).toEqual([]);
  });

  it.each<[string, Parameters<typeof fakeTool>[0], RegExp]>([
    ["a bad name", { name: "Bad Name" }, /name/],
    ["an empty description", { description: " " }, /description is empty/],
    ["an unknown permission", { botPerms: ["FlyPlanes" as never] }, /not a Discord permission/],
    ["strict with a list", { strict: true, inputSchema: toolSchema({ id: p.strs("x") }) }, /strict tool has at most 6 arguments and no lists/],
    ["strict with many arguments", { strict: true, inputSchema: toolSchema(Object.fromEntries([..."abcdefg"].map((name) => [name, p.str("x")]))) }, /strict tool has at most 6 arguments/],
    ["bound ids without recheck", { bindsIds: true }, /recheck/],
    ["prepareUndo without undo", { prepareUndo: async () => ({ input: null, summary: "", risk: "low", targets: [] }) }, /come together/],
    ["a server-changing tool for members", { modes: ["agent", "answer"] }, /self_only/],
    ["an input that accepts unknown keys", { input: z.object({ id: z.string() }) }, /\.strict\(\)/],
    ["an input that passes unknown keys through", { input: z.object({ id: z.string() }).passthrough() }, /\.strict\(\)/],
    ["zod and schema that disagree", { input: z.object({ other: z.string() }).strict() }, /doesn't declare/],
    ["a property that isn't required", { inputSchema: { type: "object", properties: { id: p.str("x"), extra: p.str("y") }, required: ["id"], additionalProperties: false } }, /required is missing extra/],
    ["a schema open to extra keys", { inputSchema: { ...toolSchema({ id: p.str("x") }), additionalProperties: true as never } }, /additionalProperties/],
    ["a length keyword", { inputSchema: toolSchema({ id: { type: "string", description: "x", maxLength: 3 } as never }) }, /maxLength/],
    ["an enum over 40 values", { inputSchema: toolSchema({ id: p.str("x", Array.from({ length: 41 }, (_, i) => `v${i}`)) }) }, /41 values/],
  ])("refuses %s", (_name, over, problem) => {
    expect(validateToolDefinition(fakeTool(over)).join("\n")).toMatch(problem);
  });

  it("accepts an enum of exactly 40 values", () => {
    expect(validateToolDefinition(fakeTool({ inputSchema: toolSchema({ id: p.str("x", Array.from({ length: 40 }, (_, i) => `v${i}`)) }) }))).toEqual([]);
  });
});

describe("createRegistry", () => {
  it("throws on duplicate names and, by default, on a bad tool", () => {
    expect(() => createRegistry([fakeTool(), fakeTool()], { env })).toThrow(/two agent tools/);
    expect(() => createRegistry([fakeTool({ bindsIds: true })], { env })).toThrow(/recheck/);
  });

  it("drops and logs a bad tool in production", () => {
    const error = vi.fn();
    const registry = createRegistry([fakeTool(), fakeTool({ name: "broken_tool", bindsIds: true })], { env, onInvalid: "drop", log: { error } as never });
    expect(registry.all().map((t) => t.name)).toEqual(["fake_poke"]);
    expect(error).toHaveBeenCalledWith(expect.objectContaining({ tool: "broken_tool" }), expect.any(String));
  });

  it("finds a tool by exact name, then ignoring case", () => {
    const registry = createRegistry([fakeTool()], { env });
    expect(registry.get("fake_poke")?.name).toBe("fake_poke");
    expect(registry.get("Fake_Poke")?.name).toBe("fake_poke");
    expect(registry.get("nope")).toBeUndefined();
  });

  it("returns the same frozen array for the same arguments", () => {
    const registry = createRegistry([lookup("b_tool"), fakeTool(), lookup("a_tool")], { env });
    const one = registry.toolset("agent", "mod", WEB, FLAGS);
    const two = registry.toolset("agent", "mod", { ...WEB }, { ...FLAGS });
    expect(two.api).toBe(one.api);
    expect(Object.isFrozen(one.api)).toBe(true);
    expect(one.tools.map((t) => t.name)).toEqual(["a_tool", "b_tool", "fake_poke"]);
    const again = createRegistry([lookup("a_tool"), lookup("b_tool"), fakeTool()], { env }).toolset("agent", "mod", WEB, FLAGS);
    expect(JSON.stringify(again.api)).toBe(JSON.stringify(one.api));
  });

  it("shows members no server-changing tool, and each rank only its own", () => {
    const registry = createRegistry([lookup("look_up"), fakeTool(), fakeTool({ name: "admin_poke", minRank: "admin" })], { env });
    const names = (mode: "agent" | "answer", rank: "member" | "mod" | "admin") => registry.toolset(mode, rank, WEB, FLAGS).tools.map((t) => t.name);
    expect(names("answer", "member")).toEqual(["look_up"]);
    expect(names("agent", "mod")).toEqual(["fake_poke", "look_up"]);
    expect(names("agent", "admin")).toEqual(["admin_poke", "fake_poke", "look_up"]);
  });

  it("asks for few strict tools, and keeps the important ones", () => {
    const many = Array.from({ length: 30 }, (_, i) => lookup(`tool_${String(i).padStart(2, "0")}`, { strict: true }));
    const registry = createRegistry([...many, fakeTool({ name: "ban_user", strict: true })], { env });
    const strict = strictToolNames(registry.toolset("agent", "owner", WEB, FLAGS));
    expect(strict).toHaveLength(STRICT_BUDGET);
    expect(strict).toContain("ban_user");
    expect(strictToolNames(registry.toolset("agent", "owner", WEB, { ...FLAGS, strict: false }))).toEqual([]);
    expect(strictToolNames(createRegistry(many, { env, strictBudget: 99 }).toolset("agent", "owner", WEB, FLAGS))).toHaveLength(STRICT_BUDGET);
  });

  it("sends the web tools with links only from the asker and from search", () => {
    const api = createRegistry([], { env }).toolset("agent", "mod", WEB, FLAGS).api as any[];
    const search = api.find((t) => t.name === "web_search");
    const fetch = api.find((t) => t.name === "web_fetch");
    expect(search).toMatchObject({ type: "web_search_20260318", user_location: { type: "approximate", country: "IN", timezone: "Asia/Kolkata" } });
    expect(search.max_uses).toBeGreaterThan(0);
    // called by Claude itself, never from code it writes, in both modes
    const answer = createRegistry([], { env }).toolset("answer", "member", WEB, FLAGS).api as any[];
    for (const tool of [...api, ...answer]) expect(tool.allowed_callers, tool.name).toEqual(["direct"]);
    expect(answer).toHaveLength(2);
    expect(fetch).toMatchObject({ type: "web_fetch_20260318", url_sources: { user_input: { type: "all" }, client_tool_results: { type: "none" }, server_tool_results: { type: "all" } } });
    expect(api.at(-1)!.name).toBe("web_fetch");
  });

  it("leaves web tools out when asked, when the API refused them, or with AI_WEB=off", () => {
    const names = (e: object, web = WEB, flags = FLAGS) => createRegistry([], { env: e as never }).toolset("agent", "mod", web, flags).api.length;
    expect(names({}, { search: true, fetch: false })).toBe(1);
    expect(names({}, WEB, { ...FLAGS, web: false })).toBe(0);
    expect(names({ AI_WEB: "off" })).toBe(0);
  });
});

describe("helpers", () => {
  it("maxRisk, lowerEnum and readTool", async () => {
    expect(maxRisk("low", "confirm")).toBe("confirm");
    expect(maxRisk("low", "read")).toBe("low");
    const mode = lowerEnum(["on", "off"]);
    expect(mode.parse(" ON ")).toBe("on");
    expect(mode.safeParse("maybe").success).toBe(false);
    expect(await lookup("x_tool").prepare({ query: "a" }, {} as never)).toMatchObject({ risk: "read", targets: [], input: { query: "a" } });
  });

  it("finds what a prepared step would lose on its way through JSON", async () => {
    const good = await fakeTool().prepare({ id: "1" }, {} as never);
    expect(jsonRoundTripProblems(good)).toEqual([]);
    expect(JSON.parse(JSON.stringify(good))).toEqual(good);
    expect(jsonRoundTripProblems({ a: undefined, b: [1n], c: new Date(0), d: NaN, e: stepEffect({}) })).toEqual(["$.a is undefined", "$.b[0] is bigint", "$.c is a Date", "$.d is NaN"]);
  });
});
