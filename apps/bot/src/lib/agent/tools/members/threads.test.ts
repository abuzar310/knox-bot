// create_thread's posts, private threads and threads on a message; plain threads are in channels.test.ts
import { ChannelType, type AnyThreadChannel, type ForumChannel } from "discord.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { clearAgentRuntimeForTests } from "../../runtime.js";
import { toolWorld, type ToolWorld } from "./testing/world.js";

let w: ToolWorld;
beforeEach(() => {
  w = toolWorld();
  w.home.setPerms(w.guild.id, ["ViewChannel", "SendMessages", "ReadMessageHistory", "CreatePublicThreads", "CreatePrivateThreads", "SendMessagesInThreads"]);
});
afterEach(() => clearAgentRuntimeForTests());

const start = (over: Record<string, unknown> = {}) => ({ channel: "here", name: "Tournament", text: "", tags: [], visibility: "public", from_message: "", ...over });
const threadOf = (ran: Awaited<ReturnType<ToolWorld["run"]>>) => w.guild.channels.cache.get(ran.outcome!.created![0]!.id) as AnyThreadChannel;
const starts = () => w.rest.writes(/\/threads$/);

describe("create_thread: a post in a forum", () => {
  let forum: ForumChannel;
  const newForum = (name: string, over: object = {}) => w.home.addChannel({ name, type: ChannelType.GuildForum, tags: ["Event", "Bug"], ...over } as never) as unknown as ForumChannel;
  const post = (over: Record<string, unknown> = {}) => start({ channel: `<#${forum.id}>`, text: "Who is in?", ...over });
  beforeEach(() => void (forum = newForum("ideas")));

  it("runs at once with its tag and pings nobody; Undo deletes it while nobody has replied", async () => {
    const step = await w.prepare("create_thread", post({ tags: ["event"], text: "@everyone who is in?" }), w.members.mod);
    expect(step.prepared).toMatchObject({ risk: "low", summary: `start a post called "Tournament" in <#${forum.id}> tagged "Event"`, text: "@everyone who is in?", velocity: [{ kind: "thread" }] });
    const ran = await w.run("create_thread", post({ tags: ["event"] }), w.members.mod);
    expect(ran).toMatchObject({ ok: true, undoable: true });
    expect(starts()[0]!.body).toMatchObject({ name: "Tournament", applied_tags: [forum.availableTags[0]!.id], message: { content: "Who is in?", allowed_mentions: { parse: [] } } });
    const { id } = threadOf(ran);
    expect(await w.undo(ran, w.members.mod)).toMatchObject({ ok: true, risk: "low" });
    expect(w.guild.channels.cache.has(id)).toBe(false);
  });

  it("the Undo leaves a post somebody replied to", async () => {
    const ran = await w.run("create_thread", post(), w.members.mod);
    w.message(threadOf(ran).id, { authorId: w.members.member.id, content: "me" });
    expect(await w.undoRefusal(ran, w.members.mod)).toContain("people have posted");
  });

  it("needs a text, tags the forum has, and one where the forum asks for it", async () => {
    expect(await w.refusal("create_thread", post({ text: " " }), w.members.mod)).toContain("needs a text");
    expect(await w.refusal("create_thread", post({ tags: ["Party"] }), w.members.mod)).toContain("has no tag with that name");
    forum = newForum("help", { needsTag: true });
    expect(await w.refusal("create_thread", post(), w.members.mod)).toContain("needs a tag");
    expect((await w.run("create_thread", post({ tags: ["Bug"] }), w.members.mod)).ok).toBe(true);
    expect(await w.refusal("create_thread", start({ tags: ["Bug"] }), w.members.mod)).toContain("Only posts in a forum");
  });

  it.each([
    [160006, "archive some first"],
    [200000, "AutoMod blocked that text"],
    [200001, "AutoMod blocked that text"],
  ])("says in plain words why Discord refused it (%i)", async (code, why) => {
    w.rest.fail("POST", /\/threads$/, code);
    const ran = await w.run("create_thread", post(), w.members.mod);
    expect(ran).toMatchObject({ ok: false, line: expect.stringContaining(why) });
  });

  it("a tag kept for moderators takes Manage Threads", async () => {
    forum.availableTags[0]!.moderated = true;
    w.home.setPerms(w.roles.mod.id, ["KickMembers"]);
    expect(await w.refusalCode("create_thread", post({ tags: ["Event"] }), w.members.mod)).toBe("asker_permission");
    expect((await w.prepare("create_thread", post({ tags: ["Bug"] }), w.members.mod)).prepared.risk).toBe("low");
  });
});

describe("create_thread: private, and on a message", () => {
  it("a private thread holds the asker and ZARU, nobody else", async () => {
    const step = await w.prepare("create_thread", start({ visibility: "private", text: "Hi" }), w.members.mod);
    expect(step.prepared.summary).toContain(`with only <@${w.members.mod.id}> in it`);
    const ran = await w.run("create_thread", start({ visibility: "private", text: "Hi" }), w.members.mod);
    const thread = threadOf(ran);
    expect(starts()[0]!.body).toMatchObject({ type: ChannelType.PrivateThread, invitable: false });
    expect(w.rest.writes(/\/thread-members\/\d+$/).map((call) => call.route)).toEqual([`/channels/${thread.id}/thread-members/${w.members.mod.id}`]);
    expect((await w.undo(ran, w.members.mod)).ok).toBe(true);
  });

  it("a private one needs Create Private Threads and a plain text channel", async () => {
    w.home.setPerms(w.guild.id, ["ViewChannel", "SendMessages", "ReadMessageHistory", "CreatePublicThreads", "SendMessagesInThreads"]);
    expect(await w.refusalCode("create_thread", start({ visibility: "private" }), w.members.mod)).toBe("asker_permission");
    const news = w.home.addChannel({ name: "news", type: ChannelType.GuildAnnouncement });
    expect(await w.refusalCode("create_thread", start({ visibility: "private", channel: `<#${news.id}>` }), w.members.mod)).toBe("invalid");
    expect((await w.run("create_thread", start({ channel: `<#${news.id}>` }), w.members.mod)).ok).toBe(true);
  });

  it("starts on a message of the same channel", async () => {
    const id = w.message(w.channels.general.id, { authorId: w.members.member.id, content: "is the shop open?" });
    const ran = await w.run("create_thread", start({ from_message: "last" }), w.members.mod);
    expect(ran.ok).toBe(true);
    expect(starts()[0]!.route).toBe(`/channels/${w.channels.general.id}/messages/${id}/threads`);
    const elsewhere = w.message(w.channels.staff.id, { authorId: w.members.mod.id, content: "x" });
    const link = `https://discord.com/channels/${w.guild.id}/${w.channels.staff.id}/${elsewhere}`;
    expect(await w.refusal("create_thread", start({ from_message: link }), w.members.mod)).toContain(`That message is in <#${w.channels.staff.id}>`);
    expect(await w.refusalCode("create_thread", start({ from_message: "last", visibility: "private" }), w.members.mod)).toBe("invalid");
  });

  it("not in a channel ZARU logs to", async () => {
    expect(await w.refusalCode("create_thread", start({ channel: `<#${w.channels.log.id}>` }), w.members.admin)).toBe("protected");
  });

  it("still reads a card made with the first message under its old name", async () => {
    const { prepared } = await w.prepare("create_thread", { channel: "here", name: "Old", first_message: "Hello" }, w.members.mod);
    expect(prepared.text).toBe("Hello");
  });
});
