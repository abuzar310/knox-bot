// The pictures of a request (design.md §1.3, §3.5): the asker's own attachments and those of the message they replied
// to. Size and type are checked before anything is downloaded over the owner's home connection, the download goes
// through the guarded downloadImage, and Claude gets bytes, never a Discord link (those expire). files.ts writes the
// one list of everything that is attached.
import type Anthropic from "@anthropic-ai/sdk";
import type { Attachment } from "discord.js";
import { downloadImage, isDiscordCdnUrl } from "../../assistant/image.js";
import { logger } from "../../../logger.js";
import type { AgentMode, ImageInput } from "../types.js";

export const MAX_IMAGES: Record<AgentMode, number> = { agent: 5, answer: 3 };
export const MAX_IMAGE_SIZE = 5 * 1024 * 1024;
/** Claude refuses a picture with a longer side than this */
const MAX_SIDE = 8_000;
const READABLE = new Set(["image/jpeg", "image/png", "image/gif", "image/webp"]);

/** Discord's attachment flags for a spoiler and for media it marked as explicit, gore or self-harm */
const SPOILER = 1 << 3;
const FLAGGED = (1 << 4) | (1 << 6) | (1 << 7);

/** the asker wants a hidden file looked at when their words are about one */
const ASKS_ABOUT_IT = /\b(spoiler|image|img|picture|pic|photo|screenshot|ss|meme|file|log|look|see|read|show|this|dekh\w*|padh\w*|tasveer|yeh?|isme|isko)\b|तस्वीर|फोटो|फ़ाइल|फाइल|देख|पढ़|यह|ये|इस/iu;

/** …unless they say to leave it: "don't open the pic", "ye mat dekhna" */
const LEAVE_CLOSED = /\b(?:don['’]?t|do not|never|without|mat|nahi)\b[^.?!]{0,25}\b(?:open|look|see|view|dekh\w*|khol\w*)|\b(?:dekh|khol)\w*\s+mat\b|मत(?!लब)/iu;

/** what Discord says it is, e.g. "image/png"; "" when it says nothing */
export const typeOf = (file: Attachment): string => (file.contentType ?? "").split(";")[0]!.trim().toLowerCase();
export const isPicture = (file: Attachment): boolean => READABLE.has(typeOf(file));

/** why a file stays closed, whatever is in it */
export function closedBy(file: Attachment, text: string): "flagged" | "spoiler" | null {
  const flags = Number(file.flags?.bitfield ?? 0);
  if (flags & FLAGGED) return "flagged";
  return (file.spoiler || flags & SPOILER) && (!ASKS_ABOUT_IT.test(text) || LEAVE_CLOSED.test(text)) ? "spoiler" : null;
}

/** what the bytes are, whatever the file calls itself: a wrong type would fail the whole request */
function sniff(bytes: Buffer): ImageInput["mediaType"] | null {
  if (bytes.length < 12) return null;
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (/^GIF8[79]a$/.test(bytes.toString("latin1", 0, 6))) return "image/gif";
  if (bytes.toString("latin1", 0, 4) === "RIFF" && bytes.toString("latin1", 8, 12) === "WEBP") return "image/webp";
  return null;
}

export type Picture = { skip: "unreadable" | "flagged" | "spoiler" | "too many" } | { block: Anthropic.Beta.BetaImageBlockParam };

/** these files as pictures, in the same order; the first ones when there are too many */
export async function loadPictures(files: readonly Attachment[], { text, mode, download = downloadImage }: { text: string; mode: AgentMode; download?: typeof downloadImage }): Promise<Picture[]> {
  let room = MAX_IMAGES[mode];
  const judged = files.map((file) => {
    const fits = isPicture(file) && file.size <= MAX_IMAGE_SIZE && isDiscordCdnUrl(file.url) && (file.width ?? 0) <= MAX_SIDE && (file.height ?? 0) <= MAX_SIDE;
    const skip = fits ? (closedBy(file, text) ?? (room <= 0 ? ("too many" as const) : null)) : ("unreadable" as const);
    if (!skip) room--;
    return { file, skip };
  });
  return Promise.all(
    judged.map(async ({ file, skip }): Promise<Picture> => {
      if (skip) return { skip };
      try {
        const { bytes } = await download(file.url, MAX_IMAGE_SIZE);
        const mediaType = sniff(bytes);
        if (mediaType) return { block: { type: "image", source: { type: "base64", media_type: mediaType, data: bytes.toString("base64") } } };
      } catch (err) {
        logger.debug({ err }, "an attached picture could not be downloaded for the AI");
      }
      return { skip: "unreadable" };
    }),
  );
}
