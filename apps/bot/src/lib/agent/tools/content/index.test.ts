import { ChannelType } from "discord.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { autoResponses, customTags, feedSubscriptions, giveaways, scheduledPosts } from "@knox/db";
import { riskForEffect } from "../../policy.js";
import { createRegistry, validateToolDefinition } from "../../registry.js";
import { clearAgentRuntimeForTests } from "../../runtime.js";
import { contextFor } from "../../testing/fakes.js";
import { RISK_ORDER, type JsonObject } from "../../types.js";
import { CONTENT_TOOLS } from "./index.js";
import { addEmoji, contentWorld, perform, picture, press, step, toolNamed, type ContentWorld } from "./testing/harness.js";
import { memoryTables, type Tables } from "./testing/tables.js";

vi.mock("../../../../config/save-settings.js", async (original) => ({ ...(await original<object>()), persistGuildSettings: (await import("./testing/settings.js")).saveInPlace }));
vi.mock("../../../../modules/alerts/commands/feed.js", async (original) => ({ ...(await original<object>()), resolveSource: vi.fn(async (_kind: string, input: string) => ({ source: input, label: input, seen: [] })) }));
vi.mock("../../../assistant/image.js", async (original) => ({ ...(await original<object>()), downloadImage: vi.fn(async () => ({ bytes: Buffer.from("png"), type: "image/png" })) }));

const NAMES = [
  "adjust_economy", "auto_response", "block_words", "create_event", "create_poll", "emoji", "feed", "giveaway", "invite", "message_action", "schedule_post", "security_action",
  "send_embed", "send_message", "server_setting", "sticky_note", "tag", "ticket_panel", "zaru_channel_setting", "zaru_role_setting", "zaru_switch", "zaru_text",
];

let w: ContentWorld;
let tables: Tables;
beforeEach(() => {
  w = contentWorld();
  tables = memoryTables(w);
});
afterEach(clearAgentRuntimeForTests);

describe("the content tools", () => {
  it("are these 22, and all of them are valid", () => {
    expect(CONTENT_TOOLS.map((t) => t.name).sort()).toEqual(NAMES);
    for (const tool of CONTENT_TOOLS) expect(validateToolDefinition(tool), tool.name).toEqual([]);
    expect(() => createRegistry(CONTENT_TOOLS, { env: {} })).not.toThrow();
  });

  it("belong to people with a rank, and change things only in agent mode", () => {
    for (const tool of CONTENT_TOOLS) {
      expect(["mod", "admin", "owner"], tool.name).toContain(tool.minRank);
      expect(tool.modes, tool.name).toEqual(["agent"]);
      expect(tool.risk, tool.name).not.toBe("read");
    }
  });
});

/** one or more calls per tool that work on the standard server; set up what they need first */
const CALLS: Array<[name: string, input: () => JsonObject]> = [
  ["send_message", () => ({ channel: "general", text: "hi", reply_to: "", silent: false })],
  ["send_embed", () => ({ channel: "general", title: "T", text: "hi", color: "", image_url: "", fields: [] })],
  ["create_poll", () => ({ channel: "general", question: "Q?", answers: ["a", "b"], hours: 1, multi_select: false })],
  ["message_action", () => ({ message: w.home.addMessage(w.channels.general.id, { authorId: w.members.member.id }), action: "pin", emoji: "" })],
  ["schedule_post", () => ({ action: "create", channel: "general", text: "hi", repeat: "hourly", first_at: "", id: 0 })],
  ["schedule_post", () => ({ action: "remove", channel: "", text: "", repeat: "daily", first_at: "", id: tables.add(scheduledPosts, { guildId: w.guild.id, channelId: w.channels.general.id, content: "x", repeat: "daily", nextRunAt: new Date(), createdBy: "1" }).id as number })],
  ["giveaway", () => ({ action: "start", channel: "general", prize: "Nitro", minutes: 5, winners: 1, required_role: "" })],
  ["giveaway", () => (tables.add(giveaways, { guildId: w.guild.id, channelId: w.channels.general.id, messageId: "555555555555555555", prize: "x", winnerCount: 1, hostId: "1", endsAt: new Date(), ended: true, entries: [w.members.member.id] }), { action: "reroll", channel: "general", prize: "", minutes: 0, winners: 0, required_role: "" })],
  ["sticky_note", () => ({ channel: "general", text: "hi" })],
  ["tag", () => ({ action: "save", name: "rules", text: "hi" })],
  ["tag", () => (tables.add(customTags, { guildId: w.guild.id, name: "rules", content: "x", authorId: "1" }), { action: "delete", name: "rules", text: "" })],
  ["auto_response", () => ({ action: "add", trigger: "hello", reply: "hi", match: "exact" })],
  ["auto_response", () => (tables.add(autoResponses, { guildId: w.guild.id, trigger: "hello", reply: "hi", match: "exact", createdBy: "1" }), { action: "remove", trigger: "hello", reply: "", match: "exact" })],
  ["feed", () => ({ action: "add", kind: "twitch", source: "someone", channel: "general", ping_role: "" })],
  ["feed", () => (tables.add(feedSubscriptions, { guildId: w.guild.id, channelId: w.channels.general.id, kind: "twitch", source: "someone", label: "someone", createdBy: "1" }), { action: "remove", kind: "twitch", source: "someone", channel: "", ping_role: "" })],
  ["ticket_panel", () => (Object.assign(w.live().features, { ticketTopics: [{ name: "Help", emoji: null, description: null }], ticketCategoryId: w.channels.category.id }), { channel: "general" })],
  ["create_event", () => ({ name: "Party", start: new Date(Date.now() + 9_000_000).toISOString(), minutes: 60, channel: "", location: "here", description: "" })],
  ["server_setting", () => ({ setting: "verification", value: "high" })],
  ["server_setting", () => ({ setting: "name", value: "New name" })],
  ["server_setting", () => ({ setting: "icon", value: "" })],
  ["block_words", () => ({ action: "add", words: ["badword"] })],
  ["block_words", () => (w.live().moderation.blockedWords.push("badword"), { action: "clear", words: [] })],
  ["security_action", () => ({ action: "lockdown", hours: 0, reason: "raid" })],
  ["security_action", () => ({ action: "raid_mode_on", hours: 0, reason: "" })],
  ["security_action", () => ({ action: "pause_dms", hours: 1, reason: "" })],
  ["security_action", () => ((w.incidents.invites_disabled_until = new Date(Date.now() + 3_600_000).toISOString()), { action: "resume_invites", hours: 0, reason: "" })],
  ["emoji", () => ({ action: "add", name: "cat", image_url: "" })],
  ["emoji", () => (addEmoji(w, "dog"), { action: "delete", name: "dog", image_url: "" })],
  ["invite", () => ({ channel: "general", max_age_minutes: 60, max_uses: 0 })],
  ["zaru_channel_setting", () => ({ name: "log_channel", value: "off" })],
  ["zaru_channel_setting", () => ({ name: "counting_channel", value: "general" })],
  ["zaru_role_setting", () => ({ name: "auto_role", value: w.home.addRole({ name: "Newcomer", position: 1 }).id })],
  ["zaru_switch", () => ({ name: "community", on: false })],
  ["zaru_text", () => ({ name: "goodbye_message", text: "Bye {user}" })],
  ["adjust_economy", () => ({ member: w.members.member.id, kind: "bank", amount: 200_000 })],
];

describe("every call", () => {
  it("is covered here for every tool", () => {
    expect([...new Set(CALLS.map(([name]) => name))].sort()).toEqual(NAMES);
  });

  it.each(CALLS.map(([name, input], i) => [`${name} (${i})`, name, input] as const))("%s says what it does, never below its effect's risk, and prepares the same step twice", async (_label, name, input) => {
    const raw = input();
    const opts = { attachments: [picture(w.members.admin)] };
    const writes = () => w.rest.writes().length + w.db.writes.length;
    const before = writes();
    // the tool's own answer, before the step layer raises a risk that is too low
    const tool = toolNamed(name);
    const own = await tool.prepare(tool.input.parse(raw), await contextFor(w, w.members.admin, opts));
    expect(own.effect).toBeDefined();
    expect(RISK_ORDER[own.risk]).toBeGreaterThanOrEqual(RISK_ORDER[riskForEffect(own.effect!)]);
    const first = await step(w, name, w.members.admin, raw, opts);
    expect(first.targets.length).toBeGreaterThan(0);
    // the check right before it runs must find the same things
    const second = await step(w, name, w.members.admin, raw, opts);
    expect(second.targets.map((t) => t.id)).toEqual(first.targets.map((t) => t.id));
    expect(second.risk).toBe(first.risk);
    // looking never changes anything
    expect(writes()).toBe(before);
  });

  it.each([
    ["send_message", () => ({ channel: "general", text: "hi", reply_to: "", silent: false })],
    ["zaru_switch", () => ({ name: "levels", on: true })],
    ["invite", () => ({ channel: "general", max_age_minutes: 60, max_uses: 0 })],
  ] as Array<[string, () => JsonObject]>)("%s's Undo says what it does too", async (name, input) => {
    if (name === "zaru_switch") w.live().features.levelsEnabled = false;
    const done = await perform(w, name, w.members.admin, input());
    const reverse = await press(w, done.row!.id, w.members.admin);
    expect(reverse).toMatchObject({ ok: true, prepared: { effect: { grants: false } } });
  });
});

it("works in a thread and an announcement channel too", async () => {
  w.home.addChannel({ name: "news", type: ChannelType.GuildAnnouncement });
  for (const channel of ["news", "open-thread"]) expect((await step(w, "send_message", w.members.admin, { channel, text: "hi", reply_to: "", silent: false })).risk).toBe("low");
});
