// /ai: a server's own switches for ZARU's AI, and what it costs. The file is loaded with the bot, so of the AI it imports
// nothing; everything comes when the command is used. With AI_AGENT=off there is no such command (admin/index.ts).
import { MessageFlags, SlashCommandBuilder } from "discord.js";
import { AI_MODES, type AiServerMode } from "@knox/config";
import type { KnoxCommand } from "../../../types.js";

const MODE_NAMES: Record<AiServerMode, string> = { on: "on: everyone can ask, staff can act", answers: "answers: nobody can act through it", staff: "staff: only staff can use it", off: "off" };

export const aiCommand: KnoxCommand = {
  moduleId: "admin",
  guildOnly: true,
  // `status` is for everyone; the others look at who asks themselves
  requiredRank: "member",
  data: new SlashCommandBuilder()
    .setName("ai")
    .setDescription("ZARU's AI in this server")
    .addSubcommand((s) => s.setName("status").setDescription("Does the AI work here, and for whom"))
    .addSubcommand((s) =>
      s
        .setName("mode")
        .setDescription("Admins: switch the AI on or off, or to answers or staff only")
        .addStringOption((o) =>
          o
            .setName("set")
            .setDescription("What it may do here")
            .setRequired(true)
            .addChoices(...AI_MODES.map((value) => ({ name: MODE_NAMES[value], value }))),
        ),
    )
    .addSubcommand((s) => s.setName("channels").setDescription("Admins: where the AI stays out, and where it leaves plain replies alone"))
    .addSubcommand((s) => s.setName("trust").setDescription("Server owner: who counts as owner for the AI, and which roles it trusts to use 2FA"))
    .addSubcommand((s) => s.setName("usage").setDescription("Admins: what the AI cost here")),
  async execute(interaction, { client }) {
    const { guild } = interaction;
    if (!guild) return;
    const typed = (interaction as { isPrefix?: boolean }).isPrefix === true;
    const sub = interaction.options.getSubcommand();
    if (typed && sub !== "status" && sub !== "mode") return void (await interaction.reply({ content: `Use the slash command \`/ai ${sub}\`: only a slash command can answer privately.`, flags: MessageFlags.Ephemeral }));
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const panel = await import("../../../lib/agent/governance/panel.js");
    const say = (content: string) => interaction.editReply({ content: content.slice(0, 2_000), allowedMentions: { parse: [] } });
    switch (sub) {
      case "mode": {
        const mode = interaction.options.getString("set", true);
        await say((AI_MODES as readonly string[]).includes(mode) ? await panel.setMode(client, guild, interaction.user.id, mode as AiServerMode) : `Pick one of: ${AI_MODES.join(", ")}.`);
        return;
      }
      case "usage":
        return void (await say(await panel.usage(client, guild, interaction.user.id)));
      case "channels":
        return void (await interaction.editReply(await panel.openChannels(client, guild, interaction.user.id)));
      case "trust":
        return void (await interaction.editReply(await panel.openTrust(client, guild, interaction.user.id)));
      default:
        // typed in a channel, everyone there reads the answer
        await say(await panel.statusText(client, guild, await guild.members.fetch(interaction.user.id), typed));
    }
  },
};
