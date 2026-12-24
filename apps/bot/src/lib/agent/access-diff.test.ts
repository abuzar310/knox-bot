import { ChannelType, PermissionsBitField, type GuildMember, type NonThreadGuildBasedChannel, type Role } from "discord.js";
import { beforeEach, describe, expect, it } from "vitest";
import { accessDataOf, accessDiff, isGainLine, memberPermissionsIn, refreshRoleCounts, rolePermissionsIn } from "./access-diff.js";
import { contextConfig, grantsDanger } from "./gate.js";
import { riskForEffect, stepEffect } from "./policy.js";
import { bits, contextFor, createWorld, type World } from "./testing/fakes.js";
import type { PermissionKey } from "./types.js";
import type { PermissionRoleRow } from "../../types.js";

let w: World;
let rows: readonly PermissionRoleRow[];

beforeEach(async () => {
  w = createWorld();
  // the diff is about people: ZARU sees every channel, or Discord would hide the closed ones from it
  w.home.setPerms(w.roles.zaru.id, ["Administrator"]);
  rows = contextConfig(await contextFor(w, w.members.owner))!.rows;
});

const allow = (id: string, ...perms: PermissionKey[]) => ({ id, type: "role" as const, allow: bits(...perms), deny: "0" });
const deny = (id: string, ...perms: PermissionKey[]) => ({ id, type: "role" as const, allow: "0", deny: bits(...perms) });
const overwrites = (channel: { id: string }, ...edits: Array<ReturnType<typeof allow> | { id: string; type: "role" | "member"; remove: true } | { id: string; type: "member"; allow: string; deny: string }>) =>
  accessDiff(w.guild, { kind: "overwrites", channelId: channel.id, edits }, rows);

describe("the permission math", () => {
  it("agrees with discord.js on random roles, members and channels", () => {
    // a fixed seed: the same 50 pairs on every run
    let seed = 42;
    const rand = (n: number) => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) % n;
    const flags = Object.keys(PermissionsBitField.Flags) as PermissionKey[];
    const some = (n: number) => Array.from({ length: rand(n) }, () => flags[rand(flags.length)]!);
    const roles: Role[] = [w.guild.roles.everyone, ...Array.from({ length: 12 }, (_, i) => w.home.addRole({ name: `r${i}`, position: 1 + rand(9), perms: some(6) }))];
    const members: GuildMember[] = Array.from({ length: 12 }, (_, i) => w.home.addMember({ username: `m${i}`, roles: roles.slice(1).filter(() => rand(3) === 0).map((r) => r.id) }));
    members.push(w.members.owner, w.members.admin);
    const channels: NonThreadGuildBasedChannel[] = Array.from({ length: 10 }, (_, i) =>
      w.home.addChannel({
        name: `c${i}`,
        type: [ChannelType.GuildText, ChannelType.GuildVoice, ChannelType.GuildForum][rand(3)],
        overwrites: [
          ...roles.filter(() => rand(3) === 0).map((r) => ({ id: r.id, allow: some(5), deny: some(5) })),
          ...members.filter(() => rand(5) === 0).map((m) => ({ id: m.id, type: "member" as const, allow: some(4), deny: some(4) })),
        ],
      }),
    );
    const data = accessDataOf(w.guild, rows);
    for (let i = 0; i < 50; i++) {
      const [role, member, channel] = [roles[rand(roles.length)]!, members[rand(members.length)]!, channels[rand(channels.length)]!];
      expect(rolePermissionsIn(data, role.id, channel.id), `${role.name} in ${channel.name}`).toBe(channel.permissionsFor(role, true)!.bitfield);
      expect(memberPermissionsIn(data, member.id, channel.id), `${member.user.username} in ${channel.name}`).toBe(channel.permissionsFor(member)!.bitfield);
      // server-wide, discord.js reports an administrator's own bits; here they count as every permission
      expect(memberPermissionsIn(data, member.id, null)).toBe(member.permissions.has("Administrator") ? PermissionsBitField.All : member.permissions.bitfield);
    }
    // a thread has its parent's permissions
    expect(rolePermissionsIn(data, w.roles.vip.id, w.threads.open.id)).toBe(w.threads.open.permissionsFor(w.roles.vip, true)!.bitfield);
  });
});

describe("overwrite edits", () => {
  it("calls sight of a staff-only channel a grant, and says who gains it", () => {
    const d = overwrites(w.channels.staff, allow(w.roles.vip.id, "ViewChannel"));
    expect(d).toMatchObject({ grants: true, lowers: true, raises: false });
    expect(d.lines.join("\n")).toContain(`<@&${w.roles.vip.id}> gain View`);
    expect(d.lines.some(isGainLine)).toBe(true);
  });

  it("calls taking a channel from @everyone a raise", () => {
    const d = overwrites(w.channels.general, deny(w.guild.id, "SendMessages"));
    expect(d).toMatchObject({ grants: false, lowers: false, raises: true });
    expect(d.lines).toContain(`@everyone can no longer send messages in <#${w.channels.general.id}>`);
    expect(d.lines.some(isGainLine)).toBe(false);
  });

  it("calls opening a channel to @everyone a grant and a lowering", () => {
    const d = overwrites(w.channels.staff, { id: w.guild.id, type: "role", remove: true });
    expect(d).toMatchObject({ grants: true, lowers: true });
    expect(d.lines[0]).toMatch(/^@everyone can now see/);
  });

  it("calls a harmless permission a lowering, not a grant; a dangerous one a grant", () => {
    expect(overwrites(w.channels.general, allow(w.roles.vip.id, "EmbedLinks"))).toMatchObject({ grants: false, lowers: true });
    expect(overwrites(w.channels.general, allow(w.roles.vip.id, "ManageMessages"))).toMatchObject({ grants: true });
  });

  it("judges one member's overwrite: a loss punishes them, it doesn't raise a protection", () => {
    const d = overwrites(w.channels.general, { id: w.members.member.id, type: "member", allow: "0", deny: bits("SendMessages") });
    expect(d).toMatchObject({ grants: false, raises: false, membersLosing: 1 });
  });

  it("says that channels Discord hides from ZARU aren't in the list", () => {
    w.home.addChannel({ name: "___hidden___" });
    const give = (add: string[], remove: string[] = []) => accessDiff(w.guild, { kind: "member_roles", memberId: w.members.member.id, add, remove }, rows).lines;
    expect(give([w.roles.vip.id]).at(-1)).toBe("ZARU can't see 1 channel here, so what this opens there isn't listed");
    expect(give([], [w.roles.member.id]).join()).not.toContain("can't see");
    const gains = () => accessDiff(w.guild, { kind: "member_roles", memberId: w.members.member.id, add: [w.roles.vip.id], remove: [] }, rows).gains;
    const one = gains();
    w.home.addChannel({ name: "___hidden___" });
    expect(gains()).not.toBe(one);
  });

  it("reports nothing when nothing changes", () => {
    expect(overwrites(w.channels.general)).toEqual({ grants: false, lowers: false, raises: false, membersLosing: 0, gains: "", lines: [] });
  });
});

describe("a server where @everyone sees nothing and the Member role does", () => {
  const riskOf = (d: ReturnType<typeof accessDiff>) => riskForEffect(stepEffect({ grants: d.grants, lowers: d.lowers, raises: d.raises, access: d.lines }));
  let hidden: NonThreadGuildBasedChannel;

  beforeEach(() => {
    w.home.setPerms(w.guild.id, []);
    w.home.setPerms(w.roles.member.id, ["ViewChannel", "SendMessages"]);
    hidden = w.home.addChannel({ name: "hidden", overwrites: [{ id: w.guild.id, deny: ["ViewChannel"] }] });
  });

  it("lifting @everyone's deny opens the channel to every Member", () => {
    const d = overwrites(hidden, { id: w.guild.id, type: "role", remove: true });
    expect(d).toMatchObject({ grants: true, lowers: true, raises: false });
    expect(d.lines).toEqual([`<@&${w.roles.member.id}> gain View in <#${hidden.id}>`]);
    expect(riskOf(d)).toBe("confirm");
  });

  it("syncing a private channel with an open category opens it too", () => {
    const inside = w.home.addChannel({ name: "inside", parentId: w.channels.category.id, overwrites: [{ id: w.guild.id, deny: ["ViewChannel"] }, { id: w.roles.mod.id, allow: ["ViewChannel"] }] });
    const d = accessDiff(w.guild, { kind: "sync", channelId: inside.id }, rows);
    expect(d).toMatchObject({ grants: true, lowers: true });
    expect(d.lines).toEqual([`<@&${w.roles.member.id}> gain View in <#${inside.id}>`, `<@&${w.roles.mod.id}> lose View in <#${inside.id}>`]);
    expect(riskOf(d)).toBe("confirm");
  });

  it("lifting one role's deny opens it to the holders who are also Members", () => {
    const banished = w.home.addRole({ name: "Banished", position: 3 });
    const room = w.home.addChannel({ name: "room", overwrites: [{ id: banished.id, deny: ["ViewChannel"] }] });
    w.home.addMember({ username: "both", roles: [banished.id, w.roles.member.id] });
    const d = overwrites(room, { id: banished.id, type: "role", remove: true });
    expect(d).toMatchObject({ grants: true, lowers: true });
    expect(d.lines).toEqual([`<@&${banished.id}> gain View in <#${room.id}> (with their other roles)`]);
    expect(d.lines.every(isGainLine)).toBe(true);
    expect(riskOf(d)).toBe("confirm");
    // and putting it back takes it away again
    w.home.setOverwrites(room.id, []);
    expect(overwrites(room, deny(banished.id, "ViewChannel"))).toMatchObject({ grants: false, lowers: false, raises: true, lines: [`<@&${banished.id}> lose View in <#${room.id}> (with their other roles)`] });
  });

  it("locking a channel says who can't post any more", () => {
    const d = overwrites(w.channels.general, deny(w.guild.id, "SendMessages"));
    expect(d).toMatchObject({ grants: false, lowers: false, raises: true, membersLosing: 1 });
    expect(d.lines).toEqual([`<@&${w.roles.member.id}> lose Send Messages in <#${w.channels.general.id}>`]);
    expect(riskOf(d)).toBe("low");
  });

  it("names the roles that change the same way on one line, and gains before losses", () => {
    for (let i = 0; i < 12; i++) w.home.addRole({ name: `colour${i}`, position: 3, perms: ["ViewChannel"] });
    const d = overwrites(hidden, { id: w.guild.id, type: "role", allow: "0", deny: bits("SendMessages") });
    expect(d.lines).toHaveLength(2);
    // the same View for all thirteen, Member (the lowest) first
    expect(d.lines[0]).toMatch(new RegExp(`^<@&${w.roles.member.id}>, <@&\\d+> and <@&\\d+> \\(and 10 more\\) gain View in <#${hidden.id}>$`));
    expect(d.lines[1]).toMatch(/lose Send Messages/);
  });
});

describe("roles held together", () => {
  it("an allow that beats another role's deny is a gain only where someone holds both", () => {
    // what ZARU's quarantine does: its role denies View in every channel, and nobody keeps another role beside it
    const quarantined = w.home.addRole({ name: "Quarantined", position: 3 });
    w.home.setOverwrites(w.channels.general.id, [{ id: quarantined.id, deny: ["ViewChannel"] }]);
    const makePrivate = () => overwrites(w.channels.general, deny(w.guild.id, "ViewChannel"), allow(w.roles.vip.id, "ViewChannel"));
    expect(makePrivate()).toMatchObject({ grants: false, lowers: false, raises: true });
    const both = w.home.addMember({ username: "both", roles: [quarantined.id, w.roles.vip.id] });
    expect(makePrivate()).toMatchObject({ grants: true, lowers: true, raises: false });
    w.home.removeMember(both.id);
    expect(makePrivate().grants).toBe(false);
    // someone ZARU hasn't cached might
    w.home.addMember({ username: "unknown" }, { cached: false });
    expect(makePrivate().grants).toBe(true);
  });

  it("says nothing twice: @everyone's line covers every role", () => {
    const d = overwrites(w.channels.staff, { id: w.guild.id, type: "role", remove: true });
    expect(d.lines).toEqual([`@everyone can now see in <#${w.channels.staff.id}>`]);
  });

  it("never misses what a member gains or loses, against discord.js on random overwrites", () => {
    // a fixed seed: the same servers on every run
    let seed = 7;
    const rand = (n: number) => {
      seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
      return (seed >>> 16) % n;
    };
    const flags: PermissionKey[] = ["ViewChannel", "SendMessages", "EmbedLinks", "ManageMessages"];
    const some = (oneIn: number) => flags.filter(() => rand(oneIn) === 0);
    const roles = Array.from({ length: 6 }, (_, i) => w.home.addRole({ name: `r${i}`, position: 1 }));
    const members = Array.from({ length: 40 }, (_, i) => w.home.addMember({ username: `m${i}`, roles: roles.filter(() => rand(3) === 0).map((r) => r.id) }));
    const spec = () => [w.guild.roles.everyone, ...roles].filter(() => rand(2) === 0).map((r) => ({ id: r.id, allow: some(4), deny: some(3) }));
    const channel = w.home.addChannel({ name: "random" });
    let [gains, losses] = [0, 0];
    for (let round = 0; round < 150; round++) {
      w.home.setPerms(w.guild.id, rand(2) ? [] : some(3));
      for (const role of roles) w.home.setPerms(role.id, some(3));
      const [from, to] = [spec(), spec()];
      w.home.setOverwrites(channel.id, from);
      const before = members.map((m) => channel.permissionsFor(m)!.bitfield);
      const d = overwrites(channel, ...from.map((o) => ({ id: o.id, type: "role" as const, remove: true as const })), ...to.map((o) => ({ id: o.id, type: "role" as const, allow: bits(...o.allow), deny: bits(...o.deny) })));
      w.home.setOverwrites(channel.id, to);
      const after = members.map((m) => channel.permissionsFor(m)!.bitfield);
      const gained = members.reduce((sum, _, i) => sum | (after[i]! & ~before[i]!), 0n);
      const lost = members.reduce((sum, _, i) => sum | (before[i]! & ~after[i]!), 0n);
      const what = JSON.stringify({ round, from, to });
      if (gained) {
        gains++;
        expect(d.lowers, what).toBe(true);
        expect(d.lines.some(isGainLine), what).toBe(true);
        expect(riskForEffect(stepEffect(d)), what).toBe("confirm");
      }
      if (grantsDanger(gained).length || (gained & PermissionsBitField.Flags.ViewChannel) !== 0n) expect(d.grants, what).toBe(true);
      if (lost) {
        losses++;
        expect(d.membersLosing, what).toBeGreaterThan(0);
        if (!d.lowers) expect(d.raises, what).toBe(true);
      }
    }
    expect(Math.min(gains, losses)).toBeGreaterThan(50);
  });
});

describe("sync, role permissions and member roles", () => {
  it("syncing a hidden channel with an open category shows it", () => {
    const hidden = w.home.addChannel({ name: "hidden", parentId: w.channels.category.id, overwrites: [{ id: w.guild.id, deny: ["ViewChannel"] }] });
    expect(accessDiff(w.guild, { kind: "sync", channelId: hidden.id }, rows)).toMatchObject({ grants: true, lowers: true });
  });

  it("a dangerous permission on a role is a grant, with the number of holders", async () => {
    w.home.addMember({ username: "vip2", roles: [w.roles.vip.id] }, { cached: false });
    await refreshRoleCounts(w.guild);
    const d = accessDiff(w.guild, { kind: "role_permissions", roleId: w.roles.vip.id, permissions: bits("BanMembers") }, rows);
    expect(d).toMatchObject({ grants: true, lowers: true });
    expect(d.lines[0]).toBe(`<@&${w.roles.vip.id}> gain Ban Members server-wide`);
    expect(d.lines.at(-1)).toBe("held by about 2 members");
  });

  it("taking permissions raises a protection only from @everyone, and counts who loses them", () => {
    const d = accessDiff(w.guild, { kind: "role_permissions", roleId: w.roles.mod.id, permissions: "0" }, rows);
    expect(d).toMatchObject({ grants: false, lowers: false, raises: false, membersLosing: 2 });
    expect(accessDiff(w.guild, { kind: "role_permissions", roleId: w.guild.id, permissions: "0" }, rows)).toMatchObject({ grants: false, lowers: false, raises: true });
  });

  it("sight of a channel is a grant for someone who then opens its private threads too", () => {
    const place = w.home.addChannel({ name: "club", overwrites: [{ id: w.guild.id, deny: ["ViewChannel"] }, { id: w.roles.vip.id, allow: ["ViewChannel"] }] });
    const give = (role: Role) => accessDiff(w.guild, { kind: "member_roles", memberId: w.members.member.id, add: [role.id], remove: [] }, rows);
    // VIPs see it already, so it is no staff-only channel
    expect(give(w.roles.vip).grants).toBe(false);
    w.home.setOverwrites(place.id, [{ id: w.guild.id, deny: ["ViewChannel"], allow: ["ManageThreads"] }, { id: w.roles.vip.id, allow: ["ViewChannel"] }]);
    expect(give(w.roles.vip).grants).toBe(true);
  });

  it("sight of a channel is a grant for someone whose server-wide powers then work there", () => {
    w.home.addChannel({ name: "club", overwrites: [{ id: w.guild.id, deny: ["ViewChannel"] }, { id: w.roles.vip.id, allow: ["ViewChannel"] }] });
    const helper = w.home.addRole({ name: "Helper", position: 1 });
    w.home.setRoles(w.members.member.id, [helper.id]);
    const grants = () => accessDiff(w.guild, { kind: "member_roles", memberId: w.members.member.id, add: [w.roles.vip.id], remove: [] }, rows).grants;
    expect(grants()).toBe(false);
    w.home.setPerms(helper.id, ["KickMembers"]);
    expect(grants()).toBe(false);
    w.home.setPerms(helper.id, ["ManageMessages"]);
    expect(grants()).toBe(true);
  });

  it("names every moderator power and puts staff-only channels first", () => {
    const strong = w.home.addRole({ name: "Strong", position: 1 });
    const many: PermissionKey[] = ["CreateInstantInvite", "AddReactions", "Stream", "SendTTSMessages", "KickMembers", "ManageMessages", "MentionEveryone", "ManageNicknames", "ManageWebhooks", "MoveMembers"];
    const d = accessDiff(w.guild, { kind: "role_permissions", roleId: strong.id, permissions: bits(...many) }, rows);
    for (const word of ["Kick Members", "Manage Messages", "Mention @everyone", "Manage Nicknames", "Manage Webhooks", "Move Members"]) expect(d.lines[0]).toContain(word);
    expect(d.lines[0]).toMatch(/\(and \d+ more\) server-wide$/);
    const all = accessDiff(w.guild, { kind: "role_permissions", roleId: w.guild.id, permissions: bits("Administrator", "SendMessages") }, rows);
    expect(all.lines[0]).toBe("@everyone can now use every permission (Administrator) server-wide");
    // eight open rooms by position, and the staff one last: it is named first
    const see = w.home.addRole({ name: "Insider", position: 1 });
    const closed = [{ id: w.guild.id, deny: ["ViewChannel" as const] }];
    for (let i = 0; i < 8; i++) w.home.addChannel({ name: `x${i}`, position: i, overwrites: [...closed, { id: w.roles.vip.id, allow: ["ViewChannel"] }, { id: see.id, allow: ["ViewChannel"] }] });
    const secret = w.home.addChannel({ name: "inner", position: 90, overwrites: [...closed, { id: see.id, allow: ["ViewChannel"] }] });
    const mapped = [...rows, { roleId: see.id, rank: "mod" as const }];
    const member = accessDiff(w.guild, { kind: "member_roles", memberId: w.members.member.id, add: [see.id], remove: [] }, mapped);
    expect(member.lines[0]).toMatch(new RegExp(`^<@${w.members.member.id}> gain View in <#${secret.id}>, `));
  });

  it("puts the more important gains first when there is no room for all", () => {
    const small = Array.from({ length: 12 }, (_, i) => w.home.addRole({ name: `small${i}`, position: 4 }));
    const flags: PermissionKey[] = ["AttachFiles", "EmbedLinks", "UseExternalEmojis", "SendTTSMessages", "UseExternalStickers", "SendPolls", "CreatePublicThreads", "CreatePrivateThreads", "Stream", "UseVAD", "PrioritySpeaker", "UseSoundboard"];
    const low = w.home.addRole({ name: "low", position: 1 });
    const d = overwrites(w.channels.general, ...small.map((r, i) => allow(r.id, flags[i]!)), allow(low.id, "ManageMessages"));
    expect(d.lines).toHaveLength(8);
    expect(d.lines[0]).toBe(`<@&${low.id}> gain Manage Messages in <#${w.channels.general.id}>`);
    expect(d.lines.at(-1)).toMatch(/^\(and 6 more changes\)$/);
  });

  it("always says how many members hold the role", () => {
    const role = w.home.addRole({ name: "Everywhere", position: 1 });
    const flags: PermissionKey[] = ["AttachFiles", "EmbedLinks", "UseExternalEmojis", "SendTTSMessages", "UseExternalStickers", "SendPolls", "CreatePublicThreads", "CreatePrivateThreads", "Stream", "UseVAD"];
    // each room denies something else to the role, so each gets its own line
    for (const [i, flag] of flags.entries()) w.home.addChannel({ name: `y${i}`, overwrites: [{ id: role.id, deny: [flag] }] });
    const d = accessDiff(w.guild, { kind: "role_permissions", roleId: role.id, permissions: bits(...flags) }, rows);
    expect(d.lines).toHaveLength(8);
    expect(d.lines.at(-1)).toBe("held by about 0 members");
    expect(d.lines.at(-2)).toMatch(/more changes\)$/);
  });

  it("giving a member a staff role shows them staff-only channels", () => {
    const quiet = w.home.addRole({ name: "Insider", position: 2 });
    w.home.setOverwrites(w.channels.staff.id, [{ id: w.guild.id, deny: ["ViewChannel"] }, { id: quiet.id, allow: ["ViewChannel"] }]);
    // the channel is open to a non-staff role now, so joining that role is no staff secret
    expect(accessDiff(w.guild, { kind: "member_roles", memberId: w.members.member.id, add: [quiet.id], remove: [] }, rows).grants).toBe(false);
    const mapped = [...rows, { roleId: quiet.id, rank: "mod" as const }];
    expect(accessDiff(w.guild, { kind: "member_roles", memberId: w.members.member.id, add: [quiet.id], remove: [] }, mapped).grants).toBe(true);
    expect(accessDiff(w.guild, { kind: "member_roles", memberId: w.members.member.id, add: [w.roles.admin.id], remove: [] }, rows).grants).toBe(true);
  });

  it("groups the lines and keeps at most eight", () => {
    for (let i = 0; i < 20; i++) w.home.addChannel({ name: `x${i}`, overwrites: [{ id: w.guild.id, deny: ["ViewChannel"], allow: i % 2 ? ["EmbedLinks"] : ["AttachFiles"] }] });
    const roles = Array.from({ length: 12 }, (_, i) => w.home.addRole({ name: `many${i}`, position: 1 }));
    const d = overwrites(w.channels.staff, ...roles.map((r) => allow(r.id, "ViewChannel")));
    expect(d.lines).toHaveLength(8);
    expect(d.lines.at(-1)).toMatch(/\(and \d+ more changes\)/);
    const one = accessDiff(w.guild, { kind: "member_roles", memberId: w.members.member.id, add: [w.roles.admin.id], remove: [] }, rows);
    expect(one.lines.join("\n")).toMatch(/and \d+ more\)/);
  });
});

describe("what a change reaches", () => {
  it("names the channels that follow a category", () => {
    const hide = [{ id: w.guild.id, deny: ["ViewChannel" as const] }];
    const category = w.home.addChannel({ name: "Area", type: ChannelType.GuildCategory, overwrites: hide });
    const kids = Array.from({ length: 3 }, (_, i) => w.home.addChannel({ name: `k${i}`, parentId: category.id, overwrites: hide }));
    const apart = w.home.addChannel({ name: "apart", parentId: category.id, overwrites: [...hide, { id: w.roles.mod.id, allow: ["ViewChannel"] }] });
    const open = () => overwrites(category, { id: w.guild.id, type: "role", remove: true });
    const d = open();
    expect(d.lines).toEqual([`@everyone can now see in <#${category.id}>, <#${kids[0]!.id}> and <#${kids[1]!.id}> (and 1 more)`]);
    // the one that no longer follows it isn't reached, and that makes it another change
    w.home.setOverwrites(kids[2]!.id, [...hide, { id: w.roles.mod.id, allow: ["ViewChannel"] }]);
    expect(open().lines[0]).not.toMatch(/more\)/);
    expect(open().gains).not.toBe(d.gains);
    expect(d.lines[0]).not.toContain(apart.id);
  });

  it("leaves a member's own overwrite out when the change doesn't touch it", () => {
    const { general } = w.channels;
    w.home.setOverwrites(general.id, [{ id: w.members.vip.id, type: "member", allow: ["EmbedLinks"] }, { id: "999999999999999999", type: "member", allow: ["EmbedLinks"] }]);
    const lock = overwrites(general, deny(w.guild.id, "SendMessages"));
    expect(lock).toMatchObject({ grants: false, lowers: false, raises: true });
    expect(lock.lines).toEqual([`@everyone can no longer send messages in <#${general.id}>`]);
    expect(overwrites(general, { id: "999999999999999999", type: "member", allow: "0", deny: "0" }).grants).toBe(true);
  });

  it("gives every set of gains its own fingerprint, also where the lines look the same", () => {
    const roles = Array.from({ length: 6 }, (_, i) => w.home.addRole({ name: `r${i}`, position: 1 }));
    const rooms = Array.from({ length: 5 }, (_, i) => w.home.addChannel({ name: `z${i}`, overwrites: [{ id: w.guild.id, deny: ["ViewChannel"] }, ...(i < 4 ? [{ id: roles[0]!.id, allow: ["ViewChannel" as const] }] : [])] }));
    const give = () => accessDiff(w.guild, { kind: "member_roles", memberId: w.members.member.id, add: [roles[0]!.id], remove: [] }, rows);
    const first = give();
    expect(first.lines[0]).toMatch(/\(and 1 more\)$/);
    expect(give().gains).toBe(first.gains);
    // another fourth room behind "(and 1 more)"
    w.home.setOverwrites(rooms[3]!.id, [{ id: w.guild.id, deny: ["ViewChannel"] }]);
    w.home.setOverwrites(rooms[4]!.id, [{ id: w.guild.id, deny: ["ViewChannel"] }, { id: roles[0]!.id, allow: ["ViewChannel"] }]);
    const second = give();
    expect(second.lines).toEqual(first.lines);
    expect(second.gains).not.toBe(first.gains);
    expect(overwrites(w.channels.general, deny(w.guild.id, "SendMessages")).gains).toBe("");
  });
});

describe("what can't be worked out", () => {
  it("counts as a grant", () => {
    const unknown = "123456789012345678";
    for (const change of [
      { kind: "overwrites", channelId: unknown, edits: [] },
      { kind: "overwrites", channelId: w.threads.secret.id, edits: [] },
      { kind: "sync", channelId: w.channels.staff.id },
      { kind: "role_permissions", roleId: unknown, permissions: "0" },
      { kind: "role_permissions", roleId: w.roles.vip.id, permissions: "lots" },
      { kind: "member_roles", memberId: unknown, add: [], remove: [] },
      { kind: "member_roles", memberId: w.members.member.id, add: [unknown], remove: [] },
      { kind: "overwrites", channelId: w.channels.general.id, edits: [{ id: unknown, type: "member", allow: "1024", deny: "0" }] },
    ] as const) {
      const d = accessDiff(w.guild, change, rows);
      expect(d.grants, JSON.stringify(change)).toBe(true);
      expect(d.lines.some(isGainLine)).toBe(true);
      expect(d.gains).not.toBe("");
    }
  });
});
