import { ChannelType } from "discord.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { markConfigUnknown } from "../../permissions/resolve.js";
import { ToolRefusal, type RefusalCode } from "./errors.js";
import {
  COMMAND_FAMILIES,
  agentRankOf,
  askerFrom,
  audienceCovers,
  canPingRole,
  checkPostText,
  commandFamily,
  contextConfig,
  dragAboveLine,
  gateTool,
  grantsDanger,
  isStaffMember,
  isStaffRole,
  memberCanView,
  mentionsFor,
  missingPermsLine,
  nonStaffCanView,
  requireChannelPerms,
  requireGrantable,
  requireHoldsPerms,
  requireMemberTarget,
  requireRoleInReach,
  secretIn,
  setSelfRolePanelsForTests,
} from "./gate.js";
import { contextFor, createWorld, fakeTool, type World } from "./testing/fakes.js";
import type { ToolContext } from "./types.js";

let w: World;
let mod: ToolContext;
let owner: ToolContext;

beforeEach(async () => {
  vi.stubEnv("AI_MFA_TRUSTED_ROLE_IDS", "");
  w = createWorld();
  mod = await contextFor(w, w.members.mod);
  owner = await contextFor(w, w.members.owner);
});
afterEach(() => vi.unstubAllEnvs());

function refusal(fn: () => unknown): ToolRefusal {
  try {
    fn();
  } catch (err) {
    if (err instanceof ToolRefusal) return err;
    throw err;
  }
  throw new Error("nothing was refused");
}
async function refusalOf(promise: Promise<unknown>): Promise<ToolRefusal> {
  return promise.then(
    () => {
      throw new Error("nothing was refused");
    },
    (err) => {
      if (err instanceof ToolRefusal) return err;
      throw err;
    },
  );
}
const expectCode = (r: ToolRefusal, code: RefusalCode, text?: RegExp | string) => {
  expect(r.code).toBe(code);
  if (text) expect(r.reason).toMatch(text);
};
const gate = (tool: Parameters<typeof fakeTool>[0], ctx: ToolContext) => gateTool(fakeTool(tool), ctx, contextConfig(ctx)!.overrides);

describe("agentRankOf", () => {
  it("follows the owner, the staff mapping and real powers", () => {
    const rows = contextConfig(mod)!.rows;
    expect(agentRankOf(w.members.owner, rows)).toBe("owner");
    expect(agentRankOf(w.members.admin, rows)).toBe("admin");
    expect(agentRankOf(w.members.mod, rows)).toBe("mod");
    expect(agentRankOf(w.members.member, rows)).toBe("member");
  });

  it("never grants a rank from a role's name", () => {
    for (const name of ["Owner", "Admin", "Moderator", "Head Mod", "Co-Owner"]) {
      const role = w.home.addRole({ name, position: 3 });
      const member = w.home.addMember({ username: `x${name.toLowerCase().replace(/\W/g, "")}`, roles: [role.id] });
      expect(agentRankOf(member, contextConfig(mod)!.rows), name).toBe("member");
    }
  });
});

describe("askerFrom", () => {
  it("takes names clean and mode from rank and /safety", () => {
    expect(askerFrom(w.members.mod, "mod", w.channels.general.id)).toMatchObject({ mode: "agent", isGuildOwner: false, roleNames: ["Mod"], username: "moduser" });
    expect(askerFrom(w.members.member, "member", "1").mode).toBe("answer");
    w.home.override("zaru", "deny", { userId: w.members.mod.id });
    expect(askerFrom(w.members.mod, "mod", "1").mode).toBe("answer");
  });
});

describe("gateTool", () => {
  it("passes a plain staff write", () => {
    expect(() => gate({}, mod)).not.toThrow();
  });

  it("refuses staff tools to members and tools of another mode", async () => {
    const member = await contextFor(w, w.members.member);
    expect(member.mode).toBe("answer");
    expectCode(refusal(() => gate({}, member)), "unsupported", /staff tool/);
    expectCode(refusal(() => gate({ modes: ["answer"], targetRule: "self_only" }, mod)), "unsupported");
  });

  it("refuses every write on stand-in settings or unknown overrides, never a read", async () => {
    w.home.setConfig({ degraded: true });
    const ctx = await contextFor(w, w.members.mod);
    expectCode(refusal(() => gate({}, ctx)), "settings_loading");
    expect(() => gate({ risk: "read" }, ctx)).not.toThrow();
    expectCode(refusal(() => gateTool(fakeTool(), mod, markConfigUnknown([]))), "settings_loading");
  });

  it("refuses a /safety deny on any command of the family, except for the owner", async () => {
    w.home.override("tempban", "deny", { roleId: w.roles.mod.id });
    w.home.override("tempban", "deny", { userId: w.members.owner.id });
    const tool = { commands: commandFamily("ban") };
    expectCode(refusal(() => gate(tool, mod)), "rank", /\/tempban/);
    expect(() => gate(tool, owner)).not.toThrow();
  });

  it("lifts the rank only when the whole family is allowed", () => {
    const tool = { commands: commandFamily("ban"), minRank: "admin" as const };
    expectCode(refusal(() => gate(tool, mod)), "rank", /\*\*admin\*\*.*\*\*mod\*\*/);
    w.home.override("ban", "allow", { roleId: w.roles.mod.id });
    expectCode(refusal(() => gate(tool, mod)), "rank");
    w.home.override("tempban", "allow", { roleId: w.roles.mod.id });
    w.home.override("unban", "allow", { roleId: w.roles.mod.id });
    expect(() => gate(tool, mod)).not.toThrow();
  });

  it("never lifts the rank because someone may talk to ZARU", () => {
    w.home.override("zaru", "allow", { roleId: w.roles.mod.id });
    w.home.override("ask", "allow", { roleId: w.roles.mod.id });
    for (const commands of [["zaru"], ["zaru", "ask"], ["zaru", "kick"]]) expectCode(refusal(() => gate({ commands, minRank: "admin" }, mod)), "rank", /\*\*admin\*\*/);
    // the command that does the thing still does
    w.home.override("kick", "allow", { roleId: w.roles.mod.id });
    expect(() => gate({ commands: ["zaru", "kick"], minRank: "admin" }, mod)).not.toThrow();
    w.home.override("zaru", "deny", { userId: w.members.mod.id });
    expectCode(refusal(() => gate({ commands: ["zaru", "kick"], minRank: "admin" }, mod)), "rank", /\/zaru/);
  });

  it("names the permission the asker or ZARU lacks (Q10)", () => {
    expectCode(refusal(() => gate({ askerPerms: ["ManageGuild"] }, mod)), "asker_permission", /^You need \*\*Manage Server\*\* for that\.$/);
    const r = refusal(() => gate({ botPerms: ["Administrator"] }, mod));
    expectCode(r, "bot_permission", /ZARU is missing \*\*Administrator\*\* on this server\. An admin can add it to ZARU's role/);
  });

  it("lets only the owner or a trusted role use 2FA-gated tools in a 2FA server", async () => {
    const strict = createWorld({ mfa: true });
    const ctx = await contextFor(strict, strict.members.mod);
    const tool = { askerPerms: ["BanMembers" as const] };
    expectCode(refusal(() => gate(tool, ctx)), "mfa", /2FA/);
    expectCode(refusal(() => gate({ mfa: true }, ctx)), "mfa");
    expect(() => gate({}, ctx)).not.toThrow();
    expect(() => gate({ ...tool, mfa: false }, ctx)).not.toThrow();
    vi.stubEnv("AI_MFA_TRUSTED_ROLE_IDS", strict.roles.mod.id);
    expect(() => gate(tool, ctx)).not.toThrow();
    vi.stubEnv("AI_MFA_TRUSTED_ROLE_IDS", "");
    const top = await contextFor(strict, strict.members.owner);
    expect(() => gate(tool, top)).not.toThrow();
  });
});

describe("the Q10 lines", () => {
  it("say what is missing, where and how to grant it", () => {
    const line = missingPermsLine("bot", ["PinMessages"], w.channels.general);
    expect(line).toBe(`ZARU is missing **Pin Messages** in <#${w.channels.general.id}>. An admin can add it to ZARU's role (Server Settings → Roles) or in that channel's permissions; Discord split it from Manage Messages in 2026.`);
    expect(missingPermsLine("asker", ["BanMembers", "KickMembers"], "server")).toBe("You need **Ban Members** and **Kick Members** for that.");
    expect(missingPermsLine("bot", ["ManageGuildExpressions", "ManageEmojisAndStickers"], "server").match(/Manage Expressions/g)).toHaveLength(1);
    expect(dragAboveLine(w.roles.boss)).toContain(`above <@&${w.roles.boss.id}>`);
  });
});

describe("requireChannelPerms", () => {
  it("passes what both hold, and refuses what the asker lacks there", async () => {
    await requireChannelPerms(mod, w.channels.general, ["ManageMessages"]);
    w.home.setOverwrites(w.channels.general.id, [{ id: w.roles.mod.id, deny: ["ManageMessages"] }]);
    expectCode(await refusalOf(requireChannelPerms(mod, w.channels.general, ["ManageMessages"])), "asker_permission", new RegExp(`Manage Messages\\*\\* in <#${w.channels.general.id}>`));
  });

  it("names what ZARU lacks in the channel", async () => {
    w.home.setOverwrites(w.channels.general.id, [{ id: w.roles.zaru.id, deny: ["ManageChannels"] }]);
    expectCode(await refusalOf(requireChannelPerms(mod, w.channels.general, ["ManageChannels"])), "bot_permission", new RegExp(`Manage Channels\\*\\* in <#${w.channels.general.id}>`));
    await requireChannelPerms(mod, w.channels.general, ["ManageChannels"], "asker");
  });

  it("reads as not found: a place they can't see, and another server's channel", async () => {
    expectCode(await refusalOf(requireChannelPerms(mod, w.channels.vault, [])), "not_found");
    expectCode(await refusalOf(requireChannelPerms(owner, w.foreign.channel, [])), "not_found");
  });

  it("keeps a private thread to its members and thread managers", async () => {
    const member = await contextFor(w, w.members.member);
    const secret = w.threads.secret;
    expectCode(await refusalOf(requireChannelPerms(member, secret, [], "asker")), "not_found");
    expect(await memberCanView(w.members.member, secret)).toBe(false);
    expect(await memberCanView(w.members.mod, secret)).toBe(true);
    const joined = w.home.addThread({ name: "ours", parentId: w.channels.general.id, private: true, memberIds: [w.members.member.id] });
    expect(await memberCanView(w.members.member, joined)).toBe(true);
    expect(await memberCanView(w.members.vip, w.threads.open)).toBe(true);
  });
});

describe("requireMemberTarget", () => {
  const punish = { rule: "punish" as const, protectedApplies: true };

  it("passes a member below both", () => {
    expect(() => requireMemberTarget(mod, w.members.member, { ...punish, botNeeds: "ban" })).not.toThrow();
  });

  it.each<[string, () => [ToolContext, any], RefusalCode]>([
    ["the server owner", () => [mod, w.members.owner], "owner"],
    ["ZARU", () => [owner, w.me], "protected"],
    ["another bot", () => [owner, w.members.bot], "protected"],
    ["the asker", () => [mod, w.members.mod], "self"],
    ["someone level with the asker", () => [mod, w.members.mod2], "hierarchy"],
    ["someone above the asker", () => [mod, w.members.admin], "hierarchy"],
    ["a member of another server", () => [owner, w.foreign.member], "not_found"],
  ])("refuses %s", (_name, pick, code) => {
    const [ctx, target] = pick();
    expectCode(refusal(() => requireMemberTarget(ctx, target, punish)), code);
  });

  it("refuses protected roles only where they apply", () => {
    w.settings.features.protectedRoleIds = [w.roles.vip.id];
    expectCode(refusal(() => requireMemberTarget(owner, w.members.vip, punish)), "protected", new RegExp(w.roles.vip.id));
    expect(() => requireMemberTarget(mod, w.members.vip, { rule: "affect", protectedApplies: false })).not.toThrow();
  });

  it("names the role ZARU must sit above (Q10)", () => {
    const r = refusal(() => requireMemberTarget(owner, w.members.boss, { ...punish, botNeeds: "ban" }));
    expectCode(r, "hierarchy", `Drag ZARU's role above <@&${w.roles.boss.id}>`);
    expectCode(refusal(() => requireMemberTarget(owner, w.members.admin, { ...punish, botNeeds: "moderate" })), "hierarchy", /Administrator/);
  });

  it("allows self only where the tool does", () => {
    expect(() => requireMemberTarget(mod, w.members.mod, { rule: "affect", allowSelf: true, protectedApplies: true })).not.toThrow();
    expectCode(refusal(() => requireMemberTarget(mod, w.members.mod, { rule: "affect", protectedApplies: true })), "self");
    expectCode(refusal(() => requireMemberTarget(mod, w.members.member, { rule: "self_only", protectedApplies: false })), "self");
  });
});

describe("requireRoleInReach", () => {
  it("passes a role below both", () => {
    expect(() => requireRoleInReach(mod, w.roles.vip)).not.toThrow();
  });

  it("refuses roles out of reach", () => {
    expectCode(refusal(() => requireRoleInReach(mod, w.roles.mod)), "hierarchy", /your top role/);
    expectCode(refusal(() => requireRoleInReach(owner, w.roles.boss)), "hierarchy", `Drag ZARU's role above <@&${w.roles.boss.id}>`);
    expectCode(refusal(() => requireRoleInReach(owner, w.roles.zaru)), "protected");
    expectCode(refusal(() => requireRoleInReach(owner, w.foreign.role)), "not_found");
  });

  it("refuses @everyone unless allowed", () => {
    expectCode(refusal(() => requireRoleInReach(owner, w.guild.roles.everyone)), "protected", /@everyone/);
    expect(() => requireRoleInReach(mod, w.guild.roles.everyone, { allowEveryone: true })).not.toThrow();
  });
});

describe("requireGrantable", () => {
  it("passes a plain role for someone else", () => {
    expect(() => requireGrantable(mod, w.roles.vip, w.members.member)).not.toThrow();
  });

  it("keeps rank-mapped and protected roles for the owner", async () => {
    const admin = await contextFor(w, w.members.admin);
    expectCode(refusal(() => requireGrantable(admin, w.roles.mod, w.members.member)), "protected", /only the server owner/);
    expect(() => requireGrantable(owner, w.roles.mod, w.members.member)).not.toThrow();
    w.settings.features.protectedRoleIds = [w.roles.vip.id];
    expectCode(refusal(() => requireGrantable(admin, w.roles.vip, w.members.member)), "protected");
  });

  it("allows a self-grant only from the server's own panels", () => {
    expectCode(refusal(() => requireGrantable(mod, w.roles.vip, w.members.mod)), "asker_permission", /self-role panels/);
    setSelfRolePanelsForTests(w.guild.id, [w.roles.vip.id]);
    expect(() => requireGrantable(mod, w.roles.vip, w.members.mod)).not.toThrow();
    setSelfRolePanelsForTests(w.guild.id, []);
    w.settings.features.emojiRolePanels = [{ pairs: [{ roleId: w.roles.vip.id }] }] as never;
    expect(() => requireGrantable(mod, w.roles.vip, w.members.mod)).not.toThrow();
  });

  it("refuses a role carrying permissions the asker lacks", () => {
    const strong = w.home.addRole({ name: "Webhooks", position: 3, perms: ["ManageWebhooks"] });
    expectCode(refusal(() => requireGrantable(mod, strong, w.members.member)), "asker_permission", /Manage Webhooks/);
    expectCode(refusal(() => requireHoldsPerms(mod, ["ManageGuild"], w.channels.general)), "asker_permission", new RegExp(w.channels.general.id));
    expect(() => requireHoldsPerms(owner, ["Administrator"])).not.toThrow();
  });

  it("never hands out a powerful role automatically", () => {
    const strong = w.home.addRole({ name: "Kicker", position: 3, perms: ["KickMembers"] });
    for (const to of ["automatic", "many"] as const) expectCode(refusal(() => requireGrantable(owner, strong, to)), "protected", /automatically/);
    expect(() => requireGrantable(owner, w.roles.vip, "automatic")).not.toThrow();
  });
});

describe("audiences", () => {
  it("knows staff roles, staff members and staff-only channels", () => {
    const rows = contextConfig(mod)!.rows;
    expect(isStaffRole(w.roles.mod, rows)).toBe(true);
    expect(isStaffRole(w.roles.vip, rows)).toBe(false);
    expect(isStaffMember(w.members.member, rows)).toBe(false);
    expect(nonStaffCanView(w.channels.general, rows)).toBe(true);
    expect(nonStaffCanView(w.channels.staff, rows)).toBe(false);
    expect(nonStaffCanView(w.threads.secret, rows)).toBe(true);
    w.home.setOverwrites(w.channels.staff.id, [{ id: w.guild.id, deny: ["ViewChannel"] }, { id: w.members.member.id, type: "member", allow: ["ViewChannel"] }]);
    expect(nonStaffCanView(w.channels.staff, rows)).toBe(true);
  });

  it("covers a reply only when every reader could read the source", () => {
    expect(audienceCovers(w.channels.general, w.channels.staff)).toBe(true);
    expect(audienceCovers(w.channels.staff, w.channels.general)).toBe(false);
    expect(audienceCovers(w.channels.staff, w.channels.log)).toBe(true);
    expect(audienceCovers(w.threads.secret, w.channels.general)).toBe(false);
    expect(audienceCovers(w.channels.general, w.foreign.channel)).toBe(false);
  });
});

describe("posted text", () => {
  it("passes plain text and refuses scams, blocked words, secrets and disguised links", () => {
    w.settings.moderation.blockedWords = ["grapefruit"];
    expect(checkPostText(mod, " hello there ")).toBe("hello there");
    expectCode(refusal(() => checkPostText(mod, "  ")), "invalid");
    expectCode(refusal(() => checkPostText(mod, "eat a grapefruit")), "blocked_text", /blocked words/);
    expectCode(refusal(() => checkPostText(mod, `key sk-ant-${"a".repeat(30)}`)), "blocked_text", /secret/);
    expectCode(refusal(() => checkPostText(mod, "[discord.com](https://evil.example/login)")), "blocked_text");
    expect(secretIn("nothing here")).toBeNull();
  });

  it("pings only what the asker could ping by hand", async () => {
    const open = w.home.addRole({ name: "Pingable", position: 2, mentionable: true });
    const text = `@everyone <@&${open.id}> <@&${w.roles.vip.id}>`;
    expect(mentionsFor(mod, w.channels.general, text)).toEqual({ parse: ["users"], roles: [open.id], repliedUser: false });
    expect(mentionsFor(owner, w.channels.general, text)).toMatchObject({ parse: ["users", "everyone"], roles: [open.id, w.roles.vip.id] });
    expect(canPingRole(mod, w.guild.roles.everyone, w.channels.general)).toBe(false);
  });
});

describe("lists", () => {
  it("dangerous permissions and command families", () => {
    expect(grantsDanger(["SendMessages", "BanMembers"])).toEqual(["BanMembers"]);
    expect(grantsDanger(w.roles.vip.permissions.bitfield)).toEqual([]);
    expect(commandFamily("lock", "ban")).toEqual([...COMMAND_FAMILIES.lock, ...COMMAND_FAMILIES.ban]);
    expect(w.channels.voice.type).toBe(ChannelType.GuildVoice);
  });

  it("every family names real slash commands", async () => {
    const { readFileSync, readdirSync } = await import("node:fs");
    const { join } = await import("node:path");
    const root = join(__dirname, "../../modules");
    const source = (readdirSync(root, { recursive: true }) as string[]).filter((f) => /\.ts$/.test(f) && !/\.test\.ts$/.test(f)).map((f) => readFileSync(join(root, f), "utf8")).join("\n");
    const missing = Object.values(COMMAND_FAMILIES).flat().filter((name) => !new RegExp(`setName\\(["'\`]${name}["'\`]\\)`).test(source));
    // /ask comes with the wiring package
    expect(missing.filter((name) => name !== "ask")).toEqual([]);
  });
});
