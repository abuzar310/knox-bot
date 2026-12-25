// Pictures a tool uploads (a server icon, an emoji, a post's image) come only from the asker's own attachments or a
// public https link downloaded here with the public-address and size checks (design.md §1.7 "assetFromTurn", §2.0
// "URL arguments"). No tool fetches a URL itself.
import { downloadImage } from "../assistant/image.js";
import { ToolRefusal } from "./errors.js";
import type { AttachmentRef, ToolContext } from "./types.js";

const EXTENSION: Record<string, string> = { "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp", "image/avif": "avif" };

function sizeLine(bytes: number): string {
  return bytes >= 1024 * 1024 ? `${Math.round(bytes / 1024 / 1024)} MB` : `${Math.round(bytes / 1024)} KB`;
}

function pickAttachment(own: readonly AttachmentRef[], ref: string): AttachmentRef | null {
  const want = ref.trim();
  if (!want || /^(attachment|attached|image|picture|file|this|it)$/i.test(want)) return own[0] ?? null;
  if (/^\d{1,2}$/.test(want)) return own[Number(want) - 1] ?? null;
  return own.find((a) => a.url === want || a.name.toLowerCase() === want.toLowerCase()) ?? null;
}

function requireType(type: string | null, types: readonly string[] | undefined): void {
  if (!types || !type || types.includes(type.split(";")[0]!.trim().toLowerCase())) return;
  throw new ToolRefusal("invalid", `Discord takes only ${types.map((t) => (EXTENSION[t] ?? t).toUpperCase()).join(", ")} for that.`);
}

/** the asker's own attachment (by name, number or url; "" = the first), or a public https image downloaded with the usual checks */
export async function assetFromTurn(ctx: ToolContext, ref: string, maxBytes: number, types?: readonly string[]): Promise<{ attachment: Buffer | string; name: string }> {
  const own = ctx.attachments.filter((a) => a.authorId === ctx.asker.userId);
  const raw = String(ref ?? "").trim();
  const picked = pickAttachment(own, raw);
  if (picked) {
    if (picked.size > maxBytes) throw new ToolRefusal("invalid", `That file is ${sizeLine(picked.size)}; the most this takes is ${sizeLine(maxBytes)}.`);
    if (picked.contentType && !picked.contentType.toLowerCase().startsWith("image/")) throw new ToolRefusal("invalid", "That attachment isn't an image.");
    requireType(picked.contentType, types);
    // the asker's own upload on Discord's CDN: discord.js uploads it as it is
    return { attachment: picked.url, name: picked.name };
  }
  if (!/^https:\/\//i.test(raw)) {
    throw new ToolRefusal("not_found", own.length ? "I can't tell which of your attachments you mean." : "Attach the image to your message, or give me a public https link to it.");
  }
  try {
    const { bytes, type } = await downloadImage(raw, maxBytes);
    requireType(type, types);
    return { attachment: bytes, name: `image.${EXTENSION[type] ?? "png"}` };
  } catch (err) {
    if (err instanceof ToolRefusal) throw err;
    throw new ToolRefusal("invalid", err instanceof Error ? err.message : "I couldn't download that image.");
  }
}
