import { describe, expect, it } from "vitest";
import { defangUrls } from "../sanitize.js";
import { addressesIn, createMarks } from "./marks.js";

const TEXTS = [
  "Java: play.example.net, version 1.21. Bedrock uses port 19132.",
  "Join 203.0.113.7:25565 or see https://example.org/join?a=1&b=2.",
  "[our form](https://forms.example.org/x_(1)) and <https://example.com>",
  "steam://connect/203.0.113.7 (backup: mc.example.co.in:19132/map)",
  "https://https://example.org x. y, node.js e.g. a.b",
  "nothing here at 5.30 pm",
];

describe("marks for addresses", () => {
  it("leave nothing that would be broken for Claude, and come back whole", () => {
    for (const text of TEXTS) {
      const marks = createMarks();
      const hidden = marks.hide(1, text);
      expect(defangUrls(hidden), text).toBe(hidden);
      expect(marks.restore(hidden, [1])).toBe(text);
    }
  });

  it("are one for each address, port and path included", () => {
    expect(createMarks().hide(1, TEXTS[1]!)).toBe("Join {L1} or see {L2}.");
    expect(addressesIn(TEXTS[1]!)).toEqual(["203.0.113.7:25565", "https://example.org/join?a=1&b=2"]);
    expect(addressesIn("ip: play.example.net play.example.net")).toEqual(["play.example.net"]);
    expect(addressesIn(TEXTS[5]!)).toEqual([]);
  });

  it("come back only for the entries an answer names, and never for one somebody typed", () => {
    const marks = createMarks();
    marks.hide(1, "a.example.org");
    expect(marks.hide(2, "b.example.org and {L1}")).toBe("{L2} and (L1)");
    expect(marks.restore("see {L2}", [2])).toBe("see b.example.org");
    expect(marks.restore("see {L1}", [2])).toBeNull();
    expect(marks.restore("see {L9}", [1, 2])).toBeNull();
  });
});
