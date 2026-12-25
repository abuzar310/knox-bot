import { describe, expect, it } from "vitest";
import { ChannelType, Collection, type Guild, type GuildMember } from "discord.js";
import { asksAboutVisibility, formatVisibility, isVisibilityQuestion, matchCategories, matchSubjects, nameInText, visibilityBrief } from "./visibility.js";

describe("visibility questions", () => {
  it("notices see / dekh / hidden, and ignores ordinary chat", () => {
    expect(asksAboutVisibility("par vo king space dekh sakta hai")).toBe(true);
    expect(asksAboutVisibility("check from member role he can see")).toBe(true);
    expect(asksAboutVisibility("only music is visible inside")).toBe(true);
    expect(asksAboutVisibility("what can I play")).toBe(false);
  });

  it("matches King's Space to king space, and Member to member role", () => {
    expect(nameInText("King's Space", "can he see king space")).toBe(true);
    expect(nameInText("Member", "check from member role he can see")).toBe(true);
    expect(nameInText("King's Space", "check from member role")).toBe(false);
  });

  it("picks the named role and the mentioned member", () => {
    const found = matchSubjects({
      text: "<@123> can see king space, check from member role",
      roles: [
        { id: "r1", name: "Member" },
        { id: "r2", name: "King Space" },
      ],
      members: [{ id: "123", name: "Abuzar" }],
    });
    expect(found.roles).toEqual(["r1"]);
    expect(found.members).toEqual(["123"]);
  });

  it("uses the recent chat when the question only says he", () => {
    const found = matchSubjects({
      text: "check what he can see",
      conversation: "Abuzar: can see king space",
      roles: [],
      members: [{ id: "123", name: "Abuzar" }],
    });
    expect(found.members).toEqual(["123"]);
  });

  it("finds a category named in the previous line", () => {
    expect(matchCategories([{ id: "c1", name: "King's Space" }], "what can the member role see", "only music inside king space")).toEqual(["c1"]);
  });

  it("states visible and hidden channels separately", () => {
    const text = formatVisibility([
      {
        label: "Member Abuzar (roles: King Space):",
        categories: [
          {
            name: "King's Space",
            visible: true,
            channels: [
              { name: "music", kind: "text", visible: true },
              { name: "abuzar-dashboard", kind: "text", visible: true },
              { name: "team", kind: "text", visible: false },
            ],
          },
        ],
      },
    ]);
    expect(text).toContain("category itself visible");
    expect(text).toContain("#music");
    expect(text).toContain("#abuzar-dashboard");
    expect(text).toContain("Hidden channels: #team");
    expect(text).toContain("never invent a channel");
  });
});

describe("visibility orders and who hears the answer", () => {
  it("plans a grant instead of answering it with a report", () => {
    expect(isVisibilityQuestion("make this visible only for the Mods role")).toBe(false);
    expect(isVisibilityQuestion("let the Member role see #general")).toBe(false);
    expect(isVisibilityQuestion("give Member access to king space")).toBe(false);
    expect(isVisibilityQuestion("member role ko king space dekhne do")).toBe(false);
    expect(isVisibilityQuestion("can the Member role see king space?")).toBe(true);
    expect(isVisibilityQuestion("@Abuzar can see king space but only music and abuzar-dashboard")).toBe(true);
  });

  const GUILD_ID = "100000000000000000";
  const asker = { id: "400000000000000001" };
  function fakeGuild() {
    const shown = new Set(["Lounge", "chat"]);
    const channel = (id: string, name: string, type: ChannelType, parentId: string | null) => ({
      id,
      name,
      type,
      parentId,
      rawPosition: 0,
      isThread: () => false,
      permissionOverwrites: { cache: new Map() },
      // the asker opens only Lounge and #chat; the Mod role (and everyone else) sees all of it
      permissionsFor: (who: { id: string }) => ({ has: () => who.id !== asker.id || shown.has(name) }),
    });
    const channels = new Map(
      [
        channel("200000000000000001", "Lounge", ChannelType.GuildCategory, null),
        channel("200000000000000002", "chat", ChannelType.GuildText, "200000000000000001"),
        channel("200000000000000003", "Staff Room", ChannelType.GuildCategory, null),
        channel("200000000000000004", "mod-logs", ChannelType.GuildText, "200000000000000003"),
      ].map((c) => [c.id, c]),
    );
    const roles = new Map([
      [GUILD_ID, { id: GUILD_ID, name: "@everyone", managed: false }],
      ["300000000000000001", { id: "300000000000000001", name: "Mod", managed: false }],
    ]);
    const rahul = { id: asker.id, displayName: "Rahul", user: { bot: false, username: "rahul" }, roles: { cache: new Collection() } };
    return {
      id: GUILD_ID,
      memberCount: 1,
      channels: { cache: channels, fetch: async () => channels },
      roles: { cache: roles, everyone: roles.get(GUILD_ID) },
      members: { cache: new Map([[asker.id, rahul]]), fetch: async () => undefined },
    } as unknown as Guild;
  }

  it("does not list categories when nothing in the message matched", async () => {
    const brief = await visibilityBrief(fakeGuild(), "see you tomorrow");
    expect(brief.spoken).toBe("");
    expect(brief.facts).not.toContain("Staff Room");
  });

  it("names only what the asker can open when the answer is public", async () => {
    const guild = fakeGuild();
    const viewer = guild.members.cache.get(asker.id) as unknown as GuildMember;
    const brief = await visibilityBrief(guild, "can the mod role see anything?", "", viewer);
    expect(brief.spoken).toContain("Lounge");
    expect(brief.spoken).not.toMatch(/Staff Room|mod-logs/);
    expect(brief.facts).not.toMatch(/Staff Room|mod-logs/);
    const staff = await visibilityBrief(guild, "can the mod role see anything?");
    expect(staff.facts).toContain("Staff Room");
  });
});
