import { ChannelType, PermissionFlagsBits, SlashCommandBuilder } from "discord.js";
import { and, eq, sql } from "drizzle-orm";
import { memberProfiles } from "@knox/db";
import type { KnoxCommand } from "../../../types.js";
import { knoxEmbed } from "../../../interactions/embed.js";
import { getProfile } from "../../../lib/profiles.js";
import { isRealBirthday, returnRepTurn, takeRepTurn } from "../lib/social.js";

export const repCommand: KnoxCommand = {
  moduleId: "levels",
  guildOnly: true,
  data: new SlashCommandBuilder()
    .setName("rep")
    .setDescription("Give reputation (once a day)")
    .addUserOption((o) => o.setName("user").setDescription("Member").setRequired(true)),
  async execute(interaction, ctx) {
    if (!interaction.guild) return;
    const user = interaction.options.getUser("user", true);
    if (user.id === interaction.user.id || user.bot) {
      await interaction.reply({ content: "Pick someone else.", ephemeral: true });
      return;
    }
    const wait = takeRepTurn(interaction.guild.id, interaction.user.id);
    if (wait > 0) {
      await interaction.reply({ content: `You've given rep today. Try again <t:${Math.ceil((Date.now() + wait) / 1000)}:R>.`, ephemeral: true });
      return;
    }
    const guildId = interaction.guild.id;
    // +1 inside the UPDATE, so two reps at the same moment both count (read-then-write lost one)
    const row = await getProfile(ctx.client.db, guildId, user.id)
      .then(() =>
        ctx.client.db
          .update(memberProfiles)
          .set({ rep: sql`${memberProfiles.rep} + 1` })
          .where(and(eq(memberProfiles.guildId, guildId), eq(memberProfiles.userId, user.id)))
          .returning({ rep: memberProfiles.rep }),
      )
      .then((rows) => rows[0])
      .catch(() => undefined);
    if (!row) {
      returnRepTurn(interaction.guild.id, interaction.user.id);
      await interaction.reply({ content: "Couldn't give rep just now. Try again.", ephemeral: true });
      return;
    }
    const next = row.rep;
    await interaction.reply({
      embeds: [
        knoxEmbed(ctx.settings?.embedColor)
          .setTitle("Rep")
          .setDescription(`${user} now has **${next}** rep.`),
      ],
    });
  },
};

export const birthdayCommand: KnoxCommand = {
  moduleId: "levels",
  guildOnly: true,
  data: new SlashCommandBuilder()
    .setName("birthday")
    .setDescription("Set or announce birthdays")
    .addSubcommand((s) =>
      s
        .setName("set")
        .setDescription("Save your birthday")
        .addIntegerOption((o) => o.setName("month").setRequired(true).setMinValue(1).setMaxValue(12).setDescription("Month"))
        .addIntegerOption((o) => o.setName("day").setRequired(true).setMinValue(1).setMaxValue(31).setDescription("Day")),
    )
    .addSubcommand((s) =>
      s
        .setName("channel")
        .setDescription("Birthday announce channel")
        .addChannelOption((o) => o.setName("channel").setRequired(true).setDescription("Channel").addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)),
    ),
  async execute(interaction, ctx) {
    if (!interaction.guild || !ctx.settings) return;
    const sub = interaction.options.getSubcommand();
    if (sub === "set") {
      const month = interaction.options.getInteger("month", true);
      const day = interaction.options.getInteger("day", true);
      if (!isRealBirthday(month, day)) {
        await interaction.reply({ content: `**${month}/${day}** isn't a real date. Give the month (1–12), then the day.`, ephemeral: true });
        return;
      }
      await getProfile(ctx.client.db, interaction.guild.id, interaction.user.id);
      await ctx.client.db
        .update(memberProfiles)
        .set({ birthdayMonth: month, birthdayDay: day })
        .where(
          and(
            eq(memberProfiles.guildId, interaction.guild.id),
            eq(memberProfiles.userId, interaction.user.id),
          ),
        );
      await interaction.reply({ content: `Birthday saved: **${month}/${day}**.`, ephemeral: true });
      return;
    }
    const { persistGuildSettings } = await import("../../../config/save-settings.js");
    if (!interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild)) {
      await interaction.reply({ content: "Admins set the birthday channel.", ephemeral: true });
      return;
    }
    const channel = interaction.options.getChannel("channel", true);
    // a text command skips the option's channel types; a category or forum can't hold a birthday post
    if (channel.type !== ChannelType.GuildText && channel.type !== ChannelType.GuildAnnouncement) {
      await interaction.reply({ content: "Pick a text or announcement channel.", ephemeral: true });
      return;
    }
    await persistGuildSettings(ctx.client, interaction.guild.id, {
      ...ctx.settings,
      features: { ...ctx.settings.features, birthdayChannelId: channel.id },
    });
    await interaction.reply({ content: `Birthdays go to <#${channel.id}>.`, ephemeral: true });
  },
};
