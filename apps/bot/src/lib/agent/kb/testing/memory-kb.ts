// A KbStore in memory with the rules of the one on Postgres; store-contract.ts runs on both. Tests and practice runs only.
import { KB_LIMITS, kbSettingsSchema, type KbSettings } from "@knox/config";
import { fold, trunk } from "../fold.js";
import { setKbRuntime, type KbRuntime } from "../runtime.js";
import { KbFull, type KbEntry, type KbQuestion, type KbStore, type NewKbEntry } from "../types.js";

const HOUR = 3_600_000;

type Kept = KbEntry & { phrased: boolean; reminded: boolean };

export function createMemoryKb(opts: { now?: () => number } = {}): KbStore {
  const now = (): number => (opts.now ?? Date.now)();
  const copy = <T>(value: T): T => structuredClone(value);
  const entries = new Map<number, Kept>();
  const asked = new Map<number, KbQuestion>();
  const settings = new Map<string, KbSettings>();
  let ids = 0;

  const plain = ({ phrased: _p, reminded: _r, ...entry }: Kept): KbEntry => copy(entry);
  const mine = (guildId: string): Kept[] => [...entries.values()].filter((entry) => entry.guildId === guildId);
  const entryOf = (guildId: string, id: number): Kept | null => (entries.get(id)?.guildId === guildId ? entries.get(id)! : null);
  const current = (guildId: string, id: number, expect: Date): Kept | null => {
    const entry = entryOf(guildId, id);
    return entry && entry.updatedAt.getTime() === expect.getTime() ? entry : null;
  };
  const live = (entry: KbEntry): boolean => entry.validUntil === null || entry.validUntil.getTime() > now();
  /** how well the words fit, as ts_rank does it: the exact numbers don't matter, coverage() decides */
  const score = (entry: KbEntry, words: readonly string[]): number => {
    const head = fold([entry.question, ...entry.phrasings].join(" \n "));
    const body = fold(entry.body);
    const trunks = new Set([...head, ...body].map(trunk));
    return [...new Set(words)].reduce((sum, word) => sum + (head.includes(word) ? 1 : body.includes(word) ? 0.6 : trunk(word) && trunks.has(trunk(word)) ? 0.1 : 0), 0);
  };
  const ranked = (list: Kept[], words: readonly string[]): Kept[] =>
    list
      .map((entry) => ({ entry, points: score(entry, words) }))
      .filter(({ points }) => points > 0)
      .sort((a, b) => b.points - a.points || b.entry.id - a.entry.id)
      .map(({ entry }) => entry);
  const questionsOf = (guildId: string): KbQuestion[] => [...asked.values()].filter((question) => question.guildId === guildId).sort((a, b) => b.id - a.id);
  const forget = (which: (question: KbQuestion) => boolean): number => {
    const gone = [...asked.values()].filter(which);
    for (const question of gone) asked.delete(question.id);
    return gone.length;
  };
  const mark = (which: (entry: KbEntry) => boolean): void => {
    for (const entry of entries.values()) if (which(entry)) entry.sourceChangedAt = new Date(now());
  };

  return {
    async add(row) {
      if (mine(row.guildId).length >= KB_LIMITS.entries) throw new KbFull();
      const at = new Date(now());
      const entry: Kept = { phrasings: [], sourceChangedAt: null, uses: 0, helped: 0, notHelped: 0, createdAt: at, ...copy(row), id: ++ids, updatedAt: at, phrased: !!row.phrasings?.length, reminded: false };
      entries.set(entry.id, entry);
      return plain(entry);
    },
    async get(guildId, id) {
      const entry = entryOf(guildId, id);
      return entry && plain(entry);
    },
    async edit(guildId, id, change, expect) {
      const entry = current(guildId, id, expect);
      if (!entry) return null;
      const words = (change.question ?? entry.question) !== entry.question || (change.body ?? entry.body) !== entry.body;
      Object.assign(entry, copy(change), { updatedAt: new Date(Math.max(now(), entry.updatedAt.getTime() + 1)) });
      if (words) Object.assign(entry, { phrasings: [], phrased: false });
      if (change.validUntil !== undefined) entry.reminded = false;
      if (change.sourceMessageId !== undefined) entry.sourceChangedAt = null;
      return plain(entry);
    },
    async remove(guildId, id, expect) {
      const entry = current(guildId, id, expect);
      if (entry) entries.delete(id);
      return entry && plain(entry);
    },
    async list(guildId, { words, page, perPage }) {
      const all = words.length ? ranked(mine(guildId), words) : mine(guildId).sort((a, b) => b.id - a.id);
      return { rows: all.slice((page - 1) * perPage, page * perPage).map(plain), total: all.length };
    },
    async find(guildId, words, place, limit) {
      return ranked(mine(guildId).filter((entry) => live(entry) && (place.staff || entry.audience === "public")), words).slice(0, limit).map(plain);
    },
    async titles(guildId) {
      return mine(guildId)
        .sort((a, b) => b.uses - a.uses || b.id - a.id)
        .map(({ id, question, body, audience, validUntil }) => ({ id, question, body, audience, validUntil }));
    },
    async touch(guildId, wanted, verdict) {
      for (const id of wanted) {
        const entry = entryOf(guildId, id);
        if (entry) entry[verdict === "helped" ? "helped" : verdict === "not_helped" ? "notHelped" : "uses"]++;
      }
    },
    async setPhrasings(guildId, id, phrasings, expect) {
      const entry = current(guildId, id, expect);
      if (entry) Object.assign(entry, { phrasings: [...phrasings], phrased: true });
    },
    async withoutPhrasings(guildIds, limit) {
      return [...entries.values()].filter((entry) => guildIds.includes(entry.guildId) && !entry.phrased && live(entry)).slice(0, limit).map(plain);
    },
    async reindex() {
      return 0;
    },
    async ending(hours) {
      return [...entries.values()].filter((entry) => !entry.reminded && entry.validUntil && live(entry) && entry.validUntil.getTime() <= now() + hours * HOUR).map(plain);
    },
    async reminded(guildId, id) {
      const entry = entryOf(guildId, id);
      if (entry) entry.reminded = true;
    },
    async messageIds(guildId) {
      return [...new Set([...mine(guildId).map((entry) => entry.sourceMessageId), ...questionsOf(guildId).map((question) => question.messageId)])].flatMap((id) => id ?? []);
    },
    async messagesGone(guildId, messageIds) {
      forget((question) => question.guildId === guildId && messageIds.includes(question.messageId ?? ""));
      mark((entry) => entry.guildId === guildId && messageIds.includes(entry.sourceMessageId ?? ""));
    },
    async channelsGone(guildId, channelIds) {
      forget((question) => question.guildId === guildId && channelIds.includes(question.channelId));
      mark((entry) => entry.guildId === guildId && channelIds.includes(entry.sourceChannelId ?? ""));
    },
    async messageEdited(guildId, messageId) {
      mark((entry) => entry.guildId === guildId && entry.sourceMessageId === messageId);
    },
    questions: {
      async note(row) {
        if (row.turnId && [...asked.values()].some((question) => question.turnId === row.turnId)) return null;
        const question: KbQuestion = { topic: null, entryIds: [], replyMessageId: null, staffReplyId: null, staffReplyBy: null, handoffAt: null, helped: null, closedByEntry: null, ...copy(row), id: ++ids, createdAt: new Date(now()) };
        asked.set(question.id, question);
        return copy(question);
      },
      async get(guildId, id) {
        const question = asked.get(id);
        return question?.guildId === guildId ? copy(question) : null;
      },
      async byMessage(guildId, messageId) {
        return copy(questionsOf(guildId).find((question) => question.messageId === messageId) ?? null);
      },
      async update(guildId, id, { firstReplyAt: _first, handoffRef: _ref, ...change }) {
        const question = asked.get(id);
        if (question?.guildId === guildId) Object.assign(question, copy(change));
      },
      async since(guildId, days) {
        return copy(questionsOf(guildId).filter((question) => question.createdAt.getTime() > now() - days * 24 * HOUR).slice(0, 1_000));
      },
      async channelIds(guildId) {
        return [...new Set(questionsOf(guildId).map((question) => question.channelId))];
      },
      async forgetUser(guildId, userId) {
        return forget((question) => question.guildId === guildId && question.userId === userId);
      },
    },
    settings: {
      async get(guildId) {
        return copy(settings.get(guildId) ?? kbSettingsSchema.parse({}));
      },
      async save(guildId, next) {
        settings.set(guildId, kbSettingsSchema.parse(next));
      },
      async guildIds() {
        return [...settings].filter(([, one]) => one.helpChannels.length > 0).map(([guildId]) => guildId);
      },
    },
  };
}

/** a knowledge base in memory as the running one */
export function useMemoryKb(opts: { now?: () => number } = {}): KbRuntime & { queued: number[]; save(over: Partial<NewKbEntry> & { guildId: string; body: string }): Promise<KbEntry> } {
  const store = createMemoryKb(opts);
  const queued: number[] = [];
  const kb = {
    store,
    queued,
    queuePhrasings: (_guildId: string, id: number) => void queued.push(id),
    save: (over: Partial<NewKbEntry> & { guildId: string; body: string }) =>
      store.add({ question: "", audience: "public", authorId: "1", savedBy: over.authorId ?? "1", originTainted: false, sourceChannelId: null, sourceMessageId: null, validUntil: null, ...over }),
  };
  setKbRuntime(kb);
  return kb;
}
