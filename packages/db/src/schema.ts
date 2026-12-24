import {
  jsonb,
  pgEnum,
  pgTable,
  serial,
  text,
  timestamp,
  boolean,
  integer,
  bigint,
  doublePrecision,
  uniqueIndex,
  index,
  primaryKey,
  customType,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";

/** drizzle has neither type; postgres.js sends and reads bytea as a Buffer and tsvector as text */
const bytea = customType<{ data: Buffer; driverData: Buffer }>({ dataType: () => "bytea" });
const tsvector = customType<{ data: string }>({ dataType: () => "tsvector" });

export const knoxRankEnum = pgEnum("knox_rank", [
  "owner",
  "admin",
  "mod",
  "dj",
  "member",
]);

export const allowTypeEnum = pgEnum("allow_type", ["role", "user"]);
export const effectEnum = pgEnum("effect", ["allow", "deny"]);

export const guilds = pgTable("guilds", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  icon: text("icon"),
  ownerId: text("owner_id").notNull(),
  joinedAt: timestamp("joined_at", { withTimezone: true }).defaultNow().notNull(),
  premium: boolean("premium").default(false).notNull(),
});

export type ModerationConfig = {
  antiInvite: boolean;
  antiSpam: boolean;
  maxMentions: number;
  ignoredChannelIds: string[];
  /** delete + time out messages linking to known scam domains or fake Discord/Nitro/Steam sites */
  antiPhishing: boolean;
  /** join gate: accounts younger than this many hours are turned away (0 = off) */
  joinGateMinAccountAgeHours: number;
  /** join gate: members without a profile picture are turned away */
  joinGateRequireAvatar: boolean;
  /** raid mode switches itself on at this many joins within a minute (0 = off) */
  raidJoinsPerMinute: number;
  /** raid mode: invites paused, new joins turned away */
  raidMode: boolean;
  /** when raid mode switches itself off (ISO time), or null */
  raidModeUntil: string | null;
  /** fix unreadable nicknames (zalgo, symbol spam) on join and rename */
  autoDecancer: boolean;
  /** channels the current lockdown locked, so /lockdown off restores exactly those */
  lockdownChannelIds: string[];
  /** AI moderation of messages (needs OPENAI_API_KEY or ANTHROPIC_API_KEY on the host) */
  aiModeration: boolean;
  /** words blocked outright through a Discord AutoMod keyword rule (lib/safety/blocked-words.ts) */
  blockedWords: string[];
};

export const DEFAULT_MODERATION_CONFIG: ModerationConfig = {
  antiInvite: true,
  antiSpam: true,
  maxMentions: 5,
  ignoredChannelIds: [],
  antiPhishing: true,
  joinGateMinAccountAgeHours: 0,
  joinGateRequireAvatar: false,
  raidJoinsPerMinute: 0,
  raidMode: false,
  raidModeUntil: null,
  autoDecancer: false,
  lockdownChannelIds: [],
  aiModeration: false,
  blockedWords: [],
};

export type CommunityConfig = {
  welcomeEnabled: boolean;
  welcomeChannelId: string | null;
  welcomeMessage: string;
  goodbyeEnabled: boolean;
  goodbyeChannelId: string | null;
  goodbyeMessage: string;
  invitesEnabled: boolean;
  invitesChannelId: string | null;
  autoRoleId: string | null;
  /** attach a picture card to welcome messages */
  welcomeCardEnabled: boolean;
  /** private message sent to new members, or null */
  welcomeDmMessage: string | null;
};

export const DEFAULT_COMMUNITY_CONFIG: CommunityConfig = {
  welcomeEnabled: false,
  welcomeChannelId: null,
  welcomeMessage:
    "Welcome {user} to **{server}**! Invited by {inviter} · {invites} invites.",
  goodbyeEnabled: false,
  goodbyeChannelId: null,
  goodbyeMessage: "**{username}** left {server}. We are now {membercount} members.",
  invitesEnabled: false,
  invitesChannelId: null,
  autoRoleId: null,
  welcomeCardEnabled: false,
  welcomeDmMessage: null,
};

export type FeatureConfig = {
  levelsEnabled: boolean;
  levelUpChannelId: string | null;
  xpCooldownSec: number;
  starboardEnabled: boolean;
  starboardChannelId: string | null;
  starboardMin: number;
  ticketCategoryId: string | null;
  ticketLogChannelId: string | null;
  maxOpenTicketsPerUser: number;
  ticketSoftClose: boolean;
  economyEnabled: boolean;
  countingChannelId: string | null;
  countingCurrent: number;
  countingLastUserId: string | null;
  voiceHubChannelId: string | null;
  alwaysVoiceChannelId: string | null;
  logMessages: boolean;
  logMembers: boolean;
  logVoice: boolean;
  verifyRoleId: string | null;
  statsChannelId: string | null;
  birthdayChannelId: string | null;
  commandPrefix: string;
  musicMix: string[];
  /** announcement channels whose every post ZARU publishes to the servers following them */
  autoPublishChannelIds: string[];
  /** channels where every post gets its own thread */
  autoThreadChannelIds: string[];
  /** remind two hours after a DISBOARD bump */
  bumpReminderEnabled: boolean;
  bumpReminderRoleId: string | null;
  /** daily shout-out for members who joined on this date a year or more ago */
  anniversaryChannelId: string | null;
  /** staff-only channel whose threads carry modmail conversations, or null for off */
  modmailChannelId: string | null;
  modmailPingRoleId: string | null;
  /** XP for time in voice with others */
  voiceXpEnabled: boolean;
  voiceXpPerMinute: number;
  /** Monday activity digest channel, or null */
  digestChannelId: string | null;
  /** where new scheduled events and 30-minute reminders are posted, or null */
  eventReminderChannelId: string | null;
  eventReminderRoleId: string | null;
  /** ticket panel topics; empty = a single Open ticket button */
  ticketTopics: Array<{ name: string; emoji: string | null; description: string | null }>;
  /** anonymous confessions channel, or null */
  confessionChannelId: string | null;
  /** channels where chatting earns no XP */
  noXpChannelIds: string[];
  /** roles that earn chat XP faster */
  xpMultiplierRoles: Array<{ roleId: string; multiplier: number }>;
  /** channels the server scan recognised, so setup reuses them */
  rulesChannelId: string | null;
  announcementsChannelId: string | null;
  /** when the "what I understand" report was posted, so it happens once */
  brainReportAt: string | null;
  /** roles ZARU will not kick, ban, mute, or disconnect */
  protectedRoleIds: string[];
  /** channel for staff coin grants, pay, and rob */
  moneyLogChannelId: string | null;
  startBankBalance: number;
  maxWalletBalance: number;
  maxBankBalance: number;
};

export const DEFAULT_FEATURE_CONFIG: FeatureConfig = {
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
  logMessages: true,
  logMembers: true,
  logVoice: false,
  verifyRoleId: null,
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
  brainReportAt: null,
  protectedRoleIds: [],
  moneyLogChannelId: null,
  startBankBalance: 0,
  maxWalletBalance: 0,
  maxBankBalance: 0,
};

export const guildSettings = pgTable("guild_settings", {
  guildId: text("guild_id")
    .primaryKey()
    .references(() => guilds.id, { onDelete: "cascade" }),
  locale: text("locale").default("en").notNull(),
  embedColor: text("embed_color").default("#E8FF47").notNull(),
  logChannelId: text("log_channel_id"),
  moduleFlags: jsonb("module_flags").$type<Record<string, boolean>>().notNull(),
  moderation: jsonb("moderation")
    .$type<ModerationConfig>()
    .default(DEFAULT_MODERATION_CONFIG)
    .notNull(),
  community: jsonb("community")
    .$type<CommunityConfig>()
    .default(DEFAULT_COMMUNITY_CONFIG)
    .notNull(),
  features: jsonb("features")
    .$type<FeatureConfig>()
    .default(DEFAULT_FEATURE_CONFIG)
    .notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
});

export const inviteJoins = pgTable(
  "invite_joins",
  {
    id: serial("id").primaryKey(),
    guildId: text("guild_id")
      .notNull()
      .references(() => guilds.id, { onDelete: "cascade" }),
    memberId: text("member_id").notNull(),
    inviterId: text("inviter_id"),
    code: text("code"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex("invite_joins_member").on(table.guildId, table.memberId),
    index("invite_joins_inviter_idx").on(table.guildId, table.inviterId),
  ],
);

export const modCaseTypeEnum = pgEnum("mod_case_type", [
  "warn",
  "mute",
  "unmute",
  "kick",
  "ban",
  "unban",
  "quarantine",
  "unquarantine",
]);

export const modCases = pgTable(
  "mod_cases",
  {
    id: serial("id").primaryKey(),
    guildId: text("guild_id")
      .notNull()
      .references(() => guilds.id, { onDelete: "cascade" }),
    caseNumber: integer("case_number").notNull(),
    type: modCaseTypeEnum("type").notNull(),
    targetId: text("target_id").notNull(),
    moderatorId: text("moderator_id").notNull(),
    reason: text("reason").default("No reason provided").notNull(),
    durationMs: bigint("duration_ms", { mode: "number" }),
    active: boolean("active").default(true).notNull(),
    /** how the case came about: "command" (a ZARU command or filter) or "audit" (done by hand, seen in Discord's audit log) */
    source: text("source").default("command").notNull(),
    /** the audit-log entry the case was made from: one case per entry, also after a restart or a replayed event */
    auditEntryId: text("audit_entry_id"),
    /** a link or a note added by the moderator who acted */
    evidence: text("evidence"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex("mod_cases_guild_number").on(table.guildId, table.caseNumber),
    index("mod_cases_target_idx").on(table.guildId, table.targetId),
    uniqueIndex("mod_cases_guild_audit_entry").on(table.guildId, table.auditEntryId),
  ],
);

/**
 * A server's quarantine: the role that hides everything, the one channel it can read, and where the mods get
 * appeals. Its own table, not the settings JSON: an older dashboard build drops settings keys it does not know,
 * and losing these ids would un-set quarantine while people are in it.
 */
export const quarantineConfig = pgTable("quarantine_config", {
  guildId: text("guild_id")
    .primaryKey()
    .references(() => guilds.id, { onDelete: "cascade" }),
  roleId: text("role_id").notNull(),
  appealChannelId: text("appeal_channel_id"),
  reviewChannelId: text("review_channel_id"),
  /** the pinned message in #appeal that holds the "Appeal" button; re-posted when it goes missing */
  appealFormMessageId: text("appeal_form_message_id"),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
});

/** Who is quarantined, and the roles taken from them: the only copy, so it is written before any role changes. */
export const quarantines = pgTable(
  "quarantines",
  {
    id: serial("id").primaryKey(),
    guildId: text("guild_id")
      .notNull()
      .references(() => guilds.id, { onDelete: "cascade" }),
    userId: text("user_id").notNull(),
    roleIds: jsonb("role_ids").$type<string[]>().default([]).notNull(),
    caseNumber: integer("case_number"),
    until: timestamp("until", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex("quarantines_guild_user").on(table.guildId, table.userId),
    index("quarantines_until_idx").on(table.until),
  ],
);

/**
 * A quarantined member's appeal. Each is tied to one `quarantines` row (`quarantineId`), so an appeal left open
 * after that quarantine ended can neither block the next one nor lift it: the quarantine row id is stored plainly
 * (no FK) so the appeal survives the release that deletes the quarantine, for the cooldown and the record.
 */
export const quarantineAppeals = pgTable(
  "quarantine_appeals",
  {
    id: serial("id").primaryKey(),
    guildId: text("guild_id")
      .notNull()
      .references(() => guilds.id, { onDelete: "cascade" }),
    userId: text("user_id").notNull(),
    /** the quarantines.id this appeal is about; kept after that row is deleted on release */
    quarantineId: integer("quarantine_id"),
    caseNumber: integer("case_number"),
    whatHappened: text("what_happened").notNull(),
    whyLift: text("why_lift").notNull(),
    /** open | accepted | rejected | closed (the quarantine ended before a decision) */
    status: text("status").default("open").notNull(),
    reviewMessageId: text("review_message_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
    decidedBy: text("decided_by"),
    decidedNote: text("decided_note"),
  },
  (table) => [
    // at most one open appeal per member: the database enforces it, so two taps can't make two
    uniqueIndex("quarantine_appeals_one_open").on(table.guildId, table.userId).where(sql`status = 'open'`),
    index("quarantine_appeals_user_idx").on(table.guildId, table.userId),
  ],
);

export const guildPermissionRoles = pgTable(
  "guild_permission_roles",
  {
    id: serial("id").primaryKey(),
    guildId: text("guild_id")
      .notNull()
      .references(() => guilds.id, { onDelete: "cascade" }),
    rank: knoxRankEnum("rank").notNull(),
    roleId: text("role_id").notNull(),
  },
  (table) => [uniqueIndex("guild_rank_unique").on(table.guildId, table.rank)],
);

export const commandOverrides = pgTable("command_overrides", {
  id: serial("id").primaryKey(),
  guildId: text("guild_id")
    .notNull()
    .references(() => guilds.id, { onDelete: "cascade" }),
  commandName: text("command_name").notNull(),
  allowType: allowTypeEnum("allow_type").notNull(),
  allowId: text("allow_id").notNull(),
  effect: effectEnum("effect").notNull(),
});

export const auditLogs = pgTable("audit_logs", {
  id: serial("id").primaryKey(),
  guildId: text("guild_id").references(() => guilds.id, { onDelete: "set null" }),
  actorId: text("actor_id").notNull(),
  action: text("action").notNull(),
  payload: jsonb("payload").$type<Record<string, unknown>>().default({}).notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
});

export const memberProfiles = pgTable(
  "member_profiles",
  {
    guildId: text("guild_id")
      .notNull()
      .references(() => guilds.id, { onDelete: "cascade" }),
    userId: text("user_id").notNull(),
    xp: integer("xp").default(0).notNull(),
    level: integer("level").default(0).notNull(),
    wallet: integer("wallet").default(0).notNull(),
    lastXpAt: timestamp("last_xp_at", { withTimezone: true }),
    lastDailyAt: timestamp("last_daily_at", { withTimezone: true }),
    lastWorkAt: timestamp("last_work_at", { withTimezone: true }),
    afkReason: text("afk_reason"),
    birthdayMonth: integer("birthday_month"),
    birthdayDay: integer("birthday_day"),
    /** the last year this member was wished a happy birthday, so a restart never repeats it */
    birthdayLastYear: integer("birthday_last_year"),
    /** seconds spent in voice with others, for voice XP and the voice leaderboard */
    voiceSeconds: integer("voice_seconds").default(0).notNull(),
    rep: integer("rep").default(0).notNull(),
    /** coins in the bank are safe from /eco rob; moved with /eco deposit and /eco withdraw */
    bank: integer("bank").default(0).notNull(),
    lastFishAt: timestamp("last_fish_at", { withTimezone: true }),
    lastHuntAt: timestamp("last_hunt_at", { withTimezone: true }),
    lastCrimeAt: timestamp("last_crime_at", { withTimezone: true }),
    lastSlutAt: timestamp("last_slut_at", { withTimezone: true }),
    lastRobAt: timestamp("last_rob_at", { withTimezone: true }),
    /** last /eco collect of the role salaries */
    lastCollectAt: timestamp("last_collect_at", { withTimezone: true }),
    /** a bought rob-shield protects the wallet until this time */
    robShieldUntil: timestamp("rob_shield_until", { withTimezone: true }),
    /** a bought XP boost multiplies earned XP until this time */
    xpBoostUntil: timestamp("xp_boost_until", { withTimezone: true }),
    xpBoostPercent: integer("xp_boost_percent").default(0).notNull(),
    /** chicken fight (UnbelievaBoat cock-fight): the living chicken's strength = its win chance %; null = no chicken */
    chickenStrength: integer("chicken_strength"),
    chickenWins: integer("chicken_wins").default(0).notNull(),
  },
  (table) => [uniqueIndex("member_profiles_pk").on(table.guildId, table.userId)],
);

export const levelRewards = pgTable(
  "level_rewards",
  {
    id: serial("id").primaryKey(),
    guildId: text("guild_id")
      .notNull()
      .references(() => guilds.id, { onDelete: "cascade" }),
    level: integer("level").notNull(),
    roleId: text("role_id").notNull(),
  },
  (table) => [uniqueIndex("level_rewards_unique").on(table.guildId, table.level)],
);

export const customTags = pgTable(
  "custom_tags",
  {
    guildId: text("guild_id")
      .notNull()
      .references(() => guilds.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    content: text("content").notNull(),
    authorId: text("author_id").notNull(),
  },
  (table) => [uniqueIndex("custom_tags_name").on(table.guildId, table.name)],
);

export const tickets = pgTable("tickets", {
  id: serial("id").primaryKey(),
  guildId: text("guild_id")
    .notNull()
    .references(() => guilds.id, { onDelete: "cascade" }),
  channelId: text("channel_id").notNull(),
  openerId: text("opener_id").notNull(),
  claimedBy: text("claimed_by"),
  topic: text("topic"),
  reason: text("reason"),
  open: boolean("open").default(true).notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  /** staff | admins: who sees it from opening to the log */
  audience: text("audience").default("staff").notNull(),
});

export const giveaways = pgTable("giveaways", {
  id: serial("id").primaryKey(),
  guildId: text("guild_id")
    .notNull()
    .references(() => guilds.id, { onDelete: "cascade" }),
  channelId: text("channel_id").notNull(),
  messageId: text("message_id").notNull(),
  prize: text("prize").notNull(),
  winnerCount: integer("winner_count").default(1).notNull(),
  hostId: text("host_id").notNull(),
  endsAt: timestamp("ends_at", { withTimezone: true }).notNull(),
  ended: boolean("ended").default(false).notNull(),
  entries: jsonb("entries").$type<string[]>().default([]).notNull(),
  requiredRoleId: text("required_role_id"),
  bonusRoleId: text("bonus_role_id"),
  bonusEntries: integer("bonus_entries").default(0).notNull(),
  minAccountDays: integer("min_account_days").default(0).notNull(),
});

export const reminders = pgTable("reminders", {
  id: serial("id").primaryKey(),
  guildId: text("guild_id")
    .notNull()
    .references(() => guilds.id, { onDelete: "cascade" }),
  userId: text("user_id").notNull(),
  channelId: text("channel_id").notNull(),
  text: text("text").notNull(),
  fireAt: timestamp("fire_at", { withTimezone: true }).notNull(),
});

export const starboardMap = pgTable(
  "starboard_map",
  {
    guildId: text("guild_id")
      .notNull()
      .references(() => guilds.id, { onDelete: "cascade" }),
    sourceMessageId: text("source_message_id").notNull(),
    starMessageId: text("star_message_id").notNull(),
  },
  (table) => [uniqueIndex("starboard_source").on(table.guildId, table.sourceMessageId)],
);

/** self-roles to put back if the member rejoins within 30 days */
export const stickyRoles = pgTable(
  "sticky_roles",
  {
    guildId: text("guild_id")
      .notNull()
      .references(() => guilds.id, { onDelete: "cascade" }),
    userId: text("user_id").notNull(),
    roleIds: jsonb("role_ids").$type<string[]>().notNull(),
    leftAt: timestamp("left_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [primaryKey({ columns: [table.guildId, table.userId] })],
);

export const reactionPanels = pgTable("reaction_panels", {
  id: serial("id").primaryKey(),
  guildId: text("guild_id")
    .notNull()
    .references(() => guilds.id, { onDelete: "cascade" }),
  messageId: text("message_id").notNull(),
  channelId: text("channel_id").notNull(),
  mapping: jsonb("mapping").$type<Array<{ roleId: string; label: string }>>().default([]).notNull(),
});

export const suggestions = pgTable("suggestions", {
  id: serial("id").primaryKey(),
  guildId: text("guild_id")
    .notNull()
    .references(() => guilds.id, { onDelete: "cascade" }),
  userId: text("user_id").notNull(),
  content: text("content").notNull(),
  messageId: text("message_id"),
  channelId: text("channel_id"),
  status: text("status").default("open").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
});

/** voice channels the hub created, so they can be cleaned up after a restart */
export const tempVoiceChannels = pgTable("temp_voice_channels", {
  channelId: text("channel_id").primaryKey(),
  guildId: text("guild_id")
    .notNull()
    .references(() => guilds.id, { onDelete: "cascade" }),
  ownerId: text("owner_id").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
});

export const FEED_KINDS = ["youtube", "rss", "twitch", "kick", "bluesky"] as const;
export type FeedKind = (typeof FEED_KINDS)[number];
export const feedKindEnum = pgEnum("feed_kind", FEED_KINDS);

/** a creator or feed a channel follows: new uploads, posts and live streams are announced there */
export const feedSubscriptions = pgTable(
  "feed_subscriptions",
  {
    id: serial("id").primaryKey(),
    guildId: text("guild_id")
      .notNull()
      .references(() => guilds.id, { onDelete: "cascade" }),
    channelId: text("channel_id").notNull(),
    kind: feedKindEnum("kind").notNull(),
    /** the UC… channel id, the feed URL, the Twitch login or the Kick slug */
    source: text("source").notNull(),
    /** display name for lists and the default message */
    label: text("label").notNull(),
    pingRoleId: text("ping_role_id"),
    /** custom message with {role} {author} {title} {url} {game} {viewers} {server}, or null for the default */
    template: text("template"),
    /** item or stream ids already announced (oldest first), so nothing is posted twice */
    seenIds: jsonb("seen_ids").$type<string[]>().default([]).notNull(),
    /** streams: whether the last check saw the channel live */
    live: boolean("live").default(false).notNull(),
    lastCheckedAt: timestamp("last_checked_at", { withTimezone: true }),
    /** consecutive failed checks; the feed pauses itself after too many */
    failures: integer("failures").default(0).notNull(),
    paused: boolean("paused").default(false).notNull(),
    createdBy: text("created_by").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex("feed_subscriptions_unique").on(table.guildId, table.channelId, table.kind, table.source),
    index("feed_subscriptions_guild_idx").on(table.guildId),
  ],
);

/** a note that stays at the bottom of a channel: re-posted after others write */
export const stickyMessages = pgTable("sticky_messages", {
  channelId: text("channel_id").primaryKey(),
  guildId: text("guild_id")
    .notNull()
    .references(() => guilds.id, { onDelete: "cascade" }),
  content: text("content").notNull(),
  lastMessageId: text("last_message_id"),
  createdBy: text("created_by").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
});

/** DISBOARD bump reminders: when the next /bump is allowed and where to say so */
export const bumpReminders = pgTable("bump_reminders", {
  guildId: text("guild_id")
    .primaryKey()
    .references(() => guilds.id, { onDelete: "cascade" }),
  channelId: text("channel_id").notNull(),
  dueAt: timestamp("due_at", { withTimezone: true }).notNull(),
});

/** once-a-day jobs remember the last UTC date they ran per server, so a restart never repeats them */
export const dailyRuns = pgTable(
  "daily_runs",
  {
    guildId: text("guild_id")
      .notNull()
      .references(() => guilds.id, { onDelete: "cascade" }),
    job: text("job").notNull(),
    lastDate: text("last_date").notNull(),
  },
  (table) => [uniqueIndex("daily_runs_pk").on(table.guildId, table.job)],
);

/** a message posted on a schedule; the job tick books the next run before sending */
export const scheduledPosts = pgTable(
  "scheduled_posts",
  {
    id: serial("id").primaryKey(),
    guildId: text("guild_id")
      .notNull()
      .references(() => guilds.id, { onDelete: "cascade" }),
    channelId: text("channel_id").notNull(),
    content: text("content").notNull(),
    /** hourly | 6h | 12h | daily | weekly (lib/schedule.ts) */
    repeat: text("repeat").notNull(),
    /** "HH:MM" UTC anchor / time of day, or null for the default */
    atUtc: text("at_utc"),
    /** 0 (Sunday) to 6 for weekly posts, else null */
    weekday: integer("weekday"),
    nextRunAt: timestamp("next_run_at", { withTimezone: true }).notNull(),
    lastRunAt: timestamp("last_run_at", { withTimezone: true }),
    createdBy: text("created_by").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [index("scheduled_posts_due_idx").on(table.nextRunAt)],
);

/** an application form staff created: up to five questions, where answers are reviewed, what accepting grants */
export const applicationForms = pgTable(
  "application_forms",
  {
    id: serial("id").primaryKey(),
    guildId: text("guild_id")
      .notNull()
      .references(() => guilds.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    questions: jsonb("questions").$type<string[]>().notNull(),
    reviewChannelId: text("review_channel_id").notNull(),
    roleId: text("role_id"),
    open: boolean("open").default(true).notNull(),
    createdBy: text("created_by").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [uniqueIndex("application_forms_name").on(table.guildId, table.name)],
);

export const applications = pgTable(
  "applications",
  {
    id: serial("id").primaryKey(),
    formId: integer("form_id")
      .notNull()
      .references(() => applicationForms.id, { onDelete: "cascade" }),
    guildId: text("guild_id")
      .notNull()
      .references(() => guilds.id, { onDelete: "cascade" }),
    userId: text("user_id").notNull(),
    answers: jsonb("answers").$type<string[]>().notNull(),
    /** pending | accepted | denied */
    status: text("status").default("pending").notNull(),
    reviewMessageId: text("review_message_id"),
    reviewerId: text("reviewer_id"),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [index("applications_form_user_idx").on(table.formId, table.userId)],
);

/** one modmail conversation: a member and the staff thread that carries it */
export const modmailThreads = pgTable(
  "modmail_threads",
  {
    id: serial("id").primaryKey(),
    guildId: text("guild_id")
      .notNull()
      .references(() => guilds.id, { onDelete: "cascade" }),
    userId: text("user_id").notNull(),
    threadId: text("thread_id").notNull(),
    open: boolean("open").default(true).notNull(),
    /** who is waiting for whom: "open" (the member wrote last), "waiting" (the staff answered) or "closed" */
    status: text("status").default("open").notNull(),
    statusAt: timestamp("status_at", { withTimezone: true }).defaultNow().notNull(),
    /** when the staff were last told this member has waited too long */
    remindedAt: timestamp("reminded_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    closedAt: timestamp("closed_at", { withTimezone: true }),
  },
  (table) => [uniqueIndex("modmail_threads_thread").on(table.threadId), index("modmail_threads_user_idx").on(table.guildId, table.userId)],
);

export const modmailBlocks = pgTable(
  "modmail_blocks",
  {
    guildId: text("guild_id")
      .notNull()
      .references(() => guilds.id, { onDelete: "cascade" }),
    userId: text("user_id").notNull(),
    blockedBy: text("blocked_by").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [uniqueIndex("modmail_blocks_pk").on(table.guildId, table.userId)],
);

/** words a member wants a DM about when someone says them */
export const highlights = pgTable(
  "highlights",
  {
    guildId: text("guild_id")
      .notNull()
      .references(() => guilds.id, { onDelete: "cascade" }),
    userId: text("user_id").notNull(),
    word: text("word").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [uniqueIndex("highlights_pk").on(table.guildId, table.userId, table.word)],
);

/** roles given for a while; the job tick takes them back */
export const tempRoles = pgTable(
  "temp_roles",
  {
    id: serial("id").primaryKey(),
    guildId: text("guild_id")
      .notNull()
      .references(() => guilds.id, { onDelete: "cascade" }),
    userId: text("user_id").notNull(),
    roleId: text("role_id").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    grantedBy: text("granted_by").notNull(),
    reason: text("reason"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [uniqueIndex("temp_roles_unique").on(table.guildId, table.userId, table.roleId), index("temp_roles_due_idx").on(table.expiresAt)],
);

/** something coins can buy: a role, or just a badge in the inventory */
export const shopItems = pgTable(
  "shop_items",
  {
    id: serial("id").primaryKey(),
    guildId: text("guild_id")
      .notNull()
      .references(() => guilds.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    price: integer("price").notNull(),
    roleId: text("role_id"),
    description: text("description"),
    /** role | badge | shield | xpboost | lootbox */
    type: text("type").default("badge").notNull(),
    /** shield: hours of protection · xpboost: percent · lootbox: max coins */
    effect: integer("effect").default(0).notNull(),
    /** units left, or null for unlimited */
    stock: integer("stock"),
    createdBy: text("created_by").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [uniqueIndex("shop_items_name").on(table.guildId, table.name)],
);

export const shopPurchases = pgTable(
  "shop_purchases",
  {
    id: serial("id").primaryKey(),
    guildId: text("guild_id")
      .notNull()
      .references(() => guilds.id, { onDelete: "cascade" }),
    userId: text("user_id").notNull(),
    /** kept even if the item is removed from sale later */
    itemId: integer("item_id"),
    itemName: text("item_name").notNull(),
    price: integer("price").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [index("shop_purchases_user_idx").on(table.guildId, table.userId)],
);

/** one rolling lottery per server: a coin pot that pays out to a weighted-random ticket holder on a timer */
export const lotteries = pgTable("lotteries", {
  guildId: text("guild_id")
    .primaryKey()
    .references(() => guilds.id, { onDelete: "cascade" }),
  pot: integer("pot").default(0).notNull(),
  ticketPrice: integer("ticket_price").default(100).notNull(),
  intervalHours: integer("interval_hours").default(24).notNull(),
  channelId: text("channel_id"),
  drawAt: timestamp("draw_at", { withTimezone: true }).notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
});

export const lotteryTickets = pgTable(
  "lottery_tickets",
  {
    id: serial("id").primaryKey(),
    guildId: text("guild_id")
      .notNull()
      .references(() => guilds.id, { onDelete: "cascade" }),
    userId: text("user_id").notNull(),
    tickets: integer("tickets").default(0).notNull(),
  },
  (table) => [uniqueIndex("lottery_tickets_member").on(table.guildId, table.userId)],
);

/** per-server, per-UTC-day activity counters, flushed from memory every job tick */
export const guildDailyStats = pgTable(
  "guild_daily_stats",
  {
    guildId: text("guild_id")
      .notNull()
      .references(() => guilds.id, { onDelete: "cascade" }),
    day: text("day").notNull(),
    messages: integer("messages").default(0).notNull(),
    joins: integer("joins").default(0).notNull(),
    leaves: integer("leaves").default(0).notNull(),
    voiceMinutes: integer("voice_minutes").default(0).notNull(),
  },
  (table) => [uniqueIndex("guild_daily_stats_pk").on(table.guildId, table.day)],
);

export const memberDailyMessages = pgTable(
  "member_daily_messages",
  {
    guildId: text("guild_id")
      .notNull()
      .references(() => guilds.id, { onDelete: "cascade" }),
    day: text("day").notNull(),
    userId: text("user_id").notNull(),
    messages: integer("messages").default(0).notNull(),
  },
  (table) => [uniqueIndex("member_daily_messages_pk").on(table.guildId, table.day, table.userId)],
);

export const channelDailyMessages = pgTable(
  "channel_daily_messages",
  {
    guildId: text("guild_id")
      .notNull()
      .references(() => guilds.id, { onDelete: "cascade" }),
    day: text("day").notNull(),
    channelId: text("channel_id").notNull(),
    messages: integer("messages").default(0).notNull(),
  },
  (table) => [uniqueIndex("channel_daily_messages_pk").on(table.guildId, table.day, table.channelId)],
);

/** scheduled events already reminded about, so a restart never repeats one */
export const eventReminders = pgTable("event_reminders", {
  eventId: text("event_id").primaryKey(),
  guildId: text("guild_id")
    .notNull()
    .references(() => guilds.id, { onDelete: "cascade" }),
  remindedAt: timestamp("reminded_at", { withTimezone: true }).defaultNow().notNull(),
});

/** a trigger phrase and the reply ZARU gives (contains | exact | starts) */
export const autoResponses = pgTable(
  "auto_responses",
  {
    id: serial("id").primaryKey(),
    guildId: text("guild_id")
      .notNull()
      .references(() => guilds.id, { onDelete: "cascade" }),
    trigger: text("trigger").notNull(),
    reply: text("reply").notNull(),
    match: text("match").default("contains").notNull(),
    createdBy: text("created_by").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [uniqueIndex("auto_responses_trigger").on(table.guildId, table.trigger)],
);

/** anonymous confessions; the author is kept so staff can act on abuse */
export const confessions = pgTable("confessions", {
  id: serial("id").primaryKey(),
  guildId: text("guild_id")
    .notNull()
    .references(() => guilds.id, { onDelete: "cascade" }),
  userId: text("user_id").notNull(),
  content: text("content").notNull(),
  messageId: text("message_id"),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
});

/** what a member owns from the shop: usable items (shields, boosts, lootboxes) kept by name with a quantity */
export const shopInventory = pgTable(
  "shop_inventory",
  {
    id: serial("id").primaryKey(),
    guildId: text("guild_id")
      .notNull()
      .references(() => guilds.id, { onDelete: "cascade" }),
    userId: text("user_id").notNull(),
    name: text("name").notNull(),
    type: text("type").notNull(),
    effect: integer("effect").default(0).notNull(),
    qty: integer("qty").default(0).notNull(),
  },
  (table) => [uniqueIndex("shop_inventory_item").on(table.guildId, table.userId, table.name)],
);

/** UnbelievaBoat-style role salaries: members holding the role collect the amount with /eco collect */
export const guildIncomeRoles = pgTable(
  "guild_income_roles",
  {
    id: serial("id").primaryKey(),
    guildId: text("guild_id")
      .notNull()
      .references(() => guilds.id, { onDelete: "cascade" }),
    roleId: text("role_id").notNull(),
    amount: integer("amount").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [uniqueIndex("guild_income_roles_role").on(table.guildId, table.roleId)],
);

/** saved queues: /playlist save, play, list, delete */
export const guildPlaylists = pgTable(
  "guild_playlists",
  {
    id: serial("id").primaryKey(),
    guildId: text("guild_id")
      .notNull()
      .references(() => guilds.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    ownerId: text("owner_id").notNull(),
    tracks: jsonb("tracks")
      .$type<Array<{ title: string; artist: string; url: string; duration: number; platform: string; thumbnail?: string }>>()
      .default([])
      .notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [uniqueIndex("guild_playlists_name").on(table.guildId, table.name)],
);

/** row type for the bot's in-memory cache */
export type AutoResponseRow = typeof autoResponses.$inferSelect;

/** UnbelievaBoat-style animal racing: each member owns animals they feed (provisions) and enter into races */
export const animals = pgTable(
  "animals",
  {
    id: serial("id").primaryKey(),
    guildId: text("guild_id")
      .notNull()
      .references(() => guilds.id, { onDelete: "cascade" }),
    userId: text("user_id").notNull(),
    /** snail | pigeon | greyhound | horse */
    type: text("type").notNull(),
    nickname: text("nickname"),
    /** races run; an animal is strongest in the middle of its lifespan and retires past it */
    age: integer("age").default(0).notNull(),
    /** 0–100, how balanced its condition is (drops a little each race, feeding restores some) */
    health: integer("health").default(80).notNull(),
    /** 0–100, how well fed it is (drops each race, provisions refill it; zero = too tired to race) */
    energy: integer("energy").default(80).notNull(),
    /** gained by racing and winning; a small edge in races */
    experience: integer("experience").default(0).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [index("animals_owner").on(table.guildId, table.userId)],
);

// ───────────────────────────────────────────────────────────── ZARU's AI brain (docs/ai-brain/design.md §1.10)
// Only the bot's agent store reads and writes these seven tables. Every row belongs to one server and goes with it.
// JSON columns are loosely typed here; the store casts them to the bot's own types.

/** one AI turn: who asked what where, how it ended and what it cost; kept 30 days */
export const aiTurns = pgTable(
  "ai_turns",
  {
    id: text("id").primaryKey(),
    guildId: text("guild_id")
      .notNull()
      .references(() => guilds.id, { onDelete: "cascade" }),
    channelId: text("channel_id").notNull(),
    userId: text("user_id").notNull(),
    /** agent (staff) | answer (everyone else) */
    mode: text("mode").notNull(),
    entry: text("entry").notNull(),
    parentTurnId: text("parent_turn_id"),
    /** first 300 characters of the asker's words */
    question: text("question").notNull(),
    /** null while the turn runs, like every column down to ms */
    status: text("status"),
    /** first 500 characters of the posted answer */
    answer: text("answer"),
    model: text("model"),
    requests: integer("requests"),
    /** names of the tools it used */
    tools: jsonb("tools").$type<string[]>(),
    webSearches: integer("web_searches"),
    costUsd: doublePrecision("cost_usd"),
    /** it read text written by someone other than the asker */
    tainted: boolean("tainted"),
    sensitive: boolean("sensitive"),
    planId: text("plan_id"),
    ms: integer("ms"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index("ai_turns_user").on(table.guildId, table.userId, table.createdAt),
    index("ai_turns_guild").on(table.guildId, table.createdAt),
  ],
);

/** the messages that carry a turn's answer, so a reply to one continues the conversation; kept 7 days */
export const aiTurnMessages = pgTable(
  "ai_turn_messages",
  {
    messageId: text("message_id").primaryKey(),
    turnId: text("turn_id")
      .notNull()
      .references(() => aiTurns.id, { onDelete: "cascade" }),
    guildId: text("guild_id")
      .notNull()
      .references(() => guilds.id, { onDelete: "cascade" }),
    channelId: text("channel_id").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [index("ai_turn_messages_turn").on(table.turnId)],
);

/** steps waiting for the asker's tap on a confirm card; kept 30 days */
export const aiPlans = pgTable(
  "ai_plans",
  {
    id: text("id").primaryKey(),
    guildId: text("guild_id")
      .notNull()
      .references(() => guilds.id, { onDelete: "cascade" }),
    channelId: text("channel_id").notNull(),
    requesterId: text("requester_id").notNull(),
    turnId: text("turn_id").notNull(),
    /** the asker's words, at most 500 characters */
    instruction: text("instruction").notNull(),
    steps: jsonb("steps").$type<unknown[]>().notNull(),
    tainted: boolean("tainted").notNull(),
    taintSources: jsonb("taint_sources").$type<string[]>().default([]).notNull(),
    /** pending | running | done | failed | cancelled | expired */
    status: text("status").default("pending").notNull(),
    cardChannelId: text("card_channel_id"),
    /** only a tap on this message can approve the plan */
    cardMessageId: text("card_message_id"),
    /** when the asker wrote, in Unix milliseconds */
    askedAt: bigint("asked_at", { mode: "number" }).notNull(),
    attachments: jsonb("attachments").$type<unknown[]>().default([]).notNull(),
    /** public | private */
    replyVisibility: text("reply_visibility").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    decidedBy: text("decided_by"),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
    results: jsonb("results").$type<unknown[]>().default([]).notNull(),
  },
  (table) => [index("ai_plans_due").on(table.status, table.expiresAt), index("ai_plans_guild").on(table.guildId, table.createdAt)],
);

/** the ledger: every step ZARU ran, refused or undid for someone, with what its Undo needs; kept 90 days */
export const aiActions = pgTable(
  "ai_actions",
  {
    id: serial("id").primaryKey(),
    guildId: text("guild_id")
      .notNull()
      .references(() => guilds.id, { onDelete: "cascade" }),
    channelId: text("channel_id").notNull(),
    turnId: text("turn_id"),
    planId: text("plan_id"),
    step: integer("step").notNull(),
    tool: text("tool").notNull(),
    requesterId: text("requester_id").notNull(),
    approverId: text("approver_id"),
    /** redacted: ids and short snippets only */
    input: jsonb("input").$type<unknown>(),
    summary: text("summary").notNull(),
    /** read | low | confirm */
    risk: text("risk").notNull(),
    /** running | done | failed | refused | undo */
    status: text("status").notNull(),
    error: text("error"),
    resultSummary: text("result_summary"),
    undo: jsonb("undo").$type<unknown>(),
    /** none | available | running | done | failed | expired */
    undoState: text("undo_state").default("none").notNull(),
    undoExpiresAt: timestamp("undo_expires_at", { withTimezone: true }),
    undoneBy: text("undone_by"),
    undoneAt: timestamp("undone_at", { withTimezone: true }),
    undoNote: text("undo_note"),
    /** the row this one reversed */
    undoesActionId: integer("undoes_action_id"),
    targetIds: text("target_ids").array().default([]).notNull(),
    createdIds: text("created_ids").array().default([]).notNull(),
    /** mass steps: the ids done so far */
    progressIds: jsonb("progress_ids").$type<string[]>().default([]).notNull(),
    /** what a delete removed, captured just before it (at most 256 KB); null for every other step */
    snapshot: jsonb("snapshot").$type<unknown>(),
    auditReason: text("audit_reason").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index("ai_actions_guild").on(table.guildId, table.createdAt),
    index("ai_actions_requester").on(table.guildId, table.requesterId, table.createdAt),
    index("ai_actions_plan").on(table.planId),
    index("ai_actions_turn").on(table.turnId),
    index("ai_actions_target_ids").using("gin", table.targetIds),
    index("ai_actions_created_ids").using("gin", table.createdIds),
  ],
);

/** facts ZARU was asked to remember, about one member or the server; kept until forgotten */
export const aiMemories = pgTable(
  "ai_memories",
  {
    id: serial("id").primaryKey(),
    guildId: text("guild_id")
      .notNull()
      .references(() => guilds.id, { onDelete: "cascade" }),
    /** self | server */
    scope: text("scope").notNull(),
    /** the member a "self" fact is about; null for server facts */
    subjectId: text("subject_id"),
    /** at most 300 characters */
    text: text("text").notNull(),
    authorId: text("author_id").notNull(),
    /** public | staff: who may be told a server fact */
    audience: text("audience").default("staff").notNull(),
    originTainted: boolean("origin_tainted").default(false).notNull(),
    sourceMessageId: text("source_message_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
  },
  (table) => [index("ai_memories_subject").on(table.guildId, table.scope, table.subjectId)],
);

/** how many members, messages, channels and so on each person's AI steps touched, for the speed limits; kept 2 days */
export const aiVelocity = pgTable(
  "ai_velocity",
  {
    id: serial("id").primaryKey(),
    guildId: text("guild_id")
      .notNull()
      .references(() => guilds.id, { onDelete: "cascade" }),
    requesterId: text("requester_id").notNull(),
    kind: text("kind").notNull(),
    established: integer("established").notNull(),
    fresh: integer("fresh").notNull(),
    actionId: integer("action_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [index("ai_velocity_requester").on(table.guildId, table.requesterId, table.createdAt)],
);

/** people whose AI steps are stopped after a burst until the server owner lifts it; lifted ones are kept 90 days */
export const aiHolds = pgTable(
  "ai_holds",
  {
    id: serial("id").primaryKey(),
    guildId: text("guild_id")
      .notNull()
      .references(() => guilds.id, { onDelete: "cascade" }),
    userId: text("user_id").notNull(),
    reason: text("reason").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    liftedBy: text("lifted_by"),
    liftedAt: timestamp("lifted_at", { withTimezone: true }),
  },
  (table) => [index("ai_holds_user").on(table.guildId, table.userId)],
);

// ───────────────────────────────────────────────────────────── the second wave of ZARU's AI (docs/ai-brain/wave2/design-wave2.md §4)
// How long each row stays is in the bot's lib/agent/retention.ts. JSON columns are loosely typed here as above.

/** one member's own AI switches and answer style in one server; no row = the defaults. Kept until they delete it */
export const aiMemberPrefs = pgTable(
  "ai_member_prefs",
  {
    guildId: text("guild_id")
      .notNull()
      .references(() => guilds.id, { onDelete: "cascade" }),
    userId: text("user_id").notNull(),
    /** false: ZARU keeps no notes about them */
    memory: boolean("memory").default(true).notNull(),
    /** false: their messages are left out of what the AI reads for other people's answers */
    readable: boolean("readable").default(true).notNull(),
    /** a language code; null = the language of each message */
    language: text("language"),
    /** short | detailed; null = normal */
    answerLength: text("answer_length"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [primaryKey({ columns: [table.guildId, table.userId] })],
);

/** something opened or pressed on the dashboard's AI pages; the bot checks the person live and answers. Kept 1 day */
export const aiWebRequests = pgTable(
  "ai_web_requests",
  {
    /** "web" + 12 base36 characters; also the turn id of what it runs */
    id: text("id").primaryKey(),
    guildId: text("guild_id")
      .notNull()
      .references(() => guilds.id, { onDelete: "cascade" }),
    /** from the Discord login, never from the page's own input */
    userId: text("user_id").notNull(),
    /** look | undo | lift | knowledge */
    kind: text("kind").notNull(),
    /** at most 8 KB */
    payload: jsonb("payload").$type<unknown>().notNull(),
    /** pending | running | done | refused | failed; pending past expires_at = nobody took it */
    status: text("status").default("pending").notNull(),
    /** at most 200 KB */
    result: jsonb("result").$type<unknown>(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
  },
  (table) => [
    index("ai_web_requests_due").on(table.status, table.expiresAt),
    index("ai_web_requests_person").on(table.guildId, table.userId, table.createdAt),
  ],
);

/** the knowledge base: answers and facts admins saved, and indexed messages; kept until removed */
export const kbEntries = pgTable(
  "kb_entries",
  {
    id: serial("id").primaryKey(),
    guildId: text("guild_id")
      .notNull()
      .references(() => guilds.id, { onDelete: "cascade" }),
    /** saved | page (an indexed message) */
    kind: text("kind").notNull(),
    /** at most 200 characters; empty for a fact. A page: its first line, at most 100 */
    question: text("question").default("").notNull(),
    /** saved: at most 1,800 characters; page: at most 4,000 */
    body: text("body").notNull(),
    /** "also asked as": at most 12 of 100 characters, for the search only, never shown to members */
    phrasings: text("phrasings").array().default([]).notNull(),
    /** null: the phrasings are still to be written */
    phrasedAt: timestamp("phrased_at", { withTimezone: true }),
    /** written by the bot, which folds the words itself */
    search: tsvector("search").default(sql`''::tsvector`).notNull(),
    /** lower than the bot's own number: index it again */
    foldVersion: integer("fold_version").default(0).notNull(),
    /** public | staff. For a page the readers of its channel count instead */
    audience: text("audience").notNull(),
    /** who wrote the text, and who saved it */
    authorId: text("author_id").notNull(),
    savedBy: text("saved_by").notNull(),
    /** saved in a turn that had read other people's words, or through a form filled in with them */
    originTainted: boolean("origin_tainted").default(false).notNull(),
    sourceChannelId: text("source_channel_id"),
    sourceMessageId: text("source_message_id"),
    /** when the source message was edited or deleted after a copy of it was saved */
    sourceChangedAt: timestamp("source_changed_at", { withTimezone: true }),
    /** null = for good; no search uses the entry after this */
    validUntil: timestamp("valid_until", { withTimezone: true }),
    /** staff were told that it ends soon; empty again when valid_until changes */
    remindedAt: timestamp("reminded_at", { withTimezone: true }),
    uses: integer("uses").default(0).notNull(),
    helped: integer("helped").default(0).notNull(),
    notHelped: integer("not_helped").default(0).notNull(),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index("kb_entries_guild").on(table.guildId, table.kind, table.audience),
    index("kb_entries_search").using("gin", table.search),
    // a message is indexed once, but several saved entries may come from it
    uniqueIndex("kb_entries_page").on(table.guildId, table.sourceMessageId).where(sql`kind = 'page'`),
    index("kb_entries_source").on(table.guildId, table.sourceMessageId).where(sql`kind = 'saved' AND source_message_id IS NOT NULL`),
    index("kb_entries_ends").on(table.validUntil).where(sql`valid_until IS NOT NULL`),
  ],
);

/** questions about the server that members asked, for "what could nobody answer"; kept 30 days */
export const kbQuestions = pgTable(
  "kb_questions",
  {
    id: serial("id").primaryKey(),
    guildId: text("guild_id")
      .notNull()
      .references(() => guilds.id, { onDelete: "cascade" }),
    channelId: text("channel_id").notNull(),
    /** message, member and words stay empty after a slash command: there is no message the member could delete */
    messageId: text("message_id"),
    userId: text("user_id"),
    turnId: text("turn_id"),
    /** at most 300 characters */
    question: text("question"),
    /** at most 120 characters of plain English; empty when no AI looked at the question */
    gist: text("gist").default("").notNull(),
    /** answered | quoted | unanswered | to_staff */
    outcome: text("outcome").notNull(),
    /** false: ZARU only watched, and posted nothing */
    posted: boolean("posted").notNull(),
    /** the always-human topic it matched */
    topic: text("topic"),
    /** the entries the answer came from */
    entryIds: integer("entry_ids").array().default([]).notNull(),
    replyMessageId: text("reply_message_id"),
    /** the first person who replied, and the staff reply that can be saved as an answer */
    firstReplyAt: timestamp("first_reply_at", { withTimezone: true }),
    staffReplyId: text("staff_reply_id"),
    staffReplyBy: text("staff_reply_by"),
    handoffAt: timestamp("handoff_at", { withTimezone: true }),
    /** the ticket's channel or the mod mail's thread */
    handoffRef: text("handoff_ref"),
    helped: boolean("helped"),
    /** the entry that was saved for it */
    closedByEntry: integer("closed_by_entry"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex("kb_questions_turn").on(table.turnId),
    index("kb_questions_guild").on(table.guildId, table.createdAt),
    index("kb_questions_user").on(table.guildId, table.userId, table.createdAt),
    index("kb_questions_message").on(table.guildId, table.messageId),
  ],
);

/** a server's help channels and what goes with them; no row = nothing is set */
export const kbSettings = pgTable("kb_settings", {
  guildId: text("guild_id")
    .primaryKey()
    .references(() => guilds.id, { onDelete: "cascade" }),
  /** [{ id, mode, since, askedAt }]: when it was set, and when staff were asked whether ZARU should start answering */
  helpChannels: jsonb("help_channels").$type<unknown[]>().default([]).notNull(),
  /** the ready-made list of topics that always go to a person */
  starterTopics: boolean("starter_topics").default(true).notNull(),
  helperRoleId: text("helper_role_id"),
  staffChannelId: text("staff_channel_id"),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  updatedBy: text("updated_by").notNull(),
});

/** a server's AI settings; no row = the defaults */
export const aiPolicies = pgTable("ai_policies", {
  guildId: text("guild_id")
    .primaryKey()
    .references(() => guilds.id, { onDelete: "cascade" }),
  /** only what differs from the defaults */
  policy: jsonb("policy").$type<Record<string, unknown>>().notNull(),
  /** goes up with every save; a save names the one it read */
  version: integer("version").default(1).notNull(),
  /** the last version the bot wrote to the mod log */
  loggedVersion: integer("logged_version").default(0).notNull(),
  /** who had the crown when the co-owners and 2FA-trusted roles were last saved; null = never saved */
  ownerId: text("owner_id"),
  /** the new owner who already got the DM that those two are paused */
  ownerTold: text("owner_told"),
  updatedBy: text("updated_by").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
});

/** what the AI cost: running totals per UTC day, server, job, model and payer. Never who asked, never any text. Kept 400 days */
export const aiUsage = pgTable(
  "ai_usage",
  {
    id: serial("id").primaryKey(),
    /** UTC, YYYY-MM-DD, by the bot's clock (like the spend file) */
    day: text("day").notNull(),
    /** "" = a call that belongs to no server. No foreign key: one unknown server must not make a whole save fail */
    guildId: text("guild_id").notNull(),
    job: text("job").notNull(),
    model: text("model").notNull(),
    /** always "host" for now */
    payer: text("payer").default("host").notNull(),
    calls: integer("calls").default(0).notNull(),
    inputTokens: bigint("input_tokens", { mode: "number" }).default(0).notNull(),
    cacheReadTokens: bigint("cache_read_tokens", { mode: "number" }).default(0).notNull(),
    cacheWriteTokens: bigint("cache_write_tokens", { mode: "number" }).default(0).notNull(),
    outputTokens: bigint("output_tokens", { mode: "number" }).default(0).notNull(),
    webSearches: integer("web_searches").default(0).notNull(),
    costUsd: doublePrecision("cost_usd").default(0).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex("ai_usage_key").on(table.day, table.guildId, table.job, table.model, table.payer),
    index("ai_usage_guild").on(table.guildId, table.day),
  ],
);

/** pictures of emojis and stickers, so a deleted one can come back; kept 90 days, longer while a backup lists them */
export const aiBlobs = pgTable(
  "ai_blobs",
  {
    guildId: text("guild_id")
      .notNull()
      .references(() => guilds.id, { onDelete: "cascade" }),
    /** SHA-256 of the bytes */
    id: text("id").notNull(),
    mime: text("mime").notNull(),
    size: integer("size").notNull(),
    data: bytea("data").notNull(),
    /** saving the same picture again renews it */
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [primaryKey({ columns: [table.guildId, table.id] })],
);

/** what a server looked like: structure and who had which role, never messages; kept 7, 14 or 90 days by kind */
export const aiBackups = pgTable(
  "ai_backups",
  {
    id: serial("id").primaryKey(),
    guildId: text("guild_id")
      .notNull()
      .references(() => guilds.id, { onDelete: "cascade" }),
    /** daily | manual | before_restore */
    kind: text("kind").notNull(),
    /** null for the daily one */
    createdBy: text("created_by"),
    note: text("note"),
    counts: jsonb("counts").$type<Record<string, number>>().notNull(),
    /** SHA-256 of the content without its time: an unchanged server isn't stored twice */
    hash: text("hash").notNull(),
    size: integer("size").notNull(),
    /** gzipped JSON */
    data: bytea("data").notNull(),
    /** the ai_blobs it needs */
    blobIds: text("blob_ids").array().default([]).notNull(),
    /** not removed before this */
    keepUntil: timestamp("keep_until", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [index("ai_backups_guild").on(table.guildId, table.createdAt)],
);

/** a thing that was rebuilt has a new id: old → new; kept 400 days */
export const aiForwards = pgTable(
  "ai_forwards",
  {
    guildId: text("guild_id")
      .notNull()
      .references(() => guilds.id, { onDelete: "cascade" }),
    oldId: text("old_id").notNull(),
    newId: text("new_id").notNull(),
    kind: text("kind").notNull(),
    /** the ledger row that made it */
    actionId: integer("action_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [primaryKey({ columns: [table.guildId, table.oldId] })],
);
