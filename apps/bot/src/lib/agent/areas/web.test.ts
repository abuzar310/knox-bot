// The dashboard's area without a database: what it plugs in, and that a missing worker never stops the others.
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { web } from "./web.js";

describe("the dashboard's area", () => {
  it("gives the AI no tool, no button and no word in a turn", () => {
    expect(Object.keys(web).sort()).toEqual(["flush", "jobs", "name", "personal", "start", "stop"]);
    expect(web.jobs!.map(({ every, wait }) => ({ every, wait }))).toEqual([{ every: "tick", wait: true }]);
  });

  it("stops, finishes and ticks without having started", async () => {
    await web.stop!();
    await web.flush!();
    await web.jobs![0]!.run({} as never);
  });

  it("loads the worker only when it starts", () => {
    const code = fs.readFileSync(path.join(import.meta.dirname, "web.ts"), "utf8");
    expect(code.match(/^import .*$/gm)!.every((line) => line.startsWith("import type"))).toBe(true);
  });
});
