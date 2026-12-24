// A week of ordinary use on the fake clock: what the process still remembers and which timers still run afterwards.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** every Map and Set ZARU's AI modules make when they load, by the file that made them */
const kept = vi.hoisted(() => {
  const list: Array<{ where: string; thing: { size: number } }> = [];
  for (const name of ["Map", "Set"] as const) {
    const watched: object = new Proxy(globalThis[name] as unknown as new (...args: unknown[]) => { size: number }, {
      construct(real, args, target) {
        const thing = Reflect.construct(real, args, target === watched ? real : target) as { size: number };
        const at = /src\/lib\/(claude|ai-reply-guard|agent\/(?!stress|testing|[\w/-]*\/testing)[\w/-]+)\.ts:(\d+)/.exec(new Error().stack ?? "");
        if (at && list.length < 20_000) list.push({ where: `${at[1]}:${at[2]}`, thing });
        return thing;
      },
    });
    (globalThis as Record<string, unknown>)[name] = watched;
  }
  process.env.AI_SPEND_FILE = `${process.env.TMPDIR ?? process.env.TEMP ?? "/tmp"}/zaru-week-${process.pid}.json`;
  return list;
});

import { logger } from "../../../logger.js";
import { clearAgentRuntimeForTests } from "../runtime.js";
import { calls, says, scriptedClaude, toolUse } from "../testing/fake-claude.js";
import { createMemoryStore } from "../testing/memory-store.js";
import { schedulerLanesForTests } from "../ui/scheduler.js";
import { LIMIT, SCALE, askZaru, newProcess, seeded, towns, useRuntime, within } from "./harness.js";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  for (const level of ["info", "warn", "error", "debug"] as const) vi.spyOn(logger, level).mockImplementation(() => undefined);
  newProcess();
});
afterEach(() => {
  newProcess();
  clearAgentRuntimeForTests();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const WEEK = 7 * 86_400_000;

describe("a week without a restart", () => {
  it("leaves no timer, lane or slot behind, and lists no longer than a busy hour", async () => {
    const own = kept.length;
    const turns = 400 * SCALE;
    const { discord, towns: list } = towns(4, { mods: 3, people: 700, rooms: 25 });
    const store = createMemoryStore();
    const registry = useRuntime(store);
    const random = seeded(21);
    const timers = vi.getTimerCount();
    let answered = 0;
    for (let i = 0; i < turns; i++) {
      const town = list[i % list.length]!;
      const staff = i % 5 === 0;
      const member = staff ? town.mods[Math.floor(random() * 3)]! : town.people[(i * 7) % town.people.length]!;
      const channel = town.rooms[Math.floor(random() * town.rooms.length)]!;
      const claude = scriptedClaude(staff ? [calls(toolUse("lock_channel", { channel: "here", locked: i % 10 === 0, reason: "" })), says("Done.")] : [says("Hello.")]);
      const asked = askZaru({ discord, store, registry, member, channel, words: "zaru, hello", request: claude.request });
      expect(await within(asked, 120_000)).toBe(true);
      if ((await asked).ok) answered++;
      discord.rest.clear();
      await vi.advanceTimersByTimeAsync(WEEK / turns);
    }
    expect(answered).toBeGreaterThan(turns * 0.9);
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(vi.getTimerCount()).toBeLessThanOrEqual(timers);
    expect(schedulerLanesForTests()).toBe(0);
    const sizes = kept.slice(0, own).map(({ where, thing }) => ({ where, size: thing.size })).filter((k) => k.size > 0);
    if (process.env.STRESS_REPORT) console.log(JSON.stringify(sizes.sort((a, b) => b.size - a.size).slice(0, 12)));
    // the hourly allowance remembers who asked: one small entry a person
    for (const { where, size } of sizes) expect(size, where).toBeLessThanOrEqual(where.startsWith("ai-reply-guard") ? 3_000 : 600);
  }, LIMIT);
});
