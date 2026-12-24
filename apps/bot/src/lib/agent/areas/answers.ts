// Answers: what stands under one, and how each person likes theirs (design-wave2.md §7.2).
// loaded with the AI, so the first message in the AI channel doesn't wait for the file (ai-chat.ts imports it when it needs it)
import "../burst.js";
import { myStyle, styleLine, styleWords } from "../tools/read/style.js";
import type { AgentArea } from "./types.js";

const press = () => import("../more/press.js");
const prefs = () => import("../../ai-prefs.js");
const asked = () => import("../more/asked.js");

export const answers: AgentArea = {
  name: "answers",
  tools: [myStyle],
  // an answer in the AI channel needs the Community module and not the Admin one: press.ts looks at the right one
  presses: {
    go: { always: true, run: async (interaction, rest, client) => (await press()).pressGo(interaction, rest, client) },
    more: { always: true, run: async (interaction, rest, client) => (await press()).pressMore(interaction, rest, client) },
    set: { always: true, run: async (interaction, rest, client) => (await press()).pressSet(interaction, rest, client) },
  },
  // read from the disk at the start, not while somebody waits for their first answer
  async init() {
    await press();
  },
  async header({ client, guild, member }) {
    const line = styleLine(await (await prefs()).prefsOf(client.db, guild.id, member.id));
    return line ? [line] : [];
  },
  async under(turn) {
    return turn.mode === "answer" ? (await press()).underAnswerOf(turn) : null;
  },
  personal: {
    async lines(db, guildId, userId) {
      const { language, length } = await (await prefs()).prefsOf(db, guildId, userId, { fresh: true });
      const style = styleWords({ ...(language ? { language } : {}), ...(length ? { length } : {}) });
      const questions = (await asked()).countAsked(guildId, userId);
      return [
        ...(style ? [`How I answer you: ${style}`] : []),
        ...(questions ? [`${questions} private or /ask answer${questions === 1 ? "" : "s"}, in memory for a day so that the buttons under them work`] : []),
      ];
    },
    async forget(tx, guildId, userId) {
      (await asked()).forgetAsked(guildId, userId);
      return { ai_member_prefs: await (await prefs()).forgetStyle(tx, guildId, userId) };
    },
  },
};
