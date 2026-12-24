// The AI spend file on a PC where other programs open it too: Windows then refuses to read or replace it for a moment.
import fs, { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const refuse = vi.hoisted(() => ({ reads: 0, renames: 0, asked: 0, code: "EBUSY" }));
vi.mock("node:fs", async (original) => {
  const real = await original<typeof import("node:fs")>();
  const refused = () => Object.assign(new Error(`${refuse.code}: resource busy or locked`), { code: refuse.code });
  return {
    ...real,
    readFileSync: (...args: Parameters<typeof fs.readFileSync>) => {
      if (String(args[0]).endsWith("spend.json")) {
        refuse.asked++;
        if (refuse.reads-- > 0) throw refused();
      }
      return real.readFileSync(...args);
    },
    renameSync: (...args: Parameters<typeof fs.renameSync>) => {
      if (refuse.renames-- > 0) throw refused();
      return real.renameSync(...args);
    },
  };
});

import { logger } from "../logger.js";
import { SpendLedger } from "./claude.js";

const NOON = () => new Date("2026-12-14T12:00:00Z");
let file: string;
let warned: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  file = path.join(mkdtempSync(path.join(tmpdir(), "zaru-spend-")), "spend.json");
  Object.assign(refuse, { reads: 0, renames: 0, asked: 0, code: "EBUSY" });
  warned = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
});
afterEach(() => vi.restoreAllMocks());

describe("reading the AI spend file", () => {
  it("starts at zero without a word when there is none yet", () => {
    expect(new SpendLedger(file, NOON).current().usd).toBe(0);
    expect(refuse.asked).toBe(1);
    expect(warned).not.toHaveBeenCalled();
  });

  it("asks again while something else has it open", () => {
    new SpendLedger(file, NOON).add(3, "agent");
    refuse.reads = 2;
    expect(new SpendLedger(file, NOON).current().usd).toBe(3);
    expect(warned).not.toHaveBeenCalled();
  });

  it("says so when it can't be read, or is broken", () => {
    writeFileSync(file, '{"day":"2026-12-14","usd":3}');
    refuse.reads = 99;
    refuse.code = "EPERM";
    refuse.asked = 0;
    expect(new SpendLedger(file, NOON).current().usd).toBe(0);
    expect(refuse.asked).toBe(4);
    expect(warned).toHaveBeenCalledTimes(1);
    refuse.reads = 0;
    writeFileSync(file, '{"day":"2026-12-14","usd"');
    expect(new SpendLedger(file, NOON).current().usd).toBe(0);
    expect(warned).toHaveBeenCalledTimes(2);
  });
});

describe("saving the AI spend file", () => {
  it("writes it directly when it can't be replaced", () => {
    const ledger = new SpendLedger(file, NOON);
    ledger.add(1, "agent");
    refuse.renames = 1;
    ledger.add(1, "agent");
    expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({ usd: 2, calls: 2 });
    expect(existsSync(`${file}.tmp`)).toBe(false);
    expect(warned).not.toHaveBeenCalled();
  });
});
