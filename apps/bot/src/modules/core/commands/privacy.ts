// /privacy: what ZARU reads and keeps about the person who asks, two switches, and a way to delete it. It works in a DM,
// with the AI off, and whatever a server switched off or forbade (command-dispatch.ts). Every answer is private, every
// press works on whoever pressed. Loaded with the bot, so everything heavier than the ids comes when it is used.
import { InteractionContextType, MessageFlags, SlashCommandBuilder, type AnySelectMenuInteraction, type ButtonInteraction, type ModalSubmitInteraction } from "discord.js";
import type { KnoxClient } from "../../../client.js";
import type { BoxId } from "../../../lib/privacy/catalog.js";
import type { PersonalAreas } from "../../../lib/privacy/delete.js";
import { parsePrivacyId } from "../../../lib/privacy/ids.js";
import { logger } from "../../../logger.js";
import type { KnoxCommand } from "../../../types.js";

const NO_PINGS = { parse: [] as [] };
const OLD_PANEL = "This panel is from somewhere else. Use `/privacy` again.";
const NOT_NOW = "I can't read or change your data right now. Try again in a minute.";
const ONLY_THERE = "Use `/privacy` in the server itself for the switches.";

/** what the parts of ZARU's AI keep. This file is the only one that asks them for it, and only when somebody uses it */
const areas: PersonalAreas = async () => (await import("../../../lib/agent/areas/index.js")).personalAreas();
const panels = () => import("../../../lib/privacy/panel.js");

export const privacyCommand: KnoxCommand = {
  moduleId: "core",
  data: new SlashCommandBuilder().setName("privacy").setDescription("What ZARU knows about you: see it, switch it off, delete it").setContexts(InteractionContextType.Guild, InteractionContextType.BotDM),
  async execute(interaction, { client }) {
    if ((interaction as { isPrefix?: boolean }).isPrefix) return void (await interaction.reply({ content: "Use `/privacy`, so that only you see it.", ephemeral: true }));
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const { user, guildId } = interaction;
    try {
      const { panel, serverMenu } = await panels();
      const menu = guildId ? { only: guildId } : await serverMenu(client, user.id, areas);
      await interaction.editReply("only" in menu ? await panel(client, { guildId: menu.only, userId: user.id, areas, switches: !!guildId }) : menu);
    } catch (err) {
      logger.error({ err, guildId }, "/privacy could not be shown");
      await interaction.editReply({ content: NOT_NOW, allowedMentions: NO_PINGS });
    }
  },
};

const ERASE_GAP_MS = 60_000;
/** when somebody last deleted something, by server and person */
const erased = new Map<string, number>();

function tooSoon(key: string, now = Date.now()): boolean {
  for (const [one, at] of erased) if (Math.abs(now - at) >= ERASE_GAP_MS) erased.delete(one);
  if (erased.has(key)) return true;
  erased.set(key, now);
  return false;
}

export function resetPrivacyForTests(): void {
  erased.clear();
}

/** a button, menu or form of the panel */
export async function pressPrivacy(press: AnySelectMenuInteraction | ButtonInteraction | ModalSubmitInteraction, client: KnoxClient): Promise<void> {
  const say = (content: string) => (press.deferred || press.replied ? press.followUp({ content, flags: MessageFlags.Ephemeral, allowedMentions: NO_PINGS }) : press.reply({ content, flags: MessageFlags.Ephemeral, allowedMentions: NO_PINGS }));
  const asked = parsePrivacyId(press.customId);
  // in a server a panel is about that server; in a DM any id still reaches the presser's own rows only
  if (!asked || (press.guildId && press.guildId !== asked.guildId)) return void (await say(OLD_PANEL));
  const { action, guildId, on } = asked;
  const userId = press.user.id;
  try {
    if (action === "delete") {
      // a form has to be the first answer to a press
      if (!press.isModalSubmit()) await press.showModal((await panels()).deleteForm(client, guildId));
      return;
    }
    if (action === "erase") return press.isModalSubmit() ? await erase(press, client, guildId) : undefined;
    if (press.isModalSubmit()) return;
    if ((action === "memory" || action === "readable") && !press.guildId) return void (await say(ONLY_THERE));
    await press.deferUpdate();
    const { askForgetAll, notesView, panel } = await panels();
    const show = (where: string, note?: string) => panel(client, { guildId: where, userId, areas, switches: !!press.guildId, note });
    const picked = press.isAnySelectMenu() ? (press.values[0] ?? "") : "";
    switch (action) {
      case "server":
        if (/^\d{17,20}$/.test(picked)) await press.editReply(await show(picked));
        return;
      case "home":
        return void (await press.editReply(await show(guildId)));
      case "notes":
        return void (await press.editReply(await notesView(client, guildId, userId)));
      case "one": {
        const { eraseNote } = await import("../../../lib/privacy/delete.js");
        const gone = await eraseNote(client.db, { guildId, userId }, Number(picked));
        return void (await press.editReply(await notesView(client, guildId, userId, gone ? "Forgotten." : "That note is gone already.")));
      }
      case "all":
        return void (await press.editReply(askForgetAll(client, guildId)));
      case "allyes": {
        const { eraseMember } = await import("../../../lib/privacy/delete.js");
        const [result] = await eraseMember(client, { guildId, userId }, ["notes"], areas);
        return void (await press.editReply(await notesView(client, guildId, userId, result?.ok ? "Everything is forgotten." : "That didn't work, so nothing was forgotten. Try again in a minute.")));
      }
      case "memory":
      case "readable": {
        const { setPref } = await import("../../../lib/ai-prefs.js");
        const saved = await setPref(client.db, guildId, userId, { [action]: on });
        return void (await press.editReply(await show(guildId, noteFor(action, saved[action]))));
      }
    }
  } catch (err) {
    logger.error({ err, action, guildId }, "a press in /privacy failed");
    await say(NOT_NOW);
  }
}

const noteFor = (which: "memory" | "readable", on: boolean): string =>
  which === "memory"
    ? on
      ? "Saved: ZARU remembers what you ask it to, and uses it for you."
      : "Saved: ZARU keeps nothing new about you and uses no old note unless you ask for the list. The notes themselves stay until you delete them: **What it remembers** → **Forget all**."
    : on
      ? "Saved: other people's answers may use your messages again."
      : "Saved: your messages are left out of what ZARU reads for other people's answers.";

async function erase(press: ModalSubmitInteraction, client: KnoxClient, guildId: string): Promise<void> {
  await press.deferReply({ flags: MessageFlags.Ephemeral });
  const { BOXES_FIELD, resultView } = await panels();
  const { BOXES } = await import("../../../lib/privacy/catalog.js");
  const ticked = press.fields.fields.has(BOXES_FIELD) ? press.fields.getCheckboxGroup(BOXES_FIELD) : [];
  const boxes = BOXES.map((box) => box.id).filter((id: BoxId) => ticked.includes(id));
  if (!boxes.length) return void (await press.editReply({ content: "You ticked nothing, so nothing was deleted." }));
  if (tooSoon(`${guildId}:${press.user.id}`)) return void (await press.editReply({ content: "You just did that. Wait a minute before the next one." }));
  const { eraseMember } = await import("../../../lib/privacy/delete.js");
  await press.editReply(resultView(client, guildId, await eraseMember(client, { guildId, userId: press.user.id }, boxes, areas)));
}
