// check_link (design.md §2.1): what ZARU's own lists say about a link. The page itself is never requested: the answer
// comes from the address alone, plus Discord's own invite lookup for a Discord invite.
import { domainToUnicode } from "node:url";
import { z } from "zod";
import { findPhishingHost, lookalikeReason, normalizeHost } from "../../../safety/phish-list.js";
import { aiReadSlot } from "../../batch.js";
import { ToolRefusal } from "../../errors.js";
import { p, readTool, toolSchema } from "../../registry.js";
import { discordCode } from "../../resolve.js";
import { defangUrls, quoted } from "../../sanitize.js";
import type { AnyAgentTool, JsonObject, ToolContext, ToolOutcome } from "../../types.js";
import { BOTH_MODES, flat, found, iso, lean } from "./common.js";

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
    .replace(/\bh(?:xx|\*\*|tt)p(s?)(?=\s*:)/gi, "http$1")
    .replace(/[。｡．]/g, ".");
}

type Parsed = { kind: "code"; code: string } | { kind: "link"; host: string; url: URL; typedHost: string };

function parse(input: string): Parsed {
  const text = refang(input).trim().replace(/^[<("'`]+|[>)"'`,;]+$/g, "");
  // the link may sit in a sentence: the first word that looks like one counts
  const word = text.split(/\s+/).find((part) => /:\/\//.test(part) || /[\p{L}\p{N}-]\.[\p{L}\p{N}-]{2,}/u.test(part));
  if (!word) {
    if (INVITE_CODE.test(text)) return { kind: "code", code: text };
    throw new ToolRefusal("invalid", "That doesn't look like a link or an invite code.");
  }
  const trimmed = word.replace(/^[<("'`]+|[>)"'`,;.]+$/g, "");
  const scheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(trimmed)?.[1]?.toLowerCase();
  if (scheme && scheme !== "http" && scheme !== "https") throw new ToolRefusal("invalid", "That isn't a web link (http or https), so I can't check it.");
  try {
    const url = new URL(scheme ? trimmed : `https://${trimmed}`);
    if (!url.hostname) throw new Error("no host");
    return { kind: "link", url, host: normalizeHost(url.hostname), typedHost: trimmed };
  } catch {
    throw new ToolRefusal("invalid", "That doesn't look like a link or an invite code.");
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
    data: lean({ verdict: "invite", works: true, leadsHere: here, serverMade: target ? iso(target.createdTimestamp) : undefined, verifiedOrPartnered: target ? target.verified || target.partnered : undefined, expires: iso(invite.expiresTimestamp) }),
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
    const parsed = parse(input.url);
    if (parsed.kind === "code") return inviteVerdict(ctx, parsed.code);
    const { url, host } = parsed;
    const foreign = foreignLetters(host);
    const whole = (() => {
      try {
        return decodeURIComponent(url.href);
      } catch {
        return url.href;
      }
    })();
    // the list and the look-alike rules read the whole address, so a link that passes on to a bad one counts too
    const hit = findPhishingHost(`https://${host}/`) ?? findPhishingHost(whole);
    const notes: string[] = [];
    if (url.username || url.password) notes.push("the part before @ is not the site: it is there to mislead");
    if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host) || host.startsWith("[")) notes.push("it uses a bare number address instead of a name");
    if (foreign && !foreign.reads) notes.push("the name uses letters of another alphabet");
    if (url.protocol === "http:") notes.push("it is not encrypted (http)");
    const verdict = (kind: string, summary: string, extra: JsonObject = {}): ToolOutcome =>
      found({ summary, data: { verdict: kind, host: defangUrls(host), ...extra, ...(notes.length ? { notes } : {}) }, open: true });

    if (hit?.reason === "listed") {
      return verdict("known_scam", `Don't open it: ${defangUrls(hit.host)} is on ZARU's list of scam sites.`, { listedHost: defangUrls(hit.host) });
    }
    if (hit) {
      const why = lookalikeReason(hit.host) ?? "looks like a well-known site";
      return verdict("look_alike", `Don't open it: ${defangUrls(hit.host)} ${why === "fake Nitro offer" ? "reads like a fake Nitro offer" : why}, but it isn't the real site.`, { reason: why });
    }
    if (foreign?.reads) return verdict("look_alike", "Don't open it: the name is written with letters of another alphabet so that it looks like a well-known site.", { reason: "look-alike letters" });

    const invite = INVITE_URL.exec(`${host}${url.pathname}`);
    if (invite) return inviteVerdict(ctx, invite[1]!);
    if (isOn(host, TRACKERS)) return verdict("shortener", "That link notes down the address and device of whoever opens it before it passes them on, and I can't see where it goes. Better not open it.", { tracker: true });
    if (isOn(host, SHORTENERS)) return verdict("shortener", "That is a link shortener: I can't see where it goes. Ask whoever posted it for the full link.");
    return verdict("no_known_problem", "Nothing on ZARU's lists about that site, which doesn't make it safe. Be careful with anything that asks for a password, a QR scan or a download.");
  },
});

export const LINK_READS: readonly AnyAgentTool[] = [checkLink];
