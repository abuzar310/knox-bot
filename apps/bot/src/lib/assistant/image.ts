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

/** an image from the public web: every redirect hop is checked again, and the body stops at maxBytes */
export async function downloadImage(raw: string, maxBytes = MAX_IMAGE_BYTES): Promise<{ bytes: Buffer; type: string }> {
  let current = raw;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    if (!(await isSafePublicUrl(current))) throw new Error(NOT_PUBLIC);
    // fetch looks the name up again: the dispatcher checks the address it really dials, so a DNS answer that
    // changes after the check above (DNS rebinding) still can't reach this PC or the LAN
    const res = await fetch(current, { redirect: "manual", headers: { accept: "image/*" }, signal: AbortSignal.timeout(TIMEOUT_MS), dispatcher: publicOnlyDispatcher() } as RequestInit).catch((err: unknown) => {
      if (isPrivateAddressRefusal(err)) throw new Error(NOT_PUBLIC);
      return null;
    });
    if (!res) throw new Error("I couldn't download that image");
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get("location");
      await res.body?.cancel().catch(() => undefined);
      if (!location) throw new Error("I couldn't download that image");
      current = new URL(location, current).toString();
      continue;
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      throw new Error(`that link answered ${res.status}, not an image`);
    }
    const type = (res.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
    if (!type.startsWith("image/")) {
      await res.body?.cancel().catch(() => undefined);
      throw new Error("that link isn't an image");
    }
    if (Number(res.headers.get("content-length") ?? 0) > maxBytes) {
      await res.body?.cancel().catch(() => undefined);
      throw new Error(tooBig(maxBytes));
    }
    return { bytes: await readCapped(res, maxBytes), type };
  }
  throw new Error("that link redirects too many times");
}

const tooBig = (maxBytes: number) => `that image is over ${maxBytes >= 1024 * 1024 ? `${Math.round(maxBytes / 1024 / 1024)} MB` : `${Math.round(maxBytes / 1024)} KB`}`;

async function readCapped(res: Response, maxBytes: number): Promise<Buffer> {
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
      throw new Error(tooBig(maxBytes));
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}
