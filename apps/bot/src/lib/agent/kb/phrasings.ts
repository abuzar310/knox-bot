// "Also asked as" (knowledge.md §5.5): the other ways members would ask for an entry, written once by Claude so the search
// finds it by them. They are search keys and nothing else: never shown, never posted, never given to Claude again. An
// entry works without them, so whatever goes wrong here is tried again by the daily job.
import type { Guild } from "discord.js";
import type { KnoxClient } from "../../../client.js";
import { logger } from "../../../logger.js";
import { extractJson } from "../../ai-json.js";
import { ClaudeError, askClaude, blockedFor } from "../../claude.js";
import { guildAiPolicy } from "../flags.js";
import { aiAllowed } from "../reach.js";
import { newNonce, untrustedBlock } from "../sanitize.js";
import { flat } from "../tools/read/common.js";
import { fold } from "./fold.js";
import { PHRASINGS, PHRASINGS_SCHEMA, phrasingsAnswer } from "./prompts.js";
import { kbRuntime } from "./runtime.js";
import type { KbEntry } from "./types.js";

const LINES_MAX = 12;
const LINE_MAX = 100;
const PER_DAY = 50;

/** clean, short, and each about something else than the ones before */
export function cleanLines(lines: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const line of lines) {
    const text = flat(line, LINE_MAX);
    const key = fold(text).join(" ");
    if (!key || seen.has(key) || out.length >= LINES_MAX) continue;
    seen.add(key);
    out.push(text);
  }
  return out;
}

/** a server with a few cents a day keeps them for its members' questions */
const mayHaveThem = async (guild: Guild | undefined): Promise<boolean> => !!guild && guildAiPolicy(guild).dailyUsd === null && (await aiAllowed(guild, "memberAnswers", null));

/** false: Claude can't be asked now, so there is no use in going on */
async function write(client: KnoxClient, entry: KbEntry): Promise<boolean> {
  if (blockedFor("answer")) return false;
  if (!(await mayHaveThem(client.guilds.cache.get(entry.guildId)))) return true;
  try {
    const user = untrustedBlock({ source: "fact", text: `${entry.question || "(no question)"}\n\n${entry.body}` }, newNonce());
    const { text } = await askClaude({ job: "answer", system: PHRASINGS, stableSystem: true, user, answerTokens: 500, schema: PHRASINGS_SCHEMA, guildId: entry.guildId });
    await kbRuntime()?.store.setPhrasings(entry.guildId, entry.id, cleanLines(phrasingsAnswer.parse(extractJson(text)).questions), entry.updatedAt);
    return true;
  } catch (err) {
    logger.warn({ err, guildId: entry.guildId, entryId: entry.id }, "the other ways to ask a saved answer could not be written: it is tried again tomorrow");
    return !(err instanceof ClaudeError);
  }
}

/** one at a time, however many were just saved */
let line: Promise<unknown> = Promise.resolve();

export function queuePhrasings(client: KnoxClient, guildId: string, id: number): void {
  line = line.then(async () => {
    const entry = await kbRuntime()?.store.get(guildId, id);
    if (entry) await write(client, entry);
  }).catch((err: unknown) => logger.warn({ err, guildId }, "a saved answer could not be read for its other questions"));
}

/** daily: the entries that have none yet */
export async function writeMissing(client: KnoxClient): Promise<void> {
  const mine = line.then(async () => {
    const ids: string[] = [];
    for (const guild of client.guilds.cache.values()) if (await mayHaveThem(guild)) ids.push(guild.id);
    for (const entry of (await kbRuntime()?.store.withoutPhrasings(ids, PER_DAY)) ?? []) if (!(await write(client, entry))) break;
  });
  line = mine.catch(() => undefined);
  await mine;
}

export const phrasingsDone = (): Promise<unknown> => line;
