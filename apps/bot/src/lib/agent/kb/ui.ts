// Every press on a knox:ai:kb: button or form, by its first word. The ids name rows of this server only; what somebody
// may do is read at the press and again when a form comes back.
import { MessageFlags } from "discord.js";
import type { KnoxClient } from "../../../client.js";
import type { AreaPress } from "../areas/types.js";
import { openContact, sendContact } from "./contact.js";
import { GONE, pressWaiting } from "./run.js";
import { openSave, parseFormOf, sendSave } from "./ui-save.js";

export async function pressKb(press: AreaPress, [word = "", ...rest]: string[], client: KnoxClient): Promise<void> {
  if (press.isModalSubmit()) {
    const from = word === "save" ? parseFormOf(rest[0] ?? "") : null;
    if (from) return sendSave(press, client, from);
    if (word === "send") return sendContact(press, client, rest[0] ?? "");
  } else if (press.isButton()) {
    if (word === "staff") return openContact(press, client, rest[0] ?? "", rest[1] ?? "");
    if (word === "sure" || word === "drop") return pressWaiting(press, rest[0] ?? "", word === "sure");
    const from = word === "fill" ? parseFormOf(rest[0] ?? "") : null;
    if (from) return openSave(press, client, from);
  }
  await press.reply({ content: GONE, flags: MessageFlags.Ephemeral });
}
