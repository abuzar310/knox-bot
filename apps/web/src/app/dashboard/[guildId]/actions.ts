"use server";

import { revalidatePath } from "next/cache";
import { redirect, unstable_rethrow } from "next/navigation";
import { and, count, eq } from "drizzle-orm";
import { feedSubscriptions } from "@knox/db";
import { auth } from "@/auth";
import { KNOX_RANKS, MODULE_IDS, type KnoxRank, type ModuleId } from "@knox/shared";
import {
  canManageGuild,
  ensureGuildRow,
  updateGuildSettings,
  getGuildSettings,
  getPermissionRoles,
  setPermissionRole,
  type DiscordGuild,
} from "@/lib/guilds";
import { getDb } from "@/lib/db";
import { MAX_DASHBOARD_FEEDS, parseFeedKind, parseFeedSource } from "@/lib/feed-source";
import { LOGIN_EXPIRED_PATH, checkRankMappingAccess, getUserGuilds } from "../_lib/discord";
import { FormError, formErrorMessage } from "../_lib/rules";

const SNOWFLAKE = /^\d{17,20}$/;
const HEX_COLOR = /^#[0-9a-f]{6}$/i;

/**
 * Every save must come from someone who can manage that server on Discord: the page checks this before it
 * renders, and this checks it again before anything is written, because a form can name any guild id.
 */
async function requireGuildManager(
  guildId: string,
): Promise<{ userId: string; accessToken: string; guild: DiscordGuild }> {
  const session = await auth();
  // signed out, or the Discord login ran out (auth.ts ends the session with it): log in again
  if (!session?.user?.id || !session.accessToken) redirect(LOGIN_EXPIRED_PATH);
  if (!SNOWFLAKE.test(guildId)) throw new FormError("Bad server id");
  const guild = (await getUserGuilds(session.accessToken)).find((g) => g.id === guildId);
  if (!guild || !canManageGuild(guild)) throw new FormError("You can't manage that server");
  return { userId: session.user.id, accessToken: session.accessToken, guild };
}

const snowflakeOrNull = (raw: FormDataEntryValue | null) => {
  const v = String(raw ?? "").trim();
  if (!v) return null;
  if (!SNOWFLAKE.test(v)) throw new FormError("That id doesn't look like a Discord id");
  return v;
};

export async function saveOverviewAction(formData: FormData) {
  const guildId = String(formData.get("guildId") ?? "");
  const { userId, guild } = await requireGuildManager(guildId);
  const embedColor = String(formData.get("embedColor") ?? "#E8FF47").trim();
  if (!HEX_COLOR.test(embedColor)) throw new FormError("Colour must look like #E8FF47");
  const logChannelId = snowflakeOrNull(formData.get("logChannelId"));

  const moduleFlags = {} as Partial<Record<ModuleId, boolean>>;
  for (const id of MODULE_IDS) {
    moduleFlags[id] = formData.get(`module_${id}`) === "on";
  }
  // core + admin stay on
  moduleFlags.core = true;
  moduleFlags.admin = true;

  const { db } = getDb();
  await ensureGuildRow(db, { id: guild.id, name: guild.name, icon: guild.icon });
  await updateGuildSettings(guildId, { embedColor, logChannelId, moduleFlags }, userId);
  revalidatePath(`/dashboard/${guildId}`);
}

export async function saveRankRoleAction(formData: FormData) {
  const guildId = String(formData.get("guildId") ?? "");
  const { guild, accessToken } = await requireGuildManager(guildId);
  const rank = String(formData.get("rank") ?? "mod") as KnoxRank;
  const roleId = String(formData.get("roleId") ?? "").trim();
  // "owner" is the server owner and nobody else; @everyone (the role whose id is the server's) is never a rank
  if (!KNOX_RANKS.includes(rank) || rank === "owner") throw new FormError("That rank can't be mapped to a role");
  if (!SNOWFLAKE.test(roleId) || roleId === guildId) throw new FormError("Pick a real role, not @everyone");
  // Manage Server alone is not enough: it would let anyone with it give their own role the admin rank. Only the
  // owner or an existing ZARU admin may change who holds a rank, as with /set-rank-role in Discord.
  const access = await checkRankMappingAccess(guild, accessToken, await getPermissionRoles(guildId));
  if (access === "need-roles") {
    throw new FormError("ZARU couldn't read your roles in this server. Sign out and back in, or use /set-rank-role in Discord.");
  }
  if (access !== "allowed") throw new FormError("Only the server owner or a ZARU admin can change rank roles.");

  const { db } = getDb();
  await ensureGuildRow(db, { id: guild.id, name: guild.name, icon: guild.icon });
  await setPermissionRole(guildId, rank, roleId);
  revalidatePath(`/dashboard/${guildId}/permissions`);
}

export async function saveModerationAction(formData: FormData) {
  const guildId = String(formData.get("guildId") ?? "");
  const { userId, guild } = await requireGuildManager(guildId);
  const ignoredChannelIds = String(formData.get("ignoredChannelIds") ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (ignoredChannelIds.some((id) => !SNOWFLAKE.test(id))) throw new FormError("Channel ids must be Discord ids, comma separated");
  const boundedInt = (raw: FormDataEntryValue | null, max: number, field: string) => {
    const n = Number(String(raw ?? "0").trim() || "0");
    if (!Number.isInteger(n) || n < 0 || n > max) throw new FormError(`${field}: use a whole number between 0 and ${max}`);
    return n;
  };
  // 0 switches the mention limit off (the field says so); it used to be saved as 5
  const maxMentions = boundedInt(formData.get("maxMentions"), 50, "Max mentions");
  const joinGateMinAccountAgeHours = boundedInt(formData.get("joinGateMinAccountAgeHours"), 8760, "Minimum account age");
  const raidJoinsPerMinute = boundedInt(formData.get("raidJoinsPerMinute"), 500, "Raid joins per minute");

  // anti-nuke guards against a rogue or hacked admin, so only the server owner may switch it off (the bot's
  // /antinuke and the assistant follow the same rule)
  const antiNuke = formData.get("antiNuke") === "on";
  if (!antiNuke && !guild.owner) {
    const current = await getGuildSettings(guildId);
    if (current.moderation.antiNuke) throw new FormError("Only the server owner can switch anti-nuke off.");
  }

  const { db } = getDb();
  await ensureGuildRow(db, { id: guild.id, name: guild.name, icon: guild.icon });
  // raidMode / raidModeUntil are the bot's live state and are kept as they are (updateGuildSettings merges)
  await updateGuildSettings(
    guildId,
    {
      moderation: {
        antiInvite: formData.get("antiInvite") === "on",
        antiSpam: formData.get("antiSpam") === "on",
        maxMentions,
        ignoredChannelIds,
        antiPhishing: formData.get("antiPhishing") === "on",
        joinGateMinAccountAgeHours,
        joinGateRequireAvatar: formData.get("joinGateRequireAvatar") === "on",
        joinGateAction: formData.get("joinGateAction") === "ban" ? "ban" : "kick",
        raidJoinsPerMinute,
        antiNuke,
        antiNukeAction: formData.get("antiNukeAction") === "ban" ? "ban" : formData.get("antiNukeAction") === "kick" ? "kick" : "strip",
      },
    },
    userId,
  );
  revalidatePath(`/dashboard/${guildId}/moderation`);
}

export async function saveTicketsAction(formData: FormData) {
  const guildId = String(formData.get("guildId") ?? "");
  const { userId, guild } = await requireGuildManager(guildId);
  const ticketCategoryId = snowflakeOrNull(formData.get("ticketCategoryId"));
  const ticketLogChannelId = snowflakeOrNull(formData.get("ticketLogChannelId"));
  const maxRaw = Number(formData.get("maxOpenTicketsPerUser") ?? 1);
  const maxOpenTicketsPerUser =
    Number.isInteger(maxRaw) && maxRaw >= 1 && maxRaw <= 5 ? maxRaw : 1;
  const ticketSoftClose = formData.get("ticketSoftClose") === "on";

  const { db } = getDb();
  await ensureGuildRow(db, { id: guild.id, name: guild.name, icon: guild.icon });
  await updateGuildSettings(
    guildId,
    {
      features: {
        ticketCategoryId,
        ticketLogChannelId,
        maxOpenTicketsPerUser,
        ticketSoftClose,
      },
    },
    userId,
  );
  revalidatePath(`/dashboard/${guildId}/tickets`);
}

export async function saveEconomyAction(formData: FormData) {
  const guildId = String(formData.get("guildId") ?? "");
  const { userId, guild } = await requireGuildManager(guildId);
  const intField = (name: string, max: number) => {
    const n = Number(String(formData.get(name) ?? "0").trim() || "0");
    if (!Number.isInteger(n) || n < 0 || n > max) throw new FormError(`${name} must be 0–${max}`);
    return n;
  };
  const economyEnabled = formData.get("economyEnabled") === "on";
  const currencyName = String(formData.get("currencyName") ?? "coins").trim().slice(0, 30) || "coins";
  const currencySymbol = String(formData.get("currencySymbol") ?? "💵").trim().slice(0, 8) || "💵";
  const moneyLogChannelId = snowflakeOrNull(formData.get("moneyLogChannelId"));

  const { db } = getDb();
  await ensureGuildRow(db, { id: guild.id, name: guild.name, icon: guild.icon });
  await updateGuildSettings(
    guildId,
    {
      features: {
        economyEnabled,
        currencyName,
        currencySymbol,
        moneyLogChannelId,
        startBankBalance: intField("startBankBalance", 10_000_000),
        maxWalletBalance: intField("maxWalletBalance", 1_000_000_000),
        maxBankBalance: intField("maxBankBalance", 1_000_000_000),
        workMin: intField("workMin", 1_000_000),
        workMax: intField("workMax", 1_000_000),
        dailyMin: intField("dailyMin", 1_000_000),
        dailyMax: intField("dailyMax", 1_000_000),
      },
    },
    userId,
  );
  revalidatePath(`/dashboard/${guildId}/economy`);
}

const KINDS = ["spam", "invites", "links", "caps", "emoji", "mentions", "words", "duplicates", "attachments"] as const;
const ACTIONS = ["delete", "warn", "timeout", "kick", "ban"] as const;

export async function saveLogChannelsAction(formData: FormData) {
  const guildId = String(formData.get("guildId") ?? "");
  const { userId, guild } = await requireGuildManager(guildId);
  const { db } = getDb();
  await ensureGuildRow(db, { id: guild.id, name: guild.name, icon: guild.icon });
  await updateGuildSettings(
    guildId,
    {
      features: {
        logMessageChannelId: snowflakeOrNull(formData.get("logMessageChannelId")),
        logMemberChannelId: snowflakeOrNull(formData.get("logMemberChannelId")),
        logJoinChannelId: snowflakeOrNull(formData.get("logJoinChannelId")),
        logServerChannelId: snowflakeOrNull(formData.get("logServerChannelId")),
        logVoiceChannelId: snowflakeOrNull(formData.get("logVoiceChannelId")),
        logMessages: formData.get("logMessages") === "on",
        logMembers: formData.get("logMembers") === "on",
        logVoice: formData.get("logVoice") === "on",
        logServer: formData.get("logServer") === "on",
      },
    },
    userId,
  );
  revalidatePath(`/dashboard/${guildId}/logs`);
}

export async function saveWelcomeAction(formData: FormData) {
  const guildId = String(formData.get("guildId") ?? "");
  const { userId, guild } = await requireGuildManager(guildId);
  const raw = String(formData.get("welcomeBackgroundUrl") ?? "").trim();
  if (raw && !raw.startsWith("https://")) throw new FormError("Background must be an https link, or empty");
  const { db } = getDb();
  await ensureGuildRow(db, { id: guild.id, name: guild.name, icon: guild.icon });
  await updateGuildSettings(
    guildId,
    {
      community: {
        welcomeCardEnabled: formData.get("welcomeCardEnabled") === "on",
        welcomeBackgroundUrl: raw || null,
        welcomeCardHeading: (String(formData.get("welcomeCardHeading") ?? "WELCOME").trim() || "WELCOME").slice(0, 24),
        welcomeCardSubtitle: String(formData.get("welcomeCardSubtitle") ?? "").trim().slice(0, 80),
        welcomeAvatarSide: formData.get("welcomeAvatarSide") === "right" ? "right" : "left",
        welcomeOverlay: (() => {
          const raw = Number(formData.get("welcomeOverlay"));
          return Number.isFinite(raw) ? Math.min(80, Math.max(0, Math.trunc(raw))) : 55;
        })(),
        welcomeChannelId: snowflakeOrNull(formData.get("welcomeChannelId")),
        welcomeEnabled: formData.get("welcomeEnabled") === "on",
      },
    },
    userId,
  );
  revalidatePath(`/dashboard/${guildId}/welcome`);
}

export async function saveAutomodRuleAction(formData: FormData) {
  const guildId = String(formData.get("guildId") ?? "");
  const { userId, guild } = await requireGuildManager(guildId);
  const kind = String(formData.get("kind") ?? "");
  const action = String(formData.get("action") ?? "delete");
  if (!KINDS.includes(kind as (typeof KINDS)[number])) throw new FormError("Unknown detector");
  if (!ACTIONS.includes(action as (typeof ACTIONS)[number])) throw new FormError("Unknown action");
  const threshold = Number(formData.get("threshold") ?? 5);
  if (!Number.isInteger(threshold) || threshold < 1 || threshold > 100) throw new FormError("Threshold must be 1–100");
  const words = String(formData.get("words") ?? "")
    .split(",")
    .map((word) => word.trim())
    .filter((word) => word.length > 1)
    .slice(0, 30);
  const ignoredChannelIds = String(formData.get("ignoredChannelIds") ?? "")
    .split(",")
    .map((id) => id.trim())
    .filter(Boolean);
  if (ignoredChannelIds.some((id) => !SNOWFLAKE.test(id))) throw new FormError("Ignored channels must be Discord ids");
  const { db } = getDb();
  await ensureGuildRow(db, { id: guild.id, name: guild.name, icon: guild.icon });
  const current = await getGuildSettings(guildId);
  if (current.moderation.automodRules.length >= 15) throw new FormError("15 rules is the limit");
  const rule = {
    id: `r${Date.now().toString(36)}`.slice(0, 24),
    enabled: true,
    kind: kind as (typeof KINDS)[number],
    action: action as (typeof ACTIONS)[number],
    timeoutMinutes: 10,
    threshold,
    windowSec: 7,
    words,
    ignoredChannelIds,
    ignoredRoleIds: [] as string[],
  };
  await updateGuildSettings(guildId, { moderation: { automodRules: [...current.moderation.automodRules, rule].slice(0, 15) } }, userId);
  revalidatePath(`/dashboard/${guildId}/automod`);
}

export async function removeAutomodRuleAction(formData: FormData) {
  const guildId = String(formData.get("guildId") ?? "");
  const { userId, guild } = await requireGuildManager(guildId);
  const id = String(formData.get("id") ?? "");
  const { db } = getDb();
  await ensureGuildRow(db, { id: guild.id, name: guild.name, icon: guild.icon });
  const current = await getGuildSettings(guildId);
  await updateGuildSettings(
    guildId,
    { moderation: { automodRules: current.moderation.automodRules.filter((rule) => rule.id !== id) } },
    userId,
  );
  revalidatePath(`/dashboard/${guildId}/automod`);
}

export async function saveSetupAction(formData: FormData) {
  const guildId = String(formData.get("guildId") ?? "");
  const { userId, guild } = await requireGuildManager(guildId);
  const { db } = getDb();
  await ensureGuildRow(db, { id: guild.id, name: guild.name, icon: guild.icon });
  await updateGuildSettings(
    guildId,
    {
      features: {
        voiceTextEnabled: formData.get("voiceTextEnabled") === "on",
        freeGamesChannelId: snowflakeOrNull(formData.get("freeGamesChannelId")),
      },
    },
    userId,
  );
  revalidatePath(`/dashboard/${guildId}/setup`);
}

export async function addDelayRoleAction(formData: FormData) {
  const guildId = String(formData.get("guildId") ?? "");
  const { userId, guild } = await requireGuildManager(guildId);
  const roleId = snowflakeOrNull(formData.get("roleId"));
  const minutes = Number(formData.get("minutes") ?? 0);
  if (!roleId) throw new FormError("Role id is required");
  if (!Number.isInteger(minutes) || minutes < 1 || minutes > 43200) throw new FormError("Minutes must be 1–43200");
  const { db } = getDb();
  await ensureGuildRow(db, { id: guild.id, name: guild.name, icon: guild.icon });
  const current = await getGuildSettings(guildId);
  const delayedRoles = [...current.features.delayedRoles.filter((row) => row.roleId !== roleId), { roleId, delayMinutes: minutes }].slice(0, 8);
  await updateGuildSettings(guildId, { features: { delayedRoles } }, userId);
  revalidatePath(`/dashboard/${guildId}/setup`);
}

export async function removeDelayRoleAction(formData: FormData) {
  const guildId = String(formData.get("guildId") ?? "");
  const { userId, guild } = await requireGuildManager(guildId);
  const roleId = String(formData.get("roleId") ?? "");
  const { db } = getDb();
  await ensureGuildRow(db, { id: guild.id, name: guild.name, icon: guild.icon });
  const current = await getGuildSettings(guildId);
  await updateGuildSettings(
    guildId,
    { features: { delayedRoles: current.features.delayedRoles.filter((row) => row.roleId !== roleId) } },
    userId,
  );
  revalidatePath(`/dashboard/${guildId}/setup`);
}

export async function addPurgeAction(formData: FormData) {
  const guildId = String(formData.get("guildId") ?? "");
  const { userId, guild } = await requireGuildManager(guildId);
  const channelId = snowflakeOrNull(formData.get("channelId"));
  const hours = Number(formData.get("hours") ?? 0);
  if (!channelId) throw new FormError("Channel id is required");
  if (!Number.isInteger(hours) || hours < 1 || hours > 168) throw new FormError("Hours must be 1–168");
  const { db } = getDb();
  await ensureGuildRow(db, { id: guild.id, name: guild.name, icon: guild.icon });
  const current = await getGuildSettings(guildId);
  const scheduledPurges = [
    ...current.features.scheduledPurges.filter((row) => row.channelId !== channelId),
    { channelId, everyHours: hours, lastRunAt: new Date().toISOString() },
  ].slice(0, 8);
  await updateGuildSettings(guildId, { features: { scheduledPurges } }, userId);
  revalidatePath(`/dashboard/${guildId}/setup`);
}

export async function removePurgeAction(formData: FormData) {
  const guildId = String(formData.get("guildId") ?? "");
  const { userId, guild } = await requireGuildManager(guildId);
  const channelId = String(formData.get("channelId") ?? "");
  const { db } = getDb();
  await ensureGuildRow(db, { id: guild.id, name: guild.name, icon: guild.icon });
  const current = await getGuildSettings(guildId);
  await updateGuildSettings(
    guildId,
    { features: { scheduledPurges: current.features.scheduledPurges.filter((row) => row.channelId !== channelId) } },
    userId,
  );
  revalidatePath(`/dashboard/${guildId}/setup`);
}

const SELF_MODES = ["toggle", "unique", "verify", "reversed", "binding", "temporary"] as const;

export async function saveSelfRoleDraftAction(formData: FormData) {
  const guildId = String(formData.get("guildId") ?? "");
  const { userId, guild } = await requireGuildManager(guildId);
  const channelId = snowflakeOrNull(formData.get("channelId"));
  const title = String(formData.get("title") ?? "").trim().slice(0, 80);
  const mode = String(formData.get("mode") ?? "toggle");
  if (!channelId) throw new FormError("Channel id is required");
  if (!title) throw new FormError("Title is required");
  if (!SELF_MODES.includes(mode as (typeof SELF_MODES)[number])) throw new FormError("Unknown mode");
  const minutesRaw = String(formData.get("minutes") ?? "").trim();
  const durationMinutes = minutesRaw ? Number(minutesRaw) : null;
  if (durationMinutes !== null && (!Number.isInteger(durationMinutes) || durationMinutes < 1 || durationMinutes > 43200)) {
    throw new FormError("Minutes must be 1–43200");
  }
  const pairs = String(formData.get("pairs") ?? "")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const [emoji, roleId] = line.split(/\s+/);
      return { emoji: emoji ?? "", roleId: roleId ?? "" };
    })
    .filter((pair) => pair.emoji && SNOWFLAKE.test(pair.roleId))
    .slice(0, 20);
  if (!pairs.length) throw new FormError("Add one pair per line: emoji then role id");
  const { db } = getDb();
  await ensureGuildRow(db, { id: guild.id, name: guild.name, icon: guild.icon });
  await updateGuildSettings(
    guildId,
    {
      features: {
        selfRoleDraft: {
          channelId,
          title,
          mode: mode as (typeof SELF_MODES)[number],
          durationMinutes: mode === "temporary" ? durationMinutes ?? 60 : durationMinutes,
          pairs,
        },
      },
    },
    userId,
  );
  revalidatePath(`/dashboard/${guildId}/setup`);
}

export async function saveMusicAction(formData: FormData) {
  const guildId = String(formData.get("guildId") ?? "");
  const { userId, guild } = await requireGuildManager(guildId);
  const volume = Number(formData.get("musicVolume"));
  const leave = Number(formData.get("musicLeaveSeconds"));
  if (!Number.isFinite(volume) || volume < 1 || volume > 100) throw new FormError("Volume must be 1–100");
  if (!Number.isInteger(leave) || leave < 0 || leave > 600) throw new FormError("Leave time must be 0–600 seconds");
  const { db } = getDb();
  await ensureGuildRow(db, { id: guild.id, name: guild.name, icon: guild.icon });
  await updateGuildSettings(
    guildId,
    {
      features: {
        musicChannelId: snowflakeOrNull(formData.get("musicChannelId")),
        alwaysVoiceChannelId: snowflakeOrNull(formData.get("alwaysVoiceChannelId")),
        musicVolume: Math.trunc(volume),
        musicLeaveSeconds: Math.trunc(leave),
      },
    },
    userId,
  );
  revalidatePath(`/dashboard/${guildId}/music`);
}

export async function addFeedAction(formData: FormData) {
  const guildId = String(formData.get("guildId") ?? "");
  const { userId, guild } = await requireGuildManager(guildId);
  // their messages ("Kind must be youtube, …", "Source is required") are for the person filling in the form
  const { kind, source, label } = (() => {
    try {
      const kind = parseFeedKind(String(formData.get("kind") ?? ""));
      return { kind, ...parseFeedSource(kind, String(formData.get("source") ?? "")) };
    } catch (err) {
      throw new FormError(err instanceof Error ? err.message : "That feed source isn't valid");
    }
  })();
  const channelId = snowflakeOrNull(formData.get("channelId"));
  if (!channelId) throw new FormError("Channel id is required");
  const pingRoleId = snowflakeOrNull(formData.get("pingRoleId"));
  // the @everyone role's id is the server's id: pinging everyone on every post needs Mention Everyone, as in Discord
  const MENTION_EVERYONE = BigInt(1) << BigInt(17);
  const ADMINISTRATOR = BigInt(8);
  const perms = BigInt(guild.permissions ?? "0");
  if (pingRoleId === guildId && !guild.owner && (perms & (MENTION_EVERYONE | ADMINISTRATOR)) === BigInt(0)) {
    throw new FormError("Pinging @everyone needs the Mention Everyone permission.");
  }
  const template = String(formData.get("template") ?? "").trim().slice(0, 500) || null;
  const { db } = getDb();
  await ensureGuildRow(db, { id: guild.id, name: guild.name, icon: guild.icon });
  const [existing] = await db.select({ n: count() }).from(feedSubscriptions).where(eq(feedSubscriptions.guildId, guildId));
  if ((existing?.n ?? 0) >= MAX_DASHBOARD_FEEDS) throw new FormError(`${MAX_DASHBOARD_FEEDS} feeds is the limit`);
  const [created] = await db
    .insert(feedSubscriptions)
    .values({
      guildId,
      channelId,
      kind,
      source,
      label: label.slice(0, 100),
      pingRoleId,
      template,
      seenIds: [],
      createdBy: userId,
    })
    .onConflictDoNothing()
    .returning({ id: feedSubscriptions.id });
  if (!created) throw new FormError("That channel already gets this feed");
  revalidatePath(`/dashboard/${guildId}/alerts`);
}

export async function removeFeedAction(formData: FormData) {
  const guildId = String(formData.get("guildId") ?? "");
  await requireGuildManager(guildId);
  const id = Number(formData.get("id"));
  if (!Number.isInteger(id) || id < 1) throw new FormError("Unknown feed");
  const { db } = getDb();
  await db.delete(feedSubscriptions).where(and(eq(feedSubscriptions.guildId, guildId), eq(feedSubscriptions.id, id)));
  revalidatePath(`/dashboard/${guildId}/alerts`);
}

export async function setFeedPausedAction(formData: FormData) {
  const guildId = String(formData.get("guildId") ?? "");
  await requireGuildManager(guildId);
  const id = Number(formData.get("id"));
  const paused = String(formData.get("paused") ?? "") === "1";
  if (!Number.isInteger(id) || id < 1) throw new FormError("Unknown feed");
  const { db } = getDb();
  await db
    .update(feedSubscriptions)
    .set(paused ? { paused: true } : { paused: false, failures: 0, lastCheckedAt: null })
    .where(and(eq(feedSubscriptions.guildId, guildId), eq(feedSubscriptions.id, id)));
  revalidatePath(`/dashboard/${guildId}/alerts`);
}

export async function saveAutoPublishAction(formData: FormData) {
  const guildId = String(formData.get("guildId") ?? "");
  const { userId, guild } = await requireGuildManager(guildId);
  const autoPublishChannelIds = String(formData.get("autoPublishChannelIds") ?? "")
    .split(",")
    .map((id) => id.trim())
    .filter(Boolean);
  if (autoPublishChannelIds.length > 10) throw new FormError("10 auto-publish channels is the limit");
  if (autoPublishChannelIds.some((id) => !SNOWFLAKE.test(id))) throw new FormError("Channel ids must be Discord ids, comma separated");
  const { db } = getDb();
  await ensureGuildRow(db, { id: guild.id, name: guild.name, icon: guild.icon });
  await updateGuildSettings(guildId, { features: { autoPublishChannelIds } }, userId);
  revalidatePath(`/dashboard/${guildId}/alerts`);
}

/** every dashboard save a form can run through submitDashboardForm */
const FORM_ACTIONS = {
  saveOverviewAction,
  saveRankRoleAction,
  saveModerationAction,
  saveTicketsAction,
  saveEconomyAction,
  saveLogChannelsAction,
  saveWelcomeAction,
  saveAutomodRuleAction,
  removeAutomodRuleAction,
  saveSetupAction,
  addDelayRoleAction,
  removeDelayRoleAction,
  addPurgeAction,
  removePurgeAction,
  saveSelfRoleDraftAction,
  saveMusicAction,
  addFeedAction,
  removeFeedAction,
  setFeedPausedAction,
  saveAutoPublishAction,
};

export type DashboardFormName = keyof typeof FORM_ACTIONS;

/** what a form shows after a save; `at` makes two identical results in a row still count as new */
export type FormResult = { ok: true; at: number } | { ok: false; error: string; at: number } | null;

/**
 * Runs one of the saves above for a form (components/action-form.tsx) and reports how it went. A thrown error
 * reaches the browser only as Next.js's generic error page, so a wrong value is returned as a message instead;
 * database and Discord failures get a plain "try again" and their details go to the server log.
 */
export async function submitDashboardForm(_previous: FormResult, formData: FormData): Promise<FormResult> {
  const name = String(formData.get("dashboardAction") ?? "");
  const run = Object.hasOwn(FORM_ACTIONS, name) ? FORM_ACTIONS[name as DashboardFormName] : null;
  if (!run) return { ok: false, error: "This form is out of date. Reload the page.", at: Date.now() };
  try {
    await run(formData);
    return { ok: true, at: Date.now() };
  } catch (err) {
    // redirects (a login that ran out) still go through
    unstable_rethrow(err);
    const message = formErrorMessage(err);
    if (message) return { ok: false, error: message, at: Date.now() };
    console.error(`dashboard save ${name} failed:`, err);
    return { ok: false, error: "Couldn't save right now (Discord or the database didn't answer). Try again in a minute.", at: Date.now() };
  }
}
