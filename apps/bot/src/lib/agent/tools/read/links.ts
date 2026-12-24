// check_link (design.md §2.1): what ZARU's own lists say about a link. The page itself is never requested: the answer
// comes from the address alone, plus Discord's own invite lookup for a Discord invite.
import { domainToUnicode } from "node:url";
import { z } from "zod";
import { findPhishingHost, lookalikeReason, normalizeHost, type PhishHit } from "../../../safety/phish-list.js";
import { aiReadSlot } from "../../batch.js";
import { ToolRefusal } from "../../errors.js";
import { p, readTool, toolSchema } from "../../registry.js";
import { discordCode } from "../../resolve.js";
import { defangUrls, quoted } from "../../sanitize.js";
import type { AnyAgentTool, JsonObject, ToolContext, ToolOutcome } from "../../types.js";
import { BOTH_MODES, flat, found, lean, timeOf } from "./common.js";

/** services that only pass a visitor on: the address says nothing about where they end up */
const SHORTENERS: ReadonlySet<string> = new Set([
  "bit.ly", "bitly.com", "j.mp", "tinyurl.com", "t.co", "goo.gl", "is.gd", "v.gd", "ow.ly", "buff.ly", "rebrand.ly", "cutt.ly", "shorturl.at", "shorturl.gg", "rb.gy", "t.ly", "tiny.cc", "s.id", "adf.ly", "shorte.st",
  "ouo.io", "bl.ink", "short.io", "soo.gd", "clck.ru", "vk.cc", "u.to", "lnkd.in", "trib.al", "qrco.de", "dsc.gg", "dis.gd", "invite.gg", "discord.me",
]);
/** links whose whole point is to note down who opened them */
const TRACKERS: ReadonlySet<string> = new Set(["grabify.link", "iplogger.org", "iplogger.com", "iplogger.ru", "2no.co", "yip.su", "blasze.com", "ps3cfw.com", "maper.info"]);
const INVITE_URL = /^(?:www\.)?(?:discord\.gg|(?:(?:ptb|canary)\.)?discord(?:app)?\.com\/invite)\/(?:invite\/)?([\w-]{2,50})(?:[/?#].*)?$/i;
const INVITE_CODE = /^[A-Za-z0-9-]{2,50}$/;

/** defanged links are how people (and ZARU's own context) write a link that can't be clicked; this undoes it for the check only */
export function refang(text: string): string {
  return text
    .replace(/[[({<]\s*(?:\.|dot|punkt)\s*[\])}>]/gi, ".")
    .replace(/[[({]\s*:\s*[\])}]/g, ":")
    .replace(/[[({]\s*(\/{1,2})\s*[\])}]/g, "$1")
    .replace(/(?<![a-z0-9])h(?:xx|\*\*|tt)p(s?)(?=\s*:)/gi, "http$1")
    .replace(/[。｡．]/g, ".");
}

type Link = { url: URL; host: string };

const NOT_A_LINK = "That doesn't look like a link or an invite code.";
/** an address with something behind it: a link inside that is where it passes a visitor on to, not the start of the word */
const PASSES_ON = /^[^\p{L}\p{N}]*(?:[\p{L}\p{N}_-]+\.)+[\p{L}\p{N}-]{2,}[/?#]/u;
const IPV4 = /^\d{1,3}(?:\.\d{1,3}){3}(?![\d.])/;
/** what a real host looks like once it is parsed; anything else is a word with signs around it */
const HOST = /^(?:[a-z0-9_-]+\.)+[a-z0-9-]+$|^\[/;

/** the text as Discord shows it: no invisible characters, and of a masked link the address it opens */
function readable(input: string): string {
  return refang(input.replace(/\p{Cf}/gu, "")).replace(/\[[^\]]*\]\(\s*<?([^\s<>)]+)[^)]*\)/g, " $1 ");
}

/**
 * The links in a text, those with http(s):// first: they may sit in a sentence, in Markdown, or right behind an emoji
 * or a word. `other` says that a link of another kind is there
 */
function linksIn(text: string): { links: Link[]; other: boolean } {
  const typed: Link[] = [];
  const bare: Link[] = [];
  let other = false;
  for (const word of text.split(/[\s<>"`|]+/)) {
    const at = word.search(/https?:\/\//i);
    const from = at > 0 && !PASSES_ON.test(word.slice(0, at)) ? word.slice(at) : word;
    const link = from.replace(/^[^\p{L}\p{N}]+/u, "").replace(/(?<!\/\/\[[\da-f:.]*)[^\p{L}\p{M}\p{N}/=&%#+-]+$/iu, "");
    const scheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(link)?.[1]?.toLowerCase();
    if (scheme && scheme !== "http" && scheme !== "https") {
      other = true;
      continue;
    }
    // "3.50" is no address, "203.0.113.7" is
    if (!scheme && !(/[\p{L}\p{N}-]\.[\p{L}\p{N}-]{2,}/u.test(link) && /\p{L}/u.test(link)) && !IPV4.test(link)) continue;
    try {
      const url = new URL(scheme ? link : `https://${link}`);
      const host = normalizeHost(url.hostname);
      if (HOST.test(host)) (scheme ? typed : bare).push({ url, host });
    } catch {
      // not an address after all
    }
  }
  return { links: [...typed, ...bare], other };
}

/** the address with its %-codes read, so that a link inside it shows */
function decoded(url: URL): string {
  try {
    return decodeURIComponent(url.href);
  } catch {
    return url.href;
  }
}

const isOn = (host: string, list: ReadonlySet<string>) => {
  const labels = host.split(".");
  return labels.some((_, i) => i < labels.length - 1 && list.has(labels.slice(i).join(".")));
};

/** letters of other alphabets that look like Latin ones, as far as fake brand names use them */
const TWINS: Record<string, string> = {
  а: "a", ɑ: "a", α: "a", ь: "b", с: "c", ϲ: "c", ԁ: "d", ɗ: "d", đ: "d", е: "e", ε: "e", ҽ: "e", ɡ: "g", һ: "h", і: "i", ı: "i", ι: "i", ɩ: "i", ӏ: "l", ł: "l", м: "m", п: "n", ո: "n", о: "o", ο: "o", օ: "o", р: "p", ρ: "p", ԛ: "q", г: "r", ɾ: "r", ѕ: "s", ꜱ: "s", т: "t", τ: "t", υ: "u", ս: "u", ν: "v", ѵ: "v", ԝ: "w", х: "x", у: "y", ү: "y", ᴢ: "z",
};
const BRANDS = /discord|nitro|steam|roblox|paypal|google|youtube|instagram|whatsapp|telegram|epicgames|minecraft|twitch/;

/** a host written with letters of another alphabet that reads like a known name, or null */
function foreignLetters(host: string): { reads: boolean } | null {
  if (!/(?:^|\.)xn--/.test(host)) return null;
  const shown = domainToUnicode(host).normalize("NFKD").replace(/\p{M}/gu, "");
  const latin = [...shown].map((ch) => TWINS[ch] ?? ch).join("");
  return { reads: BRANDS.test(latin.replace(/[-.]/g, "")) || lookalikeReason(latin) !== null };
}

async function inviteVerdict(ctx: ToolContext, code: string): Promise<ToolOutcome> {
  await aiReadSlot(ctx.signal);
  let invite: Awaited<ReturnType<ToolContext["client"]["fetchInvite"]>>;
  try {
    invite = await ctx.client.fetchInvite(code);
  } catch (err) {
    const unknown = discordCode(err) === 10006;
    return found({
      summary: unknown ? "That Discord invite doesn't lead anywhere: it has expired, was deleted or never existed." : "It is a Discord invite, but Discord didn't tell me where it leads right now.",
      data: { verdict: "invite", works: unknown ? false : null },
      open: true,
    });
  }
  const target = invite.guild;
  const here = target?.id === ctx.guild.id;
  const members = invite.memberCount ?? null;
  return found({
    summary: here
      ? "That is an invite to this server."
      : `That is a Discord invite that works${target ? " and leads to another server; its name and size are in the untrusted part" : " and leads to a group chat"}. A real invite can still lead to a scam server: never scan a QR code or enter a password there.`,
    data: lean({ verdict: "invite", works: true, leadsHere: here, serverMade: target ? timeOf(target.createdTimestamp) : undefined, verifiedOrPartnered: target ? target.verified || target.partnered : undefined, expires: timeOf(invite.expiresTimestamp) }),
    untrusted: target && !here ? [{ source: "other", text: `the invite leads to the server ${quoted(flat(target.name, 100))}${members === null ? "" : ` with about ${members} members`}` }] : [],
    open: true,
  });
}

const checkLink = readTool<{ url: string }>({
  name: "check_link",
  group: "lookup",
  description:
    'Check whether a link looks safe without opening it: ZARU\'s phishing list, look-alike domains (fake Discord, Nitro or Steam sites), link shorteners, and for a Discord invite, which server it leads to. Use it when someone asks "is this link safe?" or "is this a scam?". It never visits the page, so it can\'t tell what a shortened or unknown link finally shows.',
  inputSchema: toolSchema({ url: p.str("A link or a Discord invite code; defanged links like evil[.]example are fine") }),
  input: z.object({ url: z.string().max(2_000) }).strict(),
  modes: BOTH_MODES,
  minRank: "member",
  askerPerms: [],
  botPerms: [],
  status: () => "Checking the link…",
  async run(input, ctx) {
    const text = readable(input.url);
    const { links, other } = linksIn(text);
    // the list and the look-alike rules read every link, and each whole address: one that passes on to a bad site counts too
    let hit: PhishHit | null = null;
    let link: Link | undefined;
    for (const one of links) {
      hit = findPhishingHost(`https://${one.host}/`) ?? findPhishingHost(decoded(one.url));
      if (!hit) continue;
      link = one;
      break;
    }
    hit ??= findPhishingHost(text);
    if (!hit) {
      link = links.find((one) => foreignLetters(one.host)?.reads) ?? links.find((one) => isOn(one.host, TRACKERS) || isOn(one.host, SHORTENERS)) ?? links[0];
      if (!link) {
        const code = text.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");
        if (!other && INVITE_CODE.test(code)) return inviteVerdict(ctx, code);
        throw new ToolRefusal("invalid", other ? "That isn't a web link (http or https), so I can't check it." : NOT_A_LINK);
      }
    }
    const url = link?.url;
    const host = link?.host ?? hit!.host;
    const foreign = foreignLetters(host);
    const notes: string[] = [];
    if (new Set(links.map((one) => one.host)).size > 1) notes.push(hit ? "there are more links in that text; this is the bad one" : "there are more links in that text: none is on the lists, and the rest of this is only about the host named here");
    if (url?.username || url?.password) notes.push("the part before @ is not the site: it is there to mislead");
    if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host) || host.startsWith("[")) notes.push("it uses a bare number address instead of a name");
    if (foreign && !foreign.reads) notes.push("the name uses letters of another alphabet");
    if (url?.protocol === "http:") notes.push("it is not encrypted (http)");
    const verdict = (kind: string, summary: string, extra: JsonObject = {}): ToolOutcome =>
      found({ summary, data: { verdict: kind, host: defangUrls(host), ...extra, ...(notes.length ? { notes } : {}) }, open: true });

    if (hit?.reason === "listed") {
      return verdict("known_scam", `Don't open it: ${defangUrls(hit.host)} is on ZARU's list of scam sites.`, { listedHost: defangUrls(hit.host) });
    }
    if (hit) {
      const why = lookalikeReason(hit.host) ?? "looks like a well-known site";
      // this one imitates an offer, not a site
      if (why === "fake Nitro offer") return verdict("fake_offer", `Don't open it: ${defangUrls(hit.host)} pretends to give away Nitro, which is a scam.`, { reason: why });
      return verdict("look_alike", `Don't open it: ${defangUrls(hit.host)} ${why}, but it isn't the real site.`, { reason: why });
    }
    if (foreign?.reads) return verdict("look_alike", "Don't open it: the name is written with letters of another alphabet so that it looks like a well-known site.", { reason: "look-alike letters" });

    const invite = INVITE_URL.exec(`${host}${url?.pathname ?? ""}`);
    if (invite) return inviteVerdict(ctx, invite[1]!);
    if (isOn(host, TRACKERS)) return verdict("shortener", "That link notes down the address and device of whoever opens it before it passes them on, and I can't see where it goes. Better not open it.", { tracker: true });
    if (isOn(host, SHORTENERS)) return verdict("shortener", "That is a link shortener: I can't see where it goes. Ask whoever posted it for the full link.");
    return verdict("no_known_problem", "Nothing on ZARU's lists about that site, which doesn't make it safe. Be careful with anything that asks for a password, a QR scan or a download.");
  },
});

export const LINK_READS: readonly AnyAgentTool[] = [checkLink];
