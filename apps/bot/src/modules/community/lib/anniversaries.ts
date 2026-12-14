// Once a day, members who joined on this date a year or more ago get a shout-out in the anniversary channel.
import { ne } from "drizzle-orm";
import { dailyRuns } from "@knox/db";
import type { KnoxClient } from "../../../client.js";
import { logger } from "../../../logger.js";

/** fetching every member is the expensive part; very large servers are skipped */
const MAX_MEMBERS = 5000;
const MAX_NAMED = 20;

function isLeapYear(year: number) {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

/**
 * how many years ago `joined` was, when `now` (UTC) is its anniversary; otherwise null. Someone who joined on
 * 29 February is celebrated on the 28th in years without one.
 */
export function anniversaryYears(joined: Date, now: Date): number | null {
  const years = now.getUTCFullYear() - joined.getUTCFullYear();
  if (years < 1 || joined.getUTCMonth() !== now.getUTCMonth()) return null;
  const leapDay = joined.getUTCMonth() === 1 && joined.getUTCDate() === 29;
  const day = leapDay && !isLeapYear(now.getUTCFullYear()) ? 28 : joined.getUTCDate();
  return now.getUTCDate() === day ? years : null;
}

export async function runAnniversaries(client: KnoxClient, now: Date) {
  const today = now.toISOString().slice(0, 10);
  for (const guild of client.guilds.cache.values()) {
    const cached = await client.guildConfig.get(guild.id);
    const channelId = cached.settings.features.anniversaryChannelId;
    if (!cached.settings.moduleFlags.community || !channelId) continue;
    if (guild.memberCount > MAX_MEMBERS) continue;
    // one run per server per UTC day, whatever restarts happen in between
    const claimed = await client.db
      .insert(dailyRuns)
      .values({ guildId: guild.id, job: "anniversary", lastDate: today })
      .onConflictDoUpdate({ target: [dailyRuns.guildId, dailyRuns.job], set: { lastDate: today }, setWhere: ne(dailyRuns.lastDate, today) })
      .returning({ guildId: dailyRuns.guildId });
    if (!claimed.length) continue;
    try {
      const members = await guild.members.fetch();
      const celebrating = [...members.values()]
        .flatMap((m) => {
          const years = m.user.bot || !m.joinedAt ? null : anniversaryYears(m.joinedAt, now);
          return years === null ? [] : [{ id: m.id, years }];
        })
        .sort((a, b) => b.years - a.years);
      if (!celebrating.length) continue;
      const channel = await guild.channels.fetch(channelId).catch(() => null);
      if (!channel || !channel.isTextBased() || channel.isDMBased()) continue;
      const named = celebrating.slice(0, MAX_NAMED);
      const lines = named.map((c) => `<@${c.id}> · ${c.years} ${c.years === 1 ? "year" : "years"}`);
      const more = celebrating.length > named.length ? `\n…and ${celebrating.length - named.length} more` : "";
      await channel.send({
        content: `🎉 **Server anniversary!** Joined **${guild.name}** on this day:\n${lines.join("\n")}${more}`,
        allowedMentions: { users: named.map((c) => c.id) },
      });
    } catch (err) {
      logger.debug({ err, guildId: guild.id }, "anniversaries failed");
    }
  }
}
