import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HINGLISH_ABUSE } from "../../../safety/blocked-words.js";
import { clearAgentRuntimeForTests } from "../../runtime.js";
import { contentWorld, perform, picture, press, refusal, step, takeBack, type ContentWorld } from "./testing/harness.js";

vi.mock("../../../safe-url.js", async (original) => {
  const real = await original<{ isSafePublicUrl(url: string): Promise<boolean> }>();
  return { ...real, isSafePublicUrl: async (url: string) => /^https:\/\/cdn\.example\.com\//.test(url) || real.isSafePublicUrl(url) };
});
vi.mock("../../../../config/save-settings.js", async (original) => ({ ...(await original<object>()), persistGuildSettings: (await import("./testing/settings.js")).saveInPlace }));

let w: ContentWorld;
beforeEach(() => {
  w = contentWorld();
});
afterEach(() => {
  clearAgentRuntimeForTests();
  vi.restoreAllMocks();
});

const change = (setting: string, value: string) => ({ setting, value });

describe("server_setting", () => {
  it("raises verification and the content filter at once", async () => {
    for (const [setting, value, key, level] of [
      ["verification", "high", "verification_level", 3],
      ["content_filter", "all", "explicit_content_filter", 2],
    ] as const) {
      const done = await perform(w, "server_setting", w.members.admin, change(setting, value));
      expect(done.prepared).toMatchObject({ risk: "low", effect: { raises: true, lowers: false } });
      const call = w.rest.calls.filter((c) => c.method === "PATCH").at(-1)!;
      expect(call).toMatchObject({ body: { [key]: level }, reason: expect.stringMatching(/^ZARU AI · /) });
      // taking the protection down again waits for a card
      expect(await press(w, done.row!.id, w.members.admin)).toMatchObject({ ok: true, prepared: { risk: "confirm" } });
    }
  });

  it("needs a card to lower either, and the Undo raises it again at once", async () => {
    await perform(w, "server_setting", w.members.admin, change("verification", "highest"));
    const done = await perform(w, "server_setting", w.members.admin, change("verification", "low"));
    expect(done.prepared).toMatchObject({ risk: "confirm", effect: { lowers: true }, summary: expect.stringContaining("now highest") });
    const back = await takeBack(w, done.row!.id, w.members.admin);
    expect(back.prepared.risk).toBe("low");
    expect(w.guildRaw.verification_level).toBe(4);
  });

  it("needs a card for everything else", async () => {
    w.guild.features = ["COMMUNITY"] as never;
    const attachments = [picture(w.members.admin)];
    for (const [setting, value] of [["name", "New name"], ["notifications", "all"], ["system_channel", "staff"], ["rules_channel", "general"], ["updates_channel", "staff"], ["icon", ""]] as const) {
      if (setting === "notifications") w.guild.defaultMessageNotifications = 1;
      expect((await step(w, "server_setting", w.members.admin, change(setting, value), { attachments })).risk).toBe("confirm");
    }
  });

  it("takes only the picture types Discord takes for an icon", async () => {
    const icon = (contentType: string) => step(w, "server_setting", w.members.admin, change("icon", ""), { attachments: [picture(w.members.admin, { contentType })] });
    expect((await icon("image/gif")).risk).toBe("confirm");
    await expect(icon("image/webp")).rejects.toThrow(/only PNG, JPG, GIF/);
  });

  it("says on the card which picture becomes the icon", async () => {
    const icon = async (value: string) => (await step(w, "server_setting", w.members.admin, change("icon", value), { attachments: [picture(w.members.admin)] })).summary;
    for (const value of ["", "cat.png", picture(w.members.admin).url]) expect(await icon(value), value).toBe("change the server icon to your attached picture");
    expect(await icon("https://cdn.example.com/logos/new.png?sig=abc")).toBe('change the server icon to the picture at "cdn.example.com/logos/new.png"');
    // a long address is cut, still inside its quotes
    expect(await icon(`https://cdn.example.com/${"a".repeat(500)}.png`)).toMatch(/^change the server icon to the picture at "cdn\.example\.com\/a+…"$/);
  });

  it("puts a name or a channel back, unless it changed since", async () => {
    const old = w.guild.name;
    const done = await perform(w, "server_setting", w.members.admin, change("name", "Night Owls"));
    expect(done.prepared.text).toBe("Night Owls");
    await takeBack(w, done.row!.id, w.members.admin);
    expect(w.guildRaw.name).toBe(old);
    const channel = await perform(w, "server_setting", w.members.admin, change("system_channel", "general"));
    await takeBack(w, channel.row!.id, w.members.admin);
    expect(w.guildRaw.system_channel_id).toBeNull();
    const again = await perform(w, "server_setting", w.members.admin, change("name", "Night Owls"));
    w.guild.name = "Someone's name";
    expect(await press(w, again.row!.id, w.members.admin)).toMatchObject({ ok: false, error: expect.stringContaining("Changed since") });
  });

  it("shows a typed name in quotes that nothing in it can end", async () => {
    const old = w.guild.name;
    const done = await perform(w, "server_setting", w.members.admin, change("name", 'The "Night" Owls'));
    expect(done.prepared.summary).toBe(`set the server name to "The 'Night' Owls"`);
    expect(done.outcome!.summary).toBe(`the server name is now "The 'Night' Owls"`);
    // the name itself is saved as it was typed
    expect(w.guildRaw.name).toBe('The "Night" Owls');
    const back = await takeBack(w, done.row!.id, w.members.admin);
    expect([back.prepared.summary, back.outcome!.summary]).toEqual([`put the server name back to "${old}"`, `put the server name back to "${old}"`]);
  });

  it("checks every value", async () => {
    expect(await refusal(w, "server_setting", w.members.admin, change("name", "x"))).toMatch(/2 to 100/);
    expect(await refusal(w, "server_setting", w.members.admin, change("name", "Free https://dlscord-gift.com"))).toMatch(/scam/);
    expect(await refusal(w, "server_setting", w.members.admin, change("verification", "extreme"))).toMatch(/one of none/);
    expect(await refusal(w, "server_setting", w.members.admin, change("rules_channel", "general"))).toMatch(/Community/);
    expect(await refusal(w, "server_setting", w.members.admin, change("icon", ""))).toMatch(/attach/i);
    for (const value of ["http://example.com/a.png", "https://127.0.0.1/a.png"]) expect(await refusal(w, "server_setting", w.members.admin, change("icon", value))).toMatch(/public https/);
    expect(await refusal(w, "server_setting", w.members.admin, change("icon", ""), { attachments: [picture(w.members.member)] })).toMatch(/attach/i);
    expect(await refusal(w, "server_setting", w.members.mod, change("name", "New name"))).toMatch(/admin|Manage Server/i);
  });
});

describe("block_words", () => {
  const words = (action: string, ...list: string[]) => ({ action, words: list });
  const now = () => w.live().moderation.blockedWords;
  beforeEach(() => {
    now().push("alpha", "beta", "*gamma*");
  });

  it("adds at once and removes again", async () => {
    const done = await perform(w, "block_words", w.members.admin, words("add", "Delta", "alpha"));
    expect(done.prepared).toMatchObject({ risk: "low", effect: { raises: true }, input: { add: ["delta"], drop: [] } });
    expect(now()).toEqual(["alpha", "beta", "*gamma*", "delta"]);
    // a word blocked by someone else meanwhile stays
    now().push("later");
    await takeBack(w, done.row!.id, w.members.admin);
    expect(now()).toEqual(["alpha", "beta", "*gamma*", "later"]);
  });

  it("names the words it adds", async () => {
    expect((await step(w, "block_words", w.members.admin, words("add", "Delta", "alpha", "*eps*"))).warnings).toEqual(["ℹ️ New blocked words: ||delta|| ||*eps*||."]);
  });

  it("clears only the words its card listed", async () => {
    const done = await perform(w, "block_words", w.members.admin, words("clear"), {}, () => now().splice(0, 1, "later"));
    expect(done.executed.ok).toBe(false);
    expect(now()).toEqual(["later", "beta", "*gamma*"]);
  });

  it("asks before an Undo takes out a word when the list changed since", async () => {
    const done = await perform(w, "block_words", w.members.admin, words("add", "delta"));
    expect(await press(w, done.row!.id, w.members.admin)).toMatchObject({ ok: true, prepared: { risk: "low" } });
    for (const action of ["remove", "add"]) await perform(w, "block_words", w.members.owner, words(action, "delta"));
    expect(await press(w, done.row!.id, w.members.admin)).toMatchObject({ ok: true, prepared: { risk: "confirm", warnings: [expect.stringContaining("||delta||")] } });
  });

  it("writes Discord's own rule in the asker's name", async () => {
    await perform(w, "block_words", w.members.admin, words("add", "delta"));
    const rule = w.rest.find("POST", /\/auto-moderation\/rules$/)!;
    expect(rule.body.trigger_metadata.keyword_filter).toContain("delta");
    expect(rule.reason).toMatch(new RegExp(`^ZARU AI · ${w.members.admin.id} · `));
  });

  it("says what Discord answered when it refuses the rule, and that chat doesn't follow the list yet", async () => {
    w.rest.fail("POST", /\/auto-moderation\/rules$/, 50013, "Missing Permissions");
    const done = await perform(w, "block_words", w.members.admin, words("add", "delta"));
    expect(done.outcome!.summary).toBe("added 1 blocked word. The list is saved, but Discord refused its AutoMod rule (Missing Permissions), so chat doesn't follow the new list yet");
    expect(now()).toContain("delta");
  });

  it("removes and clears on a card that lists every word that goes", async () => {
    const one = await step(w, "block_words", w.members.admin, words("remove", "beta", "nothere"));
    expect(one).toMatchObject({ risk: "confirm", count: 1, effect: { lowers: true }, input: { drop: ["beta"] } });
    expect(one.warnings).toEqual([expect.stringContaining("||beta||"), expect.stringContaining("isn't on the list")]);
    const done = await perform(w, "block_words", w.members.admin, words("clear"));
    expect(done.prepared).toMatchObject({ risk: "confirm", count: 3, warnings: [expect.stringMatching(/\|\|alpha\|\| \|\|beta\|\| \|\|\*gamma\*\|\|/)] });
    expect(now()).toEqual([]);
    const back = await takeBack(w, done.row!.id, w.members.admin);
    expect(back.prepared.risk).toBe("low");
    expect(now()).toEqual(["alpha", "beta", "*gamma*"]);
  });

  it("finds a word that is saved with stars around it when it is named without them", async () => {
    now().push("*delta", "beta*");
    const ready = await step(w, "block_words", w.members.admin, words("remove", "gamma", "delta", "beta", "nothere"));
    // "beta" is there by itself, so only that one goes; one word isn't on the list in any form
    expect(ready).toMatchObject({ count: 3, input: { drop: ["*gamma*", "*delta", "beta"] } });
    expect(ready.warnings).toEqual([expect.stringContaining("||*gamma*||"), "1 word you named isn't on the list."]);
    // two forms of the same word both go, named twice or not, and nobody is told a word was missing
    now().push("*delta*");
    const both = await perform(w, "block_words", w.members.admin, words("remove", "delta", "*delta"));
    expect(both.prepared).toMatchObject({ input: { drop: ["*delta", "*delta*"] }, warnings: [expect.any(String)] });
    expect(now()).toEqual(["alpha", "beta", "*gamma*", "beta*"]);
  });

  it("resets on a card when that drops the server's own words, at once when it only adds", async () => {
    expect(await step(w, "block_words", w.members.admin, words("reset_default"))).toMatchObject({ risk: "confirm", count: 3, warnings: [expect.stringContaining("||alpha||")] });
    now().length = 0;
    const done = await perform(w, "block_words", w.members.admin, words("reset_default"));
    expect(done.prepared.risk).toBe("low");
    expect(now().length).toBeGreaterThan(5);
    expect(now().length).toBeLessThanOrEqual(HINGLISH_ABUSE.length);
  });

  it("reads every word as a word, not as a command to clear the list", async () => {
    now().push("all");
    await perform(w, "block_words", w.members.admin, words("remove", "all"));
    expect(now()).toEqual(["alpha", "beta", "*gamma*"]);
    await perform(w, "block_words", w.members.admin, words("add", "default"));
    expect(now()).toEqual(["alpha", "beta", "*gamma*", "default"]);
  });

  it("refuses what changes nothing", async () => {
    expect(await refusal(w, "block_words", w.members.admin, words("add", "alpha"))).toMatch(/already blocked/);
    expect(await refusal(w, "block_words", w.members.admin, words("remove", "zeta"))).toMatch(/on the blocked list/);
    expect(await refusal(w, "block_words", w.members.admin, words("add"))).toMatch(/which words/);
    now().length = 0;
    expect(await refusal(w, "block_words", w.members.admin, words("clear"))).toMatch(/already empty/);
  });
});
