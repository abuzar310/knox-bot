import { randomUUID } from "node:crypto";
import { EmbedBuilder, type ChatInputCommandInteraction } from "discord.js";
import { BRAND } from "@knox/shared";
import type { KnoxClient } from "../client.js";
import type { KnoxCommand } from "../types.js";
import { canRunCommand } from "../permissions/resolve.js";
import { logger } from "../logger.js";
import { isDiscordPermissionError, NO_MOD_POWER, zaruUsePrefix } from "../lib/assistant/discord-perm.js";
import { integrationsAllow } from "./command-permissions.js";

export async function executeChatCommand(
  client: KnoxClient,
  interaction: ChatInputCommandInteraction,
  command: KnoxCommand,
) {
  const errorId = randomUUID().slice(0, 8);
  try {
    // /privacy is everybody's, whatever a server switched off or forbade
    if (command.data.name === "ping" || command.data.name === "privacy") {
      await command.execute(interaction, { client, settings: null });
      return;
    }
    const guildId = interaction.guildId;
    const cached = guildId
      ? await client.guildConfig.get(guildId)
      : {
          settings: null,
          permissionRows: [],
          overrides: [],
        };

    const member = interaction.guild?.members.cache.get(interaction.user.id) ?? null;
    // a prefix command bypasses Discord's own permission screen for slash commands, so apply the command's
    // default member permissions here. /zaru is the exception: members cannot see the slash command, and the
    // prefix (?zaru or "zaru, …") is how they talk to ZARU.
    const viaPrefix = (interaction as unknown as { isPrefix?: boolean }).isPrefix === true;
    const prefixZaru = viaPrefix && command.data.name === "zaru";
    let allowedByAdmin = false;
    if (!prefixZaru && viaPrefix && member && interaction.channelId) {
      // what an admin set for the slash command in Server Settings → Integrations counts for "?command" too
      const verdict = await integrationsAllow(client, member, interaction.channelId, command.data.name);
      if (verdict.channel === false || verdict.member === false) {
        const reason = verdict.channel === false ? "That command is switched off in this channel." : "This server doesn't let you use that command.";
        await interaction.reply({ content: reason, ephemeral: true });
        return;
      }
      // an explicit allow on the command itself replaces its default permissions, as it does for the slash command
      allowedByAdmin = verdict.member === true && verdict.memberFromCommand;
    }
    const needed = command.data.toJSON().default_member_permissions;
    if (!prefixZaru && viaPrefix && !allowedByAdmin && member && needed && !member.permissions.has(BigInt(needed))) {
      const reason = command.data.name === "zaru" ? NO_MOD_POWER : "You don't have the Discord permission this command needs.";
      await interaction.reply({ content: reason, ephemeral: true });
      return;
    }
    const gate = canRunCommand({
      member,
      command: prefixZaru ? { ...command, requiredRank: "member" } : command,
      settings: cached.settings,
      permissionRows: cached.permissionRows,
      overrides: cached.overrides,
    });

    if (!gate.ok) {
      const reason =
        command.data.name === "zaru" && gate.reason.includes("Needs ZARU rank")
          ? zaruUsePrefix(cached.settings?.features.commandPrefix ?? "?")
          : gate.reason;
      await interaction.reply({ content: reason, ephemeral: true });
      return;
    }

    await command.execute(interaction, {
      client,
      settings: cached.settings,
    });
    if (!interaction.replied && !interaction.deferred) {
      await interaction.reply({
        content: "ZARU got the command but had nothing to say. Try again.",
        ephemeral: true,
      });
    }
  } catch (error) {
    // "?eco" with no subcommand: the prefix path says how to use it, which is not a failure (only the prefix path
    // throws this, and its reply() edits a "Working on it…" placeholder if there is one)
    if (error instanceof Error && error.name === "PrefixUsageError") {
      await interaction.reply({ content: error.message || "That command needs more words.", ephemeral: true }).catch(() => undefined);
      return;
    }
    logger.error({ err: error, errorId, command: interaction.commandName }, "command failed");
    // only errors written for users are shown; anything else stays in the log behind the error id
    const spoken =
      error instanceof Error && error.name === "SettingsNotLoadedError"
        ? error.message
        : isDiscordPermissionError(error)
          ? "I don't have permission for that."
          : null;
    const payload = {
      embeds: [
        new EmbedBuilder()
          .setColor(BRAND.embedColor)
          .setTitle("ZARU hit a snag")
          .setDescription(
            `${spoken ?? "Something went wrong on ZARU's side. Try again in a moment; if it keeps happening, tell an admin and quote the id."}\nError id: \`${errorId}\``,
          ),
      ],
      ephemeral: true,
    };
    if (interaction.deferred || interaction.replied) {
      await interaction.followUp(payload).catch(() => undefined);
    } else {
      await interaction.reply(payload).catch(() => undefined);
    }
  }
}
