import { describe, expect, it } from "vitest";
import { MAX_YEAR_MS, formatDuration, parseDuration } from "./duration.js";

describe("parseDuration", () => {
  it("parses minutes and hours", () => {
    expect(parseDuration("10m")).toBe(600_000);
    expect(parseDuration("1h")).toBe(3_600_000);
  });

  it("parses weeks", () => {
    expect(parseDuration("2w")).toBe(14 * 86_400_000);
    expect(parseDuration("1W")).toBe(7 * 86_400_000);
  });

  it("rejects junk", () => {
    expect(parseDuration("forever")).toBeNull();
    expect(parseDuration("0d")).toBeNull();
  });

  it("caps at 28 days", () => {
    expect(parseDuration("40d")).toBe(28 * 86_400_000);
    expect(parseDuration("5w")).toBe(28 * 86_400_000);
  });

  it("lets a caller allow longer, up to its own cap", () => {
    expect(parseDuration("8w", MAX_YEAR_MS)).toBe(56 * 86_400_000);
    expect(parseDuration("400d", MAX_YEAR_MS)).toBe(MAX_YEAR_MS);
  });
});

describe("formatDuration", () => {
  it("formats mixed units", () => {
    expect(formatDuration(90 * 60_000)).toBe("1h 30m");
  });
});
