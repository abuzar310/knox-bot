// Known phishing / scam domains, pooled from community-maintained lists and refreshed every six hours, plus a few
// look-alike rules (fake "discord"/"nitro"/"steam" hosts) that work even before the lists have loaded.
import { fetchText } from "../feeds/http.js";
import { logger } from "../../logger.js";

type Source = { url: string; pick: (json: unknown) => unknown; headers?: Record<string, string> };

const SOURCES: Source[] = [
  { url: "https://raw.githubusercontent.com/Discord-AntiScam/scam-links/main/list.json", pick: (json) => json },
  {
    url: "https://phish.sinking.yachts/v2/all",
    pick: (json) => json,
    headers: { "x-identity": "ZARU Discord bot (github.com/abuzar310/knox-bot)" },
  },
  { url: "https://raw.githubusercontent.com/nikolaischunk/discord-phishing-links/main/domain-list.json", pick: (json) => (json as { domains?: unknown }).domains },
];
const REFRESH_MS = 6 * 60 * 60_000;
const RETRY_MS = 10 * 60_000;

/** hosts that are allowed to look like Discord or Steam, because they are (or are well-known sites about them) */
const OFFICIAL = new Set([
  "discord.com",
  "discord.gg",
  "discord.gift",
  "discordapp.com",
  "discordapp.net",
  "discord.media",
  "discord.dev",
  "discord.new",
  "discord.co",
  "discordstatus.com",
  "discordmerch.com",
  "discord-activities.com",
  "discordsays.com",
  "dis.gd",
  // the libraries people use to build bots: posting their docs is everyday talk in a dev server
  "discord.js.org",
  "discordjs.guide",
  "discordjs.dev",
  "discord-api-types.dev",
  "discordpy.readthedocs.io",
  // Steam itself
  "steamcommunity.com",
  "steampowered.com",
  "steamgames.com",
  "steamstatic.com",
  "steamusercontent.com",
  "steamcontent.com",
  "s.team",
  "steam.tv",
  // the long-running Steam giveaway and trading sites
  "steamgifts.com",
  "steamtrades.com",
]);

let domains = new Set<string>();
let loadedAt = 0;
let attemptedAt = 0;
let loading: Promise<void> | null = null;

export function phishListSize() {
  return domains.size;
}

export function normalizeHost(host: string) {
  return host.trim().toLowerCase().replace(/^\*\./, "").replace(/^www\./, "").replace(/\.$/, "");
}

/** loads or refreshes the pooled list; never throws, a failed source is skipped */
export function refreshPhishList(force = false): Promise<void> {
  const now = Date.now();
  if (!force && now - loadedAt < REFRESH_MS) return Promise.resolve();
  if (!force && now - attemptedAt < RETRY_MS) return Promise.resolve();
  if (loading) return loading;
  attemptedAt = now;
  loading = (async () => {
    const next = new Set<string>();
    let sources = 0;
    for (const source of SOURCES) {
      try {
        const text = await fetchText(source.url, {
          timeoutMs: 20_000,
          maxBytes: 8_000_000,
          headers: { accept: "application/json", ...(source.headers ?? {}) },
        });
        const list = source.pick(JSON.parse(text));
        if (!Array.isArray(list)) continue;
        for (const entry of list) if (typeof entry === "string" && entry.includes(".")) next.add(normalizeHost(entry));
        sources++;
      } catch (err) {
        logger.debug({ err, url: source.url }, "phishing list source failed");
      }
    }
    if (sources > 0) {
      domains = next;
      loadedAt = Date.now();
      logger.info({ domains: next.size, sources }, "phishing list loaded");
    } else if (!loadedAt) {
      logger.warn("phishing list unavailable for now; only the look-alike rules apply");
    }
  })().finally(() => {
    loading = null;
  });
  return loading;
}

/** the longest a host name can be (RFC 1035) */
const HOST_MAX = 253;

/** a host's labels, from the end that names the site */
const labelsOf = (host: string): string[] => normalizeHost(host).slice(-HOST_MAX).split(".");

export type PhishHit = { host: string; reason: "listed" | "lookalike" };

/** the host and each parent domain are looked up, so a listed domain catches all its subdomains */
export function isListedHost(host: string, list: ReadonlySet<string> = domains): boolean {
  const labels = labelsOf(host);
  for (let i = 0; i <= labels.length - 2; i++) {
    if (list.has(labels.slice(i).join("."))) return true;
  }
  return false;
}

function isOfficial(host: string) {
  const labels = labelsOf(host);
  for (let i = 0; i <= labels.length - 2; i++) {
    if (OFFICIAL.has(labels.slice(i).join("."))) return true;
  }
  return false;
}

/** words a scam puts next to a brand name: free stuff, gifts, claims, logins */
const BAIT = /(free|g[il1]ft|pr[o0]m[o0]|a[il1]rdr[o0]p|m[o0]nth|steam|b[o0]{2}st|claim|n[il1]tr[o0]|g[il1]veaway|reward|ver[il1]f|l[o0]g[il1]n)/;

/**
 * Fake-brand hosts: "discord" spelled with look-alike letters, "discord" or "nitro" next to free/gift words, fake
 * Steam. Each label (the parts between dots) is read on its own, so "discord.js.org" is not read as one
 * "discordjsorg"; a dash inside a label is skipped, so "dis-cord" is still read as "discord".
 */
export function lookalikeReason(host: string): string | null {
  if (isOfficial(host)) return null;
  const labels = labelsOf(host).map((label) => label.replace(/-/g, ""));
  const flat = labels.join("");
  // a misspelt "discord" (dlscord, d1sc0rd) is never a real site
  if (labels.some((label) => [...label.matchAll(/d[il1]sc[o0]rd/g)].some((m) => m[0] !== "discord"))) return "looks like Discord";
  // spelt right, it is only a fake next to a bait word: discordjs.guide is a real site, discord-gift.ru is not
  if (labels.some((label) => label.includes("discord")) && BAIT.test(flat)) return "looks like Discord";
  if (/n[il1]tr[o0]/.test(flat) && /(free|g[il1]ft|pr[o0]m[o0]|a[il1]rdr[o0]p|m[o0]nth|steam|b[o0]{2}st|claim)/.test(flat)) return "fake Nitro offer";
  if (/ste[a4]m/.test(flat) && /(c[o0]mmun[il1]ty|p[o0]wered|g[il1]ft|trade|wallet|c[o0]nnect)/.test(flat)) return "looks like Steam";
  return null;
}

const LINK_RE = /(https?:\/\/)?((?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,24})(?=$|[\s/?#:,;!)>\]"'*_~`|])/gi;

/** an unbroken run longer than any host name keeps only its end, the part that would name the site */
const withinHostLength = (content: string): string =>
  content.replace(/(?<![a-z0-9.-])[a-z0-9.-]{254,}/gi, (run) => run.slice(-HOST_MAX).replace(/^[.-]+/, ""));

/** the hosts a message links to, once each; `explicit` hosts came with http(s):// at least once, bare ones were just typed */
export function extractHosts(content: string): Array<{ host: string; explicit: boolean }> {
  const found = new Map<string, boolean>();
  for (const match of withinHostLength(content).matchAll(LINK_RE)) {
    const host = normalizeHost(match[2] ?? "");
    if (host) found.set(host, Boolean(match[1]) || found.get(host) === true);
  }
  return [...found].map(([host, explicit]) => ({ host, explicit }));
}

/**
 * The first phishing host in a message. Listed domains count however they were typed; the look-alike rules only
 * apply to real links (with http/https), so prose like "see discord.txt" is never punished.
 */
export function findPhishingHost(content: string, list: ReadonlySet<string> = domains): PhishHit | null {
  for (const { host, explicit } of extractHosts(content)) {
    if (isListedHost(host, list)) return { host, reason: "listed" };
    if (explicit && lookalikeReason(host)) return { host, reason: "lookalike" };
  }
  return null;
}
