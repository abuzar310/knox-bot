// AI chat channel: in the one channel set as features.aiChatChannelId, ZARU answers every message conversationally —
// general questions or questions about this server/channel — no prefix needed. Admin actions still need "ZARU, ..." or /zaru.
import { Events, type Message } from "discord.js";
import type { KnoxBoundEvent } from "../../../types.js";
import type { KnoxClient } from "../../../client.js";
import { aiProvider } from "../../../lib/ai-moderation.js";
import { conversationalReply } from "../../../lib/assistant/chat.js";
import { extractInstruction } from "../../admin/events/assistant.js";
import { prefixRouterTakes } from "../../../lib/prefix-message.js";
import { DEFAULT_PREFIX } from "../../../lib/prefix.js";
import { agentReady, startAgentTurn } from "../../../lib/agent/entry.js";
import { agentEnabledFor, agentFlag, answerSettings } from "../../../lib/agent/flags.js";
import { resolveKnoxRank } from "../../../permissions/resolve.js";
import { logger } from "../../../logger.js";

const cooldown = new Map<string, number>();
const COOLDOWN_MS = 3_000;

/** the new AI answers here; quick messages of one person are answered together (burst.ts), unless the owner switched that off */
async function answeredByAi(message: Message, client: KnoxClient): Promise<boolean> {
  if (!agentReady()) return false;
  if (agentEnabledFor("answer") && answerSettings().burstMs > 0) return (await (await import("../../../lib/agent/burst.js")).joinBurst(message)) === "handled";
  // a picture without words only says something next to other messages
  if (!message.content.trim()) return true;
  return (await startAgentTurn({ client, source: { kind: "message", message }, text: message.content, entry: "ai_channel", private: false })) === "handled";
}

/** a cooldown that has run out says nothing, so drop it; the map would otherwise keep every member who ever spoke */
export function onCooldown(key: string, now = Date.now(), map = cooldown): boolean {
  if (now - (map.get(key) ?? 0) < COOLDOWN_MS) return true;
  if (map.size >= 200) for (const [k, at] of map) if (now - at >= COOLDOWN_MS) map.delete(k);
  map.set(key, now);
  return false;
}

export const aiChatEvent: KnoxBoundEvent = {
  name: Events.MessageCreate,
  async execute(...args: unknown[]) {
    const message = args[0] as Message;
    if (!message.guild || message.author.bot) return;
    // a picture on its own can only join messages that wait for more
    const wordless = !message.content.trim();
    if (wordless && !(message.attachments.size && agentReady())) return;
    const client = message.client as KnoxClient;
    const cached = await client.guildConfig.get(message.guild.id);
    if (!cached.settings.moduleFlags.community) return;
    if (message.channelId !== cached.settings.features.aiChatChannelId) return;

    // let commands and admin instructions fall through to their own handlers: the prefix router takes the server's
    // prefix and also "?", "@ZARU …" and "zaru play …"; the assistant takes "zaru, …"
    const prefix = cached.settings.features.commandPrefix || DEFAULT_PREFIX;
    if (prefixRouterTakes(message.content, prefix, client)) return;
    // "zaru, …" belongs to the assistant only while the Admin module is on; otherwise nobody would answer it
    if (cached.settings.moduleFlags.admin && extractInstruction(message.content, client.user?.id)) return;
    if (!aiProvider()) return; // no key: stay quiet rather than nag every message
    if (await answeredByAi(message, client)) return;
    if (wordless) return;

    if (onCooldown(`${message.channelId}:${message.author.id}`)) return;

    const guild = message.guild;
    const channel = message.channel;
    if (!channel.isTextBased() || channel.isDMBased()) return;

    try {
      await channel.sendTyping().catch(() => undefined);
      const reply = await conversationalReply({
        client,
        guild,
        channel,
        speaker: message.member?.displayName ?? message.author.username,
        speakerId: message.author.id,
        // the server's own settings ask for it (/ai mode); with AI_AGENT=off there are none
        rank: message.member && agentFlag() !== "off" ? resolveKnoxRank(message.member, cached.permissionRows) : undefined,
        text: message.content,
        prefix,
        excludeId: message.id,
      });
      if (!reply) return;
      await message.reply({ content: reply.slice(0, 1900), allowedMentions: { parse: [], repliedUser: false } });
    } catch (err) {
      logger.warn({ err, guildId: guild.id }, "ai chat failed");
    }
  },
};
