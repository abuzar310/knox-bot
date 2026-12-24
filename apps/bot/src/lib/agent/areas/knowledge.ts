// The area "knowledge" (wave 2): what ZARU may tell people about the server, saved by admins, with where it comes from;
// help channels that answer themselves; and one way from an answer to a person.
import { logger } from "../../../logger.js";
import { kbRuntime, setKbRuntime } from "../kb/runtime.js";
import { knowledge as saveKnowledge, knowledgeList } from "../tools/read/kb.js";
import type { AgentArea } from "./types.js";

/** entries that an older version indexed, and the facts of wave 1, get the search words of this one */
async function indexAgain(): Promise<void> {
  const kb = kbRuntime();
  try {
    let done = 0;
    for (let n = 1; kb && n > 0; done += n) n = await kb.store.reindex(100);
    if (done > 0) logger.info({ entries: done }, "saved answers were indexed again");
  } catch (err) {
    logger.error({ err }, "some saved answers could not be indexed: they aren't found by their words until the next start");
  }
}

export const knowledge: AgentArea = {
  name: "knowledge",
  tools: [knowledgeList, saveKnowledge],
  presses: {
    // the way to a person needs the Community module and not the Admin one: ui.ts looks at the right one
    kb: { always: true, run: async (press, rest, client) => (await import("../kb/ui.js")).pressKb(press, rest, client) },
  },
  async init(client) {
    const [{ createKbStore }, { plainPlaces, withTitles }] = await Promise.all([import("../kb/store-db.js"), import("../kb/search.js")]);
    setKbRuntime({ store: withTitles(createKbStore(client.db, (guildId, text) => plainPlaces(client.guilds.cache.get(guildId), text))), queuePhrasings: () => undefined });
  },
  // the servers' channels are known now, and nobody waits for it
  async start() {
    void indexAgain();
  },
  async after(turn, messageIds) {
    await (await import("../kb/report.js")).keepGap(turn, messageIds);
  },
  personal: {
    async lines(db, guildId, userId) {
      const n = await (await import("../kb/store-db.js")).countQuestions(db, guildId, userId);
      return n ? [`${n} question${n === 1 ? "" : "s"} you asked about this server, for staff to see what is missing: 30 days`] : [];
    },
    async forget(tx, guildId, userId) {
      return { kb_questions: await (await import("../kb/store-db.js")).forgetQuestions(tx, guildId, userId) };
    },
  },
};
