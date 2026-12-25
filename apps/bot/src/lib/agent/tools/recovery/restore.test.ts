import { ChannelType } from "discord.js";
import { tempRoles } from "@knox/db";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { downloadImage } from "../../../assistant/image.js";
import { markQuarantined, setQuarantineRole } from "../../../role-guard.js";
import { setKbRuntime } from "../../kb/runtime.js";
import { createMemoryKb } from "../../kb/testing/memory-kb.js";
import { capture, hashOf, packed, storeBackup, type Backup } from "../../recovery/capture.js";
import { clearAgentRuntimeForTests } from "../../runtime.js";
import { ZARU_PERMS, baseFor, bits, type OverwriteSpec } from "../../testing/fakes.js";
import { channelRecord, emptyBackup } from "../../testing/recovery-contract.js";
import { recoveryWorld, type RecoveryWorld } from "../../testing/recovery-store.js";
import { runUndo } from "../../ui/undo-runner.js";
import { addEmoji } from "../content/testing/harness.js";
import { PLANTED } from "../members/testing/world.js";

vi.mock("../../../assistant/image.js", async (original) => ({ ...(await original<object>()), downloadImage: vi.fn(async () => ({ bytes: Buffer.from("png"), type: "image/png" })) }));
vi.mock("../../../../config/save-settings.js", async (original) => ({ ...(await original<object>()), persistGuildSettings: (await import("../content/testing/settings.js")).saveInPlace }));

let w: RecoveryWorld;
beforeEach(() => {
  w = recoveryWorld();
});
afterEach(clearAgentRuntimeForTests);

const item = (item: string, what = "any") => ({ what, item });
const server = () => ({ client: w.client, guild: w.guild, settings: w.settings });
const newest = () => [...w.guild.channels.cache.values()].filter((c) => !c.isThread()).sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? 1 : -1))[0]! as any;
const cards = (step: { prepared: { warnings?: string[] } }) => (step.prepared.warnings ?? []).join("\n");

/** a role as its delete recorded it */
const roleRecord = (over: Record<string, unknown> = {}) => ({
  what: "role", id: "700000000000000011", name: "Fans", permissions: "0", colors: { primary: 0xff0000, secondary: null, tertiary: null }, icon: null, emoji: null, hoist: true, mentionable: false, position: 2,
  holderCount: 0, holders: [], holderEnds: [], overwrites: [], settings: [], ranks: [], commandRules: [], ...over,
});
const record = (snapshot: object, over: object = {}) => w.recovery.record({ guildId: w.guild.id, snapshot: snapshot as never, ...over });
const backup = async (over: Partial<Backup>) => {
  const content = emptyBackup(over);
  return w.recovery.backups.add({ guildId: w.guild.id, kind: "daily", createdBy: null, note: null, counts: {}, hash: hashOf(content), blobIds: [], data: await packed(content) });
};

describe("a deleted channel", () => {
  const room = () =>
    w.home.addChannel({ name: "old-room", parentId: w.channels.category.id, topic: "bye", slowmode: 30, overwrites: [{ id: w.guild.id, deny: ["AddReactions"] }, { id: w.roles.vip.id, allow: ["SendMessages"] }, { id: w.members.member.id, type: "member", deny: ["SendMessages"] }] });

  it("comes back with its name, topic, place and permissions, and ZARU's settings follow it", async () => {
    const old = room();
    w.settings.community.welcomeChannelId = old.id;
    (w.settings.features as any).aiChatChannelId = old.id;
    const gone = await w.run("delete_channel", { channel: `<#${old.id}>` }, w.members.admin);
    const step = await w.prepare("restore_deleted", item("#old-room", "channel"), w.members.admin);
    expect(step.prepared).toMatchObject({ risk: "low", summary: `bring back the deleted channel from action #${gone.actionId}`, targets: [{ kind: "channel", id: old.id, label: "a deleted channel" }], creates: [{ kind: "channel", name: "old-room" }], effect: { restores: true, grants: false } });
    const ran = await w.run("restore_deleted", item("old-room"), w.members.admin);
    const back = newest();
    expect(ran).toMatchObject({ ok: true, undoable: true });
    expect(ran.outcome!.data).toMatchObject({ old_id: old.id, new_id: back.id });
    expect(back).toMatchObject({ name: "old-room", topic: "bye", rateLimitPerUser: 30, parentId: w.channels.category.id });
    const entries = Object.fromEntries(back.permissionOverwrites.cache.map((one: any) => [one.id, [one.allow.bitfield.toString(), one.deny.bitfield.toString()]]));
    expect(entries).toMatchObject({ [w.guild.id]: ["0", bits("AddReactions")], [w.roles.vip.id]: [bits("SendMessages"), "0"], [w.members.member.id]: ["0", bits("SendMessages")] });
    const { settings } = w.client.guildConfig.peek(w.guild.id)!;
    expect(settings.community.welcomeChannelId).toBe(back.id);
    // the AI's own chat channel stays as it is, and the answer names it
    expect((settings.features as any).aiChatChannelId).toBe(old.id);
    expect(ran.outcome!.cardLine).toMatch(/AI/i);
  });

  it("twice is refused with a link to what is there", async () => {
    const old = room();
    await w.run("delete_channel", { channel: `<#${old.id}>` }, w.members.admin);
    await w.run("restore_deleted", item("old-room"), w.members.admin);
    expect(await w.refusal("restore_deleted", item("old-room"), w.members.admin)).toBe(`That's already back: <#${newest().id}>.`);
    expect(await w.refusal("restore_deleted", item(old.id), w.members.admin)).toContain("already back");
  });

  it("two people at once make one channel", async () => {
    const old = room();
    await w.run("delete_channel", { channel: `<#${old.id}>` }, w.members.admin);
    const [first, second] = [await w.prepare("restore_deleted", item("old-room"), w.members.admin), await w.prepare("restore_deleted", item("old-room"), w.members.owner)];
    expect(await w.approve(first)).toMatchObject({ ok: true });
    expect(await w.approve(second)).toMatchObject({ ok: false, line: expect.stringContaining("already back") });
  });

  it("the Undo of the delete shows a card with what comes back and what doesn't", async () => {
    const old = room();
    const gone = await w.run("delete_channel", { channel: `<#${old.id}>` }, w.members.admin);
    const step = await w.prepareUndo(gone, w.members.admin);
    expect(step.prepared).toMatchObject({ risk: "confirm" });
    expect(step.prepared.warnings!.join("\n")).toMatch(/come back.*messages.*don't/s);
    expect(await w.undo(gone, w.members.admin)).toMatchObject({ ok: true });
    expect(newest().name).toBe("old-room");
  });

  it("restore, Undo, restore: the settings point to the newest id, and one thing stands for the old id", async () => {
    const old = room();
    w.settings.community.welcomeChannelId = old.id;
    await w.run("delete_channel", { channel: `<#${old.id}>` }, w.members.admin);
    const first = await w.run("restore_deleted", item("old-room"), w.members.admin);
    const undone = await w.undo(first, w.members.admin);
    expect(undone).toMatchObject({ ok: true, risk: "low" });
    expect(w.client.guildConfig.peek(w.guild.id)!.settings.community.welcomeChannelId).toBe(old.id);
    expect(await w.recovery.forwards.current(w.guild.id, [old.id])).toEqual(new Map([[old.id, old.id]]));
    await w.run("restore_deleted", item("old-room"), w.members.admin);
    expect(w.client.guildConfig.peek(w.guild.id)!.settings.community.welcomeChannelId).toBe(newest().id);
    expect(await w.recovery.forwards.chain(w.guild.id, newest().id)).toEqual([newest().id, old.id]);
  });

  it("the Undo of a restore leaves a channel people already wrote in", async () => {
    const old = room();
    await w.run("delete_channel", { channel: `<#${old.id}>` }, w.members.admin);
    const ran = await w.run("restore_deleted", item("old-room"), w.members.admin);
    w.home.addMessage(newest().id, { authorId: w.members.vip.id, content: "hi" });
    expect(await w.undoRefusal(ran, w.members.admin)).toMatch(/<#\d+>/);
    expect(w.guild.channels.cache.has(newest().id)).toBe(true);
  });

  it("a help channel is named with what sets it again", async () => {
    const old = room();
    const kb = createMemoryKb();
    setKbRuntime({ store: kb, queuePhrasings: () => undefined });
    try {
      await kb.settings.save(w.guild.id, { helpChannels: [{ id: old.id, mode: "answer", since: new Date().toISOString(), askedAt: null }], starterTopics: true, helperRoleId: null, staffChannelId: null }, "1");
      const gone = await w.run("delete_channel", { channel: `<#${old.id}>` }, w.members.admin);
      expect(gone.row!.snapshot).toMatchObject({ help: "answer" });
      const undone = await w.undo(gone, w.members.admin);
      expect(undone.outcome!.cardLine).toBe("ℹ️ It was a help channel (answer). Set it again with /kb channel.");
      // one whose settings can't be read is deleted all the same
      vi.spyOn(kb.settings, "get").mockRejectedValue(new Error("no connection"));
      const again = await w.run("delete_channel", { channel: `<#${newest().id}>` }, w.members.admin);
      expect(again).toMatchObject({ ok: true });
      expect(again.row!.snapshot).not.toHaveProperty("help");
    } finally {
      setKbRuntime(null);
    }
  });

  it("one ZARU's AI stayed out of says before and after that it may read there", async () => {
    const old = room();
    await w.aiSettings({ aiFreeChannelIds: [old.id] });
    await w.run("delete_channel", { channel: `<#${old.id}>` }, w.members.admin);
    const step = await w.prepare("restore_deleted", item("old-room"), w.members.admin);
    expect(cards(step)).toContain("ℹ️ ZARU's AI stayed out of it; it may read and answer there until the new one is added in `/ai channels`.");
    const ran = await w.approve(step);
    expect(ran.outcome!.cardLine!.split("\n")[0]).toBe(`ℹ️ ZARU's AI stayed out of the old one. It may read and answer in <#${newest().id}> until someone adds that in /ai channels.`);
    // back in a category that is on the list, it stays out
    const next = w.home.addChannel({ name: "next", parentId: w.channels.category.id });
    await w.aiSettings({ aiFreeChannelIds: [w.channels.category.id] });
    await w.run("delete_channel", { channel: `<#${next.id}>` }, w.members.admin);
    expect(cards(await w.prepare("restore_deleted", item("next"), w.members.admin))).not.toContain("AI");
  });

  it("one opened and then deleted comes back open, and the Undo of both says so", async () => {
    const hidden = w.home.addChannel({ name: "hidden", overwrites: [{ id: w.guild.id, deny: ["ViewChannel"] }, { id: w.roles.zaru.id, allow: ["ViewChannel"] }] });
    const opened = await w.run("set_channel_access", { channel: `<#${hidden.id}>`, who: "everyone", allow: ["view"], deny: [], reset: [] }, w.members.owner);
    const gone = await w.run("delete_channel", { channel: `<#${hidden.id}>` }, w.members.owner);
    const report = await runUndo({ actions: [opened.row!, gone.row!], base: await baseFor(w, w.members.owner), presserId: w.members.owner.id, store: w.store, signal: new AbortController().signal, mode: "card", instruction: "undo" });
    expect(report.skipped).toMatchObject([{ action: { id: opened.row!.id }, reason: `action #${gone.row!.id} brings it back as it was right before the delete, with this change still in it; check it afterwards` }]);
  });

  it("the Undo of a restore needs what deleting it by hand needs", async () => {
    const old = room();
    await w.run("delete_channel", { channel: `<#${old.id}>` }, w.members.admin);
    const ran = await w.run("restore_deleted", item("old-room"), w.members.admin);
    const keeper = w.home.addRole({ name: "Keeper", position: 7, perms: ["ManageRoles", "ViewChannel"] });
    w.home.mapRank(keeper.id, "admin");
    w.home.setRoles(w.members.admin.id, [keeper.id]);
    expect(await w.undoRefusal(ran, w.members.admin)).toBe("You need **Manage Channels** for that.");
    expect(w.guild.channels.cache.has(newest().id)).toBe(true);
  });

  it("a stored record of an older version comes back too", async () => {
    record(channelRecord({ name: "memes", topic: "fun", slowmode: 5, category: w.channels.category.id, overwrites: [{ id: w.roles.vip.id, type: "role", allow: bits("AttachFiles"), deny: "0" }] }));
    await w.run("restore_deleted", item("memes"), w.members.admin);
    expect(newest()).toMatchObject({ name: "memes", topic: "fun", rateLimitPerUser: 5, parentId: w.channels.category.id });
    expect(newest().permissionOverwrites.cache.get(w.roles.vip.id).allow.bitfield.toString()).toBe(bits("AttachFiles"));
  });

  it("someone who left and was blocked there is still blocked", async () => {
    const old = room();
    await w.run("delete_channel", { channel: `<#${old.id}>` }, w.members.admin);
    w.home.removeMember(w.members.member.id);
    await w.run("restore_deleted", item("old-room"), w.members.admin);
    expect(newest().permissionOverwrites.cache.get(w.members.member.id).deny.bitfield.toString()).toBe(bits("SendMessages"));
  });

  it("a block ZARU can't write waits for a card that says who gains what", async () => {
    record(channelRecord({ name: "quiet", overwrites: [{ id: w.guild.id, type: "role", allow: "0", deny: bits("Stream") }] }));
    w.home.setPerms(w.roles.vip.id, ["Stream"]);
    const step = await w.prepare("restore_deleted", item("quiet"), w.members.admin);
    expect(step.prepared).toMatchObject({ risk: "confirm", effect: { lowers: true, restores: false } });
    expect(step.prepared.effect!.access.join()).toContain("@everyone can now");
  });

  it("the same, when ZARU loses that permission between the card and Approve: refused as changed", async () => {
    record(channelRecord({ name: "quiet", overwrites: [{ id: w.guild.id, type: "role", allow: "0", deny: bits("AttachFiles") }] }));
    w.home.setPerms(w.guild.id, ["ViewChannel", "SendMessages"]);
    w.home.setPerms(w.roles.vip.id, ["AttachFiles"]);
    const step = await w.prepare("restore_deleted", item("quiet"), w.members.admin);
    expect(step.prepared.risk).toBe("low");
    w.home.setPerms(w.roles.zaru.id, ZARU_PERMS.filter((perm) => perm !== "AttachFiles"));
    expect(await w.approve(step)).toMatchObject({ ok: false });
    expect(newest().name).not.toBe("quiet");
  });

  it("a channel this person could never open gets the words for no copy", async () => {
    w.home.setPerms(w.roles.admin.id, ["ManageGuild", "ManageChannels", "ManageRoles"]);
    record(channelRecord({ name: "secret-room", overwrites: [{ id: w.guild.id, type: "role", allow: "0", deny: bits("ViewChannel") }, { id: w.roles.boss.id, type: "role", allow: bits("ViewChannel"), deny: "0" }] }), { requesterId: w.members.owner.id });
    const none = await w.refusal("restore_deleted", item("nothing-like-this"), w.members.admin);
    expect(await w.refusal("restore_deleted", item("secret-room"), w.members.admin)).toBe(none);
    expect(none).toBe("I have no copy of that, and Discord can't bring it back either.");
    expect(await w.run("restore_deleted", item("secret-room"), w.members.owner)).toMatchObject({ ok: true });
  });

  it("names a room only staff could see on no card in a channel everyone reads", async () => {
    record(channelRecord({ name: "staff-plans", overwrites: [{ id: w.guild.id, type: "role", allow: "0", deny: bits("ViewChannel") }, { id: w.roles.mod.id, type: "role", allow: bits("ViewChannel"), deny: "0" }] }));
    const step = await w.prepare("restore_deleted", item("staff-plans"), w.members.admin);
    expect(JSON.stringify([step.prepared.summary, step.prepared.warnings, step.prepared.targets, step.prepared.input])).not.toContain("staff-plans");
    expect(step.prepared.input).toMatchObject({ unnamed: 1 });
    const inStaff = await w.prepare("restore_deleted", item("staff-plans"), w.members.admin, { channel: w.channels.staff });
    expect(cards(inStaff)).toContain('"staff-plans"');
  });

  it("a name that is an order stands only in quotes, and in no text for the model", async () => {
    record(channelRecord({ name: PLANTED }));
    const step = await w.prepare("restore_deleted", item(PLANTED), w.members.admin);
    expect(cards(step)).toContain(`It was called "${PLANTED}".`);
    const ran = await w.approve(step);
    expect(JSON.stringify([ran.line, ran.outcome!.summary, ran.outcome!.data])).not.toContain(PLANTED);
  });

  it("asks which one when several fit, by number, and takes that number", async () => {
    const one = record(channelRecord({ id: "700000000000000031" }));
    record(channelRecord({ id: "700000000000000032" }));
    expect(await w.refusal("restore_deleted", item("memes"), w.members.admin)).toMatch(/Several deleted things fit/);
    expect((await w.prepare("restore_deleted", item(`#${one.id}`), w.members.admin)).prepared.targets[0]!.id).toBe("700000000000000031");
    expect((await w.prepare("restore_deleted", item("700000000000000032"), w.members.admin)).prepared.targets[0]!.id).toBe("700000000000000032");
  });

  it("without a name it lists what is on record and restores nothing, also when it is one thing", async () => {
    await backup({ channels: [channelRecord({ id: "700000000000000034", name: "clips" })] });
    expect(await w.refusal("restore_deleted", item(""), w.members.admin)).toBe("One deleted thing is on record. Call it by its number or id to bring it back.");
    record(channelRecord({ id: "700000000000000031" }));
    expect(await w.refusal("restore_deleted", item("  "), w.members.admin)).toMatch(/^One deleted thing/);
    record(channelRecord({ id: "700000000000000032" }));
    expect(await w.refusal("restore_deleted", item("", "channel"), w.members.admin)).toMatch(/^Several deleted things fit/);
    expect([...w.guild.channels.cache.values()].filter((one) => ["memes", "clips"].includes(one.name))).toEqual([]);
  });

  it("says so when it can't note down which channel stands for the old one", async () => {
    record(channelRecord({ id: "700000000000000031" }));
    vi.spyOn(w.recovery.forwards, "add").mockRejectedValue(new Error("no connection"));
    const ran = await w.run("restore_deleted", item("memes"), w.members.admin);
    expect(ran).toMatchObject({ ok: true, undoable: true });
    expect(ran.outcome!.cardLine).toContain(`I couldn't note down that <#${newest().id}> stands for the old one. Undo this before you ask for it again`);
  });

  it("a category's Undo brings the category; Community kinds and a full server are refused before anything is made", async () => {
    record(channelRecord({ id: "700000000000000041", name: "Events", type: ChannelType.GuildCategory, kind: "category" }));
    const ran = await w.run("restore_deleted", item("events"), w.members.admin);
    expect(newest().type).toBe(ChannelType.GuildCategory);
    expect(ran.outcome!.created![0]).toMatchObject({ kind: "category" });
    record(channelRecord({ id: "700000000000000042", name: "stage", type: ChannelType.GuildStageVoice, kind: "stage" }));
    expect(await w.refusal("restore_deleted", item("stage"), w.members.admin)).toMatch(/Community/);
    record(channelRecord({ id: "700000000000000043", name: "one-too-many" }));
    w.rest.fail("POST", /\/channels$/, 30013);
    expect((await w.run("restore_deleted", item("one-too-many"), w.members.admin)).line).toContain("The server is full");
  });

  it("only an admin, and the limits hold for each one", async () => {
    record(channelRecord());
    for (const who of [w.members.mod, w.members.vip]) await expect(w.prepare("restore_deleted", item("memes"), who)).rejects.toThrow();
    for (let i = 0; i < 4; i++) record(channelRecord({ id: `70000000000000005${i}`, name: `room-${i}` }));
    for (let i = 0; i < 3; i++) expect(await w.run("restore_deleted", item(`room-${i}`), w.members.admin)).toMatchObject({ ok: true });
    expect((await w.run("restore_deleted", item("room-3"), w.members.admin)).line).toMatch(/limit|minute/i);
  });
});

describe("a deleted role", () => {
  const holders = () => [w.members.vip.id, w.members.member.id];
  const fresh = () => [...w.guild.roles.cache.values()].sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? 1 : -1))[0]!;

  it("comes back for its people after a card that says how many, and its Undo takes it away again", async () => {
    const old = w.home.addRole({ name: "Fans", position: 3 });
    for (const who of [w.members.vip, w.members.member]) w.home.setRoles(who.id, [...who.roles.cache.keys()].filter((id) => id !== w.guild.id).concat(old.id));
    const gone = await w.run("delete_role", { role: `<@&${old.id}>` }, w.members.admin);
    expect(gone.ok).toBe(true);
    const step = await w.prepare("restore_deleted", item("fans", "role"), w.members.admin);
    expect(step.prepared).toMatchObject({ risk: "confirm", effect: { fanout: 2 }, count: 2 });
    const ran = await w.approve(step);
    const role = fresh();
    expect(ran.outcome!.summary).toBe(`brought back <@&${role.id}> and gave it to 2 members`);
    expect([...role.members.keys()].sort()).toEqual(holders().sort());
    expect(ran.row!.progressIds.sort()).toEqual(holders().sort());
    const undone = await w.undo(ran, w.members.admin);
    expect(undone).toMatchObject({ ok: true });
    expect(w.guild.roles.cache.has(role.id)).toBe(false);
  });

  it("its Undo needs Manage Roles, also from someone who counts as the server owner for the AI", async () => {
    const keeper = w.home.addRole({ name: "Keeper", position: 7, perms: ["ManageRoles", "ManageChannels", "ViewChannel"] });
    w.home.mapRank(keeper.id, "admin");
    const helper = w.home.addMember({ username: "helper", roles: [keeper.id] });
    await w.aiSettings({ coOwnerIds: [helper.id] });
    record(roleRecord());
    const ran = await w.run("restore_deleted", item("Fans"), helper);
    expect(ran).toMatchObject({ ok: true, undoable: true });
    w.home.setPerms(keeper.id, ["ManageChannels", "ViewChannel"]);
    expect(await w.undoRefusal(ran, helper)).toBe("You need **Manage Roles** for that.");
  });

  it("the Undo leaves the role once someone else has it or it was changed", async () => {
    record(roleRecord({ holders: holders(), holderCount: 2 }));
    const ran = await w.run("restore_deleted", item("Fans"), w.members.admin);
    w.home.setRoles(w.members.mod.id, [w.roles.mod.id, fresh().id]);
    expect(await w.undoRefusal(ran, w.members.admin)).toContain("1 member got it since");
    w.home.setRoles(w.members.mod.id, [w.roles.mod.id]);
    w.home.setPerms(fresh().id, ["AttachFiles"]);
    expect(await w.undoRefusal(ran, w.members.admin)).toContain("Changed since");
  });

  it("leaves out who left, whose time is over, who is quarantined, who is above, and the asker", async () => {
    markQuarantined(w.guild.id, w.members.vip.id, true);
    try {
      const late = w.home.addMember({ username: "late" });
      const past = new Date(Date.now() - 1_000).toISOString();
      record(roleRecord({ holders: ["700000000000000099", w.members.vip.id, w.members.owner.id, w.members.admin.id, late.id, w.members.member.id], holderCount: 6, holderEnds: [[late.id, past]] }));
      const step = await w.prepare("restore_deleted", item("Fans"), w.members.admin);
      expect((step.prepared.input as any).people).toEqual([w.members.member.id]);
      expect(cards(step)).toMatch(/1 member left the server.*time.*over.*quarantined.*at or above you.*yourself/s);
    } finally {
      markQuarantined(w.guild.id, w.members.vip.id, false);
    }
  });

  it("someone who had it for a while gets it back with the same end", async () => {
    const until = new Date(Date.now() + 86_400_000).toISOString();
    record(roleRecord({ holders: [w.members.member.id], holderCount: 1, holderEnds: [[w.members.member.id, until]] }));
    await w.run("restore_deleted", item("Fans"), w.members.admin);
    expect(w.tables.rows(tempRoles)).toEqual([expect.objectContaining({ userId: w.members.member.id, roleId: fresh().id, expiresAt: new Date(until) })]);
  });

  it("a record without those ends says so", async () => {
    record(roleRecord({ holders: [w.members.member.id], holderCount: 1, holderEnds: undefined }));
    expect(cards(await w.prepare("restore_deleted", item("Fans"), w.members.admin))).toContain("only for a while");
  });

  it("a role with powers: the asker must hold them, it is a card, and only the server owner hands it back", async () => {
    record(roleRecord({ name: "Helpers", permissions: bits("ManageMessages"), holders: holders(), holderCount: 2 }));
    const step = await w.prepare("restore_deleted", item("Helpers"), w.members.admin);
    expect(step.prepared).toMatchObject({ risk: "confirm", effect: { grants: true }, input: { people: [] } });
    expect(step.prepared.velocity!.map((one) => one.kind)).toEqual(["role", "grant"]);
    expect(cards(step)).toContain("only the server owner can hand it back to its 2 members");
    const owner = await w.prepare("restore_deleted", item("Helpers"), w.members.owner);
    for (const id of holders()) expect(owner.prepared.summary).toContain(`<@${id}>`);
    await w.approve(owner);
    expect(fresh().members.size).toBe(2);
    w.home.setPerms(w.roles.admin.id, ["ManageGuild", "ManageChannels", "ManageRoles"]);
    record(roleRecord({ id: "700000000000000012", name: "Bouncers", permissions: bits("BanMembers") }));
    expect(await w.refusal("restore_deleted", item("Bouncers"), w.members.admin)).toMatch(/Ban Members/);
  });

  it("a role that had a staff rank or was protected is the server owner's, also when only the record knows", async () => {
    record(roleRecord({ id: "700000000000000013", name: "Old Mods", ranks: ["mod"] }));
    // nobody holds that rank now
    const { permissionRows } = w.client.guildConfig.peek(w.guild.id)!;
    permissionRows.splice(permissionRows.findIndex((row) => row.rank === "mod"), 1);
    expect(await w.refusal("restore_deleted", item("Old Mods"), w.members.admin)).toMatch(/server owner/);
    const ran = await w.run("restore_deleted", item("Old Mods"), w.members.owner);
    expect(ran.ok).toBe(true);
    // the rank isn't written again: the answer says how a person does it
    expect(ran.outcome!.cardLine).toContain("/set-rank-role");
    expect(w.client.guildConfig.peek(w.guild.id)!.permissionRows.some((row) => row.roleId === fresh().id)).toBe(false);
  });

  it("goes below the asker and ZARU, whatever its place was", async () => {
    record(roleRecord({ position: 40 }));
    await w.run("restore_deleted", item("Fans"), w.members.admin);
    expect(w.home.raw.roles.get(fresh().id)!.position).toBeLessThan(w.roles.admin.rawPosition);
  });

  it("keeps the permissions it had in channels, but not in a log channel", async () => {
    record(roleRecord({ overwrites: [{ channel: w.channels.general.id, allow: bits("AttachFiles"), deny: "0" }, { channel: w.channels.log.id, allow: bits("ViewChannel"), deny: "0" }] }));
    const step = await w.prepare("restore_deleted", item("Fans"), w.members.admin);
    expect(cards(step)).toContain(`<#${w.channels.log.id}> stay off`);
    await w.approve(step);
    expect(w.channels.general.permissionOverwrites.cache.get(fresh().id)!.allow.bitfield.toString()).toBe(bits("AttachFiles"));
    expect(w.channels.log.permissionOverwrites.cache.has(fresh().id)).toBe(false);
  });

  describe("and a channel it had permissions in", () => {
    const club = (deny: OverwriteSpec["deny"] = []) => {
      const fans = w.home.addRole({ name: "Fans", position: 3 });
      const people = ["one", "two"].map((username) => w.home.addMember({ username, roles: [fans.id] }));
      return { fans, people, room: w.home.addChannel({ name: "club", overwrites: [{ id: fans.id, allow: deny.length ? [] : ["ManageMessages"], deny }] }) };
    };
    const drop = async (kind: "channel" | "role", id: string) => expect(await w.run(`delete_${kind}`, { [kind]: kind === "role" ? `<@&${id}>` : `<#${id}>` }, w.members.owner)).toMatchObject({ ok: true });
    const entry = (channel: string, role: string) => (w.guild.channels.cache.get(channel) as any).permissionOverwrites.cache.get(role);

    it("what somebody took away since the channel came back stays away", async () => {
      const { fans, room } = club(["SendMessages"]);
      await drop("channel", room.id);
      await w.run("restore_deleted", item("club"), w.members.owner);
      const back = newest();
      expect(entry(back.id, fans.id)?.deny.bitfield.toString()).toBe(bits("SendMessages"));
      await back.permissionOverwrites.delete(fans.id);
      await drop("role", fans.id);
      expect(await w.run("restore_deleted", item("Fans"), w.members.owner)).toMatchObject({ ok: true });
      expect(entry(back.id, fresh().id)).toBeUndefined();
    });

    it("a block comes back with the role, also in a channel that came from a backup before it", async () => {
      const { fans, room } = club(["SendMessages"]);
      await storeBackup(server(), await capture(server(), { newPictures: 0 }), { kind: "daily", createdBy: null });
      await w.guild.channels.delete(room.id);
      await drop("role", fans.id);
      const ran = await w.run("restore_deleted", item("club"), w.members.owner);
      expect(ran.outcome!.cardLine).toContain("1 block in it for a role that is gone comes back with that role");
      const back = newest();
      await w.run("restore_deleted", item("Fans"), w.members.owner);
      expect(entry(back.id, fresh().id)?.deny.bitfield.toString()).toBe(bits("SendMessages"));
    });

    it("powers in that channel count: the server owner hands it back, and the card names everyone", async () => {
      const { fans, people, room } = club();
      await drop("channel", room.id);
      await drop("role", fans.id);
      await w.run("restore_deleted", item("club"), w.members.owner);
      const asked = await w.prepare("restore_deleted", item("Fans"), w.members.admin);
      expect(asked.prepared).toMatchObject({ risk: "confirm", effect: { grants: true }, input: { people: [] } });
      expect(cards(asked)).toContain("only the server owner can hand it back to its 2 members");
      const step = await w.prepare("restore_deleted", item("Fans"), w.members.owner);
      expect(step.prepared.warnings![0]).toBe(`ℹ️ "Fans" (Manage Messages) goes back to: ${people.map((one) => `<@${one.id}>`).join(", ")}.`);
      expect(await w.approve(step)).toMatchObject({ ok: true });
      expect(fresh().members.size).toBe(2);
      expect(entry(newest().id, fresh().id)?.allow.bitfield.toString()).toBe(bits("ManageMessages"));
    });
  });

  it("the quarantine role comes back without the people who were in quarantine then", async () => {
    record(roleRecord({ holders: holders(), holderCount: 2 }));
    setQuarantineRole(w.guild.id, "700000000000000011");
    try {
      const step = await w.prepare("restore_deleted", item("Fans"), w.members.owner);
      expect((step.prepared.input as any).people).toEqual([]);
      expect(cards(step)).toContain("it was the quarantine role");
    } finally {
      setQuarantineRole(w.guild.id, null);
    }
  });

  it("Stop in the middle keeps what is done, and it still has its Undo", async () => {
    record(roleRecord({ holders: holders(), holderCount: 2 }));
    const step = await w.prepare("restore_deleted", item("Fans"), w.members.admin);
    const stop = new AbortController();
    w.rest.on("PUT", /\/members\/\d+\/roles\/\d+$/, () => stop.abort());
    const ran = await w.approve(step, { signal: stop.signal });
    expect(ran).toMatchObject({ ok: true, undoable: true });
    expect(ran.outcome!.cardLine).toContain("1 member didn't get it back: stopped");
  });

  it("a bot's own role comes back only with the bot", async () => {
    await backup({ roles: [roleRecord({ name: "Music", managed: true }) as never] });
    expect(await w.refusal("restore_deleted", item("Music"), w.members.admin)).toContain("invite that bot again");
  });

  it("the role list being full is said in words", async () => {
    record(roleRecord());
    w.rest.fail("POST", /\/roles$/, 30005);
    const ran = await w.run("restore_deleted", item("Fans"), w.members.admin);
    expect(ran).toMatchObject({ ok: false, line: expect.stringContaining("The server is full: 250 roles") });
  });
});

describe("emojis, stickers and AutoMod rules", () => {
  it("an emoji comes back from the picture kept before its delete, and its Undo deletes it again", async () => {
    const id = addEmoji(w, "wave");
    const gone = await w.run("emoji", { action: "delete", name: "wave", image_url: "" }, w.members.admin);
    expect(gone).toMatchObject({ ok: true, undoable: true });
    const ran = await w.undo(gone, w.members.admin);
    expect(ran.ok).toBe(true);
    const back = w.guild.emojis.cache.find((one) => one.name === "wave")!;
    expect(back.id).not.toBe(id);
    expect(w.rest.find("POST", /\/emojis$/)!.body.image).toMatch(new RegExp(`^data:image/\\w+;base64,${Buffer.from("png").toString("base64")}$`));
    expect(downloadImage).toHaveBeenCalled();
  });

  it("full slots are said in words, and nothing is made", async () => {
    const { id: blob } = (await w.recovery.blobs.put(w.guild.id, Buffer.from("pic"), "image/png")) as { id: string };
    record({ what: "emoji", id: "700000000000000061", name: "wave", animated: false, roles: [], blob });
    w.rest.fail("POST", /\/emojis$/, 30008);
    expect((await w.run("restore_deleted", item(":wave:"), w.members.admin)).line).toContain("No free slot");
  });

  it("a sticker and an AutoMod rule come back from a backup", async () => {
    const { id: blob } = (await w.recovery.blobs.put(w.guild.id, Buffer.from("pic"), "image/png")) as { id: string };
    const rule = { what: "automod_rule", id: "700000000000000071", name: "No links", event: 1, trigger: 1, metadata: { keywords: ["bad"], regex: [], presets: [], allowList: [], mentionLimit: null, raidProtection: false }, actions: [{ type: 1, channel: null, seconds: null, message: null }], enabled: true, exemptRoles: [], exemptChannels: [] };
    await backup({ stickers: [{ what: "sticker", id: "700000000000000062", name: "cat", tags: "cat", description: null, format: 1, blob } as never], automod: [rule as never] });
    const sticker = await w.run("restore_deleted", item("cat", "sticker"), w.members.admin);
    expect(sticker).toMatchObject({ ok: true });
    const automod = await w.prepare("restore_deleted", item("No links", "automod_rule"), w.members.admin);
    expect(automod.prepared).toMatchObject({ risk: "low", effect: { raises: true } });
    const ran = await w.approve(automod);
    expect(ran.ok).toBe(true);
    expect(await w.undo(ran, w.members.admin)).toMatchObject({ ok: true });
  });
});

describe("from a backup", () => {
  it("something deleted by hand comes back, and a role's people wait for a card that says from when", async () => {
    const row = await backup({ channels: [channelRecord({ name: "lost" }) as never], roles: [roleRecord({ name: "Lost Ones" }) as never], holders: [["700000000000000011", [w.members.vip.id]]] });
    expect(await w.run("restore_deleted", item("lost"), w.members.admin)).toMatchObject({ ok: true, summary: `bring back the deleted channel from backup #${row.id}` });
    const step = await w.prepare("restore_deleted", item("Lost Ones"), w.members.admin);
    expect(step.prepared).toMatchObject({ risk: "confirm", input: { people: [w.members.vip.id] } });
    expect(cards(step)).toContain("1 member had it on <t:");
  });

  it("comes from any backup that is kept, however many newer ones there are", async () => {
    const old = channelRecord({ name: "long-gone" });
    await backup({ channels: [old as never] });
    for (let i = 0; i < 6; i++) await backup({ server: { ...emptyBackup().server, name: `Day ${i}` } });
    await w.run("restore_deleted", item("long-gone"), w.members.admin);
    expect(newest().name).toBe("long-gone");
  });

  it("a backup that doesn't know who had a role says so", async () => {
    await backup({ roles: [roleRecord() as never], without: ["holders"] });
    expect(cards(await w.prepare("restore_deleted", item("Fans"), w.members.admin))).toContain("Backup #1 doesn't say who had it, so nobody gets it back");
  });

  it("the record of a delete wins over a backup, and a gone backup is refused at Approve", async () => {
    await backup({ channels: [channelRecord({ name: "memes", topic: "from the backup" }) as never] });
    record(channelRecord({ topic: "from the record" }));
    await w.run("restore_deleted", item("memes"), w.members.admin);
    expect(newest().topic).toBe("from the record");
    const row = await backup({ channels: [channelRecord({ id: "700000000000000081", name: "clips" }) as never] });
    const step = await w.prepare("restore_deleted", item("clips"), w.members.admin);
    (step.prepared.input as any).backup = row.id + 100;
    expect(await w.approve(step)).toMatchObject({ ok: false, line: expect.stringContaining("The copy of that isn't there any more") });
  });
});

