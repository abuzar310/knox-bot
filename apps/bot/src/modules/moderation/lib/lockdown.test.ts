import { ChannelType, type TextChannel } from "discord.js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { auditLogs, guildSettings } from "@knox/db";
import { stampOrigin } from "../../../config/settings-origin.js";
import { createWorld, type World } from "../../../lib/agent/testing/fakes.js";
import { lockdownGuild, openChannels, type LockdownOptions } from "./lockdown.js";

const saves = vi.hoisted(() => ({ fail: false, real: false, lists: [] as string[][] }));
vi.mock("../../../config/save-settings.js", async (original) => {
  const actual = await original<typeof import("../../../config/save-settings.js")>();
  return {
    ...actual,
    persistGuildSettings: async (client: any, guildId: string, next: any) => {
      if (saves.fail) throw new Error("database down");
      if (saves.real) return actual.persistGuildSettings(client, guildId, next);
      saves.lists.push(next.moderation.lockdownChannelIds);
      const config = await client.guildConfig.get(guildId);
      config.settings = structuredClone(next);
      return next;
    },
  };
});

let w: World;
let news: TextChannel;
let chat: TextChannel;
beforeEach(() => {
  w = createWorld();
  saves.fail = false;
  saves.real = false;
  saves.lists = [];
  news = w.home.addChannel({ name: "news", type: ChannelType.GuildAnnouncement }) as TextChannel;
  chat = w.home.addChannel({ name: "chat" }) as TextChannel;
});

const recorded = () => w.client.guildConfig.peek(w.guild.id)!.settings.moderation.lockdownChannelIds;
const lock = (opts?: LockdownOptions, reason: string | null = "raid") => lockdownGuild(w.client, w.guild, "on", reason, "mod#1", opts);
const unlock = (opts?: LockdownOptions) => lockdownGuild(w.client, w.guild, "off", null, "mod#1", opts);
const writable = (id: string) => w.guild.channels.cache.get(id)!.permissionsFor(w.guild.roles.everyone)!.has("SendMessages");
const only = (...channels: Array<{ id: string }>): LockdownOptions => ({ include: (c) => channels.some((x) => x.id === c.id) });
const edits = (id: string) => w.rest.writes(new RegExp(`^/channels/${id}/permissions/`));

describe("without a filter", () => {
  it("locks exactly the public text channels and says so in them", async () => {
    const open = openChannels(w.guild).map((c) => c.id);
    expect(open).toEqual(expect.arrayContaining([w.channels.general.id, news.id, chat.id]));
    expect(open).not.toContain(w.channels.staff.id);
    const result = await lock();
    expect(result).toMatchObject({ ok: true, count: open.length, channelIds: open, skippedIds: [], message: `Locked ${open.length} channels. /raidmode lockdown off opens them again.` });
    for (const id of open) expect(writable(id)).toBe(false);
    expect(recorded()).toEqual(open);
    expect(edits(chat.id)[0]!.reason).toBe("Lockdown by mod#1: raid");
    expect(w.discord.postsIn(chat.id)[0].embeds[0]).toMatchObject({ title: "🔒 Channel locked", description: "raid" });
  });

  it("records the list before it locks, and locks nothing when that can't be saved", async () => {
    saves.fail = true;
    expect(await lock()).toMatchObject({ ok: false, error: expect.stringContaining("nothing was locked") });
    expect(edits(chat.id)).toEqual([]);
    expect(writable(chat.id)).toBe(true);
  });

  it("refuses a second lockdown and ending one that isn't on", async () => {
    expect(await unlock()).toEqual({ ok: false, error: "No lockdown is on." });
    await lock();
    const later = w.home.addChannel({ name: "later" });
    expect(await lock()).toMatchObject({ ok: false, error: expect.stringContaining("already on") });
    expect(writable(later.id)).toBe(true);
  });

  it("opens them all again and forgets the list, also those Discord refused", async () => {
    await lock();
    w.rest.fail("PUT", new RegExp(`^/channels/${chat.id}/permissions/`), 50013);
    w.rest.fail("DELETE", new RegExp(`^/channels/${chat.id}/permissions/`), 50013);
    w.rest.clear();
    w.client.guildConfig.peek(w.guild.id)!.settings.logChannelId = w.channels.log.id;
    const result = await unlock();
    const refused = `Discord refused 1, still locked: <#${chat.id}>. Open them by hand.`;
    expect(result).toMatchObject({ ok: true, skippedIds: [], failedIds: [chat.id], message: expect.stringContaining(refused) });
    expect(w.discord.postsIn(w.channels.log.id).at(-1).embeds[0].description).toContain(refused);
    if (result.ok) expect(result.channelIds).not.toContain(chat.id);
    expect(writable(news.id)).toBe(true);
    expect(edits(news.id).at(-1)!.reason).toBe("Lockdown ended by mod#1");
    expect(recorded()).toEqual([]);
  });

  it("leaves a channel that a moderator also closed with /lock closed", async () => {
    await lock();
    w.db.rows.set(auditLogs, [{ payload: { channelId: chat.id } }]);
    expect(await unlock()).toMatchObject({ ok: true, message: expect.stringContaining("1 stays locked by /lock") });
    expect(writable(chat.id)).toBe(false);
    expect(writable(news.id)).toBe(true);
    expect(recorded()).toEqual([]);
  });

  it("needs ZARU's Manage Channels", async () => {
    w.home.setPerms(w.roles.zaru.id, ["ViewChannel", "SendMessages"]);
    expect(await lock()).toMatchObject({ ok: false, error: expect.stringContaining("Manage Channels") });
  });
});

describe("with a channel filter", () => {
  it("locks only the channels it accepts, lists the rest, and uses the audit reason it was given", async () => {
    const result = await lock({ ...only(chat), auditReason: "ZARU AI · 1 · raid" });
    expect(result).toMatchObject({ ok: true, count: 1, channelIds: [chat.id] });
    if (result.ok) expect(result.skippedIds).toEqual(expect.arrayContaining([news.id, w.channels.general.id]));
    expect(writable(chat.id)).toBe(false);
    expect(writable(news.id)).toBe(true);
    expect(recorded()).toEqual([chat.id]);
    expect(edits(chat.id)[0]!.reason).toBe("ZARU AI · 1 · raid");
    expect(edits(news.id)).toEqual([]);
  });

  it("adds to a lockdown that is on: the record holds both, before and after locking", async () => {
    await lock(only(chat));
    saves.lists = [];
    expect(await lock(only(chat, news))).toMatchObject({ ok: true, channelIds: [news.id] });
    expect(saves.lists).toEqual([[chat.id, news.id], [chat.id, news.id]]);
    // nothing it accepts is open any more
    expect(await lock(only(chat, news))).toMatchObject({ ok: false, error: expect.stringContaining("already on") });
    expect(recorded()).toEqual([chat.id, news.id]);
  });

  it("keeps the channels it skipped recorded when ending, so they can still be opened", async () => {
    await lock(only(chat, news));
    expect(await unlock({ ...only(chat), auditReason: "ZARU AI · 1" })).toMatchObject({ ok: true, count: 1, channelIds: [chat.id], skippedIds: [news.id] });
    expect(writable(chat.id)).toBe(true);
    expect(writable(news.id)).toBe(false);
    expect(recorded()).toEqual([news.id]);
    expect(edits(chat.id).at(-1)!.reason).toBe("ZARU AI · 1");
    expect(await unlock()).toMatchObject({ ok: true, channelIds: [news.id] });
    expect(recorded()).toEqual([]);
  });

  it("keeps a channel Discord wouldn't open recorded, and forgets one that is gone", async () => {
    await lock(only(chat, news, w.channels.general));
    w.rest.fail("PUT", new RegExp(`^/channels/${chat.id}/permissions/`), 50013);
    w.rest.fail("DELETE", new RegExp(`^/channels/${chat.id}/permissions/`), 50013);
    w.guild.channels.cache.delete(news.id);
    expect(await unlock({ include: () => true })).toMatchObject({ ok: true, channelIds: [w.channels.general.id], skippedIds: [] });
    expect(recorded()).toEqual([chat.id]);
  });

  it("records no channel that Discord wouldn't lock", async () => {
    w.rest.fail("PUT", new RegExp(`^/channels/${chat.id}/permissions/`), 50013);
    expect(await lock(only(chat, news))).toMatchObject({ ok: true, count: 1, channelIds: [news.id], failedIds: [chat.id], message: expect.stringContaining(`Discord refused 1, still open: <#${chat.id}>`) });
    expect(recorded()).toEqual([news.id]);
  });

  it("keeps ZARU able to write there, and takes that back at the end", async () => {
    const zaru = () => chat.permissionOverwrites.cache.get(w.guild.members.me!.id);
    const writes = () => chat.permissionsFor(w.guild.members.me!)!.has("SendMessages");
    await lock(only(chat));
    expect(writable(chat.id)).toBe(false);
    expect(writes()).toBe(true);
    await unlock();
    expect(zaru()).toBeUndefined();
    expect(writes()).toBe(true);
    // a role of its own that may write there is enough
    w.home.setOverwrites(chat.id, [{ id: w.roles.zaru.id, allow: ["SendMessages"] }]);
    await lock(only(chat));
    expect(zaru()).toBeUndefined();
    expect(writes()).toBe(true);
  });

  it("never remembers more channels than the settings can hold", async () => {
    const config = w.client.guildConfig.peek(w.guild.id)!;
    config.settings.moderation.lockdownChannelIds = Array.from({ length: 199 }, (_, i) => String(1_000 + i));
    expect(await lock(only(chat, news))).toMatchObject({ ok: true, count: 1 });
    expect(recorded()).toHaveLength(200);
  });
});

describe("with the real save, which writes only what changed", () => {
  /** every list written to the server's row */
  const written = () => w.db.writes.filter((x) => x.table === guildSettings).map((x) => x.values.moderation.lockdownChannelIds);
  beforeEach(() => {
    saves.real = true;
    w.client.pool = (async () => []) as unknown as World["client"]["pool"];
    w.rest.fail("PUT", /^\/channels\/\d+\/permissions\//, 50013);
  });
  /** the settings as the cache hands them out */
  const load = (lockdownChannelIds: string[]) => {
    const config = w.client.guildConfig.peek(w.guild.id)!;
    config.settings.moderation.lockdownChannelIds = lockdownChannelIds;
    stampOrigin(w.guild.id, config.settings);
  };

  it("writes the empty list back when Discord refused every channel", async () => {
    load([]);
    expect(await lock()).toMatchObject({ ok: true, count: 0, channelIds: [] });
    expect(written()).toEqual([openChannels(w.guild).map((c) => c.id), []]);
  });

  it("writes the earlier list back when a lockdown was on already", async () => {
    load([news.id]);
    expect(await lock(only(chat))).toMatchObject({ ok: true, count: 0, channelIds: [] });
    expect(written()).toEqual([[news.id, chat.id], [news.id]]);
  });
});
