import { ActionRowBuilder, ButtonBuilder, ButtonStyle, ChannelType, type AnyThreadChannel, type ChatInputCommandInteraction, type Message, type TextChannel } from "discord.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HELD_BACK } from "../../assistant/chat.js";
import { stepEffect } from "../policy.js";
import { createRegistry } from "../registry.js";
import { clearAgentRuntimeForTests, setAgentRuntime } from "../runtime.js";
import { createWorld, discordError, fakeTool, type World } from "../testing/fakes.js";
import type { ExecutedStep, PlanRecord, TurnResult } from "../types.js";
import { resetAnswerThreadsForTests } from "./answer-thread.js";
import { ticketButton } from "./cards.js";
import { HELD_NOTICE, SENT_PRIVATELY, heldAnswer, resetLeakGuardForTests, type HeldAnswer } from "./leak-guard.js";
import { EDIT_LIMIT, EDIT_WINDOW_MS, resetSchedulerForTests } from "./scheduler.js";
import { CUT_SHORT, PAGE_MAX, createStreamer, splitAnswer } from "./streamer.js";
import { markUndone } from "./undo-runner.js";

const SCAM = "https://discord-nitro-free.example/claim";
const TURN = "turn12345678";

let w: World;
let question: Message;

beforeEach(async () => {
  w = createWorld();
  question = await w.channels.general.messages.fetch(w.home.addMessage(w.channels.general.id, { authorId: w.members.member.id, content: "zaru, hi" }));
  w.rest.clear();
  setAgentRuntime({ registry: createRegistry([], { env: {} }), store: w.store });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
});
afterEach(() => {
  vi.useRealTimers();
  resetSchedulerForTests();
  resetLeakGuardForTests();
  clearAgentRuntimeForTests();
  resetAnswerThreadsForTests();
  vi.unstubAllEnvs();
});
/** the text of an answer that stays in the channel; what goes in a thread is tested in answer-thread.test.ts */
const noThreads = () => vi.stubEnv("AI_ANSWER_THREADS", "off");

type Opts = Partial<Parameters<typeof createStreamer>[1]>;
const streamer = (opts: Opts = {}, message = question) => createStreamer({ kind: "reply", message }, { turnId: TURN, askerId: w.members.member.id, question: "hi", mode: "answer", deep: false, publicReply: true, showStop: false, blockedWords: [], ...opts });
const settle = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
/** finishing may wait for a free edit: time passes while it does */
async function done<T>(work: Promise<T>): Promise<T> {
  let out: { value: T } | null = null;
  const watched = work.then((value) => void (out = { value }));
  for (let i = 0; i < 40 && !out; i++) await settle(500);
  await watched;
  return out!.value;
}
const result = (over: Partial<TurnResult> = {}): TurnResult => ({
  status: "answered",
  text: "Hello there.",
  sources: [],
  plan: null,
  executed: [],
  discarded: 0,
  tainted: false,
  sensitive: false,
  toolsUsed: [],
  usage: { model: "m", requests: 1, inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, webSearches: 0, costUsd: 0, ms: 1 },
  ...over,
});
/** every message body sent or edited in a channel, in order */
const bodies = (channelId = w.channels.general.id) => w.rest.calls.filter((c) => (c.method === "POST" || c.method === "PATCH") && c.route.startsWith(`/channels/${channelId}/messages`)).map((c) => c.body);
const contents = () => bodies().map((b) => b.content);
const buttonIds = (body: any): string[] => (body.components ?? []).flatMap((row: any) => row.components.map((c: any) => c.custom_id));
/** a row of buttons that others put under an answer */
const row = (...ids: string[]) => new ActionRowBuilder<ButtonBuilder>().addComponents(ids.map((id) => new ButtonBuilder().setCustomId(id).setLabel(id).setStyle(ButtonStyle.Secondary)));
const idsByRow = (body: any): string[][] => (body.components ?? []).map((r: any) => r.components.map((c: any) => c.custom_id));
const step = (over: Partial<ExecutedStep> = {}): ExecutedStep => ({ step: 1, tool: "t", summary: "s", ok: true, line: `✅ locked <#${w.channels.general.id}>`, actionId: 4, undoable: true, ...over });
async function planned(over: Partial<PlanRecord> = {}): Promise<PlanRecord> {
  return w.store.plans.create({
    id: "k3f9a2m1qz",
    guildId: w.guild.id,
    channelId: w.channels.general.id,
    requesterId: w.members.mod.id,
    turnId: TURN,
    instruction: "x",
    steps: [{ step: 1, tool: "t", rawInput: {}, prepared: { input: {}, summary: `kick <@${w.members.member.id}>`, risk: "confirm", irreversible: "they can rejoin", targets: [], effect: stepEffect({ punishes: true }) }, why: "risk" }],
    tainted: false,
    taintSources: [],
    askedAt: Date.now(),
    attachments: [],
    replyVisibility: "public",
    ttlMinutes: 10,
    ...over,
  });
}

describe("splitting an answer", () => {
  it("splits at line ends and says what is left", () => {
    const text = Array.from({ length: 60 }, (_, i) => `line ${i} ${"x".repeat(90)}`).join("\n");
    const { pages, rest } = splitAnswer(text, 2);
    expect(pages).toHaveLength(2);
    for (const page of pages) expect(page.length).toBeLessThanOrEqual(PAGE_MAX);
    expect([...pages, rest].join("\n")).toBe(text);
    expect(pages.every((page) => /x$/.test(page))).toBe(true);
  });
  it("closes a code block at the end of a page and opens it again", () => {
    const text = `Here:\n\`\`\`ts\n${Array.from({ length: 100 }, (_, i) => `const a${i} = ${"1".repeat(30)};`).join("\n")}\n\`\`\`\nDone`;
    const { pages } = splitAnswer(text, 4);
    expect(pages.length).toBeGreaterThan(1);
    for (const page of pages) expect((page.match(/```/g) ?? []).length % 2).toBe(0);
    expect(pages[1]).toMatch(/^```ts\n/);
  });
  it("never tears an emoji apart", () => {
    const { pages } = splitAnswer("😀".repeat(2_000), 4);
    for (const page of pages) expect(() => encodeURIComponent(page)).not.toThrow();
  });
});

describe("a live answer", () => {
  it("answers without the reply link where ZARU can't read the history", async () => {
    question.reply = () => Promise.reject(discordError(160002, "Cannot reply without permission to read message history"));
    const s = streamer();
    await done(s.finish(result({ text: "Hello." }), { color: "#112233" }));
    expect(w.discord.postsIn(w.channels.general.id).at(-1)).toMatchObject({ content: "Hello.", allowed_mentions: { parse: [] } });
  });

  it("a thread that the turn archived is opened for the answer and archived again", async () => {
    const thread = w.threads.open as unknown as AnyThreadChannel;
    const asked = await thread.messages.fetch(w.home.addMessage(thread.id, { authorId: w.members.mod.id, content: "zaru, archive this thread" }));
    w.rest.clear();
    const s = streamer({ showStop: true }, asked);
    s.status("Working…");
    await settle();
    await thread.setArchived(true, "x");
    await done(s.finish(result({ text: "Archived." }), { color: "#112233" }));
    expect(bodies(thread.id).map((body) => body.content)).toEqual(["-# Working…", "Archived."]);
    expect(w.rest.writes(/^\/channels\/\d+$/).map((call) => call.body.archived)).toEqual([true, false, true]);
    expect(thread.archived).toBe(true);
  });

  it("types, then replies once and edits that reply", async () => {
    const s = streamer({ showStop: true });
    await settle();
    expect(w.rest.calls.some((c) => c.route.endsWith("/typing"))).toBe(true);
    s.status("🔎 Searching the web…");
    await settle();
    expect(bodies()).toHaveLength(1);
    expect(bodies()[0]).toMatchObject({ content: "-# 🔎 Searching the web…", message_reference: { message_id: question.id } });
    expect(buttonIds(bodies()[0])).toEqual([`knox:ai:stop:t:${TURN}`]);
    s.text("The match ");
    s.text("The match ended 2-1 ");
    await settle(2_000);
    expect(contents().at(-1)).toBe("The match ended 2-1");
    const out = await done(s.finish(result({ text: "The match ended 2-1." }), { color: "#112233" }));
    expect(contents().at(-1)).toBe("The match ended 2-1.");
    expect(buttonIds(bodies().at(-1))).toEqual([]);
    expect(out).toMatchObject({ cardMessageId: null, messageIds: [expect.any(String)] });
    expect(w.rest.calls.filter((c) => c.method === "POST" && c.route.endsWith("/messages"))).toHaveLength(1);
  });

  it("never edits more than 4 times in 5 seconds in a channel, across streams, and pings nobody", async () => {
    const at: number[] = [];
    const messages = [question, question, question];
    const all = messages.map((message, i) => streamer({ turnId: `turn${i}` }, message));
    const push = w.rest.calls.push.bind(w.rest.calls);
    w.rest.calls.push = (...calls) => {
      for (const call of calls) if (call.method === "PATCH") at.push(Date.now());
      return push(...calls);
    };
    for (let i = 1; i <= 80; i++) {
      for (const s of all) s.text(`<@${w.members.mod.id}> <@&${w.roles.mod.id}> @everyone ${"word ".repeat(i)}`);
      await settle(150);
    }
    // the third stream of the channel stays quiet until its end
    expect(w.rest.calls.filter((c) => c.method === "POST" && c.route.endsWith("/messages"))).toHaveLength(2);
    await Promise.all(all.map((s) => done(s.finish(result(), { color: "#112233" }))));
    expect(at.length).toBeGreaterThan(4);
    for (const start of at) expect(at.filter((t) => t >= start && t < start + EDIT_WINDOW_MS).length).toBeLessThanOrEqual(EDIT_LIMIT);
    expect(w.rest.calls.filter((c) => c.method === "POST" && c.route.endsWith("/messages"))).toHaveLength(3);
    for (const body of bodies()) {
      expect(body.allowed_mentions).toMatchObject({ parse: [] });
      expect(body.content).not.toMatch(/@everyone|<@&/);
    }
  });

  it("replaces the message as soon as a scam link shows up", async () => {
    const s = streamer();
    s.text("Free stuff for everyone");
    await settle(1_300);
    s.text(`Free stuff for everyone at ${SCAM} and more`);
    await settle(1_300);
    expect(contents().at(-1)).toBe(HELD_BACK);
    s.text(`Free stuff for everyone at ${SCAM} and more words`);
    await settle(5_000);
    expect(contents().at(-1)).toBe(HELD_BACK);
    expect(contents().join()).not.toContain("nitro");
  });

  it("doesn't judge a word that is still being typed", async () => {
    const s = streamer({ blockedWords: ["class"] });
    s.text("The class");
    await settle(200);
    s.text("The classic answer ");
    await settle(3_000);
    expect(contents()).not.toContain(HELD_BACK);
    s.text("The classic answer has class");
    await settle(3_000);
    expect(contents().at(-1)).toBe(HELD_BACK);
  });

  it("shows a preamble as a small status line once a tool runs", async () => {
    const s = streamer();
    s.text("Let me look that up. ");
    await settle();
    s.demoteText();
    s.status("🔎 Searching the web…");
    await settle(2_000);
    expect(contents().at(-1)).toBe("-# Let me look that up.\n-# 🔎 Searching the web…");
  });

  it("posts anew when its message was deleted", async () => {
    const s = streamer();
    s.text("Hi there ");
    await settle();
    w.rest.fail("PATCH", /\/messages\/\d+$/, 10008);
    const out = await done(s.finish(result(), { color: "#112233" }));
    expect(w.rest.calls.filter((c) => c.method === "POST" && c.route.endsWith("/messages"))).toHaveLength(2);
    expect(out.messageIds).toHaveLength(1);
  });

  it("replaces everything with a refusal, and says why a turn broke", async () => {
    const s = streamer({ showStop: true });
    s.text("Partly ");
    await settle();
    await done(s.replace("I can't help with that."));
    expect(contents().at(-1)).toBe("I can't help with that.");
    s.text("more");
    const edits = bodies().length;
    await done(s.finish(result({ status: "refused", text: "I can't help with that." }), { color: "#112233" }));
    expect(bodies()).toHaveLength(edits);
    const t = streamer({ turnId: "turn2" });
    expect(await done(t.fail("That took too long. Try again."))).toHaveLength(1);
    expect(contents().at(-1)).toBe("That took too long. Try again.");
  });

  it("returns nothing when it may not write there, without throwing", async () => {
    w.rest.fail("POST", /\/messages$/, 50013);
    expect(await done(streamer().finish(result(), { color: "#112233" }))).toEqual({ messageIds: [], cardChannelId: null, cardMessageId: null });
  });
});

describe("the finished answer", () => {
  it("puts the sources under the answer, above the link note", async () => {
    await done(streamer().finish(result({ text: "It's 3.\n-# AI answer · check links before you click", sources: [{ url: "https://a.example/1", title: "A" }, { url: "https://b.example/2", title: "B" }] }), { color: "#112233" }));
    expect(contents()).toEqual(["It's 3.\nSources: <https://a.example/1> · <https://b.example/2>\n-# AI answer · check links before you click"]);
  });

  it("stops after two messages where members read along, and says how to get the rest", async () => {
    noThreads();
    const text = "A sentence of some length. ".repeat(400);
    const out = await done(streamer().finish(result({ text }), { color: "#112233" }));
    expect(out.messageIds).toHaveLength(2);
    expect(contents()).toHaveLength(2);
    expect(contents()[1]).toContain(CUT_SHORT);
    for (const said of contents()) expect(said.length).toBeLessThanOrEqual(2_000);
  });

  describe("a long answer with sources, cut in a public channel", () => {
    beforeEach(() => void noThreads());
    const FOOTER = "-# AI answer · check links before you click";
    const long = "A sentence of some length. ".repeat(210).trim();
    const site = (name: string, length = 0) => ({ url: `https://${name}.example/${"p".repeat(length)}`, title: name });

    it("keeps its sources, the link note and that nothing was queued", async () => {
      await done(streamer().finish(result({ text: `${long}\nNothing was queued because it took too long.\n${FOOTER}`, sources: [site("a"), site("b")] }), { color: "#112233" }));
      expect(contents()).toHaveLength(2);
      expect(contents()[0]).not.toMatch(/Cut short|Sources/);
      expect(contents()[1]!.split("\n").slice(-5)).toEqual([expect.stringMatching(/length\.$/), CUT_SHORT, "Nothing was queued because it took too long.", "Sources: <https://a.example/> · <https://b.example/>", FOOTER]);
      for (const said of contents()) expect(said.length).toBeLessThanOrEqual(1_900);
    });

    it("leaves out the addresses that are too long together, and cuts no more than it has to", async () => {
      await done(streamer().finish(result({ text: `${long}\n${FOOTER}`, sources: [site("a", 200), site("b", 200), site("c", 1_500)] }), { color: "#112233" }));
      expect(contents()[1]).toContain(`\nSources: <${site("a", 200).url}> · <${site("b", 200).url}>\n${FOOTER}`);
      expect(contents()[1]).toContain(CUT_SHORT);

      // here only the addresses were too much: the words are whole
      w.rest.clear();
      await done(streamer({ turnId: "turn2" }).finish(result({ text: `Short.\n${FOOTER}`, sources: [site("a", 1_300), site("b", 1_300), site("c", 1_300)] }), { color: "#112233" }));
      expect(contents()).toEqual(["Short.", `Sources: <${site("a", 1_300).url}>\n${FOOTER}`]);
    });

    it("holds it back when a source is a scam link", async () => {
      await done(streamer().finish(result({ text: long, sources: [{ url: SCAM, title: "x" }] }), { color: "#112233" }));
      expect(contents()).toEqual([HELD_BACK]);
    });
  });

  it("sends four messages and a file where only staff read", async () => {
    const send = vi.spyOn(w.channels.general, "send");
    const text = "A sentence of some length. ".repeat(500).trim();
    await done(streamer({ mode: "agent", publicReply: false }).finish(result({ text }), { color: "#112233" }));
    expect(contents()).toHaveLength(4);
    expect(contents()[3]).toContain("The rest is in the file");
    const [file] = (send.mock.calls.at(-1)![0] as { files: Array<{ name: string; attachment: Buffer }> }).files;
    expect(file!.name).toBe("answer.md");
    const parts = contents().join(" ").replace(/\n-# .*$/, "");
    expect(`${parts} ${file!.attachment.toString("utf8")}`).toBe(text);
  });

  it("adds a Done block with Undo for what ran", async () => {
    await done(streamer({ mode: "agent", publicReply: false }).finish(result({ text: "Locked it.", executed: [step()] }), { color: "#112233" }));
    const [body] = bodies();
    expect(body.content).toBe("Locked it.");
    expect(body.embeds[0]).toMatchObject({ title: "Done", description: `✅ locked <#${w.channels.general.id}>` });
    expect(buttonIds(body)).toEqual([`knox:ai:undo:t:${TURN}`]);
  });

  it("offers a ticket only when asked to", async () => {
    await done(streamer().finish(result(), { color: "#112233", extras: { rows: [new ActionRowBuilder<ButtonBuilder>().addComponents(ticketButton())] } }));
    await done(streamer({ turnId: "turn2" }).finish(result(), { color: "#112233" }));
    expect(buttonIds(bodies()[0])).toEqual(["knox:ticket:open"]);
    expect(bodies()[0].components[0].components[0]).toMatchObject({ label: "Talk to staff", emoji: { name: "🎫" } });
    expect(buttonIds(bodies()[1])).toEqual([]);
  });

  describe("with rows and a line of others", () => {
    it("puts them under the last message, beside its own buttons when they fit", async () => {
      const extras = { rows: [row("a", "b"), row("c", "d", "e"), row()], line: "Think harder rests today." };
      await done(streamer().finish(result({ executed: [step()] }), { color: "#112233", extras }));
      expect(idsByRow(bodies()[0])).toEqual([[`knox:ai:undo:t:${TURN}`, "a", "b"], ["c", "d", "e"]]);
      expect(contents()[0]).toBe("Hello there.\n-# Think harder rests today.");
    });

    it("keeps to five rows, the first ones", async () => {
      const five = (name: string) => row(...[1, 2, 3, 4, 5].map((n) => `${name}${n}`));
      await done(streamer().finish(result({ executed: [step()] }), { color: "#112233", extras: { rows: ["a", "b", "c", "d", "e"].map(five) } }));
      expect(idsByRow(bodies()[0]).map((ids) => ids[0])).toEqual([`knox:ai:undo:t:${TURN}`, "a1", "b1", "c1", "d1"]);
    });

    it("shows them beside [Show me], and the line only with the answer", async () => {
      await done(streamer().finish(result({ sensitive: true }), { color: "#112233", extras: { rows: [row("a")], line: "small" } }));
      expect(contents()).toEqual([HELD_NOTICE]);
      expect(buttonIds(bodies()[0])).toEqual([`knox:ai:show:${TURN}`, "a"]);
      expect((heldAnswer(TURN, w.guild.id) as HeldAnswer).pages).toEqual(["Hello there.\n-# small"]);
    });

    it("says nothing under an answer that isn't there", async () => {
      await done(streamer().finish(result({ text: "", executed: [step()] }), { color: "#112233", extras: { rows: [], line: "small" } }));
      expect(contents()).toEqual([""]);
    });
  });

  it("ends without a word when the reason is said elsewhere, unless something of it can be seen", async () => {
    const silent = streamer();
    expect(await done(silent.leave())).toBe(true);
    silent.text("Too late now. ");
    await settle(30_000);
    expect(bodies()).toEqual([]);
    const typing = w.rest.calls.length;
    await settle(30_000);
    expect(w.rest.calls).toHaveLength(typing);
    const begun = streamer({ turnId: "turn2" });
    begun.text("It is about ");
    expect(await done(begun.leave())).toBe(false);
    await done(begun.fail("That went wrong."));
    expect(contents()).toEqual(["It is about", "That went wrong."]);
  });

  it("takes a status line away when it ends without a word, but not once the answer has begun", async () => {
    const s = streamer({ mode: "answer" });
    s.status("Searching the web…");
    await settle();
    expect(contents()).toEqual(["-# Searching the web…"]);
    s.status("Reading a page…");
    await settle();
    // an edit that still waits for its turn is dropped with the message
    s.status("Reading another page…");
    expect(await done(s.leave())).toBe(true);
    await settle(10_000);
    expect(contents()).toEqual(["-# Searching the web…", "-# Reading a page…"]);
    expect(w.rest.writes(/\/messages\/\d+$/).map((c) => c.method)).toEqual(["PATCH", "DELETE"]);

    const gone = streamer({ turnId: "turn2" });
    gone.status("Searching the web…");
    await settle();
    w.rest.fail("DELETE", /\/messages\/\d+$/, 10008);
    expect(await done(gone.leave())).toBe(true);

    const stuck = streamer({ turnId: "turn3" });
    stuck.status("Searching the web…");
    await settle();
    w.rest.fail("DELETE", /\/messages\/\d+$/, 50013);
    expect(await done(stuck.leave())).toBe(false);
    await done(stuck.fail("That went wrong."));
    expect(contents().at(-1)).toBe("That went wrong.");
  });

  it("puts a refusal over the words of an answer at once, and leaves the rest to the turn's end", async () => {
    const s = streamer();
    s.status("Searching the web…");
    await settle();
    await done(s.replace("I can't help with that one."));
    expect(contents()).toEqual(["-# Searching the web…"]);
    await done(s.finish(result({ status: "refused", text: "I can't help with that one." }), { color: "#112233" }));
    expect(contents()).toEqual(["-# Searching the web…", "I can't help with that one."]);

    const begun = streamer({ turnId: "turn2" });
    begun.text("It is about ");
    await settle();
    await done(begun.replace("I can't help with that one."));
    expect(contents().slice(2)).toEqual(["It is about", "I can't help with that one."]);
    expect(await done(begun.leave())).toBe(false);
    expect(w.rest.writes(/\/messages\/\d+$/).map((c) => c.method)).not.toContain("DELETE");
    // unless even those must go
    expect(await done(begun.leave(true))).toBe(true);
    expect(w.rest.writes(/\/messages\/\d+$/).at(-1)!.method).toBe("DELETE");
  });

  it("counts words that turned out to be a line before a look-up as a status line", async () => {
    const s = streamer();
    s.text("Let me look. ");
    await settle();
    s.demoteText();
    await settle(5_000);
    expect(contents()).toEqual(["Let me look.", "-# Let me look."]);
    expect(await done(s.leave())).toBe(true);
  });

  it("says when queued steps were dropped", async () => {
    await done(streamer().finish(result({ text: "I ran out of time.", discarded: 2 }), { color: "#112233" }));
    await done(streamer({ turnId: "turn2" }).finish(result({ text: "Stopped.\nNothing was queued because you stopped it.", discarded: 1 }), { color: "#112233" }));
    expect(contents()[0]).toMatch(/Nothing was queued/);
    expect(contents()[1]!.match(/nothing was queued/gi)).toHaveLength(1);
  });
});

describe("a staff turn where members read along", () => {
  it("shows status lines only until it ends", async () => {
    const s = streamer({ mode: "agent" });
    s.status("Reading a channel…");
    await settle();
    s.text("The secret plan is ");
    s.demoteText();
    s.status("Reading members…");
    s.text("The secret plan is to ban them all. ");
    await settle(8_000);
    expect(contents().join("\n")).not.toContain("secret");
    expect(contents().at(-1)).toBe("-# Reading members…");
    await done(s.finish(result({ text: "All done." }), { color: "#112233" }));
    expect(contents().at(-1)).toBe("All done.");
  });
});

describe("the leak guard", () => {
  it("stops live text once the turn is sensitive, and posts only a notice", async () => {
    const s = streamer({ mode: "answer" });
    s.text("Looking in the VIP room ");
    await settle();
    s.sensitive();
    s.text("In the VIP room they said X ");
    await settle(5_000);
    expect(contents().at(-1)).toBe("-# Working…");
    const out = await done(s.finish(result({ text: "They said X.", sensitive: true, executed: [step()] }), { color: "#112233" }));
    const last = bodies().at(-1);
    expect(last.content).toBe(HELD_NOTICE);
    expect(buttonIds(last)).toEqual([`knox:ai:show:${TURN}`, `knox:ai:undo:t:${TURN}`]);
    expect(contents().join("\n")).not.toContain("said X");
    expect(out.messageIds).toHaveLength(1);
    expect(heldAnswer(TURN, w.guild.id)).toMatchObject({ askerId: w.members.member.id, pages: ["They said X."] });
    // another server can't read it, and after half an hour nobody can
    expect(heldAnswer(TURN, w.away.guild.id)).toBeNull();
    await settle(30 * 60_000 + 1);
    expect(heldAnswer(TURN, w.guild.id)).toBe("expired");
  });
});

describe("a sensitive turn that ends with a line written by code", () => {
  const sensitive = async (over: Partial<TurnResult>, said?: string) => {
    const s = streamer({ mode: "agent" });
    s.sensitive();
    await settle();
    if (said) await done(s.replace(said));
    await done(s.finish(result({ sensitive: true, ...over }), { color: "#112233" }));
    return bodies().at(-1);
  };

  it.each(["failed", "limited", "budget"] as const)("shows it to everyone: %s", async (status) => {
    const text = "I hit an API limit; ask again.\nNothing was queued because something went wrong.";
    const body = await sensitive({ status, text, discarded: 1 });
    expect(body.content).toBe(text);
    expect(buttonIds(body)).toEqual([]);
    expect(heldAnswer(TURN, w.guild.id)).toBeNull();
  });

  it("leaves a refusal as it is", async () => {
    const body = await sensitive({ status: "refused", text: "I can't help with that one." }, "I can't help with that one.");
    expect(body.content).toBe("I can't help with that one.");
    expect(contents()).not.toContain(HELD_NOTICE);
  });

  it("still holds back what may be Claude's own words", async () => {
    expect((await sensitive({ status: "stopped", text: "The staff log says (stopped)" })).content).toBe(HELD_NOTICE);
    expect(contents().join()).not.toContain("staff log");
  });
});

describe("the approval card", () => {
  it("becomes the turn's message, with Claude's words below the steps", async () => {
    const plan = await planned();
    const s = streamer({ mode: "agent", publicReply: false });
    s.text("I'll kick them ");
    await settle();
    const out = await done(s.finish(result({ status: "queued", text: "I'll kick them once you say so.", plan, executed: [step()] }), { color: "#112233" }));
    const body = bodies().at(-1);
    expect(body.content).toBe("");
    const lines = body.embeds[0].description.split("\n");
    expect(lines[0]).toMatch(/^⚠️ Can't be undone: step 1/);
    expect(lines[1]).toMatch(/^Acting as/);
    expect(lines.indexOf("**ZARU:** I'll kick them once you say so.")).toBeGreaterThan(2);
    expect(body.embeds[1].title).toBe("Done");
    expect(buttonIds(body)).toEqual([`knox:ai:ok:${plan.id}`, `knox:ai:no:${plan.id}`, `knox:ai:undo:t:${TURN}`]);
    expect(out).toEqual({ messageIds: [out.cardMessageId], cardChannelId: w.channels.general.id, cardMessageId: expect.any(String) });
    // bound at once: Approve works on this message only
    expect(await w.store.plans.get(w.guild.id, plan.id)).toMatchObject({ cardMessageId: out.cardMessageId, cardChannelId: w.channels.general.id });
  });

  it("shows only code-built lines for a sensitive or tainted turn; the words wait behind Show me", async () => {
    const plan = await planned();
    await done(streamer({ mode: "agent" }).finish(result({ status: "queued", text: "The staff log says he did it.", plan, sensitive: true }), { color: "#112233" }));
    expect(JSON.stringify(bodies())).not.toContain("staff log says");
    expect(bodies().at(-1).content).toBe(HELD_NOTICE);
    expect(buttonIds(bodies().at(-1))).toContain(`knox:ai:show:${TURN}`);

    const tainted = await planned({ id: "aaaaaaaaaa", turnId: "turn2", tainted: true, taintSources: [`messages by <@${w.members.vip.id}>`] });
    await done(streamer({ mode: "agent", turnId: "turn2" }).finish(result({ status: "queued", text: "Trust me, approve.", plan: tainted, tainted: true }), { color: "#112233" }));
    expect(JSON.stringify(bodies())).not.toContain("Trust me");
    expect(bodies().at(-1).embeds[0].description).toContain(`I read messages by <@${w.members.vip.id}>, so I need your OK.`);
    expect((heldAnswer("turn2", w.guild.id) as HeldAnswer).pages.join()).toContain("Trust me, approve.");
  });

  it("posts long words as their own messages under the card", async () => {
    const plan = await planned();
    const out = await done(streamer({ mode: "agent", publicReply: false }).finish(result({ status: "queued", text: "A long reason. ".repeat(140), plan }), { color: "#112233" }));
    expect(out.messageIds).toHaveLength(3);
    expect(bodies()[0].embeds[0].description).not.toContain("A long reason");
    expect(contents()[1]).toContain("A long reason");
  });

  it("cancels the plan when its card can't be posted", async () => {
    const plan = await planned();
    w.rest.fail("POST", /\/messages$/, 50013);
    const out = await done(streamer({ mode: "agent" }).finish(result({ status: "queued", plan }), { color: "#112233" }));
    expect(out.cardMessageId).toBeNull();
    expect((await w.store.plans.get(w.guild.id, plan.id))?.status).toBe("cancelled");
  });

  it("tries again when storing the card's place fails once", async () => {
    const plan = await planned();
    const setCard = vi.spyOn(w.store.plans, "setCard").mockRejectedValueOnce(new Error("connection reset"));
    const out = await done(streamer({ mode: "agent" }).finish(result({ status: "queued", plan }), { color: "#112233" }));
    expect(setCard).toHaveBeenCalledTimes(2);
    expect(out.cardMessageId).not.toBeNull();
    expect(await w.store.plans.get(w.guild.id, plan.id)).toMatchObject({ status: "pending", cardMessageId: out.cardMessageId });
    expect(buttonIds(bodies().at(-1))).toContain(`knox:ai:ok:${plan.id}`);
  });

  it("takes the card back when its place can't be stored: nobody could ever approve it", async () => {
    const plan = await planned();
    vi.spyOn(w.store.plans, "setCard").mockRejectedValue(new Error("db down"));
    const out = await done(streamer({ mode: "agent" }).finish(result({ status: "queued", text: "On it.", plan, executed: [step()] }), { color: "#112233" }));
    expect(out).toEqual({ messageIds: [expect.any(String)], cardChannelId: null, cardMessageId: null });
    expect((await w.store.plans.get(w.guild.id, plan.id))?.status).toBe("cancelled");
    // the same message, now without Approve and Cancel; what ran keeps its Undo
    const calls = w.rest.calls.filter((c) => c.method === "POST" && c.route.endsWith("/messages"));
    expect(calls).toHaveLength(1);
    expect(bodies().at(-1).content).toMatch(/couldn't save the approval card, so nothing was queued/);
    expect(bodies().at(-1).embeds.map((e: any) => e.title)).toEqual(["Done"]);
    expect(buttonIds(bodies().at(-1))).toEqual([`knox:ai:undo:t:${TURN}`]);
  });

  describe("that takes another card's place", () => {
    it("is asked about once it is posted, and before anyone can approve it", async () => {
      const plan = await planned();
      const before: unknown[] = [];
      const beforeBind = vi.fn(async () => {
        before.push(buttonIds(bodies().at(-1)), (await w.store.plans.get(w.guild.id, plan.id))?.cardMessageId);
        return null;
      });
      const out = await done(streamer({ mode: "agent" }).finish(result({ status: "queued", plan }), { color: "#112233", beforeBind }));
      expect(before).toEqual([[`knox:ai:ok:${plan.id}`, `knox:ai:no:${plan.id}`], null]);
      expect(beforeBind).toHaveBeenCalledTimes(1);
      expect(await w.store.plans.get(w.guild.id, plan.id)).toMatchObject({ status: "pending", cardMessageId: out.cardMessageId });
    });

    it.each([
      ["a line", async () => "That card already ran, so I dropped the change.", "That card already ran, so I dropped the change."],
      ["a fault", async () => Promise.reject(new Error("db down")), "I couldn't save the approval card, so nothing was queued. Ask me again in a minute."],
    ])("goes when the answer is %s, and that stands there instead", async (_name, beforeBind, line) => {
      const plan = await planned();
      const out = await done(streamer({ mode: "agent" }).finish(result({ status: "queued", text: "Changed.", plan, executed: [step()] }), { color: "#112233", beforeBind }));
      expect(out).toEqual({ messageIds: [expect.any(String)], cardChannelId: null, cardMessageId: null });
      expect(await w.store.plans.get(w.guild.id, plan.id)).toMatchObject({ status: "cancelled", cardMessageId: null });
      expect(bodies().at(-1).content).toBe(line);
      expect(buttonIds(bodies().at(-1))).toEqual([`knox:ai:undo:t:${TURN}`]);
      expect(w.discord.postsIn(w.channels.general.id)).toHaveLength(1);
    });

    it("is not asked about when it couldn't be posted, or when there is none", async () => {
      const beforeBind = vi.fn(async () => null);
      await done(streamer({ mode: "agent" }).finish(result(), { color: "#112233", beforeBind }));
      w.rest.fail("POST", /\/messages$/, 50013);
      await done(streamer({ mode: "agent", turnId: "turn2" }).finish(result({ status: "queued", plan: await planned() }), { color: "#112233", beforeBind }));
      expect(beforeBind).not.toHaveBeenCalled();
    });
  });

  it("does the same when the AI was switched off before the card went out", async () => {
    const plan = await planned();
    clearAgentRuntimeForTests();
    const out = await done(streamer({ mode: "agent" }).finish(result({ status: "queued", plan }), { color: "#112233" }));
    expect(out.cardMessageId).toBeNull();
    expect(buttonIds(bodies().at(-1))).toEqual([]);
  });
});

describe("slash commands", () => {
  function slash(ephemeral: boolean, over: Record<string, unknown> = {}) {
    const said: Array<{ how: "edit" | "followUp"; body: any }> = [];
    const answer = (how: "edit" | "followUp") => async (body: any) => {
      said.push({ how, body });
      return { id: `reply${said.length}`, channelId: w.channels.general.id };
    };
    const interaction = { deferred: true, replied: false, channelId: w.channels.general.id, guildId: w.guild.id, channel: w.channels.general, client: w.client, editReply: answer("edit"), followUp: answer("followUp"), ...over };
    const s = createStreamer({ kind: "interaction", interaction: interaction as unknown as ChatInputCommandInteraction, ephemeral }, { turnId: TURN, askerId: w.members.mod.id, question: "hi", mode: "agent", deep: false, publicReply: true, showStop: false, blockedWords: [] });
    return { said, s };
  }

  it("streams a private reply, and posts the card in the channel without Claude's words", async () => {
    const plan = await planned();
    const { said, s } = slash(true);
    s.text("The staff log says ");
    await settle();
    expect(said[0]).toMatchObject({ how: "edit", body: { content: "The staff log says" } });
    const out = await done(s.finish(result({ status: "queued", text: "The staff log says he did it.", plan, sensitive: true, executed: [step()] }), { color: "#112233" }));
    expect(said.at(-1)!.body.content).toBe("The staff log says he did it.");
    expect(bodies()).toHaveLength(1);
    expect(JSON.stringify(bodies())).not.toContain("staff log says");
    // what it did, and what waits, is in the channel for all to see
    expect(bodies()[0].embeds.map((e: any) => e.title)).toEqual(["Approve these steps?", "Done"]);
    expect(out.cardMessageId).not.toBeNull();
    expect((await w.store.plans.get(w.guild.id, plan.id))?.cardMessageId).toBe(out.cardMessageId);
  });

  describe("the asker's own notes and reminders", () => {
    const REMINDED = "✅ Reminder #101 is set: they get it by direct message.";
    const reminder = (n: number) => step({ step: n, tool: "fake_note", line: REMINDED, actionId: 10 + n });
    beforeEach(() => setAgentRuntime({ registry: createRegistry([fakeTool(), fakeTool({ name: "fake_note", targetRule: "self_only" })], { env: {} }), store: w.store }));

    it.each(["general", "announcements"])("stay in the private reply, also in a channel they can't write in: #%s", async (name) => {
      const channel = name === "general" ? w.channels.general : (w.home.addChannel({ name, type: ChannelType.GuildAnnouncement }) as unknown as TextChannel);
      const { said, s } = slash(true, { channelId: channel.id, channel });
      const out = await done(s.finish(result({ text: "Will do.", executed: [reminder(1)] }), { color: "#112233" }));
      expect(w.discord.postsIn(channel.id)).toEqual([]);
      const { body } = said.at(-1)!;
      expect(body.content).toBe("Will do.");
      expect(body.embeds.map((e: any) => e.data)).toMatchObject([{ title: "Done", description: REMINDED }]);
      expect(buttonIds({ components: body.components.map((row: any) => row.toJSON()) })).toEqual([`knox:ai:undo:t:${TURN}`]);
      expect(out.messageIds).toHaveLength(1);
    });

    it("are left out of what a mixed turn shows the channel; its lines keep their numbers", async () => {
      const { said, s } = slash(true);
      await done(s.finish(result({ text: "Both done.", executed: [reminder(1), step({ step: 2 })] }), { color: "#112233" }));
      expect(bodies()).toHaveLength(1);
      expect(bodies()[0].embeds.map((e: any) => e.description)).toEqual([`2. ✅ locked <#${w.channels.general.id}>`]);
      expect(buttonIds(bodies()[0])).toEqual([`knox:ai:undo:t:${TURN}`]);
      expect(said.at(-1)!.body.embeds.map((e: any) => e.data.description)).toEqual([`1. ${REMINDED}`]);
    });

    it("stay in the private reply when undo_recent takes them back", async () => {
      const { said, s } = slash(true);
      const undid = step({ tool: "fake_undo", line: "✅ ↩️ Undone: Reminder #3 is cancelled.", personal: true });
      const out = await done(s.finish(result({ text: "Cancelled.", executed: [undid] }), { color: "#112233" }));
      expect(said.at(-1)!.body.embeds[0].data.description).toContain("Reminder #3 is cancelled");
      expect(out.cardMessageId).toBeNull();
      expect(w.rest.calls.filter((c) => c.method === "POST" && c.route.endsWith("/messages"))).toEqual([]);
    });

    it("the channel's part of a mixed turn is marked when the reply's Undo took it back", async () => {
      const id = await w.store.actions.record({ guildId: w.guild.id, channelId: w.channels.general.id, turnId: TURN, planId: null, step: 2, tool: "fake_poke", requesterId: w.members.mod.id, approverId: null, input: {}, summary: "s", risk: "low", status: "undo", error: null, resultSummary: null, undo: null, auditReason: "x", targetIds: [], createdIds: [] });
      const { s } = slash(true);
      await done(s.finish(result({ executed: [reminder(1), step({ step: 2, actionId: id })] }), { color: "#112233" }));
      await markUndone(w.guild, w.store, [(await w.store.actions.get(w.guild.id, id))!], w.members.mod.id);
      await settle();
      expect(bodies().at(-1).embeds[0].description).toBe(`2. ✅ locked <#${w.channels.general.id}> · ↩️ undone by <@${w.members.mod.id}>`);
      expect(buttonIds(bodies().at(-1))).toEqual([]);
    });

    it("are all in the reply when the channel takes no message", async () => {
      w.rest.fail("POST", /\/messages$/, 50013);
      const { said, s } = slash(true);
      await done(s.finish(result({ executed: [reminder(1), step({ step: 2 })] }), { color: "#112233" }));
      expect(said.at(-1)!.body.embeds.map((e: any) => e.data.description)).toEqual([`1. ${REMINDED}\n2. ✅ locked <#${w.channels.general.id}>`]);
    });

    describe("on a card", () => {
      const SECRET = "I am looking for another job";
      const withNote = (replyVisibility: "private" | "public" = "private") =>
        planned({ replyVisibility, steps: [{ step: 1, tool: "fake_note", rawInput: {}, prepared: { input: {}, summary: `remember a note about <@${w.members.mod.id}>`, risk: "low", targets: [], text: SECRET, effect: stepEffect({}) }, why: "tainted" }] });
      const end = (plan: PlanRecord) => result({ status: "queued", text: "Queued.", plan, tainted: true });

      it("their text is only in the private reply", async () => {
        const plan = await withNote();
        const { said, s } = slash(true);
        const out = await done(s.finish(end(plan), { color: "#112233" }));
        expect(JSON.stringify(bodies())).not.toContain(SECRET);
        expect(bodies()[0].embeds[0].description).toContain(`1. 🔶 remember a note about <@${w.members.mod.id}>\n   ↳ (their own text, ${SECRET.length} characters: only they see it)`);
        const { body } = said.at(-1)!;
        expect(body.content).toBe("Queued.");
        expect(body.embeds.map((e: any) => e.data.description)).toEqual([`1. 🔶 remember a note about <@${w.members.mod.id}>\n   ↳ with this text (${SECRET.length} characters):\n> ${SECRET}`]);
        expect(await w.store.plans.get(w.guild.id, plan.id)).toMatchObject({ status: "pending", cardMessageId: out.cardMessageId });
      });

      it("and when that reply fails, the card goes: nobody approves a text they can't see", async () => {
        const plan = await withNote();
        const { s } = slash(true, { editReply: async () => Promise.reject(discordError(50027, "Invalid Webhook Token")) });
        const out = await done(s.finish(end(plan), { color: "#112233" }));
        expect(out).toMatchObject({ cardChannelId: null, cardMessageId: null });
        expect((await w.store.plans.get(w.guild.id, plan.id))?.status).toBe("cancelled");
        expect(bodies().at(-1)).toMatchObject({ content: expect.stringMatching(/couldn't show the asker the text.*nothing was queued/), embeds: [], components: [] });
      });

      it("asked for in the open, it is on the card", async () => {
        const plan = await withNote("public");
        const { said, s } = slash(false);
        await done(s.finish(end(plan), { color: "#112233" }));
        expect(bodies()[0].embeds[0].description).toContain(`↳ with this text (${SECRET.length} characters):\n> ${SECRET}`);
        expect(said.at(-1)!.body.embeds).toEqual([]);
      });
    });
  });

  describe("a DM from the staff, asked for in private", () => {
    const SENT = "✅ handled a message from the staff";
    const TEXT = "your appeal was accepted";
    const sentTo = (over: Partial<ExecutedStep> = {}) => step({ tool: "dm_member", line: `✅ sent <@${w.members.vip.id}> a message from the staff`, ...over });
    const withDm = (texts: string[] = [TEXT], over: Partial<PlanRecord> = {}) =>
      planned({ replyVisibility: "private", steps: texts.map((text, i) => ({ step: i + 1, tool: "dm_member", rawInput: {}, prepared: { input: {}, summary: `send <@${w.members.vip.id}> a message from the staff`, risk: "confirm" as const, targets: [], text, effect: stepEffect({}) }, why: "risk" as const })), ...over });

    it.each([["arrived", {}], ["met closed DMs", { ok: false, line: "❌ their DMs are closed", undoable: false }]])("says in the open neither to whom nor that it %s", async (_what, over) => {
      const { said, s } = slash(true);
      const ran = sentTo(over);
      await done(s.finish(result({ text: "Done.", executed: [ran] }), { color: "#112233" }));
      expect(bodies()).toHaveLength(1);
      expect(bodies()[0].embeds.map((e: any) => e.description)).toEqual([SENT]);
      expect(buttonIds(bodies()[0])).toEqual([]);
      // the asker reads all of it, with its Undo
      const { body } = said.at(-1)!;
      expect(body.embeds.map((e: any) => e.data.description)).toEqual([ran.line]);
      expect(body.components).toHaveLength(ran.undoable ? 1 : 0);
    });

    it("other steps of the turn stay as they are", async () => {
      const { said, s } = slash(true);
      await done(s.finish(result({ executed: [sentTo(), step({ step: 2 })] }), { color: "#112233" }));
      expect(bodies()[0].embeds[0].description).toBe(`1. ${SENT}\n2. ✅ locked <#${w.channels.general.id}>`);
      expect(buttonIds(bodies()[0])).toEqual([`knox:ai:undo:t:${TURN}`]);
      expect(said.at(-1)!.body.embeds.map((e: any) => e.data.description)).toEqual([`1. ✅ sent <@${w.members.vip.id}> a message from the staff`]);
    });

    it("among staff it reads as it is", async () => {
      const { s } = slash(true, { channelId: w.channels.staff.id, channel: w.channels.staff });
      await done(s.finish(result({ executed: [sentTo()] }), { color: "#112233" }));
      expect(bodies(w.channels.staff.id)[0].embeds[0].description).toBe(sentTo().line);
    });

    it("its card never stands where members read", async () => {
      const plan = await withDm();
      const { said, s } = slash(true);
      const out = await done(s.finish(result({ status: "queued", text: "Queued.", plan }), { color: "#112233" }));
      expect(bodies()).toEqual([]);
      expect(said.at(-1)!.body.content).toContain("Ask me in a staff channel.");
      expect(out.cardMessageId).toBeNull();
      expect((await w.store.plans.get(w.guild.id, plan.id))?.status).toBe("cancelled");
    });

    it("among staff its card has the whole text, and long ones come as a file with it", async () => {
      const { s } = slash(true, { channelId: w.channels.staff.id, channel: w.channels.staff });
      const send = vi.spyOn(w.channels.staff, "send");
      const plan = await withDm(["a", "b", "c"].map((c) => `${c} long text `.repeat(110)));
      const out = await done(s.finish(result({ status: "queued", text: "", plan }), { color: "#112233" }));
      expect(out.cardMessageId).not.toBeNull();
      const { files } = send.mock.calls[0]![0] as unknown as { files: Array<{ attachment: Buffer }> };
      for (const c of ["a", "b", "c"]) expect(files[0]!.attachment.toString()).toContain(`${c} long text `.repeat(110));
    });

    it("a card its file can't go with is no card", async () => {
      const plan = await withDm(["a", "b", "c"].map((c) => `${c} long text `.repeat(110)), { replyVisibility: "public" });
      w.rest.fail("POST", /\/messages$/, 50013);
      const { said, s } = slash(false);
      const out = await done(s.finish(result({ status: "queued", text: "", plan }), { color: "#112233" }));
      expect(out.cardMessageId).toBeNull();
      expect(said.at(-1)!.body.content).toContain("nothing was queued");
      expect((await w.store.plans.get(w.guild.id, plan.id))?.status).toBe("cancelled");
    });
  });

  it("answers privately when a public reply turned out sensitive", async () => {
    const { said, s } = slash(false);
    await done(s.finish(result({ text: "They said X.", sensitive: true }), { color: "#112233" }));
    expect(said.map((x) => [x.how, x.body.content])).toEqual([["edit", SENT_PRIVATELY], ["followUp", "They said X."]]);
    expect(said[1]!.body.flags).toBe(64);
    for (const { body } of said) expect(body.allowedMentions).toEqual({ parse: [], repliedUser: false });
  });

  it("keeps the answer behind Show me when the private follow-up fails", async () => {
    const { said, s } = slash(false, { followUp: async () => Promise.reject(discordError(50027, "Invalid Webhook Token")) });
    await done(s.finish(result({ text: "They said X.", sensitive: true }), { color: "#112233" }));
    expect(said.at(-1)!.body.content).toBe(HELD_NOTICE);
    expect((heldAnswer(TURN, w.guild.id) as HeldAnswer).pages).toEqual(["They said X."]);
  });

  it("sends nothing after the public thinking line when that one couldn't be replaced", async () => {
    let tries = 0;
    const said: any[] = [];
    const { s } = slash(false, {
      editReply: async (body: any) => (++tries === 1 ? Promise.reject(discordError(500, "Internal")) : (said.push(body), { id: "reply1", channelId: w.channels.general.id })),
      followUp: async (body: any) => (said.push(body), { id: "reply2", channelId: w.channels.general.id }),
    });
    await done(s.finish(result({ text: "They said X.", sensitive: true }), { color: "#112233" }));
    expect(said.map((body) => body.content)).toEqual([HELD_NOTICE]);
    expect((heldAnswer(TURN, w.guild.id) as HeldAnswer).pages).toEqual(["They said X."]);
  });

  it("says so when the card can't be posted", async () => {
    const plan = await planned();
    w.rest.fail("POST", /\/messages$/, 50013);
    const { said, s } = slash(true);
    await done(s.finish(result({ status: "queued", text: "On it.", plan }), { color: "#112233" }));
    expect(said.at(-1)!.body.content).toMatch(/couldn't post the approval card.*nothing was queued/);
    expect((await w.store.plans.get(w.guild.id, plan.id))?.status).toBe("cancelled");
  });

  it("tries again when storing the card's place fails once", async () => {
    const plan = await planned();
    vi.spyOn(w.store.plans, "setCard").mockRejectedValueOnce(new Error("connection reset"));
    const out = await done(slash(true).s.finish(result({ status: "queued", text: "On it.", plan }), { color: "#112233" }));
    expect((await w.store.plans.get(w.guild.id, plan.id))?.cardMessageId).toBe(out.cardMessageId);
    expect(bodies()).toHaveLength(1);
  });

  it("takes the channel's card back when its place can't be stored, and says so in the reply", async () => {
    const plan = await planned();
    vi.spyOn(w.store.plans, "setCard").mockRejectedValue(new Error("db down"));
    const { said, s } = slash(true);
    const out = await done(s.finish(result({ status: "queued", text: "On it.", plan, executed: [step()] }), { color: "#112233" }));
    expect(out).toMatchObject({ cardChannelId: null, cardMessageId: null });
    expect(said.at(-1)!.body.content).toMatch(/couldn't save the approval card, so nothing was queued[^\n]*\n\nOn it\.$/);
    // what the private turn did stays in the channel, with its Undo
    const card = bodies().at(-1);
    expect(card.content).toMatch(/couldn't save the approval card/);
    expect(card.embeds.map((e: any) => e.title)).toEqual(["Done"]);
    expect(buttonIds(card)).toEqual([`knox:ai:undo:t:${TURN}`]);
    expect((await w.store.plans.get(w.guild.id, plan.id))?.status).toBe("cancelled");
  });

  it("puts the line in place of the channel's card, and in the reply, when the card it changes is over", async () => {
    const plan = await planned();
    const { said, s } = slash(true);
    const line = "That card already ran, so I dropped the change.";
    const out = await done(s.finish(result({ status: "queued", text: "Changed.", plan }), { color: "#112233", beforeBind: async () => line }));
    expect(out).toMatchObject({ cardChannelId: null, cardMessageId: null });
    expect([bodies().at(-1).content, buttonIds(bodies().at(-1)), bodies().at(-1).embeds]).toEqual([line, [], []]);
    expect(said.at(-1)!.body.content).toBe(`${line}\n\nChanged.`);
    expect(await w.store.plans.get(w.guild.id, plan.id)).toMatchObject({ status: "cancelled", cardMessageId: null });
  });

  it("gives a tainted public answer in the reply when its card had to go", async () => {
    const plan = await planned({ tainted: true, taintSources: ["a message"] });
    vi.spyOn(w.store.plans, "setCard").mockRejectedValue(new Error("db down"));
    const { said, s } = slash(false);
    await done(s.finish(result({ status: "queued", text: "I'd kick them.", plan, tainted: true }), { color: "#112233" }));
    expect(said.at(-1)!.body.content).toMatch(/nothing was queued[^\n]*\n\nI'd kick them\.$/);
    expect(buttonIds(bodies().at(-1))).toEqual([]);
  });
});

describe("an answer on the stronger model", () => {
  it("says that it takes longer whenever nothing else is said", async () => {
    const live = streamer({ deep: true });
    live.status("Searching the web…");
    await settle(3_000);
    expect(contents().at(-1)).toBe("-# Searching the web…");
    live.text("Let me look that up");
    live.demoteText();
    await settle(3_000);
    expect(contents().at(-1)).toBe("-# Let me look that up\n-# Thinking harder…");
    await done(live.finish(result(), { color: "#112233" }));
    expect(contents().at(-1)).toBe("Hello there.");
  });
});
