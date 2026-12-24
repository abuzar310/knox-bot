import { beforeEach, describe, expect, it } from "vitest";
import type { TextChannel } from "discord.js";
import { createWorld, type World } from "./fakes.js";

let w: World;
beforeEach(() => void (w = createWorld()));

/** a channel where the bot has everything but these */
const without = (...deny: Array<"ViewChannel" | "ManageChannels" | "ManageRoles">) => w.home.addChannel({ name: `no-${deny.join("-")}`.toLowerCase(), overwrites: [{ id: w.me.id, deny }] }) as TextChannel;
const code = (work: Promise<unknown>) => work.then(() => null, (err: { code?: number }) => err.code);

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
