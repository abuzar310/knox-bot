// Does a message ask for something only a person should answer (knowledge.md §3.4)? No Claude, no Discord. A phrase of a
// topic counts when its words stand in the message in the same order with at most two others between them. "how do I
// report a member?" names a topic too, but a question is left to the saved answers.
import { STARTER_TOPICS, type KbSettings, type KbTopic } from "@knox/config";
import { spoken } from "./fold.js";

/** small words that change nothing: left out of the phrase and of the message */
const GLUE = new Set(spoken("a an the is are am was were be been please pls plz plzz hai hain bhai bro sir yaar"));
/**
 * Words that make it a question. Not "do" (Hinglish "give"), not "is" ("someone is harassing me"), not "may" (it folds to
 * "me"), not "did" ("i did nothing")
 */
const ASKS = new Set(spoken("how what whats who whom whose which when where why can could does should would kaise kese kaisa kya kyu kyun kyon kitna kitne kitni kaun kon kab kahan kaha kidhar"));
const MAX_GAP = 2;

const lean = (text: string): string[] => spoken(text).filter((word) => !GLUE.has(word));

export const asksSomething = (text: string): boolean => spoken(text).some((word) => ASKS.has(word));

function inOrder(said: readonly string[], phrase: readonly string[]): boolean {
  return said.some((word, start) => {
    if (word !== phrase[0]) return false;
    let found = 1;
    let gap = 0;
    for (let at = start + 1; found < phrase.length && at < said.length && gap <= MAX_GAP; at++) {
      if (said[at] === phrase[found]) found++;
      else gap++;
    }
    return found === phrase.length && gap <= MAX_GAP;
  });
}

/** the first topic a message names, whatever kind of sentence it is */
export function topicNamed(text: string, topics: readonly KbTopic[]): KbTopic | null {
  const said = lean(text);
  return topics.find(({ phrases }) => phrases.some((phrase) => {
    const words = lean(phrase);
    return words.length > 0 && inOrder(said, words);
  })) ?? null;
}

/** the topic that needs no AI: named, and not in a question */
export const topicOf = (text: string, topics: readonly KbTopic[]): KbTopic | null => (asksSomething(text) ? null : topicNamed(text, topics));

/** the ready-made list, once the server has a help channel and unless it is switched off */
export const topicsOf = (settings: KbSettings): readonly KbTopic[] => (settings.starterTopics && settings.helpChannels.length ? STARTER_TOPICS : []);

/** somebody who says that they want a person. Claude understands that by itself, so it is for when Claude can't be asked */
export const A_PERSON: KbTopic = {
  name: "person",
  route: "staff",
  phrases: ["talk to staff", "speak to staff", "speak with staff", "talk with staff", "contact staff", "need staff", "call staff", "staff se baat", "staff ko bulao", "staff chahiye", "talk to a human", "talk to a person", "talk to a real person", "need a human", "insaan se baat"],
};
