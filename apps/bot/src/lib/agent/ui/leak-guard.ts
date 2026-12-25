// The leak guard's memory (design.md §1.9): an answer with staff-only details, asked where other members can read, is
// kept here and only a notice with [Show me] is posted. Kept for 30 minutes and never written to disk or the database:
// after a restart the button says so.
export const HOLD_MS = 30 * 60_000;
const HOLDS_MAX = 300;

export const HELD_NOTICE = "🔒 This answer has details only some people here can see.";
export const SENT_PRIVATELY = "Sent to you privately.";
export const HOLD_GONE = "This expired with a restart; ask again.";
export const HOLD_EXPIRED = "This has expired; ask again.";

export type HeldAnswer = {
  turnId: string;
  guildId: string | null;
  askerId: string;
  /** the messages to show, in order, already checked */
  pages: string[];
  /** what doesn't fit in them */
  attachment: string | null;
};

const holds = new Map<string, { answer: HeldAnswer | null; until: number }>();

/** forgets the text of old holds; their ids stay a while, so [Show me] can say what happened */
function prune(now: number): void {
  for (const entry of holds.values()) if (entry.until <= now) entry.answer = null;
  for (const [id] of holds) {
    if (holds.size <= HOLDS_MAX) break;
    holds.delete(id);
  }
}

export function holdAnswer(answer: HeldAnswer, now = Date.now()): void {
  holds.delete(answer.turnId);
  holds.set(answer.turnId, { answer, until: now + HOLD_MS });
  prune(now);
}

/** the held answer, "expired" after 30 minutes, or null when this process never had it (a restart) */
export function heldAnswer(turnId: string, guildId: string | null, now = Date.now()): HeldAnswer | "expired" | null {
  prune(now);
  const entry = holds.get(turnId);
  if (!entry) return null;
  if (!entry.answer) return "expired";
  return entry.answer.guildId === guildId ? entry.answer : null;
}

export function resetLeakGuardForTests(): void {
  holds.clear();
}
