import { describe, expect, it, vi } from "vitest";
import { filesToKeep, renameChannel, type TranscriptFile } from "./ticket-close.js";

vi.mock("../../../logger.js", () => ({ logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const file = (name: string, size: number, at: number, host = "cdn.discordapp.com"): TranscriptFile => ({
  name,
  size,
  at,
  url: `https://${host}/attachments/1/2/${name}?ex=abc`,
});

describe("filesToKeep", () => {
  it("keeps the oldest files that fit, and skips one too big for what is left", () => {
    const kept = filesToKeep([file("a.png", 600, 1), file("huge.mp4", 5000, 2), file("b.png", 300, 3)], 10, 1000);
    expect(kept.map((f) => f.name)).toEqual(["a.png", "b.png"]);
  });

  it("stops at the file count", () => {
    const many = Array.from({ length: 15 }, (_, i) => file(`f${i}.txt`, 1, i));
    expect(filesToKeep(many, 10, 1_000_000)).toHaveLength(10);
  });

  it("only fetches Discord's own file links", () => {
    expect(filesToKeep([file("x.png", 1, 1, "evil.example"), file("y.png", 1, 2, "media.discordapp.net")]).map((f) => f.name)).toEqual(["y.png"]);
  });

  it("gives each copy its own name", () => {
    expect(filesToKeep([file("image.png", 1, 1), file("image.png", 1, 2), file("image.png", 1, 3)]).map((f) => f.name)).toEqual([
      "image.png",
      "2-image.png",
      "3-image.png",
    ]);
  });
});

describe("renameChannel", () => {
  it("says done when Discord renamed it in time", async () => {
    const channel = { setName: vi.fn(async () => undefined) };
    expect(await renameChannel(channel, "closed-ticket", "why")).toBe("done");
    expect(channel.setName).toHaveBeenCalledWith("closed-ticket", "why");
  });

  it("says failed instead of throwing", async () => {
    const channel = { setName: async () => Promise.reject(new Error("Missing Permissions")) };
    expect(await renameChannel(channel, "x", "why")).toBe("failed");
  });

  it("stops waiting when Discord holds the rename back (two renames per ten minutes)", async () => {
    const channel = { setName: () => new Promise<never>(() => undefined) };
    expect(await renameChannel(channel, "x", "why", 20)).toBe("waiting");
  });
});
