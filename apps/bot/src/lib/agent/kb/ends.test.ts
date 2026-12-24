// What staff are told once a day, and the buttons under it.
import { ChannelType, type GuildTextBasedChannel } from "discord.js";
import { kbSettingsSchema, type KbHelpChannel, type KbSettings } from "@knox/config";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRegistry } from "../registry.js";
import { clearAgentRuntimeForTests, setAgentRuntime } from "../runtime.js";
import { createWorld, type World } from "../testing/fakes.js";
import { knowledge } from "../tools/read/kb.js";
import { handleAgentPress } from "../ui/buttons.js";
import { askToStart, sweepPlaces, tellEnds } from "./ends.js";
import { resetRunsForTests } from "./run.js";
import { setKbRuntime } from "./runtime.js";
import { useMemoryKb } from "./testing/memory-kb.js";
import type { KbOutcome } from "./types.js";

const DAY = 86_400_000;
let w: World;
let kb: ReturnType<typeof useMemoryKb>;
let help: GuildTextBasedChannel;
beforeEach(() => {
  vi.stubEnv("AI_AGENT", "");
  vi.stubEnv("ANTHROPIC_API_KEY", "test");
  w = createWorld();
  kb = useMemoryKb();
  help = w.home.addChannel({ name: "help" }) as GuildTextBasedChannel;
  setAgentRuntime({ registry: createRegistry([knowledge]), store: w.store });
});
afterEach(() => {
  vi.unstubAllEnvs();
  clearAgentRuntimeForTests();
  resetRunsForTests();
  setKbRuntime(null);
});

const log = () => w.discord.postsIn(w.channels.log.id).filter((post) => post.components?.length || /more end/.test(post.content ?? ""));
const settings = () => kb.store.settings.get(w.guild.id);
const save = (helpChannels: Array<Partial<KbHelpChannel> & { id: string }>, over: Partial<KbSettings> = {}) =>
  kb.store.settings.save(w.guild.id, kbSettingsSchema.parse({ helpChannels: helpChannels.map((one) => ({ mode: "watch", since: new Date(Date.now() - 8 * DAY).toISOString(), ...one })), ...over }), "1");
const asked = (outcome: KbOutcome, channelId = help.id, posted = false) =>
  kb.store.questions.note({ guildId: w.guild.id, channelId, messageId: w.home.addMessage(help.id, { authorId: w.members.member.id, content: "x" }), userId: w.members.member.id, turnId: null, question: "x", gist: "", outcome, posted });
/** presses a button of the last message staff got */
const press = async (customId: string, who = w.members.admin) => {
  const messages = await w.channels.log.messages.fetch({ limit: 50 });
  const message = [...messages.values()].find((one) => one.components.length)!;
  const button = w.discord.pressButton({ member: who, message, customId: `knox:ai:kb:${customId}` });
  await handleAgentPress(button.interaction, w.client);
  return { ...button, message: await w.channels.log.messages.fetch({ message: message.id, force: true }) };
};

describe("an answer that ends", () => {
  it("is announced once, only the ones of the next two days, where members can't read", async () => {
    const soon = await kb.save({ guildId: w.guild.id, body: "The tournament starts Sunday", validUntil: new Date(Date.now() + DAY) });
    await kb.save({ guildId: w.guild.id, body: "later", validUntil: new Date(Date.now() + 5 * DAY) });
    await tellEnds(w.client);
    await tellEnds(w.client);
    expect(log()).toHaveLength(1);
    expect(log()[0].content).toMatch(new RegExp(`^Answer #${soon.id} "The tournament starts Sunday" ends <t:\\d+:R>\\.$`));
    expect(w.discord.postsIn(w.channels.general.id)).toEqual([]);
  });

  it("isn't announced where members can read, and is once there is a channel", async () => {
    w.settings.logChannelId = w.channels.general.id;
    await kb.save({ guildId: w.guild.id, body: "x", validUntil: new Date(Date.now() + DAY) });
    await tellEnds(w.client);
    expect(w.discord.postsIn(w.channels.general.id)).toEqual([]);
    await save([], { staffChannelId: w.channels.staff.id });
    await tellEnds(w.client);
    expect(w.discord.postsIn(w.channels.staff.id)).toHaveLength(1);
  });

  it("doesn't flood the channel", async () => {
    for (let i = 0; i < 13; i++) await kb.save({ guildId: w.guild.id, body: `fact ${i}`, validUntil: new Date(Date.now() + DAY) });
    await tellEnds(w.client);
    expect(log()).toHaveLength(11);
    expect(log().at(-1).content).toBe("3 more end soon too: `/kb list` shows them.");
    await tellEnds(w.client);
    expect(log()).toHaveLength(11);
  });

  it("is kept 30 more days, for good, or left to end, by an admin only", async () => {
    const until = new Date(Date.now() + DAY);
    const entry = await kb.save({ guildId: w.guild.id, body: "Open on Sunday", validUntil: until, authorId: w.members.admin.id });
    const now = async () => (await kb.store.get(w.guild.id, entry.id))!.validUntil;
    await tellEnds(w.client);
    expect((await press(`keep:${entry.id}:30`, w.members.mod)).seen()).toMatchObject([{ content: "Only admins with **Manage Server** can do this.", alone: true }]);
    expect(await now()).toEqual(until);
    const { message } = await press(`keep:${entry.id}:30`);
    expect((await now())!.getTime()).toBe(until.getTime() + 30 * DAY);
    expect(message.components).toEqual([]);
    expect(message.content).toContain(`Kept 30 more days, by <@${w.members.admin.id}>`);
    const other = await kb.save({ guildId: w.guild.id, body: "Open on Monday", validUntil: until, authorId: w.members.admin.id });
    await tellEnds(w.client);
    await press(`keep:${other.id}:0`);
    expect((await kb.store.get(w.guild.id, other.id))!.validUntil).toBeNull();
    const last = await kb.save({ guildId: w.guild.id, body: "Open on Tuesday", validUntil: until });
    await tellEnds(w.client);
    expect((await press(`end:${last.id}`)).message.components).toEqual([]);
    expect((await kb.store.get(w.guild.id, last.id))!.validUntil).toEqual(until);
  });

  it("asks once more before somebody else's words are kept", async () => {
    const entry = await kb.save({ guildId: w.guild.id, body: "x", validUntil: new Date(Date.now() + DAY), authorId: w.members.member.id, originTainted: true });
    await tellEnds(w.client);
    const { message } = await press(`keep:${entry.id}:0`);
    expect((await kb.store.get(w.guild.id, entry.id))!.validUntil).not.toBeNull();
    expect(message.components).toHaveLength(1);
  });
});

describe("a week of watching", () => {
  it("ends with one question to staff, and answering starts only on an admin's press", async () => {
    await save([{ id: help.id }]);
    for (const outcome of ["answered", "quoted", "unanswered"] as const) await asked(outcome);
    await asked("answered", w.channels.general.id);
    await asked("answered", help.id, true);
    await askToStart(w.client);
    await askToStart(w.client);
    expect(log()).toHaveLength(1);
    expect(log()[0].content).toBe(`I would have answered 2 questions in <#${help.id}> last week.`);
    expect((await settings()).helpChannels[0]!.mode).toBe("watch");
    await press(`start:${help.id}`, w.members.mod);
    expect((await settings()).helpChannels[0]!.mode).toBe("watch");
    const { message } = await press(`start:${help.id}`);
    expect((await settings()).helpChannels[0]!.mode).toBe("answer");
    expect(message.components).toEqual([]);
  });

  it("isn't over before seven days, and not where ZARU answers already", async () => {
    await save([{ id: help.id, since: new Date(Date.now() - 6 * DAY).toISOString() }, { id: w.channels.general.id, mode: "answer" }]);
    await askToStart(w.client);
    expect(log()).toEqual([]);
  });

  it("goes on with [Keep watching], and an old button doesn't bring a channel back", async () => {
    await save([{ id: help.id }]);
    await askToStart(w.client);
    expect(log()[0].content).toMatch(/no saved answer fitted/);
    await press(`watch:${help.id}`);
    expect((await settings()).helpChannels[0]).toMatchObject({ mode: "watch" });
    await save([{ id: help.id }]);
    await askToStart(w.client);
    await save([]);
    expect((await press(`start:${help.id}`)).seen()[0]!.content).toBe("That isn't a help channel any more.");
    expect((await settings()).helpChannels).toEqual([]);
  });

  it("counts the posts of a forum", async () => {
    const forum = w.home.addChannel({ name: "questions", type: ChannelType.GuildForum });
    const thread = w.home.addThread({ name: "how", parentId: forum.id });
    await save([{ id: forum.id }]);
    await asked("answered", thread.id);
    await askToStart(w.client);
    expect(log()[0].content).toContain("answered 1 question in");
  });
});

it("forgets questions and help channels whose channel is gone", async () => {
  await save([{ id: help.id }, { id: "1".repeat(18) }]);
  await asked("unanswered");
  await asked("unanswered", "1".repeat(18));
  await sweepPlaces(w.client);
  expect((await settings()).helpChannels.map(({ id }) => id)).toEqual([help.id]);
  expect((await kb.store.questions.since(w.guild.id, 1)).map(({ channelId }) => channelId)).toEqual([help.id]);
});
