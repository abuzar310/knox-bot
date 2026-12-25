import { ChannelType } from "discord.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { tickets } from "@knox/db";
import { clearAgentRuntimeForTests } from "../../runtime.js";
import { createdRegistry } from "../../step.js";
import { ZARU_PERMS, bits, nextId } from "../../testing/fakes.js";
import { resetTextChangesForTests } from "./channels.js";
import { PLANTED, toolWorld, type ToolWorld } from "./testing/world.js";

let w: ToolWorld;
beforeEach(() => {
  w = toolWorld();
  resetTextChangesForTests();
});
afterEach(() => clearAgentRuntimeForTests());

const ch = (channel: { id: string }) => `<#${channel.id}>`;
const create = (over: Record<string, unknown> = {}) => ({ name: "plans", kind: "text", category: "", private_to_role: "", topic: "", ...over });
const edit = (channel: { id: string }, setting: string, value: string) => ({ channel: ch(channel), setting, value });
const named = (name: string) => w.guild.channels.cache.find((c) => c.name === name)!;
const overwrite = (channelId: string, id: string) => {
  const channel = w.guild.channels.cache.get(channelId)!;
  if (channel.isThread()) throw new Error("a thread");
  const ow = channel.permissionOverwrites.cache.get(id);
  return ow ? [ow.allow.bitfield.toString(), ow.deny.bitfield.toString()] : null;
};

describe("create_channel", () => {
  it("creates at once and says which id it made; the Undo deletes it while nobody has used it", async () => {
    const step = await w.prepare("create_channel", create({ topic: "what we do next" }), w.members.admin);
    expect(step.prepared).toMatchObject({ risk: "low", creates: [{ kind: "channel", name: "plans" }], velocity: [{ kind: "channel" }] });
    const ran = await w.run("create_channel", create(), w.members.admin);
    const made = named("plans");
    expect(ran.line).toBe(`✅ created ${ch(made)}`);
    expect(ran.outcome!.created).toEqual([{ kind: "channel", name: "plans", id: made.id }]);
    expect(ran.row!.createdIds).toEqual([made.id]);
    expect(await w.undo(ran, w.members.admin)).toMatchObject({ ok: true, risk: "low" });
    expect(w.guild.channels.cache.has(made.id)).toBe(false);
  });

  it("the Undo of a fresh build costs nothing: one more in the same minute only has to wait", async () => {
    const built = [];
    for (const name of ["one", "two", "three"]) built.push(await w.run("create_channel", create({ name }), w.members.admin));
    for (const ran of built) expect((await w.undo(ran, w.members.admin)).ok).toBe(true);
    const more = await w.run("create_channel", create({ name: "four" }), w.members.admin);
    expect(more.ok).toBe(false);
    expect(more.line).toContain("ask again in a minute");
    expect(await w.store.holds.active(w.guild.id, w.members.admin.id)).toBeNull();
  });

  it("the Undo leaves a channel people wrote in, or that was changed", async () => {
    const ran = await w.run("create_channel", create(), w.members.admin);
    const made = named("plans");
    w.message(made.id, { authorId: w.members.member.id, content: "hi" });
    expect(await w.undoRefusal(ran, w.members.admin)).toContain("people have written in it");
    const quiet = await w.run("create_channel", create({ name: "old-threads" }), w.members.admin);
    for (const [answer, says] of [[() => { throw new Error("no answer"); }, "I couldn't check"], [() => ({ threads: [{ id: nextId(), type: 11, guild_id: w.guild.id, parent_id: named("old-threads").id, name: "t", thread_metadata: { archived: true } }], members: [], has_more: false }), "it has threads now"]] as const) {
      w.rest.on("GET", /threads\/archived\/private$/, answer);
      expect(await w.undoRefusal(quiet, w.members.admin)).toContain(says);
    }
    const other = await w.run("create_channel", create({ name: "second" }), w.members.admin);
    w.home.setOverwrites(named("second").id, [{ id: w.guild.id, deny: ["ViewChannel"] }]);
    expect(await w.undoRefusal(other, w.members.admin)).toContain("Changed since");
  });

  it("the Undo leaves a channel where ZARU posted a lot after someone wrote, or posted too much to tell", async () => {
    const ran = await w.run("create_channel", create(), w.members.admin);
    const post = (n: number) => Array.from({ length: n }, () => w.message(named("plans").id, { authorId: w.me.id, content: "level up" }));
    w.message(named("plans").id, { authorId: w.members.member.id, content: "hi" });
    post(30);
    expect(await w.undoRefusal(ran, w.members.admin)).toContain("people have written in it");
    post(70);
    expect(await w.undoRefusal(ran, w.members.admin)).toContain("a lot has been posted in it");
  });

  it("the Undo says it can't tell when ZARU can't read the history, instead of taking the channel for unused", async () => {
    w.home.setPerms(w.roles.zaru.id, ZARU_PERMS.filter((perm) => perm !== "ReadMessageHistory"));
    w.home.setPerms(w.guild.id, ["ViewChannel", "SendMessages"]);
    const ran = await w.run("create_channel", create(), w.members.admin);
    expect(await w.undoRefusal(ran, w.members.admin)).toMatch(/ZARU.*Read Message History/);
    expect(named("plans")).toBeDefined();
  });

  it("the Undo knows the channel as Discord has it, also what ZARU hasn't heard of yet", async () => {
    // Discord gave it permissions that the answer to ZARU's request doesn't show
    const deny = { id: w.guild.id, type: 0, allow: "0", deny: bits("AttachFiles") };
    w.rest.on("POST", /^\/guilds\/\d+\/channels$/, (call) => {
      const raw = { id: `${BigInt(w.channels.general.id) + 5_000n}`, guild_id: w.guild.id, position: 9, parent_id: null, ...call.body, permission_overwrites: [deny] };
      w.home.raw.channels.set(raw.id, raw);
      return { ...raw, permission_overwrites: [] };
    });
    const ran = await w.run("create_channel", create(), w.members.admin);
    expect(ran.row!.undo!.data).toMatchObject({ name: "plans", overwrites: [{ id: w.guild.id, allow: "0", deny: bits("AttachFiles") }] });
    expect(await w.undo(ran, w.members.admin)).toMatchObject({ ok: true });
    expect(named("plans")).toBeUndefined();
  });

  it("can still be undone when Discord doesn't answer about the new channel", async () => {
    w.rest.fail("GET", /^\/channels\/\d+$/, 0);
    const ran = await w.run("create_channel", create(), w.members.admin);
    expect(ran).toMatchObject({ ok: true, undoable: true });
    expect(await w.undo(ran, w.members.admin)).toMatchObject({ ok: true });
  });

  it("private to a role: hidden from everyone else, for a category too", async () => {
    await w.run("create_channel", create({ private_to_role: `<@&${w.roles.vip.id}>` }), w.members.admin);
    expect(overwrite(named("plans").id, w.guild.id)).toEqual(["0", bits("ViewChannel")]);
    const ran = await w.run("create_channel", create({ name: "VIP area", kind: "category", private_to_role: "VIP" }), w.members.admin);
    expect(ran.outcome!.created![0]!.kind).toBe("category");
    expect(overwrite(named("VIP area").id, w.guild.id)).toEqual(["0", bits("ViewChannel")]);
    expect(overwrite(named("VIP area").id, w.roles.vip.id)![1]).toBe("0");
  });

  it("private to a role the asker doesn't have: it says so, and they can still undo it", async () => {
    const lead = w.home.addRole({ name: "Lead", position: 7, perms: ["ManageChannels", "ManageRoles", "ViewChannel", "SendMessages"] });
    w.home.mapRank(lead.id, "admin");
    const person = w.home.addMember({ username: "leader", roles: [lead.id] });
    const ran = await w.run("create_channel", create({ private_to_role: "VIP" }), person);
    expect(ran.line).toContain("the asker can't see it themselves (Undo removes it)");
    expect(await w.undo(ran, person)).toMatchObject({ ok: true });
    expect(named("plans")).toBeUndefined();
    // the owner sees everything
    expect((await w.run("create_channel", create({ private_to_role: "VIP" }), w.members.owner)).line).not.toContain("can't see it");
    // someone of higher rank who can't see it leaves it alone
    const again = await w.run("create_channel", create({ name: "plans-2", private_to_role: "VIP" }), person);
    const chief = w.home.addRole({ name: "Chief", position: 8, perms: ["ManageChannels", "ManageRoles"] });
    w.home.mapRank(chief.id, "owner");
    expect(await w.undoRefusal(again, w.home.addMember({ username: "chief", roles: [chief.id] }))).toMatch(/can both open|Manage Channels|View Channel/);
  });

  it("goes into a category an earlier step made, also one private to a role the asker doesn't have", async () => {
    const lead = w.home.addRole({ name: "Lead", position: 7, perms: ["ManageChannels", "ManageRoles", "ViewChannel", "SendMessages"] });
    w.home.mapRank(lead.id, "admin");
    const person = w.home.addMember({ username: "leader", roles: [lead.id] });
    const created = createdRegistry();
    const made = await w.run("create_channel", create({ name: "vip area", kind: "category", private_to_role: "VIP" }), person, { created });
    expect(made.ok).toBe(true);
    const area = named("vip area");
    for (const [name, category] of [["one", "vip area"], ["two", ch(area)]] as const) {
      expect(await w.run("create_channel", create({ name, category }), person, { created })).toMatchObject({ ok: true });
      expect(named(name).parentId).toBe(area.id);
    }
    // in another request it is a category they can't see
    expect(await w.refusalCode("create_channel", create({ category: ch(area) }), person)).toBe("not_found");
  });

  it("in a category it starts with that category's permissions", async () => {
    w.home.setOverwrites(w.channels.category.id, [{ id: w.guild.id, deny: ["SendMessages"] }]);
    const ran = await w.run("create_channel", create({ category: "Main" }), w.members.admin);
    expect(ran.ok).toBe(true);
    expect(named("plans").parentId).toBe(w.channels.category.id);
    expect(overwrite(named("plans").id, w.guild.id)).toEqual(["0", bits("SendMessages")]);
  });

  describe("in a category with a permission ZARU lacks", () => {
    const holding = (deny: "ViewChannel"[]) => w.home.setOverwrites(w.channels.category.id, [{ id: w.roles.vip.id, allow: ["UseExternalApps"], deny }]);
    const creates = () => w.rest.writes(/^\/guilds\/\d+\/channels$/).map((call) => call.body.permission_overwrites.length);

    it("is made without the category's entries when everyone sees the category", async () => {
      holding([]);
      const ran = await w.run("create_channel", create({ category: "Main" }), w.members.admin);
      expect(ran.ok).toBe(true);
      expect(ran.line).toContain("I couldn't copy the category's permissions to it");
      expect(named("plans").parentId).toBe(w.channels.category.id);
      expect(creates()).toEqual([1, 0]);
    });

    it("isn't made at all when the category is hidden from someone", async () => {
      holding(["ViewChannel"]);
      expect((await w.run("create_channel", create({ category: "Main" }), w.members.admin)).ok).toBe(false);
      expect(named("plans")).toBeUndefined();
      expect(creates()).toEqual([1]);
    });
  });

  describe("in a private category", () => {
    const shut = (...zaruDenies: "ManageRoles"[]) => w.home.setOverwrites(w.channels.category.id, [{ id: w.guild.id, deny: ["ViewChannel"] }, { id: w.roles.zaru.id, allow: ["ViewChannel"], deny: zaruDenies }]);
    const inMain = () => create({ category: "Main" });

    it("is as private as the category from the first write on", async () => {
      shut();
      const ran = await w.run("create_channel", inMain(), w.members.admin);
      expect(ran.line).toBe(`✅ created ${ch(named("plans"))}`);
      expect(overwrite(named("plans").id, w.guild.id)).toEqual(["0", bits("ViewChannel")]);
      expect(overwrite(named("plans").id, w.roles.zaru.id)).toEqual([bits("ViewChannel"), "0"]);
      expect(w.rest.writes(/\/permissions\//)).toEqual([]);
    });

    it("is refused when ZARU can't manage permissions there", async () => {
      shut("ManageRoles");
      expect(await w.refusalCode("create_channel", inMain(), w.members.admin)).toBe("bot_permission");
    });

    it("starts with the category's permissions in the very request that makes it", async () => {
      shut();
      await w.run("create_channel", inMain(), w.members.admin);
      expect(w.rest.find("POST", /\/channels$/)!.body.permission_overwrites).toHaveLength(2);
      expect(w.rest.writes(/^\/channels\//)).toEqual([]);
    });

    it("goes away again when the permissions can't be copied, and says so when it can't", async () => {
      shut();
      w.rest.on("POST", /^\/guilds\/\d+\/channels$/, (call) => {
        const raw = { ...call.body, id: nextId(), guild_id: w.guild.id, position: 9, permission_overwrites: [] };
        w.home.raw.channels.set(raw.id, raw);
        return raw;
      });
      w.rest.fail("PATCH", /^\/channels\/\d+$/, 50013);
      const ran = await w.run("create_channel", inMain(), w.members.admin);
      expect(ran).toMatchObject({ ok: false, undoable: false });
      expect(ran.line).toContain("so I removed it again");
      expect(named("plans")).toBeUndefined();
      w.rest.fail("DELETE", /^\/channels\/\d+$/, 50013);
      const stuck = await w.run("create_channel", inMain(), w.members.admin);
      expect(stuck.ok).toBe(false);
      expect(stuck.line).toContain(`more people can see ${ch(named("plans"))} than its category`);
      expect(stuck.row!.createdIds).toEqual([named("plans").id]);
    });
  });

  it("the category must be one the asker and ZARU manage channels in, for a move and a copy too", async () => {
    const lead = w.home.addRole({ name: "Lead", position: 7, perms: ["ManageChannels", "ManageRoles", "ViewChannel", "SendMessages"] });
    w.home.mapRank(lead.id, "admin");
    const person = w.home.addMember({ username: "leader", roles: [lead.id] });
    const area = w.home.addChannel({ name: "Area", type: ChannelType.GuildCategory });
    const inside = w.home.addChannel({ name: "inside", parentId: area.id });
    const moved = await w.run("edit_channel", edit(inside, "category", "none"), person);
    const steps = [["create_channel", create({ category: "Area" })], ["edit_channel", edit(w.channels.general, "category", "Area")]] as const;
    for (const [id, code] of [[lead.id, "asker_permission"], [w.roles.zaru.id, "bot_permission"]] as const) {
      w.home.setOverwrites(area.id, [{ id, deny: ["ManageChannels"] }]);
      for (const [tool, input] of steps) expect(await w.refusalCode(tool, input, person), tool).toBe(code);
      expect(await w.undoRefusal(moved, person)).toContain("Manage Channels");
    }
    const kept = w.home.addChannel({ name: "kept", parentId: area.id });
    expect(await w.refusalCode("clone_channel", { channel: ch(kept), name: "kept-2" }, person)).toBe("bot_permission");
  });

  it("can go in a category an earlier step on the card creates", async () => {
    const created = createdRegistry();
    created.set("category", "Events", "pending");
    const step = await w.prepare("create_channel", create({ category: "Events" }), w.members.admin, { created });
    expect(step.prepared.summary).toContain('in the new category "Events"');
    const made = w.home.addChannel({ name: "Events", type: ChannelType.GuildCategory });
    created.set("category", "Events", made.id);
    expect((await w.approve(step)).ok).toBe(true);
    expect(named("plans").parentId).toBe(made.id);
  });

  it("refuses what Discord wouldn't do, and a mod", async () => {
    for (const kind of ["forum", "stage"]) expect(await w.refusalCode("create_channel", create({ kind }), w.members.admin)).toBe("unsupported");
    expect(await w.refusalCode("create_channel", create({ kind: "voice", topic: "x" }), w.members.admin)).toBe("invalid");
    expect(await w.refusalCode("create_channel", create({ kind: "category", category: "Main" }), w.members.admin)).toBe("invalid");
    expect(await w.refusalCode("create_channel", create({ name: "" }), w.members.admin)).toBe("invalid");
    expect(await w.refusalCode("create_channel", create({ category: "Nowhere" }), w.members.admin)).toBe("not_found");
    expect(await w.refusal("create_channel", create(), w.members.mod)).toContain("admin");
  });
});

describe("edit_channel", () => {
  it("changes one setting at once and puts it back; refused after someone else changed it", async () => {
    const ran = await w.run("edit_channel", edit(w.channels.general, "name", "lobby"), w.members.admin);
    expect(w.channels.general.name).toBe("lobby");
    expect(await w.undo(ran, w.members.admin)).toMatchObject({ ok: true, risk: "low" });
    expect(w.channels.general.name).toBe("general");
    resetTextChangesForTests();
    const again = await w.run("edit_channel", edit(w.channels.general, "topic", "new topic"), w.members.mod);
    await (w.channels.general as any).setTopic("by hand");
    expect(await w.undoRefusal(again, w.members.mod)).toContain("Changed since");
  });

  it("refuses the third name or topic within 10 minutes at once, also as an Undo: Discord would hold it back", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const first = await w.run("edit_channel", edit(w.channels.general, "name", "lobby"), w.members.admin);
      const second = await w.run("edit_channel", edit(w.channels.general, "topic", "new topic"), w.members.admin);
      expect([first.ok, second.ok]).toEqual([true, true]);
      expect(await w.refusal("edit_channel", edit(w.channels.general, "name", "hall"), w.members.admin)).toMatch(/2 changes .* in 10 minutes.*can be changed again <t:\d+:R>/);
      expect(await w.undoRefusal(second, w.members.admin)).toContain("can be changed again");
      // other settings and other channels go on
      expect((await w.prepare("edit_channel", edit(w.channels.general, "slowmode_seconds", "5"), w.members.admin)).prepared.risk).toBe("low");
      expect((await w.run("edit_channel", edit(w.channels.staff, "name", "crew"), w.members.admin)).ok).toBe(true);
      vi.setSystemTime(Date.now() + 10 * 60_000 + 1_000);
      expect(await w.undo(second, w.members.admin)).toMatchObject({ ok: true });
    } finally {
      vi.useRealTimers();
    }
  });

  it("the old name or topic is someone's text: only the person on the card reads it", async () => {
    for (const [channel, setting] of [[w.channels.general, "topic"], [w.threads.open, "name"]] as const) {
      const ran = await w.run("edit_channel", edit(channel, setting, "new words"), w.members.admin);
      expect(ran.outcome!.data).toEqual({ channel: channel.id, setting });
      const { prepared } = await w.prepareUndo(ran, w.members.admin);
      expect(prepared.summary).toBe(`put the ${setting} of ${ch(channel)} back`);
      expect(prepared.warnings).toEqual([`ℹ️ the old ${setting}: ${PLANTED}`]);
      expect(await w.undo(ran, w.members.admin)).toMatchObject({ ok: true });
    }
    expect([(w.channels.general as any).topic, w.threads.open.name]).toEqual([PLANTED, PLANTED]);
  });

  it("mods change the topic and slowmode, only admins the rest", async () => {
    for (const [setting, value] of [["name", "x"], ["nsfw", "true"], ["position", "top"], ["category", "none"]] as const) {
      expect(await w.refusalCode("edit_channel", edit(w.channels.general, setting, value), w.members.mod)).toBe("rank");
    }
    expect((await w.prepare("edit_channel", edit(w.channels.general, "slowmode_seconds", "30"), w.members.mod)).prepared).toMatchObject({ risk: "low", effect: { raises: true } });
  });

  it("slowmode down stays low, turning the age restriction off waits for a card", async () => {
    await w.run("edit_channel", edit(w.channels.general, "slowmode_seconds", "5m"), w.members.mod);
    expect((w.channels.general as any).rateLimitPerUser).toBe(300);
    expect((await w.prepare("edit_channel", edit(w.channels.general, "slowmode_seconds", "off"), w.members.mod)).prepared.risk).toBe("low");
    await w.run("edit_channel", edit(w.channels.general, "nsfw", "true"), w.members.admin);
    expect((await w.prepare("edit_channel", edit(w.channels.general, "nsfw", "false"), w.members.admin)).prepared).toMatchObject({ risk: "confirm", effect: { lowers: true } });
  });

  it("sets slowmode in threads and voice rooms too", async () => {
    const thread = await w.run("edit_channel", edit(w.threads.open, "slowmode_seconds", "10"), w.members.mod);
    expect(thread.ok).toBe(true);
    expect((w.threads.open as any).rateLimitPerUser).toBe(10);
    expect((await w.run("edit_channel", edit(w.channels.voice, "slowmode_seconds", "10"), w.members.mod)).ok).toBe(true);
  });

  it("voice settings, category and position", async () => {
    const voice = w.channels.voice as any;
    await w.run("edit_channel", edit(voice, "user_limit", "5"), w.members.admin);
    await w.run("edit_channel", edit(voice, "bitrate_kbps", "96"), w.members.admin);
    await w.run("edit_channel", edit(voice, "voice_region", "Rotterdam"), w.members.admin);
    expect([voice.userLimit, voice.bitrate, voice.rtcRegion]).toEqual([5, 96_000, "rotterdam"]);
    const moved = await w.run("edit_channel", edit(w.channels.general, "category", "none"), w.members.admin);
    expect(w.channels.general.parentId).toBeNull();
    await w.undo(moved, w.members.admin);
    expect(w.channels.general.parentId).toBe(w.channels.category.id);

    const before = w.channels.log.position;
    const top = await w.run("edit_channel", edit(w.channels.log, "position", "top"), w.members.admin);
    expect(w.channels.log.position).toBe(0);
    expect(await w.undo(top, w.members.admin)).toMatchObject({ ok: true });
    expect(w.channels.log.position).toBe(before);
  });

  it("top, bottom and numbers count among the channels Discord sorts together", async () => {
    const at = async (channel: { id: string }, value: string) => {
      await w.run("edit_channel", edit(channel, "position", value), w.members.admin);
      return (w.guild.channels.cache.get(channel.id) as { position: number }).position;
    };
    // beside general: one text channel and two voice rooms
    w.home.addChannel({ name: "second", parentId: w.channels.category.id });
    for (const name of ["Den", "Attic"]) w.home.addChannel({ name, type: ChannelType.GuildVoice, parentId: w.channels.category.id });
    expect(await at(w.channels.general, "bottom")).toBe(1);
    expect(await at(w.channels.general, "1")).toBe(0);
    expect(await w.refusal("edit_channel", edit(w.channels.general, "position", "3"), w.members.admin)).toContain("from 1 to 2");
    // five categories, and fewer or more loose channels than that
    for (const name of ["A", "B", "C", "D"]) w.home.addChannel({ name, type: ChannelType.GuildCategory });
    expect(await at(w.channels.category, "bottom")).toBe(4);
  });

  it("a channel that is already at the top or the bottom is no change", async () => {
    const [first, last] = ["first", "last"].map((name) => w.home.addChannel({ name, type: ChannelType.GuildForum, parentId: w.home.addChannel({ name: `${name} area`, type: ChannelType.GuildCategory }).id }));
    const second = w.home.addChannel({ name: "second", parentId: first!.parentId! });
    const code = (channel: { id: string }, value: string) => w.refusalCode("edit_channel", edit(channel, "position", value), w.members.admin);
    for (const [channel, value] of [[first!, "top"], [first!, "1"], [second, "Bottom"], [second, "2"], [last!, "top"], [last!, "bottom"]] as const) expect(await code(channel, value), value).toBe("invalid");
  });

  it("tells the place it moved to as people count, from 1", async () => {
    w.home.addChannel({ name: "second", parentId: w.channels.category.id });
    const ran = await w.run("edit_channel", edit(w.channels.general, "position", "bottom"), w.members.admin);
    expect(ran.line).toBe(`✅ done: move ${ch(w.channels.general)} to the bottom`);
    expect(ran.outcome).toMatchObject({ data: { setting: "position", before: 1, after: 2 } });
    expect(ran.outcome!.cardLine).toBeUndefined();
    const { prepared } = await w.prepareUndo(ran, w.members.admin);
    expect(prepared.summary).toBe(`move ${ch(w.channels.general)} to position 1`);
    await w.undo(ran, w.members.admin);
    expect(w.channels.general.position).toBe(0);
  });

  it("can move a channel into a category an earlier step on the card creates", async () => {
    const created = createdRegistry();
    created.set("category", "Hangout", "pending");
    const step = await w.prepare("edit_channel", edit(w.channels.general, "category", "Hangout"), w.members.admin, { created });
    expect(step.prepared).toMatchObject({ risk: "low", summary: `move ${ch(w.channels.general)} into the new category "Hangout"` });
    const made = w.home.addChannel({ name: "Hangout", type: ChannelType.GuildCategory });
    created.set("category", "Hangout", made.id);
    expect(await w.approve(step)).toMatchObject({ ok: true, line: `✅ done: move ${ch(w.channels.general)} into <#${made.id}>` });
    expect(w.channels.general.parentId).toBe(made.id);
    expect(await w.refusalCode("edit_channel", edit(w.channels.general, "category", "Nowhere"), w.members.admin)).toBe("not_found");
  });

  it("says when more people see a channel than the category it moves into", async () => {
    const area = w.home.addChannel({ name: "Area", type: ChannelType.GuildCategory, overwrites: [{ id: w.guild.id, deny: ["ViewChannel"] }, { id: w.roles.zaru.id, allow: ["ViewChannel"] }] });
    const note = "It keeps its own permissions, so more people can see it than its new category; ask me to sync it";
    expect((await w.prepare("edit_channel", edit(w.channels.general, "category", "Area"), w.members.owner)).prepared.warnings).toEqual([`ℹ️ ${note}.`]);
    const ran = await w.run("edit_channel", edit(w.channels.general, "category", "Area"), w.members.owner);
    expect(ran.line).toBe(`✅ done: move ${ch(w.channels.general)} into ${ch(area)}. ${note}`);
    const back = await w.run("edit_channel", edit(w.channels.general, "category", "Main"), w.members.owner);
    expect(back.line).toBe(`✅ done: move ${ch(w.channels.general)} into ${ch(w.channels.category)}`);
  });

  it("the Undo of a rename knows the name the way Discord writes it", async () => {
    w.rest.on("PATCH", /^\/channels\/\d+$/, (call) => {
      const raw = w.home.raw.channels.get(w.channels.general.id)!;
      return Object.assign(raw, call.body, { name: call.body.name.toLowerCase().replaceAll(" ", "-") });
    });
    const ran = await w.run("edit_channel", edit(w.channels.general, "name", "New Room"), w.members.admin);
    expect(w.channels.general.name).toBe("new-room");
    expect(await w.undo(ran, w.members.admin)).toMatchObject({ ok: true });
    expect(w.channels.general.name).toBe("general");
  });

  it("a stage holds more people and less bitrate than a voice room", async () => {
    const stage = w.home.addChannel({ name: "Talks", type: ChannelType.GuildStageVoice });
    expect((await w.run("edit_channel", edit(stage, "user_limit", "500"), w.members.admin)).ok).toBe(true);
    expect((stage as any).userLimit).toBe(500);
    expect(await w.refusalCode("edit_channel", edit(stage, "bitrate_kbps", "96"), w.members.admin)).toBe("invalid");
    expect(await w.refusalCode("edit_channel", edit(w.channels.voice, "user_limit", "500"), w.members.admin)).toBe("invalid");
  });

  it("refuses an archived thread and a full category", async () => {
    Object.assign(w.threads.open, { archived: true });
    expect(await w.refusal("edit_channel", edit(w.threads.open, "slowmode_seconds", "10"), w.members.mod)).toContain("is archived");
    for (let i = 0; i < 49; i++) w.home.addChannel({ name: `room-${i}`, parentId: w.channels.category.id });
    expect(await w.refusalCode("edit_channel", edit(w.channels.log, "category", "Main"), w.members.admin)).toBe("limit");
    expect(await w.refusalCode("create_channel", create({ category: "Main" }), w.members.admin)).toBe("limit");
  });

  it("refuses values Discord wouldn't take, settings the channel hasn't, and no change", async () => {
    const code = (channel: { id: string }, setting: string, value: string) => w.refusalCode("edit_channel", edit(channel, setting, value), w.members.admin);
    expect(await code(w.channels.general, "slowmode_seconds", "99999")).toBe("invalid");
    expect(await code(w.channels.general, "user_limit", "5")).toBe("invalid");
    expect(await code(w.channels.voice, "bitrate_kbps", "500")).toBe("invalid");
    expect(await code(w.channels.general, "name", "general")).toBe("invalid");
    expect(await code(w.channels.general, "nsfw", "maybe")).toBe("invalid");
    expect(await code(w.channels.voice, "topic", "x")).toBe("invalid");
  });
});

describe("delete_channel", () => {
  it("waits for a card, then leaves a snapshot with everything but the messages", async () => {
    const room = w.home.addChannel({ name: "old-room", parentId: w.channels.category.id, topic: "bye", slowmode: 30, overwrites: [{ id: w.roles.vip.id, allow: ["SendMessages"], deny: ["AddReactions"] }] });
    (w.settings as any).welcomeChannelId = room.id;
    const step = await w.prepare("delete_channel", { channel: ch(room) }, w.members.admin);
    expect(step.prepared).toMatchObject({ risk: "confirm", effect: { destroys: true }, irreversible: "its messages are gone for good" });
    expect(step.prepared.velocity!.map((v) => v.kind)).toEqual(["channel", "channel_delete"]);
    const ran = await w.approve(step);
    expect(ran).toMatchObject({ ok: true, undoable: true, row: { undo: { tool: "restore_deleted", data: { do: "bring_back", kind: "channel", id: room.id }, fidelity: "partial" } } });
    expect(w.guild.channels.cache.has(room.id)).toBe(false);
    expect(ran.outcome!.snapshot).toMatchObject({
      what: "channel", id: room.id, kind: "text", name: "old-room", topic: "bye", slowmode: 30, nsfw: false, category: w.channels.category.id,
      overwrites: [{ id: w.roles.vip.id, type: "role", allow: bits("SendMessages"), deny: bits("AddReactions") }],
      settings: ["welcomeChannelId"],
    });
    expect(ran.row!.snapshot).toMatchObject({ name: "old-room" });
  });

  it("keeps voice and forum details", async () => {
    const voice = await w.run("delete_channel", { channel: "Lounge" }, w.members.admin);
    expect(voice.outcome!.snapshot).toMatchObject({ kind: "voice", bitrate: 64_000, userLimit: 0, region: null });
    const forum = w.home.addChannel({ name: "ideas", type: ChannelType.GuildForum });
    expect((await w.run("delete_channel", { channel: ch(forum) }, w.members.admin)).outcome!.snapshot).toMatchObject({ kind: "forum", forum: { tags: [], layout: 0 } });
  });

  it("refuses log channels for everyone, the channel asked in, its category, full categories and threads", async () => {
    for (const who of [w.members.admin, w.members.owner]) expect(await w.refusalCode("delete_channel", { channel: ch(w.channels.log) }, who)).toBe("protected");
    expect(await w.refusalCode("delete_channel", { channel: "here" }, w.members.admin)).toBe("protected");
    expect(await w.refusalCode("delete_channel", { channel: "Main" }, w.members.admin)).toBe("protected");
    const full = w.home.addChannel({ name: "Full", type: ChannelType.GuildCategory });
    w.home.addChannel({ name: "inner", parentId: full.id });
    expect(await w.refusalCode("delete_channel", { channel: "Full" }, w.members.admin)).toBe("invalid");
    expect(await w.refusalCode("delete_channel", { channel: ch(w.threads.open) }, w.members.admin)).toBe("unsupported");
    expect(await w.refusalCode("delete_channel", { channel: "" }, w.members.admin)).toBe("invalid");
  });
});

describe("an open ticket", () => {
  const ticket = (open: boolean) => {
    const room = w.home.addChannel({ name: `ticket-${open}` });
    w.tables.add(tickets, { guildId: w.guild.id, channelId: room.id, openerId: w.members.member.id, open });
    return { channel: ch(room) };
  };
  const steps = (input: { channel: string }) => [["delete_channel", input], ["lock_channel", { ...input, locked: true, reason: "" }], ["make_private", { ...input, role: "VIP", private: true }]] as const;

  it("is closed with its own command, not deleted, locked or hidden; a closed one is a channel like any other", async () => {
    const live = ticket(true);
    for (const [tool, input] of steps(live)) {
      expect(await w.refusalCode(tool, input, w.members.owner), tool).toBe("protected");
      expect(await w.refusal(tool, input, w.members.owner), tool).toContain("close it with /ticket close first");
    }
    const done = ticket(false);
    for (const [tool, input] of steps(done)) expect((await w.prepare(tool, input, w.members.owner)).prepared.targets[0]!.id, tool).toBe(done.channel.slice(2, -1));
    expect((await w.run("delete_channel", done, w.members.admin)).ok).toBe(true);
  });
});

describe("clone_channel", () => {
  it("names the permissions Discord wouldn't let ZARU copy, before it tries", async () => {
    const copy = { channel: ch(w.channels.staff), name: "staff-2" };
    w.home.setOverwrites(w.channels.staff.id, [{ id: w.roles.vip.id, allow: ["UseExternalApps"], deny: ["SendMessages"] }]);
    expect(await w.refusalCode("clone_channel", copy, w.members.admin)).toBe("bot_permission");
    expect(await w.refusal("clone_channel", copy, w.members.admin)).toMatch(/its permissions set Use External Apps, and ZARU's role needs that/);
    w.home.setOverwrites(w.channels.staff.id, [{ id: w.roles.vip.id, allow: ["ManageRoles"] }]);
    expect(await w.refusal("clone_channel", copy, w.members.admin)).toContain("takes Administrator");
    // what the role has is copied, also without Manage Permissions
    w.home.setPerms(w.roles.zaru.id, ZARU_PERMS.filter((key) => key !== "ManageRoles"));
    w.home.setOverwrites(w.channels.staff.id, [{ id: w.roles.vip.id, allow: ["SendMessages"], deny: ["AttachFiles"] }]);
    expect((await w.run("clone_channel", copy, w.members.admin)).ok).toBe(true);
    expect(overwrite(named("staff-2").id, w.roles.vip.id)).toEqual([bits("SendMessages"), bits("AttachFiles")]);
  });

  it("copies at once and can delete the copy again", async () => {
    const ran = await w.run("clone_channel", { channel: ch(w.channels.staff), name: "staff-2" }, w.members.admin);
    const copy = named("staff-2");
    expect(ran.outcome!.created).toEqual([{ kind: "channel", name: "staff-2", id: copy.id }]);
    expect(overwrite(copy.id, w.guild.id)).toEqual(overwrite(w.channels.staff.id, w.guild.id));
    expect(await w.undo(ran, w.members.admin)).toMatchObject({ ok: true, risk: "low" });
    expect(w.guild.channels.cache.has(copy.id)).toBe(false);
  });
});

describe("create_thread", () => {
  const thread = (over: Record<string, unknown> = {}) => ({ channel: "here", name: "Bug reports", first_message: "", ...over });
  beforeEach(() => w.home.setPerms(w.guild.id, ["ViewChannel", "SendMessages", "ReadMessageHistory", "CreatePublicThreads", "SendMessagesInThreads"]));

  it("starts a thread with a first message that pings nobody; the Undo deletes it while nobody posted", async () => {
    const step = await w.prepare("create_thread", thread({ first_message: "Post bugs here" }), w.members.mod);
    expect(step.prepared).toMatchObject({ risk: "low", velocity: [{ kind: "thread", established: 1, fresh: 0 }], text: "Post bugs here", creates: [{ kind: "thread", name: "Bug reports" }] });
    const ran = await w.run("create_thread", thread({ first_message: "Post bugs here" }), w.members.mod);
    const id = ran.outcome!.created![0]!.id;
    expect(w.discord.postsIn(id)).toMatchObject([{ content: "Post bugs here", allowed_mentions: { parse: [] } }]);
    expect(await w.undo(ran, w.members.mod)).toMatchObject({ ok: true, risk: "low" });
    expect(w.guild.channels.cache.has(id)).toBe(false);
  });

  it("many in a row leave room for a lock and a new channel", async () => {
    const lots = [];
    for (let i = 0; i < 6; i++) lots.push(await w.run("create_thread", thread({ name: `Report ${i}` }), w.members.admin));
    expect(lots.map((ran) => ran.ok)).toEqual(Array(6).fill(true));
    for (const ran of lots) expect((await w.undo(ran, w.members.admin)).ok).toBe(true);
    expect((await w.run("lock_channel", { channel: "here", locked: true, reason: "" }, w.members.admin)).ok).toBe(true);
    expect((await w.run("create_channel", create(), w.members.admin)).ok).toBe(true);
  });

  it("stops at 30 threads an hour for one person", async () => {
    for (let i = 0; i < 30; i++) expect((await w.run("create_thread", thread({ name: `Report ${i}` }), w.members.mod)).ok).toBe(true);
    const over = await w.run("create_thread", thread(), w.members.mod);
    expect(over.ok).toBe(false);
    expect(over.line).toContain("hourly limit for threads");
  });

  it("the Undo leaves a thread people posted in", async () => {
    const ran = await w.run("create_thread", thread(), w.members.mod);
    w.message(ran.outcome!.created![0]!.id, { authorId: w.members.member.id, content: "me first" });
    expect(await w.undoRefusal(ran, w.members.mod)).toContain("people have posted");
  });

  it("the Undo leaves a thread where ZARU posted a lot after someone did", async () => {
    const ran = await w.run("create_thread", thread(), w.members.mod);
    const id = ran.outcome!.created![0]!.id;
    w.message(id, { authorId: w.members.member.id, content: "me first" });
    for (let i = 0; i < 60; i++) w.message(id, { authorId: w.me.id, content: "update" });
    expect(await w.undoRefusal(ran, w.members.mod)).toContain("people have posted");
  });

  it("says when the first message couldn't be sent", async () => {
    w.rest.fail("POST", /\/messages$/, 50013);
    expect((await w.run("create_thread", thread({ first_message: "x" }), w.members.mod)).line).toContain("couldn't post the first message");
  });

  it("needs a text channel and the right to start threads there", async () => {
    expect(await w.refusalCode("create_thread", thread({ channel: "Lounge" }), w.members.mod)).toMatch(/not_found|unsupported|invalid/);
    w.home.setOverwrites(w.channels.general.id, [{ id: w.roles.mod.id, deny: ["CreatePublicThreads"] }]);
    expect(await w.refusalCode("create_thread", thread(), w.members.mod)).toBe("asker_permission");
  });
});
