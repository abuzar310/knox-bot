// The parts of ZARU's AI that plug into the core (design-wave2.md §3.1), and the only place the core asks them. Every
// call but personalAreas() is guarded: an area that throws or takes too long is logged with its name and skipped, so
// one broken part breaks no turn, no tick, no start and no shutdown. With AI_AGENT=off nothing here is loaded.
import type { KnoxClient } from "../../../client.js";
import { logger } from "../../../logger.js";
import { soon } from "../context/soon.js";
import { setReach } from "../reach.js";
import { AI_BUTTON_PREFIX } from "../resolve.js";
import type { AnyAgentTool } from "../types.js";
import { answers } from "./answers.js";
import { cards } from "./cards.js";
import { control } from "./control.js";
import { hands } from "./hands.js";
import { knowledge } from "./knowledge.js";
import { recovery } from "./recovery.js";
import type { AgentArea, AreaPress, FinishExtras, TurnEnd, TurnStart } from "./types.js";
import { web } from "./web.js";

/** also the order of what they put under an answer */
export const AREAS: readonly AgentArea[] = [cards, knowledge, answers, web, hands, control, recovery];

/** how long somebody who waits for an answer waits for an area */
const TURN_MS = 2_000;
/** the answer stands by then, but its asker can't ask the next thing before this is over */
const AFTER_MS = 5_000;
const START_MS = 15_000;
/** the bot has 8 seconds to go down, and Discord, the running turns and the database want some of them */
const STOP_MS = 1_000;
const FLUSH_MS = 2_000;
/** how long a tick waits for one job; it runs on by itself then */
const JOB_MS = 20_000;
/** a daily job that failed is tried again on the same day, but not on every tick */
const JOB_AGAIN_MS = 60 * 60_000;

const skipped = (area: AgentArea, what: string) => (err: unknown): undefined => void logger.error({ err, area: area.name, what }, "a part of ZARU's AI failed or took too long: it was skipped");

/** what this area says within `ms`, or undefined. `then`, so that one that throws before its first await fails like any other */
const from = <T>(area: AgentArea, what: string, ms: number, run: () => Promise<T> | undefined): Promise<T | undefined> => soon(Promise.resolve().then(run), ms).catch(skipped(area, what));

// ───────────────────────────────────────────────────────────── tools and presses

export const areaTools: readonly AnyAgentTool[] = AREAS.flatMap((area) => area.tools ?? []);

export type AreaAction = { /** also with the Admin module off */ always: boolean; run(press: AreaPress, client: KnoxClient): Promise<void> };

/** who answers a knox:ai: button, menu or form that isn't one of the core's own; its errors are the caller's to show */
export function pressOf(customId: string): AreaAction | null {
  if (!customId.startsWith(AI_BUTTON_PREFIX)) return null;
  const [word = "", ...rest] = customId.slice(AI_BUTTON_PREFIX.length).split(":");
  for (const { presses } of AREAS) {
    if (!presses || !Object.hasOwn(presses, word)) continue;
    const action = presses[word]!;
    return { always: action.always === true, run: (press, client) => action.run(press, rest, client) };
  }
  return null;
}

// ───────────────────────────────────────────────────────────── one turn

/** a line that answers this turn without Claude, or null. It may take a while: whoever calls it looks again at what may have changed */
export async function beforeTurn(turn: TurnStart): ReturnType<NonNullable<AgentArea["before"]>> {
  for (const area of AREAS) {
    if (!area.before) continue;
    const answer = await from(area, "before", TURN_MS, () => area.before!(turn));
    if (answer) return answer;
  }
  return null;
}

export async function headerLines(turn: TurnStart): Promise<string[]> {
  return (await Promise.all(AREAS.map(async (area) => (area.header && (await from(area, "header", TURN_MS, () => area.header!(turn)))) ?? []))).flat();
}

/** what a message can hold */
const ROWS_MAX = 5;

/** null: no area puts anything there, so the finished answer waits for nobody */
export function underAnswer(turn: TurnEnd): Promise<FinishExtras> | null {
  return AREAS.some((area) => area.under) ? mergedUnder(turn) : null;
}

async function mergedUnder(turn: TurnEnd): Promise<FinishExtras> {
  const all = await Promise.all(AREAS.map(async (area) => (area.under && (await from(area, "under", TURN_MS, () => area.under!(turn)))) ?? null));
  const line = all.flatMap((extras) => extras?.line || []).join(" · ");
  return { rows: all.flatMap((extras) => extras?.rows ?? []).slice(0, ROWS_MAX), ...(line ? { line } : {}) };
}

export async function afterAnswer(turn: TurnEnd, messageIds: readonly string[]): Promise<void> {
  await Promise.all(AREAS.map((area) => area.after && from(area, "after", AFTER_MS, () => area.after!(turn, messageIds))));
}

// ───────────────────────────────────────────────────────────── start and shutdown

/**
 * Asks for the rules of reach.ts. Until they are there, and for good when they don't come, everything they are about is
 * closed: that begins with the call itself, before the first await.
 */
export async function startReach(client: KnoxClient): Promise<void> {
  const area = AREAS.find((one) => one.reach);
  if (!area) return;
  setReach(null);
  try {
    setReach(await area.reach!(client));
  } catch (err) {
    logger.error({ err, area: area.name }, "the rules about where ZARU's AI may read and work could not be loaded: it reads nothing and answers nobody");
  }
}

export async function initAreas(client: KnoxClient): Promise<void> {
  for (const area of AREAS) if (area.init) await from(area, "init", START_MS, () => area.init!(client));
}

/** jobs run between the two: never before the areas have started, and nothing new once the bot goes down */
let open = false;
let stopped = false;

export async function startAreas(client: KnoxClient): Promise<void> {
  for (const area of AREAS) if (area.start) await from(area, "start", START_MS, () => area.start!(client));
  open = !stopped;
}

export async function stopAreas(): Promise<void> {
  stopped = true;
  open = false;
  await Promise.all(AREAS.map((area) => area.stop && from(area, "stop", STOP_MS, () => area.stop!())));
}

export async function flushAreas(): Promise<void> {
  await Promise.all(AREAS.map((area) => area.flush && from(area, "flush", FLUSH_MS, () => area.flush!())));
}

// ───────────────────────────────────────────────────────────── jobs

type JobState = {
  running: boolean;
  /** the hour or day it last began in */
  slot: number | null;
  /** after a failure: when it may run again within that same hour or day, ms */
  againAt: number;
};
const jobs = new Map<string, JobState>();
const SLOT_MS = { tick: null, hour: 60 * 60_000, day: 24 * 60 * 60_000 } as const;

/** everything that is due, once per tick (30 seconds). An hourly or daily one runs after a start and then in every new hour or day (UTC) */
export async function runAreaJobs(client: KnoxClient, now: Date = new Date()): Promise<void> {
  const at = now.getTime();
  for (const area of AREAS) {
    for (const job of area.jobs ?? []) {
      if (!open) return;
      const what = `job ${job.name}`;
      const key = `${area.name}:${job.name}`;
      const state = jobs.get(key) ?? { running: false, slot: null, againAt: Infinity };
      jobs.set(key, state);
      const length = SLOT_MS[job.every];
      const slot = length && Math.floor(at / length);
      // the same job never runs twice at once, however long it takes
      if (state.running || (slot !== null && slot === state.slot && at < state.againAt)) continue;
      Object.assign(state, { running: true, slot, againAt: Infinity });
      const work = Promise.resolve()
        .then(() => job.run(client))
        .catch((err: unknown) => {
          state.againAt = at + JOB_AGAIN_MS;
          skipped(area, what)(err);
        })
        .finally(() => {
          state.running = false;
        });
      if (job.wait) await soon(work, JOB_MS).catch(() => logger.warn({ area: area.name, what }, "a job of ZARU's AI takes long: the others go on without it"));
    }
  }
}

// ───────────────────────────────────────────────────────────── /privacy

/** what the areas keep about one person. Nothing is caught here: whoever deletes data has to say which part failed */
export function personalAreas(): Array<{ name: AgentArea["name"]; personal: NonNullable<AgentArea["personal"]> }> {
  return AREAS.flatMap(({ name, personal }) => (personal ? [{ name, personal }] : []));
}

export function resetAreasForTests(): void {
  open = false;
  stopped = false;
  jobs.clear();
}
