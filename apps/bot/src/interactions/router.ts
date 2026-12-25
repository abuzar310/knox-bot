import { Events, type Interaction } from "discord.js";
import { hasMinRank } from "@knox/shared";
import type { KnoxClient } from "../client.js";
import { moduleOffMessage, resolveKnoxRank } from "../permissions/resolve.js";
import { logger } from "../logger.js";
import { executeChatCommand } from "./command-dispatch.js";
import { TEMPLATE_APPLY_ID, installBlueprint, resultEmbed } from "../modules/community/lib/server-template-ui.js";
import { takePendingTemplate } from "../modules/community/lib/server-template-pending.js";
import { knoxEmbed } from "./embed.js";
import { PRIVACY_PREFIX } from "../lib/privacy/ids.js";
import { AI_PREFIX, handleAiPress, handleKnoxButton, handlePrivacyPress } from "./components.js";
import { handleMusicButton, MUSIC_PREFIX } from "../lib/music-panel.js";
import { handleSearchButton, SEARCH_PREFIX } from "../modules/music/commands/search.js";
import { ABOUT_TOPIC_ID, handleAboutSelect } from "../lib/about.js";
import { RANK_PICK_PREFIX, handleRankPick } from "../lib/rank-setup.js";
import { handleKnoxModal } from "./modals.js";
import { APP_PREFIX, handleApplyButton } from "../modules/community/lib/applications.js";
import { MODMAIL_PICK_ID } from "../modules/community/lib/modmail.js";
import { handleModmailPick } from "../modules/community/events/modmail.js";
import { TICKET_TOPIC_ID, openTicketModal } from "../modules/community/lib/ticket-open.js";
import { ROLE_MENU_ID, applyRoleMenu } from "../modules/community/lib/role-menu.js";
import { guardAcks } from "./ack-guard.js";
import { forgetIntegrationPermissions } from "./command-permissions.js";

export { knoxEmbed };

export function registerInteractionRouter(client: KnoxClient) {
  // an admin changed who may use ZARU's commands (Server Settings → Integrations): prefix commands re-read it
  client.on(Events.ApplicationCommandPermissionsUpdate, (data) => forgetIntegrationPermissions(data.guildId));
  client.on(Events.InteractionCreate, async (interaction: Interaction) => {
    logger.info(
      {
        type: interaction.type,
        command: "commandName" in interaction ? interaction.commandName : undefined,
        customId: "customId" in interaction ? interaction.customId : undefined,
      },
      "interaction",
    );
    const guard = guardAcks(interaction);
    // Discord drops the interaction at 3 s; answer for a slow handler before that (privately, see ack-guard.ts)
    const watchdog = setTimeout(() => guard?.autoAck(), 2500);

    try {
    if (interaction.isButton() && interaction.customId === TEMPLATE_APPLY_ID) {
      await handleTemplateApply(interaction, client);
      return;
    }

    if (interaction.isButton() && (interaction.customId.startsWith(SEARCH_PREFIX) || interaction.customId.startsWith(MUSIC_PREFIX)) && interaction.guildId) {
      const gateSettings = (await client.guildConfig.get(interaction.guildId)).settings;
      if (!gateSettings.moduleFlags.music) {
        await interaction.reply({ content: moduleOffMessage(gateSettings, "music"), ephemeral: true }).catch(() => undefined);
        return;
      }
    }

    if (interaction.isButton() && interaction.customId.startsWith(SEARCH_PREFIX)) {
      try {
        await handleSearchButton(interaction, client);
      } catch (error) {
        logger.error({ err: error }, "music search failed");
        if (!interaction.replied && !interaction.deferred) {
          await interaction.reply({ content: "That search failed.", ephemeral: true }).catch(() => undefined);
        }
      }
      return;
    }

    if (interaction.isButton() && interaction.customId.startsWith(MUSIC_PREFIX)) {
      try {
        await handleMusicButton(interaction, client);
      } catch (error) {
        logger.error({ err: error }, "music panel failed");
        if (!interaction.replied && !interaction.deferred) {
          await interaction.reply({ content: "That control failed.", ephemeral: true }).catch(() => undefined);
        }
      }
      return;
    }

    if (interaction.isRoleSelectMenu() && interaction.customId.startsWith(RANK_PICK_PREFIX)) {
      try {
        await handleRankPick(interaction, client);
      } catch (error) {
        logger.error({ err: error }, "rank pick failed");
        if (!interaction.replied && !interaction.deferred) {
          await interaction.reply({ content: "That menu failed.", ephemeral: true }).catch(() => undefined);
        }
      }
      return;
    }

    if (interaction.isAnySelectMenu() && (interaction.customId.startsWith(AI_PREFIX) || interaction.customId.startsWith(PRIVACY_PREFIX))) {
      try {
        await (interaction.customId.startsWith(AI_PREFIX) ? handleAiPress : handlePrivacyPress)(interaction, client);
      } catch (error) {
        logger.error({ err: error }, "AI menu failed");
        if (!interaction.replied && !interaction.deferred) {
          await interaction.reply({ content: "That menu failed.", ephemeral: true }).catch(() => undefined);
        }
      }
      return;
    }

    if (interaction.isStringSelectMenu() && interaction.customId === ABOUT_TOPIC_ID) {
      try {
        await handleAboutSelect(interaction);
      } catch (error) {
        logger.error({ err: error }, "about menu failed");
        if (!interaction.replied && !interaction.deferred) {
          await interaction.reply({ content: "That menu failed.", ephemeral: true }).catch(() => undefined);
        }
      }
      return;
    }

    if (interaction.isModalSubmit() && interaction.customId.startsWith("knox:")) {
      try {
        await handleKnoxModal(interaction, client);
      } catch (error) {
        logger.error({ err: error }, "modal failed");
        if (!interaction.replied && !interaction.deferred) {
          await interaction.reply({ content: "That form failed.", ephemeral: true }).catch(() => undefined);
        }
      }
      return;
    }

    if (interaction.isStringSelectMenu() && interaction.customId === TICKET_TOPIC_ID && interaction.guildId) {
      const gateSettings = (await client.guildConfig.get(interaction.guildId)).settings;
      if (!gateSettings.moduleFlags.community) {
        await interaction.reply({ content: moduleOffMessage(gateSettings, "community"), ephemeral: true }).catch(() => undefined);
        return;
      }
      try {
        await openTicketModal(interaction, client, Number(interaction.values[0] ?? -1));
      } catch (error) {
        logger.error({ err: error }, "ticket topic menu failed");
        if (!interaction.replied && !interaction.deferred) {
          await interaction.reply({ content: "That menu failed.", ephemeral: true }).catch(() => undefined);
        }
      }
      return;
    }

    if (interaction.isStringSelectMenu() && interaction.customId === ROLE_MENU_ID && interaction.guildId) {
      const gateSettings = (await client.guildConfig.get(interaction.guildId)).settings;
      if (!gateSettings.moduleFlags.community) {
        await interaction.reply({ content: moduleOffMessage(gateSettings, "community"), ephemeral: true }).catch(() => undefined);
        return;
      }
      try {
        await applyRoleMenu(interaction, client);
      } catch (error) {
        logger.error({ err: error }, "role menu failed");
        if (!interaction.replied && !interaction.deferred) {
          await interaction.reply({ content: "That menu failed.", ephemeral: true }).catch(() => undefined);
        }
      }
      return;
    }

    if (interaction.isStringSelectMenu() && interaction.customId === MODMAIL_PICK_ID) {
      try {
        await handleModmailPick(interaction, client);
      } catch (error) {
        logger.error({ err: error }, "modmail pick failed");
      }
      return;
    }

    if (interaction.isButton() && interaction.customId.startsWith(APP_PREFIX) && interaction.guildId) {
      const gateSettings = (await client.guildConfig.get(interaction.guildId)).settings;
      if (!gateSettings.moduleFlags.community) {
        await interaction.reply({ content: moduleOffMessage(gateSettings, "community"), ephemeral: true }).catch(() => undefined);
        return;
      }
      try {
        await handleApplyButton(interaction, client);
      } catch (error) {
        logger.error({ err: error }, "application button failed");
        if (!interaction.replied && !interaction.deferred) {
          await interaction.reply({ content: "That button failed.", ephemeral: true }).catch(() => undefined);
        }
      }
      return;
    }

    if (interaction.isButton() && interaction.customId.startsWith("knox:")) {
      try {
        await handleKnoxButton(interaction, client);
      } catch (error) {
        logger.error({ err: error }, "button failed");
        if (!interaction.replied && !interaction.deferred) {
          await interaction.reply({ content: "That button failed.", ephemeral: true }).catch(() => undefined);
        }
      }
      return;
    }

    if (!interaction.isChatInputCommand()) return;

    const command = client.commands.get(interaction.commandName);
    if (!command) {
      await interaction.reply({ content: "Unknown command.", ephemeral: true }).catch(() => undefined);
      return;
    }
    await executeChatCommand(client, interaction, command);
    } finally {
      clearTimeout(watchdog);
    }
  });
}

async function handleTemplateApply(
  interaction: Extract<Interaction, { isButton(): boolean }>,
  client: KnoxClient,
) {
  if (!interaction.isButton()) return;
  if (!interaction.guild || !interaction.member) {
    await interaction.reply({ content: "Run this in a server.", ephemeral: true });
    return;
  }

  const member =
    interaction.guild.members.cache.get(interaction.user.id) ??
    (await interaction.guild.members.fetch(interaction.user.id));
  const cached = await client.guildConfig.get(interaction.guild.id);
  const rank = resolveKnoxRank(member, cached.permissionRows);
  if (rank !== "owner" && !hasMinRank(rank, "admin")) {
    await interaction.reply({
      content: "Only ZARU admins can install a template.",
      ephemeral: true,
    });
    return;
  }

  const blueprint = takePendingTemplate(interaction.guild.id, interaction.user.id);
  if (!blueprint) {
    await interaction.reply({
      content: "That preview expired. Run `/setup template` again.",
      ephemeral: true,
    });
    return;
  }

  await interaction.deferUpdate();
  const result = await installBlueprint(interaction.guild, blueprint);
  await interaction.editReply({
    embeds: [resultEmbed(cached.settings.embedColor, blueprint, result)],
    components: [],
  });
}
