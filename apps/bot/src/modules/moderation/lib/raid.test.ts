import { beforeEach, describe, expect, it, vi } from "vitest";
import { createWorld, type World } from "../../../lib/agent/testing/fakes.js";
import { disableRaidMode, enableRaidMode } from "./raid.js";

// settings are kept in the fake config instead of the database
vi.mock("../../../config/save-settings.js", async (original) => ({
  ...(await original<typeof import("../../../config/save-settings.js")>()),
  persistGuildSettings: async (client: any, guildId: string, next: any) => {
    const config = await client.guildConfig.get(guildId);
    config.settings = structuredClone(next);
    return next;
  },
}));

let w: World;
beforeEach(() => {
  w = createWorld();
  (w.guild as { features: string[] }).features = ["COMMUNITY"];
});

const mode = () => w.client.guildConfig.peek(w.guild.id)!.settings.moderation;
const edits = () => w.rest.writes(/^\/guilds\/\d+$/).map((c) => ({ features: c.body.features, reason: c.reason }));

describe("raid mode", () => {
  it("pauses invites and lets them work again, without a reason unless it is given one", async () => {
    expect(await enableRaidMode(w.client, w.guild, 30, "switched on by mod")).toBe(true);
    expect(mode()).toMatchObject({ raidMode: true, raidModeUntil: expect.any(String) });
    expect(await enableRaidMode(w.client, w.guild, 30, "again")).toBe(false);
    (w.guild as { features: string[] }).features = ["COMMUNITY", "INVITES_DISABLED"];
    expect(await disableRaidMode(w.client, w.guild, "switched off by mod")).toBe(true);
    expect(mode()).toMatchObject({ raidMode: false, raidModeUntil: null });
    expect(await disableRaidMode(w.client, w.guild, "again")).toBe(false);
    expect(edits()).toEqual([
      { features: ["COMMUNITY", "INVITES_DISABLED"], reason: null },
      { features: ["COMMUNITY"], reason: null },
    ]);
  });

  it("makes the same edits with the reason it is given", async () => {
    await enableRaidMode(w.client, w.guild, 30, "a raid", false, "tag · on");
    (w.guild as { features: string[] }).features = ["COMMUNITY", "INVITES_DISABLED"];
    await disableRaidMode(w.client, w.guild, "over", "tag · off");
    expect(edits()).toEqual([
      { features: ["COMMUNITY", "INVITES_DISABLED"], reason: "tag · on" },
      { features: ["COMMUNITY"], reason: "tag · off" },
    ]);
    const logged = JSON.stringify(w.discord.postsIn(w.channels.log.id));
    expect(logged).toContain("a raid. New joins are turned away and invites are paused");
    expect(logged).not.toContain("tag · on");
  });

  it("says so when Discord doesn't let it pause invites", async () => {
    w.rest.fail("PATCH", /^\/guilds\/\d+$/, 50013);
    expect(await enableRaidMode(w.client, w.guild, 30, "a raid", false, "tag")).toBe(true);
    expect(JSON.stringify(w.discord.postsIn(w.channels.log.id))).toContain("invites could not be paused");
  });
});
