import { ChannelFlags, ChannelType, type AnyThreadChannel, type ForumChannel } from "discord.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { agentRuntime, clearAgentRuntimeForTests } from "../../runtime.js";
import { runPlan } from "../../ui/plan-runner.js";
import { resetSchedulerForTests } from "../../ui/scheduler.js";
import { resetTextChangesForTests } from "./channels.js";
import { toolWorld, type ToolWorld } from "./testing/world.js";

vi.mock("./index.js", async (original) => {
  const real = await original<typeof import("./index.js")>();
  return { ...real, MEMBER_TOOLS: [...real.MEMBER_TOOLS, ...(await import("./edit-thread.js")).EDIT_THREAD_TOOLS] };
});

let w: ToolWorld;
let thread: AnyThreadChannel;
let secret: AnyThreadChannel;
const at = (id: string): string => `<@${id}>`;
const edit = (action: string, value = "", where = thread.id) => ({ thread: `<#${where}>`, action, value });
const writes = () => w.rest.writes(/^\/channels\/\d+(?:\/thread-members\/\d+)?$/);

beforeEach(() => {
  w = toolWorld();
  w.home.setPerms(w.guild.id, ["ViewChannel", "SendMessages", "SendMessagesInThreads", "ReadMessageHistory"]);
  w.home.setPerms(w.roles.mod.id, ["ManageThreads", "ManageMessages", "KickMembers"]);
  const { general } = w.channels;
  thread = w.home.addThread({ name: "report", parentId: general.id, memberIds: [w.members.vip.id] }) as unknown as AnyThreadChannel;
  secret = w.home.addThread({ name: "plans", parentId: general.id, private: true, memberIds: [w.members.mod.id, w.members.vip.id] }) as unknown as AnyThreadChannel;
});
afterEach(() => {
  resetTextChangesForTests();
  clearAgentRuntimeForTests();
  resetSchedulerForTests();
});

describe("edit_thread", () => {
  it.each([
    ["rename", "Bug report", { name: "Bug report" }, { name: "report" }],
    ["archive", "", { archived: true }, { archived: false }],
    ["lock", "", { locked: true }, { locked: false }],
    ["slowmode", "10s", { rate_limit_per_user: 10 }, { rate_limit_per_user: 0 }],
  ])("%s runs at once, and Undo puts it back", async (action, value, set, back) => {
    const ran = await w.run("edit_thread", edit(action, value), w.members.mod);
    expect(ran).toMatchObject({ ok: true, undoable: true });
    expect(writes()[0]!.body).toMatchObject(set);
    expect(await w.undo(ran, w.members.mod)).toMatchObject({ ok: true, risk: "low" });
    expect(writes()[1]!.body).toMatchObject(back);
  });

  it("works on the thread it is asked in", async () => {
    expect((await w.prepare("edit_thread", { thread: "here", action: "archive", value: "" }, w.members.mod, { channel: thread as never })).prepared.summary).toBe(`archive the thread <#${thread.id}>`);
    expect(await w.refusalCode("edit_thread", { thread: "here", action: "archive", value: "" }, w.members.mod)).toBe("invalid");
  });

  it("archives at once from a card in the thread itself, and the card still says how it ended", async () => {
    const channel = thread as never;
    const kick = await w.prepare("kick_member", { member: at(w.members.vip.id), reason: "", delete_message_days: 0 }, w.members.mod, { channel });
    const steps = [await w.prepare("edit_thread", edit("archive"), w.members.mod, { channel }), kick].map(({ rawInput, prepared }, i) => ({ step: i + 1, tool: ["edit_thread", "kick_member"][i]!, rawInput, prepared, why: "risk" as const }));
    const plan = await w.store.plans.create({ id: "k3f9a2m1qz", guildId: w.guild.id, channelId: thread.id, requesterId: w.members.mod.id, turnId: "turn12345678", instruction: "x", steps, tainted: false, taintSources: [], askedAt: Date.now(), attachments: [], replyVisibility: "public", ttlMinutes: 10 });
    const message = await thread.send("the card");
    const archivedDuring: Array<boolean | null> = [];
    w.rest.on("DELETE", /^\/guilds\/\d+\/members\/(\d+)$/, (_c, m) => {
      archivedDuring.push(thread.archived);
      w.home.removeMember(m[1]!);
    });
    await runPlan({ client: w.client, guild: w.guild, runtime: agentRuntime()!, plan, message, approverId: w.members.mod.id });
    expect(archivedDuring).toEqual([true]);
    expect((await thread.messages.fetch({ message: message.id, force: true })).embeds[0]!.description).toMatch(/✅ .*archive the thread[^]*✅ /);
    expect(thread.archived).toBe(true);
  });

  it("unlocking waits for a card that says who can post again", async () => {
    await w.run("edit_thread", edit("lock"), w.members.mod);
    const { prepared } = await w.prepare("edit_thread", edit("unlock"), w.members.mod);
    expect(prepared).toMatchObject({ risk: "confirm", effect: { lowers: true, access: [`@everyone can now post in the thread <#${thread.id}>`] } });
  });

  it("obeys a /safety deny of the command for a lock and a slowmode", async () => {
    w.home.override("lock", "deny", { roleId: w.roles.mod.id });
    w.home.override("slowmode", "deny", { roleId: w.roles.mod.id });
    expect(await w.refusal("edit_thread", edit("lock"), w.members.mod)).toContain("/lock");
    expect(await w.refusal("edit_thread", edit("slowmode", "5"), w.members.mod)).toContain("/slowmode");
    expect((await w.run("edit_thread", edit("archive"), w.members.mod)).ok).toBe(true);
  });

  it("an archived thread takes nothing but reopening and deleting", async () => {
    await w.run("edit_thread", edit("archive"), w.members.mod);
    for (const action of ["rename", "lock", "slowmode", "add_member"]) expect(await w.refusal("edit_thread", edit(action, "3"), w.members.mod)).toMatch(/reopen it first|find a member/);
    expect(await w.refusal("edit_thread", edit("archive"), w.members.mod)).toContain("Nothing to change");
    expect((await w.run("edit_thread", edit("reopen"), w.members.mod)).ok).toBe(true);
    expect(thread.archived).toBe(false);
  });

  it("the Undo of a new name leaves a thread someone renamed since", async () => {
    const ran = await w.run("edit_thread", edit("rename", "Bug report"), w.members.mod);
    await thread.setName("Something else");
    expect(await w.undoRefusal(ran, w.members.mod)).toContain("Changed since");
  });

  it("takes two new names in ten minutes, as Discord does", async () => {
    for (const name of ["one", "two"]) expect((await w.run("edit_thread", edit("rename", name), w.members.mod)).ok).toBe(true);
    expect(await w.refusal("edit_thread", edit("rename", "three"), w.members.mod)).toContain("in 10 minutes");
    expect(thread.name).toBe("two");
  });

  it("the old name is on the card of the Undo, and nowhere the model reads", async () => {
    await thread.setName("w.PLANTED");
    const ran = await w.run("edit_thread", edit("rename", "Bug report"), w.members.mod);
    expect(JSON.stringify([ran.outcome!.summary, ran.outcome!.data, ran.outcome!.undo!.summary])).not.toContain("PLANTED");
    const undo = await w.prepareUndo(ran, w.members.mod);
    expect(undo.prepared.summary).toBe(`put the name of <#${thread.id}> back`);
    expect(undo.prepared.warnings).toEqual(["ℹ️ the old name: w.PLANTED"]);
  });

  it("needs Manage Threads from the asker and from ZARU, and leaves log channels alone", async () => {
    w.home.setPerms(w.roles.mod.id, ["ManageMessages"]);
    expect(await w.refusalCode("edit_thread", edit("archive"), w.members.mod)).toBe("asker_permission");
    w.home.setPerms(w.roles.mod.id, ["ManageThreads"]);
    const log = w.home.addThread({ name: "in-the-log", parentId: w.channels.log.id });
    expect(await w.refusalCode("edit_thread", edit("delete", "", log.id), w.members.admin)).toBe("protected");
    w.home.setOverwrites(w.channels.general.id, [{ id: w.me.id, type: "member", deny: ["ManageThreads"] } as never]);
    expect(await w.refusalCode("edit_thread", edit("archive"), w.members.mod)).toBe("bot_permission");
  });

  it("a private thread the asker can't open answers as one that doesn't exist", async () => {
    w.home.setPerms(w.roles.mod.id, ["KickMembers"]);
    const hidden = w.home.addThread({ name: "owners", parentId: w.channels.general.id, private: true });
    const missing = await w.refusal("edit_thread", edit("archive", "", "123456789012345678"), w.members.mod);
    expect(await w.refusal("edit_thread", edit("archive", "", hidden.id), w.members.mod)).toBe(missing);
  });
});

describe("edit_thread: people", () => {
  it("adding someone to a public thread runs at once; to a private one it waits, with what they can read", async () => {
    const open = await w.run("edit_thread", edit("add_member", at(w.members.member.id)), w.members.mod);
    expect(open.ok).toBe(true);
    expect(await w.undo(open, w.members.mod)).toMatchObject({ ok: true, risk: "low" });
    const step = await w.prepare("edit_thread", edit("add_member", at(w.members.member.id), secret.id), w.members.mod);
    expect(step.prepared).toMatchObject({ risk: "confirm", effect: { grants: true, access: [`${at(w.members.member.id)} can read everything in <#${secret.id}>, old messages too`] } });
    const ran = await w.approve(step);
    expect(writes().at(-1)).toMatchObject({ method: "PUT", route: `/channels/${secret.id}/thread-members/${w.members.member.id}` });
    // taking them out again is what it would be if asked for by hand
    expect(await w.undo(ran, w.members.mod)).toMatchObject({ ok: true, risk: "confirm" });
  });

  it("adds nobody who can't see the channel, no bot and nobody twice", async () => {
    w.home.setOverwrites(w.channels.general.id, [{ id: w.roles.member.id, deny: ["ViewChannel"] }]);
    expect(await w.refusal("edit_thread", edit("add_member", at(w.members.member.id)), w.members.mod)).toContain("can't see <#");
    expect(await w.refusalCode("edit_thread", edit("add_member", at(w.members.bot.id)), w.members.mod)).toBe("protected");
    expect(await w.refusal("edit_thread", edit("add_member", at(w.members.vip.id)), w.members.mod)).toContain("Nothing to change");
  });

  it("taking someone out of a private thread counts as a punishment, and Undo lets them in on a card", async () => {
    const step = await w.prepare("edit_thread", edit("remove_member", at(w.members.vip.id), secret.id), w.members.mod);
    expect(step.prepared).toMatchObject({ risk: "confirm", effect: { punishes: true }, velocity: [{ kind: "punish" }] });
    expect(await w.undo(await w.approve(step), w.members.mod)).toMatchObject({ ok: true, risk: "confirm" });
  });

  it("out of a public thread it runs at once and says they can come back", async () => {
    const ran = await w.run("edit_thread", edit("remove_member", at(w.members.vip.id)), w.members.mod);
    expect(ran.outcome!.summary).toContain("they can join it again");
    expect(await w.refusal("edit_thread", edit("remove_member", at(w.members.member.id)), w.members.mod)).toContain("Nothing to change");
  });

  it.each(["public", "private"])("nobody takes the owner, a bot or someone above them out of a %s thread; taking yourself out works", async (kind) => {
    const people = [w.members.owner, w.members.admin, w.members.mod2, w.members.bot, w.members.mod].map((m) => m.id);
    const place = w.home.addThread({ name: "team", parentId: w.channels.general.id, private: kind === "private", memberIds: people });
    for (const [who, code] of [[w.members.owner, "owner"], [w.members.admin, "hierarchy"], [w.members.mod2, "hierarchy"], [w.members.bot, "protected"]] as const) {
      expect(await w.refusalCode("edit_thread", edit("remove_member", at(who.id), place.id), w.members.mod), who.user.username).toBe(code);
    }
    expect(await w.run("edit_thread", edit("remove_member", "me", place.id), w.members.mod)).toMatchObject({ ok: true });
  });
});

describe("edit_thread: forum posts", () => {
  let forum: ForumChannel;
  let post: AnyThreadChannel;
  const tag = (name: string) => forum.availableTags.find((t) => t.name === name)!.id;
  const inForum = (name: string) => w.home.addThread({ name, parentId: forum.id }) as unknown as AnyThreadChannel;
  beforeEach(() => {
    forum = w.home.addChannel({ name: "ideas", type: ChannelType.GuildForum, tags: ["Event", "Bug", "A", "B", "C", "D"] } as never) as unknown as ForumChannel;
    post = inForum("tournament");
  });

  it("sets and takes off tags by name; Undo touches only those", async () => {
    await post.setAppliedTags([tag("Bug")], "x");
    const ran = await w.run("edit_thread", edit("add_tags", "event", post.id), w.members.mod);
    expect(ran.outcome!.summary).toBe(`done: tag <#${post.id}> with "Event"`);
    expect(post.appliedTags).toEqual([tag("Bug"), tag("Event")]);
    // someone sets another one in the meantime
    await post.setAppliedTags([...post.appliedTags, tag("A")], "x");
    expect((await w.undo(ran, w.members.mod)).ok).toBe(true);
    expect(post.appliedTags).toEqual([tag("Bug"), tag("A")]);
    expect((await w.run("edit_thread", edit("remove_tags", "bug, a", post.id), w.members.mod)).ok).toBe(true);
    expect(post.appliedTags).toEqual([]);
  });

  it("the Undo leaves the tags that a step named but didn't change", async () => {
    await post.setAppliedTags([tag("Bug")], "x");
    for (const action of ["add_tags", "remove_tags"]) {
      const ran = await w.run("edit_thread", edit(action, "Bug, Event", post.id), w.members.mod);
      expect(post.appliedTags).toEqual(action === "add_tags" ? [tag("Bug"), tag("Event")] : []);
      expect((await w.undo(ran, w.members.mod)).ok).toBe(true);
      expect(post.appliedTags).toEqual([tag("Bug")]);
    }
  });

  it("the Undo of an archive pins the post again that was pinned, unless another is now", async () => {
    await post.pin();
    const ran = await w.run("edit_thread", edit("archive", "", post.id), w.members.mod);
    expect([post.archived, post.flags.has(ChannelFlags.Pinned)]).toEqual([true, false]);
    expect((await w.prepareUndo(ran, w.members.mod)).prepared.summary).toBe(`reopen the thread <#${post.id}> and pin it again`);
    const other = inForum("rules");
    await other.pin();
    expect((await w.prepareUndo(ran, w.members.mod)).prepared).toMatchObject({ summary: `reopen the thread <#${post.id}>`, warnings: [`ℹ️ it was the pinned post before; now <#${other.id}> is`] });
    await other.unpin();
    expect((await w.undo(ran, w.members.mod)).ok).toBe(true);
    expect([post.archived, post.flags.has(ChannelFlags.Pinned)]).toEqual([false, true]);
  });

  it("knows the forum's own tags only, up to five on a post, and none in a plain thread", async () => {
    expect(await w.refusal("edit_thread", edit("add_tags", "Nope", post.id), w.members.mod)).toContain("has no tag with that name");
    expect(await w.refusalCode("edit_thread", edit("add_tags", "Event, Bug, A, B, C, D", post.id), w.members.mod)).toBe("invalid");
    await post.setAppliedTags(["Event", "Bug", "A", "B", "C"].map(tag), "x");
    expect(await w.refusalCode("edit_thread", edit("add_tags", "D", post.id), w.members.mod)).toBe("limit");
    expect(await w.refusal("edit_thread", edit("add_tags", "Event"), w.members.mod)).toContain("Only posts in a forum");
  });

  it("keeps the last tag where the forum asks for one", async () => {
    const strict = w.home.addChannel({ name: "help", type: ChannelType.GuildForum, tags: ["Open"], needsTag: true } as never) as unknown as ForumChannel;
    const question = w.home.addThread({ name: "how", parentId: strict.id }) as unknown as AnyThreadChannel;
    await question.setAppliedTags([strict.availableTags[0]!.id], "x");
    expect(await w.refusal("edit_thread", edit("remove_tags", "Open", question.id), w.members.mod)).toContain("needs a tag");
  });

  it("pins one post, and names the one in the way", async () => {
    const ran = await w.run("edit_thread", edit("pin", "", post.id), w.members.mod);
    expect(ran.ok).toBe(true);
    expect(post.flags.has(ChannelFlags.Pinned)).toBe(true);
    const other = inForum("rules");
    expect(await w.refusal("edit_thread", edit("pin", "", other.id), w.members.mod)).toContain(`<#${post.id}> is it`);
    expect((await w.undo(ran, w.members.mod)).ok).toBe(true);
    expect((await w.run("edit_thread", edit("pin", "", other.id), w.members.mod)).ok).toBe(true);
  });
});

describe("edit_thread: delete", () => {
  it("is a card that counts as deleting a channel, keeps what it was and has no Undo", async () => {
    const step = await w.prepare("edit_thread", edit("delete"), w.members.mod);
    expect(step.prepared).toMatchObject({ risk: "confirm", irreversible: "its messages are gone for good", effect: { destroys: true } });
    expect(step.prepared.velocity!.map((v) => v.kind)).toEqual(["channel", "channel_delete"]);
    const ran = await w.approve(step);
    expect(ran).toMatchObject({ ok: true, undoable: false });
    expect(ran.row!.snapshot).toMatchObject({ name: "report", parent: w.channels.general.id });
    expect(w.guild.channels.cache.has(thread.id)).toBe(false);
  });

  it("never the thread the conversation is in", async () => {
    expect(await w.refusalCode("edit_thread", edit("delete"), w.members.mod, { channel: thread as never })).toBe("protected");
  });
});
