import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { autoResponses, customTags, feedSubscriptions, giveaways, scheduledPosts } from "@knox/db";
import { clearAgentRuntimeForTests } from "../../runtime.js";
import { contextFor } from "../../testing/fakes.js";
import { feed } from "./features.js";
import { contentWorld, perform, press, refusal, say, step, takeBack, type ContentWorld } from "./testing/harness.js";
import { memoryTables, type Tables } from "./testing/tables.js";
import { runScheduledPosts } from "../../../../modules/community/lib/scheduled-posts.js";

vi.mock("../../../../config/save-settings.js", async (original) => ({ ...(await original<object>()), persistGuildSettings: (await import("./testing/settings.js")).saveInPlace }));
// what a feed's address leads to is another service's; the tests never go there
vi.mock("../../../../modules/alerts/commands/feed.js", async (original) => ({ ...(await original<object>()), resolveSource: vi.fn(async (_kind: string, input: string) => ({ source: input, label: `Feed ${input}`, seen: ["old"] })) }));
vi.mock("../../../safe-url.js", async (original) => {
  const real = await original<{ isSafePublicUrl(url: string): Promise<boolean> }>();
  return { ...real, isSafePublicUrl: async (url: string) => /^https?:\/\/news\.example\.com\//.test(url) || real.isSafePublicUrl(url) };
});

let w: ContentWorld;
let tables: Tables;
beforeEach(() => {
  w = contentWorld();
  tables = memoryTables(w);
});
afterEach(clearAgentRuntimeForTests);

const PINGS = ["@everyone wake up", "hi @here", "news for <@&123456789012345678>"];

describe("schedule_post", () => {
  const at = (hours: number) => new Date(Math.floor(Date.now() / 60_000) * 60_000 + hours * 3_600_000).toISOString();
  const create = (over: object = {}) => ({ action: "create", channel: "general", text: "Daily reminder for {server}", repeat: "daily", first_at: at(30), id: 0, ...over });
  const remove = (id: number) => ({ action: "remove", channel: "", text: "", repeat: "daily", first_at: "", id });

  it("saves the exact text with the first time the asker named, and is undone by removing it", async () => {
    const first = at(30);
    const done = await perform(w, "schedule_post", w.members.admin, create({ first_at: first }));
    expect(done.prepared).toMatchObject({ risk: "low", text: "Daily reminder for {server}", targets: [{ kind: "zaru_row" }] });
    const [row] = tables.rows(scheduledPosts);
    expect(row).toMatchObject({ content: "Daily reminder for {server}", repeat: "daily", channelId: w.channels.general.id, createdBy: w.members.admin.id, atUtc: first.slice(11, 16) });
    // more than a day ahead: the first date is kept, not only its time of day
    expect(row!.nextRunAt.toISOString()).toBe(first);
    await takeBack(w, done.row!.id, w.members.admin);
    expect(tables.rows(scheduledPosts)).toEqual([]);
  });

  it("never takes a text that pings anyone", async () => {
    for (const text of [...PINGS, `hi <@${w.members.member.id}>`]) expect(await refusal(w, "schedule_post", w.members.owner, create({ text }))).toMatch(/ping/);
    // a server whose name completes a ping
    w.home.guild.name = "everyone";
    expect(await refusal(w, "schedule_post", w.members.owner, create({ text: "@{server}" }))).toMatch(/ping/);
    expect(tables.rows(scheduledPosts)).toEqual([]);
  });

  it("counts a ping with letters right behind it", async () => {
    for (const text of ["@everyones here", "@everyone\u200bs here", "@here_ now"]) expect(await refusal(w, "schedule_post", w.members.owner, create({ text })), text).toMatch(/ping/);
    expect((await step(w, "schedule_post", w.members.owner, create({ text: "@heroes meet at 8, write to me@home.com" }))).risk).toBe("low");
  });

  it("checks links with the server's name filled in", async () => {
    w.home.guild.name = "dlscord-gift.com";
    expect(await refusal(w, "schedule_post", w.members.owner, create({ text: "see https://{server}/x" }))).toMatch(/scam/);
  });

  it("pings what the saved text names, not what the server's name adds", async () => {
    const send = async (content: string) => {
      tables.rows(scheduledPosts).length = 0;
      tables.add(scheduledPosts, { guildId: w.guild.id, channelId: w.channels.general.id, content, repeat: "daily", atUtc: "10:00", nextRunAt: new Date(0), createdBy: "1" });
      await runScheduledPosts(w.client);
      return w.discord.postsIn(w.channels.general.id).at(-1);
    };
    w.home.guild.name = "@everyone club";
    expect(await send("Hi {server}")).toMatchObject({ content: "Hi @everyone club", allowed_mentions: { parse: ["users"] } });
    expect(await send("@everyone hi")).toMatchObject({ allowed_mentions: { parse: ["users", "everyone"] } });
    expect(await send("<@&123456789012345678> hi")).toMatchObject({ allowed_mentions: { parse: ["users", "roles"] } });
  });

  it("checks the text, the time, the limit and the channel", async () => {
    expect(await refusal(w, "schedule_post", w.members.admin, create({ text: "see https://dlscord-gift.com" }))).toMatch(/scam/);
    expect(await refusal(w, "schedule_post", w.members.admin, create({ first_at: "" }))).toMatch(/first/);
    expect(await refusal(w, "schedule_post", w.members.admin, create({ first_at: "2030-01-01T10:00" }))).toMatch(/offset/);
    expect(await refusal(w, "schedule_post", w.members.admin, create({ first_at: at(24 * 400) }))).toMatch(/year/);
    expect((await step(w, "schedule_post", w.members.admin, create({ repeat: "hourly", first_at: "" }))).risk).toBe("low");
    expect(await refusal(w, "schedule_post", w.members.mod, create())).toMatch(/admin/i);
    for (let i = 0; i < 10; i++) tables.add(scheduledPosts, { guildId: w.guild.id, channelId: w.channels.general.id, content: "x", repeat: "daily", nextRunAt: new Date(), createdBy: "1" });
    expect(await refusal(w, "schedule_post", w.members.admin, create())).toMatch(/already has 10/);
  });

  it("removes one of this server's by its id; the Undo puts the same one back", async () => {
    const saved = { guildId: w.guild.id, channelId: w.channels.general.id, content: "hello", repeat: "weekly", atUtc: "10:00", weekday: 3, nextRunAt: new Date(at(50)), createdBy: w.members.owner.id };
    const { id } = tables.add(scheduledPosts, saved);
    const away = tables.add(scheduledPosts, { ...saved, guildId: w.away.guild.id });
    expect(await refusal(w, "schedule_post", w.members.admin, remove(away.id))).toMatch(new RegExp(`#${id}`));
    const done = await perform(w, "schedule_post", w.members.admin, remove(id));
    expect(tables.rows(scheduledPosts)).toEqual([away]);
    const back = await takeBack(w, done.row!.id, w.members.admin);
    expect(back.prepared).toMatchObject({ risk: "low", text: "hello" });
    expect(tables.rows(scheduledPosts).at(-1)).toMatchObject(saved);
  });

  it("names and removes only what the asker's channels hold", async () => {
    const post = (channelId: string) => tables.add(scheduledPosts, { guildId: w.guild.id, channelId, content: "x", repeat: "daily", nextRunAt: new Date(), createdBy: "1" }).id as number;
    w.home.setPerms(w.roles.admin.id, ["ManageGuild"]);
    const hidden = post(w.channels.vault.id);
    expect(await refusal(w, "schedule_post", w.members.admin, remove(hidden))).toMatch(/no scheduled posts in the channels you can see/);
    const [open, gone] = [post(w.channels.general.id), post("123456789012345678")];
    expect(await refusal(w, "schedule_post", w.members.admin, remove(hidden))).toMatch(new RegExp(`The ids are #${open}, #${gone}\\.$`));
    expect((await step(w, "schedule_post", w.members.admin, remove(gone))).risk).toBe("low");
    expect((await step(w, "schedule_post", w.members.owner, remove(hidden))).risk).toBe("low");
  });

  it("wants a card before a post that pings comes back", async () => {
    const { id } = tables.add(scheduledPosts, { guildId: w.guild.id, channelId: w.channels.general.id, content: "@everyone hi", repeat: "daily", atUtc: "10:00", nextRunAt: new Date(at(5)), createdBy: "1" });
    const done = await perform(w, "schedule_post", w.members.admin, remove(id));
    expect(await press(w, done.row!.id, w.members.admin)).toMatchObject({ ok: true, prepared: { risk: "confirm", text: "@everyone hi", warnings: [expect.stringContaining("pings")] } });
  });
});

describe("giveaway", () => {
  const start = (over: object = {}) => ({ action: "start", channel: "general", prize: "Nitro", minutes: 60, winners: 2, required_role: "", ...over });
  const act = (action: string, prize = "") => ({ action, channel: "general", prize, minutes: 0, winners: 0, required_role: "" });
  const link = (messageId: string) => `https://discord.com/channels/${w.guild.id}/${w.channels.general.id}/${messageId}`;
  const row = (over: object = {}) => tables.add(giveaways, { guildId: w.guild.id, channelId: w.channels.general.id, messageId: "555555555555555555", prize: "Nitro", winnerCount: 1, hostId: w.members.mod.id, endsAt: new Date(), entries: [], ...over });

  it("starts one with a required role saved and shown", async () => {
    const done = await perform(w, "giveaway", w.members.mod, start({ required_role: "VIP" }));
    expect(done.executed.ok).toBe(true);
    const [message] = w.discord.postsIn(w.channels.general.id);
    expect(message.embeds[0].description).toContain("**Nitro**");
    expect(tables.rows(giveaways)[0]).toMatchObject({ prize: "Nitro", winnerCount: 2, hostId: w.members.mod.id, requiredRoleId: w.roles.vip.id });
    expect(w.rest.find("PATCH", /\/messages\//)!.body.embeds[0].description).toContain(`<@&${w.roles.vip.id}>`);
    expect(done.outcome!.created).toEqual([expect.objectContaining({ kind: "message" })]);
    expect(done.outcome!.undo).toBeUndefined();
    expect(done.outcome!.summary).toContain("ZARU can't undo this");
  });

  it("keeps the prize as it was typed, on one line", async () => {
    const prize = '2 "Gold" passes · 1 month <:gem:123456789012345678>';
    const done = await perform(w, "giveaway", w.members.mod, start({ prize: ` ${prize.replace(" passes", "\n  passes")} ` }));
    expect(done.prepared.text).toBe(prize);
    expect(tables.rows(giveaways)[0]).toMatchObject({ prize });
  });

  it("checks the numbers and the prize", async () => {
    expect(await refusal(w, "giveaway", w.members.mod, start({ prize: "" }))).toMatch(/prize/);
    expect(await refusal(w, "giveaway", w.members.mod, start({ minutes: 0 }))).toMatch(/minutes/);
    expect(await refusal(w, "giveaway", w.members.mod, start({ minutes: 129_601 }))).toMatch(/90 days/);
    expect(await refusal(w, "giveaway", w.members.mod, start({ winners: 21 }))).toMatch(/20/);
    expect(await refusal(w, "giveaway", w.members.mod, start({ prize: "https://dlscord-gift.com" }))).toMatch(/scam/);
  });

  it("ends the running one, and says when there is none", async () => {
    expect(await refusal(w, "giveaway", w.members.mod, act("end"))).toMatch(/no running giveaway/);
    row({ messageId: "444444444444444444", ended: true });
    const running = row();
    const ready = await step(w, "giveaway", w.members.mod, act("end"));
    expect(ready).toMatchObject({ input: { rowId: running.id }, targets: [{ kind: "message", id: running.messageId }], irreversible: expect.any(String) });
    // the summary says which one, without the prize someone typed
    expect(ready.summary).toBe(`end the giveaway in <#${w.channels.general.id}> now and draw 1 winner: ${link(running.messageId)}`);
    w.home.addMessage(w.channels.general.id, { id: running.messageId, authorId: w.me.id });
    const done = await perform(w, "giveaway", w.members.mod, act("end"));
    expect(running.ended).toBe(true);
    expect(done.outcome!.summary).toBe(`ended the giveaway in <#${w.channels.general.id}> and posted the result; that can't be undone · ${link(running.messageId)}`);
  });

  it("asks which one when several run, and takes the one named by its prize or its message", async () => {
    const steam = row({ messageId: "444444444444444444", prize: "Steam key (50€)" });
    const nitro = row({ prize: "Nitro, 1 month" });
    const result = await say(w, "giveaway", w.members.mod, act("end"));
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining("Several giveaways are running") });
    expect((result as { candidates: Array<{ id: string }> }).candidates.map((c) => c.id)).toEqual([nitro.messageId, steam.messageId]);
    for (const named of ["steam key (50€)", "Steam", steam.messageId, link(steam.messageId)]) {
      expect((await step(w, "giveaway", w.members.mod, act("end", named))).targets, named).toEqual([expect.objectContaining({ id: steam.messageId })]);
    }
    for (const named of ["PS5", "333333333333333333"]) expect(await refusal(w, "giveaway", w.members.mod, act("end", named)), named).toMatch(/None of the giveaways/);
    // an id nobody trusted wrote is no way to name one
    expect(await refusal(w, "giveaway", w.members.mod, act("end", steam.messageId), { seenIds: new Set([w.channels.general.id]) })).toMatch(/haven't seen that id/);
    // two with the same prize: only the message tells them apart
    steam.prize = nitro.prize;
    expect(await refusal(w, "giveaway", w.members.mod, act("end", "Nitro, 1 month"))).toMatch(/Several giveaways/);
    steam.ended = true;
    expect(await refusal(w, "giveaway", w.members.mod, act("end", link(steam.messageId)))).toMatch(/None of the giveaways/);
  });

  it("rerolls the last one that ended here, pinging only the winner", async () => {
    expect(await refusal(w, "giveaway", w.members.mod, act("reroll"))).toMatch(/No giveaway has ended/);
    row({ ended: true, endsAt: new Date(1_000), entries: ["1"], prize: "older" });
    const last = row({ ended: true, entries: [w.members.member.id] });
    const done = await perform(w, "giveaway", w.members.mod, act("reroll"));
    expect(done.prepared.input).toMatchObject({ rowId: last.id });
    expect(w.discord.postsIn(w.channels.general.id)[0]).toMatchObject({ content: expect.stringContaining(`<@${w.members.member.id}>`), allowed_mentions: { users: [w.members.member.id] } });
    expect(done.outcome!.summary).toBe(`rerolled the giveaway in <#${w.channels.general.id}>: <@${w.members.member.id}> won; that can't be undone · ${link(last.messageId)}`);
    last.entries = [];
    expect(await refusal(w, "giveaway", w.members.mod, act("reroll"))).toMatch(/nobody left/);
  });

  it("asks which one to reroll while one that was ended early has its planned end ahead", async () => {
    const early = row({ messageId: "444444444444444444", ended: true, endsAt: new Date(Date.now() + 86_400_000), entries: ["1"], prize: "Steam key" });
    // alone it can only be that one
    expect((await step(w, "giveaway", w.members.mod, act("reroll"))).input).toMatchObject({ rowId: early.id });
    const last = row({ ended: true, entries: [w.members.member.id] });
    const result = await say(w, "giveaway", w.members.mod, act("reroll"));
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining("Several giveaways ended") });
    expect((result as { candidates: Array<{ id: string }> }).candidates.map((c) => c.id)).toEqual([early.messageId, last.messageId]);
    const done = await perform(w, "giveaway", w.members.mod, act("reroll", "nitro"));
    expect(done.prepared).toMatchObject({ targets: [{ id: last.messageId }], summary: expect.stringContaining(link(last.messageId)) });
    expect(done.outcome!.data).toEqual({ winner_id: w.members.member.id });
  });
});

describe("sticky_note", () => {
  const note = (text: string) => ({ channel: "general", text });
  const saved = () => w.client.stickies.get(w.channels.general.id)?.content ?? null;

  it("sets, replaces and removes the note, each undone exactly", async () => {
    const first = await perform(w, "sticky_note", w.members.mod, note("Read the rules"));
    expect(first.prepared).toMatchObject({ risk: "low", text: "Read the rules" });
    expect(saved()).toBe("Read the rules");
    const second = await perform(w, "sticky_note", w.members.mod, note("New rules"));
    // the first one can't be undone over the second
    expect(await press(w, first.row!.id, w.members.mod)).toMatchObject({ ok: false, error: expect.stringContaining("Changed since") });
    await takeBack(w, second.row!.id, w.members.mod);
    expect(saved()).toBe("Read the rules");
    const gone = await perform(w, "sticky_note", w.members.mod, note(""));
    expect(saved()).toBeNull();
    await takeBack(w, gone.row!.id, w.members.mod);
    expect(saved()).toBe("Read the rules");
  });

  it("refuses scam text, and removing a note that isn't there", async () => {
    expect(await refusal(w, "sticky_note", w.members.mod, note(""))).toMatch(/no sticky note/);
    expect(await refusal(w, "sticky_note", w.members.mod, note("https://dlscord-gift.com"))).toMatch(/scam/);
    w.client.stickies.set(w.channels.general.id, { guildId: w.away.guild.id, content: "another server's", lastMessageId: null });
    expect(await refusal(w, "sticky_note", w.members.mod, note(""))).toMatch(/no sticky note/);
  });
});

describe("tag", () => {
  const save = (over: object = {}) => ({ action: "save", name: "Big Rules", text: "Be kind", ...over });

  it("saves under the name /tag gives it; undoing a new text puts the old one back with its author", async () => {
    tables.add(customTags, { guildId: w.guild.id, name: "big-rules", content: "Old text", authorId: w.members.owner.id });
    const done = await perform(w, "tag", w.members.mod, save());
    expect(done.prepared).toMatchObject({ risk: "low", text: "Be kind", warnings: [expect.stringContaining("already a tag")] });
    expect(tables.rows(customTags)).toEqual([expect.objectContaining({ name: "big-rules", content: "Be kind" })]);
    await takeBack(w, done.row!.id, w.members.mod);
    expect(tables.rows(customTags)).toEqual([expect.objectContaining({ content: "Old text", authorId: w.members.owner.id })]);
  });

  it("deletes one and puts it back; a new one is undone by deleting it", async () => {
    const made = await perform(w, "tag", w.members.mod, save());
    await takeBack(w, made.row!.id, w.members.mod);
    expect(tables.rows(customTags)).toEqual([]);
    expect(await refusal(w, "tag", w.members.mod, save({ action: "delete", text: "" }))).toMatch(/no tag/);
    await perform(w, "tag", w.members.mod, save());
    const gone = await perform(w, "tag", w.members.mod, save({ action: "delete", text: "" }));
    expect(tables.rows(customTags)).toEqual([]);
    await takeBack(w, gone.row!.id, w.members.mod);
    expect(tables.rows(customTags)).toEqual([expect.objectContaining({ content: "Be kind" })]);
  });

  it("names it in quotes, for whoever reads the step", async () => {
    const saved = await perform(w, "tag", w.members.mod, save());
    expect([saved.prepared.summary, saved.outcome!.summary]).toEqual(['save the tag "big-rules"', 'saved the tag "big-rules", which members post with "/tag get big-rules"']);
    const gone = await perform(w, "tag", w.members.mod, save({ action: "delete", text: "" }));
    expect([gone.prepared.summary, gone.outcome!.summary]).toEqual(['delete the tag "big-rules"', 'deleted the tag "big-rules"']);
    const back = await takeBack(w, gone.row!.id, w.members.mod);
    expect([back.prepared.summary, back.outcome!.summary]).toEqual(['put the tag "big-rules" back', 'put the tag "big-rules" back']);
  });

  it("finds a tag /tag stored with spaces, and changes and deletes that one", async () => {
    tables.add(customTags, { guildId: w.guild.id, name: "big rules", content: "Old text", authorId: w.members.owner.id });
    const stored = () => tables.rows(customTags).map((r) => [r.name, r.content, r.authorId]);
    const old = ["big rules", "Old text", w.members.owner.id];
    const saved = await perform(w, "tag", w.members.mod, save());
    expect(saved.prepared).toMatchObject({ summary: 'replace the text of the tag "big rules"', warnings: [expect.stringContaining("already a tag")] });
    expect(saved.outcome!.summary).toContain('"/tag get big rules"');
    expect(stored()).toEqual([["big rules", "Be kind", w.members.mod.id]]);
    await takeBack(w, saved.row!.id, w.members.mod);
    expect(stored()).toEqual([old]);
    const gone = await perform(w, "tag", w.members.mod, save({ action: "delete", name: "?Big Rules", text: "" }));
    expect(stored()).toEqual([]);
    await takeBack(w, gone.row!.id, w.members.mod);
    expect(stored()).toEqual([old]);
  });

  it("never takes a text that pings everyone or a role", async () => {
    for (const text of PINGS) expect(await refusal(w, "tag", w.members.owner, save({ text }))).toMatch(/ping/);
    expect(await refusal(w, "tag", w.members.owner, save({ text: "https://dlscord-gift.com" }))).toMatch(/scam/);
    expect(await refusal(w, "tag", w.members.owner, save({ name: "?!" }))).toMatch(/letters or numbers/);
    expect(tables.rows(customTags)).toEqual([]);
  });
});

describe("auto_response", () => {
  const add = (over: object = {}) => ({ action: "add", trigger: "Good  Morning", reply: "Hello {username}!", match: "contains", ...over });

  it("saves the trigger as matching reads it, and is undone by removing it", async () => {
    const done = await perform(w, "auto_response", w.members.admin, add());
    expect(done.prepared).toMatchObject({ risk: "low", text: "good morning → Hello {username}!" });
    expect(tables.rows(autoResponses)).toEqual([expect.objectContaining({ trigger: "good morning", reply: "Hello {username}!", match: "contains" })]);
    await takeBack(w, done.row!.id, w.members.admin);
    expect(tables.rows(autoResponses)).toEqual([]);
  });

  it("puts a replaced or removed reply back as it was", async () => {
    tables.add(autoResponses, { guildId: w.guild.id, trigger: "good morning", reply: "Morning.", match: "exact", createdBy: w.members.owner.id });
    const changed = await perform(w, "auto_response", w.members.admin, add());
    expect(changed.prepared.warnings).toEqual([expect.stringContaining("replaced")]);
    await takeBack(w, changed.row!.id, w.members.admin);
    expect(tables.rows(autoResponses)).toEqual([expect.objectContaining({ reply: "Morning.", match: "exact", createdBy: w.members.owner.id })]);
    const gone = await perform(w, "auto_response", w.members.admin, add({ action: "remove", reply: "" }));
    expect(tables.rows(autoResponses)).toEqual([]);
    await takeBack(w, gone.row!.id, w.members.admin);
    expect(tables.rows(autoResponses)).toEqual([expect.objectContaining({ reply: "Morning." })]);
  });

  it("never takes a reply that pings everyone or a role", async () => {
    for (const reply of PINGS) expect(await refusal(w, "auto_response", w.members.owner, add({ reply }))).toMatch(/ping/);
    expect(await refusal(w, "auto_response", w.members.owner, add({ trigger: "x" }))).toMatch(/2 characters/);
    expect(await refusal(w, "auto_response", w.members.mod, add())).toMatch(/admin/i);
  });
});

describe("feed", () => {
  const follow = (over: object = {}) => ({ action: "add", kind: "youtube", source: "@somebody", channel: "general", ping_role: "", ...over });
  const rss = (source: string) => follow({ kind: "rss", source });

  it("follows an account at once and an RSS address after a card; both undone by removing exactly that feed", async () => {
    tables.add(feedSubscriptions, { guildId: w.guild.id, channelId: w.channels.general.id, kind: "youtube", source: "@other", label: "Other", createdBy: w.members.admin.id });
    const done = await perform(w, "feed", w.members.admin, follow());
    expect(done.prepared.risk).toBe("low");
    expect(tables.rows(feedSubscriptions)).toHaveLength(2);
    await takeBack(w, done.row!.id, w.members.admin);
    expect(tables.rows(feedSubscriptions)).toEqual([expect.objectContaining({ source: "@other" })]);
    expect(await step(w, "feed", w.members.admin, rss("https://news.example.com/rss"))).toMatchObject({ risk: "confirm", warnings: [expect.stringContaining("fetch")] });
  });

  it("refuses private and non-http addresses", async () => {
    for (const source of ["http://127.0.0.1/feed", "http://10.0.0.5:8080/", "http://[::1]/", "http://169.254.169.254/latest", "file:///etc/passwd", "ftp://news.example.com/a", "news.example.com/rss", "javascript:alert(1)"]) {
      expect(await refusal(w, "feed", w.members.admin, rss(source))).toMatch(/public http/);
    }
    expect(await refusal(w, "feed", w.members.admin, follow({ source: "file:///etc/passwd" }))).toMatch(/https/);
  });

  it("pings only a role the asker could ping there", async () => {
    w.home.setPerms(w.roles.admin.id, ["ManageGuild", "ManageRoles"]);
    expect(await refusal(w, "feed", w.members.admin, follow({ ping_role: "VIP" }))).toMatch(/can't ping/);
    const news = w.home.addRole({ name: "News", position: 1, mentionable: true });
    await perform(w, "feed", w.members.admin, follow({ ping_role: "News" }));
    expect(tables.rows(feedSubscriptions)).toEqual([expect.objectContaining({ pingRoleId: news.id })]);
  });

  it("removes the one it named; the Undo follows it again without repeating old posts", async () => {
    const saved = { guildId: w.guild.id, channelId: w.channels.general.id, kind: "twitch", source: "streamer", label: "Streamer", seenIds: ["1", "2"], createdBy: w.members.owner.id };
    tables.add(feedSubscriptions, saved);
    tables.add(feedSubscriptions, { ...saved, channelId: w.channels.staff.id });
    expect(await refusal(w, "feed", w.members.admin, follow({ action: "remove", kind: "twitch", source: "streamer", channel: "" }))).toMatch(/Several/);
    const done = await perform(w, "feed", w.members.admin, follow({ action: "remove", kind: "twitch", source: "streamer" }));
    expect(tables.rows(feedSubscriptions)).toEqual([expect.objectContaining({ channelId: w.channels.staff.id })]);
    await takeBack(w, done.row!.id, w.members.admin);
    expect(tables.rows(feedSubscriptions).at(-1)).toMatchObject(saved);
  });

  it("only learns what is there again when a feed had announced more than its undo can carry", async () => {
    const many = Array.from({ length: 101 }, (_, i) => `item-${i}`);
    for (const [kind, seenIds, kept] of [["rss", many, []], ["bluesky", many.slice(1), many.slice(1)], ["twitch", many, many.slice(1)]] as const) {
      const source = kind === "rss" ? "https://news.example.com/rss" : "somebody";
      tables.add(feedSubscriptions, { guildId: w.guild.id, channelId: w.channels.general.id, kind, source, label: "Some feed", seenIds, lastCheckedAt: new Date(), createdBy: "1" });
      const done = await perform(w, "feed", w.members.admin, follow({ action: "remove", kind, source: "Some feed" }));
      await takeBack(w, done.row!.id, w.members.admin);
      // never checked and nothing seen: its first check posts nothing
      expect(tables.rows(feedSubscriptions).at(-1), kind).toMatchObject({ kind, seenIds: kept, lastCheckedAt: null });
    }
  });

  it("isn't undone once someone moved it, changed its text or its ping", async () => {
    for (const change of [{ channelId: "123456789012345678" }, { pingRoleId: "123456789012345678" }, { template: "New: {title}" }]) {
      const done = await perform(w, "feed", w.members.admin, follow());
      const made = tables.rows(feedSubscriptions)[0]!;
      const before = { ...made };
      Object.assign(made, change);
      expect(await press(w, done.row!.id, w.members.admin), Object.keys(change)[0]).toMatchObject({ ok: false, error: expect.stringContaining("someone changed that feed") });
      Object.assign(made, before);
      await takeBack(w, done.row!.id, w.members.admin);
      expect(tables.rows(feedSubscriptions)).toEqual([]);
    }
    // an action from before this was written down is still undone
    const { id } = tables.add(feedSubscriptions, { guildId: w.guild.id, channelId: w.channels.general.id, kind: "youtube", source: "@old", label: "Old", createdBy: "1" });
    expect((await feed.prepareUndo!({ do: "remove", id }, await contextFor(w, w.members.admin))).input).toEqual({ do: "remove", id });
  });
});

describe("feed, removing one of several", () => {
  const remove = (over: object = {}) => ({ action: "remove", kind: "twitch", source: "streamer", channel: "", ping_role: "", ...over });
  const follow = (channelId: string) => tables.add(feedSubscriptions, { guildId: w.guild.id, channelId, kind: "twitch", source: "streamer", label: "Streamer", createdBy: "1" }).id as number;

  it("offers them by the feed's own name, without the channels they post in", async () => {
    const ids = [follow(w.channels.general.id), follow(w.channels.staff.id)];
    const result = await say(w, "feed", w.members.admin, remove());
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining("name the channel") });
    expect((result as { candidates: unknown }).candidates).toEqual(ids.map((id) => ({ id: String(id), label: "Streamer" })));
  });

  it("finds one by any way its address is written", async () => {
    const add = (kind: string, source: string) => tables.add(feedSubscriptions, { guildId: w.guild.id, channelId: w.channels.general.id, kind, source, label: "Its name", createdBy: "1" }).id as number;
    const rows = { rss: add("rss", "https://news.example.com/rss/"), twitch: add("twitch", "streamer"), kick: add("kick", "kicker"), bluesky: add("bluesky", "someone.bsky.social") };
    for (const [kind, ...typed] of [
      ["rss", "https://news.example.com/rss", "https://News.example.com/rss/"],
      ["twitch", "https://www.twitch.tv/Streamer", "@streamer"],
      ["kick", "https://kick.com/kicker/", "@Kicker"],
      ["bluesky", "https://bsky.app/profile/someone.bsky.social", "@someone.bsky.social", "someone"],
    ] as Array<[keyof typeof rows, ...string[]]>) {
      for (const source of typed) expect((await step(w, "feed", w.members.admin, remove({ kind, source }))).input, source).toMatchObject({ id: rows[kind] });
    }
    expect(await refusal(w, "feed", w.members.admin, remove({ source: "https://www.twitch.tv/other" }))).toMatch(/No Twitch feed matches/i);
  });

  it("knows only the feeds of channels the asker can see, or that are gone", async () => {
    w.home.setPerms(w.roles.admin.id, ["ManageGuild"]);
    const hidden = follow(w.channels.vault.id);
    expect(await refusal(w, "feed", w.members.admin, remove())).toMatch(/No Twitch feed matches/i);
    expect(await step(w, "feed", w.members.owner, remove())).toMatchObject({ input: { id: hidden } });
    const gone = follow("123456789012345678");
    expect(await step(w, "feed", w.members.admin, remove())).toMatchObject({ input: { id: gone } });
    // ZARU losing sight of a channel doesn't keep a feed there for ever: Discord hides from ZARU who may see it, so
    // that takes someone who may see everything
    w.home.setOverwrites(w.channels.general.id, [{ id: w.roles.zaru.id, deny: ["ViewChannel"] }]);
    tables.rows(feedSubscriptions).splice(0);
    const lost = follow(w.channels.general.id);
    expect(await refusal(w, "feed", w.members.admin, remove(), { channel: w.channels.staff })).toMatch(/No Twitch feed matches/i);
    expect(await step(w, "feed", w.members.owner, remove(), { channel: w.channels.staff })).toMatchObject({ input: { id: lost } });
  });
});

describe("ticket_panel", () => {
  it("needs topics, posts the panel, and is undone by deleting it", async () => {
    expect(await refusal(w, "ticket_panel", w.members.admin, { channel: "general" })).toMatch(/topics/);
    w.live().features.ticketTopics = [{ name: "Help", emoji: null, description: null }];
    // no category, or one deleted since: no ticket could open
    for (const id of [null, "123456789012345678"]) {
      w.live().features.ticketCategoryId = id;
      expect(await refusal(w, "ticket_panel", w.members.admin, { channel: "general" })).toMatch(/ticket_category setting/);
    }
    w.live().features.ticketCategoryId = w.channels.category.id;
    const done = await perform(w, "ticket_panel", w.members.admin, { channel: "general" });
    expect(done.prepared.risk).toBe("low");
    expect(done.executed.ok).toBe(true);
    const { id } = done.outcome!.created![0]!;
    await takeBack(w, done.row!.id, w.members.admin);
    expect(w.rest.find("DELETE", new RegExp(`/messages/${id}$`))).toBeDefined();
  });
});
