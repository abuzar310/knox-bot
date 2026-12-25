// The events of the help channels: what is deleted or edited, and that nothing of the AI is touched while it is off.
import { Collection, Events } from "discord.js";
import { kbSettingsSchema } from "@knox/config";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setKbRuntime } from "../../../lib/agent/kb/runtime.js";
import { createRegistry } from "../../../lib/agent/registry.js";
import { clearAgentRuntimeForTests, setAgentRuntime } from "../../../lib/agent/runtime.js";
import { createWorld, type World } from "../../../lib/agent/testing/fakes.js";
import { useMemoryKb } from "../../../lib/agent/kb/testing/memory-kb.js";
import { helpBulkDeleteEvent, helpDeleteEvent, helpMessageEvent, helpPlaceEvents, helpUpdateEvent } from "./help-desk.js";

const desk = vi.hoisted(() => ({ onHelpMessage: vi.fn(async () => undefined) }));
vi.mock("../../../lib/agent/kb/desk.js", () => desk);

let w: World;
let kb: ReturnType<typeof useMemoryKb>;
beforeEach(() => {
  vi.stubEnv("AI_AGENT", "");
  vi.stubEnv("ANTHROPIC_API_KEY", "test");
  w = createWorld();
  kb = useMemoryKb();
  setAgentRuntime({ registry: createRegistry([]), store: w.store });
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
  clearAgentRuntimeForTests();
  setKbRuntime(null);
});

const id = (n: number) => String(100000000000000000n + BigInt(n));
const ask = (messageId: string, channelId = w.channels.general.id) => kb.store.questions.note({ guildId: w.guild.id, channelId, messageId, userId: "1", turnId: null, question: "x", gist: "", outcome: "unanswered", posted: false });
const left = async () => (await kb.store.questions.since(w.guild.id, 1)).map((one) => one.messageId).sort();
const place = (event: Events) => helpPlaceEvents.find((one) => one.name === event)!;

describe("what goes", () => {
  it("takes its question along, one by one or in bulk, and marks an answer that was copied from it", async () => {
    for (const n of [1, 2, 3, 4]) await ask(id(n));
    const entry = await kb.save({ guildId: w.guild.id, body: "x", sourceChannelId: w.channels.general.id, sourceMessageId: id(9) });
    await helpDeleteEvent.execute({ id: id(1), guildId: w.guild.id }, w.client as never);
    // the ones that weren't cached come as partials
    await helpBulkDeleteEvent.execute(new Collection([[id(2), { partial: true }], [id(3), {}], [id(9), {}]]), { guildId: w.guild.id }, w.client as never);
    expect(await left()).toEqual([id(4)]);
    expect((await kb.store.get(w.guild.id, entry.id))!.sourceChangedAt).not.toBeNull();
  });

  it("takes the questions of a thread or channel along, and its place among the help channels", async () => {
    const thread = w.threads.open.id;
    await kb.store.settings.save(w.guild.id, kbSettingsSchema.parse({ helpChannels: [w.channels.general.id, w.channels.staff.id].map((channel) => ({ id: channel, mode: "answer", since: new Date().toISOString() })) }), "1");
    await ask(id(1), thread);
    await ask(id(2));
    await ask(id(3), w.channels.staff.id);
    await place(Events.ThreadDelete).execute({ id: thread, guildId: w.guild.id, client: w.client }, w.client as never);
    expect(await left()).toEqual([id(2), id(3)]);
    await place(Events.ChannelDelete).execute({ id: w.channels.general.id, guildId: w.guild.id, client: w.client }, w.client as never);
    expect(await left()).toEqual([id(3)]);
    expect((await kb.store.settings.get(w.guild.id)).helpChannels.map((one) => one.id)).toEqual([w.channels.staff.id]);
  });

  it("takes the questions of a deleted forum's posts along, which Discord doesn't report", async () => {
    await ask(id(1), "7".repeat(18));
    await ask(id(2));
    await place(Events.ChannelDelete).execute({ id: "8".repeat(18), guildId: w.guild.id, client: w.client }, w.client as never);
    expect(await left()).toEqual([id(2)]);
  });

  it("marks a copied answer when its message is edited, not when Discord only adds an embed", async () => {
    const entry = await kb.save({ guildId: w.guild.id, body: "x", sourceChannelId: w.channels.general.id, sourceMessageId: id(9) });
    const changed = async () => (await kb.store.get(w.guild.id, entry.id))!.sourceChangedAt;
    await helpUpdateEvent.execute({ content: "x" }, { id: id(9), guildId: w.guild.id, content: "x", editedTimestamp: 5 }, w.client as never);
    await helpUpdateEvent.execute({ content: null }, { id: id(9), guildId: w.guild.id, content: "x", editedTimestamp: null }, w.client as never);
    expect(await changed()).toBeNull();
    await helpUpdateEvent.execute({ content: "x" }, { id: id(9), guildId: w.guild.id, content: "y", editedTimestamp: 5 }, w.client as never);
    expect(await changed()).not.toBeNull();
  });
});

it("hands on what people write in a server, and nothing while the AI is off", async () => {
  const message = { inGuild: () => true, author: { bot: false }, webhookId: null, guildId: w.guild.id };
  await helpMessageEvent.execute(message, w.client as never);
  expect(desk.onHelpMessage).toHaveBeenCalledTimes(1);
  await helpMessageEvent.execute({ ...message, author: { bot: true } }, w.client as never);
  await helpMessageEvent.execute({ ...message, inGuild: () => false }, w.client as never);
  vi.stubEnv("AI_AGENT", "staff");
  await helpMessageEvent.execute(message, w.client as never);
  vi.stubEnv("AI_AGENT", "off");
  const gone = vi.spyOn(kb.store, "messagesGone");
  await helpMessageEvent.execute(message, w.client as never);
  await helpDeleteEvent.execute({ id: id(1), guildId: w.guild.id }, w.client as never);
  expect(desk.onHelpMessage).toHaveBeenCalledTimes(1);
  expect(gone).not.toHaveBeenCalled();
});
