import { ChannelType, PermissionFlagsBits, type ThreadChannel } from "discord.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { markConfigUnknown } from "../../permissions/resolve.js";
import { ToolRefusal, type RefusalCode } from "./errors.js";
import {
  COMMAND_FAMILIES,
  agentRankOf,
  askerFrom,
  audienceCovers,
  bindContextConfig,
  canPingRole,
  checkPostText,
  commandFamily,
  contextConfig,
  dragAboveLine,
  everyReaderCanRead,
  gateTool,
  grantsDanger,
  isStaffMember,
  isStaffRole,
  memberCanView,
  mentionsFor,
  missingPermsLine,
  nonStaffCanView,
  readersOf,
  requireChannelPerms,
  requireCommands,
  requireGrantable,
  requireHoldsPerms,
  requireMemberTarget,
  requireRoleInReach,
  secretIn,
  setSelfRolePanelsForTests,
} from "./gate.js";
import { contextFor, createWorld, fakeTool, type World, discordError } from "./testing/fakes.js";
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

describe("a timed-out asker", () => {
  it("gets no write and no staff lookup, but can still ask", () => {
    w.home.raw.members.get(w.members.mod.id)!.communication_disabled_until = new Date(Date.now() + 600_000).toISOString();
    w.members.mod.communicationDisabledUntilTimestamp = Date.now() + 600_000;
    expectCode(refusal(() => gate({}, mod)), "asker_permission", /timed out on this server/);
    expectCode(refusal(() => gate({ risk: "read", askerPerms: ["ViewAuditLog"] }, mod)), "asker_permission", /timed out/);
    expect(() => gate({ risk: "read" }, mod)).not.toThrow();
    // a reminder to themselves needs nobody's power
    expect(() => gate({ targetRule: "self_only" }, mod)).not.toThrow();
    w.members.mod.communicationDisabledUntilTimestamp = Date.now() - 1_000;
    expect(() => gate({}, mod)).not.toThrow();
  });

  it("is never the owner or an administrator", async () => {
    w.members.owner.communicationDisabledUntilTimestamp = Date.now() + 600_000;
    w.members.admin.communicationDisabledUntilTimestamp = Date.now() + 600_000;
    expect(() => gate({}, owner)).not.toThrow();
    const admin = await contextFor(w, w.members.admin);
    expect(() => gate({}, admin)).not.toThrow();
  });
});

describe("requireCommands", () => {
  it("refuses a /safety deny on any of the action's commands, by role or by name, except for the owner", () => {
    expect(() => requireCommands(mod, commandFamily("ban"))).not.toThrow();
    w.home.override("tempban", "deny", { roleId: w.roles.mod.id });
    w.home.override("tempban", "deny", { userId: w.members.owner.id });
    w.home.override("kick", "deny", { userId: w.members.mod.id });
    expectCode(refusal(() => requireCommands(mod, commandFamily("ban"))), "rank", /\/tempban/);
    expectCode(refusal(() => requireCommands(mod, commandFamily("kick"))), "rank", /\/kick/);
    // the other actions of the same tool stay open
    expect(() => requireCommands(mod, commandFamily("mute"))).not.toThrow();
    for (const family of ["ban", "kick"] as const) expect(() => requireCommands(owner, commandFamily(family))).not.toThrow();
  });

  it("says it in the words of gateTool", () => {
    w.home.override("kick", "deny", { roleId: w.roles.mod.id });
    expect(refusal(() => requireCommands(mod, ["kick"])).reason).toBe(refusal(() => gate({ commands: ["kick"] }, mod)).reason);
  });

  it("follows a rule for the person before one for their role", () => {
    w.home.override("ban", "deny", { roleId: w.roles.mod.id });
    w.home.override("ban", "allow", { userId: w.members.mod.id });
    expect(() => requireCommands(mod, ["ban"])).not.toThrow();
  });

  it("refuses everyone on stand-in settings and unknown overrides", async () => {
    const unread = (ctx: ToolContext): ToolContext => {
      const copy = { ...ctx };
      bindContextConfig(copy, { rows: contextConfig(ctx)!.rows, overrides: markConfigUnknown([]) });
      return copy;
    };
    for (const ctx of [unread(mod), unread(owner), { ...mod, degraded: true }]) expectCode(refusal(() => requireCommands(ctx, ["ban"])), "settings_loading");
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

  it("asks for Connect in a voice channel for anything but seeing it", async () => {
    const { voice } = w.channels;
    w.home.setOverwrites(voice.id, [{ id: w.roles.mod.id, deny: ["Connect"] }]);
    expect((await refusalOf(requireChannelPerms(mod, voice, ["ManageChannels"]))).reason).toBe(`You need **Connect** in <#${voice.id}> for that.`);
    expectCode(await refusalOf(requireChannelPerms(mod, voice, ["ManageChannels", "Connect"])), "asker_permission", /^You need \*\*Connect\*\* in/);
    await requireChannelPerms(mod, voice, ["ViewChannel"]);
    await requireChannelPerms(mod, voice, []);
    await requireChannelPerms(await contextFor(w, w.members.admin), voice, ["ManageChannels"], "asker");
    w.home.setOverwrites(voice.id, [{ id: w.roles.zaru.id, deny: ["Connect"] }]);
    expectCode(await refusalOf(requireChannelPerms(mod, voice, ["ManageMessages"])), "bot_permission", /ZARU is missing \*\*Connect\*\*/);
  });

  it("says the same for a channel that isn't here and one the asker can't see", async () => {
    const reasons = [await refusalOf(requireChannelPerms(mod, w.channels.vault, [])), await refusalOf(requireChannelPerms(mod, w.foreign.channel, []))].map((r) => r.reason);
    expect(new Set(reasons).size).toBe(1);
  });

  it("tells members only that it can't find the channel, and staff also where it looked", async () => {
    const member = await contextFor(w, w.members.member);
    for (const place of [w.channels.vault, w.foreign.channel]) {
      expect((await refusalOf(requireChannelPerms(member, place, []))).reason).toBe("I can't find that channel.");
      expect((await refusalOf(requireChannelPerms(mod, place, []))).reason).toBe("I can't find that among the channels we can both open.");
    }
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

describe("private threads", () => {
  it("are asked about once, not once for every person and every look", async () => {
    w.rest.clear();
    for (let i = 0; i < 3; i++) for (const who of [w.members.member, w.members.vip]) expect(await memberCanView(who, w.threads.secret)).toBe(false);
    expect(w.rest.calls.map((call) => call.route)).toEqual([`/channels/${w.threads.secret.id}/thread-members`]);
  });

  it("whose members Discord refuses are asked about again only once ZARU is in them", async () => {
    const asked = () => w.rest.calls.filter((call) => call.route.endsWith("/thread-members")).length;
    const other = w.home.addThread({ name: "other", parentId: w.channels.general.id, private: true, memberIds: [w.members.member.id] }) as ThreadChannel;
    w.rest.clear();
    let refusals = [50001];
    w.rest.on("GET", /thread-members$/, () => {
      const code = refusals.shift();
      if (code !== undefined) throw discordError(code);
      return [{ id: other.id, user_id: w.members.member.id, join_timestamp: new Date().toISOString(), flags: 0 }];
    });
    for (let i = 0; i < 3; i++) expect(await memberCanView(w.members.member, other)).toBe(false);
    expect(asked()).toBe(1);
    (other.members as any)._add({ id: other.id, user_id: w.me.id, join_timestamp: new Date().toISOString(), flags: 0 });
    expect(await memberCanView(w.members.member, other)).toBe(true);
    expect(asked()).toBe(2);
    // a list that only failed to come is asked for again right away
    const third = w.home.addThread({ name: "third", parentId: w.channels.general.id, private: true, memberIds: [w.members.member.id] }) as ThreadChannel;
    refusals = [0];
    expect(await memberCanView(w.members.member, third)).toBe(false);
    expect(await memberCanView(w.members.member, third)).toBe(true);
  });

  it("with fifty members or more are never called staff-only: Discord stops counting there", async () => {
    const thread = w.home.addThread({ name: "big", parentId: w.channels.general.id, private: true, memberIds: [w.members.mod.id] }) as ThreadChannel;
    await thread.members.fetch();
    expect(nonStaffCanView(thread, contextConfig(mod)!.rows)).toBe(false);
    thread.memberCount = 50;
    for (let i = 0; i < 50; i++) (thread.members as any)._add({ id: thread.id, user_id: w.home.addMember({ username: `m${i}`, roles: [w.roles.mod.id] }).id, join_timestamp: new Date().toISOString(), flags: 0 });
    expect(nonStaffCanView(thread, contextConfig(mod)!.rows)).toBe(true);
  });
});

describe("a timed-out ZARU", () => {
  it("says so before anything is tried", () => {
    w.me.communicationDisabledUntilTimestamp = Date.now() + 600_000;
    expectCode(refusal(() => gate({}, mod)), "bot_permission", /ZARU is timed out/);
    expect(() => gate({ risk: "read" }, mod)).not.toThrow();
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

  it("says that nobody can time out an administrator, whoever asks", () => {
    for (const ctx of [mod, owner]) expectCode(refusal(() => requireMemberTarget(ctx, w.members.admin, { ...punish, botNeeds: "moderate" })), "hierarchy", /has Administrator, and Discord doesn't let anyone time out an administrator/);
    // for anything else the ranks come first
    expectCode(refusal(() => requireMemberTarget(mod, w.members.admin, { ...punish, botNeeds: "kick" })), "hierarchy", /at or above yours/);
    expectCode(refusal(() => requireMemberTarget(mod, w.members.mod2, { ...punish, botNeeds: "moderate" })), "hierarchy", /at or above yours/);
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

  it("counts the powers a role has in single channels", async () => {
    const helper = w.home.addRole({ name: "Helper", position: 3 });
    w.home.setOverwrites(w.channels.general.id, [{ id: helper.id, allow: ["ManageMessages"] }]);
    // the mod holds Manage Messages everywhere, so there too
    expect(() => requireGrantable(mod, helper, w.members.member)).not.toThrow();
    w.home.setOverwrites(w.channels.general.id, [{ id: helper.id, allow: ["ManageWebhooks"] }]);
    expectCode(refusal(() => requireGrantable(mod, helper, w.members.member)), "asker_permission", new RegExp(`Manage Webhooks\\*\\* in <#${w.channels.general.id}>`));
    for (const to of ["automatic", "many"] as const) expectCode(refusal(() => requireGrantable(mod, helper, to)), "protected", /moderator powers in a channel/);
    expect(() => requireGrantable(owner, helper, w.members.member)).not.toThrow();
    // a channel the asker can't see is not named
    w.home.setOverwrites(w.channels.general.id, []);
    w.home.setOverwrites(w.channels.vault.id, [{ id: w.guild.id, deny: ["ViewChannel"] }, { id: helper.id, allow: ["ManageMessages"] }, { id: w.roles.mod.id, deny: ["ManageMessages"] }, { id: w.roles.zaru.id, allow: ["ViewChannel"] }]);
    const hidden = refusal(() => requireGrantable(mod, helper, w.members.member));
    expectCode(hidden, "asker_permission", /in a channel you can't see/);
    expect(hidden.reason).not.toContain(w.channels.vault.id);
  });

  it("leaves Manage Permissions in a channel to administrators, as Discord does", async () => {
    w.home.setOverwrites(w.channels.general.id, [{ id: w.roles.mod.id, allow: ["ManageRoles"] }]);
    expectCode(refusal(() => requireHoldsPerms(mod, ["ManageRoles"], w.channels.general)), "asker_permission", /Only an administrator/);
    expect(() => requireHoldsPerms(mod, ["ManageMessages"], w.channels.general)).not.toThrow();
    const admin = await contextFor(w, w.members.admin);
    expect(() => requireHoldsPerms(admin, ["ManageRoles"], w.channels.general)).not.toThrow();
    expect(() => requireHoldsPerms(owner, ["ManageRoles"], w.channels.general)).not.toThrow();
  });

  it("leaves a permission ZARU doesn't know to administrators and the owner", async () => {
    const unknown = 1n << 53n;
    expectCode(refusal(() => requireHoldsPerms(mod, unknown)), "asker_permission", /doesn't know yet/);
    expect(() => requireHoldsPerms(mod, PermissionFlagsBits.SendMessages)).not.toThrow();
    expect(() => requireHoldsPerms(owner, unknown)).not.toThrow();
    const admin = await contextFor(w, w.members.admin);
    expect(() => requireHoldsPerms(admin, unknown)).not.toThrow();
  });

  it("never hands out a powerful role automatically", () => {
    const strong = w.home.addRole({ name: "Kicker", position: 3, perms: ["KickMembers"] });
    for (const to of ["automatic", "many"] as const) expectCode(refusal(() => requireGrantable(owner, strong, to)), "protected", /automatically/);
    expect(() => requireGrantable(owner, w.roles.vip, "automatic")).not.toThrow();
  });

  it("never hands out a staff or protected role automatically, whoever asks", async () => {
    // a rank-mapped role without any power of its own
    w.home.mapRank(w.roles.member.id, "mod");
    w.settings.features.protectedRoleIds = [w.roles.vip.id];
    for (const role of [w.roles.member, w.roles.vip]) {
      for (const to of ["automatic", "many"] as const) for (const who of [owner, mod]) expectCode(refusal(() => requireGrantable(who, role, to)), "protected", /automatically/);
      expect(() => requireGrantable(owner, role, w.members.bot)).not.toThrow();
    }
    // while ZARU doesn't know the staff roles, it can't tell
    w.home.setConfig({ permissionRows: markConfigUnknown([]) });
    const late = await contextFor(w, w.members.owner);
    expectCode(refusal(() => requireGrantable(late, w.roles.vip, "many")), "settings_loading");
    expect(() => requireGrantable(late, w.roles.vip, w.members.bot)).not.toThrow();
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
    w.home.setOverwrites(w.channels.staff.id, [{ id: w.guild.id, deny: ["ViewChannel"] }, { id: w.members.member.id, type: "member", allow: ["ViewChannel"] }, { id: w.roles.zaru.id, allow: ["ViewChannel"] }]);
    expect(nonStaffCanView(w.channels.staff, rows)).toBe(true);
  });

  it("covers a reply only when every reader could read the source", () => {
    expect(audienceCovers(w.channels.general, w.channels.staff)).toBe(true);
    expect(audienceCovers(w.channels.staff, w.channels.general)).toBe(false);
    expect(audienceCovers(w.channels.staff, w.channels.log)).toBe(true);
    expect(audienceCovers(w.threads.secret, w.channels.general)).toBe(false);
    expect(audienceCovers(w.channels.general, w.foreign.channel)).toBe(false);
  });

  it("covers what was written in a voice channel only for those who can connect", () => {
    const { voice, general, staff } = w.channels;
    expect(audienceCovers(voice, general, "messages")).toBe(true);
    w.home.setOverwrites(voice.id, [{ id: w.guild.id, deny: ["Connect"] }, { id: w.roles.mod.id, allow: ["Connect"] }]);
    // its name is still for everyone who sees it
    expect(audienceCovers(voice, general)).toBe(true);
    expect(audienceCovers(voice, general, "messages")).toBe(false);
    w.home.setOverwrites(voice.id, [{ id: w.roles.vip.id, deny: ["Connect"] }]);
    expect(audienceCovers(voice, general, "messages")).toBe(false);
    expect(audienceCovers(voice, general)).toBe(true);
    // a text channel is read without connecting
    expect(audienceCovers(general, staff, "messages")).toBe(true);
  });

  it("covers what was written in a channel only for those who can read its history", () => {
    const { general, voice } = w.channels;
    w.home.setOverwrites(general.id, [{ id: w.guild.id, deny: ["ReadMessageHistory"] }, { id: w.roles.vip.id, allow: ["ReadMessageHistory"] }]);
    expect(audienceCovers(general, voice, "messages")).toBe(false);
    expect(audienceCovers(general, voice)).toBe(true);
  });

  it("doesn't count bots as readers, by their own role, by name or by a role they share", () => {
    const { bot, member } = w.members;
    const own = w.home.addRole({ name: "Music", position: 3, botId: bot.id });
    const shared = w.home.addRole({ name: "Helpers", position: 2 });
    const hidden = { id: w.guild.id, deny: ["ViewChannel" as const] };
    const readers = { id: w.roles.member.id, allow: ["ViewChannel" as const] };
    const zaru = { id: w.roles.zaru.id, allow: ["ViewChannel" as const] };
    const source = w.home.addChannel({ name: "art", overwrites: [hidden, readers, zaru] });
    const reply = w.home.addChannel({ name: "chat", overwrites: [hidden, readers, zaru, { id: own.id, allow: ["ViewChannel"] }] });
    expect(audienceCovers(source, reply)).toBe(true);
    w.home.setOverwrites(reply.id, [hidden, readers, zaru, { id: bot.id, type: "member", allow: ["ViewChannel"] }]);
    expect(audienceCovers(source, reply)).toBe(true);
    w.home.setOverwrites(reply.id, [hidden, readers, zaru, { id: w.home.addMember({ username: "guest" }).id, type: "member", allow: ["ViewChannel"] }]);
    expect(audienceCovers(source, reply)).toBe(false);
    // a role the source turns away: only the people who hold it count
    w.home.setOverwrites(reply.id, [hidden, readers, zaru]);
    w.home.setOverwrites(source.id, [{ id: shared.id, deny: ["ViewChannel"] }]);
    w.home.setRoles(bot.id, [w.roles.member.id, shared.id]);
    expect(audienceCovers(source, reply)).toBe(true);
    w.home.setRoles(member.id, [w.roles.member.id, shared.id]);
    expect(audienceCovers(source, reply)).toBe(false);
  });

  it("calls a private thread staff-only only when nobody else can open it", async () => {
    const rows = contextConfig(mod)!.rows;
    const thread = w.home.addThread({ name: "staff only", parentId: w.channels.general.id, private: true, memberIds: [w.members.mod.id] }) as ThreadChannel;
    for (const id of [w.members.mod.id, w.me.id]) await thread.members.fetch({ member: id });
    expect(nonStaffCanView(thread, rows)).toBe(false);
    w.home.setOverwrites(w.channels.general.id, [{ id: w.roles.vip.id, allow: ["ManageThreads"] }]);
    expect(nonStaffCanView(thread, rows)).toBe(true);
    w.home.setOverwrites(w.channels.general.id, [{ id: w.members.member.id, type: "member", allow: ["ManageThreads"] }]);
    expect(nonStaffCanView(thread, rows)).toBe(true);
    w.home.setOverwrites(w.channels.general.id, [{ id: w.members.mod2.id, type: "member", allow: ["ManageThreads"] }]);
    expect(nonStaffCanView(thread, rows)).toBe(false);
    w.home.setOverwrites(w.channels.general.id, [{ id: "999999999999999999", type: "member", allow: ["ManageThreads"] }]);
    expect(nonStaffCanView(thread, rows)).toBe(true);
  });
});

describe("everyReaderCanRead", () => {
  const hidden = () => [{ id: w.guild.id, deny: ["ViewChannel" as const] }, { id: w.roles.zaru.id, allow: ["ViewChannel" as const] }];
  const open = (id: string, type: "role" | "member" = "role") => ({ id, type, allow: ["ViewChannel" as const] });
  /** a channel that only these can open */
  const room = (name: string, ...allowed: Array<ReturnType<typeof open>>) => w.home.addChannel({ name, overwrites: [...hidden(), ...allowed] });

  it("goes by the people in the room, where audienceCovers goes by its roles", () => {
    // whoever holds Helpers here is a mod as well, so everyone in the room can open the place
    const helpers = w.home.addRole({ name: "Helpers", position: 3 });
    const told = room("mods", open(w.roles.mod.id));
    const reply = room("helpers", open(helpers.id));
    w.home.setRoles(w.members.mod.id, [w.roles.mod.id, helpers.id]);
    expect(audienceCovers(told, reply, "messages")).toBe(false);
    expect(everyReaderCanRead(told, reply)).toBe(true);
    // one person more in the room, who can't
    w.home.setRoles(w.members.member.id, [w.roles.member.id, helpers.id]);
    expect(everyReaderCanRead(told, reply)).toBe(false);
  });

  it("counts everyone who can open the reply's channel, but no bots", () => {
    const told = room("mods", open(w.roles.mod.id));
    const reply = room("art", open(w.members.mod.id, "member"), open(w.members.bot.id, "member"));
    // the owner and administrators read everything
    expect(readersOf(reply)!.map((member) => member.id)).toEqual(expect.arrayContaining([w.members.mod.id, w.members.owner.id]));
    expect(readersOf(reply)!.map((member) => member.id)).not.toContain(w.members.bot.id);
    expect(everyReaderCanRead(told, reply)).toBe(true);
    expect(everyReaderCanRead(told, w.channels.general)).toBe(false);
    expect(everyReaderCanRead(w.channels.general, reply)).toBe(true);
  });

  it("asks for the history of the place, and for Connect in a voice channel", () => {
    const reply = room("mod talk", open(w.roles.mod.id));
    const told = room("mods", open(w.roles.mod.id));
    expect(everyReaderCanRead(told, reply)).toBe(true);
    w.home.setOverwrites(told.id, [...hidden(), { id: w.roles.mod.id, allow: ["ViewChannel"], deny: ["ReadMessageHistory"] }]);
    expect(everyReaderCanRead(told, reply)).toBe(false);
    const { voice } = w.channels;
    expect(everyReaderCanRead(voice, reply)).toBe(true);
    w.home.setOverwrites(voice.id, [{ id: w.guild.id, deny: ["Connect"] }]);
    expect(everyReaderCanRead(voice, reply)).toBe(false);
  });

  it("reads a thread by its channel, and never covers a private one", () => {
    const reply = room("mod talk", open(w.roles.mod.id));
    const told = room("mods", open(w.roles.mod.id));
    const thread = w.home.addThread({ name: "plans", parentId: told.id });
    expect(everyReaderCanRead(thread, reply)).toBe(true);
    expect(everyReaderCanRead(told, w.home.addThread({ name: "more plans", parentId: reply.id }))).toBe(true);
    expect(everyReaderCanRead(w.home.addThread({ name: "secret plans", parentId: told.id, private: true, memberIds: [w.members.mod.id] }), reply)).toBe(false);
    // who is in a private thread counts as everyone who can open its channel
    expect(everyReaderCanRead(told, w.threads.secret)).toBe(false);
  });

  it("says no when it can't tell: a member it doesn't know, another server, a thread without its channel", () => {
    const { general, staff } = w.channels;
    expect(everyReaderCanRead(general, staff)).toBe(true);
    expect(everyReaderCanRead(general, w.foreign.channel)).toBe(false);
    expect(everyReaderCanRead(w.foreign.channel, staff)).toBe(false);
    const lost = Object.create(general, { permissionsFor: { value: () => null } }) as typeof general;
    expect(everyReaderCanRead(lost, staff)).toBe(false);
    expect(readersOf(lost)!.length).toBe(readersOf(general)!.length);
    w.guild.members.cache.delete(w.members.vip.id);
    expect(readersOf(staff)).toBeNull();
    expect(everyReaderCanRead(general, staff)).toBe(false);
  });

  it("takes the room's readers once for a whole turn", () => {
    const { general, staff, log } = w.channels;
    const readers = readersOf(staff);
    for (const told of [general, log, staff]) expect(everyReaderCanRead(told, staff, readers), told.name).toBe(everyReaderCanRead(told, staff));
    expect(everyReaderCanRead(general, staff, null)).toBe(false);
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

  it("reads the text and its links as a reader and a browser would", () => {
    w.settings.moderation.blockedWords = ["badword"];
    const fake = ["https://dlscord\u00ad-gift.com/x", "https://dls\u200bcord-gift.com/x", "https://\uff44lscord-gift.com/x", "https://dlscord-gift。com/x", "https://dlscord%2dgift.com/x", "https://discord.com@dlscord-gift.com/x"];
    for (const link of fake) expectCode(refusal(() => checkPostText(mod, `free stuff ${link}`)), "blocked_text", /scam/);
    for (const word of ["bad\u200bword", "\uff42adword"]) expectCode(refusal(() => checkPostText(mod, word)), "blocked_text", /blocked words/);
    expectCode(refusal(() => checkPostText(mod, `https://discord.com/api/v10/webhooks/123456789012345678/${"a".repeat(60)}`)), "blocked_text", /webhook link/);
  });

  it("refuses link text that names another site, and passes link text that doesn't", () => {
    const disguised = [
      '[discord.com](https://evil.example/x "hi")', "[**discord.com**](https://evil.example/x)", "[discord\u200b.com](https://evil.example/x)",
      "[discord.com/nitro free](https://evil.example/x)", "[https://discord.com](<https://evil.example/x>)", "[[discord.com]](https://evil.example/x)", "[👉 discord。com](https://evil.example/x)",
    ];
    for (const text of disguised) expectCode(refusal(() => checkPostText(mod, text)), "blocked_text", /points somewhere else/);
    for (const text of ["[How to install Node.js](https://nodejs.org)", "[Node.js guide](https://nodejs.org)", "[discord.com/safety](https://www.discord.com/safety)", "[our rules](https://example.com/rules)"]) {
      expect(checkPostText(mod, text)).toBe(text);
    }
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
    expect(commandFamily("case", "modmail")).toEqual(["case", "modmail"]);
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
