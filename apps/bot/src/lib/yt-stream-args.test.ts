import { describe, expect, it } from "vitest";
import { windowsKillArgs, ytDlpArgs } from "./yt-stream.js";

describe("ytDlpArgs", () => {
  it("ends the options before the link", () => {
    const args = ytDlpArgs("-x --exec calc", ["--no-warnings"], false);
    expect(args).toEqual(["--no-warnings", "--", "-x --exec calc"]);
  });

  it("keeps the JS runtime flags for YouTube", () => {
    const args = ytDlpArgs("https://youtu.be/abc", [], true);
    expect(args[0]).toBe("--js-runtimes");
    expect(args.slice(-2)).toEqual(["--", "https://youtu.be/abc"]);
  });
});

describe("windowsKillArgs", () => {
  it("kills one run's tree, never every yt-dlp by name", () => {
    expect(windowsKillArgs(4242)).toEqual(["/PID", "4242", "/T", "/F"]);
    expect(windowsKillArgs(4242)).not.toContain("/IM");
  });
});
