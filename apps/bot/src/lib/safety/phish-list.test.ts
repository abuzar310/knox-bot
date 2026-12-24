import { describe, expect, it } from "vitest";
import { extractHosts, findPhishingHost, isListedHost, lookalikeReason } from "./phish-list.js";

const list = new Set(["scam-nitro.gift", "steamcommunlty.ru"]);

describe("phishing detection", () => {
  it("pulls hosts out of links and bare domains, once each", () => {
    expect(extractHosts("free nitro at https://scam-nitro.gift/claim and SCAM-NITRO.GIFT again, see www.example.com!")).toEqual([
      { host: "scam-nitro.gift", explicit: true },
      { host: "example.com", explicit: false },
    ]);
    // bare or as a link, in either order, it is the same host
    expect(extractHosts("example.com is at https://www.example.com/start, see also example.org")).toEqual([
      { host: "example.com", explicit: true },
      { host: "example.org", explicit: false },
    ]);
  });

  it("reads runs of any length quickly, by the end that names the site", () => {
    const start = performance.now();
    const long = `${"a.".repeat(40_000)}scam-nitro.gift`;
    expect(isListedHost(long, list)).toBe(true);
    expect(isListedHost(`${"a.".repeat(40_000)}example.com`, list)).toBe(false);
    expect(findPhishingHost(`see https://${long}/x`, list)?.reason).toBe("listed");
    expect(extractHosts(`https://${long} ok`).map((h) => h.host.length <= 253 && h.explicit)).toEqual([true]);
    expect(extractHosts(`${"a.".repeat(40_000)}!`)).toEqual([]);
    expect(performance.now() - start).toBeLessThan(1_000);
  });

  it("matches listed domains and their subdomains however they were typed", () => {
    expect(isListedHost("promo.scam-nitro.gift", list)).toBe(true);
    expect(isListedHost("notscam-nitro.gift", list)).toBe(false);
    expect(findPhishingHost("grab it: scam-nitro.gift", list)).toEqual({ host: "scam-nitro.gift", reason: "listed" });
  });

  it("spots look-alike brands but leaves the real sites alone", () => {
    expect(lookalikeReason("dlscord-gifts.com")).toBe("looks like Discord");
    expect(lookalikeReason("free-n1tro.xyz")).toBe("fake Nitro offer");
    expect(lookalikeReason("steamcommunlty.ru")).toBe("looks like Steam");
    expect(lookalikeReason("discord.gg")).toBeNull();
    expect(lookalikeReason("cdn.discordapp.com")).toBeNull();
    expect(lookalikeReason("steamcommunity.com")).toBeNull();
    expect(lookalikeReason("nitrome.com")).toBeNull();
  });

  it("leaves the bot libraries' sites and real gift links alone, but not a real-spelt name next to bait", () => {
    for (const host of ["discord.js.org", "discordjs.guide", "discordjs.dev", "discordpy.readthedocs.io", "discord.gift", "discordbotlist.com", "steamgifts.com"]) {
      expect(lookalikeReason(host), host).toBeNull();
    }
    expect(findPhishingHost("docs: https://discord.js.org/docs and https://discordjs.guide/slash-commands", new Set())).toBeNull();
    expect(lookalikeReason("discord-gift.ru")).toBe("looks like Discord");
    expect(lookalikeReason("discordnitro.xyz")).toBe("looks like Discord");
    expect(lookalikeReason("dis-cord-verify.com")).toBe("looks like Discord");
    expect(lookalikeReason("d1sc0rd.app")).toBe("looks like Discord");
    expect(lookalikeReason("discord.dlscord.ru")).toBe("looks like Discord");
  });

  it("applies look-alike rules to real links only", () => {
    expect(findPhishingHost("claim here https://dlscord-gifts.com/nitro", new Set())).toEqual({ host: "dlscord-gifts.com", reason: "lookalike" });
    expect(findPhishingHost("I saved it as discord.txt and dlscord.com is a typo", new Set())).toBeNull();
    expect(findPhishingHost("join https://discord.gg/abc and https://steamcommunity.com/id/x", new Set())).toBeNull();
  });
});
