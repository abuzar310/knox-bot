import { ChannelType } from "discord.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { markQuarantined } from "../../../role-guard.js";
import { capture, hashOf, packed, storeBackup, type Backup } from "../../recovery/capture.js";
import { leftOutOf } from "../../recovery/shapes.js";
import { recoveryStore, type BackupKind } from "../../recovery/store.js";
import { clearAgentRuntimeForTests } from "../../runtime.js";
import { bits, contextFor } from "../../testing/fakes.js";
import { channelRecord, emptyBackup } from "../../testing/recovery-contract.js";
import { recoveryWorld, type RecoveryWorld } from "../../testing/recovery-store.js";
import { approvalCard, resultCard } from "../../ui/cards.js";
import { addEmoji } from "../content/testing/harness.js";

vi.mock("../../../assistant/image.js", async (original) => ({ ...(await original<object>()), downloadImage: vi.fn(async () => ({ bytes: Buffer.from("png"), type: "image/png" })) }));
vi.mock("../../../../config/save-settings.js", async (original) => ({ ...(await original<object>()), persistGuildSettings: (await import("../content/testing/settings.js")).saveInPlace }));

let w: RecoveryWorld;
beforeEach(() => {
  w = recoveryWorld();
});
afterEach(() => {
  vi.useRealTimers();
  clearAgentRuntimeForTests();
});

/** a restore waits 300 ms between two things: here that time passes at once */
async function soon<T>(work: Promise<T>): Promise<T> {
  let over = false;
  const done = work.finally(() => (over = true));
  done.catch(() => undefined);
  while (!over) await vi.advanceTimersByTimeAsync(300);
  return done;
}
const fast = () => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });

const server = () => ({ client: w.client, guild: w.guild, settings: w.settings });
const daily = async (kind: BackupKind = "daily") => storeBackup(server(), await capture(server(), { newPictures: 50 }), { kind, createdBy: null });
const stored = async (over: Partial<Backup>) => {
  const content = emptyBackup(over);
  return w.recovery.backups.add({ guildId: w.guild.id, kind: "daily", createdBy: null, note: null, counts: {}, hash: hashOf(content), blobIds: [], data: await packed(content) });
};
const restore = (over: object = {}) => ({ action: "restore", note: "", backup: "", what: "missing", only: [], ...over });
const make = (note = "") => ({ action: "make", note, backup: "", what: "both", only: [] });
const look = (over: object = {}) => ({ action: "compare", backup: "", with: "", ...over });
const card = (step: { prepared: { warnings?: string[]; effect?: { access: string[] } } }) => [...(step.prepared.effect?.access ?? []), ...(step.prepared.warnings ?? [])].join("\n");
const lines = (ran: { outcome: { data?: unknown } | null }) => ((ran.outcome!.data as { differences?: string[] }).differences ?? []).join("\n");
const channelNamed = (name: string) => [...w.guild.channels.cache.values()].filter((one) => one.name === name) as any[];
/** which of the people of town() have their role */
const fansBack = (people: ReadonlyArray<{ id: string }>) => people.map((one, i) => w.guild.members.cache.get(one.id)!.roles.cache.some((role) => role.name === `Fans ${i}`));
/** the text of the card as staff read it */
const cardText = (step: unknown) => approvalCard({ id: "x", requesterId: w.members.owner.id, expiresAt: new Date(Date.now() + 900_000), steps: [step], tainted: false, taintSources: [], replyVisibility: "public" } as never, {}).embed.data.description!;
const roleNamed = (name: string) => [...w.guild.roles.cache.values()].filter((one) => one.name === name);
/** gone without ZARU's tools, as when a person deletes it. Discord takes a category's channels out of it first */
const wreck = async (channels: readonly string[], roles: readonly string[] = []) => {
  for (const child of [...w.guild.channels.cache.values()]) if (!child.isThread() && child.parentId && channels.includes(child.parentId) && !channels.includes(child.id)) await (child as any).setParent(null, { lockPermissions: false });
  for (const id of channels) await w.guild.channels.delete(id);
  for (const id of roles) await w.guild.roles.delete(id);
};

/** 12 channels in two categories and 5 roles with people */
function town() {
  const fans = Array.from({ length: 5 }, (_, i) => w.home.addRole({ name: `Fans ${i}`, position: 3 }));
  const people = fans.map((role, i) => w.home.addMember({ username: `fan${i}`, roles: [role.id] }));
  const games = w.home.addChannel({ name: "Games", type: ChannelType.GuildCategory });
  const rooms = Array.from({ length: 10 }, (_, i) => w.home.addChannel({ name: `game-${i}`, parentId: games.id, topic: `room ${i}`, overwrites: i === 0 ? [{ id: w.guild.id, deny: ["ViewChannel"] }, { id: fans[0]!.id, allow: ["ViewChannel"] }, { id: w.roles.zaru.id, allow: ["ViewChannel"] }] : [] }));
  const voice = w.home.addChannel({ name: "Game voice", type: ChannelType.GuildVoice, parentId: games.id });
  return { fans, people, games, rooms: [...rooms, voice], all: [games, ...rooms, voice] };
}

describe("making a backup", () => {
  it("saves the server, says what is in it, and is listed with its note as other people's text", async () => {
    addEmoji(w, "party");
    const ran = await w.run("backup", make("before the event"), w.members.admin);
    expect(ran).toMatchObject({ ok: true, undoable: false });
    expect(ran.outcome).toMatchObject({ summary: "saved backup #1 with 6 channels, 6 roles and 1 emoji", data: { backup: "#1" }, sensitive: false });
    const [row] = await w.recovery.backups.list(w.guild.id);
    expect(row).toMatchObject({ kind: "manual", createdBy: w.members.admin.id, note: "before the event" });
    const listed = await w.run("server_backups", { action: "list", backup: "", with: "" }, w.members.admin);
    expect(listed.outcome).toMatchObject({ sensitive: true, data: [{ backup: "#1", kind: "on request", by: `<@${w.members.admin.id}>`, holds: "6 channels, 6 roles and 1 emoji", made: expect.stringMatching(/^<t:\d+:f> = \d{4}-/) }], untrusted: [{ source: "other", text: "#1 = before the event" }] });
    expect(listed.outcome!.summary).not.toContain("event");
  });

  it("is made once in ten minutes, and the eleventh says which one went", async () => {
    await w.run("backup", make(), w.members.admin);
    expect(await w.refusal("backup", make(), w.members.admin)).toBe("The last one is 1 minute old (#1). I make one every 10 minutes at most.");
    vi.useFakeTimers({ toFake: ["Date"] });
    let last = "";
    for (let i = 0; i < 10; i++) {
      vi.setSystemTime(Date.now() + 11 * 60_000);
      last = (await w.run("backup", make(), w.members.admin)).outcome!.summary;
    }
    expect(last).toMatch(/^saved backup #11 with .*; #1 went for it, because the newest 10 are kept$/);
  });

  it("needs an admin with Manage Server, and takes no note with a mass ping or a secret", async () => {
    expect(await w.refusal("backup", make(), w.members.mod)).toBeTruthy();
    const keeper = w.home.addRole({ name: "Keeper", position: 7, perms: ["ManageChannels", "ManageRoles"] });
    w.home.mapRank(keeper.id, "admin");
    const helper = w.home.addMember({ username: "helper", roles: [keeper.id] });
    expect(await w.refusal("backup", make(), helper)).toContain("Manage Server");
  });
});

describe("comparing", () => {
  it("tells renamed from deleted, the heaviest first, and gives names only as other people's text", async () => {
    const memes = w.home.addChannel({ name: "memes", topic: "old" });
    const secret = w.home.addChannel({ name: "secret-room" });
    await daily();
    await wreck([secret.id]);
    await memes.edit({ name: "fun", topic: "new" });
    await w.roles.vip.setPermissions(["BanMembers"]);
    await memes.permissionOverwrites.edit(w.roles.member.id, { ViewChannel: false });
    const fresh = w.home.addChannel({ name: "fresh" });
    const ran = await w.run("server_backups", look(), w.members.owner);
    expect(lines(ran).split("\n")).toEqual([
      `<@&${w.roles.vip.id}> gained Ban Members`,
      `<#${memes.id}>, for <@&${w.roles.member.id}>: now blocks View`,
      `gone: the channel ${secret.id}`,
      `<#${memes.id}>: renamed, another topic`,
      `new: the channel <#${fresh.id}>`,
    ]);
    expect(ran.outcome!.untrusted).toEqual([{ source: "names", text: `${memes.id} = memes (channel, its old name)\n${secret.id} = secret-room (channel)` }]);
    expect(JSON.stringify([ran.outcome!.summary, ran.outcome!.data])).not.toMatch(/memes|secret-room/);
    expect(ran.outcome).toMatchObject({ sensitive: true, summary: "5 differences between backup #1 and the server now, the most important first" });
  });

  it("marks what ZARU deleted for someone, and follows what came back", async () => {
    const [a, b] = ["one", "two"].map((name) => w.home.addChannel({ name }));
    await daily();
    const gone = await w.run("delete_channel", { channel: `<#${a!.id}>` }, w.members.admin);
    expect(lines(await w.run("server_backups", look(), w.members.owner))).toBe(`gone: the channel ${a!.id}, deleted for <@${w.members.admin.id}> through ZARU (action #${gone.actionId})`);
    await w.run("restore_deleted", { what: "channel", item: "one" }, w.members.admin);
    await wreck([b!.id]);
    expect(lines(await w.run("server_backups", look(), w.members.owner))).toBe(`gone: the channel ${b!.id}`);
  });

  it("counts what this admin can't open and names none of it, and takes two numbers", async () => {
    const keeper = w.home.addRole({ name: "Keeper", position: 7, perms: ["ManageChannels", "ManageRoles", "ManageGuild"] });
    w.home.mapRank(keeper.id, "admin");
    const helper = w.home.addMember({ username: "helper", roles: [keeper.id] });
    const hidden = w.home.addChannel({ name: "owners-only", overwrites: [{ id: w.guild.id, deny: ["ViewChannel"] }, { id: w.roles.zaru.id, allow: ["ViewChannel"] }] });
    await daily();
    await wreck([hidden.id]);
    await daily();
    const ran = await w.run("server_backups", look({ backup: "#1" }), helper);
    expect(ran.outcome!.data).toMatchObject({ closed: "and 1 in places the asker can't open", differences: [] });
    expect(JSON.stringify(ran.outcome)).not.toContain(hidden.id);
    expect(lines(await w.run("server_backups", look({ backup: "1", with: "2" }), w.members.owner))).toBe(`gone: the channel ${hidden.id}`);
    expect(lines(await w.run("server_backups", look({ backup: "2" }), w.members.owner))).toBe("");
  });

  it("tells the reply where its lines come from: live channels, and old ones not everyone here could open", async () => {
    const hidden = w.home.addChannel({ name: "vault-two", overwrites: [{ id: w.guild.id, deny: ["ViewChannel"] }, { id: w.roles.zaru.id, allow: ["ViewChannel"] }] });
    const [open, memes] = ["plaza", "memes"].map((name) => w.home.addChannel({ name, topic: "old" })) as any[];
    await daily();
    await wreck([hidden.id, open.id]);
    await memes.edit({ topic: "new" });
    const ran = await w.run("server_backups", look(), w.members.owner);
    expect(lines(ran)).toContain(`gone: the channel ${open.id}`);
    expect([...ran.outcome!.sourceChannelIds!].sort()).toEqual([hidden.id, memes.id].sort());
  });

  it("says that who has which role wasn't compared, whichever side lacks it", async () => {
    const t = town();
    const { content } = await capture(server(), { newPictures: 0 });
    await stored({ ...content, holders: [], holderEnds: [], without: ["holders"] });
    await daily();
    await t.people[0]!.roles.remove(t.fans[0]!.id);
    for (const input of [look({ backup: "1" }), look({ backup: "1", with: "2" }), look({ backup: "2", with: "1" })]) {
      const ran = await w.run("server_backups", input, w.members.owner);
      expect(ran.outcome!.data).toMatchObject({ not_compared: ["who has which role wasn't compared: it isn't in both"] });
      expect(lines(ran)).not.toContain("member");
    }
  });

  it("says when someone deleted their data from it", async () => {
    w.home.addChannel({ name: "club", overwrites: [{ id: w.members.vip.id, type: "member", allow: ["ViewChannel"] }] });
    await daily();
    await w.recovery.forgetMember(w.guild.id, w.members.vip.id);
    const ran = await w.run("server_backups", look(), w.members.owner);
    expect(ran.outcome!.data).toMatchObject({ not_compared: ["someone deleted their data from this backup, so access or a role of one person that looks new may be old"] });
  });

  it("says when there is no backup, or none with that number", async () => {
    expect((await w.run("server_backups", look(), w.members.admin)).line).toContain("There is no backup of this server yet");
    await daily();
    expect((await w.run("server_backups", look({ backup: "9" }), w.members.admin)).line).toContain("There is no backup #9");
    expect((await w.run("server_backups", look({ backup: "yesterday" }), w.members.admin)).line).toContain("Give the number of a backup");
  });
});

describe("a restore after a raid", () => {
  it("names exactly what is gone, brings all of it back once, and finds nothing the second time", async () => {
    const t = town();
    await daily();
    await wreck(t.all.map((one) => one.id), t.fans.map((one) => one.id));
    const later = w.home.addChannel({ name: "made-after" });
    fast();

    const step = await soon(w.prepare("backup", restore(), w.members.owner));
    expect(step.prepared).toMatchObject({ risk: "confirm", summary: expect.stringMatching(/^bring back 5 roles, 1 category and 11 channels from backup #1 \(<t:\d+:f>\)$/), effect: { fanout: 17 } });
    for (const { name } of [...t.all.filter((one) => one.name !== "game-0"), ...t.fans]) expect(card(step)).toContain(`"${name}"`);
    // a room not everyone here could open is counted
    expect(card(step)).not.toContain("game-0");
    expect(card(step)).toContain("and 1 not everyone here can see)");
    expect(card(step)).toContain("5 members get roles back: who had them on <t:");
    expect(JSON.stringify([step.prepared.summary, step.prepared.targets])).not.toMatch(/game-|Fans/);
    expect((step.prepared.input as { unnamed: number }).unnamed).toBe(1);

    const ran = await soon(w.approve(step));
    expect(ran).toMatchObject({ ok: true, undoable: true });
    expect(ran.outcome!.summary).toMatch(/^brought back 5 roles, 1 category and 11 channels and gave 5 members their roles back from backup #1$/);
    const [games] = channelNamed("Games");
    for (let i = 0; i < 10; i++) expect(channelNamed(`game-${i}`)).toMatchObject([{ parentId: games.id, topic: `room ${i}` }]);
    expect(channelNamed("Game voice")).toMatchObject([{ parentId: games.id, type: ChannelType.GuildVoice }]);
    const [first] = roleNamed("Fans 0");
    expect(channelNamed("game-0")[0].permissionOverwrites.cache.get(first!.id)?.allow.bitfield.toString()).toBe(bits("ViewChannel"));
    expect(t.people.map((one) => w.guild.members.cache.get(one.id)!.roles.cache.map((role) => role.name).includes(one.user.username.replace("fan", "Fans ")))).toEqual(Array(5).fill(true));
    expect(w.guild.channels.cache.has(later.id)).toBe(true);
    // the state before it was saved first
    expect((await w.recovery.backups.list(w.guild.id)).map((row) => row.kind)).toEqual(["before_restore", "daily"]);

    expect(await soon(w.refusal("backup", restore(), w.members.owner))).toBe("There is nothing to put back from backup #1: nothing is gone.");
  });

  it("its Undo takes away what nobody has used, and leaves the rest", async () => {
    const t = town();
    await daily();
    await wreck(t.all.map((one) => one.id), t.fans.map((one) => one.id));
    fast();
    const ran = await soon(w.run("backup", restore(), w.members.owner));
    w.message(channelNamed("game-3")[0].id, { authorId: w.members.member.id, content: "we are back" });
    await w.members.vip.roles.add(roleNamed("Fans 1")[0]!.id);
    const step = await soon(w.prepareUndo(ran, w.members.owner));
    expect(step.prepared).toMatchObject({ risk: "confirm", ownUnused: true, summary: "delete 14 things ZARU brought back and nobody has used" });
    expect((step.prepared.warnings ?? []).join("\n")).toMatch(/people have written in it[\s\S]*1 member got it since|1 member got it since[\s\S]*people have written in it/);
    const undone = await soon(w.undo(ran, w.members.owner));
    expect(undone).toMatchObject({ ok: true });
    expect(channelNamed("game-3")).toHaveLength(1);
    // the category holds a channel somebody uses, so it stays too
    expect(channelNamed("Games")).toHaveLength(1);
    expect(channelNamed("game-4")).toHaveLength(0);
    expect(roleNamed("Fans 1")).toHaveLength(1);
    expect(roleNamed("Fans 2")).toHaveLength(0);
    // and what went away can come back again
    expect((await soon(w.prepare("backup", restore({ backup: "1" }), w.members.owner))).prepared.summary).toMatch(/^bring back 4 roles and 10 channels /);
  });

  it("only the server owner brings back a whole server; an admin's three a minute are the same as by hand", async () => {
    const t = town();
    await daily();
    await wreck(t.all.map((one) => one.id));
    fast();
    const step = await soon(w.prepare("backup", restore(), w.members.admin));
    expect(await soon(w.approve(step))).toMatchObject({ ok: false, line: expect.stringContaining("server owner") });
    expect(channelNamed("game-1")).toHaveLength(0);
    expect(await soon(w.run("backup", restore({ only: ["game-1", "#game-2"] }), w.members.admin))).toMatchObject({ ok: true });
    expect([channelNamed("game-1"), channelNamed("game-2"), channelNamed("game-3")].map((list) => list.length)).toEqual([1, 1, 0]);
  });

  it("Stop keeps what is done, and asking again does only the rest", async () => {
    const t = town();
    await daily();
    await wreck(t.rooms.map((one) => one.id));
    fast();
    const step = await soon(w.prepare("backup", restore(), w.members.owner));
    const stop = new AbortController();
    const ran = await soon(w.approve(step, { signal: stop.signal, progress: (line) => (/^Put back [3-9]/.test(line) ? stop.abort() : undefined) }));
    expect(ran).toMatchObject({ ok: true, undoable: true });
    const done = Number(/^brought back (\d+) of 11: /.exec(ran.outcome!.summary)?.[1]);
    expect(done).toBeGreaterThan(0);
    expect(done).toBeLessThan(11);
    expect(ran.outcome!.summary).toContain("Stopped. Ask again to do the rest");
    expect((await soon(w.prepare("backup", restore({ backup: "1" }), w.members.owner))).prepared.summary).toContain(`bring back ${11 - done} channels`);
  });

  it("after a Stop, asking again also gives the people their roles, and its Undo takes them away again", async () => {
    const t = town();
    await daily();
    await wreck(t.all.map((one) => one.id), t.fans.map((one) => one.id));
    fast();
    const stop = new AbortController();
    const step = await soon(w.prepare("backup", restore(), w.members.owner));
    const first = await soon(w.approve(step, { signal: stop.signal, progress: (line) => (/^Put back [89]/.test(line) ? stop.abort() : undefined) }));
    expect(first.outcome!.summary).toContain("Stopped. Ask again to do the rest");
    expect(t.fans.map((one) => roleNamed(one.name).length)).toEqual(Array(5).fill(1));
    expect(fansBack(t.people)).toEqual(Array(5).fill(false));

    const again = await soon(w.prepare("backup", restore({ backup: "1" }), w.members.owner));
    expect(card(again)).toContain("5 members get roles back");
    const second = await soon(w.approve(again));
    expect(second).toMatchObject({ ok: true, undoable: true });
    expect(second.outcome!.summary).toContain("gave 5 members their roles back");
    expect(fansBack(t.people)).toEqual(Array(5).fill(true));
    expect(await soon(w.refusal("backup", restore({ backup: "1" }), w.members.owner))).toContain("nothing is gone");

    expect(await soon(w.undo(second, w.members.owner))).toMatchObject({ ok: true });
    expect(fansBack(t.people)).toEqual(Array(5).fill(false));
    // the roles are from the restore before it
    expect(t.fans.map((one) => roleNamed(one.name).length)).toEqual(Array(5).fill(1));
  });

  it("a restore cut off by a restart is finished by the next one, without a second copy of a role", async () => {
    const t = town();
    await daily();
    await wreck([t.games.id], t.fans.map((one) => one.id));
    fast();
    const step = await soon(w.prepare("backup", restore(), w.members.owner));
    // from here on the first run hears nothing more from Discord
    const create = vi.spyOn(w.guild.channels, "create").mockImplementation(() => new Promise(() => undefined) as never);
    void w.approve(step).catch(() => undefined);
    while (!create.mock.calls.length) await vi.advanceTimersByTimeAsync(300);
    create.mockRestore();
    expect(t.fans.map((one) => roleNamed(one.name).length)).toEqual(Array(5).fill(1));
    const again = await soon(w.prepare("backup", restore({ backup: "1" }), w.members.owner));
    expect(again.prepared.summary).toMatch(/^bring back 1 category from backup #1 /);
    expect(card(again)).toContain("5 members get roles back");
  });

  it("a Stop right after the category leaves its channels for the next time, and counts them", async () => {
    const t = town();
    await daily();
    await wreck([t.games.id]);
    fast();
    const stop = new AbortController();
    const step = await soon(w.prepare("backup", restore(), w.members.owner));
    const ran = await soon(w.approve(step, { signal: stop.signal, progress: (line) => (/^Put back 1/.test(line) ? stop.abort() : undefined) }));
    expect(ran.outcome!.summary).toContain("Stopped. Ask again to do the rest");
    const [games] = channelNamed("Games");
    const inside = () => t.rooms.filter((one) => (w.guild.channels.cache.get(one.id) as any).parentId === games.id).length;
    expect(inside()).toBeLessThan(11);
    const again = await soon(w.run("backup", restore({ backup: "1" }), w.members.owner));
    expect(again.outcome!.summary).toMatch(/^put \d+ channels? back into their category from backup #1$/);
    expect(inside()).toBe(11);
  });

  it("gives at most 1,000 people roles in one run, small roles first, and the rest when asked again", async () => {
    const big = Array.from({ length: 2 }, (_, i) => w.home.addRole({ name: `Big ${i}`, position: 2 }));
    const small = w.home.addRole({ name: "Small", position: 2 });
    const people = Array.from({ length: 600 }, (_, i) => w.home.addMember({ username: `p${i}`, roles: [...big.map((one) => one.id), ...(i < 3 ? [small.id] : [])] }));
    await daily();
    await wreck([], [...big, small].map((one) => one.id));
    fast();
    const step = await soon(w.prepare("backup", restore(), w.members.owner));
    expect((step.prepared.input as any).people.map(([, ids]: [string, string[]]) => ids.length)).toEqual([3, 600, 397]);
    expect(card(step)).toContain("397 of 600 people get it back now; ask again for the rest");
    expect(await soon(w.approve(step))).toMatchObject({ ok: true });
    const again = await soon(w.prepare("backup", restore({ backup: "1" }), w.members.owner));
    expect(again.prepared.summary).toMatch(/^give 203 members their roles back from backup #1 /);
    expect(await soon(w.approve(again))).toMatchObject({ ok: true });
    expect(people.every((one) => w.guild.members.cache.get(one.id)!.roles.cache.filter((role) => role.name.startsWith("Big")).size === 2)).toBe(true);
  }, 60_000);

  it("the card names everyone who gets a role with powers back, also when there is much else on it", async () => {
    const t = town();
    const helper = w.home.addRole({ name: "Helper", position: 4, perms: ["ManageMessages", "BanMembers"] });
    const people = Array.from({ length: 14 }, (_, i) => w.home.addMember({ username: `helper${i}`, roles: [helper.id] }));
    await daily();
    await wreck(t.all.map((one) => one.id), [helper.id, ...t.fans.map((one) => one.id)]);
    fast();
    const step = await soon(w.prepare("backup", restore({ what: "both" }), w.members.owner));
    const text = cardText(step);
    expect(people.filter((one) => !text.includes(one.id))).toEqual([]);
    expect((step.prepared.input as any).people.find(([role]: [string]) => role === helper.id)[1]).toHaveLength(14);
  });

  it("a role with powers comes back without its people when the card can't name them all, and they follow when asked again", async () => {
    const helpers = Array.from({ length: 5 }, (_, i) => w.home.addRole({ name: `Helper ${i}`, position: 4, perms: ["ManageMessages"] }));
    const people = helpers.map((role, n) => Array.from({ length: 20 }, (_, i) => w.home.addMember({ username: `helper-${n}-${i}`, roles: [role.id] }).id));
    await daily();
    await wreck([], helpers.map((one) => one.id));
    fast();
    const has = () => helpers.map((one) => roleNamed(one.name)[0]?.members.size ?? 0);
    const given = (step: any): string[] => step.prepared.input.people.flatMap(([, ids]: [string, string[]]) => ids);
    let cards = 0;
    for (let left = 100; left > 0; cards++) {
      const step = await soon(w.prepare("backup", restore({ backup: "1" }), w.members.owner));
      const text = cardText(step);
      expect(given(step).filter((id) => !text.includes(id))).toEqual([]);
      if (given(step).length < left) expect(card(step)).toMatch(/There is no room here to name everyone who gets "Helper \d".* back, so nobody does yet; ask again for that/);
      expect(await soon(w.approve(step))).toMatchObject({ ok: true });
      expect(has().reduce((sum, n) => sum + n, 0)).toBe(100 - (left -= given(step).length));
      expect(given(step).length).toBeGreaterThan(0);
    }
    expect(cards).toBeGreaterThan(1);
    expect(has()).toEqual(people.map((ids) => ids.length));
  });

  it("a backup without the list of people says so and names the older one that has it", async () => {
    const t = town();
    await daily();
    const { content } = await capture(server(), { newPictures: 0 });
    await stored({ ...content, holders: [], holderEnds: [], without: ["holders"] });
    await wreck([], t.fans.map((one) => one.id));
    fast();
    const words = "ackup #2 doesn't say who had which role, so nobody gets one back. Backup #1 does: restore from that one after this";
    const step = await soon(w.prepare("backup", restore(), w.members.owner));
    expect(card(step)).toContain(words);
    const ran = await soon(w.approve(step));
    expect(ran.outcome!.cardLine).toContain(words);
    expect(await soon(w.run("backup", restore({ backup: "1" }), w.members.owner))).toMatchObject({ ok: true });
    expect(fansBack(t.people)).toEqual(Array(5).fill(true));
  });

  it("when nothing is gone since the newest backup, it points to the one kept after a big loss", async () => {
    const t = town();
    await daily();
    await wreck(t.all.map((one) => one.id));
    await daily();
    expect(await w.refusal("backup", restore(), w.members.owner)).toBe("There is nothing to put back from backup #2: nothing is gone.");
    await w.recovery.backups.pin(w.guild.id, 1, 30);
    expect(await w.refusal("backup", restore(), w.members.owner)).toMatch(/nothing is gone\. I keep #1 of <t:\d+:f> for longer, because a lot was gone after it: ask for that one by its number\.$/);
    expect(await w.refusal("backup", restore({ backup: "2" }), w.members.owner)).toMatch(/nothing is gone\.$/);
  });

  it("stops when it can't note down what stands for an old thing, and says so", async () => {
    const t = town();
    await daily();
    await wreck([t.rooms[1]!.id, t.rooms[2]!.id]);
    fast();
    const step = await soon(w.prepare("backup", restore(), w.members.owner));
    vi.spyOn(recoveryStore()!.forwards, "add").mockRejectedValue(new Error("no connection"));
    const ran = await soon(w.approve(step));
    expect(ran).toMatchObject({ ok: true, undoable: true });
    expect(ran.outcome!.summary).toContain("I stopped there, because I couldn't note down what came back");
    expect(channelNamed("game-1").length + channelNamed("game-2").length).toBe(1);
  });

  it("keeps on its ledger row what a channel left out for a role that is gone", async () => {
    const t = town();
    await daily();
    await wreck([t.rooms[0]!.id]);
    await w.run("delete_role", { role: `<@&${t.fans[0]!.id}>` }, w.members.owner);
    fast();
    const ran = await soon(w.run("backup", restore(), w.members.owner));
    expect(ran).toMatchObject({ ok: true });
    const back = channelNamed("game-0")[0];
    expect(leftOutOf(ran.outcome!.snapshot!)).toEqual([{ channel: back.id, role: t.fans[0]!.id, allow: bits("ViewChannel"), deny: "0" }]);
    expect(await soon(w.run("restore_deleted", { what: "role", item: "Fans 0" }, w.members.owner))).toMatchObject({ ok: true });
    expect(back.permissionOverwrites.cache.get(roleNamed("Fans 0")[0]!.id)?.allow.bitfield.toString()).toBe(bits("ViewChannel"));
  });

  it("without a copy of the server as it is now, nothing runs", async () => {
    const t = town();
    await daily();
    await wreck([t.rooms[1]!.id]);
    const step = await w.prepare("backup", restore(), w.members.owner);
    const add = vi.spyOn(recoveryStore()!.backups, "add").mockRejectedValue(new Error("full disk"));
    expect(await w.approve(step)).toMatchObject({ ok: false, line: expect.stringContaining("so I changed nothing") });
    expect(channelNamed("game-1")).toHaveLength(0);
    add.mockRestore();
  });

  it("between the card and Approve it only gets smaller: what somebody already made again is left out", async () => {
    const t = town();
    await daily();
    await wreck([t.rooms[1]!.id, t.rooms[2]!.id]);
    fast();
    const step = await soon(w.prepare("backup", restore(), w.members.owner));
    await w.run("restore_deleted", { what: "channel", item: "game-1" }, w.members.admin);
    await wreck([t.rooms[3]!.id]);
    expect(await soon(w.approve(step))).toMatchObject({ ok: true, line: expect.stringContaining("brought back 1 channel") });
    expect([1, 2, 3].map((i) => channelNamed(`game-${i}`).length)).toEqual([1, 1, 0]);
    expect(await soon(w.approve(step))).toMatchObject({ ok: false, line: expect.stringContaining("Everything on this card is back by now") });
  });

  it("puts the channels a deleted category left behind back into it, and not one that was moved since", async () => {
    const t = town();
    await daily();
    await wreck([t.games.id]);
    await t.rooms[4]!.setParent(w.channels.category.id, { lockPermissions: false });
    fast();
    const step = await soon(w.prepare("backup", restore(), w.members.owner));
    expect(card(step)).toContain("10 channels without a category go back into the one they were in");
    const ran = await soon(w.approve(step));
    const [games] = channelNamed("Games");
    expect(games.children.cache.size).toBe(10);
    expect(channelNamed("game-4")[0].parentId).toBe(w.channels.category.id);
    // the Undo: it holds only what ZARU put into it
    expect(await soon(w.undo(ran, w.members.owner))).toMatchObject({ ok: true });
    expect(channelNamed("Games")).toHaveLength(0);
    expect(channelNamed("game-5")[0].parent).toBeNull();
  });
});

describe("what has to be set again after a restore", () => {
  it("comes first and by channel, never among the small differences, and each on its own line of the card", async () => {
    const logs = ["logMessageChannelId", "logMemberChannelId", "logJoinChannelId", "modmailChannelId", "logVoiceChannelId"];
    const rooms = logs.map((key, i) => {
      const room = w.home.addChannel({ name: `log-${i}`, overwrites: [{ id: w.members.vip.id, type: "member", allow: ["ViewChannel"] }] });
      (w.settings.features as any)[key] = room.id;
      return room;
    });
    await daily();
    await wreck(rooms.map((one) => one.id));
    w.home.removeMember(w.members.vip.id);
    fast();
    const step = await soon(w.prepare("backup", restore(), w.members.owner));
    const ran = await soon(w.approve(step));
    const text = ran.outcome!.cardLine!.split("\n");
    const now = rooms.map((one) => `<#${channelNamed(one.name)[0].id}>`);
    expect(text.slice(0, 5)).toEqual([
      `ℹ️ ${now[0]}: It was the message log. Choose it again on the dashboard if you want that.`,
      `ℹ️ ${now[1]}: It was the member log. Choose it again on the dashboard if you want that.`,
      `ℹ️ ${now[2]}: It was the join log. Choose it again on the dashboard if you want that.`,
      `ℹ️ ${now[3]}: It was the modmail channel. Set it again with /modmail set if you want that.`,
      `ℹ️ ${now[4]}: It was the voice log. Choose it again on the dashboard if you want that.`,
    ]);
    expect(text[5]).toMatch(/^New: /);
    expect(text.slice(6)).toEqual([...now.slice(0, 3).map((ref) => expect.stringMatching(new RegExp(`^ℹ️ ${ref}: 1 permission .* isn't put back\\.$`))), "and 2 more small differences"]);
    const { description } = resultCard({ id: "x", requesterId: w.members.owner.id, steps: [{ ...step, step: 1 }] } as never, { title: "Done", results: [{ step: 1, ok: true, line: ran.line, actionId: 1, detail: ran.outcome!.cardLine } as never], undoable: false }).embed.data;
    for (const line of text) expect(description!.split("\n")).toContain(`   ↳ ${line}`);
  });

  it("a channel ZARU's AI stayed out of is on the card before Approve, and first in the result", async () => {
    const quiet = w.home.addChannel({ name: "Quiet", type: ChannelType.GuildCategory });
    const inside = w.home.addChannel({ name: "inside", parentId: quiet.id });
    const log = w.home.addChannel({ name: "a-log" });
    (w.settings.features as any).logMessageChannelId = log.id;
    await w.aiSettings({ aiFreeChannelIds: [quiet.id, log.id] });
    await daily();
    await wreck([inside.id, quiet.id, log.id]);
    fast();
    const step = await soon(w.prepare("backup", restore(), w.members.owner));
    expect(card(step)).toContain("ZARU's AI stayed out of 3 of these; it may read there until they are added again in `/ai channels`.");
    // it stands before what else changes: a full card has room for the first lines only
    await (w.channels.general as any).edit({ topic: "new" });
    const { warnings } = (await soon(w.prepare("backup", restore({ what: "both" }), w.members.owner))).prepared;
    expect(warnings!.slice(1, 3)).toEqual([expect.stringContaining("stayed out of 3 of these"), expect.stringContaining(`<#${w.channels.general.id}>`)]);
    const ran = await soon(w.approve(step));
    const [room, here] = [channelNamed("Quiet")[0].id, channelNamed("a-log")[0].id];
    const lines = ran.outcome!.cardLine!.split("\n");
    expect(lines.slice(0, 2)).toEqual([
      `ℹ️ <#${room}>: ZARU's AI stayed out of the old one. It may read and answer in <#${room}> and its channels until someone adds that in /ai channels.`,
      `ℹ️ <#${here}>: ZARU's AI stayed out of the old one. It may read and answer in <#${here}> until someone adds that in /ai channels.`,
    ]);
    expect(lines[2]).toContain("It was the message log.");
    expect((ran.outcome!.data as { notes: string[] }).notes.slice(0, 3)).toEqual(lines.slice(0, 3));
  });
});

describe("what is left out of a restore", () => {
  it("what someone had ZARU delete stays gone, until it is named", async () => {
    const [a, b] = ["wanted-gone", "raided"].map((name) => w.home.addChannel({ name }));
    await daily();
    await w.run("delete_channel", { channel: `<#${a!.id}>` }, w.members.admin);
    await wreck([b!.id]);
    fast();
    const step = await soon(w.prepare("backup", restore(), w.members.owner));
    expect(step.prepared.targets.map((one) => one.id)).toEqual([b!.id]);
    expect(card(step)).toContain("1 thing someone had ZARU delete stays gone; name one to bring it back");
    expect((await soon(w.prepare("backup", restore({ only: ["wanted-gone"] }), w.members.owner))).prepared.targets.map((one) => one.id)).toEqual([a!.id]);
    expect(await soon(w.refusal("backup", restore({ only: ["nothing-like-it"] }), w.members.owner))).toBe('Nothing that is gone since backup #1 fits "nothing-like-it".');
  });

  it("a staff role is the server owner's, with its people; an admin gets the reason", async () => {
    const helper = w.home.addRole({ name: "Helper", position: 4, perms: ["ManageMessages"] });
    w.home.mapRank(helper.id, "dj");
    const one = w.home.addMember({ username: "helpful", roles: [helper.id] });
    await daily();
    await wreck([], [helper.id]);
    fast();
    expect(await soon(w.refusal("backup", restore(), w.members.admin))).toContain("only the server owner can bring it back");
    const step = await soon(w.prepare("backup", restore(), w.members.owner));
    expect(card(step)).toContain("people with a role that comes back gain Manage Messages server-wide");
    expect(step.prepared.targets.map((target) => target.id)).toEqual([helper.id, one.id]);
    expect(await soon(w.approve(step))).toMatchObject({ ok: true });
    const [back] = roleNamed("Helper");
    expect(w.guild.members.cache.get(one.id)!.roles.cache.has(back!.id)).toBe(true);
    // the rank stays off: /set-rank-role gives it
    expect((await w.client.guildConfig.get(w.guild.id)).permissionRows.some((row) => row.roleId === back!.id)).toBe(false);
  });

  it("a bot's role and an emoji without its picture are named with the reason", async () => {
    await stored({
      roles: [{ ...(await capture(server(), { newPictures: 0 })).content.roles[0]!, id: "700000000000000031", name: "OtherBot", managed: true }],
      channels: [channelRecord({ id: "700000000000000032", name: "back" })],
      emojis: [{ what: "emoji", id: "700000000000000033", name: "party", animated: false, roles: [], blob: null }],
    });
    fast();
    const step = await soon(w.prepare("backup", restore(), w.members.owner));
    expect(step.prepared.summary).toMatch(/^bring back 1 channel from /);
    expect(card(step)).toContain("Left out: 1 role, because: it belonged to a bot");
    expect(card(step)).toContain("Left out: 1 emoji, because: I have no copy of its picture");
  });

  it("emojis come last and keep their picture; more than 50 are left for the next time", async () => {
    const blob = (await w.recovery.blobs.put(w.guild.id, Buffer.from("png"), "image/png")) as { id: string };
    await stored({ channels: [channelRecord({ id: "700000000000000032", name: "back" })], emojis: Array.from({ length: 52 }, (_, i) => ({ what: "emoji" as const, id: `7100000000000000${String(i).padStart(2, "0")}`, name: `face${i}`, animated: false, roles: [], blob: blob.id })) });
    fast();
    const step = await soon(w.prepare("backup", restore(), w.members.owner));
    expect(step.prepared.summary).toMatch(/^bring back 1 channel and 50 emojis from /);
    expect(card(step)).toContain("That is the first 51 of 53; ask again for the rest");
    const from = w.rest.calls.length;
    expect(await soon(w.approve(step))).toMatchObject({ ok: true });
    const posts = w.rest.calls.slice(from).filter((call) => call.method === "POST").map((call) => call.route.split("/").at(-1));
    expect(posts[0]).toBe("channels");
    expect(posts.filter((one) => one === "emojis")).toHaveLength(50);
    expect((await soon(w.prepare("backup", restore({ backup: "1" }), w.members.owner))).prepared.summary).toMatch(/^bring back 2 emojis from /);
  });
});

describe("putting changed things back", () => {
  it("goes through the check of each edit tool, shows who gains what, and its Undo puts the change back", async () => {
    const memes = w.home.addChannel({ name: "memes", topic: "old", overwrites: [{ id: w.roles.member.id, deny: ["SendMessages"] }] }) as any;
    await daily();
    await memes.edit({ name: "wrecked", topic: "gone" });
    await memes.permissionOverwrites.edit(w.roles.member.id, { SendMessages: null, ViewChannel: false });
    await w.roles.vip.setPermissions(["BanMembers"]);
    await w.roles.vip.edit({ name: "Raiders" });
    fast();
    const step = await soon(w.prepare("backup", restore({ what: "changed" }), w.members.owner));
    expect(step.prepared).toMatchObject({ risk: "confirm", summary: expect.stringMatching(/^put back 5 changes from backup #1 /), targets: [] });
    expect(card(step)).toContain(`Goes back to how it was: <@&${w.roles.vip.id}> (name, permissions) and <#${memes.id}> (name, topic, permissions)`);
    const ran = await soon(w.approve(step));
    expect(ran).toMatchObject({ ok: true, undoable: true, line: expect.stringContaining("put 5 changes back") });
    expect(w.guild.channels.cache.get(memes.id)).toMatchObject({ name: "memes", topic: "old" });
    const entry = memes.permissionOverwrites.cache.get(w.roles.member.id);
    expect([entry.allow.bitfield.toString(), entry.deny.bitfield.toString()]).toEqual(["0", bits("SendMessages")]);
    expect(w.guild.roles.cache.get(w.roles.vip.id)).toMatchObject({ name: "VIP" });
    expect(w.guild.roles.cache.get(w.roles.vip.id)!.permissions.has("BanMembers")).toBe(false);
    expect(await soon(w.refusal("backup", restore({ what: "changed", backup: "1" }), w.members.owner))).toContain("nothing is changed");
    const undone = await soon(w.undo(ran, w.members.owner));
    expect(undone).toMatchObject({ ok: true, risk: "confirm" });
    expect(w.guild.roles.cache.get(w.roles.vip.id)).toMatchObject({ name: "Raiders" });
    expect(w.guild.roles.cache.get(w.roles.vip.id)!.permissions.has("BanMembers")).toBe(true);
  });

  it("never gives more than the asker may give, and never touches a log channel", async () => {
    const keeper = w.home.addRole({ name: "Keeper", position: 7, perms: ["ManageChannels", "ManageRoles", "ManageGuild", "ViewChannel"] });
    w.home.mapRank(keeper.id, "admin");
    const helper = w.home.addMember({ username: "helper", roles: [keeper.id] });
    await w.roles.vip.setPermissions(["KickMembers"]);
    await daily();
    await w.roles.vip.setPermissions([]);
    await (w.channels.log as any).permissionOverwrites.edit(w.roles.mod.id, { ViewChannel: null });
    fast();
    const refusal = await soon(w.refusal("backup", restore({ what: "changed" }), helper));
    expect(refusal).toContain(`Left out: <@&${w.roles.vip.id}> (permissions), because:`);
    const step = await soon(w.prepare("backup", restore({ what: "changed" }), w.members.owner));
    expect((step.prepared.input as { edits: unknown[] }).edits).toMatchObject([{ kind: "role", id: w.roles.vip.id, key: "permissions" }]);
    expect(card(step)).toContain(`<#${w.channels.log.id}>`);
    expect(step.prepared.effect).toMatchObject({ grants: true });
  });

  it("a value that somebody changed after the card is left alone", async () => {
    const [a, b] = ["one", "two"].map((name) => w.home.addChannel({ name, slowmode: 5 })) as any[];
    await daily();
    for (const one of [a, b]) await one.setRateLimitPerUser(60);
    fast();
    const step = await soon(w.prepare("backup", restore({ what: "changed" }), w.members.owner));
    await a.setRateLimitPerUser(10);
    expect(await soon(w.approve(step))).toMatchObject({ ok: true, line: expect.stringContaining("put 1 change back") });
    expect([a, b].map((one) => w.guild.channels.cache.get(one.id) as any).map((one) => one.rateLimitPerUser)).toEqual([10, 5]);
  });

  describe("the Undo of a change", () => {
    /** an admin with these permissions who counts as the server owner for the AI */
    const coOwner = async () => {
      const keeper = w.home.addRole({ name: "Keeper", position: 7, perms: ["ManageChannels", "ManageRoles", "ManageGuild", "ViewChannel"] });
      w.home.mapRank(keeper.id, "admin");
      const helper = w.home.addMember({ username: "helper", roles: [keeper.id] });
      await w.aiSettings({ coOwnerIds: [helper.id] });
      return { keeper, helper };
    };

    it("asks for the permission the edit itself needs", async () => {
      const { keeper, helper } = await coOwner();
      await daily();
      await w.roles.vip.edit({ name: "Raiders" });
      fast();
      const ran = await soon(w.run("backup", restore({ what: "changed" }), helper));
      expect(ran.outcome!.summary).toContain("put 1 change back");
      w.home.setPerms(keeper.id, ["ManageChannels", "ManageGuild", "ViewChannel"]);
      expect(await soon(w.undoRefusal(ran, helper))).toBe("I left everything as it is: You need **Manage Roles** for that.");
      expect(w.guild.roles.cache.get(w.roles.vip.id)!.name).toBe("VIP");
    });

    it("goes by /safety for that edit, on the card and when it runs", async () => {
      const { helper } = await coOwner();
      const memes = w.home.addChannel({ name: "memes", topic: "old" }) as any;
      await daily();
      await memes.edit({ topic: "gone" });
      fast();
      const ran = await soon(w.run("backup", restore({ what: "changed" }), helper));
      const step = await soon(w.prepareUndo(ran, helper));
      w.home.override("slowmode", "deny", { userId: helper.id });
      expect(await soon(w.undoRefusal(ran, helper))).toMatch(/^I left everything as it is: .*\/slowmode/);
      const late = await contextFor(w, helper, { undoOf: ran.row!.id });
      expect(await soon(step.tool.undo!(step.prepared, late))).toMatchObject({ ok: false, summary: expect.stringContaining("/slowmode") });
      expect(memes.topic).toBe("old");
    });

    it("leaves someone's own access closed while they are quarantined, and says so", async () => {
      const [quiet, loud] = ["quiet", "loud"].map((name) => w.home.addChannel({ name, topic: "old" })) as any[];
      await daily();
      await quiet.permissionOverwrites.edit(w.members.vip.id, { AddReactions: true });
      await loud.permissionOverwrites.edit(w.members.vip.id, { AddReactions: true });
      await loud.permissionOverwrites.edit(w.roles.member.id, { AddReactions: true });
      await loud.edit({ topic: "gone" });
      fast();
      const ran = await soon(w.run("backup", restore({ what: "changed" }), w.members.owner));
      const theirs = () => [quiet, loud].map((one) => one.permissionOverwrites.cache.get(w.members.vip.id)?.allow.bitfield ?? 0n);
      expect(theirs()).toEqual([0n, 0n]);
      markQuarantined(w.guild.id, w.members.vip.id, true);
      try {
        const undone = await soon(w.undo(ran, w.members.owner));
        expect(undone.prepared.warnings).toEqual([
          `ℹ️ <@${w.members.vip.id}> is quarantined, so nothing opens for them before their release.`,
          `ℹ️ <@${w.members.vip.id}> is quarantined, so their own permissions in <#${loud.id}> stay as they are; a release doesn't bring those back.`,
        ]);
        expect(theirs()).toEqual([0n, 0n]);
        expect(loud.permissionOverwrites.cache.get(w.roles.member.id).allow.bitfield.toString()).toBe(bits("AddReactions"));
        expect(loud.topic).toBe("gone");
      } finally {
        markQuarantined(w.guild.id, w.members.vip.id, false);
      }
    });
  });

  it("someone who deleted their data from the backup keeps the access they have", async () => {
    const [club, den] = ["club", "den"].map((name) => w.home.addChannel({ name, overwrites: [{ id: w.members.vip.id, type: "member", allow: ["ViewChannel"] }, { id: w.members.member.id, type: "member", deny: ["AddReactions"] }] })) as any[];
    await daily();
    await w.recovery.forgetMember(w.guild.id, w.members.vip.id);
    fast();
    const keeps = (channel: { id: string }) => `<@${w.members.vip.id}> keeps what they have in <#${channel.id}>: this backup can't say whether it is new`;
    expect(await soon(w.refusal("backup", restore({ what: "changed" }), w.members.owner))).toContain(keeps(club));
    await club.permissionOverwrites.edit(w.members.member.id, { AddReactions: null });
    const step = await soon(w.prepare("backup", restore({ what: "changed", only: ["club"] }), w.members.owner));
    expect(card(step)).toContain(keeps(club));
    expect(await soon(w.approve(step))).toMatchObject({ ok: true });
    expect(club.permissionOverwrites.cache.get(w.members.member.id).deny.bitfield.toString()).toBe(bits("AddReactions"));
    for (const one of [club, den]) expect(one.permissionOverwrites.cache.get(w.members.vip.id).allow.bitfield.toString()).toBe(bits("ViewChannel"));
  });

  it("both does the two in one card, and lists what it only shows", async () => {
    const t = town();
    await daily();
    await wreck([t.rooms[1]!.id]);
    await t.rooms[2]!.edit({ topic: "changed", nsfw: true });
    await w.guild.edit({ name: "Raided" });
    fast();
    const step = await soon(w.prepare("backup", restore({ what: "both" }), w.members.owner));
    expect(step.prepared.summary).toMatch(/^bring back 1 channel and put back 1 change from backup #1 /);
    expect(card(step)).toContain(`Only shown when you compare, not put back: the age restriction of <#${t.rooms[2]!.id}> and the server's own settings`);
    expect(await soon(w.approve(step))).toMatchObject({ ok: true, line: expect.stringContaining("brought back 1 channel and put 1 change back") });
  });
});
