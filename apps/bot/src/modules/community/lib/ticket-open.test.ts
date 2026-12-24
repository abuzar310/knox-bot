// Opening a ticket: the panel's form as it always was, then openTicket for the ways that come from ZARU's answers.
import { PermissionFlagsBits, type Guild } from "discord.js";
import { tickets } from "@knox/db";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createWorld, type World } from "../../../lib/agent/testing/fakes.js";
import { logger } from "../../../logger.js";
import { createTicketFromModal, forgetAdminTicketsForTests, isAdminTicket, mayWorkOn, onlyAdminsRead, openTicket, ticketModalId, ticketStaffRoles } from "./ticket-open.js";

let w: World;
beforeEach(() => {
  w = createWorld();
  forgetAdminTicketsForTests();
  w.settings.features.ticketCategoryId = w.channels.category.id;
  w.settings.features.ticketTopics = [{ name: "Report a member", emoji: "🚨", description: null }] as never;
});

const made = (guild: Guild) => [...guild.channels.cache.values()].filter((channel) => /^(?:ticket|report|admin)/.test(channel.name));
const send = async (topicIndex: number, reason = "I can't see any channel") => {
  const form = w.discord.sendForm({ member: w.members.member, channel: w.channels.general, customId: ticketModalId(topicIndex), fields: { reason } });
  await createTicketFromModal(form.interaction, w.client, topicIndex);
  return form;
};
/** who may see a channel by its own list */
const seers = (channel: ReturnType<typeof made>[number]) =>
  "permissionOverwrites" in channel ? [...channel.permissionOverwrites.cache.values()].filter((one) => one.allow.has(PermissionFlagsBits.ViewChannel)).map((one) => one.id).sort() : [];

describe("the ticket form", () => {
  it("opens a private channel for the member and all staff, with their words and a ping", async () => {
    const form = await send(-1);
    const [channel] = made(w.guild);
    expect(channel).toMatchObject({ name: "ticket-plainuser", parentId: w.channels.category.id, topic: `Ticket · plainuser (${w.members.member.id})` });
    expect(seers(channel!)).toEqual([w.members.member.id, w.me.id, w.roles.mod.id, w.roles.admin.id].sort());
    expect("permissionOverwrites" in channel! && channel.permissionOverwrites.cache.get(w.guild.id)!.deny.has(PermissionFlagsBits.ViewChannel)).toBe(true);
    const [first] = w.discord.postsIn(channel!.id);
    expect(first.content).toBe(`<@${w.members.member.id}> opened a ticket. ${[w.roles.mod.id, w.roles.admin.id].map((id) => `<@&${id}>`).join(" ")}`);
    expect(first.embeds).toMatchObject([{ title: expect.stringMatching(/^Ticket #/), description: "I can't see any channel", footer: { text: "Opened by plainuser" } }]);
    expect(first.components[0].components.map((button: { custom_id: string }) => button.custom_id)).toEqual(["knox:ticket:claim", "knox:ticket:close"]);
    expect(w.db.writes.filter((write) => write.table === tickets)).toMatchObject([{ op: "insert", values: { guildId: w.guild.id, channelId: channel!.id, openerId: w.members.member.id, topic: null, reason: "I can't see any channel" } }]);
    expect(form.seen()).toEqual([{ id: expect.any(String), content: `Ticket created: <#${channel!.id}>`, alone: true }]);
  });

  it("names the channel and the ticket after its topic", async () => {
    await send(0);
    const [channel] = made(w.guild);
    expect(channel).toMatchObject({ name: "report-a-member-plainuser", topic: expect.stringContaining("Report a member") });
    expect(w.discord.postsIn(channel!.id)[0].embeds[0].title).toMatch(/^🚨 Report a member #/);
  });

  it("opens none past the member's limit, or when tickets are off", async () => {
    w.db.rows.set(tickets, [{ id: 1 }]);
    expect((await send(-1)).seen()).toMatchObject([{ content: "You already have **1** open ticket (max **1**). Close one before opening another.", alone: true }]);
    w.db.rows.set(tickets, []);
    w.settings.features.ticketCategoryId = null;
    expect((await send(-1)).seen()).toMatchObject([{ content: "Tickets are not set up any more.", alone: true }]);
    expect(made(w.guild)).toEqual([]);
  });

  it("leaves nothing behind when the channel or the row can't be made, and says so", async () => {
    vi.spyOn(logger, "warn").mockImplementation(() => undefined);
    const insert = w.client.db.insert;
    (w.client.db as { insert: unknown }).insert = () => {
      throw new Error("database down");
    };
    expect((await send(-1)).seen()).toMatchObject([{ content: expect.stringContaining("I couldn't create your ticket."), alone: true }]);
    expect(made(w.guild)).toEqual([]);
    (w.client.db as { insert: unknown }).insert = insert;
    w.rest.fail("POST", /^\/guilds\/\d+\/channels$/, 50013);
    expect((await send(-1)).seen()).toMatchObject([{ content: expect.stringContaining("I couldn't create your ticket."), alone: true }]);
    vi.restoreAllMocks();
  });
});

describe("an admins-only ticket", () => {
  const open = () => openTicket(w.client, w.guild, w.members.member.user, { topic: null, reason: "a mod is unfair", audience: "admins" });

  it("is seen by its opener, ZARU and admins, and its name and topic name nobody", async () => {
    expect(await isAdminTicket(w.client, w.channels.general.id)).toBe(false);
    const opened = await open();
    const [channel] = made(w.guild);
    expect(opened).toMatchObject({ ok: true, channelId: channel!.id });
    expect(channel).toMatchObject({ name: "admin-ticket", topic: "Ticket · admins only" });
    expect(seers(channel!)).toEqual([w.members.member.id, w.me.id, w.roles.admin.id].sort());
    const [first] = w.discord.postsIn(channel!.id);
    expect(first.content).toBe(`<@${w.members.member.id}> opened a ticket. <@&${w.roles.admin.id}>`);
    expect(w.db.writes.find((write) => write.table === tickets)!.values).toMatchObject({ audience: "admins" });
    expect(await isAdminTicket(w.client, channel!.id)).toBe(true);
  });

  it("is worked on by admins only, a staff ticket by all staff as before", async () => {
    const { permissionRows: rows } = await w.client.guildConfig.get(w.guild.id);
    const may = (audience: string) => (["owner", "admin", "mod", "member"] as const).filter((who) => mayWorkOn({ audience }, w.members[who], rows));
    expect(may("staff")).toEqual(["owner", "admin", "mod"]);
    expect(may("admins")).toEqual(["owner", "admin"]);
    expect(ticketStaffRoles("staff", rows, w.guild)).toEqual([w.roles.mod.id, w.roles.admin.id]);
    expect(ticketStaffRoles("admins", rows, w.guild)).toEqual([w.roles.admin.id]);
  });
});

describe("a channel only admins read", () => {
  it("is one that no other role and no other person can open", async () => {
    const { permissionRows: rows } = await w.client.guildConfig.get(w.guild.id);
    const log = (allow: Array<{ id: string; type?: "member" }>) => w.home.addChannel({ name: "log", overwrites: [{ id: w.guild.id, deny: ["ViewChannel"] }, { id: w.roles.zaru.id, allow: ["ViewChannel"] }, ...allow.map((one) => ({ ...one, allow: ["ViewChannel" as const] }))] });
    expect(onlyAdminsRead(log([{ id: w.roles.admin.id }]), rows)).toBe(true);
    expect(onlyAdminsRead(log([{ id: w.members.admin.id, type: "member" }, { id: w.members.bot.id, type: "member" }]), rows)).toBe(true);
    expect(onlyAdminsRead(w.channels.general, rows)).toBe(false);
    for (const id of [w.roles.mod.id, w.roles.vip.id]) expect(onlyAdminsRead(log([{ id }]), rows)).toBe(false);
    expect(onlyAdminsRead(log([{ id: w.members.mod.id, type: "member" }]), rows)).toBe(false);
    expect(onlyAdminsRead(log([{ id: "9".repeat(18), type: "member" }]), rows)).toBe(false);
    expect(onlyAdminsRead(w.channels.log, rows)).toBe(false);
  });
});
