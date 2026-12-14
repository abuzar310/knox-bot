// Anonymous confessions: /confess post sends one without a name; staff set the channel and can look an entry up.
import { ChannelType, PermissionFlagsBits, SlashCommandBuilder, type TextBasedChannel } from "discord.js";
import { and, eq } from "drizzle-orm";
import { confessions } from "@knox/db";
import { hasMinRank } from "@knox/shared";
import type { KnoxCommand } from "../../../types.js";
import { knoxEmbed } from "../../../interactions/embed.js";
import { persistGuildSettings } from "../../../config/save-settings.js";
import { resolveKnoxRank } from "../../../permissions/resolve.js";
import { INVITE } from "../../../lib/automod-rules.js";
import { hasBlockedWord } from "../../../lib/ai-reply-guard.js";
import { findPhishingHost } from "../../../lib/safety/phish-list.js";

const COOLDOWN_MS = 5 * 60_000;

/**
 * Why a confession can't go out as written, or null. ZARU posts it, so neither ZARU's automod nor Discord's word
 * filter ever reads it: it is held to the rules a member's own message would be, here.
 */
export function confessionProblem(
  content: string,
  rules: { scamLinks: boolean; invites: boolean; blockedWords: readonly string[] },
  isScam: (text: string) => boolean = (text) => findPhishingHost(text) !== null,
): string | null {
  if (rules.scamLinks && isScam(content)) return "It has a link that looks like a scam.";
  if (rules.invites && INVITE.test(content)) return "Server invites aren't allowed in confessions.";
  if (hasBlockedWord(content, rules.blockedWords)) return "It uses a word this server blocks.";
  return null;
}

/**
 * Whether ZARU may post a confession for this member. ZARU posts it, so a member barred from the channel must not
 * get in through ZARU. A read-only feed that only ZARU writes in is the normal setup, though, so Send Messages
 * counts only where ordinary members (@everyone) can send: there, a member who can't (a mute role, an overwrite of
 * their own) is barred.
 */
export function mayConfess(access: { timedOut: boolean; canView: boolean; canSend: boolean; openToAll: boolean }): boolean {
  return !access.timedOut && access.canView && (!access.openToAll || access.canSend);
}

/** the "?confess …" message itself, when the command came in by prefix */
function prefixMessage(channel: TextBasedChannel | null, userId: string, at: number) {
  return channel?.messages.cache.find((m) => m.author.id === userId && m.createdTimestamp === at) ?? null;
}

export const confessCommand: KnoxCommand = {
  moduleId: "community",
  guildOnly: true,
  data: new SlashCommandBuilder()
    .setName("confess")
    .setDescription("Anonymous confessions")
    .addSubcommand((s) =>
      s
        .setName("post")
        .setDescription("Post something anonymously in the confessions channel")
        .addStringOption((o) => o.setName("message").setDescription("Your confession").setRequired(true).setMaxLength(1500)),
    )
    .addSubcommand((s) =>
      s
        .setName("channel")
        .setDescription("Staff: where confessions are posted")
        .addChannelOption((o) => o.setName("channel").setDescription("The channel").addChannelTypes(ChannelType.GuildText).setRequired(true)),
    )
    .addSubcommand((s) => s.setName("off").setDescription("Staff: switch confessions off"))
    .addSubcommand((s) =>
      s
        .setName("lookup")
        .setDescription("Staff: who posted a confession (for abuse only)")
        .addIntegerOption((o) => o.setName("number").setDescription("Confession number").setRequired(true).setMinValue(1)),
    ),
  async execute(interaction, ctx) {
    const guild = interaction.guild;
    if (!guild) return;
    const client = ctx.client;
    // the prefix path answers in public, under the author's own message: a confession, or a lookup's answer, would
    // carry their name. Only the slash command keeps it private.
    if ((interaction as unknown as { isPrefix?: boolean }).isPrefix === true) {
      const refusal = "Confessions only work as the **/confess** slash command, so nobody can see who wrote them.";
      // answered first: the answer is a reply to their message, which can't be sent once the message is gone
      await interaction.reply({ content: refusal, allowedMentions: { parse: [] } });
      // a confession typed in the open still has their name on it, so it is taken down
      const typed = interaction.options.getSubcommand(false) === "post" ? prefixMessage(interaction.channel, interaction.user.id, interaction.createdTimestamp) : null;
      if (typed && (await typed.delete().then(() => true, () => false))) {
        await interaction.editReply({ content: `${refusal} I removed your message.`, allowedMentions: { parse: [] } }).catch(() => undefined);
      }
      return;
    }
    const cached = await client.guildConfig.get(guild.id);
    const sub = interaction.options.getSubcommand();

    if (sub !== "post") {
      const member = guild.members.cache.get(interaction.user.id) ?? (await guild.members.fetch(interaction.user.id).catch(() => null));
      const staff = Boolean(member && (member.permissions.has(PermissionFlagsBits.ManageGuild) || hasMinRank(resolveKnoxRank(member, cached.permissionRows), "admin")));
      if (!staff) {
        await interaction.reply({ content: "Only staff can change confession settings or look entries up.", ephemeral: true });
        return;
      }
      if (sub === "lookup") {
        const number = interaction.options.getInteger("number", true);
        const [row] = await client.db.select().from(confessions).where(and(eq(confessions.guildId, guild.id), eq(confessions.id, number))).limit(1);
        await interaction.reply({
          content: row ? `Confession #${row.id} was posted by <@${row.userId}> <t:${Math.floor(row.createdAt.getTime() / 1000)}:R>.` : `No confession #${number} here.`,
          ephemeral: true,
          allowedMentions: { parse: [] },
        });
        return;
      }
      const channelId = sub === "channel" ? interaction.options.getChannel("channel", true).id : null;
      await persistGuildSettings(client, guild.id, { ...cached.settings, features: { ...cached.settings.features, confessionChannelId: channelId } });
      await interaction.reply({
        content: channelId ? `Confessions go to <#${channelId}>. Members use /confess post; staff can /confess lookup a number if needed.` : "Confessions are off.",
        ephemeral: true,
      });
      return;
    }

    const channelId = cached.settings.features.confessionChannelId;
    if (!channelId) {
      await interaction.reply({ content: "This server has no confessions channel.", ephemeral: true });
      return;
    }
    const key = `${guild.id}:${interaction.user.id}`;
    if (Date.now() - (client.confessCooldown.get(key) ?? 0) < COOLDOWN_MS) {
      await interaction.reply({ content: "One confession every 5 minutes. Take a breath.", ephemeral: true });
      return;
    }
    const channel = await guild.channels.fetch(channelId).catch(() => null);
    if (!channel || !channel.isTextBased() || channel.isDMBased()) {
      await interaction.reply({ content: "The confessions channel is gone; tell an admin.", ephemeral: true });
      return;
    }
    // a timed-out member, or one barred from an open channel, must not get in through ZARU (see mayConfess)
    const member = guild.members.cache.get(interaction.user.id) ?? (await guild.members.fetch(interaction.user.id).catch(() => null));
    const perms = member ? channel.permissionsFor(member) : null;
    const allowed =
      member !== null &&
      perms !== null &&
      mayConfess({
        timedOut: member.isCommunicationDisabled(),
        canView: perms.has(PermissionFlagsBits.ViewChannel),
        canSend: perms.has(PermissionFlagsBits.SendMessages),
        openToAll: channel.permissionsFor(guild.roles.everyone)?.has(PermissionFlagsBits.SendMessages) ?? false,
      });
    if (!allowed) {
      await interaction.reply({ content: "You can't post in the confessions channel right now.", ephemeral: true });
      return;
    }
    const content = interaction.options.getString("message", true).trim();
    const moderation = cached.settings.moduleFlags.moderation ? cached.settings.moderation : null;
    const problem = confessionProblem(content, {
      scamLinks: Boolean(moderation?.antiPhishing),
      invites: Boolean(moderation?.antiInvite),
      blockedWords: cached.settings.moderation.blockedWords,
    });
    if (problem) {
      await interaction.reply({ content: `That confession wasn't posted. ${problem}`, ephemeral: true });
      return;
    }
    client.confessCooldown.set(key, Date.now());
    const [row] = await client.db.insert(confessions).values({ guildId: guild.id, userId: interaction.user.id, content }).returning();
    if (!row) return;
    const sent = await channel
      .send({
        embeds: [knoxEmbed(cached.settings.embedColor).setTitle(`Confession #${row.id}`).setDescription(content).setFooter({ text: "/confess post to add yours · anonymous to members, not to staff" })],
        allowedMentions: { parse: [] },
      })
      .catch(() => null);
    if (sent) await client.db.update(confessions).set({ messageId: sent.id }).where(eq(confessions.id, row.id));
    await interaction.reply({ content: sent ? `Posted anonymously as confession #${row.id}.` : "I couldn't post in the confessions channel.", ephemeral: true });
  },
};
