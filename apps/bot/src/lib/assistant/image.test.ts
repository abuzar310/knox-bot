import { afterEach, describe, expect, it, vi } from "vitest";

const publicHosts = new Set(["cdn.discordapp.com", "images.example.com", "rebind.example.com"]);
const dispatcher = { publicOnly: true };
class Refused extends Error {}
vi.mock("../safe-url.js", () => ({
  isSafePublicUrl: async (raw: string) => publicHosts.has(new URL(raw).hostname),
  publicOnlyDispatcher: () => dispatcher,
  isPrivateAddressRefusal: (err: unknown) => err instanceof Refused || (err instanceof Error && err.cause instanceof Refused),
}));

const { downloadCdnFile, downloadImage, isDiscordCdnUrl, safeImage } = await import("./image.js");

function reply(status: number, headers: Record<string, string>, body = new Uint8Array(0)) {
  return new Response(status >= 300 && status < 400 ? null : body, { status, headers });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("images a plan uploads", () => {
  it("trusts Discord's CDN and the message's own attachments, nothing else", async () => {
    expect(isDiscordCdnUrl("https://cdn.discordapp.com/attachments/1/2/cat.png?ex=1")).toBe(true);
    expect(isDiscordCdnUrl("https://media.discordapp.net/attachments/1/2/cat.png")).toBe(true);
    expect(isDiscordCdnUrl("http://cdn.discordapp.com/x.png")).toBe(false);
    expect(isDiscordCdnUrl("https://cdn.discordapp.com.evil.test/x.png")).toBe(false);
    expect(isDiscordCdnUrl("https://cdn.discordapp.com:8443/x.png")).toBe(false);
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const cdn = await safeImage("https://cdn.discordapp.com/attachments/1/2/cat.png?ex=1", []);
    expect(cdn).toEqual({ attachment: "https://cdn.discordapp.com/attachments/1/2/cat.png?ex=1", name: "cat.png" });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("refuses the owner's router, localhost and a redirect into the LAN", async () => {
    const fetch = vi.fn(async () => reply(302, { location: "http://192.168.1.1/admin.png" }));
    vi.stubGlobal("fetch", fetch);
    await expect(safeImage("http://192.168.1.1/cam.jpg", [])).rejects.toThrow(/public web address/);
    await expect(safeImage("http://localhost:3080/health", [])).rejects.toThrow(/public web address/);
    expect(fetch).not.toHaveBeenCalled();
    await expect(safeImage("https://images.example.com/cat.png", [])).rejects.toThrow(/public web address/);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("dials through the public-only dispatcher, so a name that turns private after the check is refused", async () => {
    const fetch = vi.fn(async (url: string) => {
      if (new URL(url).hostname === "rebind.example.com") throw new TypeError("fetch failed", { cause: new Refused() });
      return reply(200, { "content-type": "image/png" }, new Uint8Array([1]));
    });
    vi.stubGlobal("fetch", fetch);
    await downloadImage("https://images.example.com/cat.png");
    expect(fetch).toHaveBeenCalledWith("https://images.example.com/cat.png", expect.objectContaining({ dispatcher, redirect: "manual" }));
    await expect(downloadImage("https://rebind.example.com/cat.png")).rejects.toThrow(/public web address/);
  });

  it("downloads a public image as bytes, and stops at the size cap or a non-image", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => reply(200, { "content-type": "image/png" }, new Uint8Array([1, 2, 3]))));
    const file = await safeImage("https://images.example.com/cat.png", []);
    expect(Buffer.isBuffer(file.attachment)).toBe(true);
    expect(file.name).toBe("image.png");

    vi.stubGlobal("fetch", vi.fn(async () => reply(200, { "content-type": "image/png" }, new Uint8Array(2048))));
    await expect(downloadImage("https://images.example.com/big.png", 1024)).rejects.toThrow(/over 1 KB/);

    vi.stubGlobal("fetch", vi.fn(async () => reply(200, { "content-type": "text/html" }, new Uint8Array([60]))));
    await expect(downloadImage("https://images.example.com/page")).rejects.toThrow(/isn't an image/);
  });
});

describe("a file somebody attached", () => {
  const FILE = "https://cdn.discordapp.com/attachments/1/2/message.txt?ex=1";

  it("comes from Discord's own CDN and nowhere else, also after a redirect", async () => {
    const fetch = vi.fn(async () => reply(302, { location: "https://images.example.com/x.txt" }));
    vi.stubGlobal("fetch", fetch);
    for (const elsewhere of ["https://images.example.com/x.txt", "http://cdn.discordapp.com/x.txt", "https://cdn.discordapp.com.evil.test/x.txt"]) await expect(downloadCdnFile(elsewhere, 1024)).rejects.toThrow(/public web address/);
    expect(fetch).not.toHaveBeenCalled();
    await expect(downloadCdnFile(FILE, 1024)).rejects.toThrow(/public web address/);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("may be of any type, up to the size that is given", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => reply(200, { "content-type": "text/plain; charset=utf-8" }, new Uint8Array([97, 98]))));
    expect(await downloadCdnFile(FILE, 1024)).toEqual({ bytes: Buffer.from("ab"), type: "text/plain" });
    vi.stubGlobal("fetch", vi.fn(async () => reply(200, {}, new Uint8Array(2048))));
    await expect(downloadCdnFile(FILE, 1024)).rejects.toThrow("that file is over 1 KB");
    vi.stubGlobal("fetch", vi.fn(async () => reply(404, {})));
    await expect(downloadCdnFile(FILE, 1024)).rejects.toThrow("that link answered 404, not a file");
  });
});
