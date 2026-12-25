// The page's side of the letter box (docs/ai-brain/wave2/drafts/dashboard.md §3): it puts a question into the database,
// the running bot answers there. This is the only file of the website that writes a request or reads the AI's ledger, and
// whatever it exports begins with requireAiViewer.
import { PERSONAL_TOOLS, PRIVATE_TEXT_TOOLS, lookAnswerSchema, webRefusalSchema, type LookRequest } from "@knox/config";
import { addWebRequest, forgetWebAnswer, ledgerPage, openHolds, readWebRequest, turnFacts, turnWords, waitingCards, webIsBusy, withdrawWebRequest } from "@knox/db";
import { getDb } from "@/lib/db";
import { requireAiViewer, type AiViewer } from "./ai-access";
import { timelineFor, type BotAnswer, type Query, type TimelineResult } from "./ai-view";

const LOOK_EVERY_MS = 300;
/** nobody took the question by then: ZARU isn't there */
const TAKEN_MS = 2_500;
/** somebody took it, but the page doesn't wait longer */
const ANSWERED_MS = 8_000;

export async function loadTimeline(guildId: string, query: Query): Promise<TimelineResult> {
  const viewer = await requireAiViewer(guildId);
  if (!viewer.ok) return timelineFor(viewer, query, undefined as never);
  const { db } = getDb();
  const viewerId = viewer.userId;
  return timelineFor(viewer, query, {
    page: ({ ownOnly, filters: { before, ...filter }, limit }) => ledgerPage(db, guildId, { viewerId, ownOnly, personalTools: PERSONAL_TOOLS, filter, before, limit }),
    cards: ({ ownOnly, limit }) => waitingCards(db, guildId, { limit, ...(ownOnly ? { ownerId: viewerId } : {}) }),
    turns: (ids) => turnFacts(db, guildId, ids),
    words: ({ turnIds, everyone }) => turnWords(db, guildId, { turnIds, viewerId, serverOwner: everyone && viewer.serverOwner, privateTools: PRIVATE_TEXT_TOOLS }),
    holds: () => openHolds(db, guildId),
    ask: (request) => askZaru(viewer, request),
  });
}

async function askZaru({ guildId, userId }: AiViewer, { kind, ...payload }: LookRequest): Promise<BotAnswer> {
  const { db } = getDb();
  const added = await addWebRequest(db, { guildId, userId, kind, payload });
  if (!added.ok) return { kind: "none", why: added.why === "limit" ? "limit" : added.why === "size" ? "failed" : "offline" };
  const ref = { id: added.id, guildId, userId };
  const from = Date.now();
  let taken = false;
  for (;;) {
    await new Promise((resolve) => setTimeout(resolve, LOOK_EVERY_MS));
    const row = await readWebRequest(db, ref);
    if (!row) return { kind: "none", why: "failed" };
    if (row.status !== "pending" && row.status !== "running") {
      await forgetWebAnswer(db, ref).catch((err: unknown) => console.warn("a read answer of the bot could not be cleared:", err));
      return readAnswer(row);
    }
    const waited = Date.now() - from;
    taken ||= row.status === "running";
    // taken back in the database, so it can't run after the page has given up; when the bot was faster, the wait goes on
    if (!taken && waited >= TAKEN_MS) {
      if (await withdrawWebRequest(db, ref)) return { kind: "none", why: (await webIsBusy(db)) ? "busy" : "offline" };
      taken = true;
    }
    if (waited >= ANSWERED_MS) return { kind: "none", why: "busy" };
  }
}

function readAnswer({ status, result }: { status: string; result: unknown }): BotAnswer {
  if (status === "done") {
    const look = lookAnswerSchema.safeParse(result);
    return look.success ? { kind: "answer", look: look.data } : { kind: "none", why: "version" };
  }
  const said = webRefusalSchema.safeParse(result);
  if (status !== "refused") return { kind: "none", why: "failed" };
  if (!said.success) return { kind: "refused", line: "ZARU didn't let you in." };
  return said.data.code === "version" ? { kind: "none", why: "version" } : { kind: "refused", line: said.data.line };
}
