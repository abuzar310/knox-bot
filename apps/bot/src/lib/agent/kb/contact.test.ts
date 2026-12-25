// The way from an answer to a person: the button, the form with the member's own words, the limits, tickets and modmail.
import { ComponentType, type GuildMember } from "discord.js";
import { tickets } from "@knox/db";
import { STARTER_TOPICS, kbSettingsSchema } from "@knox/config";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TurnEnd, TurnStart } from "../areas/types.js";
import { createRegistry } from "../registry.js";
import { clearAgentRuntimeForTests, setAgentRuntime } from "../runtime.js";
import { contextFor, createWorld, type World } from "../testing/fakes.js";
import { contactStaff } from "../tools/read/kb.js";
import { handleAgentPress } from "../ui/buttons.js";
import { knowledge as area } from "../areas/knowledge.js";
import { keepWords, mayHaveLine, resetContactForTests, underAnswer } from "./contact.js";
import { notesOf, setKbRuntime } from "./runtime.js";
import { useMemoryKb } from "./testing/memory-kb.js";
import { topicsOf } from "./topics.js";

const claude = vi.hoisted(() => ({ blocked: false }));
vi.mock("../../claude.js", async (original) => ({ ...(await original<typeof import("../../claude.js")>()), blockedFor: () => (claude.blocked ? "budget" : null) }));
const modmail = vi.hoisted(() => ({ accepts: vi.fn(async () => true), open: vi.fn(), thread: vi.fn((): unknown => null), remember: vi.fn() }));
vi.mock("../../../modules/community/lib/modmail.js", () => ({ modmailAccepts: modmail.accepts, openModmail: modmail.open, openThreadFor: modmail.thread, rememberChoice: modmail.remember }));

const beforeTurn = (turn: TurnStart) => area.before!(turn);
let w: World;
let kb: ReturnType<typeof useMemoryKb>;
let member: GuildMember;
beforeEach(() => {
  w = createWorld();
  kb = useMemoryKb();
  member = w.members.member;
  w.settings.features.ticketCategoryId = w.channels.category.id;
  setAgentRuntime({ registry: createRegistry([contactStaff]), store: w.store });
});
afterEach(() => {
  resetContactForTests();
  clearAgentRuntimeForTests();
  setKbRuntime(null);
  vi.useRealTimers();
  vi.clearAllMocks();
  modmail.accepts.mockResolvedValue(true);
  modmail.thread.mockReturnValue(null);
  claude.blocked = false;
});

const turnBy = async (who: GuildMember, over: object = {}): Promise<string> => {
  const id = `turn${Math.random().toString(36).slice(2, 10)}`;
  await w.store.turns.start({ id, guildId: w.guild.id, channelId: w.channels.general.id, userId: who.id, mode: "answer", entry: "mention", parentTurnId: null, question: "[again] my boost role is missing" });
  await w.store.turns.finish(id, w.guild.id, { status: "answered", answer: "Boost roles come after an hour.", model: null, requests: 1, tools: [], webSearches: 0, costUsd: 0, tainted: false, sensitive: false, planId: null, ms: 1, ...over });
  return id;
};
const press = async (ref: string, about = "question", who = member) => {
  const button = w.discord.pressButton({ member: who, channel: w.channels.general, customId: `knox:ai:kb:staff:${ref}:${about}` });
  await handleAgentPress(button.interaction, w.client);
  return button;
};
const send = async (ref: string, words: string, who: "staff" | "admins" | null = "staff", by = member) => {
  const form = w.discord.sendForm({ member: by, channel: w.channels.general, customId: `knox:ai:kb:send:${ref}:question`, fields: { words, ...(who ? { who: { type: ComponentType.StringSelect, values: [who] } } : {}) } });
  await handleAgentPress(form.interaction, w.client);
  return form.seen().at(-1)?.content ?? "";
};
const parts = (form: any): any[] => form.components.map((row: any) => ({ ...row.component, description: row.description }));
const ticketChannels = () => [...w.guild.channels.cache.values()].filter((channel) => /ticket/.test(channel.name));

describe("contact_staff", () => {
  it("only leaves a note that there is a way, and says when there is none", async () => {
    const ctx = await contextFor(w, member, { turnId: "t1" });
    const outcome = await contactStaff.execute({ input: { about: "appeal" }, summary: "", risk: "read", targets: [] }, ctx);
    expect(outcome).toMatchObject({ summary: expect.stringMatching(/^A Talk to staff button will be under your answer\./), sensitive: false });
    expect(notesOf("t1")).toEqual(expect.objectContaining({ contact: "appeal" }));
    expect(ticketChannels()).toEqual([]);
    w.settings.features.ticketCategoryId = null;
    modmail.accepts.mockResolvedValue(false);
    expect((await contactStaff.execute({ input: { about: "appeal" }, summary: "", risk: "read", targets: [] }, await contextFor(w, member, { turnId: "t2" }))).summary).toMatch(/no ticket or modmail here/);
    expect(notesOf("t2")).toEqual({});
  });

  it("puts one button under the answer, never two", async () => {
    const end = (toolsUsed: string[], over: object = {}) => ({ turnId: "t1", mode: "answer", settings: w.settings, result: { toolsUsed }, ...over }) as unknown as TurnEnd;
    await contactStaff.execute({ input: { about: "report" }, summary: "", risk: "read", targets: [] }, await contextFor(w, member, { turnId: "t1" }));
    expect(underAnswer(end(["contact_staff"]))!.rows[0]!.toJSON().components).toMatchObject([{ custom_id: "knox:ai:kb:staff:t1:report", label: "Talk to staff" }]);
    expect(underAnswer(end(["contact_staff", "staff_list"]))!.rows).toHaveLength(1);
    expect(underAnswer(end([], { turnId: "other" }))).toBeNull();
  });

  it("also goes under an answer that named the staff, where members can open tickets", () => {
    const end = (over: object = {}) => ({ turnId: "t3", mode: "answer", settings: w.settings, result: { toolsUsed: ["staff_list"] }, ...over }) as unknown as TurnEnd;
    expect(underAnswer(end())!.rows[0]!.toJSON().components).toMatchObject([{ custom_id: "knox:ai:kb:staff:t3:question" }]);
    expect(underAnswer(end({ mode: "agent" }))).toBeNull();
    w.settings.features.ticketCategoryId = null;
    expect(underAnswer(end())).toBeNull();
  });
});

describe("the form", () => {
  it("holds the asker's own words, and nobody else's press sees them", async () => {
    const ref = await turnBy(member);
    const [words, who] = parts((await press(ref)).form());
    expect(words).toMatchObject({ custom_id: "words", value: "my boost role is missing", max_length: 500 });
    expect(who.options.map((one: any) => [one.value, !!one.default])).toEqual([["staff", true], ["admins", false]]);
    expect(parts((await press(ref, "about_staff")).form())[1].options.find((one: any) => one.default).value).toBe("admins");
    expect(parts((await press(ref, "question", w.members.vip)).form())[0].value).toBeUndefined();
    expect(parts((await press("gone123")).form())[0].value).toBeUndefined();
  });

  it("offers admins only where that can be kept, and says otherwise who will see it", async () => {
    w.home.setConfig({ permissionRows: [{ roleId: w.roles.mod.id, rank: "mod" }] });
    const only = parts((await press("x")).form());
    expect(only).toHaveLength(1);
    expect(only[0].description).toMatch(/All staff see this/);
    w.home.setConfig({ permissionRows: [{ roleId: w.roles.admin.id, rank: "admin" }] });
    w.settings.features.ticketCategoryId = null;
    expect(parts((await press("x")).form())).toHaveLength(1);
  });

  it("keeps words that are stored nowhere for a quarter of an hour", async () => {
    const at = { guildId: w.guild.id, userId: member.id, text: "please unban me", channelId: w.channels.general.id, messageId: null };
    expect(parts((await press(keepWords(at))).form())[0].value).toBe("please unban me");
    expect(parts((await press(keepWords(at, Date.now() - 16 * 60_000))).form())[0].value).toBeUndefined();
  });
});

describe("sending it", () => {
  it("opens a ticket with the member's words, where they asked and what ZARU said", async () => {
    const ref = await turnBy(member);
    expect(await send(ref, "My boost role is still missing")).toMatch(/^Sent\. Staff can see it, here: <#\d+>$/);
    const [channel] = ticketChannels();
    const [first] = w.discord.postsIn(channel!.id);
    expect(first.embeds[0].description).toBe("My boost role is still missing");
    expect(first.embeds[1]).toMatchObject({ description: expect.stringContaining(`<#${w.channels.general.id}>`), fields: [{ name: "What ZARU answered", value: "Boost roles come after an hour." }] });
  });

  it("shows no answer that was not for everyone, and nothing of another person's turn", async () => {
    await send(await turnBy(member, { sensitive: true }), "help me please");
    expect(JSON.stringify(w.discord.postsIn(ticketChannels()[0]!.id))).not.toContain("Boost roles");
    await send(await turnBy(w.members.vip), "help me please", "staff", w.members.mod2);
    expect(JSON.stringify(w.discord.postsIn(ticketChannels()[1]!.id))).not.toMatch(/Boost roles|boost role/);
  });

  it("for admins only: neither the mods nor the channel's name know of it", async () => {
    expect(await send(await turnBy(member), "a mod is unfair to me", "admins")).toMatch(/^Sent\. Only admins can see it/);
    const [channel] = ticketChannels();
    expect(channel).toMatchObject({ name: "admin-ticket", topic: "Ticket · admins only" });
    expect("permissionOverwrites" in channel! && channel.permissionOverwrites.cache.has(w.roles.mod.id)).toBe(false);
    expect(w.discord.postsIn(channel!.id)[0].content).not.toContain(w.roles.mod.id);
    expect(w.db.writes.find((write) => write.table === tickets)!.values).toMatchObject({ audience: "admins" });
    // the admin role is gone from ZARU's settings meanwhile: nothing goes to the mods instead
    resetContactForTests();
    w.home.setConfig({ permissionRows: [{ roleId: w.roles.mod.id, rank: "mod" }] });
    expect(await send("x", "a mod is unfair to me", "admins")).toMatch(/nothing was sent/);
    expect(ticketChannels()).toHaveLength(1);
  });

  it("goes one at a time, half an hour apart, three a day, and says so to the sender alone", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
    const ref = await turnBy(member);
    const both = await Promise.all([send(ref, "first words"), send(ref, "second words")]);
    expect(both.filter((line) => line.startsWith("Sent"))).toHaveLength(1);
    const again = await press(ref);
    expect(again.form()).toBeNull();
    expect(again.seen()).toMatchObject([{ content: expect.stringMatching(/^You just sent one/), alone: true }]);
    for (let n = 0; n < 2; n++) {
      vi.setSystemTime(Date.now() + 31 * 60_000);
      expect(await send(ref, "once more please")).toMatch(/^Sent/);
    }
    vi.setSystemTime(Date.now() + 31 * 60_000);
    expect(await send(ref, "once more please")).toMatch(/^That's 3 in a day/);
    vi.setSystemTime(Date.now() + 24 * 3_600_000);
    expect(await send(ref, "once more please")).toMatch(/^Sent/);
    vi.setSystemTime(Date.now() + 31 * 60_000);
    w.db.rows.set(tickets, [{ id: 1 }]);
    expect((await press(ref)).seen()).toMatchObject([{ content: expect.stringContaining("You already have **1** open ticket"), alone: true }]);
  });

  it("that failed doesn't count, and gives the words back", async () => {
    w.rest.fail("POST", /^\/guilds\/\d+\/channels$/, 50013);
    expect(await send("x", "my words")).toMatch(/couldn't create your ticket/);
    expect((await press("x")).form()).not.toBeNull();
  });

  it("goes by modmail where there are no tickets, and says when their DMs are closed", async () => {
    w.settings.features.ticketCategoryId = null;
    const posted: any[] = [];
    modmail.open.mockResolvedValue({ row: { id: 1 }, thread: { id: "77", send: async (body: unknown) => void posted.push(body) } });
    const ref = await turnBy(member);
    expect(await send(ref, "My boost role is missing", null)).toBe("Sent. Staff answer in your DMs with me.");
    expect(posted[0].embeds[0].data.description).toBe("My boost role is missing");
    expect(posted[0].allowedMentions).toMatchObject({ parse: [] });
    expect(w.discord.dmsTo(member.id)[0]!.content).toContain("Your message reached");
    expect(modmail.remember).toHaveBeenCalledWith(w.client, member.id, w.guild.id);
    resetContactForTests();
    w.rest.fail("POST", /^\/users\/@me\/channels$/, 50007);
    vi.spyOn(member.user, "send").mockRejectedValue(new Error("closed"));
    expect(await send(ref, "My boost role is missing", null)).toMatch(/your DMs are closed/);
    expect(posted.at(-1).content).toMatch(/DMs are closed/);
    // an open conversation is never named: a member can't open its thread
    resetContactForTests();
    modmail.thread.mockReturnValue({ id: 5 });
    expect(await send(ref, "again please", null)).toBe("You already have one open. Reply to ZARU's DM and staff will see it.");
  });

  it("says what to do when the thread opened without their words", async () => {
    w.settings.features.ticketCategoryId = null;
    modmail.open.mockResolvedValue({ row: { id: 1 }, thread: { id: "77", send: async () => Promise.reject(new Error("no")) } });
    expect(await send(await turnBy(member), "My boost role is missing", null)).toMatch(/Send it to me as a DM/);
    expect(modmail.remember).toHaveBeenCalled();
  });

  it("marks a stored question as with staff", async () => {
    const question = await kb.store.questions.note({ guildId: w.guild.id, channelId: w.channels.general.id, messageId: "5".repeat(18), userId: member.id, turnId: null, question: "where is my role", gist: "", outcome: "unanswered", posted: true });
    expect(parts((await press(`q-${question!.id}`)).form())[0].value).toBe("where is my role");
    await send(`q-${question!.id}`, "where is my role");
    expect(await kb.store.questions.get(w.guild.id, question!.id)).toMatchObject({ outcome: "to_staff", handoffAt: expect.any(Date) });
  });

  it("says that it can't when both ways are gone or the module is off", async () => {
    w.settings.moduleFlags.community = false;
    expect((await press("x")).form()).toBeNull();
    w.settings.moduleFlags.community = true;
    w.settings.features.ticketCategoryId = null;
    modmail.accepts.mockResolvedValue(false);
    expect((await press("x")).seen()).toMatchObject([{ content: expect.stringMatching(/no ticket or modmail/), alone: true }]);
    expect(await send("x", "my words", null)).toMatch(/no ticket or modmail/);
  });
});

describe("a request that always goes to a person", () => {
  const start = async (text: string, over: object = {}): Promise<TurnStart> => {
    const message = await w.channels.general.messages.fetch(w.home.addMessage(w.channels.general.id, { authorId: member.id, content: text }));
    return { client: w.client, guild: w.guild, channel: w.channels.general, member, asker: { rank: "member" }, mode: "answer", settings: w.settings, text, source: { kind: "message", message }, ...over } as unknown as TurnStart;
  };
  const helpDesk = (over: object = {}) => kb.store.settings.save(w.guild.id, kbSettingsSchema.parse({ helpChannels: [{ id: w.channels.general.id, mode: "watch", since: new Date().toISOString() }], ...over }), "1");

  it("gets the button at once, with the words behind it", async () => {
    await helpDesk();
    const said = await beforeTurn(await start("unban me please"));
    expect(said!.say).toBe("Staff handle appeals themselves, so I won't answer this one. They see it only when you send it.");
    const { custom_id } = said!.rows![0]!.toJSON().components[0] as { custom_id: string };
    expect(custom_id).toMatch(/^knox:ai:kb:staff:p-\w+:appeal$/);
    expect(parts((await press(custom_id.split(":")[4]!)).form())[0].value).toBe("unban me please");
  });

  it("is one line in half an hour for a message, and every time for a command", async () => {
    await helpDesk();
    expect(await beforeTurn(await start("refund please"))).not.toBeNull();
    expect(await beforeTurn(await start("refund please"))).toBeNull();
    expect(await beforeTurn(await start("refund please", { source: { kind: "interaction" } }))).not.toBeNull();
    expect(mayHaveLine("g", "u", 0)).toBe(true);
    expect(mayHaveLine("g", "u", 29 * 60_000)).toBe(false);
    expect(mayHaveLine("g", "u", 31 * 60_000)).toBe(true);
  });

  it("is an ordinary question without a help channel, with the list off, for staff, or without a way to staff", async () => {
    expect(await beforeTurn(await start("unban me please"))).toBeNull();
    await helpDesk({ starterTopics: false });
    expect(await beforeTurn(await start("unban me please"))).toBeNull();
    await helpDesk();
    expect(await beforeTurn(await start("unban me please", { asker: { rank: "mod" } }))).toBeNull();
    expect(await beforeTurn(await start("unban me please", { mode: "agent" }))).toBeNull();
    expect(await beforeTurn(await start("how do i get unbanned"))).toBeNull();
    w.settings.features.ticketCategoryId = null;
    modmail.accepts.mockResolvedValue(false);
    expect(await beforeTurn(await start("unban me please"))).toBeNull();
  });

  it("also when they only say that they want a person, while Claude can't be asked", async () => {
    expect(await beforeTurn(await start("i want to talk to a mod please"))).toBeNull();
    claude.blocked = true;
    expect((await beforeTurn(await start("i want to talk to a mod please")))!.say).toBe("Staff can help with that. They see it only when you send it.");
    resetContactForTests();
    expect(await beforeTurn(await start("bhai staff se baat karni hai"))).not.toBeNull();
    resetContactForTests();
    for (const text of ["who are the mods", "how do I become staff", "the staff here are great"]) expect(await beforeTurn(await start(text)), text).toBeNull();
    expect(topicsOf(kbSettingsSchema.parse({}))).toEqual([]);
    expect(STARTER_TOPICS).toHaveLength(4);
  });
});
