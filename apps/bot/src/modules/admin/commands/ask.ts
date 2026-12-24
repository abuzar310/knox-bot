// /ask: a question to ZARU's AI from anyone, with a picture or text file if they like, and only for themselves if they like
// (design.md §1.1, N3). It obeys the same limits as every other question, but always says why when there is no answer.
import { ChannelType, MessageFlags, PermissionFlagsBits, SlashCommandBuilder, type ChatInputCommandInteraction, type Message } from "discord.js";
import type { KnoxCommand } from "../../../types.js";
import type { KnoxClient } from "../../../client.js";
import { agentReady, startAgentTurn } from "../../../lib/agent/entry.js";
import { conversationalReply } from "../../../lib/assistant/chat.js";
import { replayedByCatchUp } from "../../../lib/prefix-message.js";
import { describeAsker, resolveKnoxRank } from "../../../permissions/resolve.js";

const NO_ANSWER = "I can't answer that right now. Try again in a moment.";

/** only the asker sees the answer: they asked for that, or an answer in this channel would be out of place */
export function answersInPrivate(interaction: ChatInputCommandInteraction): boolean {
  if (interaction.options.getBoolean("private")) return true;
  const { channel, guild, memberPermissions } = interaction;
  if (!channel || channel.isDMBased() || !guild || !memberPermissions) return true;
  const base = channel.isThread() ? channel.parent : channel;
  if (!base || base.type === ChannelType.GuildAnnouncement || base.id === guild.rulesChannelId) return true;
  return !memberPermissions.has(channel.isThread() ? PermissionFlagsBits.SendMessagesInThreads : PermissionFlagsBits.SendMessages);
}

const isTyped = (interaction: ChatInputCommandInteraction): boolean => (interaction as { isPrefix?: boolean }).isPrefix === true;

/** the message behind a typed "?ask …": a typed question is answered like any other message */
function typedMessage(interaction: ChatInputCommandInteraction): Message | null {
  return interaction.channel?.messages.cache.find((m) => m.author.id === interaction.user.id && m.createdTimestamp === interaction.createdTimestamp) ?? null;
}

/** everything after the word: the prefix parser hands out one word per option */
const typedQuestion = (content: string): string => content.replace(/^[\s\S]*?\bask\b\s*(?:question\s*[:=]\s*)?/i, "").trim();

/** what ZARU's chat answered before the AI brain; null when there is nothing to say */
async function chatAnswer(interaction: ChatInputCommandInteraction, client: KnoxClient, text: string): Promise<string | null> {
  const { guild, channel } = interaction;
  const member = guild ? (guild.members.cache.get(interaction.user.id) ?? (await guild.members.fetch(interaction.user.id).catch(() => null))) : null;
  if (!guild || !member || !channel?.isTextBased() || channel.isDMBased()) return null;
  const { settings, permissionRows } = await client.guildConfig.get(guild.id);
  const asker = describeAsker(member, resolveKnoxRank(member, permissionRows));
  return conversationalReply({ client, guild, channel, speaker: member.displayName, speakerId: member.id, alwaysAnswer: true, text, prefix: settings.features.commandPrefix || "?", rank: asker.rank, roles: asker.roles, powers: asker.powers });
}

export const askCommand: KnoxCommand = {
  moduleId: "admin",
  guildOnly: true,
  requiredRank: "member",
  data: new SlashCommandBuilder()
    .setName("ask")
    .setDescription("Ask ZARU anything: this server, a picture or file, the web")
    .addStringOption((o) => o.setName("question").setDescription("What do you want to know?").setRequired(true).setMaxLength(1500))
    .addAttachmentOption((o) => o.setName("file").setDescription("A picture (up to 5 MB) or a text file (up to 1 MB) to look at").setRequired(false))
    .addBooleanOption((o) => o.setName("private").setDescription("Only you see the answer").setRequired(false))
    .addBooleanOption((o) => o.setName("deep").setDescription("Think harder: slower and more careful, a few times a day").setRequired(false)),
  async execute(interaction, { client }) {
    let text = interaction.options.getString("question", true);
    if (isTyped(interaction)) {
      const message = typedMessage(interaction);
      text = (message && typedQuestion(message.content)) || text;
      // only a slash command can answer one person
      if (/(?:^|\s)private\s*[:=]\s*(?:true|yes|on|1)\b/i.test(text)) return void (await interaction.reply("Only the slash command can answer you privately: use `/ask private:True`."));
      const turn = message ? await startAgentTurn({ client, source: { kind: "message", message }, text, entry: replayedByCatchUp(message.id) ? "catch_up" : "prefix", private: false }) : "legacy";
      if (turn === "legacy") return void (await interaction.reply({ content: (await chatAnswer(interaction, client, text))?.slice(0, 1900) || NO_ANSWER }));
      // the answer went out as a reply of its own (or the question got none): the dispatcher adds nothing
      Object.defineProperty(interaction, "replied", { value: true, configurable: true });
      return;
    }
    const inPrivate = answersInPrivate(interaction);
    const source = { kind: "interaction", interaction, attachment: interaction.options.getAttachment("file") } as const;
    const { guild } = interaction;
    // past its limits the question is answered the normal way, with a line that says so
    const deep = interaction.options.getBoolean("deep") && guild && agentReady() ? { label: "deep", profile: (await import("../../../lib/agent/more/deep.js")).deepProfile(client, guild, interaction.user.id, "plain") } : {};
    if ((await startAgentTurn({ client, source, text, entry: "slash_ask", private: inPrivate, ...deep })) === "handled") return;
    if (!interaction.deferred) await interaction.deferReply(inPrivate ? { flags: MessageFlags.Ephemeral } : {});
    await interaction.editReply({ content: (await chatAnswer(interaction, client, text))?.slice(0, 1900) || NO_ANSWER, allowedMentions: { parse: [] } });
  },
};
