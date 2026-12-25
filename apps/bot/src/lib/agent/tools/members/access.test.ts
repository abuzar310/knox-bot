import { ChannelType } from "discord.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { auditLogs } from "@knox/db";
import { lockEdit } from "../../../../modules/moderation/lib/lock-kit.js";
import { findChannelLock, rememberChannelLock } from "../../../../modules/moderation/lib/lockdown.js";
import { markQuarantined, setQuarantineRole } from "../../../role-guard.js";
import { setSelfRolePanelsForTests } from "../../gate.js";
import { clearAgentRuntimeForTests } from "../../runtime.js";
import { ZARU_PERMS, bits, type OverwriteSpec } from "../../testing/fakes.js";
import type { PermissionKey } from "../../types.js";
import { toolWorld, type ToolWorld } from "./testing/world.js";

let w: ToolWorld;
beforeEach(() => {
  w = toolWorld();
});
afterEach(() => clearAgentRuntimeForTests());

const ch = (channel: { id: string }) => `<#${channel.id}>`;
const role = (r: { id: string }) => `<@&${r.id}>`;
const ow = (channel: { id: string }, id: string) => {
  const live = w.guild.channels.cache.get(channel.id)!;
  if (live.isThread()) throw new Error("a thread");
  const entry = live.permissionOverwrites.cache.get(id);
  return entry ? { allow: entry.allow.bitfield.toString(), deny: entry.deny.bitfield.toString() } : null;
};
const LOCKED = (Object.keys(lockEdit()) as PermissionKey[]).filter((k) => lockEdit()[k as keyof ReturnType<typeof lockEdit>] === false);
const lock = (channel: { id: string }, locked = true) => ({ channel: ch(channel), locked, reason: "" });
/** hidden from everyone, ZARU let in by its role's entry, which comes after the deny */
const hidden = (...more: OverwriteSpec[]): OverwriteSpec[] => [{ id: w.guild.id, deny: ["ViewChannel"] }, ...more, { id: w.roles.zaru.id, allow: ["ViewChannel"] }];
const can = (perm: PermissionKey, channel: { id: string }, who = w.members.member) => (w.guild.channels.cache.get(channel.id) as any).permissionsFor(who).has(perm) as boolean;

describe("lock_channel", () => {
  it("locks at once, remembers what was there, and unlocks to exactly that at once", async () => {
    w.home.setOverwrites(w.channels.general.id, [{ id: w.guild.id, allow: ["SendMessages", "AttachFiles"], deny: ["AddReactions"] }]);
    const before = ow(w.channels.general, w.guild.id);
    const step = await w.prepare("lock_channel", lock(w.channels.general), w.members.mod);
    expect(step.prepared).toMatchObject({ risk: "low", effect: { raises: true } });
    const ran = await w.run("lock_channel", lock(w.channels.general), w.members.mod);
    expect(ran.line).toBe(`✅ locked ${ch(w.channels.general)}`);
    expect(LOCKED.length).toBeGreaterThan(1);
    expect(BigInt(ow(w.channels.general, w.guild.id)!.deny) & BigInt(bits(...LOCKED))).toBe(BigInt(bits(...LOCKED)));
    expect(can("SendMessages", w.channels.general)).toBe(false);
    expect(w.tables.rows(auditLogs)).toHaveLength(1);
    // ZARU can still talk there
    expect((w.channels.general as any).permissionsFor(w.guild.members.me).has("SendMessages")).toBe(true);

    const open = await w.prepare("lock_channel", lock(w.channels.general, false), w.members.mod2);
    expect(open.prepared).toMatchObject({ risk: "low", effect: { lowers: true, restores: true } });
    const unlocked = await w.run("lock_channel", lock(w.channels.general, false), w.members.mod2);
    expect(unlocked.line).toContain("as it was before the lock");
    expect(ow(w.channels.general, w.guild.id)).toEqual(before);
    expect(await findChannelLock(w.client, w.guild.id, w.channels.general.id)).toBeNull();
  });

  it("reads the record /lock left, and refuses to lock twice", async () => {
    await rememberChannelLock(w.client, w.guild.id, w.channels.general.id, w.members.admin.id, { SendMessages: true } as never);
    w.home.setOverwrites(w.channels.general.id, [{ id: w.guild.id, deny: LOCKED }]);
    expect(await w.refusalCode("lock_channel", lock(w.channels.general), w.members.mod)).toBe("invalid");
    const step = await w.prepare("lock_channel", lock(w.channels.general, false), w.members.mod);
    expect(step.prepared.risk).toBe("low");
    await w.run("lock_channel", lock(w.channels.general, false), w.members.mod);
    expect(BigInt(ow(w.channels.general, w.guild.id)!.allow) & BigInt(bits("SendMessages"))).not.toBe(0n);
  });

  it("a channel that is read-only on purpose waits for a card that says who will be able to post", async () => {
    w.home.setOverwrites(w.channels.general.id, [{ id: w.guild.id, deny: ["SendMessages"] }]);
    const step = await w.prepare("lock_channel", lock(w.channels.general, false), w.members.mod);
    expect(step.prepared).toMatchObject({ risk: "confirm", effect: { lowers: true, restores: false } });
    expect(step.prepared.effect!.access).toContain(`@everyone can now send messages in ${ch(w.channels.general)}`);
    expect((await w.approve(step)).ok).toBe(true);
    expect(can("SendMessages", w.channels.general)).toBe(true);
  });

  it("a lock that someone changed since is no exact restore any more", async () => {
    await w.run("lock_channel", lock(w.channels.general), w.members.mod);
    w.home.setOverwrites(w.channels.general.id, [{ id: w.guild.id, deny: ["SendMessages"] }]);
    expect((await w.prepare("lock_channel", lock(w.channels.general, false), w.members.mod)).prepared.risk).toBe("confirm");
  });

  it("inside a lockdown, opening one channel is for admins, on a card", async () => {
    await w.run("lock_channel", lock(w.channels.general), w.members.mod);
    w.settings.moderation.lockdownChannelIds = [w.channels.general.id];
    expect(await w.refusalCode("lock_channel", lock(w.channels.general, false), w.members.mod)).toBe("rank");
    const step = await w.prepare("lock_channel", lock(w.channels.general, false), w.members.admin);
    expect(step.prepared.risk).toBe("confirm");
    expect(step.prepared.warnings![0]).toContain("lockdown");
  });

  it("the Undo of a lock opens it exactly and drops the record; the Undo of an unlock brings both back", async () => {
    const ran = await w.run("lock_channel", lock(w.channels.general), w.members.mod);
    expect(await w.undo(ran, w.members.mod)).toMatchObject({ ok: true, risk: "low" });
    expect(ow(w.channels.general, w.guild.id)).toBeNull();
    expect(w.tables.rows(auditLogs)).toEqual([]);

    await w.run("lock_channel", lock(w.channels.general), w.members.mod);
    const unlocked = await w.run("lock_channel", lock(w.channels.general, false), w.members.mod);
    expect(await w.undo(unlocked, w.members.mod)).toMatchObject({ ok: true, risk: "low" });
    expect(can("SendMessages", w.channels.general)).toBe(false);
    expect((await w.prepare("lock_channel", lock(w.channels.general, false), w.members.mod)).prepared.risk).toBe("low");
  });

  it("the Undo is refused after someone changed the channel", async () => {
    const ran = await w.run("lock_channel", lock(w.channels.general), w.members.mod);
    w.home.setOverwrites(w.channels.general.id, [{ id: w.guild.id, deny: ["AddReactions"] }]);
    expect(await w.undoRefusal(ran, w.members.mod)).toContain("Changed since");
  });

  it("threads: locking runs at once, only ZARU's own lock opens without a card", async () => {
    await w.run("lock_channel", lock(w.threads.open), w.members.mod);
    expect((w.threads.open as any).locked).toBe(true);
    expect((await w.prepare("lock_channel", lock(w.threads.open, false), w.members.mod)).prepared.risk).toBe("low");
    await (w.threads.secret as any).setLocked(true);
    expect((await w.prepare("lock_channel", lock(w.threads.secret, false), w.members.admin)).prepared).toMatchObject({ risk: "confirm", effect: { lowers: true } });
  });

  it("threads: one locked by hand after ZARU unlocked it waits for a card", async () => {
    await w.run("lock_channel", lock(w.threads.open), w.members.mod);
    await w.run("lock_channel", lock(w.threads.open, false), w.members.mod);
    await (w.threads.open as any).setLocked(true);
    expect((await w.prepare("lock_channel", lock(w.threads.open, false), w.members.mod)).prepared).toMatchObject({ risk: "confirm", effect: { lowers: true, restores: false } });
  });

  it("an unlock also takes back the entry the lock gave ZARU, so the channel follows its category again", async () => {
    const general = w.channels.general as any;
    expect(general.permissionsLocked).toBe(true);
    // ZARU can write there only as everyone can
    w.home.setPerms(w.roles.zaru.id, ZARU_PERMS.filter((key) => key !== "SendMessages"));
    w.home.setPerms(w.guild.id, ["ViewChannel", "SendMessages", "SendMessagesInThreads", "AddReactions", "ReadMessageHistory"]);
    await w.run("lock_channel", lock(general), w.members.mod);
    expect(ow(general, w.me.id)).not.toBeNull();
    const unlocked = await w.run("lock_channel", lock(general, false), w.members.mod);
    expect(ow(general, w.me.id)).toBeNull();
    expect(general.permissionsLocked).toBe(true);
    // the Undo of the unlock lets ZARU back in too
    expect(await w.undo(unlocked, w.members.mod)).toMatchObject({ ok: true });
    expect(general.permissionsFor(w.guild.members.me).has("SendMessages")).toBe(true);
  });

  it("an unlock leaves ZARU's entry alone once someone changed it", async () => {
    w.home.setPerms(w.roles.zaru.id, ZARU_PERMS.filter((key) => key !== "SendMessages"));
    w.home.setPerms(w.guild.id, ["ViewChannel", "SendMessages", "SendMessagesInThreads", "AddReactions", "ReadMessageHistory"]);
    await w.run("lock_channel", lock(w.channels.general), w.members.mod);
    w.home.setOverwrites(w.channels.general.id, [{ id: w.guild.id, deny: LOCKED }, { id: w.me.id, type: "member", allow: ["SendMessages", "AttachFiles"] }]);
    expect((await w.run("lock_channel", lock(w.channels.general, false), w.members.mod)).ok).toBe(true);
    expect(ow(w.channels.general, w.me.id)).toEqual({ allow: bits("SendMessages", "AttachFiles"), deny: "0" });
  });

  it("says which roles can still write in the locked channel, leaving out staff and bots", async () => {
    const helper = w.home.addRole({ name: "Helper", position: 3, botId: w.members.bot.id });
    w.home.setOverwrites(w.channels.general.id, [w.roles.vip, w.roles.mod, w.roles.zaru, helper].map((r) => ({ id: r.id, allow: ["SendMessages"] })));
    const ran = await w.run("lock_channel", lock(w.channels.general), w.members.mod);
    expect(ran.line).toBe(`✅ locked ${ch(w.channels.general)}; ${role(w.roles.vip)} can still write or react there through its own access`);
    expect(can("SendMessages", w.channels.general, w.members.vip)).toBe(true);
  });

  it("names what ZARU lacks before it tries: Discord lets it set only permissions its role has", async () => {
    w.home.setPerms(w.roles.zaru.id, ZARU_PERMS.filter((key) => key !== "SendMessagesInThreads" && key !== "AddReactions"));
    w.home.setPerms(w.guild.id, ["ViewChannel", "SendMessages"]);
    const missing = "Send Messages in Threads and Add Reactions";
    expect(await w.refusalCode("lock_channel", lock(w.channels.general), w.members.mod)).toBe("bot_permission");
    expect(await w.refusal("lock_channel", lock(w.channels.general), w.members.mod)).toContain(missing);
    w.home.setOverwrites(w.channels.general.id, [{ id: w.guild.id, deny: LOCKED }]);
    expect(await w.refusal("lock_channel", lock(w.channels.general, false), w.members.mod)).toContain(missing);
    // what is that way already isn't written
    w.home.setOverwrites(w.channels.general.id, [{ id: w.guild.id, deny: ["SendMessagesInThreads", "AddReactions"] }]);
    expect((await w.run("lock_channel", lock(w.channels.general), w.members.mod)).ok).toBe(true);
  });

  it("threads: ZARU's own lock still opens at once after another change to the thread", async () => {
    await w.run("lock_channel", lock(w.threads.open), w.members.mod);
    expect((await w.run("edit_channel", { channel: ch(w.threads.open), setting: "slowmode_seconds", value: "10" }, w.members.mod)).ok).toBe(true);
    expect((await w.prepare("lock_channel", lock(w.threads.open, false), w.members.mod)).prepared).toMatchObject({ risk: "low", effect: { restores: true } });
  });

  it("never a channel ZARU logs to, and not without Manage Permissions there", async () => {
    for (const who of [w.members.mod, w.members.owner]) expect(await w.refusalCode("lock_channel", lock(w.channels.log), who)).toBe("protected");
    w.home.setOverwrites(w.channels.general.id, [{ id: w.roles.mod.id, deny: ["ManageRoles"] }]);
    expect(await w.refusalCode("lock_channel", lock(w.channels.general), w.members.mod)).toBe("asker_permission");
  });
});

describe("permissions someone changed on Discord just now, before ZARU heard of it", () => {
  const from = (channel: { id: string }) => w.home.raw.channels.get(channel.id)!.permission_overwrites;

  it("nothing is written over them, and asking again starts from what they are now", async () => {
    const access = { channel: ch(w.channels.general), who: "everyone", allow: [], deny: ["send"], reset: [] };
    const steps = [
      ["lock_channel", lock(w.channels.general)],
      ["set_channel_access", access],
      ["make_private", { channel: ch(w.channels.general), role: "VIP", private: true }],
    ] as const;
    for (const [tool, input] of steps) {
      w.home.setOverwrites(w.channels.general.id, []);
      w.unseen(w.channels.general.id, [{ id: w.guild.id, deny: ["AttachFiles"] }]);
      w.rest.clear();
      const ran = await w.run(tool, input, w.members.admin);
      expect(ran, tool).toMatchObject({ ok: false, undoable: false });
      expect(ran.line).toContain(`The permissions of ${ch(w.channels.general)} changed just now, so I left them alone`);
      expect(w.rest.writes(), tool).toEqual([]);
      expect(from(w.channels.general)).toMatchObject([{ id: w.guild.id, deny: bits("AttachFiles") }]);
    }
    expect(w.tables.rows(auditLogs)).toEqual([]);
    const again = await w.run("lock_channel", lock(w.channels.general), w.members.mod);
    expect(again.ok).toBe(true);
    expect(await w.undo(again, w.members.mod)).toMatchObject({ ok: true });
    expect(ow(w.channels.general, w.guild.id)).toEqual({ allow: "0", deny: bits("AttachFiles") });
  });

  it("following a category checks every entry of both, also one ZARU didn't know", async () => {
    const own: OverwriteSpec = { id: w.guild.id, deny: ["SendMessages"] };
    const room = w.home.addChannel({ name: "room", parentId: w.channels.category.id, overwrites: [own] });
    const vip: OverwriteSpec = { id: w.roles.vip.id, allow: ["AttachFiles"] };
    for (const [changed, entries] of [[room, [own, vip]], [w.channels.category, [vip]]] as const) {
      const step = await w.prepare("sync_channel_permissions", { channel: ch(room) }, w.members.admin);
      w.unseen(changed.id, [...entries]);
      w.rest.clear();
      const ran = await w.approve(step);
      expect(ran.ok).toBe(false);
      expect(ran.line).toContain(`The permissions of ${ch(changed)} changed just now`);
      expect(w.rest.writes()).toEqual([]);
    }
    const ran = await w.run("sync_channel_permissions", { channel: ch(room) }, w.members.admin);
    expect(ran.ok).toBe(true);
    expect(await w.undo(ran, w.members.admin)).toMatchObject({ ok: true });
    expect([ow(room, w.guild.id), ow(room, w.roles.vip.id)]).toEqual([{ allow: "0", deny: bits("SendMessages") }, { allow: bits("AttachFiles"), deny: "0" }]);
  });
});

describe("the access on a card", () => {
  it("is refused at Approve when it isn't what the card showed, also where the lines look the same", async () => {
    const area = w.home.addChannel({ name: "Area", type: ChannelType.GuildCategory, overwrites: hidden() });
    const rooms = Array.from({ length: 5 }, (_, i) => w.home.addChannel({ name: `r${i}`, parentId: area.id, overwrites: hidden() }));
    const open = { channel: ch(area), who: role(w.roles.vip), allow: ["view"], deny: [], reset: [] };
    const step = await w.prepare("set_channel_access", open, w.members.admin);
    expect(step.prepared).toMatchObject({ risk: "confirm", effect: { grants: true, gains: expect.stringMatching(/^.+$/) } });
    // one room no longer follows the category and another one does: as many as before, but not the same ones
    w.home.setOverwrites(rooms[4]!.id, hidden({ id: w.roles.vip.id, deny: ["ViewChannel"] }));
    w.home.addChannel({ name: "r5", parentId: area.id, overwrites: hidden() });
    expect((await w.prepare("set_channel_access", open, w.members.admin)).prepared.effect!.access).toEqual(step.prepared.effect!.access);
    const ran = await w.approve(step);
    expect(ran.ok).toBe(false);
    expect(ran.line).toContain("isn't what the card showed");
    expect(can("ViewChannel", area, w.members.vip)).toBe(false);
  });
});

describe("set_channel_access", () => {
  const access = (who: string, over: { allow?: string[]; deny?: string[]; reset?: string[] }, channel: { id: string } = w.channels.general) => ({ channel: ch(channel), who, allow: [], deny: [], reset: [], ...over });

  it("taking from @everyone or a role runs at once", async () => {
    const step = await w.prepare("set_channel_access", access("everyone", { deny: ["send", "react"] }), w.members.admin);
    expect(step.prepared).toMatchObject({ risk: "low", effect: { raises: true, grants: false, lowers: false } });
    expect(step.prepared.summary).toBe(`in ${ch(w.channels.general)}, for @everyone: deny Send Messages and Add Reactions`);
    expect((await w.prepare("set_channel_access", access(role(w.roles.vip), { deny: ["send"] }), w.members.admin)).prepared.risk).toBe("low");
    const ran = await w.run("set_channel_access", access("everyone", { deny: ["send"] }), w.members.admin);
    expect(can("SendMessages", w.channels.general)).toBe(false);
    expect(await w.undo(ran, w.members.admin)).toMatchObject({ ok: true, risk: "low" });
    expect(ow(w.channels.general, w.guild.id)).toBeNull();
  });

  it("giving waits for a card with the lines, and a powerful permission counts as a grant", async () => {
    const step = await w.prepare("set_channel_access", access("everyone", { allow: ["attach"] }), w.members.owner);
    expect(step.prepared).toMatchObject({ risk: "confirm", effect: { lowers: true } });
    expect(step.prepared.effect!.access).toContain(`@everyone can now attach files in ${ch(w.channels.general)}`);
    const strong = await w.prepare("set_channel_access", access(role(w.roles.vip), { allow: ["manage_messages"] }), w.members.admin);
    expect(strong.prepared).toMatchObject({ risk: "confirm", effect: { grants: true }, velocity: [{ kind: "grant" }] });
    const sight = await w.prepare("set_channel_access", access(role(w.roles.vip), { allow: ["view"] }, w.channels.staff), w.members.admin);
    expect(sight.prepared).toMatchObject({ risk: "confirm", effect: { grants: true } });
  });

  it("taking from one member is a punishment on a card", async () => {
    const step = await w.prepare("set_channel_access", access(`<@${w.members.member.id}>`, { deny: ["send"] }), w.members.admin);
    expect(step.prepared).toMatchObject({ risk: "confirm", effect: { punishes: true }, velocity: [{ kind: "punish" }] });
    w.settings.features.protectedRoleIds = [w.roles.member.id];
    expect(await w.refusalCode("set_channel_access", access(`<@${w.members.member.id}>`, { deny: ["send"] }), w.members.admin)).toBe("protected");
    expect((await w.prepare("set_channel_access", access(`<@${w.members.member.id}>`, { allow: ["attach"] }), w.members.admin)).prepared.risk).toBe("low");
  });

  it("refuses targets and roles above the asker, and permissions they don't hold there", async () => {
    const code = (who: string) => w.refusalCode("set_channel_access", access(who, { deny: ["send"] }), w.members.admin);
    expect(await code(`<@${w.members.owner.id}>`)).toBe("owner");
    expect(await code(`<@${w.members.bot.id}>`)).toBe("protected");
    expect(await code(`<@${w.members.boss.id}>`)).toBe("hierarchy");
    expect(await code(role(w.roles.admin))).toBe("hierarchy");
    const lead = w.home.addRole({ name: "Lead", position: 7, perms: ["ManageRoles", "ViewChannel"] });
    w.home.mapRank(lead.id, "admin");
    const person = w.home.addMember({ username: "leader", roles: [lead.id] });
    expect(await w.refusalCode("set_channel_access", access(role(w.roles.vip), { allow: ["manage_messages"] }), person)).toBe("asker_permission");
  });

  it("ZARU needs the permission on the server or in the category, not in the channel itself", async () => {
    // read-only for everyone, ZARU too: Discord still lets it open the channel for one role
    w.home.setOverwrites(w.channels.general.id, [{ id: w.guild.id, deny: ["SendMessages"] }]);
    expect((await w.run("set_channel_access", access(role(w.roles.vip), { allow: ["send"] }), w.members.admin)).ok).toBe(true);
    // allowed in this channel only: not enough
    w.home.setOverwrites(w.channels.general.id, [{ id: w.roles.zaru.id, allow: ["UseExternalApps"] }]);
    const apps = () => w.refusal("set_channel_access", access(role(w.roles.vip), { allow: ["UseExternalApps"] }), w.members.admin);
    expect(await apps()).toMatch(/ZARU's role needs it on the server first/);
    expect(await w.refusal("set_channel_access", access(role(w.roles.vip), { allow: ["ManageRoles"] }), w.members.owner)).toMatch(/takes Administrator/);
    // Manage Roles in ZARU's own entry lifts both
    w.home.setOverwrites(w.channels.general.id, [{ id: w.roles.zaru.id, allow: ["ManageRoles"] }]);
    for (const perm of ["UseExternalApps", "ManageRoles"]) expect((await w.prepare("set_channel_access", access(role(w.roles.vip), { allow: [perm] }), w.members.owner)).prepared.risk).toBe("confirm");
  });

  it("explains a word it doesn't know, and refuses contradictions and no change", async () => {
    expect(await w.refusal("set_channel_access", access("everyone", { deny: ["yelling"] }), w.members.admin)).toMatch(/don't know.*"yelling".*view, send/);
    expect(await w.refusalCode("set_channel_access", access("everyone", { deny: ["send"], allow: ["chat"] }), w.members.admin)).toBe("invalid");
    expect(await w.refusalCode("set_channel_access", access("everyone", {}), w.members.admin)).toBe("invalid");
    expect(await w.refusalCode("set_channel_access", access("everyone", { reset: ["send"] }), w.members.admin)).toBe("invalid");
    expect(await w.refusalCode("set_channel_access", access("everyone", { deny: ["send"] }, w.channels.log), w.members.owner)).toBe("protected");
  });

  it("hiding a channel from everyone keeps ZARU in it, and asks when a role and a member share a name", async () => {
    const room = w.home.addChannel({ name: "room" });
    w.home.setPerms(w.roles.zaru.id, ["ManageRoles", "ManageChannels", "SendMessages"]);
    const ran = await w.run("set_channel_access", access("everyone", { deny: ["view"] }, room), w.members.admin);
    expect(ran.ok).toBe(true);
    expect((room as any).permissionsFor(w.guild.members.me).has("ViewChannel")).toBe(true);
    expect(await w.undo(ran, w.members.admin)).toMatchObject({ ok: true });
    expect([ow(room, w.guild.id), ow(room, w.me.id)]).toEqual([null, null]);
    // Discord won't let ZARU keep Manage Roles for itself, so taking it from everyone there is refused
    expect(await w.refusalCode("set_channel_access", access("everyone", { deny: ["manage_roles"] }, room), w.members.admin)).toBe("bot_permission");
    w.home.addRole({ name: "vipuser", position: 1 });
    expect(await w.refusalCode("set_channel_access", access("vipuser", { deny: ["send"] }), w.members.admin)).toBe("ambiguous");
  });

  it("opens nothing for the Quarantined role, but may take from it", async () => {
    const cage = w.home.addRole({ name: "Quarantined", position: 3 });
    setQuarantineRole(w.guild.id, cage.id);
    try {
      expect(await w.refusal("set_channel_access", access(role(cage), { allow: ["view"] }), w.members.owner)).toContain("Quarantined role");
      expect(await w.refusal("make_private", { channel: ch(w.channels.general), role: role(cage), private: true }, w.members.owner)).toContain("Quarantined role");
      expect((await w.run("set_channel_access", access(role(cage), { deny: ["view"] }), w.members.owner)).ok).toBe(true);
      expect(await w.refusal("set_channel_access", access(role(cage), { reset: ["view"] }), w.members.owner)).toContain("Quarantined role");
    } finally {
      setQuarantineRole(w.guild.id, null);
    }
  });

  it("the Undo of what was taken from someone waits for their release from quarantine", async () => {
    const { member, admin } = w.members;
    const ran = await w.run("set_channel_access", access(`<@${member.id}>`, { deny: ["send"] }), admin);
    markQuarantined(w.guild.id, member.id, true);
    try {
      expect(await w.undoRefusal(ran, admin)).toBe(`<@${member.id}> is quarantined, so nothing opens for them before their release.`);
    } finally {
      markQuarantined(w.guild.id, member.id, false);
    }
    expect(await w.undo(ran, admin)).toMatchObject({ ok: true });
  });

  it("opens nothing for a quarantined member, but may take from them", async () => {
    const { member, admin } = w.members;
    markQuarantined(w.guild.id, member.id, true);
    try {
      expect(await w.refusal("set_channel_access", access(`<@${member.id}>`, { allow: ["send"] }), admin)).toContain("is quarantined");
      expect((await w.prepare("set_channel_access", access(`<@${member.id}>`, { deny: ["send"] }), admin)).prepared.risk).toBe("confirm");
    } finally {
      markQuarantined(w.guild.id, member.id, false);
    }
  });

  it("the card says when a self-role panel hands the role out", async () => {
    const open = async () => (await w.prepare("set_channel_access", { ...access(role(w.roles.vip), { allow: ["view"] }), channel: ch(w.channels.staff) }, w.members.admin)).prepared.warnings ?? [];
    expect(await open()).toEqual([]);
    setSelfRolePanelsForTests(w.guild.id, [w.roles.vip.id]);
    expect(await open()).toEqual([expect.stringContaining("from a self-role panel")]);
  });

  it("closing Connect in a voice channel lets ZARU in first: without Connect it couldn't change anything more there", async () => {
    const room = w.home.addChannel({ name: "Den", type: ChannelType.GuildVoice });
    const ran = await w.run("set_channel_access", access("everyone", { deny: ["connect"] }, room), w.members.admin);
    expect(ran.ok).toBe(true);
    const order = w.rest.writes(new RegExp(`^/channels/${room.id}/permissions/`)).map((call) => call.route.split("/").at(-1));
    expect(order).toEqual([w.guild.members.me!.id, w.guild.id]);
  });

  it("the Undo of a dangerous deny gives that power back: a card, and it counts as a grant", async () => {
    const ran = await w.run("set_channel_access", access(role(w.roles.mod), { deny: ["manage_messages"] }), w.members.admin);
    expect(can("ManageMessages", w.channels.general, w.members.mod)).toBe(false);
    expect((await w.prepareUndo(ran, w.members.admin)).prepared).toMatchObject({ risk: "confirm", effect: { grants: true, restores: true }, velocity: [{ kind: "grant" }] });
    expect(await w.undo(ran, w.members.admin)).toMatchObject({ ok: true });
    expect(can("ManageMessages", w.channels.general, w.members.mod)).toBe(true);
    // a deny nobody gets anything back from is no grant
    const idle = await w.run("set_channel_access", access(role(w.roles.vip), { deny: ["manage_messages"] }), w.members.admin);
    w.home.setPerms(w.roles.mod.id, ["ViewChannel"]);
    expect((await w.prepareUndo(idle, w.members.admin)).prepared).toMatchObject({ risk: "low", effect: { grants: false } });
  });

  it("resetting a dangerous deny counts as a grant too, and whoever denied it to themselves can undo that", async () => {
    w.home.setOverwrites(w.channels.general.id, [{ id: w.roles.mod.id, deny: ["ManageMessages"] }]);
    expect((await w.prepare("set_channel_access", access(role(w.roles.mod), { reset: ["manage_messages"] }), w.members.admin)).prepared).toMatchObject({ risk: "confirm", velocity: [{ kind: "grant" }] });
    const lead = w.home.addRole({ name: "Lead", position: 7, perms: ["ManageRoles", "ManageMessages", "ViewChannel"] });
    w.home.mapRank(lead.id, "admin");
    const person = w.home.addMember({ username: "leader", roles: [lead.id] });
    const ran = await w.run("set_channel_access", access("everyone", { deny: ["manage_messages"] }), person);
    expect(can("ManageMessages", w.channels.general, person)).toBe(false);
    expect(await w.undo(ran, person)).toMatchObject({ ok: true, risk: "confirm" });
  });

  it("on a category it says how many channels follow", async () => {
    const step = await w.prepare("set_channel_access", access("everyone", { deny: ["send"] }, w.channels.category), w.members.admin);
    expect(step.prepared.warnings).toEqual(["ℹ️ 1 channel in it follows its permissions and changes too"]);
  });
});

describe("make_private", () => {
  const priv = (channel: { id: string }, on = true, r = "VIP") => ({ channel: ch(channel), role: on ? r : "", private: on });

  it("closing a public channel runs at once; opening it again restores exactly what was there, at once", async () => {
    w.home.setOverwrites(w.channels.general.id, [{ id: w.guild.id, allow: ["AttachFiles"] }, { id: w.roles.vip.id, deny: ["SendMessages"] }]);
    const before = [ow(w.channels.general, w.guild.id), ow(w.channels.general, w.roles.vip.id)];
    const ran = await w.run("make_private", priv(w.channels.general), w.members.mod);
    expect(ran.line).toMatch(new RegExp(`^✅ made ${ch(w.channels.general)} visible only to ${role(w.roles.vip)}`));
    expect([can("ViewChannel", w.channels.general), can("SendMessages", w.channels.general, w.members.vip)]).toEqual([false, true]);

    const step = await w.prepare("make_private", priv(w.channels.general, false), w.members.admin);
    expect(step.prepared).toMatchObject({ risk: "low", effect: { lowers: true, restores: true } });
    await w.run("make_private", priv(w.channels.general, false), w.members.admin);
    expect([ow(w.channels.general, w.guild.id), ow(w.channels.general, w.roles.vip.id)]).toEqual(before);
    expect(ow(w.channels.general, w.me.id)).toBeNull();
  });

  it("still opens to what was there after the topic changed, but not after its permissions did", async () => {
    await w.run("make_private", priv(w.channels.general), w.members.mod);
    const topic = { channel: ch(w.channels.general), setting: "topic", value: "news" };
    expect((await w.run("edit_channel", topic, w.members.admin)).ok).toBe(true);
    const step = await w.prepare("make_private", priv(w.channels.general, false), w.members.admin);
    expect(step.prepared).toMatchObject({ risk: "low", effect: { restores: true }, input: { exact: true } });
    await w.run("set_channel_access", { channel: ch(w.channels.general), who: role(w.roles.member), allow: [], deny: ["attach"], reset: [] }, w.members.admin);
    await w.run("edit_channel", { ...topic, value: "more news" }, w.members.admin);
    expect((await w.prepare("make_private", priv(w.channels.general, false), w.members.admin)).prepared).toMatchObject({ risk: "confirm", input: { exact: false } });
  });

  it("says who still sees it through access of their own: roles and members", async () => {
    const own: OverwriteSpec[] = [{ id: w.roles.member.id, allow: ["ViewChannel"] }, { id: w.members.mod2.id, type: "member", allow: ["ViewChannel"] }, { id: w.roles.zaru.id, allow: ["ViewChannel"] }, { id: w.roles.mod.id, allow: ["SendMessages"] }];
    w.home.setOverwrites(w.channels.general.id, own);
    const still = `${role(w.roles.member)} and <@${w.members.mod2.id}> can still see it through access of their own`;
    expect((await w.prepare("make_private", priv(w.channels.general), w.members.owner)).prepared.warnings).toContain(`${still} there.`);
    const ran = await w.run("make_private", priv(w.channels.general), w.members.owner);
    expect(ran.line).toBe(`✅ made ${ch(w.channels.general)} visible only to ${role(w.roles.vip)}; ${still}`);
  });

  it("on a category, names the channels that keep permissions of their own and stay visible", async () => {
    const area = w.home.addChannel({ name: "Area", type: ChannelType.GuildCategory });
    const follows = w.home.addChannel({ name: "follows", parentId: area.id });
    const lobby = w.home.addChannel({ name: "lobby", parentId: area.id, overwrites: [{ id: w.guild.id, deny: ["AttachFiles"] }] });
    const club = w.home.addChannel({ name: "club", parentId: area.id, overwrites: hidden({ id: w.roles.member.id, allow: ["ViewChannel"] }) });
    w.home.addChannel({ name: "office", parentId: area.id, overwrites: hidden({ id: w.roles.mod.id, allow: ["ViewChannel"] }) });
    const line = `2 channels in it keep their own permissions and stay visible (${ch(lobby)} and ${ch(club)}); ask me to sync them`;
    expect((await w.prepare("make_private", priv(area), w.members.owner)).prepared.warnings).toContain(`${line}.`);
    const ran = await w.run("make_private", priv(area), w.members.owner);
    expect(ran.line).toContain(`visible only to ${role(w.roles.vip)}; ${line}`);
    expect([can("ViewChannel", follows), can("ViewChannel", lobby)]).toEqual([false, true]);
  });

  it("opening what ZARU didn't close waits for a card that says who will see it", async () => {
    const step = await w.prepare("make_private", priv(w.channels.staff, false), w.members.admin);
    expect(step.prepared).toMatchObject({ risk: "confirm", effect: { lowers: true, grants: true } });
    expect(step.prepared.effect!.access[0]).toMatch(/^@everyone can now see/);
    expect((await w.approve(step)).ok).toBe(true);
    expect(can("ViewChannel", w.channels.staff)).toBe(true);
  });

  it("a closing that shows the role a staff channel, or changed since, waits for a card", async () => {
    expect((await w.prepare("make_private", priv(w.channels.staff), w.members.admin)).prepared).toMatchObject({ risk: "confirm", effect: { grants: true } });
    await w.run("make_private", priv(w.channels.general), w.members.mod);
    w.home.setOverwrites(w.channels.general.id, [{ id: w.guild.id, deny: ["ViewChannel"] }, { id: w.roles.zaru.id, allow: ["ViewChannel"] }]);
    expect((await w.prepare("make_private", priv(w.channels.general, false), w.members.admin)).prepared.risk).toBe("confirm");
  });

  it("the Undo of an opening closes it again without locking ZARU out on the way", async () => {
    await w.run("make_private", priv(w.channels.general), w.members.mod);
    const closed = [w.guild.id, w.roles.vip.id, w.me.id].map((id) => ow(w.channels.general, id));
    const opened = await w.run("make_private", priv(w.channels.general, false), w.members.admin);
    expect(await w.undo(opened, w.members.admin)).toMatchObject({ ok: true });
    expect([w.guild.id, w.roles.vip.id, w.me.id].map((id) => ow(w.channels.general, id))).toEqual(closed);
    expect(can("ViewChannel", w.channels.general)).toBe(false);
  });

  it("the role must be in reach: only a staff role may be above the asker, and then it waits for a card", async () => {
    const code = (r: { id: string }, who = w.members.mod) => w.refusalCode("make_private", priv(w.channels.general, true, role(r)), who);
    expect(await code(w.home.addRole({ name: "Elite", position: 6 }))).toBe("hierarchy");
    expect(await code(w.roles.boss, w.members.admin)).toBe("hierarchy");
    expect(await code(w.roles.boss, w.members.owner)).toBe("hierarchy");
    expect(await code(w.roles.zaru, w.members.owner)).toBe("protected");
    const step = await w.prepare("make_private", priv(w.channels.general, true, role(w.roles.mod)), w.members.mod);
    expect(step.prepared).toMatchObject({ risk: "confirm", effect: { raises: true }, warnings: [`${role(w.roles.mod)} is at or above your own top role.`] });
    expect((await w.approve(step)).ok).toBe(true);
    expect([can("ViewChannel", w.channels.general), can("ViewChannel", w.channels.general, w.members.mod2)]).toEqual([false, true]);
  });

  it("the asker must hold there what the role gets", async () => {
    w.home.setOverwrites(w.channels.general.id, [{ id: w.roles.mod.id, deny: ["SendMessages"] }]);
    expect(await w.refusalCode("make_private", priv(w.channels.general), w.members.mod)).toBe("asker_permission");
  });

  it("the Undo reopens it at once; a public channel can't be opened; logs are off limits", async () => {
    const ran = await w.run("make_private", priv(w.channels.voice), w.members.mod);
    // the mod has no VIP role: told so, and still the one who can undo it
    expect(ran.line).toContain("the asker can't see it now");
    expect(await w.undo(ran, w.members.mod)).toMatchObject({ ok: true, risk: "low" });
    expect(can("ViewChannel", w.channels.voice)).toBe(true);
    expect(await w.refusalCode("make_private", priv(w.channels.general, false), w.members.mod)).toBe("invalid");
    expect(await w.refusalCode("make_private", priv(w.channels.log), w.members.owner)).toBe("protected");
    // a category whose change reaches a channel with a log thread in it, until that channel stops following it
    const area = w.home.addChannel({ name: "Area", type: ChannelType.GuildCategory });
    const inner = w.home.addChannel({ name: "inner", parentId: area.id });
    w.settings.logChannelId = w.home.addThread({ name: "cases", parentId: inner.id }).id;
    expect(await w.refusal("make_private", priv(area), w.members.owner)).toContain(`change ${ch({ id: w.settings.logChannelId })}, a channel ZARU logs to`);
    w.home.setOverwrites(inner.id, [{ id: w.roles.vip.id, allow: ["AttachFiles"] }]);
    expect((await w.prepare("make_private", priv(area), w.members.owner)).prepared.targets[0]!.id).toBe(area.id);
  });
});

describe("sync_channel_permissions", () => {
  it("lists who gains access on a card, drops the own overwrites, and the Undo puts them back", async () => {
    const room = w.home.addChannel({ name: "room", parentId: w.channels.category.id, overwrites: [{ id: w.guild.id, deny: ["ViewChannel"] }, { id: w.roles.zaru.id, allow: ["ViewChannel"] }] });
    const step = await w.prepare("sync_channel_permissions", { channel: ch(room) }, w.members.admin);
    expect(step.prepared).toMatchObject({ risk: "confirm", effect: { grants: true } });
    expect(step.prepared.effect!.access[0]).toMatch(/^@everyone can now see/);
    const ran = await w.approve(step);
    expect(ran.ok).toBe(true);
    expect(room.permissionOverwrites.cache.size).toBe(0);
    expect(await w.undo(ran, w.members.admin)).toMatchObject({ ok: true });
    expect(ow(room, w.guild.id)).toEqual({ allow: "0", deny: bits("ViewChannel") });
  });

  it("the Undo puts ZARU's own way in back before the deny, and refuses when it can't get through", async () => {
    const own = hidden({ id: w.roles.vip.id, allow: ["ViewChannel"] });
    const room = w.home.addChannel({ name: "room", parentId: w.channels.category.id, overwrites: own });
    const before = own.map(({ id }) => ow(room, id));
    const ran = await w.run("sync_channel_permissions", { channel: ch(room) }, w.members.admin);
    expect(ran.ok).toBe(true);
    w.rest.clear();
    expect(await w.undo(ran, w.members.admin)).toMatchObject({ ok: true });
    expect(own.map(({ id }) => ow(room, id))).toEqual(before);

    const again = await w.run("sync_channel_permissions", { channel: ch(room) }, w.members.admin);
    // someone else's entry for ZARU stays as it is, so nothing would let ZARU in after the deny
    w.home.setOverwrites(room.id, [{ id: w.roles.zaru.id, allow: ["AttachFiles"] }]);
    w.rest.clear();
    expect(await w.undoRefusal(again, w.members.admin)).toContain("lose its own access");
    expect(w.rest.writes()).toEqual([]);
  });

  it("the asker must hold there what the category gives, and a powerful permission counts as a grant", async () => {
    w.home.setOverwrites(w.channels.category.id, [{ id: w.roles.vip.id, allow: ["ManageMessages"] }]);
    const room = w.home.addChannel({ name: "room", parentId: w.channels.category.id });
    const lead = w.home.addRole({ name: "Lead", position: 7, perms: ["ManageRoles", "ViewChannel"] });
    w.home.mapRank(lead.id, "admin");
    const person = w.home.addMember({ username: "leader", roles: [lead.id] });
    expect(await w.refusalCode("sync_channel_permissions", { channel: ch(room) }, person)).toBe("asker_permission");
    expect((await w.prepare("sync_channel_permissions", { channel: ch(room) }, w.members.admin)).prepared).toMatchObject({ risk: "confirm", effect: { grants: true }, velocity: [{ kind: "grant" }] });
    // dropping the channel's own deny gives the same thing back
    w.home.setOverwrites(w.channels.category.id, []);
    w.home.setOverwrites(room.id, [{ id: w.roles.mod.id, deny: ["ManageMessages"] }]);
    expect(await w.refusalCode("sync_channel_permissions", { channel: ch(room) }, person)).toBe("asker_permission");
  });

  it("opens nothing for someone in quarantine whom the category names, also when that came after the card", async () => {
    const { member, admin } = w.members;
    w.home.setOverwrites(w.channels.category.id, [{ id: member.id, type: "member", allow: ["ViewChannel"] }]);
    const room = w.home.addChannel({ name: "room", parentId: w.channels.category.id, overwrites: hidden({ id: w.roles.vip.id, allow: ["ViewChannel"] }) });
    const step = await w.prepare("sync_channel_permissions", { channel: ch(room) }, admin);
    markQuarantined(w.guild.id, member.id, true);
    try {
      expect(await w.refusal("sync_channel_permissions", { channel: ch(room) }, admin)).toBe(`<@${member.id}> is quarantined, so nothing opens for them before their release.`);
      expect((await w.approve(step)).ok).toBe(false);
      expect(ow(room, member.id)).toBeNull();
    } finally {
      markQuarantined(w.guild.id, member.id, false);
    }
    expect((await w.run("sync_channel_permissions", { channel: ch(room) }, admin)).ok).toBe(true);
  });

  it("refuses a channel in no category, one that already follows, a log channel, and locking ZARU out", async () => {
    expect(await w.refusalCode("sync_channel_permissions", { channel: ch(w.channels.staff) }, w.members.admin)).toBe("invalid");
    expect(await w.refusalCode("sync_channel_permissions", { channel: ch(w.channels.general) }, w.members.admin)).toBe("invalid");
    const hidden = w.home.addChannel({ name: "Hidden", type: ChannelType.GuildCategory, overwrites: [{ id: w.guild.id, deny: ["ViewChannel"] }] });
    const room = w.home.addChannel({ name: "room", parentId: hidden.id });
    w.home.setPerms(w.roles.zaru.id, ["ManageRoles", "ManageChannels"]);
    expect(await w.refusalCode("sync_channel_permissions", { channel: ch(room) }, w.members.admin)).toBe("bot_permission");
    w.settings.logChannelId = room.id;
    expect(await w.refusalCode("sync_channel_permissions", { channel: ch(room) }, w.members.owner)).toBe("protected");
  });

  it("needs ZARU's Manage Channels there too, not the asker's", async () => {
    const own: OverwriteSpec = { id: w.roles.vip.id, allow: ["AttachFiles"] };
    const room = w.home.addChannel({ name: "room", parentId: w.channels.category.id, overwrites: [own, { id: w.roles.zaru.id, deny: ["ManageChannels"] }] });
    const lead = w.home.addRole({ name: "Lead", position: 7, perms: ["ManageRoles", "ViewChannel"] });
    w.home.mapRank(lead.id, "admin");
    const person = w.home.addMember({ username: "leader", roles: [lead.id] });
    expect(await w.refusal("sync_channel_permissions", { channel: ch(room) }, person)).toContain("Manage Channels");
    expect(await w.refusalCode("sync_channel_permissions", { channel: ch(room) }, person)).toBe("bot_permission");
    w.home.setOverwrites(room.id, [own]);
    expect((await w.run("sync_channel_permissions", { channel: ch(room) }, person)).ok).toBe(true);
  });
});
