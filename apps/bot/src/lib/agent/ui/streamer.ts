// The Discord message of one AI turn (design.md §1.9, §3.7): typing, then status lines and the answer as it is written,
// then the finished answer with its sources, what was done ([Undo]) and what needs a tap (the approval card).
// Every text is checked right before it is posted, no send or edit pings anyone, and what other members must not read
// never appears on the way: it goes behind [Show me], or privately to the asker.
import { ActionRowBuilder, AttachmentBuilder, MessageFlags, type ButtonBuilder, type EmbedBuilder, type GuildTextBasedChannel, type Message, type SendableChannels } from "discord.js";
import type { KnoxClient } from "../../../client.js";
import { logger } from "../../../logger.js";
import { postable } from "../../ai-reply-guard.js";
import { HELD_BACK } from "../../assistant/chat.js";
import { findPhishingHost } from "../../safety/phish-list.js";
import type { TurnInteraction } from "../context/content.js";
import { nonStaffCanView } from "../gate.js";
import { forThread } from "../more/kinds.js";
import { discordCode } from "../resolve.js";
import { agentRuntime } from "../runtime.js";
import { cut } from "../sanitize.js";
import type { AgentMode, ExecutedStep, PlanRecord, TurnResult, TurnUi } from "../types.js";
import { MAX_THREAD_PAGES, REST_BELOW, giveBackThread, openThread, takeThread } from "./answer-thread.js";
import { DM_TOOL, NO_PINGS, approvalCard, bindCard, doneBlock, editMessage, inOpenThread, ownTexts, rowsOf, showButton, stopButton, wasPersonal } from "./cards.js";
import { HELD_NOTICE, SENT_PRIVATELY, holdAnswer } from "./leak-guard.js";
import { dropLiveEdit, openStream, scheduleEdit } from "./scheduler.js";
import { rememberDone } from "./undo-runner.js";

export type StreamTarget =
  | { kind: "reply"; message: Message }
  | { kind: "interaction"; interaction: TurnInteraction; ephemeral: boolean };

/** what others put under a finished answer: rows of buttons, the most important first, and one small line (without "-# ") */
export type FinishExtras = { rows: ActionRowBuilder<ButtonBuilder>[]; line?: string };

export type FinishOptions = {
  color: string;
  extras?: FinishExtras;
  /** asked when the new card is posted and before anyone can approve it. A returned line drops the new plan and stands in place of its card */
  beforeBind?: () => Promise<string | null>;
};

export type FinishedTurn = {
  /** in the channel the question was asked in */
  messageIds: string[];
  cardChannelId: string | null;
  cardMessageId: string | null;
  /** the part of the answer that stands in a thread of its own */
  thread?: { id: string; messageIds: string[] };
};

export interface TurnStreamer extends TurnUi {
  /** the answer, the Done block, the approval card, the leak guard and what others add */
  finish(result: TurnResult, opts: FinishOptions): Promise<FinishedTurn>;
  /** the turn broke: one line in place of whatever is shown */
  fail(text: string): Promise<string[]>;
  /**
   * Ends without a word, for what is said somewhere else, and takes a status line away again. false when words of the
   * answer can be read already and need an end; with `words` those go too, and false only means that Discord kept them
   */
  leave(words?: boolean): Promise<boolean>;
}

/** one message of an answer; short of Discord's 2,000 so a re-opened code block or a note still fits */
export const PAGE_MAX = 1_880;
const PUBLIC_PAGES = 2;
const PAGES = 4;
export const CUT_SHORT = "-# Cut short here: ask with /ask private:true for the whole answer";
const IN_THE_FILE = "-# The rest is in the file.";
const OWN_WORDS = "-# ZARU's own words. It had read what others wrote, so go by the steps on the card.";
const OWN_WORDS_HINT = "-# I read what others wrote for this, so my own words wait behind [Show me].";
const NO_CARD = "I couldn't post the approval card in that channel, so nothing was queued.";
const CARD_LOST = "I couldn't save the approval card, so nothing was queued. Ask me again in a minute.";
const TEXT_NOT_SHOWN = "I couldn't show the asker the text on this card in private, so nothing was queued. Ask me again.";
const DM_ON_CARD = "That DM needs your OK on a card, and everyone here would read it, so nothing was queued. Ask me in a staff channel.";
/** all that a channel with members in it learns of a DM the staff asked for in private; true whether or not it arrived */
const SENT_STAFF_MESSAGE = "✅ handled a message from the staff";
const NO_ANSWER = "I couldn't come up with an answer. Ask me another way.";
const NOTHING_QUEUED = "-# Nothing was queued: this ended before I was done.";
const ON_THE_CARD = "The steps are on the card below.";
const TYPING_MS = 8_000;
/** a turn ends long before this; a streamer nobody finished stops typing */
const TYPING_MAX = 40;
/** a bad word or link at the very end of a live text may still be half of a good one: this long without more, it counts */
const SUSPECT_MS = 800;
const LINK_FOOTER_LINE = /\n(-# AI answer · [^\n]*)$/;
/** these end with a line written by code: nothing in it is for some people only */
const CODE_WRITTEN: ReadonlySet<TurnResult["status"]> = new Set<TurnResult["status"]>(["failed", "refused", "limited", "budget"]);
/** what stands under an answer: its sources, small print, and that nothing was queued */
const UNDER = /^(?:Sources: <https?:|-# |Nothing was queued )/;
const UNDER_LINES = 5;
/** beside the last words of an answer: an address can be very long */
const UNDER_MAX = 600;
/** the last page of an answer that is cut, with what stands under it: just short of what postable() lets through */
const LAST_PAGE_MAX = 1_890;

// ───────────────────────────────────────────────────────────── pages

/** where to end a page: a paragraph, a line, a sentence, a word, else the limit */
function breakAt(text: string, max: number): number {
  const window = text.slice(0, max);
  for (const [mark, keep] of [["\n\n", 0], ["\n", 0], [". ", 1], [" ", 0]] as const) {
    const at = window.lastIndexOf(mark);
    if (at >= max / 2) return at + keep;
  }
  // never inside a surrogate pair
  const code = text.charCodeAt(max - 1);
  return code >= 0xd800 && code <= 0xdbff ? max - 1 : max;
}

/** Discord's "Cannot reply without permission to read message history" */
const NO_HISTORY = 160002;
/** Discord's "Unknown Message": somebody deleted it */
const UNKNOWN_MESSAGE = 10008;

/** the language of a code block still open at the end of this text, or null */
function openFence(text: string): string | null {
  let open: string | null = null;
  for (const line of text.split("\n")) {
    const fence = /^\s*```(\S*)/.exec(line);
    if (!fence) continue;
    // "```code```" on one line opens nothing
    if (open === null && line.trim().length > 3 && line.trim().endsWith("```")) continue;
    open = open === null ? fence[1]! : null;
  }
  return open;
}

/** the text in at most `pages` messages, split at line ends, code blocks closed and opened again; the rest is what didn't fit */
export function splitAnswer(text: string, pages: number, max = PAGE_MAX): { pages: string[]; rest: string } {
  const out: string[] = [];
  let left = text.trim();
  while (left && out.length < pages) {
    if (left.length <= max) {
      out.push(left);
      return { pages: out, rest: "" };
    }
    const at = breakAt(left, max - 24);
    let page = left.slice(0, at).trimEnd();
    left = left.slice(at).replace(/^\n+|^ +/, "");
    const lang = openFence(page);
    if (lang !== null) {
      page = `${page}\n\`\`\``;
      left = `\`\`\`${lang.slice(0, 16)}\n${left}`;
    }
    out.push(page);
  }
  return { pages: out, rest: left };
}

/** these lines in at most `room` characters: the last addresses go first, then a line that is still too long */
function fitUnder(lines: readonly string[], room: number): string[] {
  const kept: string[] = [];
  for (let line of [...lines].reverse()) {
    while (line.length >= room && line.includes(" · <")) line = line.slice(0, line.lastIndexOf(" · <"));
    if (line.length >= room) continue;
    room -= line.length + 1;
    kept.unshift(line);
  }
  return kept;
}

/** a too long answer in at most `max` messages. When words had to go it says so (`note`), and what stood under it stays */
function cutAnswer(answer: string, max: number, note: string): string[] {
  const lines = answer.split("\n");
  const last: string[] = [];
  while (lines.length > 1 && last.length < UNDER_LINES && UNDER.test(lines.at(-1)!)) last.unshift(lines.pop()!);
  const head = splitAnswer(lines.join("\n"), max - 1);
  const under = fitUnder(last, head.rest ? UNDER_MAX : LAST_PAGE_MAX);
  const tail = splitAnswer(head.rest, 1, LAST_PAGE_MAX - ["", note, ...under].join("\n").length);
  return [...head.pages, [...tail.pages, ...(tail.rest ? [note] : []), ...under].join("\n")];
}

/** where an answer that goes on in a thread is split: the first page has room for the line that says so */
const FIRST_PAGE_MAX = PAGE_MAX - REST_BELOW.length - 1;

/** a live snapshot without the link or mention still being typed: it is only shown once it is whole */
function withoutLooseEnd(text: string): string {
  return text.replace(/(?:https?:|www\.|discord)\S*$|<[^>\s]{0,40}$|\[[^\]\n]{0,200}(?:\](?:\([^)\n]*)?)?$/i, "").trimEnd();
}

// ───────────────────────────────────────────────────────────── the streamer

/** rows: from others, under the buttons of the turn itself */
type Payload = { content: string; embeds?: EmbedBuilder[]; buttons?: ButtonBuilder[]; rows?: readonly ActionRowBuilder<ButtonBuilder>[]; file?: string | null };
/** what goes with a finished turn, worked out once for both kinds of reply */
type Ending = { answer: string; sensitive: boolean; done: ReturnType<typeof doneBlock>; rows: FinishExtras["rows"]; color: string; beforeBind: FinishOptions["beforeBind"] };

/** Discord's limits for one message */
const ROWS_MAX = 5;
const ROW_BUTTONS = 5;

/** the turn's own buttons, then the rows of others; a row that still fits beside the one before it joins it */
function allRows(buttons: readonly ButtonBuilder[], more: readonly ActionRowBuilder<ButtonBuilder>[]): ActionRowBuilder<ButtonBuilder>[] {
  const rows = rowsOf(buttons);
  for (const row of more) {
    if (!row.components.length) continue;
    const before = rows.at(-1);
    if (before && before.components.length + row.components.length <= ROW_BUTTONS) rows[rows.length - 1] = new ActionRowBuilder<ButtonBuilder>().addComponents(...before.components, ...row.components);
    else rows.push(row);
  }
  return rows.slice(0, ROWS_MAX);
}

function bodyOf(payload: Payload) {
  return {
    content: payload.content,
    embeds: payload.embeds ?? [],
    components: allRows(payload.buttons ?? [], payload.rows ?? []),
    ...(payload.file ? { files: [new AttachmentBuilder(Buffer.from(payload.file, "utf8"), { name: "answer.md" })] } : {}),
    allowedMentions: NO_PINGS,
  };
}

export type StreamerOptions = {
  turnId: string;
  askerId: string;
  /** the asker's words, without "zaru," or the prefix: a button press or a form has no message to read them from */
  question: string;
  mode: AgentMode;
  /** the turn runs on the stronger model */
  deep: boolean;
  publicReply: boolean;
  showStop: boolean;
  blockedWords: readonly string[];
};

export function createStreamer(target: StreamTarget, opts: StreamerOptions): TurnStreamer {
  const isPrivate = target.kind === "interaction" && target.ephemeral;
  const isPublic = opts.publicReply && !isPrivate;
  const channelId = target.kind === "reply" ? target.message.channelId : target.interaction.channelId!;
  const guildId = target.kind === "reply" ? target.message.guildId : target.interaction.guildId;
  const channel = (target.kind === "reply" ? target.message.channel : target.interaction.channel) as SendableChannels | null;
  const messageKey = `turn:${opts.turnId}`;
  const stream = openStream(channelId);

  let text = "";
  let preamble = "";
  let statusLine = "";
  let quiet = opts.mode === "agent" && isPublic;
  /** a scam link or blocked word showed up: nothing more is streamed, the finished answer is checked on its own */
  let held = false;
  let closed = false;
  let posted: Message | null = null;
  let posting: Promise<Message | null> | null = null;
  let shown = "";
  /** what is shown holds words of the answer, or stands in for them (held) */
  let begun = false;
  /** the plain text a final edit left in the message */
  let settled: string | null = null;
  let typing: ReturnType<typeof setInterval> | null = null;
  let suspect: ReturnType<typeof setTimeout> | null = null;

  const check = (said: string): ReturnType<typeof postable> => postable(said, { hasScamLink: (t) => findPhishingHost(t) !== null, blockedWords: opts.blockedWords }, HELD_BACK);
  /** what this text may be posted as: itself, HELD_BACK, or "" when there is nothing */
  const checked = (said: string): string => (said.trim() ? check(said).text : "");

  // ─────────────────────────────── typing

  let typed = 0;
  const type = (): void => {
    if (++typed > TYPING_MAX) return stopTyping();
    void channel?.sendTyping?.().catch(() => undefined);
  };
  const stopTyping = (): void => {
    if (typing) clearInterval(typing);
    typing = null;
  };
  // a slash command shows "thinking…" by itself
  if (target.kind === "reply") {
    type();
    typing = setInterval(type, TYPING_MS);
    typing.unref?.();
  }

  // ─────────────────────────────── sending

  async function sendFirst(payload: Payload): Promise<Message | null> {
    try {
      if (target.kind === "reply") {
        const body = bodyOf(payload);
        try {
          return await target.message.reply({ ...body, failIfNotExists: false });
        } catch (err) {
          // where ZARU can't read the history Discord takes a message, but no reply
          if (discordCode(err) !== NO_HISTORY || !channel) throw err;
          return await channel.send(body);
        }
      }
      const { interaction } = target;
      if (!interaction.deferred && !interaction.replied) await interaction.deferReply(target.ephemeral ? { flags: MessageFlags.Ephemeral } : {});
      return await interaction.editReply(bodyOf(payload));
    } catch (err) {
      logger.warn({ err, turnId: opts.turnId, channelId }, "could not post an AI message");
      return null;
    }
  }

  async function sendMore(payload: Payload): Promise<Message | null> {
    try {
      if (target.kind === "interaction") return await target.interaction.followUp({ ...bodyOf(payload), ...(target.ephemeral ? { flags: MessageFlags.Ephemeral } : {}) });
      return (await channel?.send(bodyOf(payload))) ?? null;
    } catch (err) {
      logger.warn({ err, turnId: opts.turnId, channelId }, "could not post the rest of an AI answer");
      return null;
    }
  }

  const editPosted = (message: Message, payload: Payload, final: boolean): Promise<boolean> =>
    scheduleEdit(channelId, messageKey, () => (target.kind === "interaction" ? target.interaction.editReply(bodyOf(payload)) : message.edit(bodyOf(payload))), { final });

  /** puts this in the turn's message: posts it, or edits the one that is live; posts anew when that one is gone */
  async function put(payload: Payload): Promise<Message | null> {
    stopTyping();
    dropLiveEdit(channelId, messageKey);
    const live = posting ? await posting : posted;
    const plain = !payload.embeds?.length && !payload.buttons?.length && !payload.rows?.length && !payload.file;
    // the loop already put a refusal or failure here (replace), and finish repeats it
    if (live && plain && settled === payload.content) return live;
    settled = plain ? payload.content : null;
    if (live) {
      if (await editPosted(live, payload, true)) return live;
      if (target.kind === "interaction") return null;
    }
    const message = await sendFirst(payload);
    posted = message ?? posted;
    return message;
  }

  // ─────────────────────────────── live

  const stopRow = (): ButtonBuilder[] => (opts.showStop ? [stopButton("t", opts.turnId)] : []);

  /** the answer as far as it may be shown, or "" */
  function liveAnswer(): string {
    if (held) return HELD_BACK;
    if (!text || quiet) return "";
    let said = withoutLooseEnd(text);
    if (check(said).held) said = said.replace(/\S+$/, "");
    const { pages, rest } = splitAnswer(said, 1);
    const page = pages[0] ?? "";
    return page && rest ? `${page}\n-# …` : page;
  }

  /** the stronger model takes its time: also between two look-ups the message says why */
  const statusLines = (): string =>
    [quiet ? "" : preamble, statusLine || (opts.deep ? "Thinking harder…" : "")]
      .filter(Boolean)
      .map((line) => `-# ${line}`)
      .join("\n");

  function flush(): void {
    if (closed || !stream.live) return;
    const words = liveAnswer();
    const raw = words || statusLines();
    if (!raw) return;
    const content = held ? raw : checked(raw);
    if (!content || content === shown) return;
    shown = content;
    begun = words !== "";
    stopTyping();
    const payload: Payload = { content, buttons: stopRow() };
    if (posted) {
      void editPosted(posted, payload, held);
    } else if (!posting) {
      posting = sendFirst(payload).then((message) => {
        posted = message;
        posting = null;
        // what arrived while the first message was on its way
        if (message && !closed) {
          const newer = shown;
          if (newer !== content) void editPosted(message, { content: newer, buttons: stopRow() }, held);
        } else if (!message) {
          shown = "";
          begun = false;
        }
        return message;
      });
    }
  }

  /**
   * Checks everything written so far. A scam link or blocked word replaces the message at once; when only the last,
   * perhaps unfinished word looks bad ("https://steamcommunity.co"), it does so once nothing follows for a moment.
   */
  function guard(said: string): void {
    if (suspect) clearTimeout(suspect);
    suspect = null;
    if (held || !said.trim() || !check(said).held) return;
    const tail = /\S+$/.exec(said)?.[0] ?? "";
    const whole = tail === "" || /:\/\/[^/\s]+\//.test(tail);
    const before = said.slice(0, said.length - tail.length);
    if (whole || (before.trim() && check(before).held)) {
      held = true;
      return;
    }
    suspect = setTimeout(() => {
      suspect = null;
      held = true;
      flush();
    }, SUSPECT_MS);
    suspect.unref?.();
  }

  // ─────────────────────────────── the end

  function close(): void {
    closed = true;
    stream.close();
    stopTyping();
    if (suspect) clearTimeout(suspect);
    suspect = null;
  }

  /** sources go right under the answer, above the "check links" line when it has one */
  function withSources(answer: string, sources: TurnResult["sources"]): string {
    const urls = sources.map((s) => s.url).filter((url) => /^https?:\/\/[^\s<>]+$/i.test(url));
    if (!urls.length || !answer) return answer;
    const line = `Sources: ${urls.slice(0, 3).map((url) => `<${url}>`).join(" · ")}`;
    const footer = LINK_FOOTER_LINE.exec(answer);
    return footer ? `${answer.slice(0, footer.index)}\n${line}\n${footer[1]}` : `${answer}\n${line}`;
  }

  /** every page checked again; one that may not be posted holds back the whole answer */
  function checkedPages(answer: string, max: number, cutNote: string | null): { pages: string[]; file: string | null } {
    let { pages, rest } = splitAnswer(answer, max);
    if (rest && cutNote) [pages, rest] = [cutAnswer(answer, max, cutNote), ""];
    const safe: string[] = [];
    for (const page of pages) {
      const verdict = check(page);
      if (verdict.held && verdict.held !== "empty") return { pages: [HELD_BACK], file: null };
      if (!verdict.held) safe.push(verdict.text);
    }
    if (!rest) return { pages: safe, file: null };
    // the rest is checked in pieces too (one check looks at a message's length), and goes in whole when nothing changed
    const pieces = splitAnswer(rest, Number.MAX_SAFE_INTEGER).pages;
    const parts = pieces.map((piece) => check(piece));
    if (parts.some((part) => part.held && part.held !== "empty")) return { pages: [HELD_BACK], file: null };
    const same = parts.every((part, i) => part.text === pieces[i]);
    return { pages: [...safe.slice(0, -1), `${safe.at(-1) ?? ""}\n${IN_THE_FILE}`], file: same ? rest : parts.map((part) => (part.held ? "" : part.text)).join("\n") };
  }

  const answerPages = (answer: string) => (isPublic ? checkedPages(answer, PUBLIC_PAGES, CUT_SHORT) : checkedPages(answer, PAGES, null));

  /** a channel the client hasn't cached (a slash command in a thread) is fetched before the card goes there */
  async function sendInChannel(payload: Payload): Promise<Message | null> {
    try {
      const where = channel ?? ((await (target.kind === "interaction" ? target.interaction : target.message).client.channels.fetch(channelId)) as SendableChannels | null);
      return (await where?.send(bodyOf(payload))) ?? null;
    } catch (err) {
      logger.warn({ err, turnId: opts.turnId, channelId }, "could not post an AI card in the channel");
      return null;
    }
  }

  /** stores where the card is; without that Approve could never work, so the plan is dropped and this is false */
  async function keepCard(plan: PlanRecord, message: Message): Promise<boolean> {
    const store = agentRuntime()?.store;
    if (store && (await bindCard(store, plan, message))) return true;
    await dropPlan(plan);
    return false;
  }

  /** null: the new card stands. Otherwise its plan is dropped, and this line says why */
  async function whyNotKept(plan: PlanRecord, message: Message, beforeBind: Ending["beforeBind"]): Promise<string | null> {
    let line: string | null = null;
    try {
      line = (await beforeBind?.()) ?? null;
    } catch (err) {
      // nobody knows what happened to the card it replaces, so this one can't be allowed to stand
      logger.error({ err, planId: plan.id }, "the check before an approval card counts failed");
      line = CARD_LOST;
    }
    if (line === null) return (await keepCard(plan, message)) ? null : CARD_LOST;
    await dropPlan(plan);
    return line;
  }

  /** false when it can't be cancelled any more, or the database didn't answer */
  async function dropPlan(plan: PlanRecord): Promise<boolean> {
    const cancelled = agentRuntime()?.store.plans.cancel(plan.id, plan.guildId, plan.requesterId);
    return (await cancelled?.catch((err: unknown) => logger.warn({ err, planId: plan.id }, "could not cancel a plan whose card can't be used"))) === true;
  }

  /**
   * A public answer that is longer than two messages: the first page stays in the channel, the rest goes in a thread
   * under it, with the buttons on the last one. What was done stays in the channel. null: no thread was wanted or
   * possible, nothing of it stands, and the caller posts the answer the usual way
   */
  async function putWithThread(answer: string, end: Partial<Payload>): Promise<Pick<FinishedTurn, "messageIds" | "thread"> | null> {
    // long addresses under a short answer are no reason for one
    if (!isPublic || !splitAnswer(answer, PUBLIC_PAGES).rest || !cutAnswer(answer, PUBLIC_PAGES, CUT_SHORT).at(-1)!.includes(CUT_SHORT)) return null;
    const place = takeThread(channel as never);
    if (!place) return null;
    const { pages: [first = ""], rest } = splitAnswer(answer, 1, FIRST_PAGE_MAX);
    const head = checkedPages(first, 1, null);
    const more = checkedPages(rest, MAX_THREAD_PAGES, null);
    // one page that is held back holds back all of it, and there is nothing to open a thread for
    if (head.pages[0] === HELD_BACK || more.pages[0] === HELD_BACK) {
      giveBackThread(place);
      return { messageIds: await putPages([HELD_BACK], end) };
    }
    const message = await put({ content: `${head.pages[0]}\n${REST_BELOW}`, embeds: end.embeds, buttons: end.buttons });
    const thread = message && (await openThread(message, opts.question, (title) => check(title).text === title));
    if (!message || !thread) {
      giveBackThread(place);
      return null;
    }
    const messageIds: string[] = [];
    try {
      for (const [i, page] of more.pages.entries()) {
        const isLast = i === more.pages.length - 1;
        messageIds.push((await thread.send(bodyOf({ content: page, ...(isLast ? { rows: forThread(end.rows ?? []), file: more.file } : {}) }))).id);
      }
    } catch (err) {
      logger.warn({ err, turnId: opts.turnId, channelId }, "the thread of a long AI answer could not be filled: the answer goes in the channel");
      // without Manage Threads ZARU can still take back its own messages and close the thread
      await thread.delete("ZARU AI · the answer is in the channel").catch(async () => {
        await Promise.allSettled(messageIds.map((id) => thread.messages.delete(id)));
        await thread.setArchived(true).catch(() => undefined);
      });
      return null;
    }
    return { messageIds: [message.id], thread: { id: thread.id, messageIds } };
  }

  /** the messages of an answer after the first one, in order */
  async function sendPages(pages: readonly string[], last: Partial<Payload>): Promise<string[]> {
    const ids: string[] = [];
    for (const [i, page] of pages.entries()) {
      const message = await sendMore({ content: page, ...(i === pages.length - 1 ? last : {}) });
      if (message) ids.push(message.id);
    }
    return ids;
  }

  /** a first message and the ones after it; buttons and blocks go on the last, where the answer ends */
  async function putPages(pages: readonly string[], end: Partial<Payload>): Promise<string[]> {
    const [first = "", ...more] = pages;
    const head = await put({ content: first, ...(more.length ? {} : end) });
    const ids = head ? [head.id] : [];
    return [...ids, ...(more.length ? await sendPages(more, end) : [])];
  }

  /** the answer with what belongs under it; queued steps that were dropped are never passed over in silence */
  function finalText(result: TurnResult, line: string): string {
    const said = withSources(result.text.trim(), result.sources);
    const answer = said && line ? `${said}\n-# ${line}` : said;
    if (!result.discarded || result.plan || /nothing was queued/i.test(answer)) return answer;
    return answer ? `${answer}\n${NOTHING_QUEUED}` : NOTHING_QUEUED;
  }

  /** kept for the asker behind [Show me] */
  function hold(answer: string): void {
    const { pages, file } = checkedPages(answer, PAGES, null);
    holdAnswer({ turnId: opts.turnId, guildId, askerId: opts.askerId, pages, attachment: file });
  }

  /** a message in a channel: the answer, or the card when steps wait. Its text sits above the card, so Claude's words never go there */
  async function finishReply(result: TurnResult, x: Ending): Promise<FinishedTurn> {
    const { answer, sensitive, done, rows, color, beforeBind } = x;
    const { plan } = result;
    if (!plan) {
      const end = { embeds: done ? [done.embed] : [], buttons: done?.buttons ?? [], rows };
      if (sensitive && answer) {
        hold(answer);
        const message = await put({ ...end, content: HELD_NOTICE, buttons: [showButton(opts.turnId), ...end.buttons] });
        return { messageIds: message ? [message.id] : [], cardChannelId: null, cardMessageId: null };
      }
      const threaded = await putWithThread(answer, end);
      if (threaded) return { ...threaded, cardChannelId: null, cardMessageId: null };
      const { pages, file } = answerPages(answer);
      return { messageIds: await putPages(pages.length || done ? pages : [NO_ANSWER], { ...end, file }), cardChannelId: null, cardMessageId: null };
    }

    const mayShow = answer !== "" && !sensitive && !plan.tainted && !result.tainted;
    const behind = answer !== "" && !mayShow;
    if (behind) hold(sensitive ? answer : `${OWN_WORDS}\n${answer}`);
    const { pages, file } = mayShow ? answerPages(answer) : { pages: [], file: null };
    const card = approvalCard(plan, { color, prose: pages.length === 1 ? pages[0] : null, sendsFile: true });
    const message = await put({
      content: !behind ? "" : sensitive ? HELD_NOTICE : OWN_WORDS_HINT,
      embeds: [card.embed, ...(done ? [done.embed] : [])],
      buttons: [...card.buttons, ...(behind ? [showButton(opts.turnId)] : []), ...(done?.buttons ?? [])],
      rows,
      file: card.file,
    });
    if (!message) await dropPlan(plan);
    const why = message ? await whyNotKept(plan, message, beforeBind) : NO_CARD;
    if (!message || why !== null) {
      const note = await put({ content: why ?? NO_CARD, embeds: done ? [done.embed] : [], buttons: done?.buttons ?? [] });
      return { messageIds: note ? [note.id] : [], cardChannelId: null, cardMessageId: null };
    }
    const more = pages.length && !card.proseShown ? await sendPages(pages, { file }) : [];
    return { messageIds: [message.id, ...more], cardChannelId: message.channelId, cardMessageId: message.id };
  }

  /** members can read this channel. What nobody can tell counts as yes */
  function membersReadIt(): boolean {
    const where = channel as GuildTextBasedChannel | null;
    const { client } = target.kind === "interaction" ? target.interaction : target.message;
    return !where || nonStaffCanView(where, (client as unknown as KnoxClient).guildConfig.peek(guildId ?? "")?.permissionRows ?? []);
  }

  /**
   * /zaru and /ask: the answer in the reply; the card, and what a private turn did, in the channel for all to see. The
   * asker's own notes and reminders are nobody else's business: what a private turn did with them stays in the reply. A
   * DM asked for in private is one line there that says neither who got it nor whether it arrived
   */
  async function finishSlash(result: TurnResult, x: Ending): Promise<FinishedTurn> {
    const { sensitive, rows, color, beforeBind } = x;
    let { plan } = result;
    let { answer, done } = x;
    const isDm = (step: { tool: string }): boolean => step.tool === DM_TOOL;
    const hidesDms = isPrivate && [...result.executed, ...(plan?.steps ?? [])].some(isDm) && membersReadIt();
    const isHiddenDm = (step: { tool: string }): boolean => hidesDms && isDm(step);
    // the card would stand in the channel, with the whole text and who gets it
    if (plan?.steps.some(isHiddenDm)) {
      await dropPlan(plan);
      plan = null;
      answer = DM_ON_CARD;
    }
    let card: Message | null = null;
    /** why the card that was posted doesn't count */
    let lost: string | null = null;
    const numbered = result.executed.length > 1;
    const doneOf = (steps: TurnResult["executed"]) => doneBlock(steps, { turnId: opts.turnId, color, numbered });
    const forAsker = (step: ExecutedStep): boolean => wasPersonal(step) || isHiddenDm(step);
    const forAll = isPrivate ? result.executed.filter((step) => !wasPersonal(step) || isHiddenDm(step)) : [];
    const visible = doneOf(forAll.map((step) => (isHiddenDm(step) ? { ...step, ok: true, line: SENT_STAFF_MESSAGE, undoable: false } : step)));
    if (plan || visible) {
      const own = plan ? approvalCard(plan, { color, sendsFile: true }) : null;
      // a public answer that read others' text doesn't sit above its card either
      const behind = plan !== null && !isPrivate && !sensitive && (plan.tainted || result.tainted) && answer !== "";
      if (behind) hold(`${OWN_WORDS}\n${answer}`);
      card = await sendInChannel({
        content: behind ? OWN_WORDS_HINT : "",
        embeds: [...(own ? [own.embed] : []), ...(visible ? [visible.embed] : [])],
        buttons: [...(own?.buttons ?? []), ...(behind ? [showButton(opts.turnId)] : []), ...(visible?.buttons ?? [])],
        file: own?.file,
      });
      if (card && visible) {
        done = doneOf(result.executed.filter(forAsker));
        // the [Undo] in the reply undoes these too
        if (done) rememberDone(card, forAll.filter((step) => !forAsker(step)).flatMap((step) => step.actionId ?? []));
      }
      if (plan && !card) await dropPlan(plan);
      if (plan && card) {
        lost = await whyNotKept(plan, card, beforeBind);
        if (lost !== null) await takeBack(card, lost, visible);
      }
      if (plan && (!card || lost !== null)) answer = [lost ?? NO_CARD, answer].filter(Boolean).join("\n\n");
      else if (behind) answer = ON_THE_CARD;
    }
    const waiting = (): PlanRecord | null => (card && lost === null ? plan : null);
    const finished = (ids: string[]): FinishedTurn => ({ messageIds: [...ids, ...(card ? [card.id] : [])], cardChannelId: waiting() ? card!.channelId : null, cardMessageId: waiting() ? card!.id : null });
    const texts = waiting() ? ownTexts(plan!, color) : null;
    const end = { embeds: [...(texts ? [texts] : []), ...(done ? [done.embed] : [])], buttons: done?.buttons ?? [], rows };

    if (sensitive && answer) {
      // a public "thinking…" can't be made private, so the answer follows on its own
      const head = await put({ content: SENT_PRIVATELY, ...end });
      const { pages, file } = checkedPages(answer, PAGES, null);
      // when that line failed, the first follow-up would take the public "thinking…" over, and Discord ignores its
      // private flag: nothing follows then
      let sent = head !== null;
      if (head) for (const [i, page] of pages.entries()) sent = (await followUpPrivately({ content: page, file: i === pages.length - 1 ? file : null })) && sent;
      if (!sent) {
        hold(answer);
        await put({ ...end, content: HELD_NOTICE, buttons: [showButton(opts.turnId), ...end.buttons] });
      }
      return finished(head ? [head.id] : []);
    }
    const threaded = plan ? null : await putWithThread(answer, end);
    if (threaded) return { ...finished(threaded.messageIds), ...(threaded.thread ? { thread: threaded.thread } : {}) };
    const { pages, file } = answerPages(answer);
    const said = pages.length || done ? pages : [plan ? ON_THE_CARD : NO_ANSWER];
    const ids = await putPages(said, { ...end, file });
    // nobody approves a text they were not shown
    if (texts && ids.length < Math.max(1, said.length) && (await dropPlan(plan!))) {
      lost = TEXT_NOT_SHOWN;
      await takeBack(card!, lost, visible);
    }
    return finished(ids);
  }

  /** a card nobody can approve becomes one line; what the turn did stays under it */
  async function takeBack(card: Message, line: string, done: Ending["done"]): Promise<void> {
    await editMessage(card, () => bodyOf({ content: line, embeds: done ? [done.embed] : [], buttons: done?.buttons ?? [] }));
  }

  async function followUpPrivately(payload: Payload): Promise<boolean> {
    if (target.kind !== "interaction") return false;
    try {
      await target.interaction.followUp({ ...bodyOf(payload), flags: MessageFlags.Ephemeral });
      return true;
    } catch (err) {
      logger.warn({ err, turnId: opts.turnId }, "could not send an AI answer privately");
      return false;
    }
  }

  return {
    text(snapshot) {
      if (closed) return;
      text = snapshot;
      if (snapshot.trim()) statusLine = "";
      if (quiet && !held) return;
      guard(snapshot);
      flush();
    },
    status(line) {
      if (closed) return;
      statusLine = cut(line.replace(/\s+/g, " ").trim(), 200);
      flush();
    },
    demoteText() {
      if (closed) return;
      // the first line of what Claude said before using a tool, as a status line; hidden where it may not be shown
      preamble = quiet ? "" : cut(text.replace(/\s+/g, " ").trim(), 200);
      text = "";
      flush();
    },
    sensitive() {
      if (closed || isPrivate) return;
      quiet = true;
      text = "";
      preamble = "";
      statusLine ||= "Working…";
      flush();
    },
    async replace(said) {
      if (closed) return;
      text = "";
      preamble = "";
      statusLine = "";
      close();
      // words that don't count any more go at once. Over a status line, or nothing, the turn's end is soon enough: it says the same, or says it to the asker alone
      if (begun) await put({ content: checked(said) || NO_ANSWER });
    },
    finish(result, { color, extras, beforeBind }) {
      close();
      const ending: Ending = {
        answer: finalText(result, (extras?.line ?? "").replace(/\s+/g, " ").trim()),
        // others can read the reply, and the answer holds what not all of them may know
        sensitive: result.sensitive && !isPrivate && !CODE_WRITTEN.has(result.status),
        done: doneBlock(result.executed, { turnId: opts.turnId, color }),
        rows: extras?.rows ?? [],
        color,
        beforeBind,
      };
      // the turn may have archived the thread it was asked in
      return inOpenThread(channel, () => (target.kind === "interaction" ? finishSlash(result, ending) : finishReply(result, ending)));
    },
    async fail(said) {
      close();
      const message = await inOpenThread(channel, () => put({ content: checked(said) || NO_ANSWER }));
      return message ? [message.id] : [];
    },
    async leave(words = false) {
      close();
      const live = posting ? await posting : posted;
      if (!live) return true;
      if (begun && !words) return false;
      dropLiveEdit(channelId, messageKey);
      // the reply of a command or press stays with whoever says why there is no answer
      if (target.kind === "interaction") return true;
      return live.delete().then(
        () => true,
        (err: unknown) => discordCode(err) === UNKNOWN_MESSAGE,
      );
    },
  };
}
