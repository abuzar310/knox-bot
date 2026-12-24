// A line of ZARU's as pieces a page can draw: mentions as names, times, links into this server. Everything else is plain
// text, also what looks like HTML or a link. Pure, so `node --test` runs it.
import type { LookNames } from "@knox/config";

export type TextPiece =
  | { kind: "text"; text: string; strong?: true }
  | { kind: "name"; text: string }
  | { kind: "time"; iso: string }
  | { kind: "link"; text: string; href: string };

export type TextContext = {
  guildId: string;
  names: LookNames;
  /** what stands for a channel without a name: its id, that they can't open it, or only that it is one */
  channels: "id" | "closed" | "unnamed";
};

export const CLOSED_CHANNEL = "a channel you can't open or that is gone";
const LINE_MAX = 4_000;
/** controls, and the marks that turn the direction of text around or can't be seen */
const UNSEEN = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F\u00AD\u061C\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/g;

const TOKEN = /<(@&|@!?|#)(\d{17,20})>|<t:(-?\d{1,13})(?::[tTdDfFR])?>|<a?:(\w{1,32}):\d{17,20}>|(https:\/\/discord\.com\/channels\/(\d{17,20})\/\d{17,20}(?:\/\d{17,20})?)(?![\w/.@:-])|(\*\*)|\\([\\*_~`|>#[\]()<:@-])/g;

export function cleanLine(text: string, max = LINE_MAX): string {
  const clean = text.replace(UNSEEN, "");
  return clean.length > max ? `${clean.slice(0, max).replace(/[\uD800-\uDBFF]$/, "")}…` : clean;
}

function nameOf(kind: string, id: string, { names, channels }: TextContext): string {
  const known = Object.hasOwn(names, id) ? names[id]! : null;
  if (kind === "#") {
    if (known?.kind === "channel") return `#${cleanLine(known.name, 100)}`;
    return channels === "id" ? `#${id}` : channels === "closed" ? CLOSED_CHANNEL : "a channel";
  }
  if (kind === "@&") return known?.kind === "role" ? `@${cleanLine(known.name, 100)}` : `role ${id}`;
  return known?.kind === "person" ? `@${cleanLine(known.name, 100)}` : `@${id}`;
}

/** a mention on its own, as in a filter */
export const channelLabel = (id: string, context: TextContext): string => nameOf("#", id, context);
export const personLabel = (id: string, context: TextContext): string => nameOf("@", id, context);

export function cutText(line: string, context: TextContext): TextPiece[] {
  const text = cleanLine(line);
  const pieces: TextPiece[] = [];
  let strong = false;
  let plain = "";
  const flush = () => {
    if (plain) pieces.push({ kind: "text", text: plain, ...(strong ? { strong: true as const } : {}) });
    plain = "";
  };
  const put = (piece: TextPiece) => {
    flush();
    pieces.push(piece);
  };
  let at = 0;
  for (const match of text.matchAll(TOKEN)) {
    plain += text.slice(at, match.index);
    at = match.index + match[0].length;
    const [whole, kind, id, seconds, emoji, href, linkGuild, stars, escaped] = match;
    if (kind) put({ kind: "name", text: nameOf(kind, id!, context) });
    else if (seconds) {
      const date = new Date(Number(seconds) * 1000);
      if (Number.isNaN(date.getTime())) plain += whole;
      else put({ kind: "time", iso: date.toISOString() });
    } else if (emoji) plain += `:${emoji}:`;
    else if (href) {
      if (linkGuild === context.guildId) put({ kind: "link", text: "a message or channel here", href });
      else plain += whole;
    } else if (stars) {
      flush();
      strong = !strong;
    } else plain += escaped ?? whole;
  }
  plain += text.slice(at);
  flush();
  return pieces;
}

/** the same line where only text fits, like an option of a menu */
export const plainText = (line: string, context: TextContext): string => cutText(line, context).map((piece) => (piece.kind === "time" ? `${piece.iso.slice(0, 16).replace("T", " ")} UTC` : piece.text)).join("");

/** a link of the bot's, only when it leads into this server */
export const ownLink = (href: string | undefined, guildId: string): string | undefined => (href && new RegExp(`^https://discord\\.com/channels/${guildId}/\\d{17,20}(?:/\\d{17,20})?$`).test(href) ? href : undefined);
