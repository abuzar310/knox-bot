// Pictures a plan uploads: a post's image, the server icon, a new emoji. Given a URL, discord.js downloads it from
// this PC and uploads what it got, so a link the model chose (or was talked into by the recent chat) could point
// at the owner's router or localhost and post what answers there. The message's own attachments and Discord's
// CDN go through as they are; any other link must be a public address, is downloaded here with a size cap, and
// goes up as bytes.
import { isPrivateAddressRefusal, isSafePublicUrl, publicOnlyDispatcher } from "../safe-url.js";

/** under Discord's 10 MB upload limit; small enough for a slow home connection */
export const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
/** Discord refuses emoji over 256 KB, so a bigger download is wasted */
export const MAX_EMOJI_BYTES = 256 * 1024;

const DISCORD_CDN = new Set(["cdn.discordapp.com", "media.discordapp.net"]);
const MAX_REDIRECTS = 3;
const TIMEOUT_MS = 10_000;
const NOT_PUBLIC = "that link isn't a public web address I may fetch";

const EXTENSION: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/avif": "avif",
};

/** a file on Discord's own CDN, over https on the normal port */
export function isDiscordCdnUrl(raw: string): boolean {
  try {
    const url = new URL(raw);
    return url.protocol === "https:" && DISCORD_CDN.has(url.hostname.toLowerCase()) && !url.port && !url.username && !url.password;
  } catch {
    return false;
  }
}

export type ImageFile = { attachment: string | Buffer; name: string };

/** what discord.js may upload: a trusted Discord link as it is, anything else as bytes downloaded (and checked) here */
export async function safeImage(raw: string, attachments: readonly string[], maxBytes = MAX_IMAGE_BYTES): Promise<ImageFile> {
  if (attachments.includes(raw) || isDiscordCdnUrl(raw)) return { attachment: raw, name: cdnName(raw) };
  const { bytes, type } = await downloadImage(raw, maxBytes);
  return { attachment: bytes, name: `image.${EXTENSION[type] ?? "png"}` };
}

function cdnName(raw: string): string {
  try {
    return decodeURIComponent(new URL(raw).pathname.split("/").pop() || "image.png");
  } catch {
    return "image.png";
  }
}

type Wanted = {
  maxBytes: number;
  accept: string;
  kind: "image" | "file";
  /** which addresses may be asked, the first one and every one it leads to */
  allowed(url: string): Promise<boolean> | boolean;
  /** throws when the answer is of another type */
  checkType?(type: string): void;
};

/** a file over the public web: every redirect hop is checked again, and the body stops at maxBytes */
async function download(raw: string, { maxBytes, accept, kind, allowed, checkType }: Wanted): Promise<{ bytes: Buffer; type: string }> {
  let current = raw;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    if (!(await allowed(current)) || !(await isSafePublicUrl(current))) throw new Error(NOT_PUBLIC);
    // fetch looks the name up again: the dispatcher checks the address it really dials, so a DNS answer that
    // changes after the check above (DNS rebinding) still can't reach this PC or the LAN
    const res = await fetch(current, { redirect: "manual", headers: { accept }, signal: AbortSignal.timeout(TIMEOUT_MS), dispatcher: publicOnlyDispatcher() } as RequestInit).catch((err: unknown) => {
      if (isPrivateAddressRefusal(err)) throw new Error(NOT_PUBLIC);
      return null;
    });
    if (!res) throw new Error(`I couldn't download that ${kind}`);
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get("location");
      await res.body?.cancel().catch(() => undefined);
      if (!location) throw new Error(`I couldn't download that ${kind}`);
      current = new URL(location, current).toString();
      continue;
    }
    const type = (res.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
    try {
      if (!res.ok) throw new Error(`that link answered ${res.status}, not ${kind === "image" ? "an image" : "a file"}`);
      checkType?.(type);
      if (Number(res.headers.get("content-length") ?? 0) > maxBytes) throw new Error(tooBig(kind, maxBytes));
    } catch (err) {
      await res.body?.cancel().catch(() => undefined);
      throw err;
    }
    return { bytes: await readCapped(res, kind, maxBytes), type };
  }
  throw new Error("that link redirects too many times");
}

/** an image from the public web */
export function downloadImage(raw: string, maxBytes = MAX_IMAGE_BYTES): Promise<{ bytes: Buffer; type: string }> {
  const checkType = (type: string): void => {
    if (!type.startsWith("image/")) throw new Error("that link isn't an image");
  };
  return download(raw, { maxBytes, accept: "image/*", kind: "image", allowed: () => true, checkType });
}

/** any file somebody attached in Discord, from its own CDN and nowhere else; what it is, its bytes have to say */
export function downloadCdnFile(raw: string, maxBytes: number): Promise<{ bytes: Buffer; type: string }> {
  return download(raw, { maxBytes, accept: "*/*", kind: "file", allowed: isDiscordCdnUrl });
}

const tooBig = (kind: Wanted["kind"], maxBytes: number) => `that ${kind} is over ${maxBytes >= 1024 * 1024 ? `${Math.round(maxBytes / 1024 / 1024)} MB` : `${Math.round(maxBytes / 1024)} KB`}`;

async function readCapped(res: Response, kind: Wanted["kind"], maxBytes: number): Promise<Buffer> {
  if (!res.body) return Buffer.alloc(0);
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new Error(tooBig(kind, maxBytes));
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}
