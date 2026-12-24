// What code checks before an answer of the help desk is posted (knowledge.md §5.4). The judge may only say what stands
// in the entries it names: every link, channel, role, command, time, day and number of two digits has to be there or in
// the question. Whatever fails, the entry itself is quoted instead. Pure.
import { collectUrls, checkAnswer, LINK_FOOTER, LINK_REMOVED, rememberUrls } from "../output.js";
import { defangUrls } from "../sanitize.js";
import { addressesIn, type Marks } from "./marks.js";
import type { KbEntry } from "./types.js";

/** a little over what the prompt asks for */
const ANSWER_MAX = 700;
const SOMEBODY = /<@!?\d+>|@(?:everyone|here)\b/i;
const PLACES = /<(?:#|@&)\d+>/g;
const COMMANDS = /(?<![\p{L}\p{N}/<:])\/[a-z][a-z0-9_-]{1,31}/giu;
/** "9 pm", "9 baje": one digit counts too when it is a time */
const TIMES = /(\d{1,2})(?=(?::\d{2})?\s*(?:am|pm|baje|bje|बजे|o'?clock)(?![\p{L}]))/giu;
const DAYS = /(?<!\p{L})(mon|tue|wed|thu|fri|sat|sun|jan|feb|mar|apr|jun|jul|aug|sep|oct|nov|dec)(?:day|sday|nesday|rsday|urday|uary|ruary|ch|il|e|y|ust|t|tember|ober|ember)?(?!\p{L})/giu;

/** ९ and 9 are the same digit */
const digits = (text: string): string => text.replace(/[\u0966-\u096F]/g, (ch) => String(ch.charCodeAt(0) - 0x0966));
const all = (text: string, pattern: RegExp, group = 0): string[] => [...text.matchAll(pattern)].map((match) => match[group]!.toLowerCase());

/** the first thing in the answer that stands nowhere in its sources; null when there is none */
export function inventedIn(answer: string, sources: string): string | null {
  const said = digits(answer);
  const known = digits(sources).toLowerCase();
  const numbers = new Set(known.match(/\d+/g) ?? []);
  const has = (word: string): boolean => known.includes(word);
  return (
    all(said, PLACES).find((place) => !has(place)) ??
    all(said, COMMANDS).find((command) => !has(command)) ??
    all(said.replace(PLACES, " "), /\d{2,}/g).find((number) => !numbers.has(number)) ??
    all(said, TIMES, 1).find((hour) => !numbers.has(hour) && !numbers.has(`0${hour}`)) ??
    all(said, DAYS, 1).find((day) => !new RegExp(`(?<!\\p{L})${day}`, "iu").test(known)) ??
    null
  );
}

export type Grounded = { ok: true; text: string } | { ok: false; why: string };

/** the judge's answer as it may be posted, with its marks turned back into the addresses of the entries it named */
export function groundAnswer(input: { answer: string; question: string; cited: readonly KbEntry[]; marks: Marks; blockedWords: readonly string[] }): Grounded {
  const { question, cited, marks } = input;
  const answer = input.answer.trim();
  const no = (why: string): Grounded => ({ ok: false, why });
  if (!answer || answer.length > ANSWER_MAX) return no("its length");
  if (defangUrls(answer) !== answer) return no("an address of its own");
  if (SOMEBODY.test(answer)) return no("a person");
  const invented = inventedIn(answer.replace(/\{L\d+\}/g, " "), [question, ...cited.flatMap((entry) => [entry.question, entry.body])].join("\n"));
  if (invented) return no(`"${invented}" stands in no entry`);
  const whole = marks.restore(answer, cited.map((entry) => entry.id));
  if (whole === null) return no("a mark that isn't its entries'");
  const seenUrls = new Set<string>();
  for (const entry of cited) rememberUrls(seenUrls, ...collectUrls(entry.body), ...addressesIn(entry.body));
  const checked = checkAnswer(whole, { seenUrls, blockedWords: input.blockedWords });
  const text = checked.text.replace(`\n${LINK_FOOTER}`, "").trim();
  if (checked.held || !text || text.includes(LINK_REMOVED) || text.includes("[.]") || checked.changed.some((what) => what !== "masked link")) return no(checked.held ?? checked.changed.join(", "));
  return { ok: true, text };
}
