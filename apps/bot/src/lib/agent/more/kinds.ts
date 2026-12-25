// The buttons under a member's answer, as data (design-wave2.md §7.2): what they are called, when they are offered and
// what their ids say. Nothing in here asks Discord or the database. An id says where the question is, so a press can
// be answered at once with nothing but what is in memory.
import { ActionRowBuilder, ButtonBuilder, ButtonStyle } from "discord.js";
import type { RerunKind } from "../context/content.js";
import { AI_BUTTON_PREFIX } from "../resolve.js";
import type { AgentMode, TurnEntry, TurnResult, TurnRow } from "../types.js";

export const KINDS: readonly RerunKind[] = ["again", "deep", "short", "easy", "long"];
/** how often one question can be asked again by a button */
export const PRESSES_MAX = 3;
/** a shorter answer that looked nothing up needs no buttons */
const LONG_ENOUGH = 200;

// ───────────────────────────────────────────────────────────── where the question is

export type Where =
  | {
      at: "message";
      id: string;
      /** the first of several quick messages; `id` is the last */
      first: string | null;
      /** the button stands in a thread, and the question in the channel the thread belongs to */
      up: boolean;
      /** only the asker saw this answer, so the next one is for them alone too */
      alone: boolean;
    }
  /** a public /ask of this person */
  | { at: "command"; askerId: string }
  /** a /ask that only its asker sees */
  | { at: "private" };

const MESSAGE = /^(x?)(u?)(\d{17,20})$/;
const COMMAND = /^s(\d{17,20})$/;
const SNOWFLAKE = /^\d{17,20}$/;

export function whereId(where: Where): string {
  if (where.at === "private") return "p";
  if (where.at === "command") return `s${where.askerId}`;
  return `${where.alone ? "x" : ""}${where.up ? "u" : ""}${where.id}${where.first ? `:${where.first}` : ""}`;
}

/** what whereId wrote; null for anything else */
export function parseWhere(parts: readonly string[]): Where | null {
  const [head = "", first, ...more] = parts;
  if (more.length) return null;
  const message = MESSAGE.exec(head);
  if (message) return first !== undefined && !SNOWFLAKE.test(first) ? null : { at: "message", id: message[3]!, first: first ?? null, up: !!message[2], alone: !!message[1] };
  if (first !== undefined) return null;
  if (head === "p") return { at: "private" };
  const command = COMMAND.exec(head);
  return command ? { at: "command", askerId: command[1]! } : null;
}

// ───────────────────────────────────────────────────────────── ids

const TURN = /^[a-z0-9]{1,40}$/;
const isKind = (word: string | undefined): word is RerunKind => (KINDS as readonly string[]).includes(word ?? "");

export const goId = (kind: RerunKind, turnId: string, where: Where): string => `${AI_BUTTON_PREFIX}go:${kind}:${turnId}:${whereId(where)}`;
export const moreId = (turnId: string, where: Where): string => `${AI_BUTTON_PREFIX}more:${turnId}:${whereId(where)}`;

export type Pressed = { turnId: string; where: Where };

/** what stands after "knox:ai:go:" */
export function parseGo([kind, ...rest]: readonly string[]): (Pressed & { kind: RerunKind }) | null {
  const pressed = parseMore(rest);
  return pressed && isKind(kind) ? { kind, ...pressed } : null;
}

/** what stands after "knox:ai:more:" */
export function parseMore([turnId = "", ...rest]: readonly string[]): Pressed | null {
  const where = parseWhere(rest);
  return where && TURN.test(turnId) ? { turnId, where } : null;
}

/** one of these buttons, whichever */
export const isMoreButton = (customId: string): boolean => customId.startsWith(`${AI_BUTTON_PREFIX}go:`) || customId.startsWith(`${AI_BUTTON_PREFIX}more:`);

/** the same buttons for a message in the thread of an answer, one level below the question. Other buttons stay as they are */
export function forThread(rows: readonly ActionRowBuilder<ButtonBuilder>[]): ActionRowBuilder<ButtonBuilder>[] {
  return rows.map((row) => {
    const moved = row.components.map((button) => {
      const copy = ButtonBuilder.from(button);
      const id = (button.data as { custom_id?: string }).custom_id ?? "";
      const [word, ...rest] = id.slice(AI_BUTTON_PREFIX.length).split(":");
      const go = word === "go" ? parseGo(rest) : null;
      const more = word === "more" ? parseMore(rest) : null;
      const { where, turnId } = go ?? more ?? {};
      if (!isMoreButton(id) || !turnId || where?.at !== "message") return copy;
      const up: Where = { ...where, up: true };
      return copy.setCustomId(go ? goId(go.kind, turnId, up) : moreId(turnId, up));
    });
    return new ActionRowBuilder<ButtonBuilder>().addComponents(moved);
  });
}

// ───────────────────────────────────────────────────────────── when they are offered

const RERUN = new RegExp(`^\\[(?:${KINDS.join("|")})\\] `);

/** the turn began with one of these buttons. Nobody can write that: entry.ts puts a space before their own "[" */
export const isRerun = (question: string): boolean => RERUN.test(question);

/** the first turn of the question this turn answered. A /ask with deep on carries a label too, but goes on from nothing */
export const rootOf = (row: Pick<TurnRow, "id" | "question" | "parentTurnId">): string => (isRerun(row.question) && row.parentTurnId ? row.parentTurnId : row.id);

export type Offer = { again: boolean; deep: boolean; more: boolean };
const NOTHING: Offer = { again: false, deep: false, more: false };

export function offerMore(
  result: Pick<TurnResult, "status" | "text" | "toolsUsed" | "plan" | "executed" | "discarded">,
  turn: {
    mode: AgentMode;
    entry: TurnEntry;
    /** its words wait behind [Show me], or a check keeps them back */
    held: boolean;
    /** how often this question was asked again, this time included */
    presses: number;
    /** Think harder means something here */
    deep: boolean;
  },
): Offer {
  // a staff turn may have done something, and doing it again is no better answer
  if (turn.mode !== "answer" || turn.entry === "slash_zaru" || turn.held || turn.presses >= PRESSES_MAX) return NOTHING;
  if (result.plan || result.executed.length || result.discarded) return NOTHING;
  if (result.status === "failed") return { ...NOTHING, again: true };
  // never after a refusal, so nobody presses until ZARU gives in
  if (result.status !== "answered" && result.status !== "stopped") return NOTHING;
  // a short line that names the mods is no answer to try again on: who wants a human has the way to one
  if (result.text.trim().length < LONG_ENOUGH && !result.toolsUsed.some((tool) => tool !== "staff_list")) return NOTHING;
  return { again: true, deep: turn.deep, more: true };
}

const grey = (customId: string, label: string, emoji?: string): ButtonBuilder => {
  const button = new ButtonBuilder().setCustomId(customId).setLabel(label).setStyle(ButtonStyle.Secondary);
  return emoji ? button.setEmoji(emoji) : button;
};

/** [Try again] [Think harder] [⋯]; null when nothing is offered */
export function moreRow(offer: Offer, turnId: string, where: Where): ActionRowBuilder<ButtonBuilder> | null {
  const buttons = [
    ...(offer.again ? [grey(goId("again", turnId, where), "Try again", "🔄")] : []),
    ...(offer.deep ? [grey(goId("deep", turnId, where), "Think harder", "🧠")] : []),
    ...(offer.more ? [grey(moreId(turnId, where), "⋯")] : []),
  ];
  return buttons.length ? new ActionRowBuilder<ButtonBuilder>().addComponents(buttons) : null;
}

/** the three ways to change an answer, in the private panel */
export const changeRow = (turnId: string, where: Where): ActionRowBuilder<ButtonBuilder> =>
  new ActionRowBuilder<ButtonBuilder>().addComponents(grey(goId("short", turnId, where), "Shorter", "✂️"), grey(goId("easy", turnId, where), "Simpler", "🔤"), grey(goId("long", turnId, where), "More detail", "➕"));
