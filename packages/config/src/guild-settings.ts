import { z } from "zod";
import {
  DEFAULT_MODULE_FLAGS,
  MODULE_IDS,
  type ModuleId,
} from "@knox/shared";

const moduleFlagsShape = MODULE_IDS.reduce(
  (acc: Record<ModuleId, z.ZodDefault<z.ZodBoolean>>, id: ModuleId) => {
    acc[id] = z.boolean().default(DEFAULT_MODULE_FLAGS[id]);
    return acc;
  },
  {} as Record<ModuleId, z.ZodDefault<z.ZodBoolean>>,
);

export const moduleFlagsSchema = z.object(moduleFlagsShape).default({
  ...DEFAULT_MODULE_FLAGS,
});

export const moderationConfigSchema = z
  .object({
    antiInvite: z.boolean().default(true),
    antiSpam: z.boolean().default(true),
    maxMentions: z.number().int().min(0).max(50).default(5),
    ignoredChannelIds: z.array(z.string()).default([]),
    antiPhishing: z.boolean().default(true),
    /** a timeout, kick, ban or unban done by hand in Discord becomes a numbered case too (read from the audit log) */
    manualCases: z.boolean().default(true),
    /** the trap channel: whoever writes in it is removed with their last day of messages; null is off */
    honeypotChannelId: z.string().nullable().default(null),
    joinGateMinAccountAgeHours: z.number().int().min(0).max(8760).default(0),
    joinGateRequireAvatar: z.boolean().default(false),
    /** what the join gate does to an account it turns away */
    joinGateAction: z.enum(["kick", "ban"]).default("kick"),
    raidJoinsPerMinute: z.number().int().min(0).max(500).default(0),
    raidMode: z.boolean().default(false),
    raidModeUntil: z.string().nullable().default(null),
    autoDecancer: z.boolean().default(false),
    lockdownChannelIds: z.array(z.string()).max(200).default([]),
    aiModeration: z.boolean().default(false),
    blockedWords: z.array(z.string().min(2).max(60)).max(1000).default([]),
    // anti-nuke: if one admin/bot does too many destructive actions in a minute, ZARU stops them
    antiNuke: z.boolean().default(false),
    antiNukeAction: z.enum(["strip", "kick", "ban"]).default("strip"),
    antiNukeChannelLimit: z.number().int().min(0).max(50).default(4),
    antiNukeRoleLimit: z.number().int().min(0).max(50).default(4),
    antiNukeBanLimit: z.number().int().min(0).max(50).default(5),
    antiNukeKickLimit: z.number().int().min(0).max(50).default(5),
    antiNukeWebhookLimit: z.number().int().min(0).max(50).default(3),
    antiNukeWhitelist: z.array(z.string()).max(50).default([]),
    // warn escalation: reach N warns within the window and ZARU acts on its own
    warnEscalation: z.boolean().default(false),
    warnWindowDays: z.number().int().min(1).max(365).default(30),
    warnMuteAt: z.number().int().min(0).max(50).default(3),
    warnMuteMinutes: z.number().int().min(1).max(40320).default(60),
    warnKickAt: z.number().int().min(0).max(50).default(0),
    warnBanAt: z.number().int().min(0).max(50).default(5),
    // extra content filters (on top of Discord-native AutoMod)
    filterCaps: z.boolean().default(false),
    filterEmoji: z.boolean().default(false),
    filterRepeat: z.boolean().default(false),
    /** an account younger than this many days can't post links (GIFs from the picker are let through); 0 is off */
    newAccountLinkDays: z.number().int().min(0).max(30).default(0),
    /** extra detectors a mod turns on from the dashboard, each with its own punishment */
    automodRules: z
      .array(
        z.object({
          id: z.string().min(1).max(24),
          enabled: z.boolean().default(true),
          kind: z.enum(["spam", "invites", "links", "caps", "emoji", "mentions", "words", "duplicates", "attachments"]),
          action: z.enum(["delete", "warn", "timeout", "kick", "ban"]).default("delete"),
          timeoutMinutes: z.number().int().min(1).max(40320).default(10),
          threshold: z.number().int().min(1).max(100).default(5),
          windowSec: z.number().int().min(2).max(120).default(7),
          words: z.array(z.string().min(1).max(40)).max(30).default([]),
          ignoredChannelIds: z.array(z.string()).max(20).default([]),
          ignoredRoleIds: z.array(z.string()).max(20).default([]),
        }),
      )
      .max(15)
      .default([]),
  })
  .default({
    antiInvite: true,
    antiSpam: true,
    maxMentions: 5,
    ignoredChannelIds: [],
    antiPhishing: true,
    manualCases: true,
    honeypotChannelId: null,
    joinGateMinAccountAgeHours: 0,
    joinGateRequireAvatar: false,
    joinGateAction: "kick",
    raidJoinsPerMinute: 0,
    raidMode: false,
    raidModeUntil: null,
    autoDecancer: false,
    lockdownChannelIds: [],
    aiModeration: false,
    blockedWords: [],
    antiNuke: false,
    antiNukeAction: "strip",
    antiNukeChannelLimit: 4,
    antiNukeRoleLimit: 4,
    antiNukeBanLimit: 5,
    antiNukeKickLimit: 5,
    antiNukeWebhookLimit: 3,
    antiNukeWhitelist: [],
    warnEscalation: false,
    warnWindowDays: 30,
    warnMuteAt: 3,
    warnMuteMinutes: 60,
    warnKickAt: 0,
    warnBanAt: 5,
    filterCaps: false,
    filterEmoji: false,
    filterRepeat: false,
    automodRules: [],
  });

export const communityConfigSchema = z
  .object({
    welcomeEnabled: z.boolean().default(false),
    welcomeChannelId: z.string().nullable().default(null),
    welcomeMessage: z
      .string()
      .max(1800)
      .default(
        "Welcome {user} to **{server}**! Invited by {inviter} · {invites} invites.",
      ),
    goodbyeEnabled: z.boolean().default(false),
    goodbyeChannelId: z.string().nullable().default(null),
    goodbyeMessage: z
      .string()
      .max(1800)
      .default(
        "**{username}** left {server}. We're now {membercount} members.",
      ),
    invitesEnabled: z.boolean().default(false),
    invitesChannelId: z.string().nullable().default(null),
    autoRoleId: z.string().nullable().default(null),
    welcomeCardEnabled: z.boolean().default(false),
    welcomeDmMessage: z.string().max(1800).nullable().default(null),
    /** https image drawn behind the welcome card; null keeps the plain background */
    welcomeBackgroundUrl: z.string().max(500).nullable().default(null),
    /** short line at the top of the welcome card */
    welcomeCardHeading: z.string().min(1).max(24).default("WELCOME"),
    /** line under the name; empty uses "You are the Nth member". {count} is the ordinal */
    welcomeCardSubtitle: z.string().max(80).default(""),
    welcomeAvatarSide: z.enum(["left", "right"]).default("left"),
    /** how dark the photo sits behind the text, 0–80 */
    welcomeOverlay: z.number().int().min(0).max(80).default(55),
  })
  .default({
    welcomeEnabled: false,
    welcomeChannelId: null,
    welcomeMessage:
      "Welcome {user} to **{server}**! Invited by {inviter} · {invites} invites.",
    goodbyeEnabled: false,
    goodbyeChannelId: null,
    goodbyeMessage:
      "**{username}** left {server}. We're now {membercount} members.",
    invitesEnabled: false,
    invitesChannelId: null,
    autoRoleId: null,
    welcomeCardEnabled: false,
    welcomeDmMessage: null,
    welcomeBackgroundUrl: null,
    welcomeCardHeading: "WELCOME",
    welcomeCardSubtitle: "",
    welcomeAvatarSide: "left",
    welcomeOverlay: 55,
  });

export const featureConfigSchema = z
  .object({
    levelsEnabled: z.boolean().default(true),
    levelUpChannelId: z.string().nullable().default(null),
    xpCooldownSec: z.number().int().min(5).max(600).default(60),
    starboardEnabled: z.boolean().default(false),
    starboardChannelId: z.string().nullable().default(null),
    starboardMin: z.number().int().min(1).max(50).default(3),
    ticketCategoryId: z.string().nullable().default(null),
    ticketLogChannelId: z.string().nullable().default(null),
    /** max open tickets per member (Ticket Tool-style limit) */
    maxOpenTicketsPerUser: z.number().int().min(1).max(5).default(1),
    /** when true, close locks the channel instead of deleting it (reopen with /ticket reopen) */
    ticketSoftClose: z.boolean().default(false),
    economyEnabled: z.boolean().default(true),
    countingChannelId: z.string().nullable().default(null),
    countingCurrent: z.number().int().min(0).default(0),
    countingLastUserId: z.string().nullable().default(null),
    voiceHubChannelId: z.string().nullable().default(null),
    /** voice channel ZARU stays in around the clock (/stay), or null */
    alwaysVoiceChannelId: z.string().nullable().default(null),
    /** typing a song name in this channel plays it, the way a music-bot request channel does */
    musicChannelId: z.string().nullable().default(null),
    /** starting volume for a new player, 1–100 */
    musicVolume: z.number().int().min(1).max(100).default(100),
    /** seconds ZARU waits in an empty voice channel before leaving; 0 stays */
    musicLeaveSeconds: z.number().int().min(0).max(600).default(60),
    logMessages: z.boolean().default(true),
    logMembers: z.boolean().default(true),
    logVoice: z.boolean().default(false),
    logServer: z.boolean().default(false),
    verifyRoleId: z.string().nullable().default(null),
    aiChatChannelId: z.string().nullable().default(null),
    // the economy's own face and payouts (UnbelievaBoat-style customisation)
    currencySymbol: z.string().min(1).max(8).default("💵"),
    currencyName: z.string().min(1).max(30).default("coins"),
    workMin: z.number().int().min(1).max(1_000_000).default(40),
    workMax: z.number().int().min(1).max(1_000_000).default(120),
    dailyMin: z.number().int().min(1).max(1_000_000).default(150),
    dailyMax: z.number().int().min(1).max(1_000_000).default(250),
    crimeMin: z.number().int().min(1).max(1_000_000).default(100),
    crimeMax: z.number().int().min(1).max(1_000_000).default(240),
    // chicken fight (UnbelievaBoat cock-fight): buy price and the starting win-chance range
    chickenPrice: z.number().int().min(1).max(10_000_000).default(500),
    chickenStrengthMin: z.number().int().min(1).max(99).default(50),
    chickenStrengthMax: z.number().int().min(1).max(99).default(70),
    // chat money (UnbelievaBoat): coins earned per message; max 0 = off
    chatMoneyMin: z.number().int().min(0).max(1_000_000).default(0),
    chatMoneyMax: z.number().int().min(0).max(1_000_000).default(0),
    chatMoneyCooldownSec: z.number().int().min(0).max(86_400).default(60),
    statsChannelId: z.string().nullable().default(null),
    birthdayChannelId: z.string().nullable().default(null),
    commandPrefix: z
      .string()
      .min(1)
      .max(8)
      .regex(/^\S+$/)
      .default("?"),
    musicMix: z.array(z.string().min(1).max(200)).max(20).default([]),
    /** announcement channels auto-published to their followers (/autopublish) */
    autoPublishChannelIds: z.array(z.string()).max(10).default([]),
    autoThreadChannelIds: z.array(z.string()).max(20).default([]),
    bumpReminderEnabled: z.boolean().default(false),
    bumpReminderRoleId: z.string().nullable().default(null),
    anniversaryChannelId: z.string().nullable().default(null),
    modmailChannelId: z.string().nullable().default(null),
    modmailPingRoleId: z.string().nullable().default(null),
    voiceXpEnabled: z.boolean().default(true),
    voiceXpPerMinute: z.number().int().min(0).max(50).default(5),
    digestChannelId: z.string().nullable().default(null),
    eventReminderChannelId: z.string().nullable().default(null),
    eventReminderRoleId: z.string().nullable().default(null),
    ticketTopics: z
      .array(
        z.object({
          name: z.string().min(1).max(40),
          emoji: z.string().max(40).nullable().default(null),
          description: z.string().max(100).nullable().default(null),
        }),
      )
      .max(10)
      .default([]),
    confessionChannelId: z.string().nullable().default(null),
    noXpChannelIds: z.array(z.string()).max(50).default([]),
    xpMultiplierRoles: z.array(z.object({ roleId: z.string(), multiplier: z.number().min(1).max(3) })).max(10).default([]),
    rulesChannelId: z.string().nullable().default(null),
    announcementsChannelId: z.string().nullable().default(null),
    /** channels that keep pictures and links and delete plain text (#media, #memes) */
    mediaOnlyChannelIds: z.array(z.string()).max(20).default([]),
    brainReportAt: z.string().nullable().default(null),
    /** roles ZARU will not kick, ban, mute, or disconnect */
    protectedRoleIds: z.array(z.string()).max(20).default([]),
    /** channel for staff coin grants, pay, and rob — not every gamble spin */
    moneyLogChannelId: z.string().nullable().default(null),
    /** bank balance brand-new members get on join (0 = off), like UnbelievaBoat set-start-balance */
    startBankBalance: z.number().int().min(0).max(10_000_000).default(0),
    /** max wallet (0 = no cap), like maximum-balance cash */
    maxWalletBalance: z.number().int().min(0).max(1_000_000_000).default(0),
    /** max bank (0 = no cap) */
    maxBankBalance: z.number().int().min(0).max(1_000_000_000).default(0),
    /** things the server owner told ZARU to remember: facts and how to answer */
    staffLessons: z
      .array(z.object({ text: z.string().min(1).max(400), by: z.string().max(40), at: z.string().max(40) }))
      .max(30)
      .default([]),
    /** optional split of the one log channel; empty falls back to logChannelId */
    logMessageChannelId: z.string().nullable().default(null),
    logMemberChannelId: z.string().nullable().default(null),
    logJoinChannelId: z.string().nullable().default(null),
    logServerChannelId: z.string().nullable().default(null),
    logVoiceChannelId: z.string().nullable().default(null),
    /** roles handed out this many minutes after someone joins */
    delayedRoles: z
      .array(z.object({ roleId: z.string().min(17).max(22), delayMinutes: z.number().int().min(1).max(43200) }))
      .max(8)
      .default([]),
    /** members waiting on a delayed role; the job grants them and clears the row */
    pendingDelayedRoles: z
      .array(z.object({ userId: z.string().min(17).max(22), roleId: z.string().min(17).max(22), dueAt: z.string().max(40) }))
      .max(80)
      .default([]),
    /** emoji reaction roles, with Carl-bot style modes */
    emojiRolePanels: z
      .array(
        z.object({
          messageId: z.string().min(17).max(22),
          channelId: z.string().min(17).max(22),
          mode: z.enum(["toggle", "unique", "verify", "reversed", "binding", "temporary"]).default("toggle"),
          durationMinutes: z.number().int().min(1).max(43200).nullable().default(null),
          requiredRoleId: z.string().nullable().default(null),
          pairs: z.array(z.object({ emoji: z.string().min(1).max(64), roleId: z.string().min(17).max(22) })).max(20).default([]),
        }),
      )
      .max(15)
      .default([]),
    /** channels emptied on a timer */
    scheduledPurges: z
      .array(
        z.object({
          channelId: z.string().min(17).max(22),
          everyHours: z.number().int().min(1).max(168),
          lastRunAt: z.string().nullable().default(null),
        }),
      )
      .max(8)
      .default([]),
    /** a private text channel next to each join-to-create voice room */
    voiceTextEnabled: z.boolean().default(false),
    freeGamesChannelId: z.string().nullable().default(null),
    freeGamesSeen: z.array(z.string().max(80)).max(60).default([]),
    /** the website asks ZARU to post this self-role message, then clears it */
    selfRoleDraft: z
      .object({
        channelId: z.string().min(17).max(22),
        title: z.string().min(1).max(80),
        mode: z.enum(["toggle", "unique", "verify", "reversed", "binding", "temporary"]).default("toggle"),
        durationMinutes: z.number().int().min(1).max(43200).nullable().default(null),
        pairs: z.array(z.object({ emoji: z.string().min(1).max(64), roleId: z.string().min(17).max(22) })).min(1).max(20),
      })
      .nullable()
      .default(null),
  })
  .default({
    levelsEnabled: true,
    levelUpChannelId: null,
    xpCooldownSec: 60,
    starboardEnabled: false,
    starboardChannelId: null,
    starboardMin: 3,
    ticketCategoryId: null,
    ticketLogChannelId: null,
    maxOpenTicketsPerUser: 1,
    ticketSoftClose: false,
    economyEnabled: true,
    countingChannelId: null,
    countingCurrent: 0,
    countingLastUserId: null,
    voiceHubChannelId: null,
    alwaysVoiceChannelId: null,
    musicChannelId: null,
    musicVolume: 100,
    musicLeaveSeconds: 60,
    logMessages: true,
    logMembers: true,
    logVoice: false,
    logServer: false,
    verifyRoleId: null,
    aiChatChannelId: null,
    currencySymbol: "💵",
    currencyName: "coins",
    workMin: 40,
    workMax: 120,
    dailyMin: 150,
    dailyMax: 250,
    crimeMin: 100,
    crimeMax: 240,
    chickenPrice: 500,
    chickenStrengthMin: 50,
    chickenStrengthMax: 70,
    chatMoneyMin: 0,
    chatMoneyMax: 0,
    chatMoneyCooldownSec: 60,
    statsChannelId: null,
    birthdayChannelId: null,
    commandPrefix: "?",
    musicMix: [],
    autoPublishChannelIds: [],
    autoThreadChannelIds: [],
    bumpReminderEnabled: false,
    bumpReminderRoleId: null,
    anniversaryChannelId: null,
    modmailChannelId: null,
    modmailPingRoleId: null,
    voiceXpEnabled: true,
    voiceXpPerMinute: 5,
    digestChannelId: null,
    eventReminderChannelId: null,
    eventReminderRoleId: null,
    ticketTopics: [],
    confessionChannelId: null,
    noXpChannelIds: [],
    xpMultiplierRoles: [],
    rulesChannelId: null,
    announcementsChannelId: null,
    mediaOnlyChannelIds: [],
    brainReportAt: null,
    protectedRoleIds: [],
    moneyLogChannelId: null,
    startBankBalance: 0,
    maxWalletBalance: 0,
    maxBankBalance: 0,
    staffLessons: [],
    logMessageChannelId: null,
    logMemberChannelId: null,
    logJoinChannelId: null,
    logServerChannelId: null,
    logVoiceChannelId: null,
    delayedRoles: [],
    pendingDelayedRoles: [],
    emojiRolePanels: [],
    scheduledPurges: [],
    voiceTextEnabled: false,
    freeGamesChannelId: null,
    freeGamesSeen: [],
    selfRoleDraft: null,
  });

export const guildSettingsSchema = z.object({
  locale: z.string().default("en"),
  embedColor: z
    .string()
    .regex(/^#[0-9A-Fa-f]{6}$/)
    .default("#E8FF47"),
  logChannelId: z.string().nullable().default(null),
  moduleFlags: moduleFlagsSchema,
  moderation: moderationConfigSchema,
  community: communityConfigSchema,
  features: featureConfigSchema,
});

export type GuildSettings = z.infer<typeof guildSettingsSchema>;
export type ModerationConfig = z.infer<typeof moderationConfigSchema>;
export type CommunityConfig = z.infer<typeof communityConfigSchema>;
export type FeatureConfig = z.infer<typeof featureConfigSchema>;

/** the four JSONB columns of guild_settings; each is a bag of keys merged one key at a time when saved */
export const SETTINGS_SECTIONS = ["moduleFlags", "moderation", "community", "features"] as const;
export type SettingsSection = (typeof SETTINGS_SECTIONS)[number];

/** only the values a writer changed: plain columns, plus the changed keys of each JSONB section */
export type GuildSettingsPatch = {
  locale?: string;
  embedColor?: string;
  logChannelId?: string | null;
} & { [S in SettingsSection]?: Record<string, unknown> };

type Bag = Record<string, unknown>;

function isBag(value: unknown): value is Bag {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// keys that would reach Object.prototype if copied onto a plain object
const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

/**
 * keys this build doesn't know (a newer dashboard or bot added them) are kept in each section, so an older
 * writer passing the settings back doesn't erase them. The exported types stay strict on purpose.
 */
function keepUnknownKeys(input: unknown, parsed: GuildSettings): GuildSettings {
  if (!isBag(input)) return parsed;
  for (const section of SETTINGS_SECTIONS) {
    const raw = input[section];
    if (!isBag(raw)) continue;
    const known = parsed[section] as Bag;
    for (const [key, value] of Object.entries(raw)) {
      if (UNSAFE_KEYS.has(key) || value === undefined || Object.prototype.hasOwnProperty.call(known, key)) continue;
      known[key] = value;
    }
  }
  return parsed;
}

export function parseGuildSettings(input: unknown): GuildSettings {
  return keepUnknownKeys(input, guildSettingsSchema.parse(input ?? {}));
}

/**
 * parses a stored row without throwing: each value this build rejects (a newer dashboard's enum, a raised
 * limit) falls back to its default and is listed in `problems`. `badKeys` names what was replaced, as
 * "section.key" or a top-level key: a save must not write over those, the rest of the row can be saved.
 */
export function salvageGuildSettings(input: unknown): { settings: GuildSettings; problems: string[]; badKeys: string[] } {
  const problems: string[] = [];
  const badKeys = new Set<string>();
  const everything = () => Object.keys(guildSettingsSchema.shape).forEach((key) => badKeys.add(key));
  const copy: Bag = isBag(input) ? { ...input } : {};
  for (const section of SETTINGS_SECTIONS) if (isBag(copy[section])) copy[section] = { ...(copy[section] as Bag) };
  if (input !== undefined && input !== null && !isBag(input)) {
    problems.push("(row): not an object");
    everything();
  }
  // each round drops the keys that failed; a nested value only costs its own top-level key
  for (let round = 0; round < 4; round++) {
    const result = guildSettingsSchema.safeParse(copy);
    if (result.success) return { settings: keepUnknownKeys(copy, result.data), problems, badKeys: [...badKeys] };
    for (const issue of result.error.issues) {
      const [top, key] = issue.path;
      problems.push(`${issue.path.join(".") || "(row)"}: ${issue.message}`);
      if (typeof top !== "string") continue;
      const section = copy[top];
      if (key !== undefined && (SETTINGS_SECTIONS as readonly string[]).includes(top) && isBag(section)) {
        delete section[String(key)];
        badKeys.add(`${top}.${String(key)}`);
      } else {
        delete copy[top];
        badKeys.add(top);
      }
    }
  }
  // still unreadable: nothing of the row is used, so nothing of it may be written over
  everything();
  return { settings: parseGuildSettings({}), problems, badKeys: [...badKeys] };
}

/** the entries of `badKeys` (as salvageGuildSettings names them) that `patch` would write over */
export function settingsPatchTouches(patch: GuildSettingsPatch, badKeys: readonly string[]): string[] {
  return badKeys.filter((bad) => {
    const dot = bad.indexOf(".");
    if (dot < 0) return Object.prototype.hasOwnProperty.call(patch, bad);
    const changed = (patch as Record<string, unknown>)[bad.slice(0, dot)];
    return isBag(changed) && Object.prototype.hasOwnProperty.call(changed, bad.slice(dot + 1));
  });
}

/** deep equality for JSON-shaped values; a key holding undefined counts as missing, as it does in JSON */
export function sameSettingValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => sameSettingValue(v, b[i]));
  }
  if (!isBag(a) || !isBag(b)) return false;
  const keysA = Object.keys(a).filter((k) => a[k] !== undefined);
  const keysB = Object.keys(b).filter((k) => b[k] !== undefined);
  return keysA.length === keysB.length && keysA.every((k) => Object.prototype.hasOwnProperty.call(b, k) && sameSettingValue(a[k], b[k]));
}

/**
 * what a writer changed between the settings it started from and the settings it wants saved. Saving only
 * this (one JSONB key at a time) keeps whatever another writer saved in the meantime.
 */
export function diffGuildSettings(base: GuildSettings, next: GuildSettings): GuildSettingsPatch {
  const patch: GuildSettingsPatch = {};
  if (next.locale !== base.locale) patch.locale = next.locale;
  if (next.embedColor !== base.embedColor) patch.embedColor = next.embedColor;
  if (next.logChannelId !== base.logChannelId) patch.logChannelId = next.logChannelId;
  for (const section of SETTINGS_SECTIONS) {
    const before = (isBag(base[section]) ? base[section] : {}) as Bag;
    const after = (isBag(next[section]) ? next[section] : {}) as Bag;
    const changed: Bag = {};
    for (const [key, value] of Object.entries(after)) {
      if (UNSAFE_KEYS.has(key) || value === undefined) continue;
      if (!sameSettingValue(value, before[key])) changed[key] = value;
    }
    if (Object.keys(changed).length) patch[section] = changed;
  }
  return patch;
}

export function isEmptySettingsPatch(patch: GuildSettingsPatch): boolean {
  return Object.keys(patch).length === 0;
}

export function mergeModuleFlags(
  flags: Partial<Record<ModuleId, boolean>> | null | undefined,
): Record<ModuleId, boolean> {
  return {
    ...DEFAULT_MODULE_FLAGS,
    ...(flags ?? {}),
  };
}
