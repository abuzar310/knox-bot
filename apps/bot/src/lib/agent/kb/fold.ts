// Text → the words it is about (knowledge.md §5.2). The same function runs on saved text and on questions, so an odd
// spelling rule is harmless as long as both sides get it: "kaisay" and "kaise" meet, "नियम" meets "rules". Pure.
import { SAME_MEANING, STOP_WORDS } from "./words.js";

const CONSONANTS: Record<string, string> = {
  क: "k", ख: "kh", ग: "g", घ: "gh", ङ: "n", च: "ch", छ: "chh", ज: "j", झ: "jh", ञ: "n", ट: "t", ठ: "th", ड: "d", ढ: "dh", ण: "n", त: "t", थ: "th", द: "d", ध: "dh", न: "n",
  प: "p", फ: "ph", ब: "b", भ: "bh", म: "m", य: "y", र: "r", ल: "l", ळ: "l", व: "v", श: "sh", ष: "sh", स: "s", ह: "h",
};
const WITH_DOT: Record<string, string> = { क: "q", ख: "kh", ग: "g", ज: "z", ड: "d", ढ: "dh", फ: "f" };
const VOWELS: Record<string, string> = { अ: "a", आ: "aa", इ: "i", ई: "ii", उ: "u", ऊ: "uu", ऋ: "ri", ए: "e", ऐ: "ai", ओ: "o", औ: "au", ऑ: "o", ऍ: "e" };
const SIGNS: Record<string, string> = { "\u093E": "aa", "\u093F": "i", "\u0940": "ii", "\u0941": "u", "\u0942": "uu", "\u0943": "ri", "\u0947": "e", "\u0948": "ai", "\u094B": "o", "\u094C": "au", "\u0949": "o", "\u0945": "e" };
const DOT = "\u093C";
const NO_VOWEL = "\u094D";

/** "नियम कैसे" → "niyam kaise"; the unwritten "a" is dropped at the end of a word */
export function latin(text: string): string {
  return text
    .normalize("NFD")
    .replace(/[\u0900-\u097F]+/g, (word) => {
      let out = "";
      for (let i = 0; i < word.length; i++) {
        const c = word[i]!;
        if (CONSONANTS[c]) {
          const dotted = word[i + 1] === DOT;
          out += (dotted && WITH_DOT[c]) || CONSONANTS[c];
          if (dotted) i++;
          const next = word[i + 1];
          if (next === NO_VOWEL) i++;
          else if (next && SIGNS[next]) {
            out += SIGNS[next];
            i++;
          } else if (next !== undefined) out += "a";
        } else if (VOWELS[c]) out += VOWELS[c];
        else if (c === "\u0902" || c === "\u0901") out += "n";
        else if (c >= "\u0966" && c <= "\u096F") out += String(c.charCodeAt(0) - 0x0966);
      }
      return out;
    })
    .normalize("NFC");
}

/** spelling variants of the same sound: "kaisay", "kaisee"; "wapas", "vapas"; "madad", "maddad" */
function sound(word: string): string {
  let s = word.replace(/(.)\1{2,}/g, "$1$1");
  s = s.replace(/ph/g, "f").replace(/w/g, "v").replace(/ck/g, "k").replace(/q/g, "k").replace(/z/g, "j");
  s = s.replace(/ee|ii/g, "i").replace(/oo|uu/g, "u").replace(/aa/g, "a");
  s = s.replace(/(.)\1/g, "$1");
  s = s.replace(/([bdgjkpt])h/g, "$1");
  // "kamayen", "kamaye", "kamaen": one word with and without its glide and nasal
  s = s.replace(/([aeiou])[yv](?=[aeiou])/g, "$1");
  if (s.length >= 5) s = s.replace(/([aeou])n$/, "$1");
  return s.replace(/ey$|ay$/, "e").replace(/y$/, "i");
}

/** the rough stem that find_command uses too */
const stem = (word: string): string => (word.length > 5 ? word.replace(/(?:ings?|ed|ies|es|s)$/, "") : word.length > 3 ? word.replace(/s$/, "") : word);

const split = (text: string): string[] => text.trim().split(/\s+/);
const STOP = new Set(split(STOP_WORDS));
const meaning = new Map<string, string>();
for (const line of SAME_MEANING.trim().split("\n")) {
  const [first, ...others] = split(line).map((word) => sound(stem(word.replace(/-/g, ""))));
  for (const word of [first!, ...others]) if (!meaning.has(word)) meaning.set(word, first!);
}
const stopSounds = new Set([...STOP].map(sound));

/** no text here is longer; what is past this says nothing new about it */
const TEXT_MAX = 8_000;
/** a longer run without a space is no word */
const WORD_MAX = 40;

/** the words as typed, in Latin letters and lower case */
function rawWords(text: string): string[] {
  const plain = latin(String(text ?? "").slice(0, TEXT_MAX).normalize("NFKC").replace(/\p{Cf}/gu, "").toLowerCase());
  return (plain.replace(/['’`]/g, "").match(/[\p{L}\p{M}\p{N}]+/gu) ?? []).map((word) => word.slice(0, WORD_MAX));
}

const inLatin = (word: string): boolean => /^[a-z0-9]+$/.test(word);

/** every word in its sound-and-meaning form, nothing left out: where "me" and "my" count */
export function spoken(text: string): string[] {
  return rawWords(text).map((word) => {
    if (!inLatin(word)) return word;
    const s = sound(stem(word));
    return meaning.get(s) ?? s;
  });
}

/** the words a text is about, in order, repeats kept; none when it holds only small words */
export function fold(text: string): string[] {
  const out: string[] = [];
  for (const word of rawWords(text)) {
    // another script stays as it is
    if (!inLatin(word)) {
      out.push(word);
      continue;
    }
    if (STOP.has(word)) continue;
    const s = sound(stem(word));
    if (s.length < 2 && !/\d/.test(s)) continue;
    if (stopSounds.has(s) && !meaning.has(s)) continue;
    out.push(meaning.get(s) ?? s);
  }
  return out;
}

/** "verification" and "verifying" share it; the ~ keeps it apart from whole words */
export const trunk = (word: string): string | null => (/^[a-z]{6,}$/.test(word) ? `~${word.slice(0, 5)}` : null);

/** a text to look in: `head` is what it answers (its question and the other ways to ask it), `body` the text itself */
export type Folded = { head: readonly string[]; body: readonly string[] };

/** the share of the question's words a text covers, 0-1: one in its head counts 1, only in its body 0.6, only its trunk 0.5 */
export function coverage(question: readonly string[], text: Folded): number {
  const asked = [...new Set(question)];
  if (!asked.length) return 0;
  const head = new Set(text.head);
  const body = new Set(text.body);
  const trunks = new Set([...text.head, ...text.body].map(trunk));
  const sum = asked.reduce((all, word) => all + (head.has(word) ? 1 : body.has(word) ? 0.6 : trunk(word) && trunks.has(trunk(word)) ? 0.5 : 0), 0);
  // one shared word out of one or two is weak evidence
  return (sum / asked.length) * Math.min(1, 0.55 + 0.15 * asked.length);
}
