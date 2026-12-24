// /kb: what ZARU may tell people about this server, for admins. Loaded with the bot, also with AI_AGENT=off, so of the
// AI it imports only the switches; everything else comes when the command is used.
import { ChannelType, MessageFlags, PermissionFlagsBits, SlashCommandBuilder, type ChatInputCommandInteraction } from "discord.js";
import type { KnoxClient } from "../../../client.js";
import { agentReady } from "../../../lib/agent/entry.js";
import { agentEnabledFor, guildAiPolicy } from "../../../lib/agent/flags.js";
import type { KnoxCommand } from "../../../types.js";

const AI_IS_OFF = "The knowledge base is part of ZARU's AI, which is switched off.";
const NOT_HERE = "The knowledge base isn't available in this server.";

export const kbCommand: KnoxCommand = {
  moduleId: "community",
  guildOnly: true,
  requiredRank: "admin",
  data: new SlashCommandBuilder()
    .setName("kb")
    .setDescription("Knowledge base: the answers ZARU may give about this server")
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
    .addSubcommand((s) => s.setName("add").setDescription("Save an answer or a fact"))
    .addSubcommand((s) =>
      s
        .setName("edit")
        .setDescription("Change a saved answer")
        .addIntegerOption((o) => o.setName("id").setDescription("Its number, from /kb list").setRequired(true).setMinValue(1)),
    )
    .addSubcommand((s) =>
      s
        .setName("remove")
        .setDescription("Remove a saved answer")
        .addIntegerOption((o) => o.setName("id").setDescription("Its number, from /kb list").setRequired(true).setMinValue(1)),
    )
    .addSubcommand((s) =>
      s
        .setName("list")
        .setDescription("The saved answers")
        .addStringOption((o) => o.setName("search").setDescription("Words to look for").setMaxLength(100))
        .addIntegerOption((o) => o.setName("page").setDescription("Page").setMinValue(1).setMaxValue(100)),
    )
    .addSubcommand((s) =>
      s
        .setName("channel")
        .setDescription("Let ZARU answer questions in a channel or forum by itself")
        .addChannelOption((o) => o.setName("channel").setDescription("Which one").addChannelTypes(ChannelType.GuildText, ChannelType.GuildForum).setRequired(true))
        .addStringOption((o) =>
          o
            .setName("mode")
            .setDescription("Without this it only watches")
            .addChoices({ name: "watch: post nothing, show me what it would say", value: "watch" }, { name: "answer: answer questions there", value: "answer" }, { name: "off", value: "off" }),
        ),
    )
    .addSubcommand((s) =>
      s
        .setName("settings")
        .setDescription("Show or change the help desk")
        .addRoleOption((o) => o.setName("helper_role").setDescription("Pinged when ZARU has no answer"))
        .addChannelOption((o) => o.setName("staff_channel").setDescription("Where staff hear about it").addChannelTypes(ChannelType.GuildText))
        .addBooleanOption((o) => o.setName("topics").setDescription("Appeals, reports, payments and hacked accounts always go to staff"))
        .addStringOption((o) => o.setName("clear").setDescription("Take one away").addChoices({ name: "helper role", value: "helper_role" }, { name: "staff channel", value: "staff_channel" })),
    )
    .addSubcommand((s) => s.setName("report").setDescription("Last week's questions, and the ones without an answer")),
  async execute(interaction, { client }) {
    const refuse = (content: string) => interaction.reply({ content, flags: MessageFlags.Ephemeral });
    if ((interaction as { isPrefix?: boolean }).isPrefix) return void (await refuse("Use the slash command `/kb` for this: only you see its answers."));
    if (!agentReady() || !agentEnabledFor("agent")) return void (await refuse(AI_IS_OFF));
    if (!interaction.inCachedGuild() || !guildAiPolicy(interaction.guild).agent) return void (await refuse(NOT_HERE));
    await run(interaction, client);
  },
};

async function run(interaction: ChatInputCommandInteraction<"cached">, client: KnoxClient): Promise<void> {
  const { kbRuntime } = await import("../../../lib/agent/kb/runtime.js");
  if (!kbRuntime()) return void (await interaction.reply({ content: "The knowledge base isn't ready yet. Try again in a minute.", flags: MessageFlags.Ephemeral }));
  const { openSave } = await import("../../../lib/agent/kb/ui-save.js");
  const { ADMINS_ONLY, mayManage, runKnowledge } = await import("../../../lib/agent/kb/run.js");
  if (!(await mayManage(client, interaction.member))) return void (await interaction.reply({ content: ADMINS_ONLY, flags: MessageFlags.Ephemeral }));
  const { options } = interaction;
  switch (options.getSubcommand()) {
    case "add":
      return openSave(interaction, client, { kind: "new" });
    case "edit":
      return openSave(interaction, client, { kind: "entry", id: options.getInteger("id", true) });
    case "remove":
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      return runKnowledge(interaction, { client, input: { action: "remove", id: options.getInteger("id", true) }, origin: null });
    case "list": {
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      const { listPage } = await import("../../../lib/agent/kb/report.js");
      return void (await interaction.editReply(await listPage(interaction.guild, interaction.member, options.getString("search") ?? "", options.getInteger("page") ?? 1)));
    }
    case "report": {
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      const { reportFor } = await import("../../../lib/agent/kb/report.js");
      return void (await interaction.editReply(await reportFor(interaction.guild, interaction.member)));
    }
    default: {
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      await interaction.editReply({ content: await setUp(interaction, client), allowedMentions: { parse: [] } });
    }
  }
}

/** /kb channel and /kb settings */
async function setUp({ guild, member, options }: ChatInputCommandInteraction<"cached">, client: KnoxClient): Promise<string> {
  const { changeSettings, setHelpChannel, settingsText } = await import("../../../lib/agent/kb/setup.js");
  if (options.getSubcommand() === "channel") {
    const channel = guild.channels.cache.get(options.getChannel("channel", true).id);
    return channel ? (await setHelpChannel(client, member, channel, (options.getString("mode") ?? "watch") as "watch" | "answer" | "off")).line : "I can't see that channel.";
  }
  const clear = options.getString("clear");
  const picked = options.getChannel("staff_channel");
  const role = options.getRole("helper_role");
  const topics = options.getBoolean("topics");
  if (!clear && !picked && !role && topics === null) return settingsText(client, member);
  const staffChannel = picked ? guild.channels.cache.get(picked.id) : clear === "staff_channel" ? null : undefined;
  if (picked && !staffChannel) return "I can't see that channel.";
  return changeSettings(client, member, { helperRole: role ?? (clear === "helper_role" ? null : undefined), staffChannel, ...(topics === null ? {} : { topics }) });
}
