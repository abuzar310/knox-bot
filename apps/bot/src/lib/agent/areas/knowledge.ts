// The area "knowledge" (wave 2): what ZARU may tell people about the server, saved by admins, with where it comes from;
// help channels that answer themselves; and one way from an answer to a person.
import { logger } from "../../../logger.js";
import { blockedFor } from "../../claude.js";
import { kbRuntime, notesOf, setKbRuntime } from "../kb/runtime.js";
import { A_PERSON, topicOf, topicsOf } from "../kb/topics.js";
import { contactStaff, knowledge as saveKnowledge, knowledgeList } from "../tools/read/kb.js";
import type { AgentArea } from "./types.js";

const contact = () => import("../kb/contact.js");
const ends = () => import("../kb/ends.js");
const phrasings = () => import("../kb/phrasings.js");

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
  tools: [knowledgeList, saveKnowledge, contactStaff],
  presses: {
    // the way to a person needs the Community module and not the Admin one: ui.ts looks at the right one
    kb: { always: true, run: async (press, rest, client) => (await import("../kb/ui.js")).pressKb(press, rest, client) },
  },
  async init(client) {
    const [{ createKbStore }, { plainPlaces, withMemory }] = await Promise.all([import("../kb/store-db.js"), import("../kb/search.js")]);
    setKbRuntime({ store: withMemory(createKbStore(client.db, (guildId, text) => plainPlaces(client.guilds.cache.get(guildId), text))), queuePhrasings: (guildId, id) => void phrasings().then((all) => all.queuePhrasings(client, guildId, id)) });
  },
  // the servers' channels are known now, and nobody waits for it
  async start() {
    void indexAgain();
  },
  // these three run in every turn, so what they need is loaded only for the few that have something to say
  async before(turn) {
    if (turn.mode !== "answer" || (turn.asker.rank !== "member" && turn.asker.rank !== "dj")) return null;
    const kb = kbRuntime();
    const topic = topicOf(turn.text, kb ? topicsOf(await kb.store.settings.get(turn.guild.id)) : []) ?? (blockedFor("answer") ? topicOf(turn.text, [A_PERSON]) : null);
    return topic && (await contact()).lineFor(turn, topic);
  },
  async under(turn) {
    return notesOf(turn.turnId).contact || turn.result.toolsUsed.includes("staff_list") ? (await contact()).underAnswer(turn) : null;
  },
  async after(turn, messageIds) {
    if (Object.keys(notesOf(turn.turnId)).length) await (await import("../kb/report.js")).keepGap(turn, messageIds);
  },
  jobs: [
    { name: "saved answers that end", every: "day", wait: true, run: async (client) => (await ends()).tellEnds(client) },
    { name: "a week of watching", every: "day", wait: true, run: async (client) => (await ends()).askToStart(client) },
    { name: "questions from deleted channels", every: "day", wait: false, run: async (client) => (await ends()).sweepPlaces(client) },
    // up to fifty calls to Claude, one after another
    { name: "other ways to ask", every: "day", wait: false, run: async (client) => (await phrasings()).writeMissing(client) },
  ],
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
