// Every press on a knox:ai:kb: button or form, by its first word. The ids name rows of this server only; what somebody
// may do is read at the press and again when a form comes back.
import { MessageFlags, type ButtonInteraction } from "discord.js";
import { hasMinRank } from "@knox/shared";
import type { KnoxClient } from "../../../client.js";
import type { AreaPress } from "../areas/types.js";
import { agentRankOf } from "../gate.js";
import { NO_PINGS } from "../ui/cards.js";
import { openContact, sendContact } from "./contact.js";
import { pressEnd, pressKeep, pressStart } from "./ends.js";
import { reportFor } from "./report.js";
import { ADMINS_ONLY, GONE, mayManage, pressWaiting } from "./run.js";
import { kbRuntime } from "./runtime.js";
import { openSave, parseFormOf, sendSave } from "./ui-save.js";

/** questions whose verdict is being stored: two quick presses count once */
const deciding = new Set<string>();

/** [Solved] for the asker and staff, [Still need help] for the asker alone; whichever comes first counts */
async function pressVerdict(press: ButtonInteraction<"cached">, client: KnoxClient, id: number, solved: boolean): Promise<void> {
  const refuse = async (content: string): Promise<void> => void (await press.reply({ content, flags: MessageFlags.Ephemeral, allowedMentions: NO_PINGS }));
  const store = kbRuntime()?.store;
  const question = await store?.questions.get(press.guildId, id);
  if (!store || !question?.userId) return refuse(GONE);
  const { permissionRows } = await client.guildConfig.get(press.guildId);
  const isAsker = press.user.id === question.userId;
  if (!isAsker && !(solved && hasMinRank(agentRankOf(press.member, permissionRows), "mod"))) return refuse(`Only <@${question.userId}>${solved ? " or staff" : ""} can use this.`);
  // a form has to be the first answer to a press
  if (solved) await press.update({ content: `${press.message.content} · Solved`, components: [], allowedMentions: NO_PINGS });
  else await openContact(press, client, `q-${id}`, "question");
  const key = `${press.guildId}:${id}`;
  if (question.helped !== null || deciding.has(key)) return;
  deciding.add(key);
  try {
    // the one that was read may be from before another press
    if ((await store.questions.get(press.guildId, id))?.helped !== null) return;
    await store.questions.update(press.guildId, id, { helped: solved });
    await store.touch(press.guildId, question.entryIds, solved ? "helped" : "not_helped");
  } finally {
    deciding.delete(key);
  }
}

async function pressShow(press: ButtonInteraction<"cached">, client: KnoxClient): Promise<void> {
  if (!(await mayManage(client, press.member))) return void (await press.reply({ content: ADMINS_ONLY, flags: MessageFlags.Ephemeral }));
  await press.deferReply({ flags: MessageFlags.Ephemeral });
  await press.editReply(kbRuntime() ? await reportFor(press.guild, press.member) : GONE);
}

export async function pressKb(press: AreaPress, [word = "", ...rest]: string[], client: KnoxClient): Promise<void> {
  const [first = "", second = ""] = rest;
  if (press.isModalSubmit()) {
    const from = word === "save" ? parseFormOf(first) : null;
    if (from) return sendSave(press, client, from);
    if (word === "send") return sendContact(press, client, first);
  } else if (press.isButton()) {
    const id = /^\d{1,10}$/.test(first) ? Number(first) : 0;
    if (word === "staff") return openContact(press, client, first, second);
    if (word === "sure" || word === "drop") return pressWaiting(press, first, word === "sure");
    if ((word === "ok" || word === "no") && id) return pressVerdict(press, client, id, word === "ok");
    if (word === "keep" && id && (second === "30" || second === "0")) return pressKeep(press, client, id, Number(second));
    if (word === "end" && id) return pressEnd(press, client);
    if (word === "start" || word === "watch") return pressStart(press, client, first, word === "start");
    if (word === "show") return pressShow(press, client);
    const from = word === "fill" ? parseFormOf(first) : null;
    if (from) return openSave(press, client, from);
  }
  await press.reply({ content: GONE, flags: MessageFlags.Ephemeral });
}
