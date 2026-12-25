// What the AI page shows, worked out from the ledger and the bot's answer (docs/ai-brain/wave2/drafts/dashboard.md §2.2,
// §3.6). Pure: the database and the bot come in as `readers`, so `node --test` runs all of it.
import { LEDGER_TOOL_WORDS, PERSONAL_TOOLS, PRIVATE_TEXT_TOOLS, isOpenTool, type LookAnswer, type LookNames, type LookRequest } from "@knox/config";
import type { LedgerFilter, LedgerRow, TurnFacts, WaitingCard } from "@knox/db";
import type { AiAccess, AiViewer } from "./ai-access";

export const PAGE_SIZE = 50;
const MAX_CARDS = 25;

// ───────────────────────────────────────────────────────────── the filters in the address

export type Filters = LedgerFilter & { before?: number };
export type Query = Record<string, string | string[] | undefined>;

export const DAYS = [1, 7, 30, 90] as const;
const DEFAULT_DAYS = 7;

/** anything the page doesn't know is left out, so a broken address shows the ordinary page */
export function parseFilters(query: Query): Filters {
  const first = (key: string) => {
    const value = query[key];
    return (Array.isArray(value) ? value[0] : value)?.trim() ?? "";
  };
  const id = (key: string) => (/^\d{17,20}$/.test(first(key)) ? first(key) : undefined);
  const before = /^\d{1,10}$/.test(first("before")) ? Number(first("before")) : 0;
  const [requesterId, channelId, tool, show] = [id("who"), id("where"), first("what"), first("show")];
  return {
    ...(requesterId ? { requesterId } : {}),
    ...(channelId ? { channelId } : {}),
    ...(Object.hasOwn(LEDGER_TOOL_WORDS, tool) ? { tool } : {}),
    days: DAYS.find((days) => String(days) === first("since")) ?? DEFAULT_DAYS,
    ...(show === "undoable" || show === "problems" ? { state: show } : {}),
    ...(before > 0 && before <= 2_147_483_647 ? { before } : {}),
  };
}

/** the address of the same view, on another page */
export function filterQuery(filters: Filters, before?: number): string {
  const query = new URLSearchParams();
  if (filters.requesterId) query.set("who", filters.requesterId);
  if (filters.tool) query.set("what", filters.tool);
  if (filters.channelId) query.set("where", filters.channelId);
  if (filters.state) query.set("show", filters.state);
  if (filters.days !== DEFAULT_DAYS) query.set("since", String(filters.days));
  if (before) query.set("before", String(before));
  const text = query.toString();
  return text ? `?${text}` : "";
}

// ───────────────────────────────────────────────────────────── what the page is made of

export type StepState = { sign: string; word: string; bad?: true };
export type Step = {
  id: number;
  state: StepState;
  /** what was done, with mentions */
  text: string;
  /** small lines under it */
  notes: string[];
  /** Undo is still offered in Discord, until then */
  undoUntil?: string;
};
export type Group = {
  key: string;
  /** "<@…> in <#…>" */
  head: string;
  at: string;
  link?: string;
  /** it ran from a card somebody approved */
  onCard: boolean;
  wrote?: string;
  /** why the words aren't there, for the people who might read them */
  wroteNote?: string;
  steps: Step[];
  /** the page ended in the middle of it */
  cut: boolean;
};
export type WaitingItem = { id: string; text: string; link?: string };

export type Timeline = {
  /** how things are with ZARU right now */
  status: string;
  /** the bot answered and decided what stands here */
  online: boolean;
  waiting: WaitingItem[];
  paused: string[];
  days: Array<{ day: string; groups: Group[] }>;
  /** what was left out, in one line */
  left?: string;
  names: LookNames;
  channels: "id" | "closed" | "unnamed";
  filters: Filters;
  people: string[];
  places: string[];
  older?: number;
};
export type TimelineResult = { kind: "closed"; line: string } | { kind: "open"; timeline: Timeline };

// ───────────────────────────────────────────────────────────── rows in words

export function stateOf(row: Pick<LedgerRow, "status" | "undoState">): StepState {
  if (row.undoState === "done") return { sign: "↩", word: "Undone" };
  if (row.status === "running") return { sign: "…", word: "Running" };
  if (row.status === "refused") return { sign: "✗", word: "Refused", bad: true };
  if (row.status === "failed") return { sign: "✗", word: "Failed", bad: true };
  return { sign: "✓", word: "Done" };
}

const stamp = (at: Date) => `<t:${Math.floor(at.getTime() / 1000)}:f>`;

/** a row with the words this viewer gets for it */
type Seen = { row: LedgerRow; text: string; in?: string; link?: string; error?: string; note?: string };

function stepOf({ row, text, error, note }: Seen): Step {
  const notes: string[] = [];
  if (error) notes.push(error);
  if (row.status === "failed" && row.progressIds.length) notes.push(`It did ${row.progressIds.length} of them before it stopped.`);
  const acted = row.status === "done" || row.undoState !== "none";
  if (row.undoState === "done") notes.push(`Undone${row.undoneBy ? ` by <@${row.undoneBy}>` : ""}${row.undoneAt ? ` · ${stamp(row.undoneAt)}` : ""}`);
  else if (row.undoState === "running") notes.push("It is being undone right now.");
  else if (acted) {
    if (row.undoNote || row.undoState === "failed") notes.push(`An undo was tried and failed${note ? `: ${note}` : "."}`);
    if (!row.undoOpen && row.undoState !== "failed") notes.push(row.undoState === "none" ? "ZARU can't undo this." : "The time to undo this is over.");
  }
  return { id: row.id, state: stateOf(row), text, notes, ...(row.undoOpen && row.undoExpiresAt ? { undoUntil: stamp(row.undoExpiresAt) } : {}) };
}

/** the steps of one card belong together, and so do those that ran at once in one request: the two groups Undo knows */
const groupKey = (row: LedgerRow) => (row.planId ? `p:${row.planId}` : row.turnId ? `t:${row.turnId}` : `a:${row.id}`);

type Words = { texts: ReadonlyMap<string, string>; turns: ReadonlyMap<string, TurnFacts> };

function wroteOf(row: LedgerRow, viewer: AiViewer, { texts, turns }: Words): Pick<Group, "wrote" | "wroteNote"> {
  const own = row.requesterId === viewer.userId;
  if (!row.turnId || (!own && !viewer.serverOwner)) return {};
  const wrote = texts.get(row.turnId);
  if (wrote !== undefined) return { wrote };
  const turn = turns.get(row.turnId);
  if (!turn) return { wroteNote: "The request itself is no longer stored." };
  return { wroteNote: turn.tools?.some((tool) => PRIVATE_TEXT_TOOLS.has(tool)) ? "The request also held a private note, so it isn't shown." : "The request isn't shown." };
}

/** newest request first, by day (UTC); inside a request in the order it ran */
export function groupByDay(seen: readonly Seen[], viewer: AiViewer, words: Words, older: LedgerRow | null): Timeline["days"] {
  const groups = new Map<string, Seen[]>();
  for (const one of seen) groups.set(groupKey(one.row), [...(groups.get(groupKey(one.row)) ?? []), one]);
  const days = new Map<string, Group[]>();
  for (const [key, steps] of groups) {
    const newest = steps[0]!;
    const place = steps.find((step) => step.in);
    const day = newest.row.createdAt.toISOString().slice(0, 10);
    const group: Group = {
      key,
      head: `<@${newest.row.requesterId}> in <#${place?.in ?? "0".repeat(17)}>`,
      at: stamp(newest.row.createdAt),
      ...(place?.link ? { link: place.link } : {}),
      onCard: newest.row.planId !== null,
      ...wroteOf(newest.row, viewer, words),
      steps: steps.map(stepOf).reverse(),
      cut: !!older && groupKey(older) === key,
    };
    days.set(day, [...(days.get(day) ?? []), group]);
  }
  return [...days].map(([day, list]) => ({ day, groups: list }));
}

// ───────────────────────────────────────────────────────────── without the bot (§3.6)

/**
 * The rows that may be shown while the bot doesn't answer. Their own, always. The server owner sees other people's too,
 * except of a request that used a private tool, one this version doesn't know, or was cut off so that nobody knows.
 * When the request is no longer stored, only the kind of step is said.
 */
export function offlineRows(rows: readonly LedgerRow[], viewer: AiViewer, turns: ReadonlyMap<string, TurnFacts>): Seen[] {
  const seen: Seen[] = [];
  for (const row of rows) {
    const own = row.requesterId === viewer.userId;
    if (own) seen.push({ row, text: row.summary, error: row.error ?? undefined, note: row.undoNote ?? undefined });
    else if (viewer.serverOwner && isOpenTool(row.tool)) {
      const turn = row.turnId ? turns.get(row.turnId) : undefined;
      if (!turn) seen.push({ row, text: `${LEDGER_TOOL_WORDS[row.tool] ?? "A step"} (what exactly: when ZARU is connected)` });
      else if (turn.tools?.every(isOpenTool)) seen.push({ row, text: row.summary, error: row.error ?? undefined, note: row.undoNote ?? undefined });
    }
  }
  // the server owner can open every channel; nobody else's sight can be checked now
  return viewer.serverOwner ? seen.map((one) => ({ ...one, in: one.row.channelId, link: `https://discord.com/channels/${viewer.guildId}/${one.row.channelId}` })) : seen;
}

export function offlineCards(cards: readonly WaitingCard[], viewer: AiViewer, turns: ReadonlyMap<string, TurnFacts>): WaitingCard[] {
  return cards.filter((card) => card.requesterId === viewer.userId || (viewer.serverOwner && card.tools.every(isOpenTool) && !!turns.get(card.turnId)?.tools?.every(isOpenTool)));
}

// ───────────────────────────────────────────────────────────── the whole page

/** none: why the bot gave no answer */
export type BotAnswer = { kind: "answer"; look: LookAnswer } | { kind: "refused"; line: string } | { kind: "none"; why: "offline" | "busy" | "version" | "failed" | "limit" };

export type Readers = {
  page(input: { ownOnly: boolean; filters: Filters; limit: number }): Promise<{ rows: LedgerRow[]; older: LedgerRow | null }>;
  cards(input: { ownOnly: boolean; limit: number }): Promise<WaitingCard[]>;
  turns(ids: string[]): Promise<TurnFacts[]>;
  /** the viewer's own words, and with `everyone` those the server owner may read */
  words(input: { turnIds: string[]; everyone: boolean }): Promise<Map<string, string>>;
  holds(): Promise<Array<{ userId: string; reason: string; createdAt: Date }>>;
  ask(request: LookRequest): Promise<BotAnswer>;
};

const QUIET: Record<"offline" | "busy" | "version" | "failed", string> = {
  offline: "ZARU isn't connected right now.",
  busy: "ZARU is busy. Reload in a moment.",
  version: "ZARU and this page are different versions. Update ZARU first.",
  failed: "ZARU couldn't answer this time. Reload in a moment.",
};
const ONLINE: Record<LookAnswer["ai"]["mode"], string> = {
  on: "ZARU is online.",
  answers: "ZARU is online. Its AI only answers questions in this server.",
  staff: "ZARU is online. Its AI only does staff work in this server.",
  off: "ZARU is online. Its AI is switched off in this server.",
};

const unique = (ids: Iterable<string | null | undefined>) => [...new Set([...ids].filter((id): id is string => !!id))];
const byId = (turns: readonly TurnFacts[]) => new Map(turns.map((turn) => [turn.id, turn]));
const more = (count: number, rest: string) => (count ? `${count} more ${count === 1 ? "step is" : "steps are"} ${rest}` : undefined);

const cardItem = (card: WaitingCard, steps: number, place: string | undefined, link: string | undefined): WaitingItem => ({
  id: card.id,
  text: `<@${card.requesterId}> · ${steps} ${steps === 1 ? "step" : "steps"} in <#${place ?? "0".repeat(17)}> · ends ${stamp(card.expiresAt)}`,
  ...(link ? { link } : {}),
});

export async function timelineFor(access: AiAccess, query: Query, readers: Readers): Promise<TimelineResult> {
  if (!access.ok) return { kind: "closed", line: "line" in access ? access.line : "Sign in again." };
  const viewer = access;
  const filters = parseFilters(query);
  const [page, cards] = await Promise.all([readers.page({ ownOnly: false, filters, limit: PAGE_SIZE }), readers.cards({ ownOnly: false, limit: MAX_CARDS })]);
  const answer = await readers.ask({
    kind: "look",
    actionIds: page.rows.map((row) => row.id),
    turnIds: unique(page.rows.map((row) => row.turnId)),
    planIds: cards.map((card) => card.id),
    ids: unique([filters.requesterId, filters.channelId]),
  });
  if (answer.kind === "refused") return { kind: "closed", line: answer.line };
  if (answer.kind === "none" && answer.why === "limit") return { kind: "closed", line: "That was a lot of pages in a short time. Try again in a minute." };
  return { kind: "open", timeline: answer.kind === "answer" ? await onlineTimeline(viewer, filters, page, cards, answer.look, readers) : await offlineTimeline(viewer, filters, page, cards, QUIET[answer.why as keyof typeof QUIET], readers) };
}

async function onlineTimeline(website: AiViewer, filters: Filters, page: Awaited<ReturnType<Readers["page"]>>, cards: WaitingCard[], look: LookAnswer, readers: Readers): Promise<Timeline> {
  // both doors have to agree on the crown
  const viewer = { ...website, serverOwner: website.serverOwner && look.serverOwner };
  const shown = page.rows.filter((row) => Object.hasOwn(look.rows, String(row.id)) && (row.requesterId === viewer.userId || !PERSONAL_TOOLS.has(row.tool)));
  // a filter for a place they can't open tells nothing about it, not even a number
  const closed = !!filters.channelId && !viewer.serverOwner && look.names[filters.channelId]?.kind !== "channel";
  const rows = closed ? [] : shown;
  const turnIds = unique(rows.map((row) => row.turnId));
  const [facts, texts] = await Promise.all([readers.turns(turnIds), readers.words({ turnIds: turnIds.filter((id) => look.words.includes(id)), everyone: viewer.serverOwner })]);
  const seen = rows.map((row): Seen => ({ row, ...look.rows[String(row.id)]! }));
  const left = page.rows.length - shown.length;
  return {
    status: ONLINE[look.ai.mode],
    online: true,
    waiting: cards.flatMap((card) => {
      const known = Object.hasOwn(look.cards, card.id) ? look.cards[card.id]! : null;
      return known ? [cardItem(card, known.steps, known.in, known.link)] : [];
    }),
    paused: look.holds.map((hold) => `<@${hold.userId}> · since ${stamp(new Date(hold.since))} · ${hold.reason}`),
    days: groupByDay(seen, viewer, { texts, turns: byId(facts) }, closed ? null : page.older),
    left: closed ? "You can't open that channel, or it is gone." : more(left, "about channels you can't open, or that are gone."),
    names: look.names,
    channels: "closed",
    filters,
    people: unique([viewer.userId, filters.requesterId, ...rows.map((row) => row.requesterId)]),
    places: unique([filters.channelId, ...seen.map((one) => one.in)]),
    ...(page.older && !closed ? { older: page.rows.at(-1)!.id } : {}),
  };
}

async function offlineTimeline(viewer: AiViewer, filters: Filters, all: Awaited<ReturnType<Readers["page"]>>, allCards: WaitingCard[], quiet: string, readers: Readers): Promise<Timeline> {
  const ownOnly = !viewer.serverOwner;
  const [page, cards, holds] = await Promise.all([
    ownOnly ? readers.page({ ownOnly, filters, limit: PAGE_SIZE }) : all,
    ownOnly ? readers.cards({ ownOnly, limit: MAX_CARDS }) : allCards,
    ownOnly ? [] : readers.holds(),
  ]);
  const turns = byId(await readers.turns(unique([...page.rows.map((row) => row.turnId), ...cards.map((card) => card.turnId)])));
  const seen = offlineRows(page.rows, viewer, turns);
  const texts = await readers.words({ turnIds: unique(seen.map((one) => one.row.turnId)), everyone: viewer.serverOwner });
  return {
    status: `${quiet} ${ownOnly ? "Until it is back you see only your own requests, because only ZARU can check what else you may see." : "This is what the website can show by itself: ids instead of names."}`,
    online: false,
    waiting: offlineCards(cards, viewer, turns).map((card) => {
      const place = card.cardChannelId ?? card.channelId;
      return cardItem(card, card.tools.length, ownOnly ? undefined : place, ownOnly || !card.cardMessageId ? undefined : `https://discord.com/channels/${viewer.guildId}/${place}/${card.cardMessageId}`);
    }),
    paused: holds.map((hold) => `<@${hold.userId}> · since ${stamp(hold.createdAt)} · ${hold.reason}`),
    days: groupByDay(seen, viewer, { texts, turns }, page.older),
    left: more(page.rows.length - seen.length, "shown only when ZARU is connected."),
    names: { [viewer.userId]: { kind: "person", name: "you" } },
    channels: ownOnly ? "unnamed" : "id",
    filters,
    people: unique([viewer.userId, filters.requesterId, ...seen.map((one) => one.row.requesterId)]),
    places: ownOnly ? unique([filters.channelId]) : unique([filters.channelId, ...seen.map((one) => one.in)]),
    ...(page.older ? { older: page.rows.at(-1)!.id } : {}),
  };
}
