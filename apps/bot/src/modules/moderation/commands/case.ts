import { PermissionFlagsBits, RESTJSONErrorCodes, SlashCommandBuilder } from "discord.js";
import { and, eq } from "drizzle-orm";
import { modCases } from "@knox/db";
import type { KnoxCommand } from "../../../types.js";
import { knoxEmbed } from "../../../interactions/router.js";
import { persistGuildSettings } from "../../../config/save-settings.js";
import { evidenceRefusal } from "../lib/audit-cases.js";
import { getCase, reasonEditRefusal, voidRefusal, voidWarn } from "../lib/cases.js";
import { formatDuration } from "../lib/duration.js";
import { canModerate, logLine } from "../lib/modlog.js";
import { askYesNo } from "../lib/yes-no.js";

export const caseCommand: KnoxCommand = {
  moduleId: "moderation",
  guildOnly: true,
  requiredRank: "mod",
  data: new SlashCommandBuilder()
    .setName("case")
    .setDescription("Look up or correct a moderation case")
    .setDefaultMemberPermissions(PermissionFlagsBits.ModerateMembers)
    .addSubcommand((s) =>
      s
        .setName("view")
        .setDescription("Show a case")
        .addIntegerOption((o) => o.setName("number").setDescription("Case number").setRequired(true).setMinValue(1)),
    )
    .addSubcommand((s) =>
      s
        .setName("edit")
        .setDescription("Change the reason on a case")
        .addIntegerOption((o) => o.setName("number").setDescription("Case number").setRequired(true).setMinValue(1))
        .addStringOption((o) => o.setName("reason").setDescription("New reason").setRequired(true).setMaxLength(500)),
    )
    .addSubcommand((s) =>
      s
        .setName("evidence")
        .setDescription("Add a link or a note as evidence to a case you made")
        .addIntegerOption((o) => o.setName("number").setDescription("Case number").setRequired(true).setMinValue(1))
        .addStringOption((o) =>
          o.setName("text").setDescription("A message link, an image link, or a short note").setRequired(true).setMaxLength(1000),
        ),
    )
    .addSubcommand((s) =>
      s
        .setName("void")
        .setDescription("Take back a warning that was a mistake: it stays on record but no longer counts")
        .addIntegerOption((o) => o.setName("number").setDescription("Case number").setRequired(true).setMinValue(1))
        .addStringOption((o) => o.setName("why").setDescription("Why it was a mistake").setRequired(true).setMaxLength(500)),
    )
    .addSubcommand((s) =>
      s
        .setName("manual")
        .setDescription("Cases for a timeout, kick or ban done by hand in Discord: on or off (needs Manage Server)")
        .addBooleanOption((o) => o.setName("enabled").setDescription("On: actions done by hand become cases too").setRequired(true)),
    ),
  async execute(interaction, ctx) {
    if (!interaction.guild) return;
    const sub = interaction.options.getSubcommand();

    if (sub === "manual") {
      if (!interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild)) {
        await interaction.reply({ content: "You need Manage Server to change this.", ephemeral: true });
        return;
      }
      const cached = await ctx.client.guildConfig.get(interaction.guild.id);
      if (cached.degraded) {
        await interaction.reply({ content: "The settings are still loading. Try again in a moment.", ephemeral: true });
        return;
      }
      const enabled = interaction.options.getBoolean("enabled", true);
      await persistGuildSettings(ctx.client, interaction.guild.id, {
        ...cached.settings,
        moderation: { ...cached.settings.moderation, manualCases: enabled },
      });
      await interaction.reply({
        content: enabled
          ? "On: a timeout, kick, ban or unban done by hand in Discord becomes a numbered case in the mod-log, like one done with a command. ZARU needs the View Audit Log permission for it."
          : "Off: only actions done with ZARU's commands become cases.",
        ephemeral: true,
      });
      return;
    }

    const number = interaction.options.getInteger("number", true);
    const modCase = await getCase(ctx.client.db, interaction.guild.id, number);
    if (!modCase) {
      await interaction.reply({ content: `Case #${number} not found.`, ephemeral: true });
      return;
    }

    // the record of a case is changed only by the moderator who acted, or by someone who manages the server
    const by = {
      userId: interaction.user.id,
      managesServer: interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild) ?? false,
      botId: ctx.client.user?.id ?? "",
    };

    if (sub === "evidence") {
      const refusal = evidenceRefusal(modCase, by);
      if (refusal) {
        await interaction.reply({ content: refusal, ephemeral: true });
        return;
      }
      const text = interaction.options.getString("text", true).trim();
      if (!text) {
        await interaction.reply({ content: "Give a link or a short note.", ephemeral: true });
        return;
      }
      await ctx.client.db
        .update(modCases)
        .set({ evidence: text })
        .where(and(eq(modCases.guildId, interaction.guild.id), eq(modCases.caseNumber, number)));
      await interaction.reply({ content: `Case #${number}: evidence ${modCase.evidence ? "replaced" : "added"}.`, ephemeral: true });
      await logLine(interaction.guild, ctx.settings, "Evidence added", `${interaction.user.tag} added evidence to case #${number}: ${text}`);
      return;
    }

    if (sub === "edit") {
      const reason = interaction.options.getString("reason", true);
      const refusal = evidenceRefusal(modCase, by, "change the reason on") ?? reasonEditRefusal(modCase, reason);
      if (refusal) {
        await interaction.reply({ content: refusal, ephemeral: true });
        return;
      }
      await ctx.client.db
        .update(modCases)
        .set({ reason })
        .where(and(eq(modCases.guildId, interaction.guild.id), eq(modCases.caseNumber, number)));
      await interaction.reply({ content: `Case #${number}: reason updated.`, ephemeral: true });
      await logLine(interaction.guild, ctx.settings, "Case edited", `${interaction.user.tag} changed the reason on case #${number} to: ${reason}`);
      return;
    }

    if (sub === "void") {
      const { guild, user } = interaction;
      const why = interaction.options.getString("why", true);
      const check = async (): Promise<string | null> => {
        const now = await getCase(ctx.client.db, guild.id, number);
        if (!now) return `Case #${number} not found.`;
        if (now.targetId === user.id) return "That case is about you, so someone else has to do that.";
        const refusal = evidenceRefusal(now, by, "void") ?? voidRefusal(now);
        if (refusal) return refusal;
        const asker = await guild.members.fetch(user.id);
        try {
          return canModerate(asker, await guild.members.fetch(now.targetId));
        } catch (err) {
          // nobody is above someone who left; any other answer says nothing about them
          return (err as { code?: unknown }).code === RESTJSONErrorCodes.UnknownMember ? null : "I couldn't check that member right now; try again in a moment.";
        }
      };
      const refusal = await check();
      if (refusal) {
        await interaction.reply({ content: refusal, ephemeral: true });
        return;
      }
      await askYesNo(
        interaction,
        `Void the warning of case #${number}? It stays on record, but it no longer counts.`,
        async () => {
          // someone may have changed the case while the question waited
          const changed = await check();
          if (changed || !(await voidWarn(ctx.client.db, guild.id, number, user.id))) return { content: changed ?? `Case #${number} was changed in the meantime.`, embeds: [] };
          await logLine(guild, ctx.settings, "Case voided", `${user.tag} voided case #${number}: ${why}`);
          return { content: `Case #${number} is void: it no longer counts.`, embeds: [] };
        },
        ctx.settings?.embedColor,
      );
      return;
    }

    const embed = knoxEmbed(ctx.settings?.embedColor)
      .setTitle(`Case #${modCase.caseNumber}`)
      .addFields(
        { name: "Type", value: modCase.type, inline: true },
        { name: "Active", value: modCase.active ? "yes" : "no", inline: true },
        { name: "Target", value: `<@${modCase.targetId}> (\`${modCase.targetId}\`)` },
        {
          name: "Moderator",
          value: `<@${modCase.moderatorId}> (\`${modCase.moderatorId}\`)`,
        },
        { name: "Reason", value: modCase.reason.slice(0, 1000) },
      )
      .setTimestamp(modCase.createdAt);

    if (modCase.durationMs) {
      embed.addFields({
        name: "Duration",
        value: formatDuration(modCase.durationMs),
        inline: true,
      });
    }
    if (modCase.source === "audit") embed.addFields({ name: "How", value: "Done by hand in Discord (read from the audit log)", inline: true });
    if (modCase.evidence) embed.addFields({ name: "Evidence", value: modCase.evidence.slice(0, 1000) });

    await interaction.reply({ embeds: [embed], ephemeral: true });
  },
};
