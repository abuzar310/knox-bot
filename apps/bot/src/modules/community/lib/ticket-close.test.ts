import type { GuildMember } from "discord.js";
import { tickets } from "@knox/db";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { handleKnoxButton } from "../../../interactions/components.js";
import { createWorld, type World } from "../../../lib/agent/testing/fakes.js";
import { messageDeleteLog, messageUpdateLog } from "../events/logging.js";
import { closeTicket, filesToKeep, renameChannel, type TranscriptFile } from "./ticket-close.js";
import { forgetAdminTicketsForTests } from "./ticket-open.js";

vi.mock("../../../logger.js", () => ({ logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const file = (name: string, size: number, at: number, host = "cdn.discordapp.com"): TranscriptFile => ({
  name,
  size,
  at,
  url: `https://${host}/attachments/1/2/${name}?ex=abc`,
});

describe("filesToKeep", () => {
  it("keeps the oldest files that fit, and skips one too big for what is left", () => {
    const kept = filesToKeep([file("a.png", 600, 1), file("huge.mp4", 5000, 2), file("b.png", 300, 3)], 10, 1000);
    expect(kept.map((f) => f.name)).toEqual(["a.png", "b.png"]);
  });

  it("stops at the file count", () => {
    const many = Array.from({ length: 15 }, (_, i) => file(`f${i}.txt`, 1, i));
    expect(filesToKeep(many, 10, 1_000_000)).toHaveLength(10);
  });

  it("only fetches Discord's own file links", () => {
    expect(filesToKeep([file("x.png", 1, 1, "evil.example"), file("y.png", 1, 2, "media.discordapp.net")]).map((f) => f.name)).toEqual(["y.png"]);
  });

  it("gives each copy its own name", () => {
    expect(filesToKeep([file("image.png", 1, 1), file("image.png", 1, 2), file("image.png", 1, 3)]).map((f) => f.name)).toEqual([
      "image.png",
      "2-image.png",
      "3-image.png",
    ]);
  });
});

describe("renameChannel", () => {
  it("says done when Discord renamed it in time", async () => {
    const channel = { setName: vi.fn(async () => undefined) };
    expect(await renameChannel(channel, "closed-ticket", "why")).toBe("done");
    expect(channel.setName).toHaveBeenCalledWith("closed-ticket", "why");
  });

  it("says failed instead of throwing", async () => {
    const channel = { setName: async () => Promise.reject(new Error("Missing Permissions")) };
    expect(await renameChannel(channel, "x", "why")).toBe("failed");
  });

  it("stops waiting when Discord holds the rename back (two renames per ten minutes)", async () => {
    const channel = { setName: () => new Promise<never>(() => undefined) };
    expect(await renameChannel(channel, "x", "why", 20)).toBe("waiting");
  });
});

describe("closing, claiming and reopening", () => {
  let w: World;
  let ticket: ReturnType<World["home"]["addChannel"]> & World["channels"]["general"];
  beforeEach(() => {
    w = createWorld();
    forgetAdminTicketsForTests();
    ticket = w.home.addChannel({ name: "admin-ticket", parentId: w.channels.category.id, overwrites: [{ id: w.guild.id, deny: ["ViewChannel"] }, { id: w.members.member.id, type: "member", allow: ["ViewChannel", "SendMessages"] }, { id: w.roles.zaru.id, allow: ["ViewChannel"] }] }) as typeof ticket;
    w.home.addMessage(ticket.id, { authorId: w.members.member.id, content: "the mod took my coins" });
  });
  const row = (over: object = {}) => ({ id: 41, guildId: w.guild.id, channelId: ticket.id, openerId: w.members.member.id, claimedBy: null, topic: null, reason: "coins", open: true, audience: "admins", createdAt: new Date(), ...over });
  const store = (one: ReturnType<typeof row>) => void w.db.rows.set(tickets, [one]);
  const press = async (id: string, who: GuildMember) => {
    const button = w.discord.pressButton({ member: who, channel: ticket, customId: id });
    await handleKnoxButton(button.interaction as never, w.client);
    return button.seen().map((one) => one.content);
  };
  const close = async (one: ReturnType<typeof row>) => {
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    const button = w.discord.pressButton({ member: w.members.admin, channel: ticket, customId: "knox:ticket:close" });
    await closeTicket(w.client, button.interaction, one as never);
    await vi.runAllTimersAsync();
    vi.useRealTimers();
    return button.seen().at(-1)!.content;
  };
  const inLog = (id = w.channels.log.id) => JSON.stringify(w.discord.postsIn(id));

  it("an admins-only ticket leaves one line in a log that mods read, and is locked instead of deleted", async () => {
    expect(await close(row())).toBe("Ticket closed and locked. The transcript isn't in the log, because only admins may read it.");
    expect(w.discord.postsIn(w.channels.log.id)).toHaveLength(1);
    expect(w.discord.postsIn(w.channels.log.id)[0].content).toBe(`Ticket #41 (admins only) closed`);
    expect(inLog()).not.toMatch(/coins|plainuser|\.html/);
    expect(inLog()).not.toContain(w.members.member.id);
    expect(w.guild.channels.cache.has(ticket.id)).toBe(true);
    expect(w.discord.dmsTo(w.members.member.id)).toHaveLength(1);
  });

  it("its whole transcript goes to a log that only admins read, and then it closes like any other", async () => {
    const log = w.home.addChannel({ name: "admin-log", overwrites: [{ id: w.guild.id, deny: ["ViewChannel"] }, { id: w.roles.zaru.id, allow: ["ViewChannel"] }] });
    w.settings.features.ticketLogChannelId = log.id;
    expect(await close(row())).toBe("Ticket closed. Transcript saved. Channel deleting in 5s.");
    expect(inLog(log.id)).toContain("opened by");
    expect(w.guild.channels.cache.has(ticket.id)).toBe(false);
  });

  it("a staff ticket is closed as it always was", async () => {
    expect(await close(row({ audience: "staff" }))).toBe("Ticket closed. Transcript saved. Channel deleting in 5s.");
    expect(inLog()).toContain("opened by");
    expect(w.guild.channels.cache.has(ticket.id)).toBe(false);
  });

  it("claim, close and reopen of an admins-only ticket aren't a mod's", async () => {
    store(row());
    expect(await press("knox:ticket:claim", w.members.mod)).toEqual(["Only an admin can do this in an admins-only ticket."]);
    expect(await press("knox:ticket:close", w.members.mod)).toEqual(["Only staff or the person who opened this ticket can close it."]);
    expect((await press("knox:ticket:claim", w.members.admin))[0]).toMatch(/claimed this ticket/);
    store(row({ open: false }));
    expect(await press("knox:ticket:reopen", w.members.mod)).toEqual(["Only an admin can do this in an admins-only ticket."]);
    const [said] = await press("knox:ticket:reopen", w.members.admin);
    expect(said).toContain(`<@&${w.roles.admin.id}>`);
    expect(said).not.toContain(w.roles.mod.id);
    expect(ticket.name).toBe("admin-ticket");
    store(row({ audience: "staff" }));
    expect((await press("knox:ticket:claim", w.members.mod))[0]).toMatch(/claimed this ticket/);
  });

  it("what is deleted or edited in it isn't copied to a log that mods read", async () => {
    w.settings.features.logMessages = true;
    const said = async (channel: typeof ticket, content: string) => channel.messages.fetch(w.home.addMessage(channel.id, { authorId: w.members.member.id, content }));
    const both = async (channel: typeof ticket) => {
      const message = await said(channel, "a secret");
      await messageDeleteLog.execute(message);
      await messageUpdateLog.execute(Object.create(message, { content: { value: "before" } }), message);
    };
    store(row());
    await both(ticket);
    await both(w.home.addThread({ name: "aside", parentId: ticket.id }) as typeof ticket);
    expect(w.discord.postsIn(w.channels.log.id)).toEqual([]);
    w.db.rows.set(tickets, []);
    forgetAdminTicketsForTests();
    await both(w.channels.general as typeof ticket);
    expect(w.discord.postsIn(w.channels.log.id)).toHaveLength(2);
    // nobody can say what it is: then one in the ticket category counts as one
    forgetAdminTicketsForTests();
    w.settings.features.ticketCategoryId = w.channels.category.id;
    w.db.failing.on = true;
    await both(ticket);
    w.db.failing.on = false;
    expect(w.discord.postsIn(w.channels.log.id)).toHaveLength(2);
  });
});
