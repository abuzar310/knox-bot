// What a button needs and Discord can't give back: the question of a /ask, and an answer only its asker saw. Kept in
// memory for as long as the buttons work and never stored; after a restart the button says that the question is gone.
import type { Attachment } from "discord.js";

const KEEP_MS = 24 * 60 * 60_000;
const KEPT_MAX = 300;

export type Asked = {
  guildId: string;
  userId: string;
  question: string;
  attachment: Attachment | null;
  /** "" when there was none */
  answer: string;
};

const asked = new Map<string, Asked & { at: number }>();

export function rememberAsked(turnId: string, what: Asked, now = Date.now()): void {
  for (const [id, { at }] of asked) if (now - at >= KEEP_MS) asked.delete(id);
  asked.delete(turnId);
  asked.set(turnId, { ...what, answer: what.answer.slice(0, 4_000), at: now });
  for (const oldest of asked.keys()) {
    if (asked.size <= KEPT_MAX) break;
    asked.delete(oldest);
  }
}

export function askedIn(turnId: string, guildId: string, now = Date.now()): Asked | null {
  const known = asked.get(turnId);
  return known && known.guildId === guildId && now - known.at < KEEP_MS ? known : null;
}

export function countAsked(guildId: string, userId: string): number {
  return [...asked.values()].filter((one) => one.guildId === guildId && one.userId === userId).length;
}

/** everything of one person in one server; how many it were */
export function forgetAsked(guildId: string, userId: string): number {
  const before = asked.size;
  for (const [id, one] of asked) if (one.guildId === guildId && one.userId === userId) asked.delete(id);
  return before - asked.size;
}

export function resetAskedForTests(): void {
  asked.clear();
}
