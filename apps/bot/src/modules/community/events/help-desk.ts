// What the help channels hear: new messages, and messages, threads and channels that go. Loaded with the bot, also with
// AI_AGENT=off, so of the AI it imports only the switches; without the running AI every event ends right here.
import { Events, type Collection, type Message, type PartialMessage } from "discord.js";
import { agentReady } from "../../../lib/agent/entry.js";
import { agentEnabledFor } from "../../../lib/agent/flags.js";
import { logger } from "../../../logger.js";
import type { KnoxClient } from "../../../client.js";
import type { KnoxBoundEvent } from "../../../types.js";

const failed = (what: string, guildId: string) => (err: unknown): void => void logger.warn({ err, guildId }, what);

export const helpMessageEvent: KnoxBoundEvent = {
  name: Events.MessageCreate,
  async execute(...args: unknown[]) {
    const message = args[0] as Message;
    if (!message.inGuild() || message.author.bot || message.webhookId || !agentReady() || !agentEnabledFor("answer")) return;
    await (await import("../../../lib/agent/kb/desk.js")).onHelpMessage(message).catch(failed("a message in a help channel could not be looked at", message.guildId));
  },
};

/** the store of the running AI; null while it is off */
async function store() {
  return agentReady() ? ((await import("../../../lib/agent/kb/runtime.js")).kbRuntime()?.store ?? null) : null;
}

const KEPT = "what the knowledge base holds about something that was deleted could not be brought up to date";

export const helpDeleteEvent: KnoxBoundEvent = {
  name: Events.MessageDelete,
  async execute(...args: unknown[]) {
    const message = args[0] as Message | PartialMessage;
    if (message.guildId) await (await store())?.messagesGone(message.guildId, [message.id]).catch(failed(KEPT, message.guildId));
  },
};

/** /purge and the house jobs delete many at once, and Discord reports that as one event */
export const helpBulkDeleteEvent: KnoxBoundEvent = {
  name: Events.MessageBulkDelete,
  async execute(...args: unknown[]) {
    const [messages, channel] = args as [Collection<string, Message | PartialMessage>, { guildId?: string }];
    if (channel.guildId) await (await store())?.messagesGone(channel.guildId, [...messages.keys()]).catch(failed(KEPT, channel.guildId));
  },
};

export const helpUpdateEvent: KnoxBoundEvent = {
  name: Events.MessageUpdate,
  async execute(...args: unknown[]) {
    const [before, after] = args as [Message | PartialMessage, Message | PartialMessage];
    // Discord reports an embed that was unfurled as an edit too
    if (after.guildId && after.editedTimestamp && before.content !== after.content) await (await store())?.messageEdited(after.guildId, after.id).catch(failed(KEPT, after.guildId));
  },
};

export const helpPlaceEvents: KnoxBoundEvent[] = ([Events.ThreadDelete, Events.ChannelDelete] as const).map((name) => ({
  name,
  async execute(...args: unknown[]) {
    const place = args[0] as { id: string; guildId?: string; client: KnoxClient };
    if (!place.guildId || !(await store())) return;
    await (await import("../../../lib/agent/kb/setup.js")).placeGone(place.guildId, place.id).catch(failed(KEPT, place.guildId));
    // its threads go with it, and Discord reports none of them
    if (name === Events.ChannelDelete) await (await import("../../../lib/agent/kb/ends.js")).sweepPlaces(place.client, [place.guildId]).catch(failed(KEPT, place.guildId));
  },
}));
