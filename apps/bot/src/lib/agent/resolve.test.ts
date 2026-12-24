import { ButtonBuilder, ButtonStyle, ActionRowBuilder } from "discord.js";
import { beforeEach, describe, expect, it } from "vitest";
import { ToolRefusal, type RefusalCode } from "./errors.js";
import {
  canRead,
  canView,
  channelKind,
  isCaseOrLogEmbed,
  isFresh,
  isZaruCard,
  parsePendingTargetId,
  pendingTarget,
  resolveChannel,
  resolveMember,
  resolveMessage,
  resolveRole,
  resolveUser,
  targetOf,
  visibleChannels,
  zaruPostRefusal,
} from "./resolve.js";
import { createdRegistry } from "./step.js";
import { contextFor, createWorld, snowflake, type World } from "./testing/fakes.js";
import type { NewActionRow, ToolContext } from "./types.js";

let w: World;
let ctx: ToolContext;

beforeEach(async () => {
  w = createWorld();
  ctx = await contextFor(w, w.members.mod);
});

async function refused(run: () => unknown, code: RefusalCode, text?: RegExp | string): Promise<ToolRefusal> {
  let err: unknown;
  try {
    await run();
  } catch (e) {
    err = e;
  }
  expect(err).toBeInstanceOf(ToolRefusal);
  const r = err as ToolRefusal;
  expect(r.code).toBe(code);
  if (text) expect(r.reason).toMatch(text);
  return r;
}

describe("resolveMember", () => {
  it("finds one person by mention, id, @name, display name or global name, whatever the case", async () => {
    const { member, vip } = w.members;
    for (const ref of [`<@${member.id}>`, `<@!${member.id}>`, member.id, "@plainuser", "PLAINUSER", "plain"]) expect((await resolveMember(ctx, ref)).id, ref).toBe(member.id);
    expect((await resolveMember(ctx, "very important")).id).toBe(vip.id);
  });

  it("asks which one when a name fits several people", async () => {
    w.home.addMember({ username: "other1", nick: "Sam" });
    w.home.addMember({ username: "other2", nick: "sam" });
    const r = await refused(() => resolveMember(ctx, "sam"), "ambiguous", /2 members/);
    expect(r.candidates.map((c) => c.label).sort()).toEqual(["@other1", "@other2"]);
  });

  it("never settles for part of a name unless asked to", async () => {
    await refused(() => resolveMember(ctx, "plainus"), "not_found");
    expect((await resolveMember(ctx, "plainus", { exact: false })).id).toBe(w.members.member.id);
  });

  it("searches Discord for someone not in the cache", async () => {
    const hidden = w.home.addMember({ username: "quietone" }, { cached: false });
    expect(w.guild.members.cache.has(hidden.id)).toBe(false);
    expect((await resolveMember(ctx, "quietone")).id).toBe(hidden.id);
    expect((await resolveMember(ctx, hidden.id)).id).toBe(hidden.id);
  });

  it("never settles for a cached namesake while someone uncached may have the name", async () => {
    // anyone can take another person's name as their nickname
    const real = w.home.addMember({ username: "johnny" }, { cached: false });
    w.home.addMember({ username: "someoneelse", nick: "johnny" });
    const r = await refused(() => resolveMember(ctx, "johnny"), "ambiguous", /2 members/);
    expect(r.candidates.map((c) => c.label).sort()).toEqual(["@johnny", "@someoneelse"]);
    expect((await resolveMember(ctx, `<@${real.id}>`)).id).toBe(real.id);
  });

  it("finds a namesake Discord's search doesn't show: a display name, or letters that only look the same", async () => {
    for (const spec of [{ username: "x1", globalName: "Plain" }, { username: "x2", nick: "Pláin" }]) {
      w = createWorld();
      ctx = await contextFor(w, w.members.mod);
      w.home.addMember(spec, { cached: false });
      // as documented: usernames and nicknames that start with the text
      w.rest.on("GET", /\/members\/search$/, () => []);
      await refused(() => resolveMember(ctx, "Plain"), "ambiguous", /2 members/);
    }
  });

  it("an id Discord didn't answer about isn't called a non-member", async () => {
    const hidden = w.home.addMember({ username: "quietone" }, { cached: false });
    w.rest.fail("GET", /\/members\/\d+$/, 50001);
    await refused(() => resolveMember(ctx, hidden.id), "not_found", /couldn't check/);
  });

  it("refuses a name it couldn't check, except for a lookup", async () => {
    w.rest.fail("GET", /\/members$/, 50001);
    w.home.addMember({ username: "quietone" }, { cached: false });
    w.rest.on("GET", /\/members\/search$/, () => Array.from({ length: 100 }, (_, i) => ({ ...w.home.raw.members.get(w.members.member.id), user: { ...w.home.raw.members.get(w.members.member.id)!.user, id: snowflake(i + 1), username: `plainuser${i}` } })));
    const full = await refused(() => resolveMember(ctx, "plainuser"), "ambiguous", /couldn't check who else has that name; use a mention or an id/);
    expect(full.candidates).toEqual([]);
    w = createWorld();
    ctx = await contextFor(w, w.members.mod);
    w.home.addMember({ username: "quietone" }, { cached: false });
    w.rest.fail("GET", /\/members(?:\/search)?$/, 50001);
    await refused(() => resolveMember(ctx, "plainuser"), "ambiguous", /couldn't check/);
    expect((await resolveMember(ctx, "plainuser", { exact: false })).id).toBe(w.members.member.id);
  });

  it("asks which one when a name only looks like another's", async () => {
    const { member } = w.members;
    const at = w.home.addMember({ username: "copy1", nick: "@plainuser" });
    expect((await refused(() => resolveMember(ctx, "plainuser"), "ambiguous", /2 members/)).candidates.map((c) => c.id).sort()).toEqual([member.id, at.id].sort());
    for (const nick of ["plаinuser", "pláinuser", "plain\u2800user", "plainuse\u0332r", "ᴘʟᴀɪɴᴜꜱᴇʀ", "＠plainuser"]) {
      w = createWorld();
      ctx = await contextFor(w, w.members.mod);
      w.home.addMember({ username: "copy1", nick });
      await refused(() => resolveMember(ctx, "@plainuser"), "ambiguous", /2 members/);
    }
  });

  it("still finds a name that starts with @ or is written in another script", async () => {
    const odd = w.home.addMember({ username: "odd1", nick: "@onlyone" });
    const hindi = w.home.addMember({ username: "odd2", nick: "नमस्ते" });
    w.home.addMember({ username: "odd3", nick: "नमसत" });
    for (const ref of ["@onlyone", "onlyone", "@@onlyone"]) expect((await resolveMember(ctx, ref)).id, ref).toBe(odd.id);
    expect((await resolveMember(ctx, "नमस्ते")).id).toBe(hindi.id);
  });

  it("asks Discord nothing when every member is cached", async () => {
    w.rest.clear();
    await resolveMember(ctx, "plainuser");
    expect(w.rest.calls).toEqual([]);
  });

  it("takes me only where self is allowed", async () => {
    expect((await resolveMember(ctx, "me", { allowSelf: true })).id).toBe(ctx.member.id);
    expect((await resolveMember(ctx, "", { allowSelf: true })).id).toBe(ctx.member.id);
    await refused(() => resolveMember(ctx, "me"), "self");
    await refused(() => resolveMember(ctx, ""), "invalid");
  });

  it("refuses someone who is only on another server", async () => {
    await refused(() => resolveMember(ctx, w.foreign.member.id), "not_found");
  });
});

describe("resolveUser", () => {
  it("gives the member when they are here", async () => {
    expect((await resolveUser(ctx, w.members.member.id)).member?.id).toBe(w.members.member.id);
  });

  it("calls someone a non-member only on 10007", async () => {
    const outsider = w.discord.addUser({ username: "outsider" });
    expect(await resolveUser(ctx, outsider)).toMatchObject({ id: outsider, member: null, label: "@outsider" });
  });

  it.each([50001, 0, 130000])("refuses on any other answer (%i)", async (code) => {
    w.rest.fail("GET", /\/members\/\d+$/, code);
    await refused(() => resolveUser(ctx, w.members.member.id), "not_found", /couldn't check/);
  });

  it("asks Discord again even for a cached member", async () => {
    const { member } = w.members;
    w.home.raw.members.delete(member.id);
    expect((await resolveUser(ctx, member.id)).member).toBeNull();
  });

  it("refuses an id nobody has", async () => {
    await refused(() => resolveUser(ctx, snowflake(4242)), "not_found", /no Discord account/);
  });
});

describe("resolveRole", () => {
  it("matches a mention, an id or the exact name", async () => {
    for (const ref of [`<@&${w.roles.vip.id}>`, w.roles.vip.id, "vip", "@VIP"]) expect(resolveRole(ctx, ref).id).toBe(w.roles.vip.id);
    await refused(() => resolveRole(ctx, "vi"), "not_found");
    expect(resolveRole(ctx, "vi", { exact: false }).id).toBe(w.roles.vip.id);
  });

  it("asks which one, and never takes @everyone or another server's role", async () => {
    w.home.addRole({ name: "vip", position: 3 });
    const r = await refused(() => resolveRole(ctx, "VIP"), "ambiguous");
    expect(r.candidates).toHaveLength(2);
    for (const ref of ["everyone", "@everyone", w.guild.id]) await refused(() => resolveRole(ctx, ref), "protected");
    expect(resolveRole(ctx, "everyone", { allowEveryone: true }).id).toBe(w.guild.id);
    await refused(() => resolveRole(ctx, w.foreign.role.id), "not_found");
  });

  it("asks which one when a role only looks like another, and needs a real name", async () => {
    w.home.addRole({ name: "VІP", position: 3 });
    await refused(() => resolveRole(ctx, "VIP"), "ambiguous", /2 roles/);
    w.home.addRole({ name: "\u2800", position: 2 });
    for (const ref of ["@", "\u200b", "\u2800"]) {
      await refused(() => resolveRole(ctx, ref), "invalid", /Say which role/);
      await refused(() => resolveRole(ctx, ref, { exact: false }), "invalid");
    }
  });
});

describe("resolveChannel", () => {
  it("understands here, a name, an id, a mention and a link", async () => {
    const { general, staff } = w.channels;
    for (const ref of ["", "here", "this channel"]) expect((await resolveChannel(ctx, ref)).id).toBe(general.id);
    for (const ref of ["#staff", "staff", staff.id, `<#${staff.id}>`, `https://discord.com/channels/${w.guild.id}/${staff.id}`]) expect((await resolveChannel(ctx, ref)).id, ref).toBe(staff.id);
  });

  it("hides what the asker can't see behind not found, by name and by id", async () => {
    const byName = await refused(() => resolveChannel(ctx, "vault"), "not_found");
    expect(byName.candidates).toEqual([]);
    await refused(() => resolveChannel(ctx, w.channels.vault.id), "not_found");
    const member = await contextFor(w, w.members.member);
    await refused(() => resolveChannel(member, w.threads.secret.id), "not_found");
    await refused(() => resolveChannel(member, "secret-thread"), "not_found");
  });

  it("says the same for a channel that isn't here, one on another server and one the asker can't see", async () => {
    const reasons = new Set<string>();
    for (const id of [w.channels.vault.id, w.foreign.channel.id, snowflake(4242)]) reasons.add((await refused(() => resolveChannel(ctx, id), "not_found")).reason);
    expect(reasons.size).toBe(1);
  });

  it("asks which one when a channel only looks like another, and needs a real name", async () => {
    w.home.addChannel({ name: "stаff" });
    await refused(() => resolveChannel(ctx, "#staff"), "ambiguous", /2 channels/);
    for (const ref of ["#", "\u200b"]) await refused(() => resolveChannel(ctx, ref, { exact: false }), "invalid", /Say which channel/);
  });

  it("hides a channel ZARU can't see", async () => {
    w.home.setOverwrites(w.channels.staff.id, [{ id: w.guild.id, deny: ["ViewChannel"] }, { id: w.roles.mod.id, allow: ["ViewChannel"] }]);
    await refused(() => resolveChannel(ctx, w.channels.staff.id), "not_found");
  });

  it("refuses other servers, everywhere, the wrong kind and an unclear name", async () => {
    await refused(() => resolveChannel(ctx, `https://discord.com/channels/${w.away.guild.id}/${w.foreign.channel.id}`), "not_found", /another server/);
    await refused(() => resolveChannel(ctx, w.foreign.channel.id), "not_found");
    await refused(() => resolveChannel(ctx, "everywhere"), "invalid");
    await refused(() => resolveChannel(ctx, w.channels.voice.id, { kinds: ["text"] }), "invalid", /voice/);
    w.home.addChannel({ name: "staff" });
    await refused(() => resolveChannel(ctx, "staff"), "ambiguous");
  });
});

describe("things made earlier in the plan", () => {
  it("a created name resolves once it exists and is refused while it waits on the card", async () => {
    const created = createdRegistry();
    const made = await contextFor(w, w.members.mod, { created });
    created.set("channel", "New Room", "pending");
    await refused(() => resolveChannel(made, "#new-room"), "not_found", /doesn't exist yet/);
    created.set("channel", "New Room", w.channels.staff.id);
    expect((await resolveChannel(made, "new room")).id).toBe(w.channels.staff.id);
    created.set("role", "Helper", w.roles.vip.id);
    expect(resolveRole(made, "@helper").id).toBe(w.roles.vip.id);
  });

  it("never quietly takes something else with the same name", async () => {
    const created = createdRegistry();
    const made = await contextFor(w, w.members.mod, { created });
    created.set("channel", "staff", "pending");
    await refused(() => resolveChannel(made, "staff"), "not_found", /doesn't exist yet/);
    created.set("role", "VIP", "pending");
    await refused(() => resolveRole(made, "vip"), "not_found", /doesn't exist yet/);
    // the one just made and the one that was there: which one?
    const channel = w.home.addChannel({ name: "staff" });
    created.set("channel", "staff", channel.id);
    expect((await refused(() => resolveChannel(made, "staff"), "ambiguous")).candidates.map((c) => c.id).sort()).toEqual([channel.id, w.channels.staff.id].sort());
    const role = w.home.addRole({ name: "VIP", position: 2 });
    created.set("role", "VIP", role.id);
    expect((await refused(() => resolveRole(made, "VIP"), "ambiguous")).candidates).toHaveLength(2);
    // under a name only the one just made has, there is no question
    created.set("channel", "Team Room", channel.id);
    expect((await resolveChannel(made, "team room")).id).toBe(channel.id);
    // a waiting category isn't in the way of a text channel of the same name
    created.set("category", "general", "pending");
    expect((await resolveChannel(made, "general", { kinds: ["text"] })).id).toBe(w.channels.general.id);
  });

  it("a pending target carries its kind and name", () => {
    const target = pendingTarget("role", "New Role");
    expect(parsePendingTargetId(target.id)).toEqual({ kind: "role", name: "new-role" });
    expect(parsePendingTargetId(w.roles.vip.id)).toBeNull();
    expect(parsePendingTargetId("pending:nonsense:x")).toBeNull();
  });
});

describe("resolveMessage", () => {
  const link = (channelId: string, id: string, guildId = w.guild.id) => `https://discord.com/channels/${guildId}/${channelId}/${id}`;

  it("fetches a link or an id", async () => {
    const id = w.home.addMessage(w.channels.general.id, { authorId: w.members.member.id, content: "hey" });
    expect((await resolveMessage(ctx, id)).content).toBe("hey");
    expect((await resolveMessage(ctx, link(w.channels.general.id, id))).id).toBe(id);
  });

  it("refuses links to other servers and channels the asker can't read", async () => {
    await refused(() => resolveMessage(ctx, link(w.foreign.channel.id, snowflake(1), w.away.guild.id)), "not_found", /another server/);
    const id = w.home.addMessage(w.channels.vault.id, { authorId: w.members.owner.id });
    await refused(() => resolveMessage(ctx, link(w.channels.vault.id, id)), "not_found");
    await refused(() => resolveMessage(ctx, snowflake(77)), "not_found");
    await refused(() => resolveMessage(ctx, "that one"), "invalid");
  });

  it("says the same for a message that isn't there and one in a channel the asker can't read", async () => {
    const hidden = w.home.addMessage(w.channels.vault.id, { authorId: w.members.owner.id });
    const attempts = [link(w.channels.vault.id, hidden), link(w.channels.vault.id, snowflake(78)), link(w.channels.general.id, snowflake(77)), link(snowflake(79), snowflake(77))];
    const reasons = new Set<string>();
    for (const ref of attempts) reasons.add((await refused(() => resolveMessage(ctx, ref), "not_found")).reason);
    expect(reasons.size).toBe(1);
  });

  it("last is a person's newest message before the request; zaru is ZARU's own", async () => {
    const at = Date.now();
    const say = (authorId: string, content: string, ago: number, extra = {}) => w.home.addMessage(w.channels.general.id, { authorId, content, at: at - ago, ...extra });
    say(w.members.member.id, "older", 90_000);
    const newest = say(w.members.member.id, "newest", 60_000);
    say(w.members.bot.id, "bot noise", 50_000);
    const own = say(w.discord.botId, "my post", 40_000);
    say(w.discord.botId, "a card", 35_000, { components: [new ActionRowBuilder<ButtonBuilder>().addComponents(new ButtonBuilder().setCustomId("knox:ai:x").setLabel("x").setStyle(ButtonStyle.Danger)).toJSON()] });
    say(w.members.vip.id, "written while ZARU worked", -5_000);
    const now = await contextFor(w, w.members.mod, { askedAt: at });
    expect((await resolveMessage(now, "last")).id).toBe(newest);
    expect((await resolveMessage(now, "", { last: "zaru" })).id).toBe(own);
    expect((await resolveMessage(now, "Last", { last: "zaru" })).id).toBe(own);
    expect((await resolveMessage(now, "", { last: "human" })).id).toBe(newest);
  });

  it.each(["human", "zaru"] as const)("never takes other words for last (%s)", async (last) => {
    w.home.addMessage(w.channels.general.id, { authorId: w.members.member.id });
    w.home.addMessage(w.channels.general.id, { authorId: w.discord.botId });
    for (const ref of ["the one Bob posted yesterday", "12345", `${snowflake(5)}9999`, "last week"]) await refused(() => resolveMessage(ctx, ref, { last }), "invalid", /say last/);
    await refused(() => resolveMessage(ctx, ""), "invalid");
  });
});

describe("the seen-id rule", () => {
  it("refuses every raw id, mention and link the turn hasn't seen, and takes those it has", async () => {
    const messageId = w.home.addMessage(w.channels.staff.id, { authorId: w.members.member.id });
    const url = `https://discord.com/channels/${w.guild.id}/${w.channels.staff.id}/${messageId}`;
    const attempts: Array<[string[], (c: ToolContext) => unknown]> = [
      [[w.members.member.id], (c) => resolveMember(c, w.members.member.id)],
      [[w.members.member.id], (c) => resolveMember(c, `<@${w.members.member.id}>`)],
      [[w.members.member.id], (c) => resolveUser(c, w.members.member.id)],
      [[w.roles.vip.id], (c) => resolveRole(c, `<@&${w.roles.vip.id}>`)],
      [[w.channels.staff.id], (c) => resolveChannel(c, `<#${w.channels.staff.id}>`)],
      [[w.channels.staff.id], (c) => resolveChannel(c, `https://discord.com/channels/${w.guild.id}/${w.channels.staff.id}`)],
      [[w.channels.staff.id, messageId], (c) => resolveMessage(c, url)],
    ];
    const none = await contextFor(w, w.members.mod, { seenIds: new Set<string>() });
    for (const [ids, run] of attempts) {
      await refused(() => run(none), "not_found", /haven't seen that id/);
      await run(await contextFor(w, w.members.mod, { seenIds: new Set(ids) }));
      await run(ctx); // seenIds null: Approve, Undo and jobs
    }
    // names never need it
    expect((await resolveMember(none, "plainuser")).id).toBe(w.members.member.id);
  });
});

describe("visibility", () => {
  it("canView, canRead and visibleChannels follow both ZARU and the person", async () => {
    expect(await canView(w.members.member, w.channels.general)).toBe(true);
    expect(await canView(w.members.member, w.channels.staff)).toBe(false);
    expect(await canView(w.members.mod, w.foreign.channel)).toBe(false);
    w.home.setOverwrites(w.channels.general.id, [{ id: w.guild.id, deny: ["ReadMessageHistory"] }]);
    expect(await canRead(w.members.member, w.channels.general)).toBe(false);
    expect(await canView(w.members.member, w.channels.general)).toBe(true);
    // a voice channel's chat opens only with Connect; its name shows without
    expect(await canRead(w.members.member, w.channels.voice)).toBe(true);
    w.home.setOverwrites(w.channels.voice.id, [{ id: w.guild.id, deny: ["Connect"] }]);
    expect(await canRead(w.members.member, w.channels.voice)).toBe(false);
    expect(await canView(w.members.member, w.channels.voice)).toBe(true);
    const seen = (await visibleChannels(await contextFor(w, w.members.member))).map((c) => c.name);
    expect(seen).toContain("general");
    expect(seen).toContain("open-thread");
    for (const hidden of ["staff", "vault", "mod-log", "secret-thread"]) expect(seen).not.toContain(hidden);
    expect(channelKind(w.channels.category)).toBe("category");
  });
});

describe("ZARU's own posts", () => {
  const row = (requesterId: string, createdId: string): NewActionRow => ({
    guildId: w.guild.id, channelId: w.channels.general.id, turnId: null, planId: null, step: 1, tool: "send_message", requesterId, approverId: null, input: {}, summary: "post", risk: "low",
    status: "done", error: null, resultSummary: null, undo: null, auditReason: "", targetIds: [], createdIds: [createdId],
  });
  const own = async (channelId = w.channels.general.id, extra = {}) => {
    const id = w.home.addMessage(channelId, { authorId: w.discord.botId, ...extra });
    return (w.guild.channels.cache.get(channelId) as typeof w.channels.general).messages.fetch(id);
  };

  it("may be touched only when made for someone of equal or lower rank", async () => {
    const mine = await own();
    expect(await zaruPostRefusal(ctx, mine)).toMatch(/didn't post that for anyone/);
    await w.store.actions.record(row(w.members.mod2.id, mine.id));
    expect(await zaruPostRefusal(ctx, mine)).toBeNull();
    const theirs = await own();
    await w.store.actions.record(row(w.members.admin.id, theirs.id));
    expect(await zaruPostRefusal(ctx, theirs)).toMatch(/outranks you/);
    const human = w.home.addMessage(w.channels.general.id, { authorId: w.members.member.id });
    expect(await zaruPostRefusal(ctx, await w.channels.general.messages.fetch(human))).toBeNull();
  });

  it("never touches cards, log channels or cases", async () => {
    const buttons = [new ActionRowBuilder<ButtonBuilder>().addComponents(new ButtonBuilder().setCustomId("knox:ai:ok:1").setLabel("Approve").setStyle(ButtonStyle.Success)).toJSON()];
    const card = await own(undefined, { components: buttons });
    expect(isZaruCard(card)).toBe(true);
    expect(await zaruPostRefusal(ctx, card)).toMatch(/cards or panels/);
    expect(await zaruPostRefusal(ctx, await own(w.channels.log.id))).toMatch(/log channels/);
    expect(await zaruPostRefusal(ctx, await own(undefined, { embeds: [{ type: "rich", title: "Ban", fields: [{ name: "Case", value: "#3" }] }] }))).toMatch(/case or log/);
  });

  it("tells a case or log post from any other embed", async () => {
    const isLog = async (embed: object) => (await own(undefined, { embeds: [{ type: "rich", ...embed }] })).embeds.some(isCaseOrLogEmbed);
    for (const embed of [{ fields: [{ name: "Moderator", value: "x" }] }, { footer: { text: "Case #12" } }, { title: "ZARU AI · 2 steps" }]) expect(await isLog(embed), JSON.stringify(embed)).toBe(true);
    for (const embed of [{ title: "Rules" }, { title: "Just in case", footer: { text: "in any case" } }]) expect(await isLog(embed), JSON.stringify(embed)).toBe(false);
  });
});

describe("targets and freshness", () => {
  it("labels are clean names", () => {
    expect(targetOf(w.members.member)).toEqual({ kind: "member", id: w.members.member.id, label: "@plainuser" });
    expect(targetOf(w.guild.roles.everyone).label).toBe("@everyone");
    expect(targetOf(w.channels.category).kind).toBe("category");
    expect(targetOf(w.threads.open).kind).toBe("thread");
  });

  it("fresh means joined today without roles, or a new account from outside", () => {
    const now = Date.now();
    expect(isFresh(w.home.addMember({ username: "new1", joinedAt: now - 3_600_000 }))).toBe(true);
    expect(isFresh(w.home.addMember({ username: "new2", joinedAt: now - 3_600_000, roles: [w.roles.member.id] }))).toBe(false);
    w.settings.community.autoRoleId = w.roles.member.id;
    expect(isFresh(w.home.addMember({ username: "new3", joinedAt: now - 3_600_000, roles: [w.roles.member.id] }))).toBe(true);
    expect(isFresh(w.home.addMember({ username: "old1", joinedAt: now - 90_000_000 }))).toBe(false);
    expect(isFresh({ createdAt: new Date(now - 86_400_000) })).toBe(true);
    expect(isFresh({ createdAt: new Date(now - 31 * 86_400_000) })).toBe(false);
  });
});
