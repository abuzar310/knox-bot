import { ChannelType, type NonThreadGuildBasedChannel } from "discord.js";
import { feedSubscriptions } from "@knox/db";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { markQuarantined } from "../../../role-guard.js";
import { setKbRuntime } from "../../kb/runtime.js";
import { createMemoryKb } from "../../kb/testing/memory-kb.js";
import { clearAgentRuntimeForTests } from "../../runtime.js";
import { createdRegistry } from "../../step.js";
import { bits, type OverwriteSpec } from "../../testing/fakes.js";
import { recoveryWorld, type RecoveryWorld } from "../../testing/recovery-store.js";

let w: RecoveryWorld;
beforeEach(() => {
  w = recoveryWorld();
});
afterEach(clearAgentRuntimeForTests);

const ch = (channel: { id: string }) => `<#${channel.id}>`;
const archive = (channel: { id: string }, archived = true) => ({ channel: ch(channel), archived, reason: "" });
const room = (overwrites: OverwriteSpec[] = [], over: object = {}) => w.home.addChannel({ name: "old-events", parentId: w.channels.category.id, overwrites, ...over });
const hidden = (...more: OverwriteSpec[]): OverwriteSpec[] => [{ id: w.guild.id, deny: ["ViewChannel"] }, { id: w.me.id, type: "member", allow: ["ViewChannel"] }, ...more];
const sees = (channel: NonThreadGuildBasedChannel, who: any) => channel.permissionsFor(who)!.has("ViewChannel");
const category = () => w.guild.channels.cache.find((c) => c.type === ChannelType.GuildCategory && /^archive/i.test(c.name))!;
const entriesOf = (channel: NonThreadGuildBasedChannel) => [...channel.permissionOverwrites.cache.values()].map((o) => [o.id, o.allow.bitfield.toString(), o.deny.bitfield.toString()]).sort();

describe("archiving", () => {
  it("runs at once: hidden from members, staff keep it, moved under a hidden category it makes", async () => {
    const old = room();
    const step = await w.prepare("archive_channel", archive(old), w.members.admin);
    expect(step.prepared).toMatchObject({ risk: "low", effect: { raises: true, lowers: false, grants: false, punishes: false }, creates: [{ kind: "category", name: "Archive" }], velocity: [{ kind: "channel" }] });
    const ran = await w.run("archive_channel", archive(old), w.members.admin);
    expect(ran).toMatchObject({ ok: true, undoable: true });
    expect(ran.outcome!.summary).toBe(`archived <#${old.id}>: members don't see it now, and nothing in it is gone`);
    expect([w.members.member, w.members.vip, w.members.mod, w.members.admin].map((who) => sees(old, who))).toEqual([false, false, true, true]);
    expect(old.parentId).toBe(category().id);
    expect([w.members.member, w.members.mod].map((who) => sees(category() as never, who))).toEqual([false, true]);
    // the next one goes to the same place and makes nothing
    const next = await w.prepare("archive_channel", archive(room([], { name: "older" })), w.members.admin);
    expect(next.prepared.creates).toBeUndefined();
    expect(next.prepared.summary).toContain(`<#${category().id}>`);
  });

  it("a staff role that couldn't see it gains nothing, and other roles lose their own View", async () => {
    const old = room(hidden({ id: w.roles.vip.id, allow: ["ViewChannel", "SendMessages"] }));
    await w.run("archive_channel", archive(old), w.members.admin);
    expect([w.members.vip, w.members.mod].map((who) => sees(old, who))).toEqual([false, false]);
    expect(old.permissionOverwrites.cache.get(w.roles.vip.id)!.allow.bitfield.toString()).toBe(bits("SendMessages"));
  });

  it("a single person losing access of their own makes it a card, with them as targets", async () => {
    const old = room(hidden({ id: w.members.vip.id, type: "member", allow: ["ViewChannel"] }));
    const step = await w.prepare("archive_channel", archive(old), w.members.admin);
    expect(step.prepared).toMatchObject({ risk: "confirm", effect: { punishes: true } });
    expect(step.prepared.targets.map((t) => t.id)).toEqual([old.id, w.members.vip.id]);
    expect(step.prepared.velocity!.map((v) => v.kind)).toEqual(["channel", "punish"]);
    expect(await w.approve(step)).toMatchObject({ ok: true });
    expect(sees(old, w.members.vip)).toBe(false);
  });

  it("the owner, bots, protected people, those above and the asker keep it, and are named", async () => {
    const guard = w.home.addRole({ name: "Guard", position: 1 });
    w.settings.features.protectedRoleIds = [guard.id];
    w.home.setRoles(w.members.vip.id, [guard.id]);
    const own = [w.members.owner, w.members.bot, w.members.vip, w.members.boss, w.members.admin];
    const old = room(hidden(...own.map((who) => ({ id: who.id, type: "member" as const, allow: ["ViewChannel" as const] }))));
    const step = await w.prepare("archive_channel", archive(old), w.members.admin);
    expect(step.prepared).toMatchObject({ risk: "low", effect: { punishes: false } });
    for (const who of own) expect(step.prepared.warnings!.join()).toContain(`<@${who.id}>`);
    const ran = await w.approve(step);
    expect(ran.outcome!.summary).toContain("can still see it through access of their own there");
    expect(sees(old, w.members.vip)).toBe(true);
  });

  it("a channel ZARU uses waits for a card that says for what", async () => {
    const old = room();
    w.settings.community.welcomeChannelId = old.id;
    w.tables.rows(feedSubscriptions).push({ guildId: w.guild.id, channelId: old.id } as never);
    const step = await w.prepare("archive_channel", archive(old), w.members.admin);
    expect(step.prepared.risk).toBe("confirm");
    expect(step.prepared.warnings![0]).toBe("ZARU posts welcomes there and posts a feed there.");
  });

  it("refuses log channels, the rules channel, the one asked in, categories, threads and what is archived", async () => {
    expect(await w.refusal("archive_channel", archive(w.channels.log), w.members.owner)).toContain("ZARU logs to");
    expect(await w.refusal("archive_channel", archive(w.channels.general), w.members.admin)).toContain("the channel this conversation is in");
    expect(await w.refusal("archive_channel", { ...archive(w.channels.category), channel: w.channels.category.id }, w.members.admin)).toContain("Archive the channels in");
    expect(await w.refusal("archive_channel", archive(w.threads.open), w.members.admin)).toContain("close the thread");
    const rules = room([], { name: "rules" });
    (w.guild as any).rulesChannelId = rules.id;
    expect(await w.refusal("archive_channel", archive(rules), w.members.admin)).toContain("Community");
    const old = room();
    await w.run("archive_channel", archive(old), w.members.admin);
    expect(await w.refusal("archive_channel", archive(old), w.members.admin)).toContain("already archived");
  });

  it("so does a help channel", async () => {
    const [answers, watched] = [room(), room([], { name: "older" })];
    const kb = createMemoryKb();
    setKbRuntime({ store: kb, queuePhrasings: () => undefined });
    try {
      const since = new Date().toISOString();
      await kb.settings.save(w.guild.id, { helpChannels: [{ id: answers.id, mode: "answer", since, askedAt: null }, { id: watched.id, mode: "watch", since, askedAt: null }], starterTopics: true, helperRoleId: null, staffChannelId: null }, "1");
      for (const [channel, line] of [[answers, "ZARU answers questions there."], [watched, "ZARU watches it as a help channel."]] as const) {
        expect((await w.prepare("archive_channel", archive(channel), w.members.admin)).prepared).toMatchObject({ risk: "confirm", warnings: [line] });
      }
      vi.spyOn(kb.settings, "get").mockRejectedValue(new Error("no connection"));
      expect((await w.prepare("archive_channel", archive(answers), w.members.admin)).prepared).toMatchObject({ risk: "confirm", warnings: ["ZARU may post there: I couldn't check."] });
    } finally {
      setKbRuntime(null);
    }
  });

  it("one that is AI-free through its category is refused until it is on the list itself", async () => {
    const old = room();
    await w.aiSettings({ aiFreeChannelIds: [w.channels.category.id] });
    expect(await w.refusal("archive_channel", archive(old), w.members.admin)).toBe(`ZARU's AI stays out of <#${old.id}> because of its category. Add the channel itself in \`/ai channels\` first, then archive it.`);
    await w.aiSettings({ aiFreeChannelIds: [w.channels.category.id, old.id] });
    expect(await w.run("archive_channel", archive(old), w.members.admin)).toMatchObject({ ok: true });
    // the next one goes under an Archive category that is on the list too
    const next = room([], { name: "older" });
    await w.aiSettings({ aiFreeChannelIds: [w.channels.category.id, category().id] });
    expect((await w.prepare("archive_channel", archive(next), w.members.admin)).prepared.risk).toBe("low");
  });

  it("the same goes for moving it to another category by hand", async () => {
    const [old, other] = [room(), w.home.addChannel({ name: "Other", type: ChannelType.GuildCategory })];
    const to = (value: string) => ({ channel: ch(old), setting: "category", value });
    await w.aiSettings({ aiFreeChannelIds: [w.channels.category.id] });
    for (const value of [other.id, "none"]) expect(await w.refusal("edit_channel", to(value), w.members.admin)).toBe(`ZARU's AI stays out of <#${old.id}> because of its category. Add the channel itself in \`/ai channels\` first, then move it.`);
    // also into a category that the same answer is about to make
    const created = createdRegistry();
    created.set("category", "Fresh", "pending");
    expect(await w.refusal("edit_channel", to("Fresh"), w.members.admin, { created })).toContain("first, then move it.");
    await w.aiSettings({ aiFreeChannelIds: [w.channels.category.id, other.id] });
    expect(await w.run("edit_channel", to(other.id), w.members.admin)).toMatchObject({ ok: true });
  });

  it("is an admin's, and a rule against /lock covers it", async () => {
    const old = room();
    await expect(w.prepare("archive_channel", archive(old), w.members.mod)).rejects.toThrow();
    w.home.override("lock", "deny", { userId: w.members.admin.id });
    await expect(w.prepare("archive_channel", archive(old), w.members.admin)).rejects.toThrow(/lock/);
  });

  it("an open Archive category isn't used: the new one gets a number", async () => {
    w.home.addChannel({ name: "archive", type: ChannelType.GuildCategory });
    expect((await w.prepare("archive_channel", archive(room()), w.members.admin)).prepared.creates).toEqual([{ kind: "category", name: "Archive 2" }]);
  });

  it("when Discord doesn't move it, it says so, and the Undo still opens it again", async () => {
    const old = room();
    const before = entriesOf(old);
    let refuse = true;
    w.rest.on("PATCH", new RegExp(`^/channels/${old.id}$`), (call) => {
      if (refuse) throw Object.assign(new Error("no"), { code: 50013, status: 403 });
      const raw = w.home.raw.channels.get(old.id)!;
      return Object.assign(raw, call.body);
    });
    const ran = await w.run("archive_channel", archive(old), w.members.admin);
    expect(ran).toMatchObject({ ok: false, undoable: true });
    expect(ran.line).toContain("hidden from members, but Discord didn't let me move it");
    refuse = false;
    expect(await w.undo(ran, w.members.admin)).toMatchObject({ ok: true });
    expect(entriesOf(old)).toEqual(before);
  });
});

describe("back out of the archive", () => {
  const rooms = (): OverwriteSpec[] => [{ id: w.guild.id, deny: ["AddReactions"] }, { id: w.roles.vip.id, allow: ["ViewChannel", "SendMessages"] }];

  it("Undo puts it back exactly, and takes the empty category it made away", async () => {
    const old = room(rooms());
    const before = entriesOf(old);
    const ran = await w.run("archive_channel", archive(old), w.members.admin);
    const made = category().id;
    const undone = await w.undo(ran, w.members.admin);
    expect(undone).toMatchObject({ ok: true, risk: "low" });
    expect(entriesOf(old)).toEqual(before);
    expect(old.parentId).toBe(w.channels.category.id);
    expect(w.guild.channels.cache.has(made)).toBe(false);
  });

  it("the Undo keeps a category that holds something else by now", async () => {
    const ran = await w.run("archive_channel", archive(room()), w.members.admin);
    const made = category().id;
    await w.run("archive_channel", archive(room([], { name: "older" })), w.members.admin);
    expect(await w.undo(ran, w.members.admin)).toMatchObject({ ok: true });
    expect(w.guild.channels.cache.has(made)).toBe(true);
  });

  it("archived=false puts back what ZARU recorded, at once, and its Undo archives it again", async () => {
    const old = room(rooms());
    const before = entriesOf(old);
    await w.run("archive_channel", archive(old), w.members.admin);
    const archived = entriesOf(old);
    const step = await w.prepare("archive_channel", archive(old, false), w.members.admin);
    expect(step.prepared).toMatchObject({ risk: "low", effect: { restores: true }, targets: [{ id: old.id }] });
    const ran = await w.run("archive_channel", archive(old, false), w.members.admin);
    expect(ran.ok).toBe(true);
    expect(entriesOf(old)).toEqual(before);
    expect(old.parentId).toBe(w.channels.category.id);
    expect(await w.undo(ran, w.members.admin)).toMatchObject({ ok: true });
    expect(entriesOf(old)).toEqual(archived);
    expect(old.parentId).toBe(category().id);
  });

  it("without its own record, or after someone changed it, it asks who should see it", async () => {
    const old = room();
    expect(await w.refusal("archive_channel", archive(old, false), w.members.admin)).toBe("I don't have the old permissions. Say who should see it and I'll set that.");
    await w.run("archive_channel", archive(old), w.members.admin);
    w.home.setOverwrites(old.id, hidden({ id: w.roles.vip.id, allow: ["ViewChannel"] }));
    expect(await w.refusal("archive_channel", archive(old, false), w.members.admin)).toContain("I don't have the old permissions");
  });

  it("the Undo needs Manage Channels too, as archiving does", async () => {
    const ran = await w.run("archive_channel", archive(room()), w.members.admin);
    const keeper = w.home.addRole({ name: "Keeper", position: 7, perms: ["ManageRoles", "ViewChannel"] });
    w.home.mapRank(keeper.id, "admin");
    w.home.setRoles(w.members.admin.id, [keeper.id]);
    expect(await w.undoRefusal(ran, w.members.admin)).toMatch(/^You need \*\*Manage Channels\*\* in <#\d+> for that\.$/);
  });

  describe("with someone in it who is quarantined by now", () => {
    afterEach(() => markQuarantined(w.guild.id, w.members.vip.id, false));
    const line = (channel: { id: string }) => `<@${w.members.vip.id}> is quarantined, so their own permissions in <#${channel.id}> stay as they are; a release doesn't bring those back`;
    const archived = async () => {
      const old = room([{ id: w.members.vip.id, type: "member", allow: ["ViewChannel", "SendMessages"] }]);
      const ran = await w.run("archive_channel", archive(old), w.members.admin);
      expect(ran.ok).toBe(true);
      const closed = entriesOf(old).find(([id]) => id === w.members.vip.id);
      markQuarantined(w.guild.id, w.members.vip.id, true);
      return { old, ran, closed };
    };

    it("archived=false opens it for everyone else, and says so", async () => {
      const { old, closed } = await archived();
      const step = await w.prepare("archive_channel", archive(old, false), w.members.admin);
      expect(step.prepared.warnings).toEqual([`ℹ️ ${line(old)}.`]);
      const back = await w.approve(step);
      expect(back).toMatchObject({ ok: true });
      expect(back.outcome!.summary).toContain(line(old));
      expect(entriesOf(old).find(([id]) => id === w.members.vip.id)).toEqual(closed);
      expect(sees(old, w.members.member)).toBe(true);
    });

    it("so does the Undo, beside what it says about the category", async () => {
      const { old, ran, closed } = await archived();
      await w.guild.channels.delete(w.channels.category.id);
      const undone = await w.undo(ran, w.members.admin);
      expect(undone.prepared.warnings).toEqual(["ℹ️ Its old category is gone, so it goes to the top level.", `ℹ️ ${line(old)}.`]);
      expect(undone.outcome!.summary).toContain(line(old));
      expect(entriesOf(old).find(([id]) => id === w.members.vip.id)).toEqual(closed);
      expect(sees(old, w.members.member)).toBe(true);
    });
  });

  it("goes to the top level when its category is gone, and says so", async () => {
    const place = w.home.addChannel({ name: "Events", type: ChannelType.GuildCategory });
    const old = room([], { parentId: place.id });
    await w.run("archive_channel", archive(old), w.members.admin);
    await w.run("delete_channel", { channel: place.id }, w.members.admin);
    const ran = await w.run("archive_channel", archive(old, false), w.members.admin);
    expect(ran.outcome!.summary).toContain("its old category is gone, so it goes to the top level");
    expect(old.parentId).toBeNull();
  });

  it("stays under an AI-free Archive category while its old one is gone, until it is on the list itself", async () => {
    const place = w.home.addChannel({ name: "Events", type: ChannelType.GuildCategory });
    await w.run("archive_channel", archive(room()), w.members.admin);
    await w.aiSettings({ aiFreeChannelIds: [place.id, category().id] });
    const old = room([], { name: "older", parentId: place.id });
    const ran = await w.run("archive_channel", archive(old), w.members.admin);
    // back into its own category is as it was
    expect((await w.prepare("archive_channel", archive(old, false), w.members.admin)).prepared.warnings).toBeUndefined();
    await w.guild.channels.delete(place.id);
    const line = `ZARU's AI stays out of <#${old.id}> because of its category. Add the channel itself in \`/ai channels\` first, then move it.`;
    expect(await w.refusal("archive_channel", archive(old, false), w.members.admin)).toBe(line);
    expect(await w.undoRefusal(ran, w.members.admin)).toBe(line);
    expect([old.parentId, sees(old, w.members.member)]).toEqual([category().id, false]);
    await w.aiSettings({ aiFreeChannelIds: [old.id, category().id] });
    expect(await w.undo(ran, w.members.admin)).toMatchObject({ ok: true });
    expect(old.parentId).toBeNull();
  });

  it("changes View only: other permissions of a role stay where they are", async () => {
    const old = room([{ id: w.roles.vip.id, allow: ["ViewChannel", "ManageMessages"] }]);
    await w.run("archive_channel", archive(old), w.members.admin);
    expect(old.permissionOverwrites.cache.get(w.roles.vip.id)!.allow.bitfield.toString()).toBe(bits("ManageMessages"));
    expect((await w.prepare("archive_channel", archive(old, false), w.members.admin)).prepared.risk).toBe("low");
  });
});
