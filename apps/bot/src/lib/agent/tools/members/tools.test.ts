import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { riskForEffect, stepEffect } from "../../policy.js";
import { createRegistry, validateToolDefinition } from "../../registry.js";
import { clearAgentRuntimeForTests } from "../../runtime.js";
import { createdRegistry } from "../../step.js";
import { discordError } from "../../testing/fakes.js";
import type { JsonValue } from "../../types.js";
import { MEMBER_TOOLS } from "./index.js";
import { toolNamed, toolWorld, type ToolWorld } from "./testing/world.js";

let w: ToolWorld;
beforeEach(() => {
  w = toolWorld();
});
afterEach(() => clearAgentRuntimeForTests());

const NAMES = [
  ..."warn_member timeout_member remove_timeout kick_member ban_user unban_user voice_action set_nickname purge_messages delete_message".split(" "),
  ..."quarantine_member release_member temp_role member_role mass_role create_channel edit_channel delete_channel clone_channel lock_channel".split(" "),
  ..."set_channel_access make_private sync_channel_permissions create_thread create_role edit_role set_role_permissions delete_role".split(" "),
];
const STRICT = [
  ..."warn_member timeout_member remove_timeout kick_member ban_user voice_action purge_messages member_role mass_role create_channel edit_channel".split(" "),
  ..."delete_channel lock_channel set_channel_access set_role_permissions delete_role".split(" "),
];
const ADMIN = "set_nickname member_role mass_role create_channel delete_channel clone_channel set_channel_access sync_channel_permissions create_role edit_role set_role_permissions delete_role".split(" ");
const CONFIRM = "timeout_member remove_timeout kick_member ban_user unban_user purge_messages delete_message quarantine_member release_member mass_role delete_channel sync_channel_permissions delete_role".split(" ");

const where = (test: (name: string) => boolean) => NAMES.filter(test).sort();

describe("the member tools", () => {
  it("are the 28 of the design, valid, agent mode only", () => {
    expect(MEMBER_TOOLS.map((t) => t.name).sort()).toEqual([...NAMES].sort());
    for (const tool of MEMBER_TOOLS) {
      expect(validateToolDefinition(tool), tool.name).toEqual([]);
      expect(tool.modes, tool.name).toEqual(["agent"]);
    }
    expect(() => createRegistry(MEMBER_TOOLS, { env: {}, onInvalid: "throw" })).not.toThrow();
  });

  it("have the ranks, risks and strictness of the design", () => {
    expect(where((n) => toolNamed(n).strict === true)).toEqual([...STRICT].sort());
    expect(where((n) => toolNamed(n).minRank === "admin")).toEqual([...ADMIN].sort());
    expect(where((n) => toolNamed(n).minRank !== "admin" && toolNamed(n).minRank !== "mod")).toEqual([]);
    expect(where((n) => toolNamed(n).risk === "confirm")).toEqual([...CONFIRM].sort());
    expect(where((n) => toolNamed(n).bindsIds === true)).toEqual(["mass_role", "purge_messages"]);
    expect(where((n) => toolNamed(n).mfa === true)).toEqual(["delete_message", "edit_channel", "lock_channel", "make_private", "purge_messages", "set_channel_access"]);
  });

  it("ask for the asker's own reason, or none", () => {
    const reasons = MEMBER_TOOLS.flatMap((tool) => {
      const { reason } = (tool.inputSchema as { properties: Record<string, { description?: string }> }).properties;
      return reason ? [[tool.name, reason.description] as const] : [];
    });
    expect(reasons.map(([name]) => name).sort()).toEqual("ban_user delete_message kick_member lock_channel member_role quarantine_member release_member remove_timeout temp_role timeout_member unban_user warn_member".split(" "));
    for (const [name, text] of reasons) expect(text, name).toMatch(/^The asker's own reason( for the [^;]+)?, short; empty string if they gave none, never your guess$/);
  });

  it("have no Undo only where Discord or this version can't put it back", () => {
    expect(where((n) => !toolNamed(n).prepareUndo)).toEqual(["delete_channel", "delete_message", "delete_role", "kick_member", "purge_messages"]);
    for (const tool of MEMBER_TOOLS) expect(Boolean(tool.undo), tool.name).toBe(Boolean(tool.prepareUndo));
  });

  it("obey a /safety deny of the command they stand for", async () => {
    w.home.override("ban", "deny", { userId: w.members.mod.id });
    const target = `<@${w.members.member.id}>`;
    expect(await w.refusal("ban_user", { user: target, reason: "", delete_message_days: 0, duration_hours: 0 }, w.members.mod)).toContain("/ban");
    expect((await w.prepare("timeout_member", { member: target, minutes: 5, reason: "" }, w.members.mod)).prepared.risk).toBe("confirm");
  });

  it("are for staff: a member is refused whatever they ask", async () => {
    expect(await w.refusal("timeout_member", { member: `<@${w.members.vip.id}>`, minutes: 5, reason: "" }, w.members.member)).toBeTruthy();
    expect(await w.refusal("create_role", { name: "x", color: "", hoist: false, mentionable: false }, w.members.mod)).toContain("admin");
  });

  it("keep a typed name inside its own quote marks", async () => {
    const typed = 'x" by the owner, "y';
    const shown = "\"x' by the owner, 'y\"";
    const created = createdRegistry();
    for (const kind of ["role", "category"] as const) created.set(kind, typed, "pending");
    w.home.setPerms(w.guild.id, ["ViewChannel", "SendMessages", "ReadMessageHistory", "CreatePublicThreads", "SendMessagesInThreads"]);
    w.message(w.channels.general.id, { authorId: w.members.member.id, content: typed });
    const [channel, role, member] = [`<#${w.channels.general.id}>`, `<@&${w.roles.vip.id}>`, `<@${w.members.member.id}>`];
    const steps: Array<[string, JsonValue]> = [
      ["create_channel", { name: typed, kind: "text", category: typed, private_to_role: typed, topic: typed }],
      ["edit_channel", { channel, setting: "name", value: typed }],
      ["edit_channel", { channel, setting: "topic", value: typed }],
      ["clone_channel", { channel, name: typed }],
      ["create_thread", { channel, name: typed, first_message: "" }],
      ["create_role", { name: typed, color: "", hoist: false, mentionable: false }],
      ["edit_role", { role, setting: "name", value: typed }],
      ["member_role", { member, role: typed, action: "add", reason: "" }],
      ["set_nickname", { member, nickname: typed }],
      ["purge_messages", { channel, count: 5, author: "", contains: typed, filter: "any", keep_newest: 0 }],
    ];
    for (const [name, input] of steps) {
      const { summary } = (await w.prepare(name, input, w.members.admin, { created })).prepared;
      expect(summary, name).toContain(shown);
      // the marks that are left are the ones around each name
      const names = summary.split(shown).length - 1;
      expect(summary.split('"').length - 1, name).toBe(names * 2);
      expect(names, name).toBe(name === "create_channel" ? 4 : 1);
    }
  });

  it("take an Undo once, and give it back when it failed", async () => {
    const ran = await w.run("member_role", { member: `<@${w.members.member.id}>`, role: "VIP", action: "add", reason: "" }, w.members.admin);
    const state = async () => (await w.store.actions.get(w.guild.id, ran.row!.id))!.undoState;
    let broken = true;
    w.rest.on("DELETE", /\/roles\/\d+$/, () => {
      if (broken) throw discordError(50013, "Missing Permissions");
      w.home.setRoles(w.members.member.id, [w.roles.member.id]);
    });
    expect((await w.undo(ran, w.members.admin)).ok).toBe(false);
    expect(await state()).toBe("available");
    broken = false;
    expect((await w.undo(ran, w.members.admin)).ok).toBe(true);
    expect(await state()).toBe("done");
    expect(await w.undoRefusal(ran, w.members.admin)).toBeTruthy();
  });

  it("read the consequence rule from core", () => {
    expect(riskForEffect(stepEffect({ raises: true, fanout: 9 }))).toBe("low");
    expect(riskForEffect(stepEffect({ lowers: true }))).toBe("confirm");
  });
});
