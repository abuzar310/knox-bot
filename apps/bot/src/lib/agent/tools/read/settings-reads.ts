// Settings lookups (design.md §2.1): get_settings and list_managed. Ids become mentions, texts people typed into a
// setting or a stored post are untrusted, and a channel the asker can't open is never named.
import { and, asc, eq } from "drizzle-orm";
import { z } from "zod";
import {
  autoResponses,
  customTags,
  feedSubscriptions,
  giveaways,
  levelRewards,
  quarantines,
  reminders,
  scheduledPosts,
  stickyMessages,
  tempRoles,
  tickets,
} from "@knox/db";
import { parseGuildSettings, sameSettingValue, type GuildSettings } from "@knox/config";
import { hasMinRank } from "@knox/shared";
import { zaruSummary } from "../../../assistant/settings-map.js";
import { claudeSpendToday } from "../../../claude.js";
import { describeRule, type ScheduleRule } from "../../../schedule.js";
import { agentCaps, agentFlag, guildAiPolicy, ownsPolicy, showsHostSpend } from "../../flags.js";
import { commandFamily, contextConfig } from "../../gate.js";
import { policyFor } from "../../governance/policy-cache.js";
import { aiStaysOut } from "../../reach.js";
import { lowerEnum, p, readTool, toolSchema } from "../../registry.js";
import { quoted } from "../../sanitize.js";
import type { AnyAgentTool, JsonObject, JsonValue, ToolContext, UntrustedText } from "../../types.js";
import {
  NOT_READ_THERE,
  NameLines,
  Places,
  SNOWFLAKE,
  STAFF_ONLY,
  blocksOf,
  cachedMembers,
  count,
  flat,
  found,
  lean,
  nameField,
  ofGuild,
  optional,
  peopleBlock,
  placeFinder,
  placeNames,
  timeOf,
} from "./common.js";

// ───────────────────────────────────────────────────────────── get_settings

const SECTIONS = ["summary", "moderation", "protections", "community", "features", "modules", "economy", "levels", "word_lists", "ai"] as const;
type Section = (typeof SECTIONS)[number];
const MAX_LIST = 20;

type Bag = Record<string, unknown>;

/** moderation settings that guard the server by themselves; the rest of that section is how staff moderate */
const PROTECTION_KEYS: ReadonlySet<string> = new Set([
  "antiInvite",
  "antiSpam",
  "maxMentions",
  "ignoredChannelIds",
  "antiPhishing",
  "honeypotChannelId",
  "joinGateMinAccountAgeHours",
  "joinGateRequireAvatar",
  "joinGateAction",
  "raidJoinsPerMinute",
  "raidMode",
  "raidModeUntil",
  "autoDecancer",
  "lockdownChannelIds",
  "aiModeration",
  "antiNuke",
  "antiNukeAction",
  "antiNukeChannelLimit",
  "antiNukeRoleLimit",
  "antiNukeBanLimit",
  "antiNukeKickLimit",
  "antiNukeWebhookLimit",
  "antiNukeWhitelist",
  "filterCaps",
  "filterEmoji",
  "filterRepeat",
  "newAccountLinkDays",
  "automodRules",
]);
const ECONOMY_KEY = /^(?:economy|currency|work|daily|crime|chicken|chatMoney|startBank|maxWallet|maxBank|moneyLog)/;
const LEVEL_KEY = /^(?:levels|levelUp|xp|voiceXp|noXp)/;
/** a job's own notes, not settings anyone reads */
const INTERNAL_KEYS: ReadonlySet<string> = new Set(["pendingDelayedRoles", "freeGamesSeen", "countingLastUserId", "selfRoleDraft", "brainReportAt"]);
/** string settings that hold one of a few fixed words, or a value with a fixed shape */
const FIXED_KEYS: ReadonlySet<string> = new Set(["antiNukeAction", "joinGateAction", "welcomeAvatarSide", "action", "kind", "mode", "id", "raidModeUntil", "lastRunAt", "at", "locale", "embedColor"]);

const DEFAULTS: GuildSettings = parseGuildSettings({});

/** picks the settings one section shows */
function sectionOf(settings: GuildSettings, section: Section): Bag {
  const pick = (from: object, keep: (key: string) => boolean): Bag => Object.fromEntries(Object.entries(from).filter(([key]) => keep(key) && !INTERNAL_KEYS.has(key)));
  switch (section) {
    case "moderation":
      return { logChannelId: settings.logChannelId, protectedRoleIds: settings.features.protectedRoleIds, ...pick(settings.moderation, (key) => !PROTECTION_KEYS.has(key)) };
    case "protections":
      return pick(settings.moderation, (key) => PROTECTION_KEYS.has(key));
    case "community":
      return { ...settings.community };
    case "economy":
      return pick(settings.features, (key) => ECONOMY_KEY.test(key));
    case "levels":
      return pick(settings.features, (key) => LEVEL_KEY.test(key));
    case "features":
      return { locale: settings.locale, embedColor: settings.embedColor, ...pick(settings.features, (key) => !ECONOMY_KEY.test(key) && !LEVEL_KEY.test(key)) };
    case "word_lists":
      return { blockedWords: settings.moderation.blockedWords, automodRules: settings.moderation.automodRules };
    case "modules":
      return { ...settings.moduleFlags };
    default:
      return {};
  }
}

const WORDS_ELSEWHERE = "set (section word_lists shows them)";

/** turns stored settings into what the model may read, and collects the texts, places and people in them */
class Presenter {
  readonly texts: string[] = [];
  readonly people = new Set<string>();
  private readonly find: ReturnType<typeof placeFinder>;
  constructor(
    private readonly ctx: ToolContext,
    readonly places: Places,
    /** only count what people typed, and give people without their names: reading a section must not taint the change it is read for */
    private readonly counted = false,
  ) {
    this.find = placeFinder(ctx);
  }

  /** an id as a mention: a channel only when the asker can open it. `key` says what kind of id one is that isn't cached */
  async mention(id: string, key = "channel"): Promise<string> {
    const { guild } = this.ctx;
    if (guild.roles.cache.has(id)) return id === guild.id ? "@everyone" : `<@&${id}>`;
    if (guild.members.cache.has(id)) {
      if (!this.counted) this.people.add(id);
      return `<@${id}>`;
    }
    const channel = await this.find(id);
    if (channel) {
      this.places.add(channel);
      return `<#${id}>`;
    }
    if (guild.channels.cache.has(id)) return "set, to a channel the asker can't open";
    if (/channel|categor|role/i.test(key)) return `set, to one that is gone (${id})`;
    return `<@${id}>`;
  }

  async show(value: unknown, path: string, key: string, fallback: unknown): Promise<JsonValue> {
    if (value === null || value === undefined) return null;
    if (typeof value === "boolean" || typeof value === "number") return value;
    if (typeof value === "string") {
      if (!value) return "";
      if (SNOWFLAKE.test(value)) return key === "messageId" ? value : this.mention(value, key);
      if (FIXED_KEYS.has(key) && /^[\w:.+#-]{1,40}$/.test(value)) return value;
      // the text ZARU ships with isn't anyone's writing
      if (sameSettingValue(value, fallback)) return flat(value, 200);
      if (this.counted) return WORDS_ELSEWHERE;
      this.texts.push(`${path}: ${flat(value, 400)}`);
      return "set (see the untrusted text)";
    }
    if (Array.isArray(value)) {
      const shown = value.slice(0, MAX_LIST);
      const words = shown.every((item) => typeof item === "string" && !SNOWFLAKE.test(item));
      if (value.length && words) {
        if (this.counted) return `${value.length} ${WORDS_ELSEWHERE}`;
        this.texts.push(`${path}: ${flat(shown.join(", "), 800)}${value.length > shown.length ? ` and ${value.length - shown.length} more` : ""}`);
        return `${value.length} set (see the untrusted text)`;
      }
      const out: JsonValue[] = [];
      for (const [i, item] of shown.entries()) out.push(await this.show(item, `${path}[${i}]`, key, undefined));
      if (value.length > shown.length) out.push(`and ${value.length - shown.length} more`);
      return out;
    }
    const out: JsonObject = {};
    for (const [name, inner] of Object.entries(value as Bag)) out[name] = await this.show(inner, `${path}.${name}`, name, (fallback as Bag | undefined)?.[name]);
    return out;
  }
}

const dollars = (value: number): number => Math.round(value * 10_000) / 10_000;
const byJobOf = (jobs: object): JsonObject => Object.fromEntries(Object.entries(jobs).map(([job, value]) => [job, dollars(Number(value))]));

/** what the AI cost here, as in /ai usage. Dollars stand in no channel, so only an answer the asker reads alone has them; the whole bot's bill is only the host's own server's business */
async function aiCost(ctx: ToolContext): Promise<{ data: JsonObject; line: string }> {
  if (ctx.replyVisibility !== "private") return { data: { cost: "not shown in a channel: /ai usage shows it to an admin alone" }, line: "" };
  // as /ai usage has it
  if (!(ctx.member.id === ctx.guild.ownerId || ownsPolicy(ctx.guild, ctx.member.id) || ctx.member.permissions.has("ManageGuild"))) return { data: { cost: "shown to people with Manage Server only" }, line: "" };
  const spend = showsHostSpend(ctx.guild) ? claudeSpendToday() : null;
  const today = await optional(ctx, "today's AI use", ctx.store.turns.guildToday(ctx.guild.id), null);
  const used = await optional(ctx, "the AI use of this month", import("../../../../modules/admin/lib/ai-money-panel.js").then(({ usageOf }) => usageOf(ctx.client, ctx.guild.id)), null);
  return {
    data: {
      dailyLimitUsd: guildAiPolicy(ctx.guild).dailyUsd,
      thisServerUsage: used && { todayUsd: dollars(used.today.usd), days7Usd: dollars(used.days7.usd), days30Usd: dollars(used.days30.usd), days30ByJob: byJobOf(used.byJob) },
      thisServerToday: today && { usd: dollars(today.costUsd), webSearches: today.webSearches },
      spendToday: spend && { day: spend.day, usd: dollars(spend.usd), calls: spend.calls, budgetUsd: spend.budgetUsd, byJob: byJobOf(spend.byJob) },
    },
    line: spend ? `AI cost today (UTC): $${spend.usd.toFixed(2)}${spend.budgetUsd === null ? ", with no daily budget set" : ` of $${spend.budgetUsd}`} for the whole bot. ` : "",
  };
}

/** what a server set with /ai, as it counts now; null while nobody can read it */
async function aiRules(ctx: ToolContext, mention: (id: string) => Promise<string>): Promise<JsonObject | null> {
  const governance = contextConfig(ctx)?.governance;
  if (!governance) return null;
  const { mode, aiFreeChannelIds, noFollowUpChannelIds, coOwnerIds, mfaTrustedRoleIds } = policyFor(ctx.guild, governance);
  const each = (ids: readonly string[]): Promise<string[]> => Promise.all(ids.map(mention));
  return { mode, aiFreeChannels: await each(aiFreeChannelIds), noAnswersToReplies: await each(noFollowUpChannelIds), coOwners: coOwnerIds.map((id) => `<@${id}>`), twoFactorTrustedRoles: await each(mfaTrustedRoleIds ?? []) };
}

/** what the server set for the AI, what it cost, its limits, holds, and whether anti-nuke is on */
async function aiSection(ctx: ToolContext, mention: (id: string) => Promise<string>): Promise<{ data: JsonObject; line: string }> {
  const caps = agentCaps();
  const policy = guildAiPolicy(ctx.guild);
  const cost = await aiCost(ctx);
  // holds are kept per person: look at everyone who asked ZARU for something this week, and the asker
  const askers = new Set([ctx.member.id, ...(await optional(ctx, "recent actions", ctx.store.actions.recent(ctx.guild.id, { sinceHours: 168, limit: 200 }), [])).map((row) => row.requesterId)]);
  const held: JsonObject[] = [];
  for (const id of askers) {
    const hold = await optional(ctx, "holds", ctx.store.holds.active(ctx.guild.id, id), null);
    if (hold) held.push(lean({ id: hold.id, who: `<@${id}>`, since: timeOf(hold.createdAt) }));
  }
  const { antiNuke, aiModeration } = ctx.settings.moderation;
  return {
    line: `${cost.line}Anti-nuke is ${antiNuke ? "on" : "off"}. ${held.length ? `${count(held.length, "person is", "people are")} on hold.` : "Nobody who used ZARU's AI this week is on hold."}`,
    data: {
      agent: agentFlag(),
      thisServer: { home: policy.home, staffAgent: policy.agent },
      serverSettings: await aiRules(ctx, mention),
      ...cost.data,
      limits: {
        memberDailyAnswers: caps.memberDailyAnswers,
        memberDailySearchAnswers: caps.memberDailySearchAnswers,
        guildDailySearches: caps.guildDailySearches,
        staffDailyTurns: caps.staffDailyTurns,
        channelAnswersPerMinute: caps.channelAnswersPerMinute,
        newMemberMinutes: caps.newMemberMinutes,
        newAccountDays: caps.newAccountDays,
        confirmMinutes: caps.confirmTtlMinutes,
        undoHours: caps.undoHours,
      },
      holds: held,
      antiNuke: { on: antiNuke, note: antiNuke ? "ZARU's own limits for AI requests apply too" : "off (the default); ZARU's own limits for AI requests apply all the same" },
      aiModeration,
    },
  };
}

const getSettings = readTool<{ section: Section }>({
  name: "get_settings",
  group: "lookup",
  description:
    'Show ZARU\'s settings here by section (summary, moderation, protections, community, features, modules, economy, levels, word_lists, ai). Use it to answer "is X on" or "what is X set to". Before a change it isn\'t needed: the tools that change a setting read its live state themselves. Section word_lists shows the blocked words and AutoMod rules. Section ai shows what the AI may do here, what it cost, and its limits; ZARU can\'t change those, admins use /ai.',
  inputSchema: toolSchema({ section: p.str("Which part to show; summary = the settings most often asked about", SECTIONS) }),
  input: z.object({ section: lowerEnum(SECTIONS) }).strict(),
  modes: STAFF_ONLY,
  minRank: "admin",
  askerPerms: [],
  botPerms: [],
  commands: commandFamily("zaru"),
  async run(input, ctx) {
    const places = new Places(ctx);
    const show = new Presenter(ctx, places, input.section === "moderation" || input.section === "protections");
    const stale = ctx.degraded ? " ZARU couldn't load the saved settings just now, so these may be stand-ins." : "";
    let data: JsonObject;
    let summary = `ZARU's ${input.section} settings here.`;
    if (input.section === "ai") {
      const ai = await aiSection(ctx, (id) => show.mention(id));
      summary = ai.line;
      data = ai.data;
      const channel = ctx.settings.features.aiChatChannelId;
      data.aiChannel = channel ? await show.mention(channel) : null;
      for (const hold of ai.data.holds as JsonObject[]) show.people.add(String(hold.who).slice(2, -1));
    } else if (input.section === "summary") {
      const { settings, ...switches } = zaruSummary(ctx.settings);
      const set = await show.show(settings, "summary", "summary", undefined);
      data = { set, ...switches, modules: { ...ctx.settings.moduleFlags }, commandPrefix: ctx.settings.features.commandPrefix };
    } else {
      const section = sectionOf(ctx.settings, input.section);
      data = (await show.show(section, input.section, input.section, sectionOf(DEFAULTS, input.section))) as JsonObject;
      if (input.section === "features") data.commandPrefix = ctx.settings.features.commandPrefix;
      if (input.section === "levels") {
        const rewards = ofGuild(ctx, await optional(ctx, "level rewards", ctx.client.db.select().from(levelRewards).where(eq(levelRewards.guildId, ctx.guild.id)), []));
        data.levelRewards = rewards.sort((a, b) => a.level - b.level).slice(0, 50).map((row) => ({ level: row.level, role: `<@&${row.roleId}>` }));
      }
    }
    return found({
      summary: `${summary}${stale}`,
      data,
      untrusted: [...blocksOf("other", show.texts.filter((text) => !text.startsWith("features.commandPrefix:"))), ...peopleBlock(ctx, cachedMembers(ctx, show.people))],
      places,
    });
  },
});

// ───────────────────────────────────────────────────────────── list_managed

const MANAGED = ["feeds", "tags", "auto_responses", "scheduled_posts", "stickies", "giveaways", "reminders", "temp_roles", "quarantines", "open_tickets", "autopublish", "auto_threads"] as const;
type Managed = (typeof MANAGED)[number];
const MAX_ROWS = 50;
/** one more than fits says whether there is more; a few extra make up for rows in channels the asker can't open */
const FETCH = 200;

/** the kinds that are counted or listed whole, not FETCH rows at a time */
const WHOLE_LISTS: ReadonlySet<Managed> = new Set(["reminders", "autopublish", "auto_threads"]);

const MANAGED_WORDS: Record<Managed, [string, string]> = {
  feeds: ["feed", "feeds"],
  tags: ["tag", "tags"],
  auto_responses: ["auto-response", "auto-responses"],
  scheduled_posts: ["scheduled post", "scheduled posts"],
  stickies: ["sticky note", "sticky notes"],
  giveaways: ["running giveaway", "running giveaways"],
  reminders: ["member with reminders", "members with reminders"],
  temp_roles: ["temporary role", "temporary roles"],
  quarantines: ["quarantined member", "quarantined members"],
  open_tickets: ["open ticket", "open tickets"],
  autopublish: ["auto-publish channel", "auto-publish channels"],
  auto_threads: ["auto-thread channel", "auto-thread channels"],
};

type Item = { row: JsonObject; channelId?: string; text?: string; people?: Array<string | null> };

async function managedItems(ctx: ToolContext, kind: Managed): Promise<Item[]> {
  const db = ctx.client.db;
  const guildId = ctx.guild.id;
  const who = (id: string | null) => (id && SNOWFLAKE.test(id) ? `<@${id}>` : undefined);
  switch (kind) {
    case "feeds":
      return ofGuild(ctx, await db.select().from(feedSubscriptions).where(eq(feedSubscriptions.guildId, guildId)).orderBy(asc(feedSubscriptions.id)).limit(FETCH)).map((row) => ({
        channelId: row.channelId,
        row: lean({ id: row.id, kind: row.kind, paused: row.paused || undefined, liveNow: row.live || undefined, pings: row.pingRoleId ? `<@&${row.pingRoleId}>` : undefined, by: who(row.createdBy) }),
        text: `feed ${row.id}: ${flat(row.label, 80)} (${flat(row.source, 120)})${row.template ? `; message: ${flat(row.template, 200)}` : ""}`,
        people: [row.createdBy],
      }));
    case "tags":
      return ofGuild(ctx, await db.select().from(customTags).where(eq(customTags.guildId, guildId)).orderBy(asc(customTags.name)).limit(FETCH)).map((row, i) => ({
        row: lean({ n: i + 1, by: who(row.authorId) }),
        text: `tag ${i + 1} is called ${quoted(flat(row.name, 60))}: ${flat(row.content, 200)}`,
        people: [row.authorId],
      }));
    case "auto_responses":
      return ofGuild(ctx, await db.select().from(autoResponses).where(eq(autoResponses.guildId, guildId)).orderBy(asc(autoResponses.id)).limit(FETCH)).map((row) => ({
        row: lean({ id: row.id, match: row.match, by: who(row.createdBy) }),
        text: `auto-response ${row.id} on ${quoted(flat(row.trigger, 80))}: ${flat(row.reply, 200)}`,
        people: [row.createdBy],
      }));
    case "scheduled_posts":
      return ofGuild(ctx, await db.select().from(scheduledPosts).where(eq(scheduledPosts.guildId, guildId)).orderBy(asc(scheduledPosts.nextRunAt)).limit(FETCH)).map((row) => ({
        channelId: row.channelId,
        row: lean({ id: row.id, repeats: describeRule(row as unknown as ScheduleRule), next: timeOf(row.nextRunAt), by: who(row.createdBy) }),
        text: `scheduled post ${row.id}: ${flat(row.content, 300)}`,
        people: [row.createdBy],
      }));
    case "stickies":
      return ofGuild(ctx, await db.select().from(stickyMessages).where(eq(stickyMessages.guildId, guildId)).limit(FETCH)).map((row) => ({
        channelId: row.channelId,
        row: lean({ since: timeOf(row.createdAt), by: who(row.createdBy) }),
        text: `sticky note in <#${row.channelId}>: ${flat(row.content, 300)}`,
        people: [row.createdBy],
      }));
    case "giveaways":
      return ofGuild(ctx, await db.select().from(giveaways).where(and(eq(giveaways.guildId, guildId), eq(giveaways.ended, false))).orderBy(asc(giveaways.endsAt)).limit(FETCH))
        .filter((row) => !row.ended)
        .map((row) => ({
          channelId: row.channelId,
          row: lean({ id: row.id, messageId: row.messageId, ends: timeOf(row.endsAt), winners: row.winnerCount, entries: row.entries.length, needsRole: row.requiredRoleId ? `<@&${row.requiredRoleId}>` : undefined, host: who(row.hostId) }),
          text: `giveaway ${row.id} prize: ${flat(row.prize, 200)}`,
          people: [row.hostId],
        }));
    case "reminders": {
      // members' own reminders are theirs: staff see how many each has, never the text, the time or the place
      const perMember = new Map<string, number>();
      for (const row of ofGuild(ctx, await db.select({ guildId: reminders.guildId, userId: reminders.userId }).from(reminders).where(eq(reminders.guildId, guildId)))) perMember.set(row.userId, (perMember.get(row.userId) ?? 0) + 1);
      return [...perMember].sort((a, b) => b[1] - a[1]).map(([id, n]) => ({ row: { who: `<@${id}>`, reminders: n }, people: [id] }));
    }
    case "temp_roles":
      return ofGuild(ctx, await db.select().from(tempRoles).where(eq(tempRoles.guildId, guildId)).orderBy(asc(tempRoles.expiresAt)).limit(FETCH)).map((row) => ({
        row: lean({ id: row.id, who: `<@${row.userId}>`, role: `<@&${row.roleId}>`, until: timeOf(row.expiresAt), by: who(row.grantedBy) }),
        text: row.reason ? `temporary role ${row.id} reason: ${flat(row.reason, 200)}` : undefined,
        people: [row.userId, row.grantedBy],
      }));
    case "quarantines":
      return ofGuild(ctx, await db.select().from(quarantines).where(eq(quarantines.guildId, guildId)).orderBy(asc(quarantines.createdAt)).limit(FETCH)).map((row) => ({
        row: lean({ id: row.id, who: `<@${row.userId}>`, since: timeOf(row.createdAt), until: timeOf(row.until), case: row.caseNumber, rolesKept: row.roleIds.length }),
        people: [row.userId],
      }));
    case "open_tickets":
      return ofGuild(ctx, await db.select().from(tickets).where(and(eq(tickets.guildId, guildId), eq(tickets.open, true))).orderBy(asc(tickets.createdAt)).limit(FETCH))
        .filter((row) => row.open)
        // whose it is and what it says is for admins only, also when its channel is gone
        .map((row) => (row.audience === "admins" && !hasMinRank(ctx.rank, "admin") ? { channelId: row.channelId, row: lean({ id: row.id, opened: timeOf(row.createdAt) }) } : {
          channelId: row.channelId,
          row: lean({ id: row.id, openedBy: `<@${row.openerId}>`, claimedBy: who(row.claimedBy), opened: timeOf(row.createdAt) }),
          text: row.topic || row.reason ? `ticket ${row.id}: ${[row.topic && `topic ${flat(row.topic, 60)}`, row.reason && flat(row.reason, 300)].filter(Boolean).join(" - ")}` : undefined,
          people: [row.openerId, row.claimedBy],
        }));
    case "autopublish":
      return ctx.settings.features.autoPublishChannelIds.map((channelId) => ({ channelId, row: {} }));
    case "auto_threads":
      return ctx.settings.features.autoThreadChannelIds.map((channelId) => ({ channelId, row: {} }));
  }
}

const listManaged = readTool<{ kind: Managed }>({
  name: "list_managed",
  group: "lookup",
  description:
    "List things ZARU manages here, with the ids other tools need: feeds, tags, auto-responses, scheduled posts, sticky notes, giveaways, reminders, temporary roles, quarantines, open tickets, auto-publish and auto-thread channels.",
  inputSchema: toolSchema({ kind: p.str("What to list (reminders = only how many each member has)", MANAGED) }),
  input: z.object({ kind: lowerEnum(MANAGED) }).strict(),
  modes: STAFF_ONLY,
  minRank: "mod",
  askerPerms: [],
  botPerms: [],
  commands: commandFamily("zaru"),
  async run(input, ctx) {
    const items = await managedItems(ctx, input.kind);
    const places = new Places(ctx);
    const names = new NameLines(await placeNames(ctx));
    const find = placeFinder(ctx);
    const rows: JsonObject[] = [];
    const texts: string[] = [];
    const people = new Set<string | null>();
    let total = 0;
    let notShown = 0;
    for (const item of items) {
      const channel = item.channelId ? await find(item.channelId) : null;
      // a hidden channel's row is left out; one whose channel is gone is listed, because it is worth cleaning up
      if (item.channelId && !channel && ctx.guild.channels.cache.has(item.channelId)) {
        notShown++;
        continue;
      }
      total++;
      if (rows.length >= MAX_ROWS) continue;
      if (channel) places.add(channel);
      const free = !!item.text && !!channel && (await aiStaysOut(channel));
      rows.push({ ...item.row, ...(free ? { text: NOT_READ_THERE } : {}), ...(item.channelId ? { channel: channel ? { id: channel.id, ...nameField(names, channel) } : { gone: true } } : {}) });
      if (item.text && !free) texts.push(item.text);
      for (const id of item.people ?? []) people.add(id);
    }
    const [one, many] = MANAGED_WORDS[input.kind];
    // a full page of rows: there may be more that were not read
    const atLeast = !WHOLE_LISTS.has(input.kind) && items.length >= FETCH;
    const untrusted: UntrustedText[] = [...blocksOf("other", texts), ...names.blocks(), ...peopleBlock(ctx, cachedMembers(ctx, people))];
    return found({
      summary: `${atLeast ? "at least " : ""}${count(total, one, many)} here${total > rows.length ? `; the first ${rows.length} are listed` : ""}.${notShown ? ` ${notShown} more are in channels the asker can't open.` : ""}`,
      data: { kind: input.kind, items: rows, more: total - rows.length, ...(atLeast ? { atLeast } : {}), ...(notShown ? { notShown } : {}) },
      untrusted,
      places,
    });
  },
});

export const SETTINGS_READS: readonly AnyAgentTool[] = [getSettings, listManaged];
