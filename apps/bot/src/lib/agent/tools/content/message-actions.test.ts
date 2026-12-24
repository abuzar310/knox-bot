import { ChannelType, MessageFlags } from "discord.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { clearAgentRuntimeForTests } from "../../runtime.js";
import { nextId } from "../../testing/fakes.js";
import { addEmoji, contentWorld, perform, press, refusal, takeBack, type ContentWorld } from "./testing/harness.js";

let w: ContentWorld;
/** a message as Discord returns it, with the parts the shared fake leaves out */
function post(over: Record<string, unknown> = {}, channel = w.channels.general): string {
  const id = w.home.addMessage(channel.id, { authorId: w.members.member.id });
  w.rest.on("GET", new RegExp(`^/channels/${channel.id}/messages/${id}$`), () => ({ ...raw(id, channel.id), ...over }));
  return id;
}
const raw = (id: string, channelId: string, author = w.members.member.id) => ({
  id, channel_id: channelId, guild_id: w.guild.id, author: { id: author, username: "x", discriminator: "0", avatar: null }, content: "hello", timestamp: new Date().toISOString(), edited_timestamp: null, tts: false,
  mention_everyone: false, mentions: [], mention_roles: [], attachments: [], embeds: [], components: [], pinned: false, type: 0, flags: 0,
});
const act = (message: string, action: string, emoji = "") => ({ message, action, emoji });
const pollOf = (over: object = {}) => ({ question: { text: "?" }, answers: [], expiry: new Date(Date.now() + 3_600_000).toISOString(), allow_multiselect: false, layout_type: 1, ...over });

beforeEach(() => {
  w = contentWorld();
  w.home.setPerms(w.roles.mod.id, ["ManageMessages", "PinMessages"]);
  w.rest.on("DELETE", /^\/channels\/\d+\/messages\/(?:pins\/)?\d+(?:\/reactions\/.+)?$/, () => undefined);
  w.rest.on("PUT", /\/reactions\//, () => undefined);
  w.rest.on("POST", /\/crosspost$/, () => ({}));
  w.rest.on("POST", /\/polls\/\d+\/expire$/, (c) => raw(/polls\/(\d+)/.exec(c.route)![1]!, w.channels.general.id, w.me.id));
});
afterEach(clearAgentRuntimeForTests);

describe("message_action", () => {
  it("pins with the agent's reason and is undone by unpinning", async () => {
    let pinned = false;
    const id = post();
    w.rest.on("GET", new RegExp(`/messages/${id}$`), () => ({ ...raw(id, w.channels.general.id), pinned }));
    const done = await perform(w, "message_action", w.members.mod, act(id, "pin"));
    expect(done.outcome!.summary).not.toContain("undone");
    expect(done.prepared).toMatchObject({ risk: "low", targets: [{ kind: "message", id }] });
    expect(w.rest.find("PUT", /pins/)!.reason).toMatch(new RegExp(`^ZARU AI · ${w.members.mod.id}`));
    // nobody pinned it as far as Discord says: the undo has nothing to undo
    expect(await press(w, done.row!.id, w.members.mod)).toMatchObject({ ok: false, error: expect.stringContaining("Changed since") });
    pinned = true;
    const back = await takeBack(w, done.row!.id, w.members.mod);
    expect(back.prepared).toMatchObject({ risk: "low", summary: expect.stringContaining("unpin") });
    expect(w.rest.find("DELETE", /pins/)).toBeDefined();
  });

  it("asks for Pin Messages, not Manage Messages, to pin", async () => {
    w.home.setPerms(w.roles.mod.id, ["ManageMessages"]);
    expect(await refusal(w, "message_action", w.members.mod, act(post(), "pin"))).toMatch(/Pin Messages/);
    w.home.setPerms(w.roles.mod.id, ["PinMessages"]);
    expect(await refusal(w, "message_action", w.members.mod, act(post({ poll: pollOf(), author: { id: w.me.id, username: "ZARU", discriminator: "0", avatar: null } }), "end_poll"))).toMatch(/Manage Messages/);
  });

  it("refuses what is already so", async () => {
    expect(await refusal(w, "message_action", w.members.mod, act(post({ pinned: true }), "pin"))).toMatch(/already pinned/);
    expect(await refusal(w, "message_action", w.members.mod, act(post(), "unpin"))).toMatch(/isn't pinned/);
  });

  it("refuses links to other servers and channels the asker can't read", async () => {
    const id = post();
    expect(await refusal(w, "message_action", w.members.mod, act(`https://discord.com/channels/${w.away.guild.id}/${w.foreign.channel.id}/${id}`, "pin"))).toMatch(/another server/);
    expect(await refusal(w, "message_action", w.members.mod, act(`https://discord.com/channels/${w.guild.id}/${w.channels.vault.id}/${nextId()}`, "pin"))).toMatch(/can't find/);
  });

  it("reacts with a server emoji or a plain one, and takes it off again", async () => {
    const pepe = addEmoji(w, "Pepe_Sad");
    const reactions: object[] = [];
    const id = post();
    w.rest.on("GET", new RegExp(`/messages/${id}$`), () => ({ ...raw(id, w.channels.general.id), reactions }));
    const done = await perform(w, "message_action", w.members.mod, act(id, "react", ":pepe_sad:"));
    expect(decodeURIComponent(w.rest.find("PUT", /reactions/)!.route)).toContain(`Pepe_Sad:${pepe}/@me`);
    reactions.push({ emoji: { id: pepe, name: "Pepe_Sad" }, count: 3, me: true, burst_colors: [], count_details: { normal: 3, burst: 0 } });
    await takeBack(w, done.row!.id, w.members.mod);
    // only ZARU's own reaction
    expect(decodeURIComponent(w.rest.find("DELETE", /reactions/)!.route)).toContain(`Pepe_Sad:${pepe}/@me`);
    await perform(w, "message_action", w.members.mod, act(post(), "react", "👍"));
    expect(await refusal(w, "message_action", w.members.mod, act(post(), "react", "nosuch"))).toMatch(/no emoji/);
    expect(await refusal(w, "message_action", w.members.mod, act(post(), "react", ""))).toMatch(/which emoji/);
  });

  it("publishes only announcement posts, once, with no Undo", async () => {
    expect(await refusal(w, "message_action", w.members.mod, act(post(), "publish"))).toMatch(/announcement/);
    const news = w.home.addChannel({ name: "news", type: ChannelType.GuildAnnouncement }) as typeof w.channels.general;
    const link = (id: string) => `https://discord.com/channels/${w.guild.id}/${news.id}/${id}`;
    const done = await perform(w, "message_action", w.members.mod, act(link(post({}, news)), "publish"));
    expect(done.prepared.irreversible).toMatch(/copy/);
    expect(done.outcome!.summary).toMatch(/that can't be undone$/);
    expect(done.outcome!.undo).toBeUndefined();
    expect(await refusal(w, "message_action", w.members.mod, act(link(post({ flags: MessageFlags.Crossposted }, news)), "publish"))).toMatch(/already published/);
    // Discord wants both permissions for someone else's post
    w.home.setOverwrites(news.id, [{ id: w.roles.mod.id, deny: ["SendMessages"] }]);
    expect(await refusal(w, "message_action", w.members.mod, act(link(post({}, news)), "publish"))).toMatch(/You need \*\*Send Messages\*\*/);
  });

  it("ends only ZARU's own running polls", async () => {
    const zaru = { id: w.me.id, username: "ZARU", discriminator: "0", avatar: null, bot: true };
    expect(await refusal(w, "message_action", w.members.mod, act(post({ poll: pollOf() }), "end_poll"))).toMatch(/its own polls/);
    expect(await refusal(w, "message_action", w.members.mod, act(post({ poll: pollOf({ expiry: new Date(0).toISOString() }), author: zaru }), "end_poll"))).toMatch(/already over/);
    const id = post({ poll: pollOf(), author: zaru });
    const done = await perform(w, "message_action", w.members.mod, act(id, "end_poll"));
    expect(done.executed.ok).toBe(true);
    expect(w.rest.find("POST", /expire$/)!.route).toContain(id);
    expect(done.outcome!.summary).toMatch(/that can't be undone$/);
    expect(done.outcome!.undo).toBeUndefined();
  });
});
