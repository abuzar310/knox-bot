// The last check on what the AI brain says (design.md §3.4), in both modes, on top of today's checkReply. A link stays
// only when this turn really saw it: in a search result or citation, a fetched page, a tool's own data, or the asker's
// message. Masked links are written out, invites always go, and look-alike or known scam hosts never get through.
// Pure: tested without Discord or a model.
import type Anthropic from "@anthropic-ai/sdk";
import { escapeMarkdown } from "discord.js";
import { HELD_BACK } from "../assistant/chat.js";
import { INVITE } from "../automod-rules.js";
import { REPLY_MAX, checkReply } from "../ai-reply-guard.js";
import { extractHosts, findPhishingHost, isListedHost, lookalikeReason, normalizeHost } from "../safety/phish-list.js";
import { secretIn } from "./gate.js";
import { cut, oneLine } from "./sanitize.js";

type Env = Record<string, string | undefined>;

export const LINK_REMOVED = "(link removed: I couldn't verify it)";
export const SCAM_LINK_REMOVED = "(link removed: it looks like a scam)";
const INVITE_REMOVED = "[invite link removed]";
export const LINK_FOOTER = "-# AI answer · check links before you click";
export const MAX_SOURCES = 3;
/** the longest answer that is checked, far more than is ever posted; the rest is dropped */
export const ANSWER_MAX = 64_000;

export type Source = { url: string; title: string };

// ───────────────────────────────────────────────────────────── which links the turn saw

/** where an address starts: Discord links https:// right after a letter, a digit or the _ of italics too */
const SCHEME = String.raw`(?:https?|steam|discord|(?<![a-z0-9+.-])[a-z][a-z0-9+.-]{1,15}):\/\/`;
/** the rest of it, with one level of (brackets) as Wikipedia uses; quotes, spaces and angle brackets end it */
const URL_BODY = String.raw`(?:[^\s()<>"'\x60\[\]]|\([^\s()<>]*\)|\[[^\s\[\]<>]*\])+`;
const ANY_URL = new RegExp(SCHEME + URL_BODY, "gi");

/** without the characters of `set` at the end; a loop, because /[…]+$/ takes quadratic time on a long run of them */
function trimEnd(text: string, set: string): string {
  let end = text.length;
  while (end > 0 && set.includes(text[end - 1]!)) end--;
  return text.slice(0, end);
}

/** punctuation that ends the sentence, not the address */
const trimUrl = (raw: string): string => trimEnd(raw, ".,;:!?*_~|…'\"");

/** the same page written slightly differently has the same key: scheme, www., the fragment and a last slash don't count */
export function urlKey(raw: string): string | null {
  const text = trimUrl(raw.trim());
  try {
    const url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`);
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
    // a login in the address hides where it leads: "https://discord.com@evil.example"
    if (url.username || url.password || !url.hostname) return null;
    const host = url.hostname.toLowerCase().replace(/^www\./, "").replace(/\.$/, "");
    const port = url.port ? `:${url.port}` : "";
    return `${host}${port}${trimEnd(url.pathname, "/")}${url.search}`;
  } catch {
    return null;
  }
}

/** every web address in a text that is trusted to name them (the asker's words, a tool's code-built data) */
export function collectUrls(text: string): string[] {
  return [...String(text ?? "").matchAll(ANY_URL)].map((m) => trimUrl(m[0])).filter((url) => /^https?:/i.test(url));
}

/** adds the addresses to a turn's set of seen links */
export function rememberUrls(seen: Set<string>, ...urls: string[]): void {
  for (const url of urls) {
    const key = urlKey(url);
    if (key) seen.add(key);
  }
}

/** AI_LINK_ALLOWLIST: domains an answer may link although the turn didn't see the page; empty by default */
export function linkAllowlist(env: Env = process.env): string[] {
  return (env.AI_LINK_ALLOWLIST ?? "")
    .split(/[\s,;]+/)
    .map((entry) => normalizeHost(entry.replace(/^[a-z]+:\/\//i, "").replace(/\/.*$/, "")))
    .filter((host) => /^[a-z0-9.-]+\.[a-z]{2,}$/.test(host));
}

function hostOf(url: string): string {
  try {
    return normalizeHost(new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(url) ? url : `https://${url}`).hostname);
  } catch {
    return "";
  }
}

const badHost = (host: string): boolean => host !== "" && (isListedHost(host) || lookalikeReason(host) !== null);

const hasScamHost = (text: string): boolean => findPhishingHost(text) !== null;

/** an address on the reader's own computer, as code answers use: it leads nowhere else */
const isLocal = (host: string): boolean => host === "localhost" || host === "127.0.0.1" || host === "0.0.0.0";

// ───────────────────────────────────────────────────────────── invites

/** the invite rule of automod with the address in front, the test clients, the redirect hosts that only serve invites, and the pages of server lists that lead straight into one server */
const INVITES = new RegExp(
  String.raw`(?:https?:\/\/)?(?:(?<![a-z0-9-])[a-z0-9-]{1,63}\.){0,5}(?:${INVITE.source}|discord\.com\/invite\/[a-z0-9-]+|(?:dsc\.gg|invite\.gg|discord\.(?:io|li|ly|me|link)|(?:discord|discordbotlist)\.com\/servers|disboard\.org\/(?:[a-z-]{1,10}\/)?server(?:\/join)?)\/[a-z0-9-]+)[^\s)>\]]*`,
  "gi",
);
const INVITE_TEST = new RegExp(INVITES.source, "i");
/** characters nobody sees, which could split an invite so the rule misses it; the joiners emoji and Hindi need are put back unless they hide one */
const UNSEEN = /[\u00AD\u034F\u061C\u115F\u1160\u17B4\u17B5\u180B-\u180F\u200B-\u200F\u202A-\u202E\u2060-\u206F\u3164\uFE00-\uFE0E\uFEFF\uFFA0]/g;
const ALWAYS_UNSEEN = /[\u00AD\u061C\u180E\u200B\u200E\u200F\u202A-\u202E\u2060-\u2064\u2066-\u206F\u3164\uFEFF\uFFA0\u{E0000}-\u{E007F}]/gu;

// ───────────────────────────────────────────────────────────── the check

/** [text](address), also with <address> and a "title"; the text may hold one pair of brackets of its own */
const MASKED = new RegExp(String.raw`!?\[((?:[^\[\]\n]|\[[^\[\]\n]*\]){0,300})\]\(\s*<?([a-z][a-z0-9+.-]{1,15}:\/\/(?:[^\s()]|\([^\s()]*\))+?)>?(?:\s+["'][^"'\n]*["'])?\s*\)`, "gi");
/** a link's address up to its first space or bracket, with \x for x as markdown reads it */
const MASKED_TARGET = /\]\(\s*<?(?:\\\S|[^\s\\)])*/g;
const TARGET_START = /^\]\(\s*<?[a-z][a-z0-9+.-]{1,15}:\/\//i;
/** the "](" of a masked link that is still there after all of the above */
const MASKED_LEFT = /\]\((?=\s*<?[a-z][a-z0-9+.-]{1,15}:\/\/)/gi;
/** an address typed without https://, which people copy all the same: www.…, or a common ending followed by a path */
const BARE_LINK =
  /(?<![\p{L}\p{N}_@./:\\-])(?:www\.(?:[a-z0-9-]+\.)+[a-z]{2,24}(?:\/[^\s<>()"'\x60]*)?|(?:[a-z0-9-]+\.)+(?:com|net|org|gg|io|xyz|ru|info|site|online|shop|store|top|link|app|dev|me|co|in|live|club|gift|cc|tk|ml|ga|cf|gq|ly|to|tv|us|uk|eu|de|fr|pw|icu|win|vip|fun|pro|biz|example)\/[^\s<>()"'\x60]+)/giu;

/** closing marks and punctuation after an address, which lead nowhere */
const CLOSERS = ".,;:!?)]}\"'`*_~|>/…";
/** how far past an address we look; a longer unbroken tail is cut off */
const TAIL_MAX = 500;
/** what Discord still counts as part of a link, from lastIndex on */
const LINKED = /[^\s<]*/y;
const LINKED_NEAR = new RegExp(String.raw`[^\s<]{0,${TAIL_MAX}}`, "y");

/**
 * Discord links an address up to the next space or "<", past the quote or bracket that ends it for us. What that adds
 * to `url`, a link that may stay: "login" when it turns the host we judged into a login before an @, "elsewhere" when
 * it leads to another page or host, null when it is only punctuation or code.
 */
function tailOf(url: string, tail: string): "login" | "elsewhere" | null {
  const rest = trimEnd(tail, CLOSERS);
  // an address without a path yet: what follows still belongs to its host
  const hostGoesOn = /^[a-z][a-z0-9+.-]*:[\\/]*[^\\/?#]*$/i.test(url) ? /^[^\\/?#]*/.exec(rest)![0] : "";
  if (hostGoesOn.includes("@")) return "login";
  if (tail.length >= TAIL_MAX) return "elsewhere";
  // only a name that ends like a domain can be opened: https://x.example").json() can't
  if (hostGoesOn) return /\.[a-z0-9-]+$/.test(hostOf(url + hostGoesOn)) ? "elsewhere" : null;
  return !isLocal(hostOf(url)) && /[\\/?#&%]/.test(rest) ? "elsewhere" : null;
}

function matchAt(pattern: RegExp, text: string, at: number): string {
  pattern.lastIndex = at;
  return pattern.exec(text)?.[0] ?? "";
}

type Verdict = { keep: true } | { keep: false; instead: string };

/** every address in the text judged as Discord would link it; `onHidden` hears of one that would lead past the part we know */
function judgeUrls(text: string, judge: (url: string) => Verdict, onHidden: () => void): string {
  const find = new RegExp(ANY_URL.source, "gi");
  let out = "";
  let at = 0;
  for (let match = find.exec(text); match; match = find.exec(text)) {
    const body = match[0];
    const url = trimUrl(body);
    const start = match.index;
    const end = start + url.length;
    const wrapped = start > at && text[start - 1] === "<";
    const closed = wrapped && text[start + body.length] === ">";
    const verdict = judge(url);
    if (!verdict.keep) {
      // what followed the address (a full stop, a closing *) stays
      out += `${text.slice(at, wrapped ? start - 1 : start)}${verdict.instead}${body.slice(url.length)}`;
      at = start + body.length + (closed ? 1 : 0);
    } else if (closed && text[start - 2] !== "\\") {
      // <address> ends at the >
      out += text.slice(at, start + body.length + 1);
      at = start + body.length + 1;
    } else {
      const more = tailOf(url, matchAt(LINKED_NEAR, text, end));
      if (more) onHidden();
      if (more === "login") {
        const run = matchAt(LINKED, text, end);
        const linked = trimEnd(run, CLOSERS);
        out += `${text.slice(at, wrapped ? start - 1 : start)}${LINK_REMOVED}`;
        at = end + linked.length + (wrapped && run[linked.length] === ">" ? 1 : 0);
      } else {
        out += text.slice(at, end);
        at = end;
        // a space ends the link where the address we know ends
        if (more) out += " ";
      }
    }
    find.lastIndex = at;
  }
  return out + text.slice(at);
}

export type AnswerOptions = {
  /** urlKey() of every link the turn saw (rememberUrls) */
  seenUrls: ReadonlySet<string>;
  blockedWords: readonly string[];
  /** the name of a role id, so "<@&1>" reads as "@Gamer" (a role mention itself is always taken out) */
  roleName?: (id: string) => string | null | undefined;
  /** web sources shown under the answer: they count as links for the footer */
  sources?: readonly Source[];
  env?: Env;
};

/** held: why the whole answer was replaced; changed: what was taken out, for the log */
export type CheckedAnswer = { text: string; held: string | null; changed: string[] };

/** the answer as it may be posted, up to ANSWER_MAX characters: splitting it into messages is the streamer's job */
export function checkAnswer(raw: string, options: AnswerOptions): CheckedAnswer {
  const changed = new Set<string>();
  const allowed = linkAllowlist(options.env);
  const held = (reason: string): CheckedAnswer => ({ text: HELD_BACK, held: reason, changed: [...changed] });

  const whole = String(raw ?? "").replace(ALWAYS_UNSEEN, "").trim();
  let text = cut(whole, ANSWER_MAX);
  if (text !== whole) changed.add("length");
  if (!text) return { text: "", held: null, changed: [] };
  // an invite (or a scam host) split by the remaining unseen characters: show the text without them, then judge that
  const plain = text.replace(UNSEEN, "");
  if (plain !== text && (count(plain, INVITES) > count(text, INVITES) || hasScamHost(plain))) text = plain;

  // the verdict on one address: itself, or what stands in its place
  const judge = (url: string): Verdict => {
    if (INVITE_TEST.test(url)) {
      changed.add("invite link");
      return { keep: false, instead: INVITE_REMOVED };
    }
    const host = hostOf(url);
    if (badHost(host)) {
      changed.add("scam link");
      return { keep: false, instead: SCAM_LINK_REMOVED };
    }
    if (isLocal(host)) return { keep: true };
    const key = urlKey(url);
    if (key && (options.seenUrls.has(key) || allowed.some((domain) => host === domain || host.endsWith(`.${domain}`)))) return { keep: true };
    changed.add("unseen link");
    return { keep: false, instead: LINK_REMOVED };
  };

  // "https:/\/x.example" and "https:x.example" in a masked link still lead there: write them the usual way
  text = text.replace(MASKED_TARGET, (target) => {
    const plainTarget = target.replace(/\\([^0-9A-Za-z\s])/g, "$1").replace(/^(\]\(\s*<?https?):[\\/]*(?=[^\\/])/i, "$1://");
    return TARGET_START.test(plainTarget) ? plainTarget : target;
  });
  text = text.replace(/<(https?):[\\/]+/gi, "<$1://");

  // [text](address) shows a name in place of where it leads: write the address out
  for (let pass = 0; pass < 3; pass++) {
    const next = text.replace(MASKED, (_all, shown: string, url: string) => {
      const verdict = judge(url);
      const name = shown.trim();
      changed.add("masked link");
      if (!verdict.keep) return name && urlKey(name) !== urlKey(url) ? `${name} ${verdict.instead}` : verdict.instead;
      return !name || urlKey(name) === urlKey(url) ? `<${url}>` : `${name} (<${url}>)`;
    });
    if (next === text) break;
    text = next;
  }
  // one written in a way MASKED doesn't read (a line break in its text) is no masked link any more
  const beforeLeft = text;
  text = text.replace(MASKED_LEFT, "] (");
  if (text !== beforeLeft) changed.add("masked link");

  text = judgeUrls(text, judge, () => void changed.add("unseen link"));

  const beforeInvites = text;
  text = text.replace(new RegExp(`<?${INVITES.source}>?`, "gi"), INVITE_REMOVED);
  if (text !== beforeInvites) changed.add("invite link");

  text = text.replace(BARE_LINK, (body: string) => {
    const url = trimUrl(body);
    const verdict = judge(url);
    return verdict.keep ? body : `${verdict.instead}${body.slice(url.length)}`;
  });
  // a scam host named without https:// or a path is still something people type
  for (const { host } of extractHosts(text)) {
    if (!isListedHost(host)) continue;
    changed.add("scam link");
    text = text.replace(new RegExp(String.raw`(?:www\.)?${host.replace(/[.*+?^$()|[\]\\{}]/g, "\\$&")}[^\s)>\]]*`, "gi"), SCAM_LINK_REMOVED);
  }

  text = text.replace(/<@&(\d{17,20})>/g, (_all, id: string) => {
    const name = options.roleName?.(id);
    return name ? `@${escapeMarkdown(oneLine(name, 60)).replace(/^@+/, "")}` : "@role";
  });

  const secret = secretIn(text);
  if (secret && secret !== "long encoded blob") return held("secret");

  // today's rules last, piece by piece: checkReply cuts at one message's length, and an answer may need more than one
  const verdict = checkReply(text, { hasScamLink: hasScamHost, blockedWords: options.blockedWords });
  if (!verdict.ok) return held(verdict.reason);
  text = pieces(text)
    .map((piece) => {
      if (!piece.trim()) return piece;
      const checked = checkReply(piece, { hasScamLink: () => false });
      if (!checked.ok) return piece;
      for (const what of checked.changed) changed.add(what);
      const lead = piece.slice(0, piece.length - piece.trimStart().length);
      const trail = piece.slice(piece.trimEnd().length);
      return `${lead}${checked.text}${trail}`;
    })
    .join("")
    .trim();

  // "Source: (link removed…)" on a line of its own tells nobody anything
  text = text.replace(/^[^\w\n]*sources?\b[^\w\n]*\(link removed[^)\n]*\)\W*$/gim, "").trim();

  if (text && (hasLink(text) || options.sources?.length)) text = `${text}\n${LINK_FOOTER}`;
  return { text, held: null, changed: [...changed] };
}

function count(text: string, pattern: RegExp): number {
  return [...text.matchAll(pattern)].length;
}

/** a message or a channel on Discord, as ZARU links its own posts and polls */
const INSIDE_DISCORD = /^https:\/\/(?:(?:ptb|canary)\.)?discord\.com\/channels\//i;

/** whether the text still holds a web address that leads out of Discord */
function hasLink(text: string): boolean {
  if (collectUrls(text).some((url) => !isLocal(hostOf(url)) && !INSIDE_DISCORD.test(url))) return true;
  return count(text, BARE_LINK) > 0;
}

/** the text in pieces checkReply won't cut, split after a space or a line end so nothing it looks for is torn apart */
function pieces(text: string): string[] {
  const out: string[] = [];
  let rest = text;
  while (rest.length > REPLY_MAX) {
    const window = rest.slice(0, REPLY_MAX);
    const at = Math.max(window.lastIndexOf("\n"), window.lastIndexOf(" "));
    const cut = at > 0 ? at + 1 : REPLY_MAX;
    out.push(rest.slice(0, cut));
    rest = rest.slice(cut);
  }
  out.push(rest);
  return out;
}

// ───────────────────────────────────────────────────────────── sources

/** the web pages Claude cited, once each, at most three; an invite or a scam host is never a source */
export function citedSources(content: readonly Anthropic.Beta.BetaContentBlock[], fetched: readonly Source[] = []): Source[] {
  const out: Source[] = [];
  const seen = new Set<string>();
  const add = (url: string, title: string | null | undefined) => {
    const key = urlKey(url);
    if (!key || seen.has(key) || !/^https?:\/\//i.test(url) || INVITE_TEST.test(url) || badHost(hostOf(url)) || out.length >= MAX_SOURCES) return;
    seen.add(key);
    out.push({ url, title: oneLine(title ?? "", 100) || hostOf(url) });
  };
  for (const block of content) {
    if (block.type !== "text") continue;
    for (const citation of block.citations ?? []) {
      if (citation.type === "web_search_result_location") add(citation.url, citation.title);
      else if ("document_title" in citation && citation.document_title) {
        // a cited page that was fetched carries its title, not its address
        const page = fetched.find((f) => f.title === citation.document_title);
        if (page) add(page.url, page.title);
      }
    }
  }
  return out;
}
