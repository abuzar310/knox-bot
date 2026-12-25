import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { modmailBlocks } from "@knox/db";
import { clearAgentRuntimeForTests } from "../../runtime.js";
import { createdRegistry } from "../../step.js";
import type { ContextOptions } from "../../testing/fakes.js";
import { toolWorld, type ToolWorld } from "./testing/world.js";

vi.mock("./index.js", async (original) => {
  const real = await original<typeof import("./index.js")>();
  return { ...real, MEMBER_TOOLS: [...real.MEMBER_TOOLS, ...(await import("./dm.js")).DM_TOOLS, ...(await import("../../ui/undo-tools.js")).UNDO_TOOLS] };
});

let w: ToolWorld;
beforeEach(() => void (w = toolWorld()));
afterEach(() => {
  clearAgentRuntimeForTests();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const dm = (text = "your ticket is solved", member = `<@${w.members.member.id}>`) => ({ member, text });
const prepare = async (text?: string, opts?: ContextOptions) => (await w.prepare("dm_member", dm(text), w.members.mod, opts)).prepared;
const refusal = (input: object, asker = w.members.mod, opts?: ContextOptions) => w.refusal("dm_member", input as never, asker, opts);
const send = (member: { id: string }, asker = w.members.mod, text = "hello", opts?: ContextOptions) => w.run("dm_member", dm(text, `<@${member.id}>`), asker, opts);
const got = (member: { id: string }) => w.discord.dmsTo(member.id).map((sent) => sent.body.embeds[0]);
const logs = () => w.discord.postsIn(w.channels.log.id).map((post) => post.embeds[0]);
const closeDms = () => w.rest.fail("POST", /^\/channels\/\d+\/messages$/, 50007);
const openLog = () => w.home.setOverwrites(w.channels.log.id, []);
const extra = (n: number) => Array.from({ length: n }, (_, i) => w.home.addMember({ username: `person${i}` }));

describe("dm_member", () => {
  it("sends at once, names the server and never who asked; the log keeps who asked and the text", async () => {
    const ran = await send(w.members.member, w.members.mod, "your ticket is solved");
    expect(ran).toMatchObject({ ok: true, line: `✅ sent <@${w.members.member.id}> a message from the staff`, undoable: true });
    const [sent] = got(w.members.member);
    expect(sent).toMatchObject({ title: "Message from the staff of Home", description: "your ticket is solved", footer: { text: "Nobody reads answers here; ask in the server." } });
    expect(JSON.stringify(sent)).not.toMatch(new RegExp(`${w.members.mod.id}|moduser`));
    expect(w.discord.dmsTo(w.members.member.id)[0]!.body.allowed_mentions).toMatchObject({ parse: [] });
    expect(logs()).toHaveLength(1);
    expect(JSON.stringify(logs()[0])).toContain("your ticket is solved");
    expect(JSON.stringify(logs()[0])).toContain(w.members.mod.id);
    // the ledger holds how long it was, not what it said
    expect(ran.row!.input).toEqual({ member: w.members.member.id, length: 21 });
    expect(JSON.stringify(ran.row)).not.toContain("ticket is solved");
  });

  it("says the staff read answers only where modmail takes them", async () => {
    w.settings.features.modmailChannelId = w.channels.staff.id;
    await send(w.members.member);
    expect(got(w.members.member)[0].footer.text).toBe("Answer here and the staff will read it");
    w.tables.add(modmailBlocks, { guildId: w.guild.id, userId: w.members.vip.id, blockedBy: w.members.mod.id });
    await send(w.members.vip);
    expect(got(w.members.vip)[0].footer.text).toContain("Nobody reads answers here");
  });

  it("goes to members below the asker and to the asker themselves, the server owner too", async () => {
    expect(await refusal(dm("hi", `<@${w.members.admin.id}>`))).toBeTruthy();
    expect(await refusal(dm("hi", `<@${w.members.mod2.id}>`))).toBeTruthy();
    expect(await refusal(dm("hi", `<@${w.members.bot.id}>`))).toBe("Bots don't get DMs.");
    expect((await w.run("dm_member", dm("hi", "me"), w.members.mod)).ok).toBe(true);
    expect((await w.run("dm_member", dm("hi", "me"), w.members.owner)).ok).toBe(true);
    expect(got(w.members.owner)).toHaveLength(1);
  });

  it("leaves no server but ZARU's own", async () => {
    vi.stubEnv("AI_HOME_GUILDS", w.away.guild.id);
    vi.stubEnv("AI_AGENT_GUILDS", w.guild.id);
    expect(await refusal(dm())).toBe("ZARU sends DMs for the staff of its own server only.");
  });

  it("needs /modmail and Moderate Members, and 1 to 1,500 characters without a blocked word", async () => {
    expect(await refusal(dm("  "))).toBeTruthy();
    expect(await refusal(dm("word ".repeat(301).trim() + "abc"))).toContain("takes 1500");
    w.settings.moderation.blockedWords = ["badword"];
    expect(await refusal(dm("you badword"))).toContain("blocked words");
    w.home.override("modmail", "deny", { roleId: w.roles.mod.id });
    expect(await refusal(dm())).toContain("modmail");
    w.home.setPerms(w.roles.mod.id, ["ManageMessages"]);
    expect(await refusal(dm())).toBeTruthy();
  });
});

describe("links", () => {
  const invite = (code: string, guildId: string) =>
    w.rest.on("GET", new RegExp(`^/invites/${code}$`), () => ({ code, type: 0, guild: { id: guildId, name: "x" }, channel: { id: w.channels.general.id, name: "general", type: 0 } }));

  it("only to this server, its own invites or an allowed site, and always on a card that names them", async () => {
    invite("home1", w.guild.id);
    vi.stubEnv("AI_LINK_ALLOWLIST", "docs.example");
    const here = `https://discord.com/channels/${w.guild.id}/${w.channels.general.id}`;
    for (const link of [here, `${here}/123456789012345678`, `https://discord.com/events/${w.guild.id}/123456789012345678`, "https://discord.gg/home1", "discord.gg/home1", "https://docs.example/rules", "https://www.docs.example/a?b=c"]) {
      const step = await prepare(`Please look at ${link}.`);
      expect([link, step.risk, step.warnings]).toEqual([link, "confirm", [`It links to ${link}`]]);
      expect(step.text).toContain(link);
    }
    expect((await prepare("no link, just and/or, v1.2 and 3.5/5")).risk).toBe("low");
  });

  it("not to other servers, other invites or other sites", async () => {
    invite("other1", w.away.guild.id);
    const no = "may only link to this server";
    for (const link of [`https://discord.com/channels/${w.away.guild.id}/1`, "https://discord.gg/other1", "discord.gg/other1", "https://discord.com/invite/other1", "https://site.example/x", "www.site.example", "site.example/login", "http://1.2.3.4/x", `https://discord.com@site.example/channels/${w.guild.id}`, `https://site.example/channels/${w.guild.id}`, `https://discord.com.site.example/channels/${w.guild.id}/1`, "steam://run/1"]) {
      const why = await refusal(dm(`see ${link} now`));
      expect([link, why.includes(no) || why.includes("scam")]).toEqual([link, true]);
    }
    w.rest.fail("GET", /^\/invites\/gone1$/, 10006);
    expect(await refusal(dm("discord.gg/gone1"))).toContain(no);
    w.rest.fail("GET", /^\/invites\/slow1$/, 50001);
    expect(await refusal(dm("discord.gg/slow1"))).toContain("couldn't check where that invite leads");
  });

  it("never behind other words", async () => {
    const here = `https://discord.com/channels/${w.guild.id}/${w.channels.general.id}`;
    for (const text of [`[the rules](${here})`, `[the rules](<${here}>)`, `[the rules]( ${here} "x")`]) expect(await refusal(dm(text))).toMatch(/Write the link out|hides a link/);
  });
});

describe("when it waits for a card", () => {
  it("a second DM in one request, but not the same one prepared twice", async () => {
    const created = createdRegistry();
    expect((await prepare("first", { created })).risk).toBe("low");
    expect((await prepare("first", { created })).risk).toBe("low");
    const second = await w.prepare("dm_member", dm("second", `<@${w.members.vip.id}>`), w.members.mod, { created });
    expect(second.prepared).toMatchObject({ risk: "confirm", warnings: ["ℹ️ Not the only DM of this request."] });
    expect((await prepare("first")).risk).toBe("low");
  });

  it("a private request in a channel members can read is refused instead, and works among staff", async () => {
    const ask = "That DM needs your OK on a card, and everyone here would read it. Ask me in a staff channel.";
    const link = `https://discord.com/channels/${w.guild.id}/${w.channels.general.id}`;
    const here = { replyVisibility: "private" } as const;
    expect(await refusal(dm(link), w.members.mod, here)).toBe(ask);
    expect(await refusal(dm("plain"), w.members.mod, { ...here, tainted: true })).toBe(ask);
    const created = createdRegistry();
    await prepare("first", { ...here, created });
    expect(await refusal(dm("second", `<@${w.members.vip.id}>`), w.members.mod, { ...here, created })).toBe(ask);
    expect((await prepare("plain", here)).risk).toBe("low");
    expect((await prepare(link, { ...here, channel: w.channels.staff })).risk).toBe("confirm");
    expect((await prepare(link, { tainted: true })).risk).toBe("confirm");
    // a card among staff says who it is for, also where the log's lines don't
    openLog();
    const step = await prepare(link, { ...here, channel: w.channels.staff });
    expect(step.summary).toBe("send a member a message from the staff");
    expect(step.warnings).toContain(`ℹ️ It goes to <@${w.members.member.id}>.`);
  });
});

describe("limits, counted from the ledger", () => {
  it("3 in 10 minutes for one asker, the server owner too, and 1 an hour for one member, whoever asks", async () => {
    const [a, b, c, d] = extra(4);
    for (const member of [a, b, c]) expect((await send(member!, w.members.owner)).ok).toBe(true);
    expect(await refusal(dm("hi", `<@${d!.id}>`), w.members.owner)).toContain("3 DMs in 10 minutes");
    expect(await refusal(dm("hi", `<@${a!.id}>`), w.members.mod)).toContain("already got a message from the staff in the last hour");
    // someone else may still write to the fourth
    expect((await send(d!)).ok).toBe(true);
  });

  it("the DMs of one request count too while they wait on its card", async () => {
    const [sent, a, b, c] = extra(4);
    const created = createdRegistry();
    const next = (member: { id: string }, text = "hi") => w.prepare("dm_member", dm(text, `<@${member.id}>`), w.members.owner, { created });
    expect((await w.approve(await next(sent!))).ok).toBe(true);
    const card = [await next(a!), await next(b!)];
    expect(await refusal(dm("hi", `<@${c!.id}>`), w.members.owner, { created })).toContain("3 DMs in 10 minutes");
    expect(await refusal(dm("one more thing", `<@${a!.id}>`), w.members.owner, { created })).toContain("Put all of it in one text");
    // the same one prepared again is no other DM
    expect((await next(a!)).prepared.risk).toBe("confirm");
    const run = createdRegistry();
    for (const step of card) expect((await w.approve({ ...step, opts: { created: run } })).ok).toBe(true);
    expect([a!, b!, c!].map((member) => got(member).length)).toEqual([1, 1, 0]);
  });

  it("a DM that was refused is no first one", async () => {
    const created = createdRegistry();
    vi.spyOn(w.store.actions, "recent").mockRejectedValueOnce(new Error("down"));
    expect(await refusal(dm("hi", `<@${w.members.vip.id}>`), w.members.mod, { created })).toContain("can't check how many DMs");
    expect((await prepare("hello", { created })).risk).toBe("low");
  });

  it("one that was undone still counts, one that didn't arrive doesn't", async () => {
    const ran = await send(w.members.member);
    await w.undo(ran, w.members.mod);
    expect(await refusal(dm("again"))).toContain("in the last hour");
    closeDms();
    expect((await send(w.members.vip)).ok).toBe(false);
    expect((await w.prepare("dm_member", dm("again", `<@${w.members.vip.id}>`), w.members.mod)).prepared.risk).toBe("low");
  });

  it("a list that can't be read, or is too long to see all of, sends nothing", async () => {
    const recent = vi.spyOn(w.store.actions, "recent");
    const [row] = [(await send(w.members.vip)).row!];
    recent.mockResolvedValue(Array.from({ length: 500 }, () => ({ ...row, tool: "pin_message", targetIds: [] })));
    expect(await refusal(dm())).toContain("can't count the DMs");
    recent.mockRejectedValue(new Error("down"));
    expect(await refusal(dm())).toContain("can't check how many DMs");
  });
});

describe("when it doesn't arrive", () => {
  it("closed DMs are said as such, with a note in the log and no Undo", async () => {
    closeDms();
    w.rest.on("POST", new RegExp(`^/channels/${w.channels.log.id}/messages$`), (c) => ({ id: "123456789012345678", channel_id: w.channels.log.id, author: { id: w.me.id, username: "ZARU" }, content: "", embeds: [], components: [], attachments: [], ...c.body }));
    const ran = await send(w.members.member);
    expect(ran).toMatchObject({ ok: false, undoable: false, line: `❌ send <@${w.members.member.id}> a message from the staff: their DMs are closed, so they didn't get it; write to them here` });
    expect(logs()[0].fields).toContainEqual({ name: "Note", value: "DM not delivered" });
  });

  it("too many new DMs is refused and not tried again", async () => {
    w.rest.fail("POST", /^\/users\/@me\/channels$/, 40003);
    const ran = await send(w.members.member);
    expect(ran).toMatchObject({ ok: false, line: expect.stringContaining("Try again later") });
    expect(w.rest.writes(/users\/@me\/channels/)).toHaveLength(1);
  });
});

describe("who can read the log", () => {
  it("members can: who asked, to whom and how long it was, never the text", async () => {
    openLog();
    await send(w.members.member, w.members.mod, "something nobody else should read");
    const said = JSON.stringify(logs()[0]);
    expect(said).not.toContain("nobody else");
    expect(logs()[0].description).toBe("33 characters; the text isn't shown because members can read this channel.");
    expect(said).toContain(w.members.member.id);
    expect(said).toContain(w.members.mod.id);
  });

  it("members can, and it was asked in private: not to whom either", async () => {
    openLog();
    const ran = await send(w.members.member, w.members.mod, "something nobody else should read", { replyVisibility: "private" });
    expect(JSON.stringify(logs())).not.toMatch(new RegExp(`nobody else|${w.members.member.id}`));
    // the lines of the turn go to that log too; the asker knows who it was for
    expect(ran).toMatchObject({ ok: true, line: "✅ sent a member a message from the staff", undoable: true });
    expect((await w.prepareUndo(ran, w.members.mod)).prepared.summary).toBe("delete that DM from the staff");
    closeDms();
    const failed = await send(w.members.vip, w.members.mod, "hi", { replyVisibility: "private" });
    expect(failed.line).toBe("❌ send a member a message from the staff: their DMs are closed, so they didn't get it; write to them here");
  });
});

describe("Undo", () => {
  it("deletes ZARU's DM and says it may have been read", async () => {
    const ran = await send(w.members.member);
    const { prepared } = await w.prepareUndo(ran, w.members.mod);
    expect(prepared).toMatchObject({ risk: "low", summary: "delete that DM from the staff" });
    const undone = await w.undo(ran, w.members.mod);
    expect(undone.line).toContain("deleted that DM from the staff; they may have read it before");
    expect(w.rest.writes(/^\/channels\/\d+\/messages\/\d+$/)).toHaveLength(1);
  });

  it("after a private request no line of it names the member where members read along, also when it fails", async () => {
    const here = { replyVisibility: "private" } as const;
    const ran = await send(w.members.member, w.members.mod, "about your appeal", here);
    // the asker reads this one alone
    expect(ran.line).toBe(`✅ sent <@${w.members.member.id}> a message from the staff`);
    w.rest.fail("DELETE", /^\/channels\/\d+\/messages\/\d+$/, 10008);
    const undone = await w.run("undo_recent", { scope: "last", action_id: 0, requester: "", hours: 0 }, w.members.mod, here);
    expect(undone.line).toContain("a member");
    expect(undone.line).not.toContain(w.members.member.id);
    const { prepared } = await w.prepare("dm_member", dm("hello", `<@${w.members.vip.id}>`), w.members.mod, { ...here, channel: w.channels.staff });
    expect(prepared.summary).toContain(w.members.vip.id);
  });

  it("says so when they deleted it themselves", async () => {
    const ran = await send(w.members.member);
    w.rest.fail("DELETE", /^\/channels\/\d+\/messages\/\d+$/, 10008);
    expect(await w.undo(ran, w.members.mod)).toMatchObject({ ok: false });
  });
});
