import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SAID, callAs, createReadWorld, everything, refusalAs, trustedText, untrustedText, type ReadWorld } from "./testing/fixture.js";
import { refang } from "./links.js";

vi.mock("../../../safety/phish-list.js", async (original) => {
  const real = await original<typeof import("../../../safety/phish-list.js")>();
  const listed = new Set(["bad-walnut.example"]);
  return { ...real, findPhishingHost: (text: string) => real.findPhishingHost(text, listed) };
});

let world: ReadWorld;
const visits = vi.fn(async () => {
  throw new Error("nobody visits a link");
});
beforeEach(() => {
  world = createReadWorld();
  visits.mockClear();
  vi.stubGlobal("fetch", visits);
});
afterEach(() => {
  expect(visits).not.toHaveBeenCalled();
  vi.unstubAllGlobals();
});

const check = (url: string) => callAs(world, world.members.member, "check_link", { url });
const verdict = async (url: string) => ((await check(url)).data as { verdict: string }).verdict;

const invite = (guild: { id: string; name: string } | null) => (call: { route: string }) => ({
  code: call.route.split("/").pop(), type: 0, expires_at: null, guild: guild ? { ...guild, splash: null, banner: null, description: null, icon: null, features: [], verification_level: 1, vanity_url_code: null, nsfw_level: 0, premium_subscription_count: 0 } : null,
  channel: { id: "123456789012345678", name: "welcome", type: 0 }, approximate_member_count: 4321, approximate_presence_count: 12,
});

describe("check_link", () => {
  it("answers from ZARU's lists and the address alone", async () => {
    expect(await verdict("https://bad-walnut.example/login")).toBe("known_scam");
    expect(await verdict("https://sub.bad-walnut.example")).toBe("known_scam");
    expect(await verdict("https://dlscord-nitro.gift/free")).toBe("look_alike");
    expect(await verdict("https://steamcommunlty-trade.example")).toBe("look_alike");
    expect(await verdict("https://bit.ly/3abc")).toBe("shortener");
    expect(await verdict("https://grabify.link/ABC")).toBe("shortener");
    expect(await verdict("https://example.org/page?x=1")).toBe("no_known_problem");
    expect(await verdict("https://discord.com/channels/1/2/3")).toBe("no_known_problem");
    expect((await check("https://example.org/")).summary).toMatch(/doesn't make it safe/);
    expect(world.rest.calls).toEqual([]);
  });

  it("calls a site that pretends to give away Nitro a scam, not an imitation of another site", async () => {
    const outcome = await check("https://free-nitro-gift.example/claim");
    expect(outcome.data).toMatchObject({ verdict: "fake_offer", host: "free-nitro-gift[.]example" });
    expect(outcome.summary).toBe("Don't open it: free-nitro-gift[.]example pretends to give away Nitro, which is a scam.");
    expect((await check("https://dlscord-nitro.gift/free")).summary).toBe("Don't open it: dlscord-nitro[.]gift looks like Discord, but it isn't the real site.");
  });

  it("accepts defanged links and links in a sentence, and never writes a live link back", async () => {
    for (const url of ["hxxps://bad-walnut[.]example/x", "bad-walnut(dot)example", "https[:]//bad-walnut[.]example", "is this ok? <https://bad-walnut.example>, someone sent it"]) expect(await verdict(url), url).toBe("known_scam");
    expect(everything(await check("https://bad-walnut.example/x"))).not.toContain("bad-walnut.example");
    expect(refang("hxxp://a[.]b")).toBe("http://a.b");
  });

  it("isn't fooled by a name before an @, other alphabets, or a bad address passed along", async () => {
    const at = await check("https://discord.com@bad-walnut.example/");
    expect(at.data).toMatchObject({ verdict: "known_scam", notes: [expect.stringMatching(/before @/)] });
    expect(await verdict("https://dіscord.com/gift")).toBe("look_alike");
    expect(await verdict("https://example.org/go?to=https%3A%2F%2Fbad-walnut.example")).toBe("known_scam");
    expect(await verdict("https://example.org/go?from=dlscord.gift&to=https://dlscord.gift/x")).toBe("look_alike");
    expect((await check("http://203.0.113.7/a")).data).toMatchObject({ verdict: "no_known_problem", notes: [expect.stringMatching(/number address/), expect.stringMatching(/not encrypted/)] });
  });

  it("looks up a Discord invite with Discord, and names its server only as untrusted text", async () => {
    world.rest.on("GET", /^\/invites\/[\w-]+$/, invite({ id: "222222222222222222", name: 'Free "Walnut" Palace' }));
    for (const url of ["https://discord.gg/abcDEF", "discord[.]gg/abcDEF", "https://discord.com/invite/abcDEF?event=1", "abcDEF"]) {
      const outcome = await check(url);
      expect(outcome.data, url).toMatchObject({ verdict: "invite", works: true, leadsHere: false });
      expect(untrustedText(outcome)).toMatch(/"Free 'Walnut' Palace" with about 4321/);
      expect(trustedText(outcome)).not.toContain("Palace");
      expect(outcome.sensitive).toBe(false);
    }
    expect(world.rest.calls.every((call) => call.route === "/invites/abcDEF")).toBe(true);
  });

  it("says when an invite leads here or nowhere", async () => {
    world.rest.on("GET", /^\/invites\//, invite({ id: world.guild.id, name: SAID.eventName }));
    const here = await check("discord.gg/home");
    expect(here.data).toMatchObject({ verdict: "invite", works: true, leadsHere: true });
    expect(here.untrusted).toBeUndefined();
    world.rest.fail("GET", /^\/invites\//, 10006);
    expect((await check("discord.gg/gone")).data).toEqual({ verdict: "invite", works: false });
    world.rest.fail("GET", /^\/invites\//, 0);
    expect((await check("discord.gg/odd")).data).toEqual({ verdict: "invite", works: null });
  });

  it("finds the link in Markdown, behind an emoji or a word, and with invisible characters in it", async () => {
    const link = "https://dlscord-nitro.example/claim";
    const written = [
      `**${link}**`, `*${link}*`, `__${link}__`, `~~${link}~~`, `||${link}||`, `\`${link}\``, `> ${link}`, `"${link}"`,
      `\u{1F381}${link}`, `\u27A1\uFE0F${link}`, `\u201C${link}\u201D`, `\u200B${link}`, "https://dlscord\u200B-nitro.example/claim",
      `click:${link}`, `[steam](${link})`, `[https://steamcommunity.com](${link} "Steam")`, `hello.there ${link}`,
      "**dlscord-nitro[.]example/claim**", "__hxxps://dlscord-nitro[.]example/claim__",
    ];
    for (const url of written) expect(await verdict(url), url).toBe("look_alike");
    for (const url of ["**bad-walnut.example**", "steam link -> bad-walnut.example", "||bad-walnut[.]example/x||", "a.example/?to=https://bad-walnut.example"]) expect(await verdict(url), url).toBe("known_scam");
  });

  it("checks every link in a text, and says when the answer is about one of several", async () => {
    const two = await check("https://example.org/ and https://bad-walnut.example/x");
    expect(two.data).toMatchObject({ verdict: "known_scam", host: "bad-walnut[.]example", notes: [expect.stringMatching(/this is the bad one/)] });
    expect(await verdict("https://example.org/ then https://grabify.link/ABC")).toBe("shortener");
    expect((await check("https://example.org/ https://example.com/")).data).toMatchObject({ verdict: "no_known_problem", notes: [expect.stringMatching(/more links/)] });
    // a price is no address, a number address is, and the same site twice is one site
    expect((await check("for 3.50 at https://example.org/a or https://example.org/b")).data).toEqual({ verdict: "no_known_problem", host: "example[.]org" });
    for (const url of ["https://[2001:db8::1]/x", "(https://[2001:db8::1])", "203.0.113.7", "**http://203.0.113.7/a**"]) expect((await check(url)).data, url).toMatchObject({ notes: expect.arrayContaining([expect.stringMatching(/number address/)]) });
  });

  it("looks up an invite in Markdown too", async () => {
    world.rest.on("GET", /^\/invites\/[\w-]+$/, invite({ id: "222222222222222222", name: "Palace" }));
    for (const url of ["**https://discord.gg/abcDEF**", "**abcDEF**", "[join](https://discord.gg/abcDEF)", "<https://discord.gg/abcDEF>"]) expect((await check(url)).data, url).toMatchObject({ verdict: "invite", works: true });
    expect(world.rest.calls.every((call) => call.route === "/invites/abcDEF")).toBe(true);
  });

  it("refuses what isn't a web link", async () => {
    expect(await refusalAs(world, world.members.member, "check_link", { url: "is this safe?" })).toMatch(/doesn't look like a link/);
    expect(await refusalAs(world, world.members.member, "check_link", { url: "javascript://alert(1)" })).toMatch(/isn't a web link/);
    expect(await refusalAs(world, world.members.member, "check_link", { url: "" })).not.toBeNull();
  });
});
