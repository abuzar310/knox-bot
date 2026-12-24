// Think harder (design-wave2.md §7.2): a member's own answer turn, with the members' tools and prompt, on the staff's
// model. It gives no more rights, only more thought, and it has limits of its own, so the ordinary answers go on when
// they are used up.
import type { Guild } from "discord.js";
import type { KnoxClient } from "../../../client.js";
import { logger } from "../../../logger.js";
import { blockedFor, claudePausedUntil, claudeSpendToday, deepHelps } from "../../claude.js";
import type { TurnProfile } from "../entry.js";
import { DEEP_LIMITS, DEEP_PER_GUILD, DEEP_PER_MEMBER, answerSettings, guildAiPolicy } from "../flags.js";
import { deepToday } from "./counts.js";

type Verdict = Awaited<ReturnType<TurnProfile["allowed"]>>;

const DAY = 24 * 60 * 60_000;
/** /ask with deep on never fails because of these limits */
export const PLAIN_LINE = "Answered the normal way: Think harder isn't available right now.";
const NOT_HERE = "Think harder isn't available here. Try again still works.";
const UNKNOWN = "I couldn't check today's limits just now. Try again in a moment.";

/** it is another model than an ordinary answer's, it is switched on, and this server is one of the owner's own or listed */
export function deepOffered(guild: Guild): boolean {
  return deepHelps() && answerSettings().deepDailyUsd > 0 && guildAiPolicy(guild).agent;
}

/** null: go on. Otherwise why not, for the person who asked */
async function whyNot(client: KnoxClient, guild: Guild, userId: string, now: number): Promise<string | null> {
  if (!deepOffered(guild)) return NOT_HERE;
  if (blockedFor("deep")) return `Think harder is resting until <t:${Math.ceil((claudePausedUntil("deep") ?? now + 60_000) / 1000)}:t>. Try again still works.`;
  const back = `It's back <t:${((Math.floor(now / DAY) + 1) * DAY) / 1000}:R>.`;
  const { mine, server } = await deepToday(client.db, guild.id, userId);
  if (mine >= DEEP_PER_MEMBER) return `You've used Think harder ${DEEP_PER_MEMBER} times today. ${back}`;
  if (server >= DEEP_PER_GUILD) return `Think harder is used up here for today. ${back}`;
  // of the whole bot, and what bounds the day: with a search one use costs a few times as much as without
  if ((claudeSpendToday().byJob.deep ?? 0) >= answerSettings().deepDailyUsd) return `Think harder is used up for today. ${back}`;
  return null;
}

/** otherwise: "refuse" for the button, which promised exactly this; "plain" for /ask, which is answered in any case */
export async function deepAllowed(client: KnoxClient, guild: Guild, userId: string, otherwise: "refuse" | "plain", now = Date.now()): Promise<Verdict> {
  const line = await whyNot(client, guild, userId, now).catch((err: unknown) => {
    logger.warn({ err, guildId: guild.id }, "the limits of Think harder could not be read: it doesn't run");
    return UNKNOWN;
  });
  if (line === null) return { go: "deep" };
  return otherwise === "plain" ? { go: "plain", line: PLAIN_LINE } : { refuse: line };
}

export const deepProfile = (client: KnoxClient, guild: Guild, userId: string, otherwise: "refuse" | "plain"): TurnProfile => ({
  job: "deep",
  limits: DEEP_LIMITS,
  allowed: () => deepAllowed(client, guild, userId, otherwise),
});
