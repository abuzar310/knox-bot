// Who may see an entry, and which ones answer a question (knowledge.md §2.3, §5.3). visibleHere is the one place that
// decides: for hits, titles, quotes and what the judge gets alike, also for what comes from memory. The store's SQL
// holds the same rules, so entries nobody here may see never take a place among the first.
import type { Guild, GuildBasedChannel } from "discord.js";
import { audienceCovers } from "../gate.js";
import { label, oneLine } from "../sanitize.js";
import { coverage, fold, type Folded } from "./fold.js";
import type { KbEntry, KbPlace, KbStore, KbTitle } from "./types.js";

/** a word or two in common: worth showing to Claude */
export const CANDIDATE = 0.25;
/** good enough to be quoted without Claude, when no other entry comes near it */
const STRONG = 0.7;
const AHEAD = 0.2;
const PRESELECTED = 40;

export function visibleHere(entry: Pick<KbTitle, "audience" | "validUntil">, place: KbPlace, now = Date.now()): boolean {
  if (entry.validUntil && entry.validUntil.getTime() <= now) return false;
  return place.staff || entry.audience === "public";
}

export type KbHit = { entry: KbEntry; coverage: number };

/** "<#123>" says nothing to a search, the channel's name does */
export function plainPlaces(guild: Guild | undefined, text: string): string {
  return text.replace(/<#(\d{17,20})>/g, (_all, id: string) => guild?.channels.cache.get(id)?.name.replace(/[-_]/g, " ") ?? "").replace(/<(?:@[!&]?|a?:\w+:|t:)\d+(?::\w)?>/g, " ");
}

export const foldEntry = (guild: Guild | undefined, entry: Pick<KbEntry, "question" | "phrasings" | "body">): Folded => ({
  head: fold([plainPlaces(guild, entry.question), ...entry.phrasings].join(" \n ")),
  body: fold(plainPlaces(guild, entry.body)),
});

export async function searchKb(store: KbStore, guild: Guild, query: string, place: KbPlace): Promise<KbHit[]> {
  const words = fold(plainPlaces(guild, query));
  if (!words.length) return [];
  const found = await store.find(guild.id, words, place, PRESELECTED);
  return found
    .filter((entry) => entry.guildId === guild.id && visibleHere(entry, place))
    .map((entry) => ({ entry, coverage: coverage(words, foldEntry(guild, entry)) }))
    .filter((hit) => hit.coverage > 0)
    .sort((a, b) => b.coverage - a.coverage || b.entry.id - a.entry.id);
}

/** the one entry that clearly answers it */
export function strongHit(hits: readonly KbHit[]): KbEntry | null {
  const [first, next] = hits;
  return first && first.coverage >= STRONG && first.coverage - (next?.coverage ?? 0) >= AHEAD ? first.entry : null;
}

/** what an entry is called where its whole text has no place: its question, or the start of a fact */
export const titleOf = ({ question, body }: Pick<KbTitle, "question" | "body">, max = 100): string => oneLine(question || body.split("\n", 1)[0]!, max);

/** the titles this place may see, the most used first */
export async function titlesHere(store: KbStore, guildId: string, place: KbPlace, limit: number): Promise<KbTitle[]> {
  return (await store.titles(guildId)).filter((title) => visibleHere(title, place)).slice(0, limit);
}

const TITLES_MS = 5 * 60_000;

/** a store that keeps each server's titles for five minutes and drops them on every write */
export function withTitles(store: KbStore): KbStore {
  const kept = new Map<string, { at: number; titles: Promise<KbTitle[]> }>();
  const after = async <T>(guildId: string, write: Promise<T>): Promise<T> => {
    // before, so nobody gets the old ones meanwhile, and after, because a read may have begun in between
    kept.delete(guildId);
    try {
      return await write;
    } finally {
      kept.delete(guildId);
    }
  };
  return {
    ...store,
    add: (row) => after(row.guildId, store.add(row)),
    edit: (guildId, ...rest) => after(guildId, store.edit(guildId, ...rest)),
    remove: (guildId, ...rest) => after(guildId, store.remove(guildId, ...rest)),
    async titles(guildId) {
      const known = kept.get(guildId);
      if (known && Math.abs(Date.now() - known.at) < TITLES_MS) return known.titles;
      const titles = store.titles(guildId);
      kept.set(guildId, { at: Date.now(), titles });
      titles.catch(() => kept.delete(guildId));
      return titles;
    },
  };
}

export const linkTo = (guildId: string, channelId: string, messageId: string): string => `https://discord.com/channels/${guildId}/${channelId}/${messageId}`;

/** where an entry was copied from, for an answer in `here`; null when not everyone who reads that can open it */
export function sourceLink(guild: Guild, entry: Pick<KbEntry, "sourceChannelId" | "sourceMessageId">, here: GuildBasedChannel): string | null {
  const source = entry.sourceChannelId ? guild.channels.cache.get(entry.sourceChannelId) : undefined;
  if (!source || !entry.sourceMessageId || !audienceCovers(source, here, "messages")) return null;
  return linkTo(guild.id, source.id, entry.sourceMessageId);
}

/** the last line of an answer from an entry, written by code: "-# From: [How do I get verified?](link) · AI answer" */
export function sourceLine(guild: Guild, entry: KbEntry, here: GuildBasedChannel, note = "AI answer"): string {
  const link = sourceLink(guild, entry, here);
  const name = label(titleOf(entry, 80), 80);
  return `-# From: ${link ? `[${name}](${link})` : name} · ${note}`;
}
