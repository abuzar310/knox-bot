import { describe, expect, it } from "vitest";
import { cookiesFromHeader } from "./youtube-cookies.js";

describe("cookiesFromHeader", () => {
  it("turns a pasted cookie header into youtube.com cookies", () => {
    const list = cookiesFromHeader("Cookie: SID=abc; HSID=d=e ; bad ; =x");
    expect(list.map((c) => [c.name, c.value])).toEqual([
      ["SID", "abc"],
      ["HSID", "d=e"],
    ]);
    expect(list.every((c) => c.domain === ".youtube.com" && c.secure)).toBe(true);
  });

  it("reads nothing from text that is not cookies", () => {
    expect(cookiesFromHeader("just some words")).toEqual([]);
  });
});
