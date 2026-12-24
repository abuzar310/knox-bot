// What the AI cost, added up per UTC day, server, job and model (docs/ai-brain/wave2/design-wave2.md §7.6). It only
// counts: nothing stops because of these numbers, and nobody is named in them.
import { and, eq, gt, lte, ne, sql } from "drizzle-orm";
import type { KnoxDb } from "./client.js";
import { aiUsage } from "./schema.js";

export type AiUsageSum = {
  /** UTC, YYYY-MM-DD */
  day: string;
  /** "": a call that belongs to no server */
  guildId: string;
  job: string;
  model: string;
  calls: number;
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
  webSearches: number;
  costUsd: number;
};

/** adds these sums to what stands there, all of them or none */
export async function addAiUsage(db: KnoxDb, sums: readonly AiUsageSum[]): Promise<void> {
  if (!sums.length) return;
  const more = (column: { name: string }) => sql.raw(`"ai_usage"."${column.name}" + excluded."${column.name}"`);
  await db
    .insert(aiUsage)
    .values(sums.map(({ input, cacheRead, cacheWrite, output, ...sum }) => ({ ...sum, inputTokens: input, cacheReadTokens: cacheRead, cacheWriteTokens: cacheWrite, outputTokens: output })))
    .onConflictDoUpdate({
      target: [aiUsage.day, aiUsage.guildId, aiUsage.job, aiUsage.model, aiUsage.payer],
      set: {
        calls: more(aiUsage.calls),
        inputTokens: more(aiUsage.inputTokens),
        cacheReadTokens: more(aiUsage.cacheReadTokens),
        cacheWriteTokens: more(aiUsage.cacheWriteTokens),
        outputTokens: more(aiUsage.outputTokens),
        webSearches: more(aiUsage.webSearches),
        costUsd: more(aiUsage.costUsd),
      },
    });
}

export type AiUsageDays = { usd: number; calls: number; webSearches: number };
export type AiUsageSummary = { today: AiUsageDays; days7: AiUsageDays; days30: AiUsageDays; /** dollars of the 30 days */ byJob: Record<string, number> };

const dayBefore = (day: string, days: number): string => new Date(Date.parse(`${day}T00:00:00Z`) - days * 86_400_000).toISOString().slice(0, 10);

/** one server's sums; `today` is the bot's day, as the rows have it. A row of a later day was written with a wrong clock */
export async function aiUsageSummary(db: KnoxDb, guildId: string, today: string): Promise<AiUsageSummary> {
  const rows = await db
    .select({ day: aiUsage.day, job: aiUsage.job, usd: sql<number>`sum(${aiUsage.costUsd})::float8`, calls: sql<number>`sum(${aiUsage.calls})::int`, webSearches: sql<number>`sum(${aiUsage.webSearches})::int` })
    .from(aiUsage)
    .where(and(eq(aiUsage.guildId, guildId), gt(aiUsage.day, dayBefore(today, 30)), lte(aiUsage.day, today)))
    .groupBy(aiUsage.day, aiUsage.job);
  const since = (days: number): AiUsageDays => {
    const from = dayBefore(today, days);
    return rows.filter((row) => row.day > from).reduce((sum, row) => ({ usd: sum.usd + row.usd, calls: sum.calls + row.calls, webSearches: sum.webSearches + row.webSearches }), { usd: 0, calls: 0, webSearches: 0 });
  };
  const byJob: Record<string, number> = {};
  for (const { job, usd } of rows) byJob[job] = (byJob[job] ?? 0) + usd;
  return { today: since(1), days7: since(7), days30: since(30), byJob };
}

/** what every other server together cost on this day, and how many they are. Never which */
export async function otherServersToday(db: KnoxDb, guildId: string, day: string): Promise<{ usd: number; servers: number }> {
  const [row] = await db
    .select({ usd: sql<number>`coalesce(sum(${aiUsage.costUsd}), 0)::float8`, servers: sql<number>`count(distinct ${aiUsage.guildId})::int` })
    .from(aiUsage)
    .where(and(eq(aiUsage.day, day), ne(aiUsage.guildId, guildId), ne(aiUsage.guildId, "")));
  return row ?? { usd: 0, servers: 0 };
}
