import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  PermissionFlagsBits,
  SlashCommandBuilder,
} from "discord.js";
import { and, desc, eq, sql } from "drizzle-orm";
import { giveaways } from "@knox/db";
import type { KnoxCommand } from "../../../types.js";
import { knoxEmbed } from "../../../interactions/embed.js";
import { parseDuration } from "../../moderation/lib/duration.js";
import { MAX_PRIZE_LENGTH, entriesWithout, finishGiveaway, pickWinners, shownPrize } from "../lib/giveaway-finish.js";

export const GIVEAWAY_JOIN_ID = "knox:giveaway:join";

export const giveawayCommand: KnoxCommand = {
  moduleId: "community",
  guildOnly: true,
  requiredRank: "mod",
  data: new SlashCommandBuilder()
    .setName("giveaway")
    .setDescription("Run a giveaway")
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageMessages)
    .addSubcommand((s) =>
      s
        .setName("start")
        .setDescription("Start a giveaway")
        .addStringOption((o) => o.setName("prize").setRequired(true).setDescription("Prize").setMaxLength(MAX_PRIZE_LENGTH))
        .addStringOption((o) => o.setName("duration").setRequired(true).setDescription("e.g. 10m, 1h, 1d"))
        .addIntegerOption((o) =>
          o.setName("winners").setDescription("Winner count").setMinValue(1).setMaxValue(20),
        )
        .addRoleOption((o) => o.setName("required-role").setDescription("Only members with this role can enter"))
        .addRoleOption((o) => o.setName("bonus-role").setDescription("Members with this role get extra entries"))
        .addIntegerOption((o) =>
          o.setName("bonus-entries").setDescription("Extra entries for the bonus role (default 1)").setMinValue(1).setMaxValue(10),
        )
        .addIntegerOption((o) =>
          o.setName("min-account-age").setDescription("Minimum account age in days (anti-alt)").setMinValue(1).setMaxValue(3650),
        ),
    )
    .addSubcommand((s) => s.setName("end").setDescription("End the giveaway in this channel now"))
    .addSubcommand((s) => s.setName("reroll").setDescription("Pick a new winner for the last giveaway in this channel")),
  async execute(interaction, ctx) {
    if (!interaction.guild || !interaction.channel || !interaction.channel.isTextBased()) return;
    const sub = interaction.options.getSubcommand();
    if (sub === "reroll") {
      const [last] = await ctx.client.db
        .select()
        .from(giveaways)
        .where(and(eq(giveaways.guildId, interaction.guild.id), eq(giveaways.channelId, interaction.channelId), eq(giveaways.ended, true)))
        .orderBy(desc(giveaways.endsAt))
        .limit(1);
      if (!last) {
        await interaction.reply({ content: "No finished giveaway in this channel to reroll.", ephemeral: true });
        return;
      }
      // the draw takes winners out of the pool, so a reroll can't pick them again; bonus entries still count
      const [winner] = pickWinners(last.entries, 1);
      if (!winner) {
        await interaction.reply({ content: `There's nobody left to pick for **${shownPrize(last.prize)}**: everyone who joined has already won, or nobody joined.`, ephemeral: true });
        return;
      }
      // every copy of the new winner leaves the pool too, but only while they are still in it: two rerolls read the
      // same pool and may pick the same person, and only the first to take them out may announce them
      const [taken] = await ctx.client.db
        .update(giveaways)
        .set({ entries: entriesWithout([winner]) })
        .where(and(eq(giveaways.id, last.id), sql`${giveaways.entries} @> ${JSON.stringify([winner])}::jsonb`))
        .returning({ id: giveaways.id });
      if (!taken) {
        await interaction.reply({ content: "Another reroll just picked from this giveaway. Run `/giveaway reroll` again.", ephemeral: true });
        return;
      }
      await interaction.reply({ content: `🎉 Reroll: <@${winner}> wins **${shownPrize(last.prize)}**!`, allowedMentions: { users: [winner] } });
      return;
    }
    if (sub === "start") {
      const prize = interaction.options.getString("prize", true);
      const duration = parseDuration(interaction.options.getString("duration", true));
      if (!duration) {
        await interaction.reply({ content: "Duration like `10m`, `1h`, or `1d`.", ephemeral: true });
        return;
      }
      const winnerCount = interaction.options.getInteger("winners") ?? 1;
      const requiredRole = interaction.options.getRole("required-role");
      const bonusRole = interaction.options.getRole("bonus-role");
      const bonusEntries = bonusRole ? interaction.options.getInteger("bonus-entries") ?? 1 : 0;
      const minAccountDays = interaction.options.getInteger("min-account-age") ?? 0;
      const endsAt = new Date(Date.now() + duration);
      const reqLines: string[] = [];
      if (requiredRole) reqLines.push(`Must have <@&${requiredRole.id}>`);
      if (minAccountDays > 0) reqLines.push(`Account older than ${minAccountDays} day${minAccountDays === 1 ? "" : "s"}`);
      if (bonusRole && bonusEntries > 0)
        reqLines.push(`<@&${bonusRole.id}> gets +${bonusEntries} ${bonusEntries === 1 ? "entry" : "entries"}`);
      const reqBlock = reqLines.length ? `\n\n**Requirements**\n${reqLines.map((l) => `• ${l}`).join("\n")}` : "";
      await interaction.reply({
        embeds: [
          knoxEmbed(ctx.settings?.embedColor)
            .setTitle("Giveaway")
            .setDescription(`**${prize}**\nWinners: **${winnerCount}**\nEnds <t:${Math.floor(endsAt.getTime() / 1000)}:R>${reqBlock}`)
            .setFooter({ text: "Click Join to enter" }),
        ],
        components: [
          new ActionRowBuilder<ButtonBuilder>().addComponents(
            new ButtonBuilder().setCustomId(GIVEAWAY_JOIN_ID).setLabel("Join").setStyle(ButtonStyle.Success),
          ),
        ],
      });
      const msg = await interaction.fetchReply();
      await ctx.client.db.insert(giveaways).values({
        guildId: interaction.guild.id,
        channelId: interaction.channelId,
        messageId: msg.id,
        prize,
        winnerCount,
        hostId: interaction.user.id,
        endsAt,
        entries: [],
        requiredRoleId: requiredRole?.id ?? null,
        bonusRoleId: bonusRole?.id ?? null,
        bonusEntries,
        minAccountDays,
      });
      return;
    }
    // ending takes several Discord and database round trips, too slow on a busy PC for the 3 s first reply
    await interaction.deferReply({ ephemeral: true });
    const [row] = await ctx.client.db
      .select()
      .from(giveaways)
      .where(
        and(
          eq(giveaways.guildId, interaction.guild.id),
          eq(giveaways.channelId, interaction.channelId),
          eq(giveaways.ended, false),
        ),
      )
      .limit(1);
    if (!row) {
      await interaction.editReply("No active giveaway in this channel.");
      return;
    }
    const outcome = await finishGiveaway(ctx.client, row.id);
    await interaction.editReply({
      content:
        outcome === "reopened"
          ? "I couldn't post the result in this channel (check that I can send messages and embeds here), so the giveaway is still open. Fix that and run `/giveaway end` again."
          : outcome === "unannounced"
            ? "Giveaway ended, but I couldn't post the result."
            : "Giveaway ended.",
    });
  },
};
