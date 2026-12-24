import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { riskForEffect, stepEffect } from "../../policy.js";
import { createRegistry, validateToolDefinition } from "../../registry.js";
import { clearAgentRuntimeForTests } from "../../runtime.js";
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

  it("read the consequence rule from core", () => {
    expect(riskForEffect(stepEffect({ raises: true, fanout: 9 }))).toBe("low");
    expect(riskForEffect(stepEffect({ lowers: true }))).toBe("confirm");
  });
});
