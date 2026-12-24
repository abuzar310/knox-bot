// How the core asks the areas. The seven areas are stand-ins here, so these rules hold whatever an area does; the last
// part looks at the real ones: their names, their press words and who may ask them.
import fs from "node:fs";
import path from "node:path";
import { ActionRowBuilder, ButtonBuilder, ButtonStyle } from "discord.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const stand = vi.hoisted(() => {
  process.env.LOG_LEVEL = "silent";
  process.env.AI_SPEND_FILE = `${process.env.TMPDIR ?? process.env.TEMP ?? "/tmp"}/zaru-areas-${process.pid}.json`;
  return (name: string) => () => ({ [name]: { name } });
});
vi.mock("./cards.js", stand("cards"));
vi.mock("./answers.js", stand("answers"));
vi.mock("./web.js", stand("web"));
vi.mock("./knowledge.js", stand("knowledge"));
vi.mock("./hands.js", stand("hands"));
vi.mock("./control.js", stand("control"));
vi.mock("./recovery.js", stand("recovery"));

import type { KnoxClient } from "../../../client.js";
import { logger } from "../../../logger.js";
import { systemFor } from "../context/prompts.js";
import { aiAllowed, aiStaysOut, hiddenAuthors, resetReachForTests, type ReachRules } from "../reach.js";
import { createRegistry } from "../registry.js";
import { fakeTool } from "../testing/fakes.js";
import { CONTENT_TOOLS } from "../tools/content/index.js";
import { AGENT_TOOLS } from "../tools/index.js";
import { MEMBER_TOOLS } from "../tools/members/index.js";
import { READ_TOOLS } from "../tools/read/index.js";
import type { ApiFlags } from "../types.js";
import { UNDO_TOOLS } from "../ui/undo-tools.js";
import { AREAS, afterAnswer, areaTools, beforeTurn, flushAreas, headerLines, initAreas, personalAreas, pressOf, resetAreasForTests, runAreaJobs, startAreas, startReach, stopAreas, underAnswer } from "./index.js";
import type { AgentArea, AreaPress, TurnEnd, TurnStart } from "./types.js";

const client = {} as KnoxClient;
const start = {} as TurnStart;
const end = {} as TurnEnd;
let errors: ReturnType<typeof vi.spyOn>;

type Name = AgentArea["name"];
type Hooks = Partial<Omit<AgentArea, "name">>;
/** gives an area these hooks for one test */
const plug = (name: Name, hooks: Hooks): void => void Object.assign(AREAS.find((area) => area.name === name)!, hooks);
const fails = (): never => {
  throw new Error("broken");
};
const hangs = () => new Promise<never>(() => undefined);
const failed = (): Array<[string, string]> => (errors.mock.calls as unknown as Array<[{ area: string; what: string }]>).map(([entry]) => [entry.area, entry.what]);
/** runs this while time passes, and says how long it took */
async function took(work: Promise<unknown>): Promise<number> {
  const from = Date.now();
  let at: number | null = null;
  void work.then(() => (at = Date.now()));
  for (let i = 0; i < 1_000 && at === null; i++) await vi.advanceTimersByTimeAsync(100);
  return at! - from;
}

beforeEach(() => {
  vi.useFakeTimers({ now: Date.UTC(2026, 11, 24, 10, 0, 0) });
  errors = vi.spyOn(logger, "error").mockImplementation(() => undefined);
  resetAreasForTests();
  resetReachForTests();
});
afterEach(() => {
  for (const area of AREAS) for (const hook of Object.keys(area)) if (hook !== "name") delete (area as Record<string, unknown>)[hook];
  resetReachForTests();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("seven empty areas", () => {
  const FLAGS = { strict: true, web: true, fallbacks: true } as ApiFlags;

  it("add nothing: the tools, the prompts and what a turn hears of them", async () => {
    const own = [...READ_TOOLS, ...MEMBER_TOOLS, ...CONTENT_TOOLS, ...UNDO_TOOLS];
    expect(AREAS).toHaveLength(7);
    expect(areaTools).toEqual([]);
    expect(AGENT_TOOLS).toHaveLength(own.length);
    expect(AGENT_TOOLS.every((tool, i) => tool === own[i])).toBe(true);
    for (const [mode, rank] of [["answer", "member"], ["agent", "mod"], ["agent", "owner"]] as const) {
      const sent = (tools: typeof AGENT_TOOLS) => JSON.stringify([systemFor(mode), createRegistry(tools, { env: {} }).toolset(mode, rank, { search: true, fetch: true }, FLAGS).api]);
      expect(sent(AGENT_TOOLS) === sent(own)).toBe(true);
    }
    expect(await beforeTurn(start)).toBeNull();
    expect(await headerLines(start)).toEqual([]);
    expect(underAnswer(end)).toBeNull();
    expect(pressOf("knox:ai:go:1")).toBeNull();
    expect(personalAreas()).toEqual([]);
  });
});

describe("tools", () => {
  it("of an area come after the core's own", async () => {
    vi.resetModules();
    const extra = fakeTool({ name: "area_tool" });
    vi.doMock("./hands.js", () => ({ hands: { name: "hands", tools: [extra] } }));
    try {
      const { AGENT_TOOLS: all } = await import("../tools/index.js");
      expect(all).toHaveLength(AGENT_TOOLS.length + 1);
      expect(all.at(-1)).toBe(extra);
    } finally {
      vi.doMock("./hands.js", stand("hands"));
      vi.resetModules();
    }
  });
});

describe("a press", () => {
  it("goes to the area that has its first word, with what follows it", async () => {
    const run = vi.fn(async () => undefined);
    plug("cards", { presses: { edit: { run } } });
    plug("control", { presses: { pol: { run, always: true } } });
    const press = {} as AreaPress;
    const edit = pressOf("knox:ai:edit:k3f9:2");
    expect(edit!.always).toBe(false);
    await edit!.run(press, client);
    expect(run).toHaveBeenLastCalledWith(press, ["k3f9", "2"], client);
    const pol = pressOf("knox:ai:pol");
    expect(pol!.always).toBe(true);
    await pol!.run(press, client);
    expect(run).toHaveBeenLastCalledWith(press, [], client);
  });

  it("is nobody's without a word that an area has claimed", () => {
    plug("cards", { presses: { edit: { run: async () => undefined } } });
    for (const id of ["knox:ai:", "knox:ai:edits:1", "knox:ai:constructor:1", "knox:ai:toString", "knox:ticket:edit", "edit:1", ""]) expect([id, pressOf(id)]).toEqual([id, null]);
  });
});

describe("before a turn", () => {
  it("the first area with an answer gives it, and no other is asked", async () => {
    const later = vi.fn(async () => ({ say: "later" }));
    plug("cards", { before: async () => null });
    plug("knowledge", { before: async () => ({ say: "It stands in the rules." }) });
    plug("answers", { before: later });
    expect(await beforeTurn(start)).toEqual({ say: "It stands in the rules." });
    expect(later).not.toHaveBeenCalled();
  });

  it("one that throws or takes over two seconds is skipped", async () => {
    plug("cards", { before: fails });
    plug("knowledge", { before: hangs });
    plug("recovery", { before: async () => ({ say: "here" }) });
    const asked = beforeTurn(start);
    expect(await took(asked)).toBeLessThanOrEqual(2_100);
    expect(await asked).toEqual({ say: "here" });
    expect(failed()).toEqual([["cards", "before"], ["knowledge", "before"]]);
  });
});

describe("lines for the context", () => {
  it("come in a fixed order, whoever is quickest, and without the areas that fail", async () => {
    plug("cards", { header: () => new Promise((resolve) => setTimeout(() => resolve(["first", "second"]), 1_000)) });
    plug("answers", { header: async () => ["third"] });
    plug("web", { header: fails });
    plug("hands", { header: hangs });
    plug("control", { header: async () => [] });
    const asked = headerLines(start);
    // all at once: a slow one costs its time only once
    expect(await took(asked)).toBeLessThanOrEqual(2_100);
    expect(await asked).toEqual(["first", "second", "third"]);
    expect(failed()).toEqual([["web", "header"], ["hands", "header"]]);
  });
});

describe("under an answer", () => {
  const row = (id: string) => new ActionRowBuilder<ButtonBuilder>().addComponents(new ButtonBuilder().setCustomId(id).setLabel("x").setStyle(ButtonStyle.Secondary));
  const ids = (rows: ActionRowBuilder<ButtonBuilder>[]) => rows.map((one) => (one.components[0]!.toJSON() as { custom_id: string }).custom_id);

  it("stands what knowledge says before what answers says, and their small print on one line", async () => {
    plug("answers", { under: async () => ({ rows: [row("a1")], line: "shorter next time?" }) });
    plug("knowledge", { under: async () => ({ rows: [row("k1"), row("k2")], line: "from the server's notes" }) });
    const { rows, line } = (await underAnswer(end))!;
    expect(ids(rows)).toEqual(["k1", "k2", "a1"]);
    expect(line).toBe("from the server's notes · shorter next time?");
  });

  it("fits five rows, and an area without a word or with an error costs nothing", async () => {
    plug("cards", { under: fails });
    plug("knowledge", { under: async () => ({ rows: [1, 2, 3, 4].map((n) => row(`k${n}`)) }) });
    plug("answers", { under: async () => ({ rows: [1, 2, 3].map((n) => row(`a${n}`)), line: "" }) });
    plug("web", { under: async () => null });
    const { rows, ...rest } = (await underAnswer(end))!;
    expect(ids(rows)).toEqual(["k1", "k2", "k3", "k4", "a1"]);
    expect(rest).toEqual({});
    expect(failed()).toEqual([["cards", "under"]]);
  });

  it("every area hears of the messages, also when one before it fails or hangs", async () => {
    const after = vi.fn(async () => undefined);
    plug("cards", { after: fails });
    plug("knowledge", { after: hangs });
    plug("recovery", { after });
    expect(await took(afterAnswer(end, ["1", "2"]))).toBeLessThanOrEqual(5_100);
    expect(after).toHaveBeenCalledWith(end, ["1", "2"]);
    expect(failed()).toEqual([["cards", "after"], ["knowledge", "after"]]);
  });
});

describe("the start and the shutdown", () => {
  it("go through every area in order, whatever one of them does", async () => {
    const calls: string[] = [];
    const note = (what: string) => async () => void calls.push(what);
    plug("cards", { init: fails, start: hangs, stop: fails, flush: fails });
    plug("knowledge", { init: note("init 1"), start: note("start 1"), stop: hangs, flush: hangs });
    plug("recovery", { init: note("init 2"), start: note("start 2"), stop: note("stop"), flush: note("flush") });
    await initAreas(client);
    expect(await took(startAreas(client))).toBeLessThanOrEqual(15_100);
    // the bot has eight seconds to go down
    expect(await took(stopAreas())).toBeLessThanOrEqual(1_100);
    expect(await took(flushAreas())).toBeLessThanOrEqual(2_100);
    expect(calls).toEqual(["init 1", "init 2", "start 1", "start 2", "stop", "flush"]);
    expect(failed().map(([area, what]) => `${area} ${what}`)).toEqual(["cards init", "cards start", "cards stop", "knowledge stop", "cards flush", "knowledge flush"]);
  });
});

describe("the rules of reach.ts", () => {
  const guild = { id: "1" } as never;
  const channel = { id: "2" } as never;
  const state = async () => [await aiAllowed(guild, "memberAnswers", channel), await aiStaysOut(channel), (await hiddenAuthors(guild, "answer", "asker")).has("other")];
  const OPEN = [true, false, false];
  const CLOSED = [false, true, true];
  const rules: ReachRules = { aiAllowed: async () => true, aiStaysOut: async () => false, hiddenAuthors: async () => ({ has: () => false }) };

  it("aren't there without an area that has some", async () => {
    await startReach(client);
    expect(await state()).toEqual(OPEN);
  });

  it("count as closed from the call on until they are there", async () => {
    let give!: (made: ReachRules) => void;
    plug("control", { reach: () => new Promise((resolve) => (give = resolve)) });
    const asked = startReach(client);
    expect(await state()).toEqual(CLOSED);
    give(rules);
    await asked;
    expect(await state()).toEqual(OPEN);
  });

  it("stay closed when they don't come", async () => {
    plug("control", { reach: async () => fails() });
    await startReach(client);
    expect(await state()).toEqual(CLOSED);
    plug("control", { reach: fails });
    await startReach(client);
    expect(await state()).toEqual(CLOSED);
    expect(errors).toHaveBeenCalledTimes(2);
  });
});

describe("jobs", () => {
  const job = (run: () => Promise<void>, over: Partial<NonNullable<AgentArea["jobs"]>[number]> = {}) => ({ name: "tidy", every: "tick" as const, wait: true, run, ...over });
  const at = (day: number, hour: number, minute = 0) => new Date(Date.UTC(2026, 11, day, hour, minute));

  it("run between the start and the shutdown only", async () => {
    const run = vi.fn(async () => undefined);
    plug("web", { jobs: [job(run)] });
    await runAreaJobs(client);
    expect(run).not.toHaveBeenCalled();
    await startAreas(client);
    await runAreaJobs(client);
    expect(run.mock.calls).toEqual([[client]]);
    await stopAreas();
    await runAreaJobs(client);
    // an area that was still starting while the bot went down opens nothing again
    await startAreas(client);
    await runAreaJobs(client);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("run every tick, once an hour or once a day", async () => {
    const [tick, hour, day] = [vi.fn(async () => undefined), vi.fn(async () => undefined), vi.fn(async () => undefined)];
    plug("web", { jobs: [job(tick), job(hour, { name: "hourly", every: "hour" }), job(day, { name: "daily", every: "day" })] });
    await startAreas(client);
    for (const now of [at(24, 10), at(24, 10, 1), at(24, 11), at(24, 23, 59), at(25, 0)]) await runAreaJobs(client, now);
    expect([tick, hour, day].map((run) => run.mock.calls.length)).toEqual([5, 4, 2]);
  });

  it("never overlap with themselves, and hold a tick up only when it should wait", async () => {
    let end!: () => void;
    const long = vi.fn(() => new Promise<void>((resolve) => (end = resolve)));
    const other = vi.fn(async () => undefined);
    plug("web", { jobs: [job(long, { wait: false })] });
    plug("recovery", { jobs: [job(other)] });
    await startAreas(client);
    await runAreaJobs(client);
    await runAreaJobs(client);
    expect([long.mock.calls.length, other.mock.calls.length]).toEqual([1, 2]);
    end();
    await vi.advanceTimersByTimeAsync(0);
    await runAreaJobs(client);
    expect(long).toHaveBeenCalledTimes(2);
  });

  it("that don't end let the others go on after a while, and still never run twice at once", async () => {
    vi.spyOn(logger, "warn").mockImplementation(() => undefined);
    const stuck = vi.fn(hangs);
    const other = vi.fn(async () => undefined);
    plug("web", { jobs: [job(stuck)] });
    plug("recovery", { jobs: [job(other)] });
    await startAreas(client);
    // a step of the tick has a minute
    expect(await took(runAreaJobs(client))).toBeLessThan(30_000);
    expect(await took(runAreaJobs(client))).toBeLessThanOrEqual(100);
    expect([stuck.mock.calls.length, other.mock.calls.length]).toEqual([1, 2]);
  });

  it("that fail stop nothing, and a daily one is tried again after an hour", async () => {
    const daily = vi.fn(async () => undefined);
    daily.mockRejectedValueOnce(new Error("no database"));
    const other = vi.fn(async () => undefined);
    plug("web", { jobs: [job(daily, { every: "day" }), job(fails, { name: "broken" })] });
    plug("recovery", { jobs: [job(other)] });
    await startAreas(client);
    for (const [now, runs] of [[at(24, 10), 1], [at(24, 10, 30), 1], [at(24, 11), 2], [at(24, 13), 2]] as const) {
      await runAreaJobs(client, now);
      expect(daily).toHaveBeenCalledTimes(runs);
    }
    expect(other).toHaveBeenCalledTimes(4);
    expect(failed()).toContainEqual(["web", "job tidy"]);
    expect(failed()).toContainEqual(["web", "job broken"]);
  });
});

describe("what is kept about one person", () => {
  it("is asked by the area's name, and an error reaches whoever asked", async () => {
    plug("answers", { personal: { lines: async () => ["language: English"], forget: async () => fails() } });
    const [one, ...rest] = personalAreas();
    expect(rest).toEqual([]);
    expect(one!.name).toBe("answers");
    expect(await one!.personal.lines({} as never, "1", "2")).toEqual(["language: English"]);
    await expect(one!.personal.forget({} as never, "1", "2")).rejects.toThrow("broken");
  });
});

// ───────────────────────────────────────────────────────────── the real areas

describe("the areas as they are", () => {
  const SRC = path.join(import.meta.dirname, "../../..");
  const twice = (list: readonly string[]) => list.filter((one, i) => list.indexOf(one) !== i);
  const real = async (): Promise<AgentArea[]> => {
    const files: Record<Name, () => Promise<object>> = {
      cards: () => vi.importActual("./cards.js"),
      knowledge: () => vi.importActual("./knowledge.js"),
      answers: () => vi.importActual("./answers.js"),
      web: () => vi.importActual("./web.js"),
      hands: () => vi.importActual("./hands.js"),
      control: () => vi.importActual("./control.js"),
      recovery: () => vi.importActual("./recovery.js"),
    };
    expect(Object.keys(files)).toEqual(AREAS.map((area) => area.name));
    return Promise.all(Object.entries(files).map(async ([name, load]) => ((await load()) as Record<string, AgentArea>)[name]!));
  };

  it("carry their own names, and no two claim the same tool, press word or job", async () => {
    const areas = await real();
    expect(areas.map((area) => area.name)).toEqual(AREAS.map((area) => area.name));
    expect(twice([...AGENT_TOOLS, ...areas.flatMap((area) => area.tools ?? [])].map((tool) => tool.name))).toEqual([]);
    // the first six are the core's own (ui/buttons.ts)
    const words = ["ok", "no", "undo", "stop", "show", "lift", ...areas.flatMap((area) => Object.keys(area.presses ?? {}))];
    expect(twice(words)).toEqual([]);
    expect(words.filter((word) => !/^[a-z]{1,8}$/.test(word))).toEqual([]);
    for (const area of areas) expect(twice((area.jobs ?? []).map((one) => one.name))).toEqual([]);
    // reach.ts takes one set of rules
    expect(areas.filter((area) => area.reach).length).toBeLessThanOrEqual(1);
  });

  it("are asked by the core only: never from the context, the loop or a tool", () => {
    const MAY = ["index.ts", "interactions/components.ts", "interactions/modals.ts", "interactions/router.ts", "jobs.ts", "lib/agent/init.ts", "lib/agent/tools/index.ts", "lib/agent/turn.ts", "lib/agent/ui/buttons.ts", "modules/core/commands/privacy.ts"];
    const asking = fs
      .readdirSync(SRC, { recursive: true, encoding: "utf8" })
      .filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts"))
      .filter((name) => {
        const file = path.join(SRC, name);
        const from = [...fs.readFileSync(file, "utf8").matchAll(/["'](\.[^"'\s]+)\.js["']/g)].map((match) => path.resolve(path.dirname(file), match[1]!));
        return from.includes(path.join(import.meta.dirname, "index"));
      })
      .map((name) => name.replaceAll(path.sep, "/"));
    expect(asking).toContain("lib/agent/turn.ts");
    expect(asking.filter((name) => !MAY.includes(name))).toEqual([]);
  });
});
