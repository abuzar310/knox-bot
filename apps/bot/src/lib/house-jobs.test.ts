import { describe, expect, it, vi } from "vitest";

vi.mock("../config/save-settings.js", () => ({ persistGuildSettings: vi.fn() }));
const warn = vi.fn();
vi.mock("../logger.js", () => ({ logger: { warn: (...args: unknown[]) => warn(...args), debug: vi.fn() } }));

const { eachGuild } = await import("./house-jobs.js");

describe("eachGuild", () => {
  it("keeps going after one server's work throws, and logs which server failed", async () => {
    const done: string[] = [];
    await eachGuild([{ id: "a" }, { id: "b" }, { id: "c" }], "test job", async (guild) => {
      if (guild.id === "b") throw new Error("save failed");
      done.push(guild.id);
    });
    expect(done).toEqual(["a", "c"]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toMatchObject({ guildId: "b", job: "test job" });
  });

  it("runs the servers one after another, never two at once", async () => {
    let running = 0;
    let most = 0;
    await eachGuild([{ id: "a" }, { id: "b" }], "test job", async () => {
      running++;
      most = Math.max(most, running);
      await new Promise((resolve) => setTimeout(resolve, 1));
      running--;
    });
    expect(most).toBe(1);
  });
});
