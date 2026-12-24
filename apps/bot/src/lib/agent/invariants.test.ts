// What must hold for the tools ZARU's AI really has (design.md §4.7): what each kind of person's turn may hold, that no
// argument gets around a check, and that the lists stay small enough. The rules of single tools and of the loop are
// tested where they live; these look at the whole set, so a new tool can't slip past them. The exact counts and names are
// about the core's own tools: what an area adds (areas/index.ts) is counted in that area's test, and every rule here holds
// for it too.
import fs from "node:fs";
import path from "node:path";
import { PERSONAL_TOOLS } from "@knox/config";
import type { KnoxRank } from "@knox/shared";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { areaTools } from "./areas/index.js";
import { createRegistry, strictToolNames, validateToolDefinition } from "./registry.js";
import { AGENT_TOOLS } from "./tools/index.js";
import type { AgentMode, AnyAgentTool, ApiFlags, ToolSet } from "./types.js";

vi.hoisted(() => {
  process.env.AI_SPEND_FILE = `${process.env.TMPDIR ?? process.env.TEMP ?? "/tmp"}/zaru-invariants-${process.pid}.json`;
});

const tools = AGENT_TOOLS as readonly AnyAgentTool[];
const registry = createRegistry(tools, { env: {} });
const FLAGS: ApiFlags = { strict: true, web: true, fallbacks: true } as ApiFlags;
const toolset = (mode: AgentMode, rank: KnoxRank): ToolSet => registry.toolset(mode, rank, { search: true, fetch: true }, FLAGS);
const names = (list: readonly AnyAgentTool[]): string[] => list.map((tool) => tool.name).sort();
const writes = (list: readonly AnyAgentTool[]) => list.filter((tool) => tool.risk !== "read");

const ofAnArea = new Set(areaTools.map((tool) => tool.name));
const core = (list: readonly AnyAgentTool[]) => list.filter((tool) => !ofAnArea.has(tool.name));

/** the asker's own things, which are all that an answer may change */
const OWN_THINGS = ["my_memory", "my_reminders"];
const notOwn = (list: readonly AnyAgentTool[]): string[] => names(list).filter((name) => !PERSONAL_TOOLS.has(name));
const RANKS: readonly KnoxRank[] = ["member", "dj", "mod", "admin", "owner"];

describe("the tools ZARU has", () => {
  it("are 78 without the areas', each with its own name and a valid definition", () => {
    expect(core(tools)).toHaveLength(78);
    expect(new Set(tools.map((tool) => tool.name)).size).toBe(tools.length);
    expect(tools.flatMap((tool) => validateToolDefinition(tool).map((problem) => `${tool.name}: ${problem}`))).toEqual([]);
  });

  it("refuse every argument they don't know", () => {
    for (const tool of tools) {
      const read = tool.input.safeParse({ surely_unknown: true });
      const issues = read.success ? [] : read.error.issues.map((issue) => issue.code);
      expect([tool.name, issues.includes("unrecognized_keys")]).toEqual([tool.name, true]);
    }
  });

  it("take no argument that approves, skips a check or speaks for someone else", () => {
    const asked = tools.flatMap((tool) => Object.keys(tool.inputSchema.properties).map((name) => `${tool.name}.${name}`));
    expect(asked.filter((name) => /approv|confirm|force|override|bypass|dry_?run|as_user|on_behalf|requester_id|asker/i.test(name))).toEqual([]);
    expect(names(tools).filter((name) => /approve|confirm/.test(name))).toEqual([]);
  });
});

describe("a member's turn", () => {
  it("writes nothing but the asker's own reminders and notes", () => {
    for (const rank of RANKS) {
      const set = toolset("answer", rank);
      expect([rank, names(core(writes(set.tools)))]).toEqual([rank, OWN_THINGS]);
      expect([rank, notOwn(writes(set.tools))]).toEqual([rank, []]);
      expect(writes(set.tools).every((tool) => tool.targetRule === "self_only")).toBe(true);
    }
  });

  it("holds the same 19 tools for a member and a DJ", () => {
    expect(names(core(toolset("answer", "member").tools))).toEqual(
      ["server_overview", "list_channels", "channel_info", "who_can_see", "list_roles", "role_info", "member_info", "read_messages", "server_stats", "list_events", "find_command", "check_link", "server_faq", "staff_list", "my_status", "list_server_items", "voice_overview", ...OWN_THINGS].sort(),
    );
    expect(names(toolset("answer", "dj").tools)).toEqual(names(toolset("answer", "member").tools));
  });
});

describe("a staff turn", () => {
  it("changes the server only from mod up", () => {
    const open = writes(tools).filter((tool) => !["mod", "admin", "owner"].includes(tool.minRank));
    const inAnswers = writes(tools).filter((tool) => tool.modes.includes("answer"));
    for (const list of [open, inAnswers]) {
      expect(names(core(list))).toEqual(OWN_THINGS);
      expect(notOwn(list)).toEqual([]);
    }
    // someone below mod who lands in a staff turn finds no way to change anything either
    for (const rank of ["member", "dj"] as const) expect(notOwn(writes(toolset("agent", rank).tools))).toEqual([]);
  });

  it("grows with the rank, never the other way", () => {
    const [mod, admin, owner] = (["mod", "admin", "owner"] as const).map((rank) => new Set(names(toolset("agent", rank).tools)));
    expect((["mod", "admin", "owner"] as const).map((rank) => core(toolset("agent", rank).tools).length)).toEqual([52, 78, 78]);
    expect([...mod!].filter((name) => !admin!.has(name))).toEqual([]);
    // what members have, staff have too, but for the button that takes a member to staff
    expect(names(toolset("answer", "member").tools).filter((name) => !admin!.has(name))).toEqual(["contact_staff"]);
  });

  it("can be blocked with /safety wherever a slash command does the same", () => {
    const of = (name: string) => registry.get(name)!.commands;
    for (const [tool, command] of [["ban_user", "ban"], ["unban_user", "unban"], ["kick_member", "kick"], ["timeout_member", "mute"], ["warn_member", "warn"], ["purge_messages", "purge"], ["lock_channel", "lock"], ["quarantine_member", "quarantine"], ["giveaway", "giveaway"]] as const) {
      expect([tool, of(tool).includes(command)]).toEqual([tool, true]);
    }
  });

  it("binds long lists of ids only where they are checked again before they are used", () => {
    const bound = tools.filter((tool) => tool.bindsIds);
    expect(bound.length).toBeGreaterThan(0);
    expect(bound.filter((tool) => typeof tool.recheck !== "function").map((tool) => tool.name)).toEqual([]);
  });

  it("offers no setting of the anti-nuke", () => {
    // every word a tool may be called with, wherever it stands in the schema
    const enums = (value: unknown): string[] => (value && typeof value === "object" ? Object.entries(value).flatMap(([key, inner]) => (key === "enum" ? (inner as string[]) : enums(inner))) : []);
    const words = writes(tools).flatMap((tool) => enums(tool.inputSchema.properties));
    expect(words.length).toBeGreaterThan(50);
    expect(words.filter((word) => /nuke/i.test(String(word)))).toEqual([]);
  });
});

describe("what a request carries", () => {
  /** a deterministic estimate: Claude's tokenizer needs about one token for 3.5 characters of these definitions */
  const estimate = (set: ToolSet): number => Math.ceil(JSON.stringify(set.api).length / 3.5);

  it("stays within its token budget and the strict limit", () => {
    const sizes = (
      [
        ["answer", "member", 8_000, 2],
        ["answer", "owner", 8_000, 2],
        ["agent", "mod", 16_000, 14],
        ["agent", "admin", 22_000, 20],
        ["agent", "owner", 22_000, 20],
      ] as const
    ).map(([mode, rank, budget, strict]) => {
      const set = toolset(mode, rank);
      return { who: `${mode} ${rank}`, fits: estimate(set) <= budget, strict: strictToolNames(set).length === strict, web: set.api.length - set.tools.length };
    });
    expect(sizes.filter((size) => !size.fits || !size.strict || size.web !== 2)).toEqual([]);
  });

  it("is the same every time, so it is read from the cache", () => {
    const again = createRegistry([...tools].reverse(), { env: {} });
    for (const [mode, rank] of [["answer", "member"], ["agent", "mod"], ["agent", "admin"]] as const) {
      expect(JSON.stringify(again.toolset(mode, rank, { search: true, fetch: true }, FLAGS).api)).toBe(JSON.stringify(toolset(mode, rank).api));
    }
  });
});

describe("the tools' code", () => {
  const files: Array<{ name: string; code: string }> = [];
  beforeEach(() => {
    if (files.length) return;
    const visit = (dir: string): void => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const file = path.join(dir, entry.name);
        if (entry.isDirectory()) visit(file);
        else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) files.push({ name: path.relative(import.meta.dirname, file), code: fs.readFileSync(file, "utf8").replace(/\/\*[\s\S]*?\*\/|(?<!:)\/\/.*$/gm, "") });
      }
    };
    visit(path.join(import.meta.dirname, "tools"));
  });
  afterAll(() => void (files.length = 0));
  const where = (pattern: RegExp): string[] => files.filter(({ code }) => pattern.test(code)).map(({ name }) => name);

  it("opens no connection of its own", () => {
    expect(files.length).toBeGreaterThan(20);
    expect(where(/(?<![.\w])fetch\s*\(|globalThis\.fetch|from\s+["'](?:undici|axios|(?:node:)?(?:https?|http2|net|tls|dgram|child_process))["']|import\(\s*["'](?:undici|(?:node:)?(?:https?|net|child_process))["']/)).toEqual([]);
  });

  it("never lets a message ping everyone by itself", () => {
    expect(where(/parse:\s*\[[^\]]*["']everyone["']/)).toEqual([]);
  });

  it("reaches Claude through nothing but the loop", () => {
    expect(where(/@anthropic-ai\/sdk["'](?![^\n]*type)|askClaude|claudeToolRequest/).filter((name) => !/import type/.test(files.find((f) => f.name === name)!.code))).toEqual([]);
  });
});
