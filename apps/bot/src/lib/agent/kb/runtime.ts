// The knowledge base of the running bot, set when ZARU's AI starts. Until then, and with AI_AGENT=off, kbRuntime() is
// null. This file loads nothing, so everything may ask it. It also keeps what a turn leaves for the moment its answer
// is posted: what the server had no answer to, and what the asker needs a person for.
import type { KbHelpChannel } from "@knox/config";
import type { KbStore } from "./types.js";

export type ContactAbout = "question" | "appeal" | "report" | "about_staff" | "server_problem";
export type TurnNotes = {
  /** the words server_faq looked for and didn't find */
  gap?: string;
  /** contact_staff was used, and there is a way to staff */
  contact?: ContactAbout;
};

export type KbRuntime = {
  store: KbStore;
  /** has the other ways to ask an entry written, by itself, later */
  queuePhrasings(guildId: string, id: number): void;
};

let runtime: KbRuntime | null = null;
export const kbRuntime = (): KbRuntime | null => runtime;
export function setKbRuntime(next: KbRuntime | null): void {
  runtime = next;
}

/** what ZARU does by itself in this help channel; undefined when it isn't one, or the AI is off */
export const helpModeOf = async (guildId: string, channelId: string): Promise<KbHelpChannel["mode"] | undefined> =>
  (await runtime?.store.settings.get(guildId))?.helpChannels.find((one) => one.id === channelId)?.mode;

const NOTES_MS = 15 * 60_000;
const notes = new Map<string, TurnNotes & { at: number }>();

/** undefined takes one back: a later search in the same turn found something */
export function noteForTurn(turnId: string, what: TurnNotes, now = Date.now()): void {
  for (const [id, { at }] of notes) if (now - at >= NOTES_MS) notes.delete(id);
  notes.set(turnId, { ...notes.get(turnId), ...what, at: now });
}

export const notesOf = (turnId: string): TurnNotes => notes.get(turnId) ?? {};
export const dropNotes = (turnId: string): void => void notes.delete(turnId);
