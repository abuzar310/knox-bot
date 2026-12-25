// Keeping a picture, so that a deleted emoji or sticker can come back with it (design-wave2.md §7.7). The download is
// lib/assistant/image.ts, with its address check and size limit; what a server may keep in all is the store's to say.
import { StickerFormatType, type GuildEmoji, type Sticker } from "discord.js";
import { MAX_EMOJI_BYTES, downloadImage } from "../../assistant/image.js";
import type { ToolContext } from "../types.js";
import { needStore } from "./store.js";

const MAX_STICKER_BYTES = 512 * 1024;

type Where = Pick<ToolContext, "guild" | "log">;

/** the id it is kept under, or null: too big, not a picture, no room, or it didn't load */
export async function saveImage(where: Where, url: string, maxBytes: number): Promise<string | null> {
  try {
    const { bytes, type } = await downloadImage(url, maxBytes);
    const kept = await needStore().blobs.put(where.guild.id, bytes, type);
    if (kept === "full") where.log.warn({ guildId: where.guild.id }, "no room to keep another picture of this server");
    return kept === "full" ? null : kept.id;
  } catch (err) {
    where.log.debug({ err, guildId: where.guild.id }, "could not keep a copy of a picture");
    return null;
  }
}

/** as it was uploaded; WebP when that file is too big. A plain .webp of an animated one would be a still picture */
export async function saveEmoji(where: Where, emoji: GuildEmoji): Promise<string | null> {
  const animated = !!emoji.animated;
  return (await saveImage(where, emoji.imageURL({ extension: animated ? "gif" : "png" }), MAX_EMOJI_BYTES)) ?? saveImage(where, emoji.imageURL({ extension: "webp", animated }), MAX_EMOJI_BYTES);
}

/** a Lottie sticker is a drawing in JSON, not a picture */
export async function saveSticker(where: Where, sticker: Sticker): Promise<string | null> {
  return sticker.format === StickerFormatType.Lottie ? null : saveImage(where, sticker.url, MAX_STICKER_BYTES);
}
