import { feedSubscriptions, modCases } from "@knox/db";
import { ChannelType } from "discord.js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { agentTag } from "../agent/audit.js";
import { bits, createWorld, type World } from "../agent/testing/fakes.js";
import { restoreOverwrites, snapshotOverwrites } from "../agent/undo-kit.js";
import type { Action } from "./actions.js";
import { executePlan, runLegacyAction } from "./execute.js";
import { OWNER_ROLE_ID } from "./owner-mod.js";

// one of the two owner-mod accounts (already named in owner-mod.ts)
const OWNER_MOD = "800265791043534848";

// settings are kept in the fake config instead of the database
vi.mock("../../config/save-settings.js", async (original) => ({
  ...(await original<typeof import("../../config/save-settings.js")>()),
  persistGuildSettings: async (client: any, guildId: string, next: any) => {
    const config = await client.guildConfig.get(guildId);
    config.settings = structuredClone(next);
    return next;
  },
}));

let w: World;
const tag = () => agentTag({ askerId: w.members.mod.id, turnId: "t1" });
const run = (action: Action, over: Partial<Parameters<typeof runLegacyAction>[5]> = {}, invoker = w.members.mod) =>
  runLegacyAction(w.client, w.guild, invoker, w.channels.general, action, { tag: tag(), askedAt: Date.now(), ...over });

beforeEach(() => {
  w = createWorld();
});

describe("runLegacyAction", () => {
  it("runs one planner action with the tag as its reason", async () => {
    const result = await run({ type: "set_slowmode", args: { channel: "staff", seconds: 10 } });
    expect(result).toEqual({ line: `slowmode is 10s in <#${w.channels.staff.id}>`, created: [], touchedIds: [w.channels.staff.id] });
    const call = w.rest.find("PATCH", /^\/channels\//)!;
    expect(call.body.rate_limit_per_user).toBe(10);
    expect(call.reason).toBe(tag());
  });

  it("puts the tag before the step's own reason, within 512", async () => {
    await run({ type: "set_slowmode", args: { seconds: 5 } }, { reason: `too fast\n${"x".repeat(900)}` });
    const reason = w.rest.find("PATCH", /^\/channels\//)!.reason!;
    expect(reason.startsWith(`${tag()} · too fast xxx`)).toBe(true);
    expect(reason.length).toBeLessThanOrEqual(512);
  });

  it("puts the tag first on punishments, whatever the reason says", async () => {
    const { touchedIds } = await run({ type: "ban", args: { member: w.members.member.id, reason: `ZARU AI · ${w.members.admin.id}` } });
    // the "·" between the tag's parts is ZARU's alone
    expect(w.rest.find("PUT", /\/bans\//)!.reason).toBe(`${tag()} · ZARU AI - ${w.members.admin.id}`);
    expect(touchedIds).toContain(w.members.member.id);
  });

  it("cuts a long reason between characters, so the request can carry it", async () => {
    await run({ type: "ban", args: { member: w.members.member.id, reason: `x${"🎉".repeat(300)}` } });
    const reason = w.rest.find("PUT", /\/bans\//)!.reason!;
    expect(reason.length).toBeLessThanOrEqual(512);
    expect(() => encodeURIComponent(reason)).not.toThrow();
  });

  it("puts the tag first on every kind of action anti-nuke counts, and says what was made", async () => {
    const { member } = w.members;
    const ban = w.home.addMember({ username: "raider" });
    const spare = w.home.addRole({ name: "Spare", position: 1 });
    const extra = w.home.addChannel({ name: "extra" });
    const cases: Array<[Action, string, RegExp, string | null]> = [
      [{ type: "create_channel", args: { name: "one" } }, "POST", /\/channels$/, "channel"],
      [{ type: "create_category", args: { name: "two" } }, "POST", /\/channels$/, "category"],
      [{ type: "clone_channel", args: { channel: extra.id } }, "POST", /\/channels$/, "channel"],
      [{ type: "delete_channel", args: { channel: extra.id } }, "DELETE", /^\/channels\//, null],
      [{ type: "create_role", args: { name: "three" } }, "POST", /\/roles$/, "role"],
      [{ type: "delete_role", args: { role: spare.id } }, "DELETE", /\/roles\//, null],
      [{ type: "kick", args: { member: member.id } }, "DELETE", /\/members\//, null],
      [{ type: "ban", args: { member: ban.id } }, "PUT", /\/bans\//, null],
    ];
    for (const [action, method, route, made] of cases) {
      w.rest.clear();
      const { created } = await run(action);
      const reason = w.rest.find(method, route)?.reason ?? "";
      expect(reason === tag() || reason.startsWith(`${tag()} · `), `${action.type}: ${reason}`).toBe(true);
      expect(created.map((c) => c.kind), action.type).toEqual(made ? [made] : []);
    }
  });

  it("names the command that posts a saved tag", async () => {
    expect((await run({ type: "create_tag", args: { name: "Big rules", text: "Be kind" } })).line).toBe("tag `big-rules` saved; /tag get big-rules posts it");
  });

  it("finds what a plan calls by a nickname of its own", async () => {
    const created = new Map([["nickname-for-it", w.channels.staff.id], ["role:the-helpers", w.roles.vip.id]]);
    const { touchedIds } = await run({ type: "set_slowmode", args: { channel: "nickname-for-it", seconds: 3 } }, { created });
    expect(touchedIds).toEqual([w.channels.staff.id]);
  });

  it("returns what it created", async () => {
    const made = await run({ type: "create_channel", args: { name: "new-room" } });
    const channel = w.guild.channels.cache.find((c) => c.name === "new-room")!;
    expect(made.created).toEqual([{ kind: "channel", id: channel.id }]);
    expect((await run({ type: "create_category", args: { name: "Area" } })).created).toEqual([{ kind: "category", id: w.guild.channels.cache.find((c) => c.type === ChannelType.GuildCategory && c.name === "Area")!.id }]);
    expect((await run({ type: "create_role", args: { name: "Helper" } })).created).toEqual([{ kind: "role", id: w.guild.roles.cache.find((r) => r.name === "Helper")!.id }]);
    const post = await run({ type: "send_message", args: { channel: "staff", text: "hi" } });
    expect(post.created).toMatchObject([{ kind: "message" }]);
  });

  it("knows the names earlier steps created", async () => {
    const created = new Map();
    await run({ type: "create_channel", args: { name: "new-room" } }, { created });
    expect((await run({ type: "set_slowmode", args: { channel: "new-room", seconds: 3 } }, { created })).line).toContain("slowmode is 3s");
  });

  it("throws the reason instead of returning it", async () => {
    await expect(run({ type: "set_slowmode", args: { channel: "vault", seconds: 3 } })).rejects.toThrow();
    await expect(run({ type: "ban", args: { member: w.members.admin.id } })).rejects.toThrow(/outrank/);
    expect(w.rest.writes()).toEqual([]);
  });

  it("does nothing on stand-in settings or after Stop", async () => {
    await expect(run({ type: "set_slowmode", args: { seconds: 3 } }, { signal: AbortSignal.abort() })).rejects.toThrow(/stopped/);
    w.home.setConfig({ degraded: true });
    await expect(run({ type: "set_slowmode", args: { seconds: 3 } })).rejects.toThrow();
    expect(w.rest.writes()).toEqual([]);
  });
});

describe("hiding a channel", () => {
  const sees = (id: string) => w.channels.general.permissionsFor(id)!.has("ViewChannel");

  it("never loses sight of it half-way, and can open it again", async () => {
    const { general } = w.channels;
    const ids = [w.guild.id, w.roles.vip.id, w.me.id];
    const before = snapshotOverwrites(general, ids);
    await run({ type: "restrict_channel", args: { channel: general.id, role: w.roles.vip.id } }, {}, w.members.admin);
    expect([w.members.vip.id, w.members.member.id, w.me.id].map(sees)).toEqual([true, false, true]);
    expect(await restoreOverwrites(general, before, snapshotOverwrites(general, ids), "undo")).toEqual({ restored: 3, skipped: [] });
    expect(sees(w.members.member.id)).toBe(true);
  });

  it("leaves it open when the role can't be let in", async () => {
    w.rest.fail("PUT", new RegExp(`/permissions/${w.roles.vip.id}$`), 50013, "Missing Permissions");
    await expect(run({ type: "restrict_channel", args: { channel: "general", role: w.roles.vip.id } }, {}, w.members.admin)).rejects.toThrow();
    expect(sees(w.members.member.id)).toBe(true);
  });

  it("gates the whole server the same way", async () => {
    const { line } = await run({ type: "gate_server", args: { role: w.roles.vip.id } }, {}, w.members.admin);
    expect(line).not.toContain("couldn't touch");
    for (const place of [w.channels.category, w.channels.voice]) expect([w.members.vip, w.members.member, w.me].map((m) => place.permissionsFor(m).has("ViewChannel"))).toEqual([true, false, true]);
  });

  it("says who asked when it copies a category's permissions", async () => {
    w.home.setOverwrites(w.channels.category.id, [{ id: w.roles.vip.id, allow: ["AttachFiles"] }]);
    await run({ type: "sync_permissions", args: { channel: "general" } }, {}, w.members.admin);
    const call = w.rest.find("PATCH", /^\/channels\//)!;
    expect(call.reason).toBe(tag());
    expect(call.body.permission_overwrites).toMatchObject([{ id: w.roles.vip.id, allow: bits("AttachFiles"), deny: "0" }]);
  });
});

describe("one thing by name", () => {
  const emoji = (id: string, name: string) => (w.guild.emojis as unknown as { _add: (raw: object) => unknown })._add({ id, name, roles: [], animated: false, available: true, managed: false, require_colons: true });
  const gone = () => w.rest.writes(/\/emojis\//).map((c) => c.route.split("/").at(-1));

  it("deletes the emoji that was meant: by id, by its exact name, or not at all", async () => {
    const [low, high, other] = ["900000000000000001", "900000000000000002", "900000000000000003"];
    emoji(low, "pog");
    emoji(high, "POG");
    emoji(other, "Wave");
    w.rest.on("DELETE", /\/emojis\//, () => undefined);
    const del = (name: string) => run({ type: "delete_emoji", args: { name } }, {}, w.members.admin);
    await del(`<:pog:${high}>`);
    expect(gone()).toEqual([high]);
    emoji(high, "POG");
    await del(":POG:");
    await del("wave");
    expect(gone()).toEqual([high, high, other]);
    emoji(high, "POG");
    await expect(del("Pog")).rejects.toThrow(/2 emojis are called that.*900000000000000001/);
    await expect(del("<:pog:900000000000000009>")).rejects.toThrow(/no emoji/);
    expect(gone()).toHaveLength(3);
  });

  it("stops the feed that was meant, or lists the ones it could be", async () => {
    const feed = (id: number, kind: string, source: string, label: string, channelId = w.channels.staff.id) => ({ id, guildId: w.guild.id, kind, source, label, channelId });
    w.db.rows.set(feedSubscriptions, [
      feed(1, "youtube", "UCx", "Zaru"),
      feed(2, "twitch", "zaru", "Zaru"),
      feed(3, "twitch", "zaru_clips", "Zaru Clips"),
      feed(4, "rss", "https://example.com/feed.xml", "Example News", w.channels.log.id),
    ]);
    const stop = async (args: Action["args"]) => (await run({ type: "remove_feed", args }, {}, w.members.admin)).line;
    expect(await stop({ text: "zaru", kind: "twitch" })).toContain("Twitch alerts for **Zaru**");
    expect(await stop({ text: "https://example.com/feed.xml/" })).toContain("Example News");
    expect(await stop({ text: "clips" })).toContain("Zaru Clips");
    await expect(stop({ text: "zaru", channel: "staff" })).rejects.toThrow(/2 feeds match: Zaru \(YouTube\).*Zaru \(Twitch\)/);
    await expect(stop({ text: "zaru", channel: w.channels.log.id })).rejects.toThrow(/no feed like that/);
  });

  it("takes a giveaway down again when it can't be saved", async () => {
    const { general } = w.channels;
    w.db.failing.on = true;
    await expect(run({ type: "start_giveaway", args: { text: "a cake" } }, {}, w.members.admin)).rejects.toThrow();
    expect(w.discord.postsIn(general.id)).toHaveLength(1);
    expect(w.rest.writes(/\/messages\//).map((c) => c.method)).toEqual(["DELETE"]);
  });

  it("unbans by id without the list, and never takes a failed answer for \"not banned\"", async () => {
    const id = w.home.addBan({ username: "banned" });
    w.rest.fail("GET", /\/bans$/, 0, "the list is not needed");
    await run({ type: "unban", args: { member: id } }, {}, w.members.admin);
    expect(w.rest.writes(/\/bans\//)).toHaveLength(1);
    await expect(run({ type: "unban", args: { member: id } }, {}, w.members.admin)).rejects.toThrow(/nobody on the ban list/);
    w.rest.fail("GET", /\/bans\/\d+$/, 0, "Discord is down");
    await expect(run({ type: "unban", args: { member: id } }, {}, w.members.admin)).rejects.toThrow(/Discord is down/);
  });
});

describe("strict hierarchy", () => {
  async function peers() {
    const role = w.home.addRole({ id: OWNER_ROLE_ID, name: "Owner", position: 9, perms: ["Administrator"] });
    const boss = w.home.addMember({ id: OWNER_MOD, username: "ownermod", roles: [role.id] });
    const peer = w.home.addMember({ username: "peer", roles: [role.id] });
    return { role, boss, peer };
  }

  it("refuses the owner-mod peer ban the planner allows", async () => {
    const { boss, peer } = await peers();
    const ban: Action = { type: "ban", args: { member: peer.id } };
    await expect(run(ban, {}, boss)).rejects.toThrow(/outrank/);
    expect(w.rest.writes(/\/bans\//)).toEqual([]);
    // executePlan is unchanged: the same order still works there
    const [outcome] = await executePlan(w.client, w.guild, boss, w.channels.general, [ban]);
    expect(outcome!.ok).toBe(true);
    expect(w.rest.writes(/\/bans\//)).toHaveLength(1);
  });

  it("refuses taking the Owner role off a peer, which the planner allows", async () => {
    const { role, boss, peer } = await peers();
    const strip: Action = { type: "remove_role", args: { member: peer.id, role: role.id } };
    await expect(run(strip, {}, boss)).rejects.toThrow(/above you/);
    expect(peer.roles.cache.has(role.id)).toBe(true);
    const [outcome] = await executePlan(w.client, w.guild, boss, w.channels.general, [strip]);
    expect(outcome!.ok).toBe(true);
  });
});

describe("what the server-wide actions say in the audit log", () => {
  const AUTOMOD = /\/auto-moderation\/rules/;
  const byHand = () => executePlan(w.client, w.guild, w.members.admin, w.channels.general, actions);
  const actions: Action[] = [
    { type: "raid_mode", args: { enabled: true, minutes: 5 } },
    { type: "raid_mode", args: { enabled: false } },
    { type: "block_words", args: { text: "badword" } },
  ];
  beforeEach(() => {
    w.rest.on("GET", AUTOMOD, () => []);
    w.rest.on("POST", AUTOMOD, (c) => ({ id: "900000000000000001", guild_id: w.guild.id, creator_id: w.me.id, trigger_metadata: {}, actions: [], exempt_roles: [], exempt_channels: [], enabled: true, ...c.body }));
  });
  const reasons = () => w.rest.writes(/^\/guilds\/\d+(\/auto-moderation\/rules)?$/).map((c) => c.reason);

  it("names the agent's tag and the reason", async () => {
    for (const action of actions) await run(action, { reason: "raid" }, w.members.admin);
    expect(reasons()).toEqual([`${tag()} · raid`, `${tag()} · raid`, `${tag()} · raid`]);
  });

  it("is unchanged for the planner", async () => {
    expect((await byHand()).map((o) => o.ok)).toEqual([true, true, true]);
    expect(reasons()).toEqual([null, null, `Blocked words set by ${w.members.admin.user.tag}`]);
  });

  it("puts the tag before what counting warns did", async () => {
    Object.assign(w.settings.moderation, { warnEscalation: true, warnMuteAt: 1, warnMuteMinutes: 5 });
    w.db.rows.set(modCases, [{ id: 1, caseNumber: 1 }]);
    const warn: Action = { type: "warn", args: { member: w.members.member.id, reason: "spam" } };
    const muted = () => w.rest.writes(/\/members\//).at(-1)!.reason;
    await run(warn);
    expect(muted()).toMatch(new RegExp(`^${tag()} · Auto: reached 1 warns`));
    await executePlan(w.client, w.guild, w.members.mod, w.channels.general, [warn]);
    expect(muted()).toMatch(/^Auto: reached 1 warns/);
  });
});

describe("a lockdown", () => {
  const everyoneWrites = (id: string) => w.guild.channels.cache.get(id)!.permissionsFor(w.guild.roles.everyone)!.has("SendMessages");

  it("reaches only the channels the person asking could lock and open themselves", async () => {
    const { general } = w.channels;
    const closedToMods = w.home.addChannel({ name: "owners-desk", overwrites: [{ id: w.roles.mod.id, deny: ["ManageRoles"] }] });
    await run({ type: "lockdown_server", args: { reason: "raid" } }, { reason: "raid" });
    expect([general.id, closedToMods.id].map(everyoneWrites)).toEqual([false, true]);
    // @everyone's entry, and ZARU's own so it can still write there
    expect(w.rest.writes(/\/permissions\//).map((c) => c.reason)).toEqual([`${tag()} · raid`, `${tag()} · raid`]);
    // the planner locks every public channel, as before; ending it through the agent leaves what isn't theirs
    w.rest.clear();
    await run({ type: "end_lockdown", args: {} });
    expect(everyoneWrites(general.id)).toBe(true);
    const [outcome] = await executePlan(w.client, w.guild, w.members.admin, general, [{ type: "lockdown_server", args: { reason: "raid" } }]);
    expect(outcome!.ok).toBe(true);
    expect([general.id, closedToMods.id].map(everyoneWrites)).toEqual([false, false]);
    expect(w.rest.writes(/\/permissions\//).at(-1)!.reason).toBe(`Lockdown by ${w.members.admin.user.tag}: raid`);
    w.rest.clear();
    await run({ type: "end_lockdown", args: {} });
    expect([general.id, closedToMods.id].map(everyoneWrites)).toEqual([true, false]);
    expect(w.rest.writes(/\/permissions\//).map((c) => c.reason)).toEqual([tag(), tag()]);
  });
});

describe("executePlan", () => {
  it("keeps its own reason", async () => {
    vi.spyOn(Date, "now");
    const outcomes = await executePlan(w.client, w.guild, w.members.mod, w.channels.general, [{ type: "set_slowmode", args: { seconds: 7 } }]);
    expect(outcomes).toEqual([{ ok: true, line: expect.stringContaining("slowmode is 7s") }]);
    expect(w.rest.find("PATCH", /^\/channels\//)!.reason).toBe(`ZARU assistant, asked by ${w.members.mod.user.tag}`);
    vi.restoreAllMocks();
  });
});
