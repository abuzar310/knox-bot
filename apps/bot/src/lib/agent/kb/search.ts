// Who may see an entry, and which ones answer a question (knowledge.md §2.3, §5.3). visibleHere is the one place that
// decides: for hits, titles, quotes and what the judge gets alike, also for what comes from memory. The store's SQL
// holds the same rules, so entries nobody here may see never take a place among the first.
import type { Guild, GuildBasedChannel } from "discord.js";
import type { KbSettings } from "@knox/config";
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
const SETTINGS_MS = 60_000;

/** the ids of so many deleted messages are kept, for a question whose message goes while it is still being looked at */
const GONE_MAX = 500;

/**
 * The store as the bot uses it: each server's titles are kept for five minutes and its settings for one, until a write;
 * and it knows which messages it holds something about, because a server deletes and edits many that mean nothing here
 */
export function withMemory(store: KbStore): KbStore {
  type Kept<T> = Map<string, { at: number; value: Promise<T> }>;
  const titles: Kept<KbTitle[]> = new Map();
  const settings: Kept<KbSettings> = new Map();
  const after = async <T>(kept: { delete(guildId: string): boolean }, guildId: string, write: Promise<T>): Promise<T> => {
    // before, so nobody gets the old ones meanwhile, and after, because a read may have begun in between
    kept.delete(guildId);
    try {
      return await write;
    } finally {
      kept.delete(guildId);
    }
  };
  const recall = <T>(kept: Kept<T>, guildId: string, ms: number, read: () => Promise<T>): Promise<T> => {
    const known = kept.get(guildId);
    if (known && Math.abs(Date.now() - known.at) < ms) return known.value;
    const value = read();
    const entry = { at: Date.now(), value };
    kept.set(guildId, entry);
    value.catch(() => kept.get(guildId) === entry && kept.delete(guildId));
    return value;
  };
  const behind = new Map<string, Promise<Set<string>>>();
  const gone = new Set<string>();
  const messagesOf = (guildId: string): Promise<Set<string>> => {
    const known = behind.get(guildId) ?? store.messageIds(guildId).then((ids) => new Set(ids));
    behind.set(guildId, known);
    known.catch(() => behind.delete(guildId));
    return known;
  };
  const hold = async (guildId: string, messageId: string | null | undefined): Promise<void> => {
    if (messageId) (await messagesOf(guildId).catch(() => null))?.add(messageId);
  };
  /** which of these it holds something about; all of them while nobody can say */
  const ours = async (guildId: string, ids: readonly string[]): Promise<string[]> => {
    const known = await messagesOf(guildId).catch(() => null);
    return ids.filter((id) => !known || known.has(id));
  };
  return {
    ...store,
    async add(row) {
      await hold(row.guildId, row.sourceMessageId);
      return after(titles, row.guildId, store.add(row));
    },
    async edit(guildId, id, patch, expect) {
      await hold(guildId, patch.sourceMessageId);
      return after(titles, guildId, store.edit(guildId, id, patch, expect));
    },
    async messagesGone(guildId, ids) {
      for (const id of ids) gone.add(id);
      for (const oldest of gone) {
        if (gone.size <= GONE_MAX) break;
        gone.delete(oldest);
      }
      const held = await ours(guildId, ids);
      if (held.length) await store.messagesGone(guildId, held);
    },
    async messageEdited(guildId, messageId) {
      if ((await ours(guildId, [messageId])).length) await store.messageEdited(guildId, messageId);
    },
    questions: {
      ...store.questions,
      async note(row) {
        if (row.messageId && gone.has(row.messageId)) return null;
        await hold(row.guildId, row.messageId);
        const made = await store.questions.note(row);
        // it was deleted while its row was being written
        if (!made?.messageId || !gone.has(made.messageId)) return made;
        await store.messagesGone(row.guildId, [made.messageId]);
        return null;
      },
      async byMessage(guildId, messageId) {
        return (await ours(guildId, [messageId])).length ? store.questions.byMessage(guildId, messageId) : null;
      },
    },
    remove: (guildId, ...rest) => after(titles, guildId, store.remove(guildId, ...rest)),
    titles: (guildId) => recall(titles, guildId, TITLES_MS, () => store.titles(guildId)),
    settings: {
      ...store.settings,
      get: (guildId) => recall(settings, guildId, SETTINGS_MS, () => store.settings.get(guildId)),
      save: (guildId, ...rest) => after(settings, guildId, store.settings.save(guildId, ...rest)),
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
