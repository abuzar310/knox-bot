import { ActivityType, Client, Collection, Events, GatewayIntentBits, Partials } from "discord.js";
import type { KnoxDb, KnoxPool } from "@knox/db";
import type { KnoxCommand, KnoxModule } from "./types.js";
import { GuildConfigCache } from "./config/guild-cache.js";
import type { MusicManager } from "./lib/music-session.js";
import { emptyStatsBuffer } from "./lib/stats.js";

const HOUR_MS = 60 * 60_000;
/** longer than any cooldown or window these maps are read with (the longest, chat money, is at most a day) */
const STALE_MS = 25 * HOUR_MS;

type SweptMaps = Pick<
  KnoxClient,
  | "gambleCooldown"
  | "chatMoneyCooldown"
  | "highlightCooldown"
  | "autoResponseCooldown"
  | "confessCooldown"
  | "assistantCooldown"
  | "nukePunished"
  | "modmailNudged"
  | "lastSeen"
  | "modmailChoice"
  | "nukeActions"
  | "joinTimes"
  | "assistantPending"
  | "assistantHistory"
  | "serverBrain"
>;

/**
 * drops entries nothing will read again: cooldowns long over, expired plans, old activity. Without this the maps keep
 * one entry for every member who ever gambled, chatted or was highlighted, a slow leak on a PC that runs for weeks.
 */
export function sweepStaleMaps(maps: SweptMaps, now = Date.now()) {
  const old = (at: number) => now - at > STALE_MS;
  for (const map of [
    maps.gambleCooldown,
    maps.chatMoneyCooldown,
    maps.highlightCooldown,
    maps.autoResponseCooldown,
    maps.confessCooldown,
    maps.assistantCooldown,
    maps.nukePunished,
    maps.modmailNudged,
  ]) {
    for (const [key, at] of map) if (old(at)) map.delete(key);
  }
  for (const map of [maps.lastSeen, maps.modmailChoice]) {
    for (const [key, entry] of map) if (old(entry.at)) map.delete(key);
  }
  for (const map of [maps.nukeActions, maps.joinTimes]) {
    for (const [key, times] of map) if (times.every(old)) map.delete(key);
  }
  for (const [key, plan] of maps.assistantPending) if (plan.expires < now) maps.assistantPending.delete(key);
  for (const [key, list] of maps.assistantHistory) if (list.every((h) => old(h.at))) maps.assistantHistory.delete(key);
  // the report buttons use a scan for an hour (community/lib/server-report.ts); a whole-server snapshot is big
  for (const [key, brain] of maps.serverBrain) if (now - brain.at > HOUR_MS) maps.serverBrain.delete(key);
}

/**
 * Discord sends a server anew after a start, a new session or an outage of it, and what happened before that may be
 * missing. After a mere resume it sends the missed events instead, so the time stays.
 */
export function trackMembersSince(client: Pick<KnoxClient, "on" | "membersSince">): void {
  const note = (guild: { id: string }) => void client.membersSince.set(guild.id, Date.now());
  client.on(Events.GuildAvailable, note);
  client.on(Events.GuildCreate, note);
}

export class KnoxClient extends Client {
  commands = new Collection<string, KnoxCommand>();
  modules = new Map<string, KnoxModule>();
  db!: KnoxDb;
  pool!: KnoxPool;
  guildConfig!: GuildConfigCache;
  inviteCache = new Map<string, Map<string, number>>();
  snipe = new Map<string, { content: string; author: string; at: number }>();
  tempVoices = new Set<string>();
  /** who owns each join-to-create room, for the voice control panel */
  tempVoiceOwners = new Map<string, string>();
  /** AFK members per guild, so every message isn't a database lookup (see lib/afk-cache.ts) */
  afk = new Map<string, Set<string>>();
  /** guild:user keys the join gate decided to turn away, so the welcome and invite credit are skipped */
  gatedJoins = new Set<string>();
  /** since when ZARU has had this server's events without a gap: every join after it is in the member cache (see trackMembersSince) */
  membersSince = new Map<string, number>();
  /** recent join times per guild, for raid detection */
  joinTimes = new Map<string, number[]>();
  /** sticky notes per channel (lib/engagement.ts), loaded once at start */
  stickies = new Map<string, { guildId: string; content: string; lastMessageId: string | null }>();
  stickyTimers = new Map<string, NodeJS.Timeout>();
  /** open modmail conversations by thread id (lib/modmail.ts), loaded once at start */
  modmailThreads = new Map<string, { id: number; guildId: string; userId: string; status?: "open" | "waiting" | "closed" }>();
  /** which server a member last chose for modmail, and when */
  modmailChoice = new Map<string, { guildId: string; at: number }>();
  /** a DM waiting for the member to pick a server */
  modmailPending = new Map<string, import("discord.js").Message>();
  /** when each person was last told no server has modmail on */
  modmailNudged = new Map<string, number>();
  /** seconds banked towards the next voice-XP minute, per guild:user (lib/voice-xp.ts) */
  voiceAccum = new Map<string, number>();
  /** highlight words per guild: word → members (community/lib/highlights.ts), loaded once at start */
  highlightWords = new Map<string, Map<string, Set<string>>>();
  /** where each member last wrote, so highlights skip channels they are active in */
  lastSeen = new Map<string, { channelId: string; at: number }>();
  highlightCooldown = new Map<string, number>();
  /** last spin or flip per guild:user (modules/levels/commands/gamble.ts) */
  gambleCooldown = new Map<string, number>();
  /** per-member cooldown for chat-money (coins earned by talking) */
  chatMoneyCooldown = new Map<string, number>();
  /** activity counters waiting for the next flush (lib/stats.ts) */
  statsBuffer = emptyStatsBuffer();
  /** when each server's scheduled events were last looked at (lib/event-reminders.ts) */
  eventsCheckedAt = new Map<string, number>();
  /** auto-responses per guild (community/lib/auto-responses.ts), loaded once at start */
  autoResponses = new Map<string, import("@knox/db").AutoResponseRow[]>();
  autoResponseCooldown = new Map<string, number>();
  confessCooldown = new Map<string, number>();
  /** the last server scan + analysis per guild (community/lib/server-report.ts), kept an hour */
  serverBrain = new Map<string, import("./modules/community/lib/server-report.js").Brain>();
  /** assistant plans waiting for a Confirm press, and who asked last (lib/assistant/run.ts) */
  assistantPending = new Map<string, import("./lib/assistant/run.js").PendingPlan>();
  assistantCooldown = new Map<string, number>();
  /** the last few instructions per channel, so "rename it" can refer to what was just created */
  assistantHistory = new Map<string, import("./lib/assistant/run.js").Exchange[]>();
  /** anti-nuke: recent destructive-action timestamps per guild:executor:kind, and who was already stopped */
  nukeActions = new Map<string, number[]>();
  nukePunished = new Map<string, number>();
  /** live blackjack hands waiting on Hit/Stand */
  blackjack = new Map<string, import("./modules/levels/lib/blackjack.js").BlackjackGame>();
  /** live higher-lower ladders waiting on Higher/Lower/Cash out */
  higherLower = new Map<string, import("./modules/levels/lib/higher-lower.js").HiLoGame>();
  music?: MusicManager;

  constructor() {
    super({
      intents: [
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildMembers,
        GatewayIntentBits.GuildMessages,
        GatewayIntentBits.MessageContent,
        GatewayIntentBits.GuildInvites,
        GatewayIntentBits.GuildVoiceStates,
        GatewayIntentBits.GuildMessageReactions,
        GatewayIntentBits.DirectMessages,
        GatewayIntentBits.GuildScheduledEvents,
        // audit-log entries (who deleted a channel, banned, made a webhook) power anti-nuke and the server log
        GatewayIntentBits.GuildModeration,
        // without it the emoji and sticker lists stay as they were at login
        GatewayIntentBits.GuildExpressions,
      ],
      // User: a reaction taken back by someone ZARU hasn't seen since it started is dropped without it
      partials: [Partials.User, Partials.GuildMember, Partials.Message, Partials.Channel, Partials.Reaction],
      // nothing the bot repeats (tags, AFK reasons, reminders) can ping @everyone, a role or a user unless a
      // message says so explicitly with its own allowedMentions
      allowedMentions: { parse: [], repliedUser: false },
      // sent again on every login, so a dropped gateway does not leave ZARU looking offline
      presence: {
        status: "online",
        activities: [{ name: "/help · /setup start", type: ActivityType.Listening }],
      },
    });
    // message, voice, and member handlers across modules exceed the default of 10
    this.setMaxListeners(30);
  }

  /** see sweepStaleMaps; index.ts runs it every few minutes */
  sweepStale(now = Date.now()) {
    sweepStaleMaps(this, now);
  }
}
