// A softban: banned and unbanned at once, so the last days of messages go and the person may come back.
import type { GuildMember, User } from "discord.js";
import { and, eq } from "drizzle-orm";
import type { GuildSettings } from "@knox/config";
import { modCases, type KnoxDb } from "@knox/db";
import { createCase } from "./cases.js";
import { formatDuration } from "./duration.js";
import { logLine, notifyTarget, sendModLog } from "./modlog.js";

const DAY_S = 86_400;
/** the job behind /tempban lifts a ban whose case has run out, so a restart in between can't leave anyone banned */
const CASE_MS = 60_000;
const UNBAN_AGAIN_MS = 1_500;

/** auditReason is the whole audit-log reason of the ban and of the unban */
export type Softban = { moderator: User; reason: string; deleteDays: number; settings: GuildSettings | null; auditReason: string; retryMs?: number };

/** the case number, and whether the ban is lifted already. Throws, with nothing left behind, when Discord refuses the ban */
export async function softbanMember(db: KnoxDb, member: GuildMember, input: Softban): Promise<{ caseNumber: number; lifted: boolean }> {
  const { guild, user } = member;
  const { reason, settings } = input;
  // a DM can't open once they are gone
  await notifyTarget(user, guild, "removed, you may join again", reason);
  const { caseNumber } = (await createCase(db, { guildId: guild.id, type: "ban", targetId: user.id, moderatorId: input.moderator.id, reason, durationMs: CASE_MS, active: true }))!;
  const ofCase = and(eq(modCases.guildId, guild.id), eq(modCases.caseNumber, caseNumber));
  try {
    await guild.bans.create(user.id, { deleteMessageSeconds: input.deleteDays * DAY_S, reason: input.auditReason });
  } catch (err) {
    await db.delete(modCases).where(ofCase);
    throw err;
  }
  const lift = () =>
    guild.bans.remove(user.id, input.auditReason).then(
      () => true,
      () => false,
    );
  let lifted = await lift();
  if (!lifted) {
    await new Promise((resolve) => setTimeout(resolve, input.retryMs ?? UNBAN_AGAIN_MS));
    lifted = await lift();
  }
  if (!lifted) {
    await logLine(guild, settings, "Member removed", `I removed ${user.tag} (case #${caseNumber}) but couldn't lift the ban yet. I keep trying every 10 minutes; /unban ${user.id} does it at once.`, 0xd7263d);
    return { caseNumber, lifted };
  }
  await db.update(modCases).set({ type: "kick", active: false, durationMs: null }).where(ofCase);
  await sendModLog(guild, settings, {
    title: "Member removed",
    caseNumber,
    action: `removed (may rejoin), messages of the last ${formatDuration(input.deleteDays * DAY_S * 1_000)} deleted`,
    target: user,
    moderator: input.moderator,
    reason,
    color: 0xd7263d,
  });
  return { caseNumber, lifted };
}
