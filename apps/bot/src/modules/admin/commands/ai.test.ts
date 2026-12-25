// /ai as people use it: what members and staff read, who may change what, and that every answer is for the asker alone.
import type { GuildMember } from "discord.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { aiPolicies } from "@knox/db";
import { forgetGovernance } from "../../../lib/agent/governance/policy-cache.js";
import { createRegistry } from "../../../lib/agent/registry.js";
import { clearAgentRuntimeForTests, setAgentRuntime } from "../../../lib/agent/runtime.js";
import { createWorld, type World } from "../../../lib/agent/testing/fakes.js";
import { logger } from "../../../logger.js";
import { aiCommand } from "./ai.js";

let w: World;
beforeEach(() => {
  for (const name of ["AI_AGENT", "AI_HOME_GUILDS", "AI_AGENT_GUILDS", "AI_POLICY_OWNER_IDS", "AI_PROVIDER"]) vi.stubEnv(name, "");
  vi.stubEnv("ANTHROPIC_API_KEY", "test");
  w = createWorld();
  setAgentRuntime({ registry: createRegistry([]), store: w.store });
  vi.spyOn(logger, "warn").mockImplementation(() => undefined);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  clearAgentRuntimeForTests();
});

const stored = (policy: object, over: object = {}): void => {
  w.db.rows.set(aiPolicies, [{ guildId: w.guild.id, policy, version: 1, ownerId: w.guild.ownerId, ownerTold: null, updatedBy: w.members.admin.id, updatedAt: new Date(), ...over }]);
  forgetGovernance(w.client, w.guild.id);
};

async function use(sub: string, who: GuildMember, options: Record<string, string> = {}, over: object = {}): Promise<{ text: string; body: any; alone: boolean }> {
  const said: any[] = [];
  const flags: unknown[] = [];
  const note = async (body: any) => {
    said.push(body);
    if (body.flags) flags.push(body.flags);
  };
  const interaction = { guild: w.guild, guildId: w.guild.id, channel: w.channels.general, channelId: w.channels.general.id, member: who, user: who.user, client: w.client, inCachedGuild: () => true, reply: note, deferReply: note, editReply: note, options: { getSubcommand: () => sub, getString: (name: string) => options[name] ?? null }, ...over };
  await aiCommand.execute(interaction as never, { client: w.client, settings: w.settings });
  return { text: String(said.at(-1).content), body: said.at(-1), alone: flags.length === 1 && flags[0] === 64 };
}

describe("/ai status", () => {
  it("is short for members, and names only channels they can open", async () => {
    stored({ aiFreeChannelIds: [w.channels.general.id, w.channels.vault.id] });
    const { text, alone } = await use("status", w.members.member);
    expect(text).toContain("answers questions here");
    expect(text).toContain(`stays out of <#${w.channels.general.id}>.`);
    expect(text).not.toContain(w.channels.vault.id);
    expect(text).toContain("/privacy");
    expect(alone).toBe(true);
    stored({ mode: "off" });
    expect((await use("status", w.members.member)).text).toBe("ZARU's AI is off in this server.");
    stored({ mode: "staff" });
    expect((await use("status", w.members.member)).text).toBe("ZARU's AI is for staff only in this server.");
  });

  it("tells staff everything that is set, what doesn't work, and who changed it", async () => {
    w.settings.features.aiChatChannelId = w.channels.general.id;
    stored({ mode: "answers", aiFreeChannelIds: [w.channels.general.id, w.channels.vault.id, "123456789012345678"], coOwnerIds: [w.members.mod.id] });
    const { text } = await use("status", w.members.mod);
    expect(text).toContain("**Mode:** answers: everyone can ask, nobody can act");
    expect(text).toContain(`<#${w.channels.general.id}> and 1 you can't open`);
    expect(text).not.toContain(w.channels.vault.id);
    expect(text).toContain(`**Co-owners:** <@${w.members.mod.id}>`);
    expect(text).toContain("1 channel on the lists of `/ai channels` is gone");
    expect(text).toContain("AI chat channel and AI-free");
    expect(text).toContain(`Last changed by <@${w.members.admin.id}>`);
    stored({ coOwnerIds: [w.members.mod.id] }, { ownerId: w.members.boss.id });
    expect((await use("status", w.members.mod)).text).toMatch(/\*\*Co-owners:\*\* nobody[\s\S]*new owner/);
  });

  it("says what ZARU's host decided, and that the AI isn't running", async () => {
    vi.stubEnv("AI_AGENT", "members");
    expect((await use("status", w.members.mod)).text).toContain("Staff orders go to ZARU's older assistant");
    vi.stubEnv("AI_AGENT", "");
    vi.stubEnv("AI_HOME_GUILDS", w.away.guild.id);
    expect((await use("status", w.members.mod)).text).toContain("This server gets answers only");
    clearAgentRuntimeForTests();
    expect((await use("status", w.members.mod)).text).toContain("isn't running right now");
  });

  it("typed with a prefix it is the short one, for staff too; nobody can read the settings: one line", async () => {
    expect((await use("status", w.members.admin, {}, { isPrefix: true })).text).toContain("answers questions here");
    w.db.failing.on = true;
    forgetGovernance(w.client, w.guild.id);
    expect((await use("status", w.members.admin)).text).toMatch(/still loading/);
  });
});

describe("/ai mode", () => {
  it("is for admins, and off names the spam check while that is on", async () => {
    expect((await use("mode", w.members.mod, { set: "off" })).text).toMatch(/Only admins/);
    expect((await use("mode", w.members.member, { set: "off" })).text).toMatch(/Only admins/);
    expect(w.db.writes).toEqual([]);
    const { text, alone } = await use("mode", w.members.admin, { set: "off" });
    expect(text).toMatch(/^ZARU's AI is off here\. .*Undo buttons.*\/ai mode set:on`\.$/);
    expect(alone).toBe(true);
    w.settings.moderation.aiModeration = true;
    expect((await use("mode", w.members.admin, { set: "off" })).text).toContain("AI spam check is a switch of its own and is still on");
    expect((await use("mode", w.members.admin, { set: "loud" })).text).toMatch(/^Pick one of/);
  });
});

it("anything that opens a panel wants the slash command", async () => {
  expect((await use("trust", w.members.owner, {}, { isPrefix: true })).text).toMatch(/^Use the slash command `\/ai trust`/);
});
