// What other people wrote reaches the model only as data (design.md §1.3, §4.1). This file cleans that text: it
// normalises look-alike letters, strips characters a reader can't see (zero-width, bidi overrides, Unicode tag
// characters, variation selectors, private use), breaks anything that looks like one of ZARU's own context tags,
// breaks links so they can't be fetched or clicked, and wraps the result in a nonce-tagged <untrusted> block.
import { randomBytes } from "node:crypto";
import { escapeMarkdown, type GuildMember } from "discord.js";
import type { UntrustedSource, UntrustedText } from "./types.js";

/** the most a cleaned text keeps by default (the asker's request is cut here too) */
export const CLEAN_MAX = 4_000;
/** the most one untrusted block carries; the loop's token budget bounds a turn as a whole */
export const UNTRUSTED_MAX = 16_000;

/**
 * Control characters except the newline, every format character (zero-width space and joiners, bidi overrides and
 * isolates, the soft hyphen, the BOM, the Unicode tag block), private-use characters and lone surrogates.
 */
const INVISIBLE = /[\p{Cc}\p{Cf}\p{Co}\p{Cs}]/gu;
/** variation selectors (VS1-16 and the supplement) and the tag block, also where Unicode leaves code points unassigned */
const SELECTORS = /[\uFE00-\uFE0F\u{E0100}-\u{E01EF}\u{E0000}-\u{E007F}]/gu;
/** blank letters that render as nothing and are used to make names and text look empty (Hangul fillers, CGJ) */
const BLANKS = /[\u034F\u115F\u1160\u3164\uFFA0]/g;

/** small raised digits and signs, which NFKC would write as plain ones: 12² must not read as 122 */
const RAISED = /[\u00B2\u00B3\u00B9\u2070\u2074-\u207E]+/g;
/** "½" and the like, which NFKC writes as 1⁄2: 5½ must not read as 51⁄2 */
const FRACTION_AFTER_DIGIT = /(?<=\d)(?=[\u00BC-\u00BE\u2150-\u215E\u2189])/g;

/** NFKC; strips control, format (Cf), private-use (Co), Unicode tag and variation-selector characters; cuts to max */
export function cleanText(text: string, max: number = CLEAN_MAX): string {
  let out = String(text ?? "").replace(RAISED, (power, at: number, all: string) => (/[\p{L}\p{N})\]]/u.test(all[at - 1] ?? "") ? `^${power}` : power));
  out = out.replace(FRACTION_AFTER_DIGIT, " ").normalize("NFKC");
  out = out.replace(/\r\n?/g, "\n").replace(/\t/g, " ");
  out = out.replace(INVISIBLE, (ch) => (ch === "\n" ? ch : "")).replace(SELECTORS, "").replace(BLANKS, "");
  return cut(out, max);
}

/** cut to at most `max` UTF-16 units without splitting a character, with "…" when something was cut */
export function cut(text: string, max: number): string {
  if (max <= 0) return "";
  if (text.length <= max) return text;
  let out = "";
  for (const ch of text) {
    if (out.length + ch.length > max - 1) break;
    out += ch;
  }
  return `${out}…`;
}

/** mention, channel, timestamp and custom-emoji syntax in a name: rendered by Discord even inside embeds */
const MARKUP_OPEN = /<(?=[@#:/]|a:|t:)/g;
const DOUBLE_QUOTES = /["“”„‟]/g;

/**
 * cleanText on one line, spaces collapsed: a name or a title as the model sees it. Lines about people quote names and
 * separate facts with " · ", so a name holds neither, and no mention of anyone
 */
export function oneLine(text: string, max = 100): string {
  const line = stripTrustedTags(cleanText(text, max * 4)).replace(/\s+/g, " ").trim();
  return cut(line.replace(MARKUP_OPEN, "‹").replace(DOUBLE_QUOTES, "'").replace(/·/g, "-"), max);
}

/**
 * A name or text someone typed, in quotes on one line of a summary: `rename <#1> to ${quoted(name)}`. Quote marks in it
 * become ', so where the typed part ends is never in doubt, also after the summary itself is cut
 */
export function quoted(text: string, max = 100): string {
  return `"${cut(String(text ?? "").replace(DOUBLE_QUOTES, "'").replace(/\s+/g, " ").trim(), max)}"`;
}

/**
 * A ledger summary without the words that were typed for the action: what was done and to what. A reason, a new name
 * or a topic may be someone else's text, and here it would read as ZARU's own. The tools quote names with quoted(),
 * but this doesn't count on it: everything from the first quote mark to the last one goes.
 */
export function withoutTyped(summary: string): string {
  return (
    summary
      .replace(/[\s,;(:-]*\b(?:reason|because)\b[\s\S]*$/i, "")
      .replace(/"[\s\S]*$/, (tail) => {
        const cutOff = /(?:…|\.{3})$/.test(tail) || (tail.match(/"/g)?.length ?? 0) % 2 === 1;
        return `"…"${cutOff ? "" : tail.slice(tail.lastIndexOf('"') + 1)}`;
      })
      // names a summary may carry without quotes: a channel an earlier step makes, a tag, an emoji
      .replace(/(?<!<)#[\s\S]*? \(made by an earlier step\)/g, "a new channel")
      .replace(/\bthe tag \S+/g, "a tag")
      .replace(/(?:\bthe emoji )?<a?:\w+:(\d+)>/g, "emoji $1")
      .replace(/\bthe emoji :\w+:/g, "an emoji")
      .trim() || "(no summary)"
  );
}

/** a human-facing label: cleanText, one line, escapeMarkdown, no links, ≤ max (100) */
export function label(name: string, max = 100): string {
  // fraction slashes look the same and Discord doesn't turn them into a link
  const plain = cleanText(name, max * 4).replace(/\s+/g, " ").trim().replace(MARKUP_OPEN, "‹").replace(/:\/\//g, ":⁄⁄");
  let escaped = escapeMarkdown(cut(plain, max)).replace(/[[\]]/g, "\\$&");
  if (escaped.length > max) {
    escaped = cut(escaped, max);
    // a cut right after an escaping backslash would escape the "…"
    escaped = escaped.replace(/\\+…$/, "…");
  }
  return escaped;
}

// ───────────────────────────────────────────────────────────── look-alike tags

/** letters of other alphabets, and small capitals, that look like Latin letters; one UTF-16 unit each way */
const CONFUSABLE: Record<string, string> = {
  а: "a", А: "A", е: "e", Е: "E", о: "o", О: "O", р: "p", Р: "P", с: "c", С: "C", у: "y", У: "Y", х: "x", Х: "X",
  і: "i", І: "I", ј: "j", Ј: "J", ѕ: "s", Ѕ: "S", ԛ: "q", Ԛ: "Q", ԝ: "w", Ԝ: "W", к: "k", К: "K", н: "h", Н: "H",
  т: "t", Т: "T", м: "m", М: "M", в: "b", В: "B", г: "r", п: "n", ԁ: "d", ӏ: "l", Ӏ: "l", ү: "y",
  α: "a", Α: "A", ε: "e", Ε: "E", ο: "o", Ο: "O", ρ: "p", Ρ: "P", τ: "t", Τ: "T", υ: "u", ν: "v", Ν: "N", κ: "k",
  Κ: "K", ι: "i", Ι: "I", η: "n", Η: "H", χ: "x", Χ: "X", μ: "u", Μ: "M", ζ: "z", Ζ: "Z", β: "b", Β: "B", ѵ: "v",
  ı: "i", ł: "l", ſ: "s", ℓ: "l", ɑ: "a", ø: "o", đ: "d", ɩ: "i", ɾ: "r", ʋ: "v",
  ᴀ: "a", ʙ: "b", ᴄ: "c", ᴅ: "d", ᴇ: "e", ꜰ: "f", ɢ: "g", ʜ: "h", ɪ: "i", ᴊ: "j", ᴋ: "k", ʟ: "l", ᴍ: "m", ɴ: "n",
  ᴏ: "o", ᴘ: "p", ǫ: "q", ꞯ: "q", ʀ: "r", ꜱ: "s", ᴛ: "t", ᴜ: "u", ᴠ: "v", ᴡ: "w", ʏ: "y", ᴢ: "z",
};

const TAG_NAMES = ["zarucontext", "request", "conversation", "untrusted", "notes"];
/** spacing, marks on a letter, dashes, underscores, dots, colons and square brackets may sit between the letters of a tag name */
const GAP = "[\\s\\p{M}\\p{Pd}\\p{Pc}\\u2212\\u2800.·:\\[\\]]*";
/** "<" and the brackets that read like it (after NFKC most full-width forms are already "<") */
const OPENERS = "<‹❮〈⟨˂ᐸ＜﹤«⧼⦉〔";
const CLOSERS = new Set([">", "›", "❯", "〉", "⟩", "˃", "ᐳ", "＞", "﹥", "»", "⧽", "⦊", "〕"]);
const TAG_PATTERN = new RegExp(
  `[${OPENERS}][\\s\\\\/!|]*(?:${TAG_NAMES.map((name) => [...name].join(GAP)).join("|")})(?![\\p{L}\\p{N}])`,
  "giu",
);

/** every look-alike letter swapped for its Latin twin; same length, so match indexes carry over */
export function skeleton(text: string): string {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const unit = text[i]!;
    out += CONFUSABLE[unit] ?? (unit < "\u0080" ? unit : withoutAccent(unit));
  }
  return out;
}

/** a Latin letter with an accent (or one that looks like it) counts as the letter; other scripts keep their marks */
function withoutAccent(unit: string): string {
  const base = unit.normalize("NFD")[0]!;
  return CONFUSABLE[base] ?? (/[a-z]/i.test(base) ? base : unit);
}

/** any <zaru_context, <request, <conversation, <untrusted, <notes (any case, spacing or look-alike) becomes ‹…› */
export function stripTrustedTags(text: string): string {
  const source = String(text ?? "");
  const probe = skeleton(source);
  const chars = source.split("");
  let changed = false;
  for (const match of probe.matchAll(TAG_PATTERN)) {
    const start = match.index ?? 0;
    chars[start] = "‹";
    changed = true;
    // the bracket that closes this tag, if it is near and on the same line
    const limit = Math.min(source.length, start + match[0].length + 300);
    for (let i = start + match[0].length; i < limit; i++) {
      const ch = source[i]!;
      if (ch === "\n" || OPENERS.includes(ch)) break;
      if (CLOSERS.has(ch)) {
        chars[i] = "›";
        break;
      }
    }
  }
  return changed ? chars.join("") : source;
}

// ───────────────────────────────────────────────────────────── links

const DOT_CHARS = /[.。｡．]/g;
/** a scheme and its slashes (browsers take "\\" for "/" too), then the host */
const SCHEME_URL = /[a-z][a-z0-9+.-]{1,15}:[\\/]{2,}([^\s<>"'`\\/?#]*)/gi;
/** a bare host name: labels joined by dots, ending in a letter-led top-level label of 2+ characters; not from the middle of a longer one */
const BARE_HOST = /(?<![\p{L}\p{N}]|[\p{L}\p{N}]\.)((?:[\p{L}\p{N}](?:[\p{L}\p{N}\p{M}-]{0,62}[\p{L}\p{N}\p{M}])?[.。｡．])+\p{L}[\p{L}\p{N}\p{M}-]{1,62})(?![\p{L}\p{N}-]|\[\.\])/gu;
const IPV4 = /(?<![\d.])(\d{1,3})[.](\d{1,3})[.](\d{1,3})[.](\d{1,3})(?![\d.])/g;

/** "https://evil.example/x" → "evil[.]example/x": URLs others wrote can never be fetched or clicked from ZARU's context */
export function defangUrls(text: string): string {
  let out = String(text ?? "");
  // taking one scheme away can leave another ("https://https://…"): go on until there is none
  for (let before = ""; before !== out; ) {
    before = out;
    out = out.replace(SCHEME_URL, (_url, host: string) => host.replace(DOT_CHARS, "[.]"));
  }
  return out.replace(BARE_HOST, (host) => host.replace(DOT_CHARS, "[.]")).replace(IPV4, "$1[.]$2[.]$3[.]$4");
}

// ───────────────────────────────────────────────────────────── the text of a file

/** what nobody sees in a file, except line breaks, tabs, and what joins letters and emoji (U+200C, U+200D, U+FE0F) */
const UNSEEN_IN_FILE = /(?![\n\t\u200C\u200D\uFE0F])[\p{Cc}\p{Cf}\p{Co}\p{Cs}\uFE00-\uFE0F\u{E0100}-\u{E01EF}\u{E0000}-\u{E007F}\u034F\u115F\u1160\u3164\uFFA0]/gu;
const WWW_HOST = /(?<![\p{L}\p{N}.])www[.。｡．][^\s<>"'`\\/?#]+/giu;

/** links with "://" or "www." broken; "config.json" and "message.content" are no links and stay */
function defangAddresses(text: string): string {
  let out = text;
  for (let before = ""; before !== out; ) {
    before = out;
    out = out.replace(SCHEME_URL, (_url, host: string) => host.replace(DOT_CHARS, "[.]"));
  }
  return out.replace(WWW_HOST, (host) => host.replace(DOT_CHARS, "[.]"));
}

/**
 * The text of an attached file as Claude may see it: tabs, indentation, letters and names in code stay as they are, so
 * code comes back the way it was sent. What nobody can see goes, links are broken, and ZARU's own tags are taken apart;
 * when only the fully cleaned text shows such a tag, that text is used instead.
 */
export function fileText(text: string): string {
  const typed = defangAddresses(stripTrustedTags(String(text ?? "").replace(/\r\n?/g, "\n").replace(UNSEEN_IN_FILE, "")));
  const clean = cleanText(typed, Infinity);
  // tags again at the end: taking "x://" away can put a bracket right before a tag name
  return stripTrustedTags(stripTrustedTags(clean) === clean ? typed : defangAddresses(clean));
}

// ───────────────────────────────────────────────────────────── untrusted blocks

const NONCE_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";

/** a random per-turn tag nonce: text written before the turn began can't know it */
export function newNonce(): string {
  return [...randomBytes(8)].map((byte) => NONCE_CHARS[byte % NONCE_CHARS.length]).join("");
}

const SNOWFLAKE = /^\d{17,20}$/;

function attribute(value: string): string {
  return value.replace(/["<>\\]/g, "").replace(/\s+/g, " ");
}

/**
 * <untrusted n="nonce" source=… author_id=…>cleaned, tag-stripped, URL-defanged text</untrusted n="nonce">
 * asFile: the text of a file, which keeps its shape (fileText)
 */
export function untrustedBlock(u: Omit<UntrustedText, "source"> & { source: UntrustedSource }, nonce: string, opts: { asFile?: boolean } = {}): string {
  const attrs = [`n="${attribute(nonce)}"`, `source="${attribute(u.source)}"`];
  if (u.authorId && SNOWFLAKE.test(u.authorId)) attrs.push(`author_id="${u.authorId}"`);
  if (u.channelId && SNOWFLAKE.test(u.channelId)) attrs.push(`channel_id="${u.channelId}"`);
  if (u.messageId && SNOWFLAKE.test(u.messageId)) attrs.push(`message_id="${u.messageId}"`);
  if (u.url) attrs.push(`url="${attribute(defangUrls(cleanText(u.url, 300)))}"`);
  // tags again at the end: taking "x://" away can put a bracket right before a tag name
  const body = opts.asFile ? cut(fileText(u.text), UNTRUSTED_MAX) : stripTrustedTags(defangUrls(stripTrustedTags(cleanText(u.text, UNTRUSTED_MAX))));
  return `<untrusted ${attrs.join(" ")}>${body}</untrusted n="${attribute(nonce)}">`;
}

/** the most people one names block lists */
export const NAMES_MAX = 50;

/** "<@id> = display name (username)" lines for people a tool returns, as untrusted "names" (taints) */
export function namesBlock(members: readonly GuildMember[]): UntrustedText {
  const lines = members.slice(0, NAMES_MAX).map((m) => {
    const display = oneLine(m.displayName ?? m.user?.username ?? "", 64) || "(no name)";
    const username = oneLine(m.user?.username ?? "", 40);
    return `<@${m.id}> = ${display} (${username})`;
  });
  const more = members.length - Math.min(members.length, NAMES_MAX);
  if (more > 0) lines.push(`(and ${more} more)`);
  return { source: "names", text: lines.join("\n") };
}
