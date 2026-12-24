// What the knowledge base keeps and how it is reached. Types only, so everything may import it. The store is an interface
// of its own: AgentStore belongs to the contract every tool is built on.
import type { KbSettings } from "@knox/config";

export type KbAudience = "public" | "staff";

/** an answer or a fact somebody saved */
export type KbEntry = {
  id: number;
  guildId: string;
  /** "" for a plain fact */
  question: string;
  body: string;
  /** "also asked as": for the search only, never shown and never given to Claude */
  phrasings: string[];
  audience: KbAudience;
  /** who wrote the text, and who saved it */
  authorId: string;
  savedBy: string;
  /** saved after reading other people's words, or from a form filled in with them */
  originTainted: boolean;
  sourceChannelId: string | null;
  sourceMessageId: string | null;
  /** when the message it was copied from was edited or deleted since */
  sourceChangedAt: Date | null;
  validUntil: Date | null;
  uses: number;
  helped: number;
  notHelped: number;
  createdAt: Date;
  updatedAt: Date;
};

export type NewKbEntry = Pick<KbEntry, "guildId" | "question" | "body" | "audience" | "authorId" | "savedBy" | "originTainted" | "sourceChannelId" | "sourceMessageId" | "validUntil"> &
  Partial<Pick<KbEntry, "phrasings" | "sourceChangedAt" | "uses" | "helped" | "notHelped" | "createdAt">>;
export type KbPatch = Partial<Pick<KbEntry, "question" | "body" | "audience" | "authorId" | "originTainted" | "sourceChannelId" | "sourceMessageId" | "validUntil">>;

export type KbTitle = Pick<KbEntry, "id" | "question" | "body" | "audience" | "validUntil">;

/** who is looking: only a staff turn may see what only staff may be told */
export type KbPlace = { staff: boolean };

export type KbOutcome = "answered" | "quoted" | "unanswered" | "to_staff";

/** a question about the server that a member asked; kept 30 days */
export type KbQuestion = {
  id: number;
  guildId: string;
  channelId: string;
  /** message, member and words are null after a slash command: there is no message the member could delete */
  messageId: string | null;
  userId: string | null;
  turnId: string | null;
  question: string | null;
  /** short, in English; "" when no AI looked at it */
  gist: string;
  outcome: KbOutcome;
  /** false: ZARU only watched */
  posted: boolean;
  topic: string | null;
  entryIds: number[];
  replyMessageId: string | null;
  staffReplyId: string | null;
  staffReplyBy: string | null;
  handoffAt: Date | null;
  helped: boolean | null;
  closedByEntry: number | null;
  createdAt: Date;
};
export type NewKbQuestion = Pick<KbQuestion, "guildId" | "channelId" | "messageId" | "userId" | "turnId" | "question" | "gist" | "outcome" | "posted"> & Partial<Pick<KbQuestion, "topic" | "entryIds" | "replyMessageId">>;
export type KbQuestionPatch = Partial<Pick<KbQuestion, "outcome" | "posted" | "replyMessageId" | "staffReplyId" | "staffReplyBy" | "handoffAt" | "helped" | "closedByEntry">> & { firstReplyAt?: Date; handoffRef?: string };

/** the server has as many entries as it may have */
export class KbFull extends Error {}

export interface KbStore {
  /** throws KbFull at the limit, counted in the same transaction */
  add(row: NewKbEntry): Promise<KbEntry>;
  get(guildId: string, id: number): Promise<KbEntry | null>;
  /** null: gone, or changed since `expect` (its updatedAt) */
  edit(guildId: string, id: number, patch: KbPatch, expect: Date): Promise<KbEntry | null>;
  remove(guildId: string, id: number, expect: Date): Promise<KbEntry | null>;
  /** for staff, newest first; with words, the best match first. Ended ones too */
  list(guildId: string, query: { words: readonly string[]; page: number; perPage: number }): Promise<{ rows: KbEntry[]; total: number }>;
  /** what this place may see and hasn't ended, best match first */
  find(guildId: string, words: readonly string[], place: KbPlace, limit: number): Promise<KbEntry[]>;
  /** every entry in short, the most used first; never to be used without visibleHere */
  titles(guildId: string): Promise<KbTitle[]>;
  touch(guildId: string, ids: readonly number[], verdict?: "helped" | "not_helped"): Promise<void>;
  /** the other ways to ask it; dropped when the entry changed since `expect` */
  setPhrasings(guildId: string, id: number, phrasings: string[], expect: Date): Promise<void>;
  /** entries of these servers without them yet, oldest first */
  withoutPhrasings(guildIds: readonly string[], limit: number): Promise<KbEntry[]>;
  /** writes the search words of entries that an older version indexed; how many */
  reindex(limit: number): Promise<number>;
  /** entries that end within these hours and that staff weren't told about */
  ending(hours: number): Promise<KbEntry[]>;
  reminded(guildId: string, id: number): Promise<void>;
  /** ids of the messages behind entries and questions of a server */
  messageIds(guildId: string): Promise<string[]>;
  /** questions go with their message; a saved entry stays and is marked */
  messagesGone(guildId: string, messageIds: readonly string[]): Promise<void>;
  /** the questions asked in these channels go too */
  channelsGone(guildId: string, channelIds: readonly string[]): Promise<void>;
  messageEdited(guildId: string, messageId: string): Promise<void>;
  questions: {
    /** null: this turn has one already, or its message is gone */
    note(row: NewKbQuestion): Promise<KbQuestion | null>;
    get(guildId: string, id: number): Promise<KbQuestion | null>;
    byMessage(guildId: string, messageId: string): Promise<KbQuestion | null>;
    update(guildId: string, id: number, patch: KbQuestionPatch): Promise<void>;
    /** newest first, at most 1,000 */
    since(guildId: string, days: number): Promise<KbQuestion[]>;
    /** the channels questions are stored for, for the ones that are gone */
    channelIds(guildId: string): Promise<string[]>;
    forgetUser(guildId: string, userId: string): Promise<number>;
  };
  settings: {
    get(guildId: string): Promise<KbSettings>;
    save(guildId: string, next: KbSettings, by: string): Promise<void>;
    /** the servers that have a help channel */
    guildIds(): Promise<string[]>;
  };
}
