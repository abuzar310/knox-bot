// Messages and slash commands as the bot's own handlers get them, for the stress tests that go through the real entry
// points: every handler that index.ts connects, on the fake Discord. Tests only.
import { MessageFlags, type ChatInputCommandInteraction, type GuildMember, type GuildTextBasedChannel, type Message } from "discord.js";
import type { KnoxClient } from "../../../client.js";
import { askCommand } from "../../../modules/admin/commands/ask.js";
import { agentContinueEvent } from "../../../modules/admin/events/agent-continue.js";
import { assistantEvent } from "../../../modules/admin/events/assistant.js";
import { aiChatEvent } from "../../../modules/community/events/ai-chat.js";
import { handlePrefixMessage, noteLiveMessage } from "../../prefix-message.js";
import { routeZaruSentence } from "../../prefix-zaru.js";
import { nextId, type FakeServer } from "../testing/fakes.js";

/** one message to every handler that could answer it, as index.ts wires them */
export async function deliver(client: KnoxClient, message: Message): Promise<void> {
  await Promise.all([
    Promise.resolve(assistantEvent.execute(message as never)),
    Promise.resolve(aiChatEvent.execute(message as never)),
    Promise.resolve(agentContinueEvent.execute(message as never)),
    routeZaruSentence(message, client, () => handlePrefixMessage(message, client)),
    Promise.resolve(noteLiveMessage(message.id)),
  ]);
}

/** a message in the channel and its cache, as after the gateway's event */
export async function write(server: FakeServer, member: GuildMember, channel: GuildTextBasedChannel, content: string): Promise<Message> {
  const id = server.addMessage(channel.id, { authorId: member.id, content, at: Date.now() });
  return channel.messages.fetch(id);
}

export type Slash = { interaction: ChatInputCommandInteraction; shown: Array<{ content: string; alone: boolean }> };

/** /ask from this member; `shown` is what people see of it */
export function slashAsk(client: KnoxClient, member: GuildMember, channel: GuildTextBasedChannel, question: string, around: (run: () => void) => Promise<void> = async (run) => run()): Slash {
  const shown: Slash["shown"] = [];
  const alone = (o: { flags?: unknown } | undefined) => o?.flags === MessageFlags.Ephemeral;
  let first: Slash["shown"][number] | null = null;
  const post = async (body: { content?: string; flags?: unknown }, edit: boolean) => {
    await around(() => {
      if (edit && first) first.content = body.content ?? "";
      else shown.push({ content: body.content ?? "", alone: alone(body) });
    });
    return { id: nextId(), channelId: channel.id, edit: async (b: { content?: string }) => void (first && (first.content = b.content ?? "")) };
  };
  const interaction: Record<string, unknown> = {
    id: nextId(), createdTimestamp: Date.now(), guild: member.guild, guildId: member.guild.id, member, user: member.user, channel, channelId: channel.id, client,
    memberPermissions: member.permissionsIn(channel as never), deferred: false, replied: false, ephemeral: null,
    options: { getString: () => question, getAttachment: () => null, getBoolean: () => null },
    deferReply: async (o?: { flags?: unknown }) => {
      await around(() => {
        interaction.deferred = true;
        shown.push((first = { content: "thinking…", alone: alone(o) }));
      });
    },
    editReply: (body: { content?: string }) => post(body, true),
    followUp: (body: { content?: string }) => post(body, false),
    deleteReply: async () => {
      await around(() => {
        shown.splice(shown.indexOf(first!), 1);
        first = null;
      });
    },
  };
  return { interaction: interaction as unknown as ChatInputCommandInteraction, shown };
}

export const runAsk = async (client: KnoxClient, slash: Slash): Promise<void> => askCommand.execute(slash.interaction, { client } as never);
