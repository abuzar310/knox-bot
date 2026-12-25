// Auto-responses: a trigger word or phrase and the reply ZARU gives, cached per server so each message costs a scan.
import type { GuildMember } from "discord.js";
import { autoResponses } from "@knox/db";
import type { KnoxClient } from "../../../client.js";

export type AutoResponse = typeof autoResponses.$inferSelect;
export const MATCHES = ["contains", "exact", "starts"] as const;
export type MatchKind = (typeof MATCHES)[number];
export const MAX_RESPONSES = 25;

export function normalizeTrigger(trigger: string) {
  return trigger.trim().toLowerCase().replace(/\s+/g, " ");
}

// letters (any script, with their vowel signs), digits and _: what a word is made of
const WORD_CHAR = /[\p{L}\p{M}\p{N}_]/u;

function isWordChar(ch: string | undefined) {
  return ch !== undefined && WORD_CHAR.test(ch);
}

/**
 * true when `trigger` sits at `at` in `text` as a whole word: where its first or last character is part of a word,
 * the text next to it must not be, so "hi" doesn't fire inside "this" or "history"
 */
function wholeWordAt(text: string, trigger: string, at: number) {
  const end = at + trigger.length;
  if (isWordChar(trigger[0]) && isWordChar(text[at - 1])) return false;
  if (isWordChar(trigger[trigger.length - 1]) && isWordChar(text[end])) return false;
  return true;
}

function containsWord(text: string, trigger: string) {
  for (let at = text.indexOf(trigger); at !== -1; at = text.indexOf(trigger, at + 1)) {
    if (wholeWordAt(text, trigger, at)) return true;
  }
  return false;
}

/** the first response whose trigger matches the message ("contains" and "starts" match whole words only) */
export function matchAutoResponse(content: string, rows: readonly AutoResponse[]): AutoResponse | null {
  const text = content.toLowerCase().replace(/\s+/g, " ").trim();
  if (!text) return null;
  for (const row of rows) {
    const t = row.trigger;
    if (!t) continue;
    const hit =
      row.match === "exact" ? text === t : row.match === "starts" ? text.startsWith(t) && wholeWordAt(text, t, 0) : containsWord(text, t);
    if (hit) return row;
  }
  return null;
}

export function renderReply(reply: string, member: GuildMember | null, authorMention: string, username: string, serverName: string) {
  return reply
    .replace(/\{user\}/g, authorMention)
    .replace(/\{username\}/g, member?.displayName ?? username)
    .replace(/\{server\}/g, serverName)
    .slice(0, 2000);
}

export async function loadAutoResponses(client: KnoxClient) {
  const rows = await client.db.select().from(autoResponses);
  client.autoResponses.clear();
  for (const row of rows) {
    const list = client.autoResponses.get(row.guildId) ?? [];
    list.push(row);
    client.autoResponses.set(row.guildId, list);
  }
}

export async function reloadGuildAutoResponses(client: KnoxClient, guildId: string) {
  const { eq } = await import("drizzle-orm");
  const rows = await client.db.select().from(autoResponses).where(eq(autoResponses.guildId, guildId));
  if (rows.length) client.autoResponses.set(guildId, rows);
  else client.autoResponses.delete(guildId);
}
