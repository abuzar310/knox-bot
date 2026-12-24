import { beforeEach, describe, expect, it } from "vitest";
import type { TextChannel } from "discord.js";
import { createWorld, type World } from "./fakes.js";

let w: World;
beforeEach(() => void (w = createWorld()));

/** a channel where the bot has everything but these */
const without = (...deny: Array<"ViewChannel" | "ManageChannels" | "ManageRoles">) => w.home.addChannel({ name: `no-${deny.join("-")}`.toLowerCase(), overwrites: [{ id: w.me.id, deny }] }) as TextChannel;
const code = (work: Promise<unknown>) => work.then(() => null, (err: { code?: number }) => err.code);

describe("messages on the fake Discord", () => {
  const send = (ch: { send(body: object): Promise<unknown> }, body: object = { content: "hi" }) => code(ch.send(body));

  it("need the permission to write, in a thread its own", async () => {
    const { general } = w.channels;
    expect(await send(general)).toBeNull();
    w.home.setOverwrites(general.id, [{ id: w.guild.id, deny: ["SendMessages"] }]);
    expect([await send(general), await send(w.threads.open)]).toEqual([50013, null]);
    w.home.setOverwrites(general.id, [{ id: w.guild.id, deny: ["SendMessagesInThreads"] }]);
    expect([await send(general), await send(w.threads.open)]).toEqual([null, 50013]);
  });

  it("without Read Message History the list is empty, one message is refused, and so is a reply", async () => {
    const { general } = w.channels;
    const id = w.home.addMessage(general.id, { authorId: w.members.member.id });
    expect((await general.messages.fetch({ limit: 10 })).size).toBe(1);
    w.home.setOverwrites(general.id, [{ id: w.guild.id, deny: ["ReadMessageHistory"] }]);
    expect((await general.messages.fetch({ limit: 10 })).size).toBe(0);
    general.messages.cache.clear();
    expect(await code(general.messages.fetch(id))).toBe(50013);
    expect(await send(general, { content: "hi", reply: { messageReference: id } })).toBe(160002);
  });

  it("keep to Discord's lengths", async () => {
    const { general } = w.channels;
    const embed = (n: number) => ({ description: "x".repeat(n) });
    for (const [body, answer] of [
      [{ content: "x".repeat(2_000) }, null],
      [{ content: "x".repeat(2_001) }, 50035],
      [{ content: " " }, 50006],
      [{ embeds: [embed(4_096), embed(1_904)] }, null],
      [{ embeds: [embed(4_096), embed(1_905)] }, 50035],
      [{ embeds: [embed(4_097)] }, 50035],
    ] as const) expect(await send(general, body)).toBe(answer);
  });
});

describe("what the gateway shows", () => {
  it("is only one made-up entry of a channel the bot can't view, and all of it once it can", () => {
    const { staff } = w.channels;
    const entries = () => (w.guild.channels.cache.get(staff.id) as TextChannel).permissionOverwrites.cache.map((o) => o.id);
    const before = entries();
    w.home.setRoles(w.me.id, []);
    expect([w.guild.channels.cache.get(staff.id)!.name, entries()]).toEqual(["___hidden___", [w.guild.id]]);
    w.home.setRoles(w.me.id, [w.roles.zaru.id]);
    expect([w.guild.channels.cache.get(staff.id)!.name, entries()]).toEqual(["staff", before]);
  });

  it("follows a category's change in the channels that were in step with it", async () => {
    const { category, general } = w.channels;
    const apart = w.home.addChannel({ name: "apart", parentId: category.id, overwrites: [{ id: w.roles.vip.id, deny: ["AddReactions"] }] }) as TextChannel;
    await (category as unknown as TextChannel).permissionOverwrites.edit(w.guild.id, { SendMessages: false });
    expect(general.permissionOverwrites.cache.has(w.guild.id)).toBe(true);
    expect(apart.permissionOverwrites.cache.has(w.guild.id)).toBe(false);
  });

  it("gives a new role @everyone's permissions", async () => {
    expect((await w.guild.roles.create({ name: "new" })).permissions.bitfield).toBe(w.guild.roles.everyone.permissions.bitfield);
  });
});

describe("channel changes on the fake Discord", () => {
  const everyone = () => w.guild.roles.everyone.id;
  const rename = (ch: TextChannel) => code(ch.setName("renamed"));
  const setAll = (ch: TextChannel) => code(ch.edit({ permissionOverwrites: [{ id: everyone(), deny: ["SendMessages"] }] }));
  const setOne = (ch: TextChannel) => code(ch.permissionOverwrites.edit(everyone(), { SendMessages: false }));
  const clearOne = (ch: TextChannel) => code(ch.permissionOverwrites.delete(w.me.id));
  const remove = (ch: TextChannel) => code(ch.delete());
  const all = async (make: () => TextChannel) => ({ rename: await rename(make()), setAll: await setAll(make()), setOne: await setOne(make()), clearOne: await clearOne(make()), remove: await remove(make()) });

  it("work where the bot may make them", async () => {
    expect(await all(() => without())).toEqual({ rename: null, setAll: null, setOne: null, clearOne: null, remove: null });
  });

  it("are refused as Discord refuses them", async () => {
    expect(await all(() => without("ViewChannel"))).toEqual({ rename: 50001, setAll: 50001, setOne: 50001, clearOne: 50001, remove: 50001 });
    expect(await all(() => without("ManageChannels"))).toEqual({ rename: 50013, setAll: 50013, setOne: null, clearOne: null, remove: 50013 });
    expect(await all(() => without("ManageRoles"))).toEqual({ rename: null, setAll: 50013, setOne: 50013, clearOne: 50013, remove: null });
  });

  it("give way to what a test answers itself", async () => {
    w.rest.on("PATCH", /^\/channels\/\d+$/, (c) => ({ id: c.route.split("/").at(-1), type: 0, guild_id: w.guild.id, ...c.body }));
    expect(await rename(without("ManageChannels"))).toBeNull();
  });
});
