// The bot's end of the letter box between the dashboard and ZARU (drafts/dashboard.md §3). Postgres wakes it with a
// NOTIFY; it claims one request after the other in the database, checks the person live and writes an answer. A request
// nobody took in time is dead, and one that was running when the bot stopped never runs again.
import { randomUUID } from "node:crypto";
import { webRequestSchema, type WebRefusal } from "@knox/config";
import { AI_WEB_CHANNEL, claimWebRequest, clearWebAnswers, failInterruptedWebRequests, finishWebRequest, longestWebWait, sayOnWebChannel, type WebRequestRow } from "@knox/db";
import type { KnoxClient } from "../../../client.js";
import { logger } from "../../../logger.js";
import { soon } from "../context/soon.js";
import { webAccess } from "./access.js";
import { look } from "./look.js";

const TIMES = {
  /** how long the bot waits for its own word on the channel */
  hearMs: 5_000,
  /** the look for new requests while nothing is heard */
  lookMs: 2_000,
  /** nobody waits longer for a page */
  answerMs: 10_000,
  /** a request that waited longer than this, in seconds, was not heard */
  unheardS: 3,
};
const MAX_AT_ONCE = 5;
const OWN_WORD = "self:";

export type WebOutcome = { status: "done"; result: unknown } | { status: "refused" | "failed"; result: WebRefusal };

const FAILED: WebOutcome = { status: "failed", result: { line: "Couldn't do that right now. Try again in a minute." } };

export async function answerWebRequest(client: KnoxClient, row: WebRequestRow): Promise<WebOutcome> {
  const payload = row.payload !== null && typeof row.payload === "object" && !Array.isArray(row.payload) ? row.payload : {};
  const request = webRequestSchema.safeParse({ ...payload, kind: row.kind });
  if (!request.success) return { status: "refused", result: { code: "version", line: "ZARU and this page are different versions. Update ZARU first." } };
  const access = await webAccess(client, row.guildId, row.userId);
  if (!access.ok) return { status: "refused", result: { line: access.line } };
  switch (request.data.kind) {
    case "look":
      return { status: "done", result: await look(client, access.viewer, request.data) };
  }
}

export type WebWorker = {
  start(): Promise<void>;
  /** takes nothing new from now on */
  stop(): void;
  /** the answers still being written */
  drain(): Promise<void>;
  /** the net under NOTIFY, on the bot's 30-second tick */
  tick(): Promise<void>;
};

export function createWebWorker(client: KnoxClient, opts: { answer?: typeof answerWebRequest; times?: Partial<typeof TIMES> } = {}): WebWorker {
  const { db, pool } = client;
  const times = { ...TIMES, ...opts.times };
  const answer = opts.answer ?? answerWebRequest;
  const running = new Map<string, Promise<void>>();
  let stopped = false;
  /** rows of the last run are closed, so from now on every running row is this run's */
  let clean = false;
  let listening = false;
  let warned = false;
  let word = "";
  let wordTimer: NodeJS.Timeout | undefined;
  let lookTimer: NodeJS.Timeout | undefined;
  let pumping: Promise<void> | null = null;
  let again = false;

  async function serve(row: WebRequestRow): Promise<void> {
    let outcome = FAILED;
    try {
      outcome = await soon(answer(client, row), times.answerMs);
    } catch (err) {
      logger.error({ err, request: row.id, kind: row.kind }, "a request from the dashboard failed");
    }
    try {
      if (await finishWebRequest(db, row.id, outcome.status, outcome.result)) return;
      logger.error({ request: row.id, kind: row.kind }, "the answer to a request from the dashboard is too big");
      await finishWebRequest(db, row.id, FAILED.status, FAILED.result);
    } catch (err) {
      logger.warn({ err, request: row.id }, "the answer to a request from the dashboard could not be stored");
    }
  }

  async function takeAll(): Promise<void> {
    if (!clean) {
      await failInterruptedWebRequests(db, "ZARU restarted while doing this. Reload the page.");
      clean = true;
    }
    while (!stopped && running.size < MAX_AT_ONCE) {
      const row = await claimWebRequest(db, [...running.keys()]);
      if (!row) return;
      const work = serve(row).finally(() => {
        running.delete(row.userId);
        void pump();
      });
      running.set(row.userId, work);
    }
  }

  /** takes what waits. One at a time, or two of them could take two requests of one person; a call meanwhile looks once more */
  function pump(): Promise<void> {
    if (stopped) return Promise.resolve();
    if (pumping) {
      again = true;
      return pumping;
    }
    pumping = (async () => {
      try {
        do {
          again = false;
          await takeAll();
        } while (again && !stopped);
      } catch (err) {
        logger.warn({ err }, "requests from the dashboard could not be read");
      } finally {
        pumping = null;
      }
    })();
    return pumping;
  }

  function lookOften(): void {
    if (stopped || lookTimer) return;
    lookTimer = setInterval(() => void pump(), times.lookMs);
    lookTimer.unref();
  }

  function heard(payload: string): void {
    if (stopped) return;
    if (!payload.startsWith(OWN_WORD)) return void pump();
    if (payload !== word) return;
    word = "";
    clearTimeout(wordTimer);
    clearInterval(lookTimer);
    lookTimer = undefined;
    if (warned) logger.info("the bot hears the dashboard again");
    warned = false;
  }

  function deaf(err?: unknown): void {
    if (stopped) return;
    lookOften();
    if (warned) return;
    warned = true;
    logger.error({ ...(err ? { err } : {}) }, `LISTEN doesn't work through this DATABASE_URL; use a direct or session-mode address. ZARU looks for the dashboard's requests every ${times.lookMs / 1000} seconds until it does`);
  }

  /** LISTEN succeeds through some poolers and then nothing arrives, so the bot says a word to itself and waits for it */
  function sayWord(): void {
    if (stopped) return;
    clearTimeout(wordTimer);
    word = `${OWN_WORD}${randomUUID()}`;
    wordTimer = setTimeout(deaf, times.hearMs);
    wordTimer.unref();
    sayOnWebChannel(db, word).catch((err: unknown) => logger.debug({ err }, "the bot's word on the dashboard's channel could not be sent"));
  }

  function listen(): void {
    if (stopped || listening) return;
    listening = true;
    // runs again after every reconnect; what came while the line was down is picked up then
    const connected = () => {
      sayWord();
      void pump();
    };
    clearTimeout(wordTimer);
    wordTimer = setTimeout(deaf, times.hearMs);
    wordTimer.unref();
    pool.listen(AI_WEB_CHANNEL, heard, connected).catch((err: unknown) => {
      listening = false;
      deaf(err);
    });
  }

  return {
    async start() {
      listen();
      await pump();
    },
    stop() {
      stopped = true;
      clearTimeout(wordTimer);
      clearInterval(lookTimer);
      lookTimer = undefined;
    },
    async drain() {
      // a claim on its way still gets its answer
      await pumping;
      await Promise.all(running.values());
    },
    async tick() {
      if (stopped) return;
      if (!listening) listen();
      else if (lookTimer) sayWord();
      const waited = await longestWebWait(db);
      if (waited !== null && waited > times.unheardS && !lookTimer) {
        lookOften();
        sayWord();
      }
      await pump();
      await clearWebAnswers(db);
    },
  };
}
