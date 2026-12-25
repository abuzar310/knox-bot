// Reference for apps/bot/src/lib/agent/kb/topics.ts: does a message ask for something only a person should answer?
// Pure, no Claude. A topic's phrase counts when its words stand in the message in the same order with at most two other
// words in between. A question ("how do I report a member?") is left to the judge, which knows the saved answers.
import { spoken } from "./fold.mjs";

/** small words that change nothing: left out of the phrase and of the message */
const GLUE = new Set(spoken("a an the is are am was were be been please pls plz plzz hai hain bhai bro sir yaar"));
/** words that make it a question. Not "do" (Hinglish "give"), not "is" ("someone is harassing me"), not "may" (it folds to "me"),
 *  not "did" ("i did nothing"); "why did …" has its own question word */
const ASKS = new Set(spoken("how what whats who whom whose which when where why can could does should would kaise kese kaisa kya kyu kyun kyon kitna kitne kitni kaun kon kab kahan kaha kidhar"));
export const MAX_GAP = 2;

const lean = (text) => spoken(text).filter((w) => !GLUE.has(w));
export const isQuestion = (text) => spoken(text).some((w) => ASKS.has(w));

/** what an admin may enter: two words, or one of at least six letters, as typed */
export const phraseOk = (phrase) => { const w = phrase.trim().split(/\s+/); return lean(phrase).length > 0 && (w.length >= 2 || [...w[0]].length >= 6); };

function inOrder(said, phrase) {
  for (let start = 0; start < said.length; start++) {
    if (said[start] !== phrase[0]) continue;
    let at = start, i = 1, gap = 0;
    while (i < phrase.length) {
      if (++at >= said.length) break;
      if (said[at] === phrase[i]) i++;
      else if (++gap > MAX_GAP) break;
    }
    if (i === phrase.length) return true;
  }
  return false;
}

/** the first topic a message names, whatever kind of sentence it is */
export function topicNamed(text, topics) {
  const said = lean(text);
  return topics.find((t) => t.phrases.some((p) => { const f = lean(p); return f.length > 0 && inOrder(said, f); })) ?? null;
}
/** the topic that skips the AI: named, and not a question */
export const topicOf = (text, topics) => (isQuestion(text) ? null : topicNamed(text, topics));

/** "Payments (admins): refund, i paid but" → { name, route, phrases } */
export const parseTopics = (text) => text.split("\n").map((l) => l.trim()).filter(Boolean).map((l) => {
  const [head, rest = ""] = [l.slice(0, l.indexOf(":")), l.slice(l.indexOf(":") + 1)];
  return { name: head.replace(/\(admins\)/i, "").trim(), route: /\(admins\)/i.test(head) ? "admins" : "staff", phrases: rest.split(",").map((p) => p.trim()).filter(Boolean) };
});
