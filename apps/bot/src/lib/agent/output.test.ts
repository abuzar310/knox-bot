import { describe, expect, it } from "vitest";
import { HELD_BACK } from "../assistant/chat.js";
import { ANSWER_MAX, LINK_FOOTER, LINK_REMOVED, SCAM_LINK_REMOVED, checkAnswer, citedSources, collectUrls, linkAllowlist, rememberUrls, urlKey, type AnswerOptions } from "./output.js";
import { message, text } from "./testing/fake-claude.js";

const seen = (...urls: string[]) => {
  const set = new Set<string>();
  rememberUrls(set, ...urls);
  return set;
};
const check = (raw: string, over: Partial<AnswerOptions> = {}) => checkAnswer(raw, { seenUrls: new Set(), blockedWords: [], env: {}, ...over });
const body = (raw: string, over: Partial<AnswerOptions> = {}) => check(raw, over).text.replace(`\n${LINK_FOOTER}`, "");

describe("links an answer may hold", () => {
  it("keeps a link the turn saw and takes out one it didn't", () => {
    const seenUrls = seen("https://news.example/match");
    expect(check("Read https://news.example/match.", { seenUrls }).text).toBe(`Read https://news.example/match.\n${LINK_FOOTER}`);
    expect(check("Read https://made-up.example/match.", { seenUrls })).toEqual({ text: `Read ${LINK_REMOVED}.`, held: null, changed: ["unseen link"] });
  });

  it("knows the same page written a little differently, and not another page of the same site", () => {
    const seenUrls = seen("https://www.News.example/Match/?a=1#top");
    for (const same of ["https://news.example/Match?a=1", "http://www.news.example/Match/?a=1", "<https://news.example/Match?a=1#other>"]) expect(body(same, { seenUrls })).toBe(same);
    for (const other of ["https://news.example/", "https://news.example/match?a=1", "https://news.example/Match?a=2", "https://news.example.evil.example/Match?a=1"]) expect(body(other, { seenUrls })).toBe(LINK_REMOVED);
  });

  it("sees links in brackets, in code, without https:// and with a login that hides where they lead", () => {
    const seenUrls = seen("https://a.example/ok", "https://en.wikipedia.example/wiki/Zaru_(food)");
    expect(body("(https://b.example/x)")).toBe(`(${LINK_REMOVED})`);
    expect(body("**https://b.example/x**")).toBe(`**${LINK_REMOVED}**`);
    expect(body("`https://b.example/x`")).toBe(`\`${LINK_REMOVED}\``);
    expect(body("go to www.b.example/x now")).toBe(`go to ${LINK_REMOVED} now`);
    expect(body("go to free-things.xyz/claim now")).toBe(`go to ${LINK_REMOVED} now`);
    expect(body("https://a.example/ok@evil.example/x", { seenUrls })).toBe(LINK_REMOVED);
    expect(body("https://a.example:x@evil.example/ok", { seenUrls })).toBe(LINK_REMOVED);
    expect(body("https://en.wikipedia.example/wiki/Zaru_(food)", { seenUrls })).toBe("https://en.wikipedia.example/wiki/Zaru_(food)");
    expect(body("discord://-/invite/abc")).toBe(LINK_REMOVED);
  });

  it("judges a link as far as Discord links it, past a quote or a bracket", () => {
    const seenUrls = seen("https://a.example", "https://a.example/ok");
    // the part before the @ is a login: these all lead to evil.example
    for (const mark of ["'", '"', "`", "[", "]", "(", ")", ">", "'x\".", ":80'"]) {
      expect(body(`go https://a.example${mark}@evil.example/x now`, { seenUrls }), mark).not.toMatch(/https?:/);
      expect(body(`go https://a.example${mark}@evil.example/x now`, { seenUrls }), mark).toContain(LINK_REMOVED);
    }
    expect(body("(see <https://a.example'@evil.example/x>).", { seenUrls })).toBe(`(see ${LINK_REMOVED}).`);
    expect(body("\\<https://a.example>@evil.example/x", { seenUrls })).toBe(`\\${LINK_REMOVED}`);
    expect(check("https://a.example'@evil.example/x", { seenUrls }).changed).toEqual(["unseen link"]);
    // another host or another page: the link ends where the part the turn saw ends
    expect(body("https://a.example'.evil.example/x", { seenUrls })).toBe("https://a.example '.evil.example/x");
    expect(body("https://a.example'\u3002evil\u3002example", { seenUrls })).toBe("https://a.example '\u3002evil\u3002example");
    expect(body('https://a.example/ok"/../out?to=evil', { seenUrls })).toBe('https://a.example/ok "/../out?to=evil');
    expect(body(`https://a.example'${"x".repeat(600)}@evil.example/x`, { seenUrls })).toMatch(/^https:\/\/a\.example 'x+@/);
    expect(body('"https://a.example/ok","https://evil.example/x"', { seenUrls })).toBe(`"https://a.example/ok ","${LINK_REMOVED}"`);
  });

  it("leaves a link the turn saw alone in a sentence and in code", () => {
    const seenUrls = seen("https://a.example", "https://a.example/ok");
    for (const same of [
      "(see https://a.example).",
      '**"https://a.example/ok"**, and',
      'fetch("https://a.example/ok").then(r => r.json())',
      'requests.get("https://a.example").json()',
      "fetch('http://localhost:3000/api',{body:'a/b'})",
      '<a href="https://a.example/ok">Hi</a> <img src="https://a.example/ok"/>',
      "<https://a.example>, @bob",
      "matches[i](\\d+) and `[a-z](\\.[a-z]+)`",
    ]) expect(body(same, { seenUrls }), same).toBe(same);
  });

  it("sees a link right after a letter, a digit or an underscore", () => {
    expect(body("_https://b.example/x_")).toBe(`_${LINK_REMOVED}_`);
    expect(body("1https://b.example/x")).toBe(`1${LINK_REMOVED}`);
    const seenUrls = seen("https://a.example/ok");
    expect(body("_https://a.example/ok_", { seenUrls })).toBe("_https://a.example/ok_");
  });

  it("leaves names, versions, files and addresses on the reader's own computer alone", () => {
    for (const plain of ["Node.js 24.1 and discord.js", "and/or, 24/7, e.g. this", "edit package.json, then run it", "open http://localhost:3000/admin", "<@123456789012345678> in <#123456789012345678>", "mail me: a@b"]) expect(check(plain).text).toBe(plain);
  });

  it("writes masked links out", () => {
    const seenUrls = seen("https://a.example/ok");
    expect(body("See [the rules](https://a.example/ok).", { seenUrls })).toBe("See the rules (<https://a.example/ok>).");
    expect(body("See [https://a.example/ok](https://a.example/ok)", { seenUrls })).toBe("See <https://a.example/ok>");
    expect(body("See [https://a.example/ok](https://evil.example/ok)", { seenUrls })).toBe(`See https://a.example/ok ${LINK_REMOVED}`);
    expect(body("See [free gift](<https://evil.example/x> \"title\")")).toBe(`See free gift ${LINK_REMOVED}`);
    expect(body("[a](https://a.example/ok) [b](https://b.example/no)", { seenUrls })).toBe(`a (<https://a.example/ok>) b ${LINK_REMOVED}`);
  });

  it("reads a masked link the way markdown does", () => {
    const seenUrls = seen("https://a.example/ok", "https://a.example");
    for (const target of ["https:/\\/evil.example/x", "https\\://evil.example/x", "https:/evil.example/x", "https:\\\\evil.example/x", "https:evil.example/x", "<https:/\\/evil.example/x>", "https://a.example<@evil.example/x", "<https://a.example>@evil.example/x"]) {
      expect(body(`[free](${target})`, { seenUrls }), target).toBe(`free ${LINK_REMOVED}`);
    }
    expect(body("<https:/\\/evil.example/x>", { seenUrls })).toBe(LINK_REMOVED);
    // a line break in the text: Discord still makes a link of it
    expect(body("[free\ngift](https://evil.example/x)", { seenUrls })).toBe(`[free\ngift] (${LINK_REMOVED})`);
    expect(check("[free\ngift](https://a.example/ok)", { seenUrls })).toMatchObject({ text: `[free\ngift] (https://a.example/ok)\n${LINK_FOOTER}`, changed: ["masked link"] });
  });

  it("never lets an invite through, seen, allowed, masked or split", () => {
    const seenUrls = seen("https://discord.gg/abc", "https://discord.com/invite/abc");
    const env = { AI_LINK_ALLOWLIST: "discord.gg, discord.com" };
    for (const invite of ["https://discord.gg/abc", "discord.gg/abc", "https://discord.com/invite/abc", "discordapp.com/invite/abc", "https://ptb.discord.com/invite/abc", "[join](https://discord.gg/abc)", "disc\u200Bord.gg/abc", "dis\u2060cord.gg/\u200Babc"]) {
      const out = check(invite, { seenUrls, env }).text;
      expect(out, invite).not.toMatch(/discord(?:app)?\.(?:gg|com)/);
      expect(out, invite).toContain("invite link removed");
      expect(out, invite).not.toContain(LINK_FOOTER);
    }
  });

  it("takes a list's page that leads into one server for an invite, and not the list itself or Discord's other pages", () => {
    const joins = ["https://discord.com/servers/some-game-123", "https://discordbotlist.com/servers/some-game", "https://disboard.org/server/123", "https://disboard.org/de/server/join/123", "https://discord.ly/some-game"];
    const others = ["https://discord.com/servers", "https://disboard.org/search?keyword=x", "https://discord.com/blog/servers", "https://discord.com/safety"];
    const seenUrls = seen(...joins, ...others);
    for (const url of joins) expect(body(url, { seenUrls }), url).toBe("[invite link removed]");
    for (const url of others) expect(body(url, { seenUrls }), url).toBe(url);
    expect(citedSources(message([text("a", joins.map((url) => ({ url })))]).content)).toEqual([]);
  });

  it("takes out look-alike hosts even when the turn saw them", () => {
    const seenUrls = seen("https://dlscord-gifts.com/x", "https://steamcommunlty.ru/x");
    const env = { AI_LINK_ALLOWLIST: "dlscord-gifts.com" };
    expect(check("https://steamcommunlty.ru/x", { seenUrls })).toEqual({ text: SCAM_LINK_REMOVED, held: null, changed: ["scam link"] });
    expect(check("[Nitro](https://dlscord-gifts.com/x)", { seenUrls, env }).text).toBe(`Nitro ${SCAM_LINK_REMOVED}`);
  });

  it("lets the owner's own list in, with its subdomains, and is empty by default", () => {
    expect(linkAllowlist({})).toEqual([]);
    expect(linkAllowlist({ AI_LINK_ALLOWLIST: "https://Wiki.example/, docs.example;nonsense" })).toEqual(["wiki.example", "docs.example"]);
    const env = { AI_LINK_ALLOWLIST: "wiki.example" };
    expect(body("https://wiki.example/a", { env })).toBe("https://wiki.example/a");
    expect(body("https://en.wiki.example/a", { env })).toBe("https://en.wiki.example/a");
    expect(body("https://notwiki.example/a", { env })).toBe(LINK_REMOVED);
    expect(body("https://wiki.example/a")).toBe(LINK_REMOVED);
  });

  it("adds the footer when there is a link or a source, and only then", () => {
    expect(check("No links here.").text).toBe("No links here.");
    expect(check("They won.", { sources: [{ url: "https://a.example", title: "A" }] }).text).toBe(`They won.\n${LINK_FOOTER}`);
  });

  it("adds no footer for a message or a channel on Discord itself", () => {
    const post = "https://discord.com/channels/111111111111111111/222222222222222222/333333333333333333";
    const canary = post.replace("discord.com", "canary.discord.com");
    const elsewhere = ["https://a.example/ok", "https://discord.com.a.example/channels/1/2/3", "https://discord.com/login"];
    const seenUrls = seen(post, canary, ...elsewhere);
    for (const url of [post, canary]) expect(check(`The poll is up: ${url}`, { seenUrls }).text).toBe(`The poll is up: ${url}`);
    for (const url of elsewhere) expect(check(`${post} and ${url}`, { seenUrls }).text, url).toBe(`${post} and ${url}\n${LINK_FOOTER}`);
  });
});

describe("long unbroken text", () => {
  // nothing else in the bot runs while an answer is checked, so no answer may take long
  const label = "a".repeat(62);
  const inputs: Array<[string, string]> = [
    ["letters", "a".repeat(32_000)],
    ["dots", "a.".repeat(16_000)],
    ["www.", "www.".repeat(8_000)],
    ["long labels", `${label}.`.repeat(500)],
    ["a host of long labels", `https://${`${label}.`.repeat(500)}example/x`],
    ["dots after an address", `https://a.example/${".".repeat(32_000)}x`],
    ["slashes after an address", `https://a.example/${"/".repeat(32_000)}x`],
    ["one address after another", 'https://a.example"'.repeat(1_700)],
    ["words as long as a host", `${"a.".repeat(126)} `.repeat(120)],
    ["half of a masked link", "[a](ab://x \"".repeat(2_600)],
  ];
  it.each(inputs)("is checked quickly: %s", (_name, input) => {
    const seenUrls = seen("https://a.example");
    const times = [0, 1, 2].map(() => {
      // the processor time, so a busy machine doesn't count
      const started = process.cpuUsage();
      check(input, { seenUrls, blockedWords: ["slur"] });
      const { user, system } = process.cpuUsage(started);
      return (user + system) / 1_000;
    });
    expect(Math.min(...times)).toBeLessThan(200);
  });

  it("still knows a scam host at the end of it", () => {
    expect(body(`${"a.".repeat(400)}dlscord-gifts.com/x https://${"a.".repeat(400)}dlscord-gifts.com/x`)).toMatch(new RegExp(`${SCAM_LINK_REMOVED.replace(/[()]/g, "\\$&")}$`));
  });

  it("drops what is past the longest answer", () => {
    const out = check("word ".repeat(ANSWER_MAX / 4));
    expect(out.text.length).toBeLessThanOrEqual(ANSWER_MAX);
    expect(out.text.endsWith("…")).toBe(true);
    expect(out.changed).toEqual(["length"]);
  });
});

describe("today's rules still hold", () => {
  it("takes out mass mentions, and writes a role's name instead of pinging it", () => {
    const out = check("@everyone ask <@&123456789012345678> or <@&223456789012345678>", { roleName: (id) => (id === "123456789012345678" ? "Game_r" : null) });
    expect(out.text).toBe("@\u200Beveryone ask @Game\\_r or @role");
  });

  it("holds back a blocked word and a secret", () => {
    expect(check("that is slur", { blockedWords: ["slur"] })).toMatchObject({ text: HELD_BACK, held: "blocked word" });
    expect(check(`the key is sk-ant-api03-${"a1B2".repeat(20)}`)).toMatchObject({ text: HELD_BACK, held: "secret" });
  });

  it("does not cut a long answer, and checks all of it", () => {
    const long = `${"Many words here. ".repeat(400)}@everyone https://made-up.example/x`;
    const out = check(long).text;
    expect(out.length).toBeGreaterThan(6_000);
    expect(out).toContain("@\u200Beveryone");
    expect(out).toContain(LINK_REMOVED);
    const lines = Array.from({ length: 300 }, (_, i) => `line ${i}`).join("\n");
    expect(check(lines).text).toBe(lines);
  });

  it("keeps an empty answer empty", () => {
    expect(check("  \n")).toEqual({ text: "", held: null, changed: [] });
  });

  it("keeps emoji and Hindi joiners whole", () => {
    for (const plain of ["👩‍💻 ok ❤️", "क्‍या हाल है"]) expect(check(plain).text).toBe(plain);
  });
});

describe("where links come from", () => {
  it("collects addresses from a text, without the full stop after them", () => {
    expect(collectUrls("see https://a.example/x, (http://b.example/y) and <https://c.example/z>. ftp://no.example")).toEqual(["https://a.example/x", "http://b.example/y", "https://c.example/z"]);
    expect(urlKey("https://user:pw@a.example/")).toBeNull();
    expect(urlKey("javascript:alert(1)")).toBeNull();
  });

  it("lists cited pages once, at most three, and never an invite", () => {
    const cite = (url: string, title?: string) => ({ url, title });
    const { content } = message([
      text("a", [cite("https://a.example/1", "One"), cite("https://a.example/1#x", "One again"), cite("https://discord.gg/abc", "Join")]),
      text("b", [cite("https://b.example/2"), cite("https://c.example/3", "Three"), cite("https://d.example/4", "Four")]),
    ]);
    expect(citedSources(content)).toEqual([
      { url: "https://a.example/1", title: "One" },
      { url: "https://b.example/2", title: "b.example" },
      { url: "https://c.example/3", title: "Three" },
    ]);
  });
});
