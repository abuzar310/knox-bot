"use server";

import { revalidatePath } from "next/cache";
import { redirect, unstable_rethrow } from "next/navigation";
import { and, count, eq } from "drizzle-orm";
import type { GuildSettings } from "@knox/config";
import { feedSubscriptions } from "@knox/db";
import { auth } from "@/auth";
import { KNOX_RANKS, MODULE_IDS, type KnoxRank, type ModuleId } from "@knox/shared";
import {
  canManageGuild,
  ensureGuildRow,
  updateGuildSettings,
  getGuildSettings,
  loadGuildSettings,
  getPermissionRoles,
  setPermissionRole,
  type DiscordGuild,
} from "@/lib/guilds";
import { getDb } from "@/lib/db";
import { MAX_DASHBOARD_FEEDS, parseFeedKind, parseFeedSource } from "@/lib/feed-source";
import { LOGIN_EXPIRED_PATH, checkRankMappingAccess, getUserGuilds } from "../_lib/discord";
import { FormError, formErrorMessage, formId, formIdList, formInt, formRolePairs, formText, formWords } from "../_lib/rules";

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

/** a number field where an empty box means 0 */
const intOrZero = (raw: FormDataEntryValue | null, label: string, max: number) =>
  formInt(String(raw ?? "").trim() || "0", { label, min: 0, max });

/**
 * The saved list an "add" or "remove" form changes. The whole list is written back, so one holding a value this
 * dashboard can't read (a newer bot wrote it) is left alone: it shows as empty here, and saving would erase it.
 */
async function savedList<S extends "moderation" | "features", K extends string & keyof GuildSettings[S]>(
  guildId: string,
  section: S,
  key: K,
): Promise<GuildSettings[S][K]> {
  const { settings, badKeys } = await loadGuildSettings(guildId);
  if (badKeys.includes(section) || badKeys.includes(`${section}.${key}`)) {
    throw new FormError("This list was saved by a newer version of ZARU, so it can't be changed here yet. Use Discord instead.");
  }
  return settings[section][key];
}

export async function saveOverviewAction(formData: FormData) {
  const guildId = String(formData.get("guildId") ?? "");
  const { userId, guild } = await requireGuildManager(guildId);
  const embedColor = String(formData.get("embedColor") ?? "#E8FF47").trim();
  if (!HEX_COLOR.test(embedColor)) throw new FormError("Colour must look like #E8FF47");
  const logChannelId = formId(formData.get("logChannelId"), "Log channel");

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
  const ignoredChannelIds = formIdList(formData.get("ignoredChannelIds"), { label: "Ignored channels" });
  // 0 switches the mention limit off (the field says so); it used to be saved as 5
  const maxMentions = intOrZero(formData.get("maxMentions"), "Max mentions", 50);
  const joinGateMinAccountAgeHours = intOrZero(formData.get("joinGateMinAccountAgeHours"), "Minimum account age", 8760);
  const raidJoinsPerMinute = intOrZero(formData.get("raidJoinsPerMinute"), "Raid joins per minute", 500);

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
  const ticketCategoryId = formId(formData.get("ticketCategoryId"), "Ticket category");
  const ticketLogChannelId = formId(formData.get("ticketLogChannelId"), "Ticket log channel");
  const maxOpenTicketsPerUser = formInt(formData.get("maxOpenTicketsPerUser"), { label: "Max open tickets", min: 1, max: 5 });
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
  const payout = (name: string, label: string) => formInt(formData.get(name), { label, min: 1, max: 1_000_000 });
  const economyEnabled = formData.get("economyEnabled") === "on";
  const currencyName = formText(formData.get("currencyName"), { label: "Currency name", max: 30 }) || "coins";
  const currencySymbol = formText(formData.get("currencySymbol"), { label: "Currency symbol", max: 8 }) || "💵";
  const moneyLogChannelId = formId(formData.get("moneyLogChannelId"), "Money log channel");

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
        startBankBalance: intOrZero(formData.get("startBankBalance"), "Start bank", 10_000_000),
        maxWalletBalance: intOrZero(formData.get("maxWalletBalance"), "Max cash", 1_000_000_000),
        maxBankBalance: intOrZero(formData.get("maxBankBalance"), "Max bank", 1_000_000_000),
        workMin: payout("workMin", "Work min"),
        workMax: payout("workMax", "Work max"),
        dailyMin: payout("dailyMin", "Daily min"),
        dailyMax: payout("dailyMax", "Daily max"),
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
        logMessageChannelId: formId(formData.get("logMessageChannelId"), "Message log channel"),
        logMemberChannelId: formId(formData.get("logMemberChannelId"), "Member log channel"),
        logJoinChannelId: formId(formData.get("logJoinChannelId"), "Join and leave channel"),
        logServerChannelId: formId(formData.get("logServerChannelId"), "Server log channel"),
        logVoiceChannelId: formId(formData.get("logVoiceChannelId"), "Voice log channel"),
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
  const background = formText(formData.get("welcomeBackgroundUrl"), { label: "Background image URL", max: 500 });
  if (background && !(background.startsWith("https://") && URL.canParse(background))) {
    throw new FormError("Background must be an https link, or empty");
  }
  const { db } = getDb();
  await ensureGuildRow(db, { id: guild.id, name: guild.name, icon: guild.icon });
  await updateGuildSettings(
    guildId,
    {
      community: {
        welcomeCardEnabled: formData.get("welcomeCardEnabled") === "on",
        welcomeBackgroundUrl: background || null,
        welcomeCardHeading: formText(formData.get("welcomeCardHeading"), { label: "Card heading", max: 24 }) || "WELCOME",
        welcomeCardSubtitle: formText(formData.get("welcomeCardSubtitle"), { label: "Subtitle", max: 80 }),
        welcomeAvatarSide: formData.get("welcomeAvatarSide") === "right" ? "right" : "left",
        welcomeOverlay: formInt(formData.get("welcomeOverlay"), { label: "Photo darkness", min: 0, max: 80 }),
        welcomeChannelId: formId(formData.get("welcomeChannelId"), "Welcome channel"),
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
  const threshold = formInt(formData.get("threshold"), { label: "Threshold", min: 1, max: 100 });
  const words = formWords(formData.get("words"));
  if (kind === "words" && !words.length) throw new FormError("Add at least one word for the words detector");
  const ignoredChannelIds = formIdList(formData.get("ignoredChannelIds"), { label: "Ignored channels", max: 20 });
  const { db } = getDb();
  await ensureGuildRow(db, { id: guild.id, name: guild.name, icon: guild.icon });
  const rules = await savedList(guildId, "moderation", "automodRules");
  if (rules.length >= 15) throw new FormError("15 rules is the limit");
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
  await updateGuildSettings(guildId, { moderation: { automodRules: [...rules, rule] } }, userId);
  revalidatePath(`/dashboard/${guildId}/automod`);
}

export async function removeAutomodRuleAction(formData: FormData) {
  const guildId = String(formData.get("guildId") ?? "");
  const { userId, guild } = await requireGuildManager(guildId);
  const id = String(formData.get("id") ?? "");
  const { db } = getDb();
  await ensureGuildRow(db, { id: guild.id, name: guild.name, icon: guild.icon });
  const rules = await savedList(guildId, "moderation", "automodRules");
  await updateGuildSettings(
    guildId,
    { moderation: { automodRules: rules.filter((rule) => rule.id !== id) } },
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
        freeGamesChannelId: formId(formData.get("freeGamesChannelId"), "Free games channel"),
      },
    },
    userId,
  );
  revalidatePath(`/dashboard/${guildId}/setup`);
}

export async function addDelayRoleAction(formData: FormData) {
  const guildId = String(formData.get("guildId") ?? "");
  const { userId, guild } = await requireGuildManager(guildId);
  const roleId = formId(formData.get("roleId"), "Role id");
  if (!roleId) throw new FormError("Role id is required");
  // everyone has @everyone already (its id is the server's), so Discord refuses to hand it out
  if (roleId === guildId) throw new FormError("Pick a real role, not @everyone");
  const minutes = formInt(formData.get("minutes"), { label: "Minutes after join", min: 1, max: 43_200 });
  const { db } = getDb();
  await ensureGuildRow(db, { id: guild.id, name: guild.name, icon: guild.icon });
  const others = (await savedList(guildId, "features", "delayedRoles")).filter((row) => row.roleId !== roleId);
  if (others.length >= 8) throw new FormError("8 delayed roles is the limit");
  const delayedRoles = [...others, { roleId, delayMinutes: minutes }];
  await updateGuildSettings(guildId, { features: { delayedRoles } }, userId);
  revalidatePath(`/dashboard/${guildId}/setup`);
}

export async function removeDelayRoleAction(formData: FormData) {
  const guildId = String(formData.get("guildId") ?? "");
  const { userId, guild } = await requireGuildManager(guildId);
  const roleId = String(formData.get("roleId") ?? "");
  const { db } = getDb();
  await ensureGuildRow(db, { id: guild.id, name: guild.name, icon: guild.icon });
  const rows = await savedList(guildId, "features", "delayedRoles");
  await updateGuildSettings(
    guildId,
    { features: { delayedRoles: rows.filter((row) => row.roleId !== roleId) } },
    userId,
  );
  revalidatePath(`/dashboard/${guildId}/setup`);
}

export async function addPurgeAction(formData: FormData) {
  const guildId = String(formData.get("guildId") ?? "");
  const { userId, guild } = await requireGuildManager(guildId);
  const channelId = formId(formData.get("channelId"), "Channel id");
  if (!channelId) throw new FormError("Channel id is required");
  const hours = formInt(formData.get("hours"), { label: "Hours", min: 1, max: 168 });
  const { db } = getDb();
  await ensureGuildRow(db, { id: guild.id, name: guild.name, icon: guild.icon });
  const others = (await savedList(guildId, "features", "scheduledPurges")).filter((row) => row.channelId !== channelId);
  if (others.length >= 8) throw new FormError("8 scheduled purges is the limit");
  const scheduledPurges = [...others, { channelId, everyHours: hours, lastRunAt: new Date().toISOString() }];
  await updateGuildSettings(guildId, { features: { scheduledPurges } }, userId);
  revalidatePath(`/dashboard/${guildId}/setup`);
}

export async function removePurgeAction(formData: FormData) {
  const guildId = String(formData.get("guildId") ?? "");
  const { userId, guild } = await requireGuildManager(guildId);
  const channelId = String(formData.get("channelId") ?? "");
  const { db } = getDb();
  await ensureGuildRow(db, { id: guild.id, name: guild.name, icon: guild.icon });
  const rows = await savedList(guildId, "features", "scheduledPurges");
  await updateGuildSettings(
    guildId,
    { features: { scheduledPurges: rows.filter((row) => row.channelId !== channelId) } },
    userId,
  );
  revalidatePath(`/dashboard/${guildId}/setup`);
}

const SELF_MODES = ["toggle", "unique", "verify", "reversed", "binding", "temporary"] as const;

export async function saveSelfRoleDraftAction(formData: FormData) {
  const guildId = String(formData.get("guildId") ?? "");
  const { userId, guild } = await requireGuildManager(guildId);
  const channelId = formId(formData.get("channelId"), "Channel id");
  const title = formText(formData.get("title"), { label: "Title", max: 80 });
  const mode = String(formData.get("mode") ?? "toggle");
  if (!channelId) throw new FormError("Channel id is required");
  if (!title) throw new FormError("Title is required");
  if (!SELF_MODES.includes(mode as (typeof SELF_MODES)[number])) throw new FormError("Unknown mode");
  const minutesRaw = String(formData.get("minutes") ?? "").trim();
  const durationMinutes = minutesRaw ? formInt(minutesRaw, { label: "Temporary minutes", min: 1, max: 43_200 }) : null;
  const pairs = formRolePairs(formData.get("pairs"));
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
  const musicVolume = formInt(formData.get("musicVolume"), { label: "Volume", min: 1, max: 100 });
  const musicLeaveSeconds = formInt(formData.get("musicLeaveSeconds"), { label: "Leave time in seconds", min: 0, max: 600 });
  const { db } = getDb();
  await ensureGuildRow(db, { id: guild.id, name: guild.name, icon: guild.icon });
  await updateGuildSettings(
    guildId,
    {
      features: {
        musicChannelId: formId(formData.get("musicChannelId"), "Request channel"),
        alwaysVoiceChannelId: formId(formData.get("alwaysVoiceChannelId"), "24/7 voice channel"),
        musicVolume,
        musicLeaveSeconds,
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
  const channelId = formId(formData.get("channelId"), "Channel id");
  if (!channelId) throw new FormError("Channel id is required");
  const pingRoleId = formId(formData.get("pingRoleId"), "Ping role");
  // the @everyone role's id is the server's id: pinging everyone on every post needs Mention Everyone, as in Discord
  const MENTION_EVERYONE = BigInt(1) << BigInt(17);
  const ADMINISTRATOR = BigInt(8);
  const perms = BigInt(guild.permissions ?? "0");
  if (pingRoleId === guildId && !guild.owner && (perms & (MENTION_EVERYONE | ADMINISTRATOR)) === BigInt(0)) {
    throw new FormError("Pinging @everyone needs the Mention Everyone permission.");
  }
  const template = formText(formData.get("template"), { label: "Custom message", max: 500 }) || null;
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
  const autoPublishChannelIds = formIdList(formData.get("autoPublishChannelIds"), { label: "Auto-publish channels", max: 10 });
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
