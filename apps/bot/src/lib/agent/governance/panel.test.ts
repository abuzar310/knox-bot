// The panels of /ai: what they show, who may use them, and what a press saves. The database is a stand-in that keeps the
// last saved row; the SQL has its own tests (access.test.ts).
import type { GuildMember } from "discord.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { aiPolicies, levelRewards } from "@knox/db";
import { logger } from "../../../logger.js";
import { ACTIONS_OFF, agentRankOf, gateTool, requireGrantable } from "../gate.js";
import { createRegistry } from "../registry.js";
import { clearAgentRuntimeForTests, setAgentRuntime } from "../runtime.js";
import { contextFor, createWorld, discordError, fakeTool, type World } from "../testing/fakes.js";
import { mayActFor } from "../ui/undo-runner.js";
import { handleAgentPress } from "../ui/buttons.js";
import { openChannels, openTrust } from "./panel.js";
import { forgetGovernance, loadGovernance } from "./policy-cache.js";

let w: World;
let ownerNow: string;
beforeEach(() => {
  for (const name of ["AI_AGENT", "AI_HOME_GUILDS", "AI_POLICY_OWNER_IDS", "AI_PROVIDER", "AI_MFA_TRUSTED_ROLE_IDS"]) vi.stubEnv(name, "");
  vi.stubEnv("ANTHROPIC_API_KEY", "test");
  w = createWorld({ mfa: true });
  setAgentRuntime({ registry: createRegistry([]), store: w.store });
  vi.spyOn(logger, "warn").mockImplementation(() => undefined);
  ownerNow = w.guild.ownerId;
  w.rest.on("GET", /^\/guilds\/(\d+)$/, () => ({ id: w.guild.id, name: "Home", owner_id: ownerNow }));
  const { db } = w.client;
  vi.spyOn(db, "transaction").mockImplementation((async (run: (tx: unknown) => Promise<unknown>) => {
    const result = await run(db);
    const [row] = w.db.writes.filter((write) => write.table === aiPolicies).slice(-1);
    if (row) w.db.rows.set(aiPolicies, [{ ownerId: null, ...(w.db.rows.get(aiPolicies)?.[0] as object), ...row.values, guildId: w.guild.id, updatedAt: new Date() }]);
    return result;
  }) as never);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  clearAgentRuntimeForTests();
});

const stored = (policy: object, over: object = {}): void => {
  w.db.rows.set(aiPolicies, [{ guildId: w.guild.id, policy, version: 1, ownerId: w.guild.ownerId, ownerTold: null, updatedBy: "1", updatedAt: new Date(), ...over }]);
  forgetGovernance(w.client, w.guild.id);
};
const now = async () => (await loadGovernance(w.client, w.guild.id))!;
/** presses it as the router does; what the panel says then */
async function press(member: GuildMember, id: string, values?: string[]): Promise<string> {
  const spec = { member, customId: `knox:ai:pol:${id}`, channel: w.channels.general };
  const pressed = values ? w.discord.pickFromMenu({ ...spec, values }) : w.discord.pressButton(spec);
  await handleAgentPress(pressed.interaction, w.client);
  const edits = w.rest.calls.filter((call) => call.method === "PATCH" && call.route.includes("/webhooks/"));
  return String(edits.at(-1)?.body?.content);
}
const defaults = (panel: Awaited<ReturnType<typeof openChannels>>): string[][] => panel.components.map((row) => ((row.components[0]!.toJSON() as { default_values?: Array<{ id: string }> }).default_values ?? []).map((one) => one.id));

describe("/ai channels", () => {
  it("saves what is picked, at once and for admins only", async () => {
    const { general, staff } = w.channels;
    expect((await openChannels(w.client, w.guild, w.members.mod.id)).content).toMatch(/Only admins/);
    expect((await openChannels(w.client, w.guild, w.members.admin.id)).components).toHaveLength(2);
    expect(await press(w.members.mod, "free:0", [general.id])).toMatch(/Only admins/);
    expect((await now()).version).toBe(0);
    expect(await press(w.members.admin, "free:0", [general.id, staff.id])).toContain("Saved.");
    expect(await press(w.members.admin, "quiet:1", [general.id])).toContain("Saved.");
    expect((await now()).policy).toMatchObject({ aiFreeChannelIds: [general.id, staff.id], noFollowUpChannelIds: [general.id] });
    expect(await press(w.members.admin, "free:2", [])).toContain("Saved.");
    expect((await now()).policy.aiFreeChannelIds).toEqual([]);
    const lines = w.discord.postsIn(w.channels.log.id).map((post) => post.embeds[0].description as string);
    expect(lines[0]).toBe(`ZARU's AI stays out of: added <#${general.id}>, <#${staff.id}>.\nChanged by <@${w.members.admin.id}>`);
    expect(lines[2]).toContain("taken off");
  });

  it("an old panel saves nothing and shows what is set now", async () => {
    stored({ aiFreeChannelIds: [w.channels.staff.id] }, { version: 4 });
    expect(await press(w.members.admin, "free:3", [])).toMatch(/changed while you had them open/);
    expect((await now()).policy.aiFreeChannelIds).toEqual([w.channels.staff.id]);
  });

  it("keeps the channels this admin can't open, and never names them", async () => {
    const manager = w.home.addMember({ username: "manager", roles: [w.home.addRole({ name: "Manager", position: 7, perms: ["ManageGuild"] }).id] });
    w.home.mapRank(manager.roles.highest.id, "admin");
    stored({ aiFreeChannelIds: [w.channels.vault.id, w.channels.general.id] });
    const panel = await openChannels(w.client, w.guild, manager.id);
    expect(defaults(panel)).toEqual([[w.channels.general.id], []]);
    expect(panel.content).toContain("1 more on these lists");
    expect(panel.content).not.toContain(w.channels.vault.id);
    // a made-up press can't add one either
    await press(manager, "free:1", [w.channels.staff.id]);
    expect((await now()).policy.aiFreeChannelIds).toEqual([w.channels.vault.id]);
  });

  it("says that the spam check still reads there, and that the AI channel falls silent", async () => {
    w.settings.moderation.aiModeration = true;
    w.settings.features.aiChatChannelId = w.channels.general.id;
    stored({ aiFreeChannelIds: [w.channels.category.id] });
    const { content } = await openChannels(w.client, w.guild, w.members.admin.id);
    expect(content).toContain("/antiraid ai");
    expect(content).toContain("is the AI chat channel");
  });
});

describe("/ai trust", () => {
  const save = async (who = w.members.owner) => press(who, "save");

  it("is the server owner's: nobody else opens it, picks in it or saves it, a co-owner least of all", async () => {
    stored({ coOwnerIds: [w.members.admin.id] });
    for (const member of [w.members.admin, w.members.mod, w.members.boss]) {
      expect((await openTrust(w.client, w.guild, member.id)).content).toBe("Only the server owner can change this.");
      for (const word of ["co", "mfa"]) expect(await press(member, word, [member.id])).toMatch(/Only the server owner/);
      expect(await save(member)).toMatch(/Only the server owner/);
    }
    expect((await now()).policy.coOwnerIds).toEqual([w.members.admin.id]);
  });

  it("counts only after Save", async () => {
    await openTrust(w.client, w.guild, w.members.owner.id);
    expect(await press(w.members.owner, "co", [w.members.mod.id, w.members.member.id, w.members.bot.id, w.members.owner.id])).toContain(`After **Save** these count: <@${w.members.mod.id}>, <@${w.members.member.id}>`);
    expect((await now()).policy.coOwnerIds).toEqual([]);
    const said = await save();
    expect(said).toContain("Saved. They count from now on.");
    expect(said).toContain(`<@${w.members.member.id}> has no staff role`);
    expect((await now())).toMatchObject({ ownerId: w.guild.ownerId, policy: { coOwnerIds: [w.members.mod.id, w.members.member.id], mfaTrustedRoleIds: null } });
    const { permissionRows } = await w.client.guildConfig.get(w.guild.id);
    expect([w.members.mod, w.members.member, w.members.admin].map((member) => agentRankOf(member, permissionRows))).toEqual(["owner", "member", "admin"]);
  });

  it("takes staff roles only, and none that ZARU gives out by itself", async () => {
    const { mod, admin, member, zaru } = w.roles;
    w.db.rows.set(levelRewards, [{ roleId: admin.id }]);
    await openTrust(w.client, w.guild, w.members.owner.id);
    const said = await press(w.members.owner, "mfa", [mod.id, admin.id, member.id, zaru.id, w.guild.id]);
    expect(said).toContain(`<@&${admin.id}> is one ZARU gives out by itself`);
    expect(said).toContain(`<@&${member.id}> isn't a staff role`);
    await save();
    expect((await now()).policy.mfaTrustedRoleIds).toEqual([mod.id]);
  });

  it("the last owner can't save it once the server has another one", async () => {
    await openTrust(w.client, w.guild, w.members.owner.id);
    await press(w.members.owner, "co", [w.members.mod.id]);
    ownerNow = w.members.boss.id;
    expect(await save()).toMatch(/Only the server owner/);
    w.rest.on("GET", /^\/guilds\/(\d+)$/, () => {
      throw discordError(50001);
    });
    expect(await save(w.members.boss)).toMatch(/couldn't check who owns this server/);
    expect((await now()).version).toBe(0);
  });

  it("a new owner sees the old lists, paused, and ends the pause by saving them as they are", async () => {
    stored({ coOwnerIds: [w.members.mod.id] }, { ownerId: w.members.boss.id });
    expect((await openTrust(w.client, w.guild, w.members.owner.id)).content).toContain("paused until you save it");
    expect(await save()).toContain("Saved.");
    expect(await now()).toMatchObject({ version: 2, ownerId: w.guild.ownerId, policy: { coOwnerIds: [w.members.mod.id] } });
  });

  it("a panel from before a change or a restart saves nothing", async () => {
    expect(await save()).toMatch(/took too long/);
    await openTrust(w.client, w.guild, w.members.owner.id);
    stored({ mode: "answers" }, { version: 7 });
    expect(await save()).toMatch(/changed while you had them open/);
    expect((await now()).version).toBe(7);
  });

  it("needs the AI to run, because its buttons do", async () => {
    clearAgentRuntimeForTests();
    expect(await openTrust(w.client, w.guild, w.members.owner.id)).toMatchObject({ content: expect.stringContaining("isn't running"), components: [] });
  });
});

describe("what a co-owner is", () => {
  it("owner rank, with their own Discord permissions, the 2FA rule and the role rules of everyone else", async () => {
    stored({ coOwnerIds: [w.members.mod.id] });
    const ctx = await contextFor(w, w.members.mod);
    expect(ctx.rank).toBe("owner");
    const gate = (over: object) => () => gateTool(fakeTool({ name: "x", risk: "low", minRank: "admin", ...over }), ctx, []);
    expect(gate({})).not.toThrow();
    expect(gate({ askerPerms: ["ManageGuild"] })).toThrow(/You need \*\*Manage Server\*\*/);
    expect(gate({ askerPerms: ["BanMembers"] })).toThrow(/requires 2FA/);
    // mapped to a rank: only the server owner gives it
    w.home.mapRank(w.roles.vip.id, "dj");
    expect(() => requireGrantable(ctx, w.roles.vip, w.members.member)).toThrow(/only the server owner can give it/);
    stored({ mode: "answers", coOwnerIds: [w.members.mod.id] });
    const off = await contextFor(w, w.members.mod);
    expect(() => gateTool(fakeTool({ name: "x", risk: "low" }), off, [])).toThrow(ACTIONS_OFF);
  });

  it("the saved roles pass the 2FA rule instead of the line in .env, and nobody but the owner gives them out", async () => {
    const tool = fakeTool({ name: "x", risk: "low", minRank: "mod", askerPerms: ["BanMembers"] });
    const passes = async () => {
      const ctx = await contextFor(w, w.members.mod);
      try {
        gateTool(tool, ctx, []);
        return true;
      } catch {
        return false;
      }
    };
    vi.stubEnv("AI_MFA_TRUSTED_ROLE_IDS", w.roles.mod.id);
    expect(await passes()).toBe(true);
    stored({ mfaTrustedRoleIds: [] });
    expect(await passes()).toBe(false);
    stored({ mfaTrustedRoleIds: [w.roles.mod.id] });
    expect(await passes()).toBe(true);
    // another owner: the list counts as empty, and the line in .env doesn't step in
    stored({ mfaTrustedRoleIds: [w.roles.mod.id] }, { ownerId: w.members.boss.id });
    expect(await passes()).toBe(false);
    stored({ mfaTrustedRoleIds: [w.roles.vip.id] });
    const ctx = await contextFor(w, w.members.admin);
    expect(() => requireGrantable(ctx, w.roles.vip, w.members.member)).toThrow(/\/ai trust/);
  });

  it("may take back what an admin asked for, not once their staff role or the owner is gone", async () => {
    const may = () => mayActFor(w.guild, w.client, w.members.mod.id, w.members.admin.id);
    expect(await may()).toBe(false);
    stored({ coOwnerIds: [w.members.mod.id] });
    expect(await may()).toBe(true);
    stored({ coOwnerIds: [w.members.mod.id] }, { ownerId: w.members.boss.id });
    expect(await may()).toBe(false);
    stored({ coOwnerIds: [w.members.mod.id] });
    w.home.setRoles(w.members.mod.id, [w.roles.member.id]);
    expect(await may()).toBe(false);
  });
});
