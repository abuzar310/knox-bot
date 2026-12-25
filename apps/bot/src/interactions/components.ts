import { PermissionFlagsBits, type AnySelectMenuInteraction, type ButtonInteraction, type ModalSubmitInteraction } from "discord.js";
import { and, eq, sql } from "drizzle-orm";
import { giveaways, reactionPanels, tickets } from "@knox/db";
import { hasMinRank } from "@knox/shared";
import type { KnoxClient } from "../client.js";
import { TICKET_CLAIM_ID, TICKET_CLOSE_ID, TICKET_OPEN_ID, TICKET_REOPEN_ID } from "../modules/community/commands/ticket.js";
import { GIVEAWAY_JOIN_ID } from "../modules/community/commands/giveaway.js";
import { VERIFY_ID } from "../modules/community/commands/tools.js";
import { closeTicket, reopenTicket } from "../modules/community/lib/ticket-close.js";
import { ADMINS_ONLY_TICKET, audienceOf, mayWorkOn, openTicketModal } from "../modules/community/lib/ticket-open.js";
import { SETUP_AUTO_ID, isTidyButton, takeShownTidy } from "../modules/community/lib/server-report.js";
import { autoSetup } from "../modules/community/lib/auto-setup.js";
import { applyTidy } from "../lib/server-tidy.js";
import { AGENT_PREFIX, handleAssistantButton } from "./assistant-buttons.js";
import { agentReady } from "../lib/agent/entry.js";
import { PRIVACY_PREFIX } from "../lib/privacy/ids.js";
import { VC_PREFIX, handleVoiceButton } from "../lib/temp-voice.js";
import { BJ_PREFIX, handleBlackjackButton } from "../modules/levels/lib/blackjack.js";
import { HLO_PREFIX, handleHigherLowerButton } from "../modules/levels/lib/higher-lower.js";
import { knoxEmbed } from "./embed.js";
import { moduleOffMessage, resolveKnoxRank } from "../permissions/resolve.js";
import { canGrantRole } from "../lib/roles.js";
import { RANK_OPEN_ID, RANK_SAVE_ID, RANK_SKIP_ID, handleRankSetupButton } from "../lib/rank-setup.js";
import { MOD_YESNO_PREFIX, handleModYesNo } from "../modules/moderation/lib/yes-no.js";
import { APPEAL_OPEN_ID, isAppealButton, openAppealForm, startDecision } from "../modules/moderation/lib/appeals.js";

/** the cards and answers of ZARU's AI */
export const AI_PREFIX = "knox:ai:";
const AI_IS_OFF = "ZARU's AI is off right now, so this button does nothing. Try again later.";

/** a knox:ai: menu or form. Like the buttons, they load nothing of the AI while it is off */
export async function handleAiPress(interaction: AnySelectMenuInteraction | ModalSubmitInteraction, client: KnoxClient): Promise<void> {
  if (!agentReady()) {
    await interaction.reply({ content: AI_IS_OFF, ephemeral: true });
    return;
  }
  const { handleAgentPress } = await import("../lib/agent/ui/buttons.js");
  await handleAgentPress(interaction, client);
}

/** a button, menu or form of /privacy, also with the AI off */
export async function handlePrivacyPress(interaction: AnySelectMenuInteraction | ButtonInteraction | ModalSubmitInteraction, client: KnoxClient): Promise<void> {
  const { pressPrivacy } = await import("../modules/core/commands/privacy.js");
  await pressPrivacy(interaction, client);
}

export async function handleKnoxButton(interaction: ButtonInteraction, client: KnoxClient) {
  const id = interaction.customId;
  // before the server-only check: the owner gets one of these in a DM
  if (id.startsWith(AI_PREFIX)) {
    if (!agentReady()) {
      await interaction.reply({ content: AI_IS_OFF, ephemeral: true });
      return;
    }
    const { handleAgentButton } = await import("../lib/agent/ui/buttons.js");
    await handleAgentButton(interaction, client);
    return;
  }
  // /privacy works in a DM too
  if (id.startsWith(PRIVACY_PREFIX)) {
    await handlePrivacyPress(interaction, client);
    return;
  }
  if (!interaction.guild) {
    await interaction.reply({ content: "Server only.", ephemeral: true });
    return;
  }

  if (id === RANK_SAVE_ID || id === RANK_SKIP_ID || id === RANK_OPEN_ID) {
    await handleRankSetupButton(interaction, client);
    return;
  }

  if (id.startsWith(MOD_YESNO_PREFIX)) {
    await handleModYesNo(interaction);
    return;
  }

  // quarantine appeals are moderation, so they sit above the community gate
  if (isAppealButton(id)) {
    if (id === APPEAL_OPEN_ID) {
      await openAppealForm(interaction);
    } else {
      const parts = id.split(":"); // knox:qappeal:<accept|reject>:<appealId>
      await startDecision(interaction, client, parts[2] as "accept" | "reject", Number(parts[3]));
    }
    return;
  }

  // blackjack and higher-lower belong to the levels module, so they sit above the community gate
  if (id.startsWith(BJ_PREFIX)) {
    await handleBlackjackButton(interaction, client);
    return;
  }
  if (id.startsWith(HLO_PREFIX)) {
    await handleHigherLowerButton(interaction, client);
    return;
  }

  const cached = await client.guildConfig.get(interaction.guild.id);

  // the assistant's Confirm/Cancel belong to the Admin module (like "ZARU, …" itself), not to community
  if (id.startsWith(AGENT_PREFIX)) {
    if (!cached.settings.moduleFlags.admin) {
      await interaction.reply({ content: moduleOffMessage(cached.settings, "admin"), ephemeral: true });
      return;
    }
    await handleAssistantButton(interaction, client);
    return;
  }

  // every button below belongs to the community module: a server that switched it off gets nothing
  if (!cached.settings.moduleFlags.community) {
    await interaction.reply({ content: moduleOffMessage(cached.settings, "community"), ephemeral: true });
    return;
  }

  if (id.startsWith(VC_PREFIX)) {
    await handleVoiceButton(interaction, client);
    return;
  }

  if (isTidyButton(id)) {
    const member = await interaction.guild.members.fetch(interaction.user.id);
    if (!member.permissions.has(PermissionFlagsBits.ManageGuild) && interaction.user.id !== interaction.guild.ownerId) {
      await interaction.reply({ content: "Someone with **Manage Server** has to press this.", ephemeral: true });
      return;
    }
    // only the plan this report showed: a fresh scan could propose changes the admin never saw
    const plan = takeShownTidy(interaction.guild.id, id);
    if (!plan) {
      await interaction.reply({ content: "This tidy-up plan has expired. Run `/setup scan` to see a fresh one.", ephemeral: true });
      return;
    }
    await interaction.deferReply();
    const result = await applyTidy(interaction.guild, plan, interaction.user.tag);
    client.serverBrain.delete(interaction.guild.id);
    const embed = knoxEmbed(cached.settings.embedColor).setTitle("Tidy-up done").setDescription(result.done.join("\n").slice(0, 4000) || "Nothing needed doing.");
    if (result.skipped.length) embed.addFields({ name: "Skipped", value: result.skipped.join("\n").slice(0, 1024) });
    await interaction.editReply({ embeds: [embed] });
    return;
  }

  if (id === SETUP_AUTO_ID) {
    const member = await interaction.guild.members.fetch(interaction.user.id);
    if (!member.permissions.has(PermissionFlagsBits.ManageGuild) && interaction.user.id !== interaction.guild.ownerId) {
      await interaction.reply({ content: "Someone with **Manage Server** has to press this.", ephemeral: true });
      return;
    }
    await interaction.deferReply();
    const work = await autoSetup(client, interaction.guild, interaction.user);
    const embed = knoxEmbed(cached.settings.embedColor).setTitle("ZARU is set up").setDescription(work.lines.join("\n").slice(0, 4000) || "Nothing to do.");
    if (work.warnings.length) embed.addFields({ name: "Still needs a human", value: work.warnings.join("\n").slice(0, 1024) });
    await interaction.editReply({ embeds: [embed] });
    return;
  }

  if (id === TICKET_OPEN_ID) {
    // the ticket itself is created when the reason pop-up comes back (community/lib/ticket-open.ts)
    await openTicketModal(interaction, client, -1);
    return;
  }

  if (id === TICKET_REOPEN_ID) {
    const [row] = await client.db
      .select()
      .from(tickets)
      .where(and(eq(tickets.guildId, interaction.guild.id), eq(tickets.channelId, interaction.channelId)))
      .limit(1);
    if (!row || row.open) {
      await interaction.reply({ content: "This ticket is not closed.", ephemeral: true });
      return;
    }
    const member = await interaction.guild.members.fetch(interaction.user.id);
    if (!mayWorkOn(row, member, cached.permissionRows)) {
      await interaction.reply({ content: audienceOf(row) === "admins" ? ADMINS_ONLY_TICKET : "Only staff can reopen a ticket.", ephemeral: true });
      return;
    }
    await reopenTicket(client, interaction, row);
    return;
  }

  if (id === TICKET_CLOSE_ID || id === TICKET_CLAIM_ID) {
    const [row] = await client.db
      .select()
      .from(tickets)
      .where(and(eq(tickets.guildId, interaction.guild.id), eq(tickets.channelId, interaction.channelId)))
      .limit(1);
    if (!row) {
      await interaction.reply({ content: "Not a ticket.", ephemeral: true });
      return;
    }
    if (!row.open) {
      await interaction.reply({ content: "This ticket is already closed.", ephemeral: true });
      return;
    }
    // staff = Manage Channels on Discord or ZARU mod rank (admins only: ZARU admin rank); the opener may close their own ticket
    const member = await interaction.guild.members.fetch(interaction.user.id);
    const isStaff = mayWorkOn(row, member, cached.permissionRows);
    const isOpener = row.openerId === interaction.user.id;
    if (id === TICKET_CLAIM_ID) {
      if (!isStaff) {
        await interaction.reply({ content: audienceOf(row) === "admins" ? ADMINS_ONLY_TICKET : "Only staff can claim a ticket.", ephemeral: true });
        return;
      }
      await client.db.update(tickets).set({ claimedBy: interaction.user.id }).where(eq(tickets.id, row.id));
      await interaction.reply({ content: `${interaction.user} claimed this ticket.` });
      return;
    }
    if (!isStaff && !isOpener) {
      await interaction.reply({ content: "Only staff or the person who opened this ticket can close it.", ephemeral: true });
      return;
    }
    await closeTicket(client, interaction, row);
    return;
  }

  if (id === GIVEAWAY_JOIN_ID) {
    const [row] = await client.db
      .select()
      .from(giveaways)
      .where(
        and(
          eq(giveaways.guildId, interaction.guild.id),
          eq(giveaways.messageId, interaction.message.id),
          eq(giveaways.ended, false),
        ),
      )
      .limit(1);
    if (!row) {
      await interaction.reply({ content: "Giveaway is over.", ephemeral: true });
      return;
    }
    // account-age gate (anti-alt): read straight off the user, no member fetch needed
    if (row.minAccountDays > 0) {
      const ageDays = (Date.now() - interaction.user.createdTimestamp) / 86_400_000;
      if (ageDays < row.minAccountDays) {
        await interaction.reply({
          content: `Your account must be at least ${row.minAccountDays} day${row.minAccountDays === 1 ? "" : "s"} old to enter.`,
          ephemeral: true,
        });
        return;
      }
    }
    // a required role gates entry; a bonus role multiplies a member's odds — both need the member's roles
    let weight = 1;
    if (row.requiredRoleId || (row.bonusRoleId && row.bonusEntries > 0)) {
      const member = await interaction.guild.members.fetch(interaction.user.id).catch(() => null);
      if (row.requiredRoleId && !member?.roles.cache.has(row.requiredRoleId)) {
        await interaction.reply({
          content: `You need the <@&${row.requiredRoleId}> role to enter.`,
          ephemeral: true,
          allowedMentions: { parse: [] },
        });
        return;
      }
      if (row.bonusRoleId && row.bonusEntries > 0 && member?.roles.cache.has(row.bonusRoleId)) {
        weight = 1 + row.bonusEntries;
      }
    }
    // appended inside the database, so two people tapping at once can't overwrite each other's entry.
    // a bonus-role member is appended `weight` times to raise their odds; the once-guard still blocks a second join.
    const entry = JSON.stringify(Array.from({ length: weight }, () => interaction.user.id));
    const once = JSON.stringify([interaction.user.id]);
    const joined = await client.db
      .update(giveaways)
      .set({ entries: sql`${giveaways.entries} || ${entry}::jsonb` })
      .where(
        and(
          eq(giveaways.id, row.id),
          eq(giveaways.ended, false),
          sql`not (${giveaways.entries} @> ${once}::jsonb)`,
        ),
      )
      .returning({ id: giveaways.id });
    await interaction.reply({
      content: joined.length ? (weight > 1 ? `You're in with **${weight} entries**.` : "You're in.") : "You're already in.",
      ephemeral: true,
    });
    return;
  }

  if (id === VERIFY_ID) {
    const cached = await client.guildConfig.get(interaction.guild.id);
    const roleId = cached.settings.features.verifyRoleId;
    if (!roleId) {
      await interaction.reply({ content: "Verification role is not set.", ephemeral: true });
      return;
    }
    const role = await interaction.guild.roles.fetch(roleId).catch(() => null);
    if (!canGrantRole(role)) {
      await interaction.reply({ content: "The verification role can't be given right now. Tell an admin.", ephemeral: true });
      return;
    }
    const member = await interaction.guild.members.fetch(interaction.user.id);
    const ok = await member.roles.add(role).then(() => true, () => false);
    await interaction.reply({ content: ok ? "You're verified." : "Couldn't give you the role. Tell an admin.", ephemeral: true });
    return;
  }

  if (id.startsWith("knox:rr:")) {
    const parts = id.split(":");
    const panelId = Number(parts[2]);
    const roleId = parts[3];
    if (!roleId || !Number.isFinite(panelId)) return;
    const [panel] = await client.db.select().from(reactionPanels).where(eq(reactionPanels.id, panelId)).limit(1);
    if (!panel) {
      await interaction.reply({ content: "Panel is gone.", ephemeral: true });
      return;
    }
    // only roles the panel actually lists, and only ones the bot may hand out
    if (!panel.mapping.some((m) => m.roleId === roleId)) {
      await interaction.reply({ content: "That button isn't on this panel any more.", ephemeral: true });
      return;
    }
    const role = await interaction.guild.roles.fetch(roleId).catch(() => null);
    if (!canGrantRole(role)) {
      await interaction.reply({ content: "That role can't be given right now. Tell an admin.", ephemeral: true });
      return;
    }
    const member = await interaction.guild.members.fetch(interaction.user.id);
    if (member.roles.cache.has(roleId)) {
      const ok = await member.roles.remove(role).then(() => true, () => false);
      await interaction.reply({ content: ok ? "Role removed." : "Couldn't remove that role.", ephemeral: true });
    } else {
      const ok = await member.roles.add(role).then(() => true, () => false);
      await interaction.reply({ content: ok ? "Role added." : "Couldn't add that role.", ephemeral: true });
    }
  }
}
