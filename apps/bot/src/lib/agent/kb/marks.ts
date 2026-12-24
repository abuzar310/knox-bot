// Links in saved entries, for Claude (knowledge.md §5.4). Other people's text reaches Claude with its links broken, yet an
// answer about the game server's address has to give it whole. So code swaps every link, host name and IP address in an
// entry for a mark ({L1}), Claude keeps the marks, and code puts the originals back: only those of the entries it cited.
import { defangUrls } from "../sanitize.js";

const HOST = String.raw`(?:(?:[\p{L}\p{N}](?:[\p{L}\p{N}\p{M}-]{0,62}[\p{L}\p{N}\p{M}])?\.)+\p{L}[\p{L}\p{N}\p{M}-]{1,62}|\d{1,3}(?:\.\d{1,3}){3})`;
const ADDRESS = new RegExp(String.raw`[a-z][a-z0-9+.-]{1,15}:\/\/[^\s<>()"'\x60]+|(?<![\p{L}\p{N}.])${HOST}(?::\d{1,5})?(?:\/[^\s<>()"'\x60]*)?`, "giu");
const ENDS = /[.,;:!?*_~|…]+$/;

/** every address in a text, as it stands there. Nothing that defangUrls would still change is missed: then the whole word counts */
function swapAddresses(text: string, swap: (address: string) => string): string {
  return text.replace(/\S+/g, (word) => {
    if (defangUrls(word) === word) return word;
    const out = word.replace(ADDRESS, (found) => {
      const end = ENDS.exec(found)?.[0] ?? "";
      const address = found.slice(0, found.length - end.length);
      return defangUrls(address) === address ? found : swap(address) + end;
    });
    return defangUrls(out) === out ? out : swap(word);
  });
}

/** links, host names and IP addresses exactly as they were saved, once each */
export function addressesIn(text: string): string[] {
  const found: string[] = [];
  swapAddresses(text, (address) => {
    found.push(address);
    return "x";
  });
  return [...new Set(found)];
}

const MARK = /\{L(\d{1,3})\}/g;
/** a mark that somebody typed is none */
export const withoutMarks = (text: string): string => text.replace(/\{\s*L\s*(\d+)\s*\}/giu, "(L$1)");

export type Marks = {
  /** the text with marks for its addresses; they belong to this entry */
  hide(entryId: number, text: string): string;
  /** null: it holds a mark of an entry that isn't among these, or one that doesn't exist */
  restore(text: string, entryIds: readonly number[]): string | null;
};

/** one numbering for everything one request shows */
export function createMarks(): Marks {
  const kept: Array<{ entryId: number; address: string }> = [];
  return {
    hide: (entryId, text) =>
      swapAddresses(withoutMarks(text), (address) => {
        const known = kept.findIndex((one) => one.entryId === entryId && one.address === address);
        return `{L${known >= 0 ? known + 1 : kept.push({ entryId, address })}}`;
      }),
    restore(text, entryIds) {
      let ok = true;
      const out = text.replace(MARK, (_all, n: string) => {
        const one = kept[Number(n) - 1];
        if (one && entryIds.includes(one.entryId)) return one.address;
        ok = false;
        return "";
      });
      return ok ? out : null;
    },
  };
}
