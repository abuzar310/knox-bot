// /ai usage: what the AI cost in this server, for its admins. Dollars stand in private answers only, and what the whole
// bot costs its host only in the host's own server.
import type { Guild } from "discord.js";
import { aiUsageSummary, otherServersToday, type AiUsageDays, type AiUsageSummary } from "@knox/db";
import type { KnoxClient } from "../../../client.js";
import { guildAiPolicy, showsHostSpend } from "../../../lib/agent/flags.js";
import { flushAiMoney } from "../../../lib/ai-money.js";
import { claudeSpendToday, type ClaudeJob } from "../../../lib/claude.js";
import { logger } from "../../../logger.js";

const WORDS: Record<ClaudeJob, string> = { agent: "staff requests", plan: "staff requests", answer: "answers", chat: "answers", deep: "answers", moderation: "spam check", scan: "setup scan" };

const usd = (value: number): string => (value > 0 && value < 0.01 ? "under $0.01" : `$${value.toFixed(2)}`);
const counted = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;

/** "staff requests 62 % · answers 38 %", the biggest first */
export function sharesOf(byJob: Readonly<Record<string, number>>): string {
  const parts = new Map<string, number>();
  let total = 0;
  for (const [job, cost] of Object.entries(byJob)) {
    const name = WORDS[job as ClaudeJob] ?? job;
    parts.set(name, (parts.get(name) ?? 0) + cost);
    total += cost;
  }
  if (!total) return "";
  return [...parts]
    .sort((a, b) => b[1] - a[1])
    .map(([name, cost]) => `${name} ${cost / total < 0.005 ? "under 1" : Math.round((cost / total) * 100)} %`)
    .join(" · ");
}

/** the server's own numbers, up to the last call when the database takes it */
export async function usageOf(client: KnoxClient, guildId: string): Promise<AiUsageSummary> {
  await flushAiMoney(client.db);
  return aiUsageSummary(client.db, guildId, claudeSpendToday().day);
}

const dayLine = ({ usd: cost, calls, webSearches }: AiUsageDays): string => [usd(cost), counted(calls, "call"), ...(webSearches ? [counted(webSearches, "web search", "web searches")] : [])].join(" · ");

export async function usageText(client: KnoxClient, guild: Guild): Promise<string> {
  const home = showsHostSpend(guild);
  const spend = claudeSpendToday();
  try {
    const sums = await usageOf(client, guild.id);
    const others = home ? await otherServersToday(client.db, guild.id, spend.day) : null;
    const { dailyUsd } = guildAiPolicy(guild);
    return [
      "**AI use in this server** (a day starts at 00:00 UTC)",
      ...(sums.days30.calls
        ? [`**Today:** ${dayLine(sums.today)}`, `**7 days:** ${usd(sums.days7.usd)} · **30 days:** ${usd(sums.days30.usd)}`, `**Where it went (30 days):** ${sharesOf(sums.byJob) || "nothing that costs"}`]
        : ["No AI use counted here yet."]),
      `**Limit:** ${dailyUsd === null ? "none of its own. The whole bot rests at its daily limit." : `${usd(dailyUsd)} a day, set by the person who runs ZARU`}`,
      ...(others ? [`**Whole bot today:** ${usd(spend.usd)}${spend.budgetUsd === null ? "" : ` of ${usd(spend.budgetUsd)}`}`, `**Other servers today:** ${usd(others.usd)} (${counted(others.servers, "server")})`] : []),
      "-# These are ZARU's own counts. The real bill is in the Claude Console.",
    ].join("\n");
  } catch (err) {
    logger.warn({ err, guildId: guild.id }, "what the AI cost here could not be read");
    return "I can't read the counts right now. Try again in a minute.";
  }
}
