import { PermissionFlagsBits } from "discord.js";
import { and, eq, isNotNull, isNull, lt, or, sql } from "drizzle-orm";
import { giveaways, memberProfiles, modCases, reminders } from "@knox/db";
import type { KnoxClient } from "./client.js";
import { finishGiveaway } from "./modules/community/lib/giveaway-finish.js";
import { logLine } from "./modules/moderation/lib/modlog.js";
import { logger } from "./logger.js";
import { pollFeeds } from "./lib/feeds/poller.js";
import { disableRaidMode } from "./modules/moderation/lib/raid.js";
import { runBumpReminders } from "./modules/community/lib/engagement.js";
import { runAnniversaries } from "./modules/community/lib/anniversaries.js";
import { runScheduledPosts } from "./modules/community/lib/scheduled-posts.js";
import { runTempRoles } from "./modules/moderation/lib/temp-roles.js";
import { tickVoiceXp } from "./lib/voice-xp.js";
import { flushStats, pruneStats } from "./lib/stats.js";
import { runEventReminders } from "./lib/event-reminders.js";
import { runWeeklyDigest } from "./modules/community/lib/digest.js";
import { runLotteryDraws } from "./modules/levels/lib/lottery.js";
import { postSelfRoleDrafts, runDelayedRoles, runFreeGames, runScheduledPurges } from "./lib/house-jobs.js";
import { runQuarantineExpiry } from "./modules/moderation/lib/quarantine.js";
import { runModmailReminders } from "./modules/community/lib/modmail.js";
import { hasNewerBanCase } from "./modules/moderation/lib/cases.js";
import { agentRuntime } from "./lib/agent/runtime.js";
import { sweepAutomodState } from "./modules/moderation/events/automod.js";

/** when each guild's member-count channel was last renamed (Discord allows two renames per ten minutes) */
const statsRenamedAt = new Map<string, number>();
/** temporary bans whose unban failed, by case id and when: tried again after a pause, and reported only once */
const unbanFailedAt = new Map<number, number>();
const UNBAN_RETRY_MS = 10 * 60_000;
/** Discord's "Unknown Ban": nobody to unban, so the case is simply over */
const UNKNOWN_BAN = 10026;
let running = false;
/** a reminder ZARU's AI set for a DM has this in place of a channel (REMINDER_DM_CHANNEL in lib/agent) */
const REMINDER_BY_DM = "dm";
/** the UTC day on which the AI's old records were last cleared */
let aiPrunedOn = -1;
/** when that may be tried again (ms): after a failure not on every tick */
let aiPruneAgainAt = 0;
const AI_PRUNE_AGAIN_MS = 60 * 60_000;

export function startJobs(client: KnoxClient) {
  setInterval(() => {
    // a slow tick must finish before the next starts, or a reminder goes out twice
    if (running) return;
    running = true;
    void tick(client).finally(() => {
      running = false;
    });
  }, 30_000);
}

export async function tick(client: KnoxClient) {
  // first and on its own: a job that throws further down must never keep someone quarantined past their time
  await step("quarantine expiry", () => runQuarantineExpiry(client));
  await step("mod-mail reminders", () => runModmailReminders(client));
  // every job runs on its own: one that throws (a slow database, one server's bad data) is logged and the rest
  // still run, so a broken giveaway can never hold back tempban lifts, reminders or voice XP
  await step("sweeps", async () => {
    // the message filter's in-memory counters only matter for a few minutes: drop the old ones (anti-nuke's are
    // swept with the client's other maps, see sweepStaleMaps in client.ts)
    sweepAutomodState();
    // a failing unban is tried again every ten minutes; an entry left that long is for a case closed some other way
    for (const [id, at] of unbanFailedAt) if (Date.now() - at > 3 * UNBAN_RETRY_MS) unbanFailedAt.delete(id);
  });

  await step("giveaways", async () => {
    const dueGiveaways = await client.db
      .select()
      .from(giveaways)
      .where(and(lt(giveaways.endsAt, new Date()), eq(giveaways.ended, false)));
    for (const row of dueGiveaways) {
      await finishGiveaway(client, row.id).catch((err) => logger.warn({ err, giveawayId: row.id }, "giveaway finish failed"));
    }
  });

  await step("reminders", async () => {
    const dueReminders = await client.db
      .select()
      .from(reminders)
      .where(lt(reminders.fireAt, new Date()));
    for (const row of dueReminders) {
      // claim it first: if sending is slow, the next tick won't send it again
      const claimed = await client.db.delete(reminders).where(eq(reminders.id, row.id)).returning({ id: reminders.id });
      if (!claimed.length) continue;
      if (row.channelId === REMINDER_BY_DM) {
        await client.users
          .send(row.userId, { content: `Reminder: ${row.text}`, allowedMentions: { parse: [] } })
          .catch((err) => logger.info({ err, reminderId: row.id }, "a reminder could not be sent by DM"));
        continue;
      }
      const guild = client.guilds.cache.get(row.guildId);
      const channel = guild ? await guild.channels.fetch(row.channelId).catch(() => null) : null;
      if (channel?.isTextBased() && !channel.isDMBased()) {
        await channel
          .send({ content: `<@${row.userId}> reminder: ${row.text}`, allowedMentions: { users: [row.userId] } })
          .catch(() => undefined);
      }
    }
  });

  // approval cards nobody pressed in time; nothing of the AI is loaded while it is off
  if (agentRuntime()) {
    await step("AI cards", async () => {
      const { sweepExpiredPlans } = await import("./lib/agent/ui/expiry.js");
      await sweepExpiredPlans(client);
    });
    await step("AI areas", async () => {
      const { runAreaJobs } = await import("./lib/agent/areas/index.js");
      await runAreaJobs(client);
    });
  }
  const today = Math.floor(Date.now() / 86_400_000);
  if (aiPrunedOn !== today && Date.now() >= aiPruneAgainAt) {
    aiPruneAgainAt = Date.now() + AI_PRUNE_AGAIN_MS;
    // once a day, and also with AI_AGENT=off: what the AI stored is kept no longer than docs/ai-agent.md says
    await step("AI records", async () => {
      const { pruneAgentData } = await import("./lib/agent/retention.js");
      await pruneAgentData(client.db);
      aiPrunedOn = today;
      aiPruneAgainAt = 0;
    });
  }

  await step("bump reminders", () => runBumpReminders(client));
  await step("scheduled posts", () => runScheduledPosts(client));
  await step("temp roles", () => runTempRoles(client));
  await step("lottery draws", () => runLotteryDraws(client));
  await step("delayed roles", () => runDelayedRoles(client));
  await step("self-role drafts", () => postSelfRoleDrafts(client));
  await step("scheduled purges", () => runScheduledPurges(client));
  void runFreeGames(client).catch((err) => logger.warn({ err }, "free games job failed"));

  await step("tempbans", async () => {
    // temporary bans whose time is up: lift them and close the case
    const expiredBans = await client.db
      .select()
      .from(modCases)
      .where(
        and(
          eq(modCases.type, "ban"),
          eq(modCases.active, true),
          isNotNull(modCases.durationMs),
          sql`${modCases.createdAt} + (${modCases.durationMs} || ' milliseconds')::interval < now()`,
        ),
      );
    for (const ban of expiredBans) {
      const guild = client.guilds.cache.get(ban.guildId);
      // ZARU is not in that server right now (or it is down): the case stays open and the ban lifts once it is back
      if (!guild?.available) continue;
      const failedAt = unbanFailedAt.get(ban.id);
      if (failedAt && Date.now() - failedAt < UNBAN_RETRY_MS) continue;
      // a later ban or unban decides now: this case only closes, so it can never lift a newer permanent ban
      if (await hasNewerBanCase(client.db, ban.guildId, ban.targetId, ban.caseNumber)) {
        await client.db.update(modCases).set({ active: false }).where(eq(modCases.id, ban.id));
        unbanFailedAt.delete(ban.id);
        continue;
      }
      const result = await guild.members
        .unban(ban.targetId, `Temporary ban (case #${ban.caseNumber}) ran out`)
        .then(() => "lifted" as const, (err: { code?: number }) => (err?.code === UNKNOWN_BAN ? ("gone" as const) : ("failed" as const)));
      const cached = await client.guildConfig.get(guild.id);
      if (result === "failed") {
        // only a lifted (or already gone) ban closes the case: closing it now would make the ban permanent
        if (!failedAt) {
          await logLine(guild, cached.settings, "Temporary ban could not be lifted", `<@${ban.targetId}> · case #${ban.caseNumber} · I'll keep trying every 10 minutes. Check that ZARU has Ban Members.`, 0xff5c5c);
        }
        unbanFailedAt.set(ban.id, Date.now());
        continue;
      }
      unbanFailedAt.delete(ban.id);
      await client.db.update(modCases).set({ active: false }).where(eq(modCases.id, ban.id));
      await logLine(guild, cached.settings, "Temporary ban ended", `<@${ban.targetId}> · case #${ban.caseNumber}${result === "lifted" ? "" : " (was already unbanned)"}`);
    }
  });

  const now = new Date();
  if (now.getUTCHours() === 8) {
    await step("birthdays", async () => {
      const year = now.getUTCFullYear();
      const month = now.getUTCMonth() + 1;
      const day = now.getUTCDate();
      // today's birthdays not yet wished this year; the year is written first so a restart can't repeat a wish
      const notYet = or(isNull(memberProfiles.birthdayLastYear), lt(memberProfiles.birthdayLastYear, year));
      const people = await client.db
        .select()
        .from(memberProfiles)
        .where(and(eq(memberProfiles.birthdayMonth, month), birthdayDays(year, month, day), notYet));
      // each server's birthday channel, looked up once per tick
      const birthdayChannels = new Map<string, Awaited<ReturnType<typeof birthdayChannel>>>();
      for (const person of people) {
        // the channel first: a wish that can't be posted yet (no channel set, or it can't be reached) is not used
        // up, so it still goes out today once the channel is there
        if (!birthdayChannels.has(person.guildId)) birthdayChannels.set(person.guildId, await birthdayChannel(client, person.guildId));
        const channel = birthdayChannels.get(person.guildId);
        if (!channel) continue;
        const claimed = await client.db
          .update(memberProfiles)
          .set({ birthdayLastYear: year })
          .where(and(eq(memberProfiles.guildId, person.guildId), eq(memberProfiles.userId, person.userId), notYet))
          .returning({ userId: memberProfiles.userId });
        if (!claimed.length) continue;
        await channel
          .send({ content: `Happy birthday <@${person.userId}>!`, allowedMentions: { users: [person.userId] } })
          .catch(() => undefined);
      }
    });
    await step("anniversaries", () => runAnniversaries(client, now));
    await step("stats prune", () => pruneStats(client).catch((err) => logger.debug({ err }, "stats prune failed")));
    if (now.getUTCDay() === 1) await step("weekly digest", () => runWeeklyDigest(client, now));
  }

  await step("raid mode expiry", async () => {
    // raid mode switches itself off when its time is up
    for (const guild of client.guilds.cache.values()) {
      const mod = (await client.guildConfig.get(guild.id)).settings.moderation;
      if (mod.raidMode && mod.raidModeUntil && new Date(mod.raidModeUntil).getTime() <= Date.now()) {
        await disableRaidMode(client, guild, "the time was up").catch((err) => logger.debug({ err, guildId: guild.id }, "raid mode auto-off failed"));
      }
    }
  });

  await step("stats channels", async () => {
    for (const guild of client.guilds.cache.values()) {
      const cached = await client.guildConfig.get(guild.id);
      const statsId = cached.settings.features.statsChannelId;
      if (!statsId) continue;
      if (Date.now() - (statsRenamedAt.get(guild.id) ?? 0) < 10 * 60_000) continue;
      const ch = await guild.channels.fetch(statsId).catch(() => null);
      if (ch && "setName" in ch) {
        const name = `Members: ${guild.memberCount}`;
        if (ch.name !== name) {
          statsRenamedAt.set(guild.id, Date.now());
          await ch.setName(name).catch(() => undefined);
        }
      }
    }
  });
  await step("voice xp", () => tickVoiceXp(client, 30));
  await step("stats flush", () => flushStats(client));
  await step("event reminders", () => runEventReminders(client));

  // creator and feed alerts run behind their own guard, so a slow feed never delays a reminder
  void pollFeeds(client).catch((err) => logger.warn({ err }, "feed poll failed"));
}

/** how long the other jobs wait for one that doesn't end */
const STEP_MS = 60_000;
/** jobs the tick went on without: they run on, and don't start again before they have ended */
const late = new Set<string>();

async function step(name: string, run: () => Promise<unknown>) {
  if (late.has(name)) return;
  // `then`, so that a job that throws before its first await fails like any other
  const work = Promise.resolve()
    .then(run)
    .catch((err: unknown) => logger.warn({ err, job: name }, "job failed"));
  let timer: NodeJS.Timeout | undefined;
  const waited = new Promise<"late">((resolve) => {
    timer = setTimeout(() => resolve("late"), STEP_MS);
  });
  const ended = await Promise.race([work, waited]);
  clearTimeout(timer);
  if (ended !== "late") return;
  logger.error({ job: name }, "a job doesn't end: the others go on without it, and it starts again once it has ended");
  late.add(name);
  void work.then(() => {
    late.delete(name);
    logger.info({ job: name }, "the job that took so long has ended");
  });
}

/** today's birthday days: a 29 February birthday is wished on the 28th in years without a 29th */
function birthdayDays(year: number, month: number, day: number) {
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  if (month === 2 && day === 28 && !leap) return or(eq(memberProfiles.birthdayDay, 28), eq(memberProfiles.birthdayDay, 29));
  return eq(memberProfiles.birthdayDay, day);
}

/** the server's birthday channel when one is set and ZARU can post there, else null */
async function birthdayChannel(client: KnoxClient, guildId: string) {
  const cached = await client.guildConfig.get(guildId);
  const channelId = cached.settings.features.birthdayChannelId;
  const guild = client.guilds.cache.get(guildId);
  if (!channelId || !guild) return null;
  const channel = await guild.channels.fetch(channelId).catch(() => null);
  if (!channel?.isTextBased() || channel.isDMBased()) return null;
  // a channel ZARU can't see or write in would use the wish up without posting it
  const me = guild.members.me ?? (await guild.members.fetchMe().catch(() => null));
  const send = channel.isThread() ? PermissionFlagsBits.SendMessagesInThreads : PermissionFlagsBits.SendMessages;
  return me && channel.permissionsFor(me)?.has([PermissionFlagsBits.ViewChannel, send]) ? channel : null;
}
