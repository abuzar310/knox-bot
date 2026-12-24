// What [Stop] can reach: the turns and plans running in this process (design.md §1.9). It lives in memory on purpose.
// After a restart nothing is running any more, so an old Stop button says so.
type RunningTurn = { askerId: string; controller: AbortController };
type RunningPlan = { guildId: string; requesterId: string; controller: AbortController; stoppedBy: string | null };

const turns = new Map<string, RunningTurn>();
const plans = new Map<string, RunningPlan>();
/** what ended a moment ago, so a late press on Stop hears "already finished" and not "a restart" */
const ended = new Set<string>();
const ENDED_MAX = 500;

function remember(key: string): void {
  ended.add(key);
  for (const oldest of ended) {
    if (ended.size <= ENDED_MAX) break;
    ended.delete(oldest);
  }
}

/** [Stop] on this turn's message aborts the controller; call the returned function when the turn ends */
export function registerRunningTurn(turnId: string, askerId: string, controller: AbortController): () => void {
  const entry: RunningTurn = { askerId, controller };
  turns.set(turnId, entry);
  return () => {
    if (turns.get(turnId) !== entry) return;
    turns.delete(turnId);
    remember(`t:${turnId}`);
  };
}

export function runningTurn(turnId: string): RunningTurn | null {
  return turns.get(turnId) ?? null;
}

export function registerRunningPlan(planId: string, input: { guildId: string; requesterId: string; controller: AbortController }): () => void {
  const entry: RunningPlan = { ...input, stoppedBy: null };
  plans.set(planId, entry);
  return () => {
    if (plans.get(planId) !== entry) return;
    plans.delete(planId);
    remember(`p:${planId}`);
  };
}

/** a plan running in this guild; another guild's id finds nothing */
export function runningPlan(guildId: string, planId: string): RunningPlan | null {
  const entry = plans.get(planId);
  return entry?.guildId === guildId ? entry : null;
}

/** the plans this person asked for that run in this guild; without a person: every plan of this process */
export function runningPlansOf(guildId?: string, requesterId?: string): RunningPlan[] {
  return [...plans.values()].filter((plan) => guildId === undefined || (plan.guildId === guildId && plan.requesterId === requesterId));
}

export function endedRecently(kind: "t" | "p", id: string): boolean {
  return ended.has(`${kind}:${id}`);
}

export function resetRunningForTests(): void {
  turns.clear();
  plans.clear();
  ended.clear();
}
