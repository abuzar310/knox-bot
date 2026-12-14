import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export type BrowserCookie = {
  domain?: string;
  path?: string;
  secure?: boolean;
  expirationDate?: number;
  name: string;
  value: string;
};

export type YoutubeAuth = {
  header?: string;
  cookiesFile?: string;
};

function asCookieList(raw: string): BrowserCookie[] | null {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("[")) return null;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (!Array.isArray(parsed)) return null;
    return parsed.filter(
      (item): item is BrowserCookie =>
        Boolean(item) &&
        typeof item === "object" &&
        typeof (item as BrowserCookie).name === "string" &&
        typeof (item as BrowserCookie).value === "string",
    );
  } catch {
    return null;
  }
}

/** exports often omit expiry; 0 makes yt-dlp drop the cookie as already expired */
export function cookieExpiry(expirationDate?: number) {
  if (expirationDate && expirationDate > 1_000_000_000_000) return Math.floor(expirationDate / 1000);
  if (expirationDate && expirationDate > 1_000_000_000) return Math.floor(expirationDate);
  return Math.floor(Date.now() / 1000) + 60 * 60 * 24 * 365;
}

/** a plain "Cookie:" header ("a=1; b=2", as copied from the browser) as cookies for youtube.com */
export function cookiesFromHeader(raw: string): BrowserCookie[] {
  const text = raw.trim().replace(/^cookie:\s*/i, "");
  const list: BrowserCookie[] = [];
  for (const part of text.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const name = part.slice(0, eq).trim();
    const value = part.slice(eq + 1).trim();
    if (!name || /\s/.test(name)) continue;
    list.push({ name, value, domain: ".youtube.com", path: "/", secure: true });
  }
  return list;
}

function writeCookiesFile(text: string) {
  const cookiesFile = path.join(os.tmpdir(), "knox-youtube-cookies.txt");
  fs.writeFileSync(cookiesFile, text);
  try {
    fs.chmodSync(cookiesFile, 0o600);
  } catch {
    /* Windows */
  }
  return cookiesFile;
}

export function loadYoutubeAuth(): YoutubeAuth {
  const raw = process.env.YOUTUBE_COOKIES_JSON ?? process.env.YOUTUBE_COOKIE;
  if (!raw?.trim()) return {};

  // yt-dlp only reads cookies from a file, so a plain cookie header becomes one too; it used to be returned as a
  // header nobody passed on, so YOUTUBE_COOKIE did nothing
  const list = asCookieList(raw) ?? cookiesFromHeader(raw);
  if (!list.length) return { header: raw };

  const header = list.map((cookie) => `${cookie.name}=${cookie.value}`).join("; ");
  const lines = ["# Netscape HTTP Cookie File"];
  for (const cookie of list) {
    const domain = cookie.domain?.startsWith(".")
      ? cookie.domain
      : `.${cookie.domain ?? "youtube.com"}`;
    lines.push(
      [
        domain,
        "TRUE",
        cookie.path || "/",
        cookie.secure ? "TRUE" : "FALSE",
        String(cookieExpiry(cookie.expirationDate)),
        cookie.name,
        cookie.value,
      ].join("\t"),
    );
  }
  return { header, cookiesFile: writeCookiesFile(`${lines.join("\n")}\n`) };
}
