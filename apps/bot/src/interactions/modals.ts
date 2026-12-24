import type { ModalSubmitInteraction } from "discord.js";
import type { KnoxClient } from "../client.js";
import { moduleOffMessage } from "../permissions/resolve.js";
import { APP_PREFIX, handleApplyModal } from "../modules/community/lib/applications.js";
import { createTicketFromModal, parseTicketModalId } from "../modules/community/lib/ticket-open.js";
import { VC_PREFIX, handleVoiceModal } from "../lib/temp-voice.js";
import { finishDecision, isAppealModal, submitAppeal } from "../modules/moderation/lib/appeals.js";
import { PRIVACY_PREFIX } from "../lib/privacy/ids.js";
import { AI_PREFIX, handleAiPress, handlePrivacyPress } from "./components.js";

/** every modal ZARU shows has a "knox:" custom id; this hands it to the feature that opened it */
export async function handleKnoxModal(interaction: ModalSubmitInteraction, client: KnoxClient) {
  if (interaction.customId.startsWith(AI_PREFIX)) {
    await handleAiPress(interaction, client);
    return;
  }
  if (interaction.customId.startsWith(PRIVACY_PREFIX)) {
    await handlePrivacyPress(interaction, client);
    return;
  }
  if (interaction.customId.startsWith(VC_PREFIX)) {
    await handleVoiceModal(interaction, client);
    return;
  }
  if (isAppealModal(interaction.customId)) {
    if (interaction.customId.startsWith("knox:qappeal:decide:")) await finishDecision(interaction, client);
    else await submitAppeal(interaction, client);
    return;
  }
  if (interaction.customId.startsWith(APP_PREFIX)) {
    if (interaction.guildId) {
      const gateSettings = (await client.guildConfig.get(interaction.guildId)).settings;
      if (!gateSettings.moduleFlags.community) {
        await interaction.reply({ content: moduleOffMessage(gateSettings, "community"), ephemeral: true });
        return;
      }
    }
    await handleApplyModal(interaction, client);
    return;
  }
  const topicIndex = parseTicketModalId(interaction.customId);
  if (topicIndex !== null) {
    if (interaction.guildId) {
      const gateSettings = (await client.guildConfig.get(interaction.guildId)).settings;
      if (!gateSettings.moduleFlags.community) {
        await interaction.reply({ content: moduleOffMessage(gateSettings, "community"), ephemeral: true });
        return;
      }
    }
    await createTicketFromModal(interaction, client, topicIndex);
    return;
  }
  await interaction.reply({ content: "ZARU doesn't know that form any more.", ephemeral: true }).catch(() => undefined);
}
