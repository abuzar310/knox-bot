// Folded words as Postgres literals. The bot writes the search vector itself, because Postgres' own parser and stemmers
// know no Hinglish; both literals are bound parameters that SQL only casts, so nothing somebody typed is ever read as a query.
import { fold, trunk } from "./fold.js";

/** Postgres' limits for one vector */
const POSITION_MAX = 16_383;
const PLACES_MAX = 200;
const QUERY_WORDS = 24;
const WORD_MAX = 60;

const quote = (word: string): string => `'${word.replace(/\\/g, "\\\\").replace(/'/g, "''")}'`;
const usable = (word: string): boolean => word.length > 0 && word.length <= WORD_MAX && !word.includes("\0");

/** what people may ask it by weighs most (A), then its text (B), then the trunks of both (D) */
export function vectorOf(entry: { question: string; phrasings: readonly string[]; body: string }): string {
  const head = fold([entry.question, ...entry.phrasings].join(" \n "));
  const body = fold(entry.body);
  const at = new Map<string, string[]>();
  let position = 0;
  const add = (word: string, weight: "A" | "B" | "D"): void => {
    position = Math.min(position + 1, POSITION_MAX);
    if (!usable(word)) return;
    const places = at.get(word) ?? [];
    if (places.length < PLACES_MAX) places.push(`${position}${weight}`);
    at.set(word, places);
  };
  for (const word of head) add(word, "A");
  for (const word of body) add(word, "B");
  for (const word of new Set([...head, ...body].map(trunk))) if (word) add(word, "D");
  return [...at].map(([word, places]) => `${quote(word)}:${places.join(",")}`).join(" ");
}

/** any of these words; null when there is nothing to look for */
export function queryOf(words: readonly string[]): string | null {
  const wanted = [...new Set(words.flatMap((word) => [word, trunk(word)]))].filter((word): word is string => word !== null && usable(word)).slice(0, QUERY_WORDS * 2);
  return wanted.length ? wanted.map(quote).join(" | ") : null;
}
