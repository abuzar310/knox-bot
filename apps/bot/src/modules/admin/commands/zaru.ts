import { PermissionFlagsBits, SlashCommandBuilder } from "discord.js";
import type { KnoxCommand } from "../../../types.js";
import { handleInstruction, mayCommand } from "../../../lib/assistant/run.js";
import { conversationalReply } from "../../../lib/assistant/chat.js";
import { NO_MOD_POWER, isModerationAsk } from "../../../lib/assistant/discord-perm.js";
import { describeAsker, resolveKnoxRank } from "../../../permissions/resolve.js";
import { agentReady, startAgentTurn } from "../../../lib/agent/entry.js";

export const zaruCommand: KnoxCommand = {
  moduleId: "admin",
  guildOnly: true,
  requiredRank: "admin",
  data: new SlashCommandBuilder()
    .setName("zaru")
    .setDescription("Ask ZARU in plain words. Admins only — members use the prefix.")
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
    .addStringOption((o) => o.setName("do").setDescription('e.g. "what can I play" or, for staff, "kick Rahul, spamming"').setRequired(true).setMaxLength(1500))
    .addAttachmentOption((o) => o.setName("file").setDescription("an image to use: for an emoji, the server icon, or a post").setRequired(false)),
  async execute(interaction, ctx) {
    const guild = interaction.guild;
    if (!guild) return;
    if (agentReady()) {
      const source = { kind: "interaction", interaction, attachment: interaction.options.getAttachment("file") } as const;
      if ((await startAgentTurn({ client: ctx.client, source, text: interaction.options.getString("do", true), entry: "slash_zaru", private: false })) === "handled") return;
    }
    const member = guild.members.cache.get(interaction.user.id) ?? (await guild.members.fetch(interaction.user.id).catch(() => null));
    const channel = interaction.channel;
    if (!member || !channel || !channel.isTextBased() || channel.isDMBased()) {
      if (interaction.deferred) await interaction.editReply("Discord didn't tell me who or where you are. Try again.");
      return;
    }
    const text = interaction.options.getString("do", true);
    const staff = await mayCommand(ctx.client, member);
    if (!staff && isModerationAsk(text)) {
      if (interaction.deferred) await interaction.editReply(NO_MOD_POWER);
      else await interaction.reply({ content: NO_MOD_POWER, ephemeral: true });
      return;
    }
    if (!interaction.deferred) await interaction.deferReply();
    if (staff) {
      const file = interaction.options.getAttachment("file");
      // the interaction id carries Discord's own time, so "messages since I asked" doesn't depend on this PC's clock
      const result = await handleInstruction(ctx.client, member, channel, text, file ? [file.url] : [], interaction.id);
      await interaction.editReply(result);
      return;
    }
    const cached = await ctx.client.guildConfig.get(guild.id);
    const asker = describeAsker(member, resolveKnoxRank(member, cached.permissionRows));
    const reply = await conversationalReply({
      client: ctx.client,
      guild,
      channel,
      speaker: member.displayName,
      speakerId: member.id,
      alwaysAnswer: true,
      text,
      prefix: cached.settings.features.commandPrefix || "?",
      rank: asker.rank,
      roles: asker.roles,
      powers: asker.powers,
    });
    await interaction.editReply(reply?.slice(0, 1900) || "I didn't catch that.");
  },
};
