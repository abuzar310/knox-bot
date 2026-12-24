import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { LookAnswer, LookRequest } from "@knox/config";
import type { LedgerRow, TurnFacts, WaitingCard } from "@knox/db";
import type { AiViewer } from "./ai-access.ts";
import { filterQuery, parseFilters, stateOf, timelineFor, type BotAnswer, type Query, type Timeline } from "./ai-view.ts";

const GUILD = "100000000000000001";
const [OWNER, ADMIN, OTHER] = ["200000000000000001", "200000000000000002", "200000000000000003"];
const [GENERAL, HIDDEN] = ["400000000000000001", "400000000000000002"];
const owner: AiViewer = { ok: true, guildId: GUILD, userId: OWNER, serverOwner: true };
const admin: AiViewer = { ok: true, guildId: GUILD, userId: ADMIN, serverOwner: false };
const AT = Date.UTC(2026, 11, 24, 12, 0, 0);

let ids = 0;
const row = (over: Partial<LedgerRow> = {}): LedgerRow => ({
  id: ++ids, guildId: GUILD, channelId: GENERAL, turnId: "clean", planId: null, step: 1, tool: "create_channel", requesterId: OTHER, approverId: null, summary: "create a channel", status: "done", error: null,
  targetIds: [], createdIds: [], progressIds: [], undoesActionId: null, undoState: "none", undoNote: null, undoneBy: null, undoneAt: null, undoExpiresAt: null, undoOpen: false, createdAt: new Date(AT), ...over,
});
const turn = (id: string, tools: string[] | null, userId = OTHER): TurnFacts => ({ id, userId, tools, messageId: null, messageChannelId: null });
const TURNS = [turn("clean", ["create_channel", "web_search"]), turn("private", ["create_channel", "my_memory"]), turn("unknown", ["create_channel", "a_tool_of_tomorrow"]), turn("cutoff", null), turn("mine", ["my_memory"], ADMIN)];
const card = (over: Partial<WaitingCard> = {}): WaitingCard => ({ id: "p1", turnId: "clean", requesterId: OTHER, channelId: GENERAL, cardChannelId: GENERAL, cardMessageId: "500000000000000001", tools: ["ban_user", "kick_member"], expiresAt: new Date(AT + 600_000), ...over });

type World = { rows?: LedgerRow[]; cards?: WaitingCard[]; bot?: BotAnswer; query?: Query; more?: LedgerRow };
/** the page over a ledger that obeys `ownOnly` and the words' rule, as the SQL does */
async function open(viewer: AiViewer, { rows = [], cards = [], bot = { kind: "none", why: "offline" }, query = {}, more }: World) {
  const asked: LookRequest[] = [];
  const result = await timelineFor(viewer, query, {
    page: async ({ ownOnly }) => ({ rows: [...rows].reverse().filter((one) => !ownOnly || one.requesterId === viewer.userId), older: more ?? null }),
    cards: async ({ ownOnly }) => cards.filter((one) => !ownOnly || one.requesterId === viewer.userId),
    turns: async (wanted) => TURNS.filter((one) => wanted.includes(one.id)),
    words: async ({ turnIds, everyone }) => new Map(TURNS.filter((one) => turnIds.includes(one.id) && (one.userId === viewer.userId || (everyone && one.tools && !one.tools.includes("my_memory")))).map((one) => [one.id, `words of ${one.id}`])),
    holds: async () => [{ userId: OTHER, reason: "11 bans in a minute", createdAt: new Date(AT) }],
    ask: async (request) => (asked.push(request), bot),
  });
  return { result, asked, timeline: (result.kind === "open" ? result.timeline : null)! };
}
const look = (over: Partial<LookAnswer> = {}): BotAnswer => ({ kind: "answer", look: { rank: "admin", serverOwner: false, ai: { mode: "on", actions: true }, rows: {}, words: [], cards: {}, holds: [], names: {}, ...over } });
const groups = (timeline: Timeline) => timeline.days.flatMap((day) => day.groups);
const texts = (timeline: Timeline) => groups(timeline).flatMap((group) => group.steps.map((step) => step.text));

describe("the filters in the address", () => {
  it("reads what it knows and writes the same address again", () => {
    const query = { who: OTHER, what: "ban_user", where: GENERAL, show: "undoable", since: "30" };
    const filters = parseFilters(query);
    assert.deepEqual(filters, { requesterId: OTHER, tool: "ban_user", channelId: GENERAL, state: "undoable", days: 30 });
    assert.deepEqual(Object.fromEntries(new URLSearchParams(filterQuery(filters, 12))), { ...query, before: "12" });
    assert.deepEqual(parseFilters(Object.fromEntries(new URLSearchParams(filterQuery(filters, 12)))), { ...filters, before: 12 });
    assert.equal(filterQuery(parseFilters({})), "");
  });

  it("leaves out everything else", () => {
    for (const query of [{ who: "1 or 1=1", what: "__proto__", where: "<script>", show: "all", since: "9999", before: "-1" }, { before: "99999999999" }, { before: "0", since: "" }, { who: [], what: ["constructor"] }]) assert.deepEqual(parseFilters(query as Query), { days: 7 });
    assert.deepEqual(parseFilters({ since: ["1", "90"] }), { days: 1 });
  });
});

describe("with the bot's answer", () => {
  it("shows only the rows the bot allowed, in the bot's words, and counts the rest", async () => {
    const rows = [row({ summary: "a secret summary" }), row({ summary: "hidden", channelId: HIDDEN }), row({ summary: "hidden too" })];
    const { timeline, asked } = await open(admin, { rows, bot: look({ rows: { [rows[0]!.id]: { text: "what the bot says", in: GENERAL, link: `https://discord.com/channels/${GUILD}/${GENERAL}` } } }) });
    assert.deepEqual(asked[0], { kind: "look", actionIds: rows.map((one) => one.id).reverse(), turnIds: ["clean"], planIds: [], ids: [] });
    assert.deepEqual(texts(timeline), ["what the bot says"]);
    assert.equal(timeline.left, "2 more steps are about channels you can't open, or that are gone.");
    assert.doesNotMatch(JSON.stringify(timeline), new RegExp(`secret|hidden|${HIDDEN}`));
    assert.equal(timeline.online, true);
  });

  it("never shows a personal step of somebody else, whatever the bot says", async () => {
    const rows = [row({ tool: "my_memory" })];
    const { timeline } = await open(owner, { rows, bot: look({ serverOwner: true, rows: { [rows[0]!.id]: { text: "a note" } } }) });
    assert.deepEqual(texts(timeline), []);
  });

  it("shows what someone wrote only when the bot and the database both allow it", async () => {
    const rows = [row(), row({ turnId: "private" }), row({ turnId: "gone" }), row({ turnId: "cutoff" })];
    const all = Object.fromEntries(rows.map((one) => [one.id, { text: "step" }]));
    const wrote = async (viewer: AiViewer, over: Partial<LookAnswer>) => groups((await open(viewer, { rows, bot: look({ rows: all, ...over }) })).timeline).map((group) => group.wrote ?? group.wroteNote).reverse();
    const everything = ["clean", "private", "gone", "cutoff"];
    assert.deepEqual(await wrote(owner, { serverOwner: true, words: everything }), ["words of clean", "The request also held a private note, so it isn't shown.", "The request itself is no longer stored.", "The request isn't shown."]);
    assert.deepEqual(await wrote(admin, { words: everything }), [undefined, undefined, undefined, undefined]);
    // the crown counts only when both sides see it
    assert.deepEqual(await wrote(owner, { serverOwner: false, words: everything }), [undefined, undefined, undefined, undefined]);
    assert.deepEqual((await wrote(owner, { serverOwner: true, words: [] }))[0], "The request isn't shown.");
  });

  it("shows waiting cards and pauses as the bot gave them", async () => {
    const { timeline } = await open(admin, { cards: [card(), card({ id: "p2" })], bot: look({ cards: { p1: { by: OTHER, in: GENERAL, steps: 3 } }, holds: [{ userId: OTHER, reason: "11 bans in a minute", since: new Date(AT).toISOString() }] }) });
    assert.deepEqual(timeline.waiting, [{ id: "p1", text: `<@${OTHER}> · 3 steps in <#${GENERAL}> · ends <t:${AT / 1000 + 600}:f>` }]);
    assert.deepEqual(timeline.paused, [`<@${OTHER}> · since <t:${AT / 1000}:f> · 11 bans in a minute`]);
  });

  it("a filter for a place they can't open says nothing about it, not even how much there is", async () => {
    const rows = [row({ channelId: HIDDEN }), row()];
    const bot = look({ rows: { [rows[1]!.id]: { text: "step" } } });
    const { timeline } = await open(admin, { rows, bot, query: { where: HIDDEN }, more: row() });
    const nothing = (await open(admin, { rows: [], bot: look(), query: { where: HIDDEN } })).timeline;
    assert.deepEqual(timeline, nothing);
    assert.equal(timeline.left, "You can't open that channel, or it is gone.");
    const named = look({ rows: { [rows[1]!.id]: { text: "step" } }, names: { [GENERAL]: { kind: "channel", name: "general" } } });
    assert.deepEqual(texts((await open(admin, { rows, bot: named, query: { where: GENERAL } })).timeline), ["step"]);
  });

  it("says when the AI is off here", async () => {
    assert.match((await open(admin, { bot: look({ ai: { mode: "off", actions: false } }) })).timeline.status, /switched off in this server/);
  });

  it("shows nothing at all after a refusal or too many pages", async () => {
    assert.deepEqual((await open(admin, { rows: [row({ requesterId: ADMIN })], bot: { kind: "refused", line: "no" } })).result, { kind: "closed", line: "no" });
    assert.equal((await open(owner, { rows: [row()], bot: { kind: "none", why: "limit" } })).result.kind, "closed");
  });
});

describe("without the bot", () => {
  const rows = () => [
    row({ summary: "clean step" }),
    row({ turnId: "private", summary: "from a private turn" }),
    row({ turnId: "unknown", summary: "from an unknown tool's turn" }),
    row({ turnId: "cutoff", summary: "from a turn nobody knows" }),
    row({ turnId: "gone", summary: "from a turn no longer stored" }),
    row({ tool: "a_tool_of_tomorrow", summary: "by an unknown tool" }),
    row({ tool: "my_reminders", summary: "a reminder" }),
    row({ requesterId: ADMIN, turnId: "mine", tool: "my_memory", summary: "the admin's own note" }),
  ];

  it("the server owner sees all rows with ids, but nothing that may hold someone's private words", async () => {
    const { timeline } = await open(owner, { rows: rows() });
    assert.deepEqual(texts(timeline).sort(), ["Create a channel (what exactly: when ZARU is connected)", "clean step"]);
    assert.match(timeline.status, /^ZARU isn't connected right now\./);
    assert.equal(timeline.channels, "id");
    assert.equal(timeline.left, "6 more steps are shown only when ZARU is connected.");
    assert.deepEqual(groups(timeline).map((group) => group.wrote ?? null).filter(Boolean), ["words of clean"]);
    assert.doesNotMatch(JSON.stringify(timeline), /private turn|unknown|nobody knows|reminder|own note/);
  });

  it("another admin sees only their own rows, and no other people's cards, pauses or words", async () => {
    const { timeline } = await open(admin, { rows: rows(), cards: [card(), card({ id: "p2", requesterId: ADMIN })] });
    assert.deepEqual(texts(timeline), ["the admin's own note"]);
    assert.deepEqual(groups(timeline).map((group) => group.wrote), ["words of mine"]);
    assert.deepEqual(timeline.waiting.map((one) => one.id), ["p2"]);
    assert.deepEqual(timeline.paused, []);
    assert.equal(timeline.left, undefined);
    assert.equal(timeline.channels, "unnamed");
    assert.doesNotMatch(JSON.stringify(timeline), new RegExp(`${OTHER}|https:|${GENERAL}`));
  });

  it("the owner's waiting cards leave out those from a private or unknown request", async () => {
    const cards = [card(), card({ id: "p2", turnId: "private" }), card({ id: "p3", turnId: "gone" }), card({ id: "p4", tools: ["my_memory"] })];
    const { timeline } = await open(owner, { cards });
    assert.deepEqual(timeline.waiting.map((one) => one.id), ["p1"]);
    assert.equal(timeline.paused.length, 1);
  });

  it("says why, and shows the same rows whatever the reason", async () => {
    const all = rows();
    const said = [];
    for (const why of ["offline", "busy", "version", "failed"] as const) {
      const { timeline } = await open(admin, { rows: all, bot: { kind: "none", why } });
      said.push(timeline.status.split(". ")[0]);
      assert.deepEqual(texts(timeline), ["the admin's own note"]);
    }
    assert.equal(new Set(said).size, 4);
  });
});

describe("requests and steps", () => {
  const mine = { requesterId: ADMIN };

  it("puts the steps of a card together, and those that ran at once, newest request first and each in its order", async () => {
    const rows = [row({ ...mine, planId: "p1", summary: "1" }), row({ ...mine, turnId: "t2", summary: "2" }), row({ ...mine, planId: "p1", step: 2, summary: "3" }), row({ ...mine, turnId: null, summary: "4" }), row({ ...mine, turnId: null, summary: "5" })];
    const { timeline } = await open(admin, { rows });
    assert.deepEqual(groups(timeline).map((group) => [group.key.slice(0, 2), group.onCard, group.steps.map((step) => step.text)]), [["a:", false, ["5"]], ["a:", false, ["4"]], ["p:", true, ["1", "3"]], ["t:", false, ["2"]]]);
  });

  it("goes by day in UTC, and says when the page ends in the middle of a request", async () => {
    const rows = [row({ ...mine, turnId: "a", createdAt: new Date(AT - 13 * 3_600_000) }), row({ ...mine, turnId: "b" })];
    const { timeline } = await open(admin, { rows, more: row({ ...mine, turnId: "a" }) });
    assert.deepEqual(timeline.days.map((day) => [day.day, day.groups.map((group) => group.cut)]), [["2026-12-24", [false]], ["2026-12-23", [true]]]);
    assert.equal(timeline.older, rows[0]!.id);
  });

  it("has a sign and a word for every state", () => {
    const states = [["running", "none"], ["done", "none"], ["done", "available"], ["done", "done"], ["failed", "none"], ["failed", "available"], ["failed", "done"], ["refused", "none"]].map(([status, undoState]) => stateOf({ status: status!, undoState: undoState! }));
    assert.deepEqual(states.map((state) => `${state.sign} ${state.word}`), ["… Running", "✓ Done", "✓ Done", "↩ Undone", "✗ Failed", "✗ Failed", "↩ Undone", "✗ Refused"]);
  });

  it("says under a step what came of it and how it can be undone", async () => {
    const soon = new Date(AT + 3_600_000);
    const notes = async (over: Partial<LedgerRow>) => {
      const [step] = groups((await open(admin, { rows: [row({ ...mine, ...over })] })).timeline)[0]!.steps;
      return [...step!.notes, step!.undoUntil];
    };
    const until = `<t:${soon.getTime() / 1000}:f>`;
    assert.deepEqual(await notes({ undoState: "available", undoOpen: true, undoExpiresAt: soon }), [until]);
    assert.deepEqual(await notes({ undoState: "available", undoOpen: true, undoExpiresAt: soon, undoNote: "changed since" }), ["An undo was tried and failed: changed since", until]);
    assert.deepEqual(await notes({ undoState: "available", undoExpiresAt: soon }), ["The time to undo this is over.", undefined]);
    assert.deepEqual(await notes({ undoState: "failed" }), ["An undo was tried and failed.", undefined]);
    assert.deepEqual(await notes({}), ["ZARU can't undo this.", undefined]);
    assert.deepEqual(await notes({ undoState: "done", undoneBy: OTHER, undoneAt: new Date(AT) }), [`Undone by <@${OTHER}> · <t:${AT / 1000}:f>`, undefined]);
    assert.deepEqual(await notes({ undoState: "running" }), ["It is being undone right now.", undefined]);
    assert.deepEqual(await notes({ status: "failed", error: "Discord stopped answering", progressIds: ["1", "2"] }), ["Discord stopped answering", "It did 2 of them before it stopped.", undefined]);
    assert.deepEqual(await notes({ status: "refused", error: "ZARU's role is below it" }), ["ZARU's role is below it", undefined]);
    assert.deepEqual(await notes({ status: "running" }), [undefined]);
  });
});
