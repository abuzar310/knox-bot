import { beforeEach, describe, expect, it } from "vitest";
import { ComponentType, MessageFlags, type TextChannel } from "discord.js";
import { createWorld, plannedStep, waitingPlan, type World } from "./fakes.js";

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

  it("remember what they reply to", async () => {
    const { general } = w.channels;
    const id = w.home.addMessage(general.id, { authorId: w.members.member.id });
    const reply = await general.send({ content: "hi", reply: { messageReference: id } });
    expect(reply.reference).toMatchObject({ messageId: id, channelId: general.id, guildId: w.guild.id });
    expect((await general.send("hi")).reference).toBeNull();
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

describe("emojis, stickers and AutoMod rules on the fake Discord", () => {
  const png = Buffer.from("png");

  it("are there once made, and gone once deleted", async () => {
    const { emojis, stickers, autoModerationRules } = w.guild;
    const emoji = await emojis.create({ attachment: png, name: "party" });
    const sticker = await stickers.create({ file: png, name: "wave", tags: "wave" });
    const rule = await autoModerationRules.create({ name: "no links", eventType: 1, triggerType: 1, triggerMetadata: { keywordFilter: ["x"] }, actions: [{ type: 1 }] });
    expect([emojis.cache.get(emoji.id)?.name, stickers.cache.get(sticker.id)?.name, (await autoModerationRules.fetch()).get(rule.id)?.triggerMetadata.keywordFilter]).toEqual(["party", "wave", ["x"]]);
    for (const made of [emoji, sticker, rule]) await made.delete();
    expect([emojis.cache.size, stickers.cache.size, (await autoModerationRules.fetch()).size]).toEqual([0, 0, 0]);
    expect(await code(autoModerationRules.fetch({ autoModerationRule: rule.id, force: true }))).toBe(10066);
    expect(await code(emojis.delete(emoji.id))).toBe(10014);
  });
});

describe("buttons, menus and forms on the fake Discord", () => {
  const panel = () => w.channels.general.messages.fetch(w.home.addMessage(w.channels.general.id, { authorId: w.discord.botId, content: "the panel" }));
  const now = async (id: string) => (await w.channels.general.messages.fetch({ message: id, force: true })).content;

  it("are what discord.js makes of them", async () => {
    const message = await panel();
    const at = { member: w.members.mod, message, customId: "knox:ai:x" };
    const { interaction: button } = w.discord.pressButton(at);
    const { interaction: menu } = w.discord.pickFromMenu({ ...at, values: ["a", "b"] });
    const { interaction: form } = w.discord.sendForm({ ...at, fields: { why: "because", steps: { type: ComponentType.CheckboxGroup, values: ["1"] } } });
    expect([button.isButton(), menu.isStringSelectMenu(), form.isModalSubmit()]).toEqual([true, true, true]);
    for (const press of [button, menu, form]) {
      expect([press.inCachedGuild(), press.member, press.message?.id, press.channelId]).toEqual([true, w.members.mod, message.id, message.channelId]);
      expect(press.memberPermissions.has("BanMembers")).toBe(true);
    }
    expect(menu.values).toEqual(["a", "b"]);
    expect([form.fields.getTextInputValue("why"), form.fields.getCheckboxGroup("steps")]).toEqual(["because", ["1"]]);
  });

  it("answer with a message of their own, private or not, and only once", async () => {
    const press = w.discord.pressButton({ member: w.members.member, message: await panel(), customId: "x" });
    await press.interaction.deferReply({ flags: MessageFlags.Ephemeral });
    expect(press.seen()).toMatchObject([{ content: null, alone: true }]);
    await press.interaction.editReply("for you");
    await press.interaction.followUp("for all");
    expect(press.seen()).toMatchObject([{ content: "for you", alone: true }, { content: "for all", alone: false }]);
    expect((await w.channels.general.messages.fetch({ limit: 10 })).map((m) => m.content)).toEqual(["for all", "the panel"]);
    await press.interaction.deleteReply();
    expect(press.seen()).toMatchObject([{ content: "for all" }]);
    press.interaction.deferred = press.interaction.replied = false;
    expect(await code(press.interaction.deferReply())).toBe(40060);
    expect(press.steps).toEqual(["deferReply", "edit", "followUp", "delete"]);
  });

  it("give the next message the place of a reply that is still thinking", async () => {
    const press = w.discord.sendForm({ member: w.members.member, channel: w.channels.general, customId: "x", fields: {} });
    await press.interaction.deferReply();
    await press.interaction.followUp({ content: "meant for one", flags: MessageFlags.Ephemeral });
    expect(press.seen()).toMatchObject([{ content: "meant for one", alone: false }]);
  });

  it("edit the message they sit on after deferUpdate and update", async () => {
    const [first, second] = [await panel(), await panel()];
    const silent = w.discord.pressButton({ member: w.members.member, message: first, customId: "x" });
    await silent.interaction.deferUpdate();
    await silent.interaction.editReply("changed");
    await w.discord.pickFromMenu({ member: w.members.member, message: second, customId: "x", values: ["a"] }).interaction.update("picked");
    expect([await now(first.id), await now(second.id), silent.seen()]).toEqual(["changed", "picked", []]);
    expect([silent.interaction.ephemeral, silent.steps]).toEqual([null, ["deferUpdate", "edit"]]);
  });

  it("open a form", async () => {
    const press = w.discord.pressButton({ member: w.members.member, channel: w.channels.general, customId: "x" });
    await press.interaction.showModal({ custom_id: "form", title: "Change it", components: [] });
    expect(press.form()).toMatchObject({ custom_id: "form", title: "Change it" });
  });
});

describe("a waiting plan", () => {
  it("has a card that is bound to it, or one that isn't yet", async () => {
    const { plan, card } = await waitingPlan(w);
    expect(plan).toMatchObject({ status: "pending", requesterId: w.members.mod.id, cardChannelId: card.channelId, cardMessageId: card.id });
    expect(JSON.stringify(card.components)).toContain(`knox:ai:ok:${plan.id}`);
    expect((await waitingPlan(w, { steps: [plannedStep(1), plannedStep(2)] }, { bound: false })).plan.cardMessageId).toBeNull();
  });
});
