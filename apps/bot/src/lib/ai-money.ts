// Writes down what every call to Claude cost (design-wave2.md §7.6). claude.ts tells of each one right after it was
// counted; the sums wait in memory and go to the database every 30 seconds and at the shutdown. Nothing reads them to
// decide whether Claude may be called today: the $5 and the spend file do that.
import { addAiUsage, type AiUsageSum, type KnoxDb } from "@knox/db";
import { soon } from "./agent/context/soon.js";
import { setClaudeUsage, type ClaudeUse } from "./claude.js";
import { logger } from "../logger.js";

const WRITE_MS = 15_000;
const WARN_MS = 10 * 60_000;

let sums = new Map<string, AiUsageSum>();
let warnedAt = -Infinity;
/** one write at a time */
let writing: Promise<boolean> = Promise.resolve(true);

function add(sum: AiUsageSum): void {
  const key = [sum.day, sum.guildId, sum.job, sum.model].join("|");
  const known = sums.get(key);
  if (!known) return void sums.set(key, { ...sum });
  for (const part of ["calls", "input", "cacheRead", "cacheWrite", "output", "webSearches", "costUsd"] as const) known[part] += sum[part];
}

const note = ({ guildId, ...use }: ClaudeUse): void => add({ ...use, guildId: guildId ?? "" });

/** takes over what was counted before the AI started, and hears of every call from now on */
export function startAiMoney(): void {
  setClaudeUsage(note);
}

/**
 * false: the database hasn't taken them (yet). They wait for the next time only when it refused them: a statement that is
 * just slow still arrives. One that arrived and lost its answer counts twice, which is rare
 */
async function write(db: KnoxDb): Promise<boolean> {
  if (!sums.size) return true;
  const mine = sums;
  sums = new Map();
  const sent = addAiUsage(db, [...mine.values()]).catch((err: unknown) => {
    for (const sum of mine.values()) add(sum);
    throw err;
  });
  try {
    await soon(sent, WRITE_MS);
    return true;
  } catch (err) {
    if (Math.abs(Date.now() - warnedAt) >= WARN_MS) {
      warnedAt = Date.now();
      logger.warn({ err, waiting: sums.size }, "what the AI cost could not be stored: the sums wait in memory");
    }
    return false;
  }
}

export function flushAiMoney(db: KnoxDb): Promise<boolean> {
  return (writing = writing.then(() => write(db)));
}

export function resetAiMoneyForTests(): void {
  sums = new Map();
  warnedAt = -Infinity;
  writing = Promise.resolve(true);
  setClaudeUsage(null);
}
