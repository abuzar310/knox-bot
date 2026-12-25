import { beforeEach, describe, expect, it, vi } from "vitest";
import type { GuildMember } from "discord.js";
import { loadingStandIn } from "../../../config/guild-cache.js";
import { createWorld, discordError, type World } from "../testing/fakes.js";
import { webAccess } from "./access.js";

let w: World;
beforeEach(() => {
  w = createWorld();
});
const enter = (member: GuildMember | string, guildId = w.guild.id) => webAccess(w.client, guildId, typeof member === "string" ? member : member.id);
const deny = (allowType: "user" | "role", allowId: string, commandName = "zaru") => w.home.override(commandName, "deny", allowType === "user" ? { userId: allowId } : { roleId: allowId });
const line = async (...args: Parameters<typeof enter>) => {
  const access = await enter(...args);
  return access.ok ? null : access.line;
};

describe("webAccess", () => {
  it("lets in the server owner and ZARU admins, and says which they are", async () => {
    expect(await enter(w.members.owner)).toMatchObject({ ok: true, viewer: { rank: "owner", serverOwner: true, moduleOn: true } });
    expect(await enter(w.members.admin)).toMatchObject({ ok: true, viewer: { rank: "admin", serverOwner: false } });
    expect(await enter(w.members.boss)).toMatchObject({ ok: true, viewer: { rank: "admin", serverOwner: false } });
  });

  it("keeps out mods, members, bots, people of another server and what isn't a Discord id", async () => {
    for (const who of [w.members.mod, w.members.vip, w.members.member]) expect(await line(who)).toMatch(/server owner and ZARU admins/);
    expect(await line(w.members.bot)).toMatch(/for people/);
    expect(await line(w.members.admin, w.away.guild.id)).toMatch(/not in this server/);
    expect(await line(w.members.admin, "999999999999999999")).toMatch(/isn't in this server/);
    for (const id of ["", "me", "1' or '1'='1", `${w.members.owner.id}0000`]) expect(await line(id)).toMatch(/who you are/);
  });

  it("asks Discord every time, so a role taken away counts at once", async () => {
    expect((await enter(w.members.admin)).ok).toBe(true);
    // Discord knows, and has not told the bot yet
    w.home.raw.members.set(w.members.admin.id, { ...w.home.raw.members.get(w.members.admin.id)!, roles: [] });
    expect(w.members.admin.roles.cache.has(w.roles.admin.id)).toBe(true);
    expect(await line(w.members.admin.id)).toMatch(/ZARU admins/);
  });

  it("needs Manage Server besides the rank", async () => {
    w.home.setPerms(w.roles.admin.id, ["ManageMessages"]);
    expect(await line(w.members.admin)).toMatch(/Manage Server/);
    w.home.setPerms(w.roles.admin.id, ["ManageGuild"]);
    expect(await line(w.members.admin)).toBeNull();
  });

  it("obeys a /safety deny on zaru for a person, a role and everyone, but never against the server owner", async () => {
    deny("user", w.members.admin.id);
    expect(await line(w.members.admin)).toMatch(/\/safety/);
    expect(await line(w.members.boss)).toBeNull();
    deny("role", w.guild.id);
    expect(await line(w.members.boss)).toMatch(/\/safety/);
    expect(await line(w.members.owner)).toBeNull();
  });

  it("a deny on another command changes nothing, and an allow gives no rank", async () => {
    deny("user", w.members.admin.id, "ban");
    w.home.override("zaru", "allow", { userId: w.members.mod.id });
    expect(await line(w.members.admin)).toBeNull();
    expect(await line(w.members.mod)).toMatch(/ZARU admins/);
  });

  it("opens with the Admin module off, and says that it is", async () => {
    w.home.settings.moduleFlags.admin = false;
    expect(await enter(w.members.admin)).toMatchObject({ ok: true, viewer: { moduleOn: false } });
  });

  it("refuses everyone while the settings are stand-ins or Discord doesn't answer", async () => {
    const get = vi.spyOn(w.client.guildConfig, "get").mockResolvedValue(loadingStandIn() as never);
    expect(await line(w.members.owner)).toMatch(/still loading/);
    get.mockRestore();
    vi.spyOn(w.guild.members, "fetch").mockRejectedValue(discordError(0, "down", 500));
    expect(await line(w.members.owner)).toMatch(/couldn't check your roles/);
  });
});
