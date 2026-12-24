// The PC's clock is wrong, jumps, or passes midnight.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  // claude.ts reads this when it is loaded: its ledger must never be the bot's real one
  process.env.AI_SPEND_FILE = `${process.env.TMPDIR ?? process.env.TEMP ?? "/tmp"}/zaru-stress-clock-${process.pid}.json`;
});

import { logger } from "../../../logger.js";
import { SpendLedger } from "../../claude.js";
import { clearAgentRuntimeForTests } from "../runtime.js";
import { says, scriptedClaude } from "../testing/fake-claude.js";
import { createMemoryStore } from "../testing/memory-store.js";
import { checkVelocity } from "../velocity.js";
import { contextFor, createWorld } from "../testing/fakes.js";
import { askZaru, newProcess, towns, useRuntime, within } from "./harness.js";

const DAY = 86_400_000;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"], now: Date.UTC(2030, 5, 10, 12) });
  for (const level of ["info", "warn", "error", "debug"] as const) vi.spyOn(logger, level).mockImplementation(() => undefined);
  newProcess();
});
afterEach(() => {
  newProcess();
  clearAgentRuntimeForTests();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("the PC's clock", () => {
  it("moves forward: the sleep of a night changes nothing for the next question", async () => {
    const { discord, towns: list } = towns(1, { mods: 1, people: 2 });
    const store = createMemoryStore();
    const registry = useRuntime(store);
    const ask = async () => {
      const asked = askZaru({ discord, store, registry, member: list[0]!.mods[0]!, channel: list[0]!.rooms[0]!, words: "hi", request: scriptedClaude([says("Hello.")]).request });
      expect(await within(asked, 30_000)).toBe(true);
      return asked;
    };
    expect(await ask()).toMatchObject({ ok: true, result: { status: "answered" } });
    vi.setSystemTime(Date.now() + 9 * 3_600_000);
    expect(await ask()).toMatchObject({ ok: true, result: { status: "answered" } });
  });

  it("is minutes off the database's: the speed limits count the same", async () => {
    for (const skew of [-10 * 60_000, 0, 10 * 60_000]) {
      const w = createWorld();
      w.store = createMemoryStore({ now: () => Date.now() + skew });
      const ctx = await contextFor(w, w.members.mod, { store: w.store });
      let passed = 0;
      for (let i = 0; i < 8; i++) {
        const ok = await checkVelocity(ctx, [{ kind: "ban", established: 1, fresh: 0 }]).then(() => true, () => false);
        if (ok) passed++;
      }
      expect(passed, `${skew}`).toBe(4);
      expect(await w.store.holds.active(w.guild.id, w.members.mod.id)).not.toBeNull();
    }
  });

  it("passes midnight: the day's spend starts again once, on disk too", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "zaru-clock-"));
    try {
      let now = Date.UTC(2030, 5, 10, 23, 59, 59);
      const file = path.join(dir, "spend.json");
      const ledger = new SpendLedger(file, () => new Date(now));
      ledger.add(3, "agent");
      now += 2_000;
      expect(ledger.current().usd).toBe(0);
      ledger.add(1, "answer");
      expect(new SpendLedger(file, () => new Date(now)).current()).toMatchObject({ usd: 1, calls: 1 });
      now += DAY;
      expect(new SpendLedger(file, () => new Date(now)).current().usd).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
