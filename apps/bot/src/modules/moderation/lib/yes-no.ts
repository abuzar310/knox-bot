import { randomUUID } from "node:crypto";
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  type ButtonInteraction,
  type ChatInputCommandInteraction,
  type InteractionReplyOptions,
} from "discord.js";
import { knoxEmbed } from "../../../interactions/embed.js";

export const MOD_YESNO_PREFIX = "knox:modyn:";

/** the Yes/No card itself, for a job that must leave it alone (a purge in the same channel) */
export type YesNoCard = { id: string; channelId: string };

type Pending = {
  userId: string;
  expires: number;
  run: (card: YesNoCard) => Promise<Pick<InteractionReplyOptions, "content" | "embeds">>;
};

const pending = new Map<string, Pending>();
const TTL_MS = 2 * 60_000;

/** questions nobody answered are dropped once they expire, so the map does not grow for the life of the process */
function dropExpired(now: number) {
  for (const [id, job] of pending) if (job.expires < now) pending.delete(id);
}

/** show Yes / No before an irreversible kick, ban, mute, purge, etc. */
export async function askYesNo(
  interaction: ChatInputCommandInteraction,
  question: string,
  run: Pending["run"],
  color?: string,
) {
  const id = randomUUID().slice(0, 8);
  dropExpired(Date.now());
  pending.set(id, { userId: interaction.user.id, expires: Date.now() + TTL_MS, run });
  await interaction.reply({
    embeds: [
      knoxEmbed(color)
        .setTitle("Should I do it?")
        .setDescription(`${question}\n\n**This cannot be undone.** Yes or no?`)
        .setFooter({ text: "Only you can answer · expires in 2 minutes" }),
    ],
    components: [
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder().setCustomId(`${MOD_YESNO_PREFIX}ok:${id}`).setLabel("Yes").setStyle(ButtonStyle.Danger),
        new ButtonBuilder().setCustomId(`${MOD_YESNO_PREFIX}no:${id}`).setLabel("No").setStyle(ButtonStyle.Secondary),
      ),
    ],
  });
}

export async function handleModYesNo(interaction: ButtonInteraction) {
  const [, verb, id] = interaction.customId.slice(MOD_YESNO_PREFIX.length).match(/^(ok|no):([a-z0-9-]+)$/) ?? [];
  if (!verb || !id) return;
  const job = pending.get(id);
  if (!job || job.expires < Date.now()) {
    pending.delete(id);
    await interaction.reply({ content: "That expired. Run the command again.", ephemeral: true });
    return;
  }
  if (job.userId !== interaction.user.id) {
    await interaction.reply({ content: "Only the person who asked can answer.", ephemeral: true });
    return;
  }
  pending.delete(id);
  if (verb === "no") {
    await interaction.update({ content: "No. I won't do it.", embeds: [], components: [] });
    return;
  }
  await interaction.deferUpdate();
  let reply: Pick<InteractionReplyOptions, "content" | "embeds">;
  try {
    reply = await job.run({ id: interaction.message.id, channelId: interaction.message.channelId });
  } catch (err) {
    reply = { content: err instanceof Error ? err.message : "That failed.", embeds: [] };
  }
  // the card can be gone by now (deleted by hand, or with its channel): then the answer comes as a private message
  await interaction.editReply({ ...reply, components: [] }).catch(() => interaction.followUp({ ...reply, ephemeral: true }).catch(() => undefined));
}
