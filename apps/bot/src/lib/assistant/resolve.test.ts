import { describe, expect, it } from "vitest";
import { ChannelType, type Guild } from "discord.js";
import { pinTargets, resolveChannel, resolveMember, resolveRole } from "./resolve.js";

const GUILD_ID = "100000000000000000";

function fakeGuild() {
  const channels = new Map(
    [
      { id: "200000000000000001", name: "general", type: ChannelType.GuildText },
      { id: "200000000000000002", name: "mod-chat", type: ChannelType.GuildText },
      { id: "200000000000000003", name: "🔥", type: ChannelType.GuildText },
    ].map((c) => [c.id, { ...c, isThread: () => false }]),
  );
  const roles = new Map(
    [
      { id: GUILD_ID, name: "@everyone" },
      { id: "300000000000000001", name: "Mod" },
      { id: "300000000000000002", name: "₪》│Member" },
    ].map((r) => [r.id, r]),
  );
  const members = new Map(
    [
      { id: "400000000000000001", displayName: "Rahul", user: { username: "rahul_99", globalName: null } },
      { id: "400000000000000002", displayName: "Rahul Sharma", user: { username: "rsharma", globalName: "Rahul S" } },
      { id: "400000000000000003", displayName: "Abuzar", user: { username: "abuzarking1", globalName: null } },
    ].map((m) => [m.id, m]),
  );
  return {
    id: GUILD_ID,
    channels: { cache: channels },
    roles: { cache: roles, everyone: roles.get(GUILD_ID) },
    members: { cache: members, fetch: async () => new Map() },
  } as unknown as Guild;
}

describe("finding targets", () => {
  it("never matches an emoji-only name to the first member or role", async () => {
    const guild = fakeGuild();
    expect(await resolveMember(guild, "🔥🔥")).toBeNull();
    expect(await resolveMember(guild, "🔥🔥", true)).toBeNull();
    expect(resolveRole(guild, "✨", new Map())).toBeNull();
    // "general" must not pick the emoji-named channel, whose name reads as ""
    expect(resolveChannel(guild, "general chat", new Map())?.id).toBe("200000000000000001");
  });

  it("takes only an id, a mention or the exact name when it must be exact", async () => {
    const guild = fakeGuild();
    expect(resolveRole(guild, "mod-team", new Map(), true)).toBeNull();
    expect(resolveRole(guild, "Mod", new Map(), true)?.id).toBe("300000000000000001");
    expect(resolveRole(guild, "member", new Map(), true)?.id).toBe("300000000000000002");
    expect(resolveRole(guild, "<@&300000000000000001>", new Map(), true)?.id).toBe("300000000000000001");
    expect(resolveChannel(guild, "mod", new Map(), undefined, true)).toBeNull();
    expect(resolveChannel(guild, "#mod-chat", new Map(), undefined, true)?.id).toBe("200000000000000002");
    expect(await resolveMember(guild, "rahul", true)).toMatchObject({ id: "400000000000000001" });
    expect(await resolveMember(guild, "rah", true)).toBeNull();
    expect((await resolveMember(guild, "abuz"))?.id).toBe("400000000000000003");
  });

  it("shows the real target on the confirm card and stores its id", async () => {
    const guild = fakeGuild();
    const pinned = await pinTargets(guild, [
      { type: "ban", args: { member: "rahul", reason: "spam" } },
      { type: "delete_role", args: { role: "mod-team" } },
      { type: "create_role", args: { name: "Raiders" } },
      { type: "give_role_all", args: { role: "raiders" } },
      { type: "purge", args: { channel: "mod-chat", amount: 20 } },
      { type: "warn", args: { member: "rahul" } },
    ]);
    expect(pinned.actions[0]?.args.member).toBe("400000000000000001");
    expect(pinned.lines[0]).toContain("**Rahul** (@rahul_99, id 400000000000000001)");
    expect(pinned.actions[1]?.args.role).toBe("mod-team");
    expect(pinned.lines[1]).toContain("no exact match");
    // made by the same plan: found at run time, not pinned to an older role
    expect(pinned.actions[3]?.args.role).toBe("raiders");
    expect(pinned.actions[4]?.args.channel).toBe("200000000000000002");
    expect(pinned.lines[4]).toContain("#mod-chat** (id 200000000000000002)");
    // no Yes / No card for a warn, so nothing to pin
    expect(pinned.actions[5]?.args.member).toBe("rahul");
  });
});
