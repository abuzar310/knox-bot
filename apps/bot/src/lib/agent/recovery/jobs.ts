// The daily backup (design-wave2.md §7.7): once per UTC day for each server with the staff agent, one server after
// another. When a lot of the server is gone since the last one, that one is kept longer and staff get a note.
import { setTimeout as sleep } from "node:timers/promises";
import { ActionRowBuilder, type ButtonBuilder, type Guild } from "discord.js";
import { and, eq, ne } from "drizzle-orm";
import { modeAllows, type GuildSettings } from "@knox/config";
import { dailyRuns } from "@knox/db";
import type { KnoxClient } from "../../../client.js";
import { logger } from "../../../logger.js";
import { streamChannelId } from "../../log-target.js";
import { guildJobBusy } from "../batch.js";
import { ToolRefusal } from "../errors.js";
import { agentEnabledFor, guildAiPolicy } from "../flags.js";
import { loadGovernance } from "../governance/policy-cache.js";
import { agentRuntime } from "../runtime.js";
import { deletesSince, restoredIds } from "../tools/recovery/backups.js";
import { joinAnd, plural } from "../tools/members/shared.js";
import { NO_PINGS, previewButton } from "../ui/cards.js";
import { MEMBERS_MAX, allShapes, capture, storeBackup, unpacked, type Backup } from "./capture.js";
import { bigLoss, compare } from "./compare.js";
import { linksFor, onServer } from "./rebuild.js";
import { needStore, type BackupRow } from "./store.js";

/** a bot that restarts over and over starts no backup, and the servers have loaded by then */
const AFTER_START_MS = 10 * 60_000;
/** an unchanged server is saved again after this, or its last daily copy would grow too old and go */
const SAME_FOR_MS = 7 * 86_400_000;
const PICTURES_PER_RUN = 50;
const KEEP_AFTER_LOSS_DAYS = 30;
const JOB = "ai_backup";

/** AI_BACKUPS=off stops the daily ones. One somebody asks for, and the copy before a restore, are still made */
export const backupsOff = (env: Record<string, string | undefined> = process.env): boolean => /^(?:off|false|0|no|none|disabled?)$/i.test(env.AI_BACKUPS?.trim() ?? "");

/** rejects when a server got none, so that areas/index.ts asks again in an hour; the ones that have theirs are not asked again */
export async function dailyBackups(client: KnoxClient, opts: { upSince?: number } = {}): Promise<void> {
  if (backupsOff()) return;
  const wait = (opts.upSince ?? Date.now() - process.uptime() * 1_000) + AFTER_START_MS - Date.now();
  if (wait > 0) await sleep(wait, undefined, { ref: false });
  let failed = 0;
  for (const guild of [...client.guilds.cache.values()]) {
    try {
      await dailyBackup(client, guild);
    } catch (err) {
      failed++;
      logger.warn({ err, guildId: guild.id }, "the daily backup of a server failed");
    }
  }
  if (failed) throw new Error(`${plural(failed, "server")} got no daily backup`);
}

async function dailyBackup(client: KnoxClient, guild: Guild): Promise<void> {
  if (!agentEnabledFor("agent") || !guildAiPolicy(guild).agent) return;
  const { settings } = await client.guildConfig.get(guild.id);
  if (!settings.moduleFlags.admin) return;
  const governance = await loadGovernance(client, guild.id);
  if (!governance) throw new Error("this server's AI settings can't be read right now");
  if (!modeAllows(governance.policy.mode, "staffActions")) return;
  // while Discord is down for a server its channels are missing here, and in the middle of a restore some still are
  if (guild.available === false) throw new Error("Discord doesn't show this server right now");
  if (guildJobBusy(guild.id)) throw new Error("a long job is running in this server");

  const today = new Date().toISOString().slice(0, 10);
  const claimed = await client.db
    .insert(dailyRuns)
    .values({ guildId: guild.id, job: JOB, lastDate: today })
    .onConflictDoUpdate({ target: [dailyRuns.guildId, dailyRuns.job], set: { lastDate: today }, setWhere: ne(dailyRuns.lastDate, today) })
    .returning({ guildId: dailyRuns.guildId });
  if (!claimed.length) return;
  try {
    await backUp(client, guild, settings, today);
  } catch (err) {
    // too big: it will be tomorrow as well, and in an hour
    if (err instanceof ToolRefusal && err.code === "limit") return void logger.warn({ guildId: guild.id, reason: err.reason }, "no daily backup of this server");
    await client.db.delete(dailyRuns).where(and(eq(dailyRuns.guildId, guild.id), eq(dailyRuns.job, JOB)));
    throw err;
  }
}

/** the day a server's member list was asked for in vain: one more try before a copy without it is stored */
const noList = new Map<string, string>();

async function backUp(client: KnoxClient, guild: Guild, settings: GuildSettings, today: string): Promise<void> {
  const { backups } = needStore();
  const server = { client, guild, settings };
  const captured = await capture(server, { newPictures: PICTURES_PER_RUN });
  if (captured.content.without.includes("holders") && guild.memberCount <= MEMBERS_MAX && noList.get(guild.id) !== today) {
    noList.set(guild.id, today);
    throw new Error("Discord didn't give the member list");
  }
  const before = await backups.newest(guild.id, "daily");
  if (before && before.hash === captured.hash && Date.now() - before.createdAt.getTime() < SAME_FOR_MS) return;
  const loss = before && (await lossSince(guild, before, captured.content));
  if (loss) await backups.pin(guild.id, before.id, KEEP_AFTER_LOSS_DAYS);
  await storeBackup(server, captured, { kind: "daily", createdBy: null });
  if (loss) await tellStaff(guild, settings, before, loss);
}

/** how much of a backup is gone that nobody had ZARU delete or take back; null when it isn't a lot */
async function lossSince(guild: Guild, before: BackupRow, now: Backup): Promise<{ channels: number; roles: number } | null> {
  const stored = await needStore().backups.get(guild.id, before.id);
  const then = stored && (await unpacked(stored.data).catch((err: unknown) => void logger.warn({ err, guildId: guild.id, id: before.id }, "a backup could not be read")));
  if (!then) return null;
  const [links, deleted] = await Promise.all([linksFor({ guild }, allShapes(then)), deletesSince(guild.id, before.createdAt)]);
  const found = compare(then, now, { of: links.of, exists: (kind, id) => onServer(guild, kind, id) });
  if (!bigLoss(found, then, () => false)) return null;
  // what ZARU made for someone goes when that is undone, up to a day after it was made
  const hours = Math.ceil((Date.now() - before.createdAt.getTime()) / 3_600_000) + 25;
  const rows = (await agentRuntime()?.store.actions.recent(guild.id, { sinceHours: hours, limit: 1_000 })) ?? [];
  const undone = new Set(rows.flatMap((row) => (row.undoState === "done" ? [...row.createdIds, ...(row.undo?.tool === "backup" ? restoredIds(row.undo.data) : [])] : [])));
  return bigLoss(found, then, ({ id }) => [id, links.of(id)].some((one) => deleted.has(one) || undone.has(one)));
}

async function tellStaff(guild: Guild, settings: GuildSettings, before: BackupRow, loss: { channels: number; roles: number }): Promise<void> {
  const what = joinAnd([...(loss.channels ? [plural(loss.channels, "channel")] : []), ...(loss.roles ? [plural(loss.roles, "role")] : [])]);
  const line = `🧯 ${what} from my backup of <t:${Math.floor(before.createdAt.getTime() / 1_000)}:f> (#${before.id}) ${loss.channels + loss.roles === 1 ? "is" : "are"} gone, and nobody had ZARU delete them. I'm keeping #${before.id} for ${KEEP_AFTER_LOSS_DAYS} days.`;
  const channelId = streamChannelId(settings, "mod");
  const channel = channelId ? await guild.channels.fetch(channelId).catch(() => null) : null;
  try {
    if (!channel?.isTextBased()) throw new Error("no mod log");
    await channel.send({ content: `${line} The button shows the server's owner what would come back, or an admin when it is only a few things; nothing runs before it is approved.`, components: [new ActionRowBuilder<ButtonBuilder>().addComponents(previewButton(before.id))], allowedMentions: NO_PINGS });
  } catch (err) {
    // the log channel may be one of those that are gone. A button only works in the server, so the owner gets the words
    logger.debug({ err, guildId: guild.id }, "the note about a big loss goes to the owner");
    const owner = await guild.fetchOwner().catch(() => null);
    await owner?.send({ content: `**${guild.name}:** ${line} To see what would come back, ask me in the server: "restore what is missing from backup #${before.id}".`, allowedMentions: NO_PINGS }).catch((failed: unknown) => logger.warn({ err: failed, guildId: guild.id }, "nobody could be told about a big loss"));
  }
}
