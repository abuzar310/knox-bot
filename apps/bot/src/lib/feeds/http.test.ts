import { describe, expect, it } from "vitest";
import { decodeBody } from "./http.js";

// "Привет" in windows-1251 and "café" in ISO-8859-1
const CYRILLIC_1251 = [0xcf, 0xf0, 0xe8, 0xe2, 0xe5, 0xf2];
const CAFE_LATIN1 = [0x63, 0x61, 0x66, 0xe9];
const bytes = (...parts: (string | number[])[]) => Buffer.concat(parts.map((p) => (typeof p === "string" ? Buffer.from(p, "latin1") : Buffer.from(p))));

describe("decodeBody", () => {
  it("reads UTF-8 by default", () => {
    expect(decodeBody(Buffer.from("<title>नमस्ते</title>"), null)).toBe("<title>नमस्ते</title>");
  });

  it("follows the Content-Type charset", () => {
    expect(decodeBody(bytes("<t>", CYRILLIC_1251, "</t>"), "application/rss+xml; charset=windows-1251")).toBe("<t>Привет</t>");
    expect(decodeBody(bytes(CAFE_LATIN1), 'text/xml; charset="ISO-8859-1"')).toBe("café");
  });

  it("follows the XML declaration when the header names no charset", () => {
    const xml = bytes('<?xml version="1.0" encoding="windows-1251"?><rss><title>', CYRILLIC_1251, "</title></rss>");
    expect(decodeBody(xml, "text/xml")).toContain("<title>Привет</title>");
  });

  it("trusts a byte-order mark first", () => {
    expect(decodeBody(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("hé")]), "text/xml; charset=windows-1251")).toBe("hé");
    expect(decodeBody(Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("hi", "utf16le")]), null)).toBe("hi");
  });

  it("falls back to UTF-8 for a charset it doesn't know", () => {
    expect(decodeBody(Buffer.from("ok ✓"), "text/xml; charset=made-up-charset")).toBe("ok ✓");
  });

  it("reads a UTF-8 feed that wrongly declares UTF-16 (.NET StringWriter output) as UTF-8", () => {
    const xml = '<?xml version="1.0" encoding="utf-16"?><rss><title>café ✓</title></rss>';
    expect(decodeBody(Buffer.from(xml), "application/rss+xml")).toBe(xml);
    expect(decodeBody(Buffer.from(xml), "text/xml; charset=utf-16")).toBe(xml);
  });

  it("still reads real UTF-16 without a byte-order mark when the header says so", () => {
    expect(decodeBody(Buffer.from("<rss>hé</rss>", "utf16le"), "text/xml; charset=utf-16le")).toBe("<rss>hé</rss>");
  });
});
