import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StickerFormatType, type GuildEmoji, type Sticker } from "discord.js";

const image = vi.hoisted(() => ({ download: vi.fn() }));
vi.mock("../../assistant/image.js", async (original) => ({ ...(await original<object>()), downloadImage: image.download }));

import { createMemoryRecovery } from "../testing/recovery-store.js";
import { saveEmoji, saveSticker } from "./blobs.js";
import { setRecoveryStore } from "./store.js";

const where = { guild: { id: "g1" }, log: { warn: vi.fn(), debug: vi.fn() } } as unknown as Parameters<typeof saveEmoji>[0];
const emoji = (animated: boolean) => ({ animated, imageURL: ({ extension, animated: moving }: { extension: string; animated?: boolean }) => `https://cdn.example/e.${extension}${moving ? "?animated=true" : ""}` }) as unknown as GuildEmoji;
const picture = (text = "png") => ({ bytes: Buffer.from(text), type: "image/png" });

let store: ReturnType<typeof createMemoryRecovery>;
beforeEach(() => {
  store = createMemoryRecovery({ blobsMax: 10 });
  setRecoveryStore(store);
  image.download.mockReset();
});
afterEach(() => setRecoveryStore(null));

describe("keeping a picture", () => {
  it("takes an emoji's file as it was uploaded, and WebP when that is too big", async () => {
    image.download.mockResolvedValueOnce(picture());
    const id = await saveEmoji(where, emoji(false));
    expect(image.download.mock.calls).toEqual([["https://cdn.example/e.png", 256 * 1024]]);
    expect((await store.blobs.get("g1", id!))!.bytes.toString()).toBe("png");

    image.download.mockReset();
    image.download.mockRejectedValueOnce(new Error("too big")).mockResolvedValueOnce(picture("webp"));
    expect(await saveEmoji(where, emoji(true))).toBeTruthy();
    expect(image.download.mock.calls.map(([url]) => url)).toEqual(["https://cdn.example/e.gif", "https://cdn.example/e.webp?animated=true"]);
  });

  it("gives null when it doesn't load or there is no room, and never throws", async () => {
    image.download.mockRejectedValue(new Error("offline"));
    expect(await saveEmoji(where, emoji(false))).toBeNull();
    image.download.mockResolvedValue(picture("x".repeat(11)));
    expect(await saveEmoji(where, emoji(false))).toBeNull();
    setRecoveryStore(null);
    expect(await saveEmoji(where, emoji(false))).toBeNull();
  });

  it("keeps a sticker of up to 512 KB, and none that is a drawing in JSON", async () => {
    image.download.mockResolvedValue(picture());
    expect(await saveSticker(where, { format: StickerFormatType.PNG, url: "https://cdn.example/s.png" } as Sticker)).toBeTruthy();
    expect(image.download).toHaveBeenLastCalledWith("https://cdn.example/s.png", 512 * 1024);
    expect(await saveSticker(where, { format: StickerFormatType.Lottie, url: "https://cdn.example/s.json" } as Sticker)).toBeNull();
    expect(image.download).toHaveBeenCalledTimes(1);
  });
});
