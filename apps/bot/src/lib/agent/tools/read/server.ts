// Server lookups (design.md §2.1): server_overview, server_stats, list_events, list_server_items and staff_list.
// Places the asker can't open are left out before anything is said, and whatever members or guests named is untrusted.
import {
  AutoModerationActionType,
  AutoModerationRuleTriggerType,
  GuildExplicitContentFilter,
  GuildPremiumTier,
  GuildScheduledEventStatus,
  GuildVerificationLevel,
  PermissionFlagsBits,
  WebhookType,
  type GuildMember,
} from "discord.js";
import { and, desc, eq, gte, inArray, max } from "drizzle-orm";
import { z } from "zod";
import { giveaways, lotteries, memberDailyMessages, quarantineConfig, scheduledPosts } from "@knox/db";
import { KNOX_RANKS, MODULE_IDS, hasMinRank, type KnoxRank } from "@knox/shared";
import { eventLink } from "../../../event-reminders.js";
import { describeRule, type ScheduleRule } from "../../../schedule.js";
import { dayKeyAgo, statsSummary } from "../../../stats.js";
import { fetchAllMembers } from "../../batch.js";
import { ToolRefusal } from "../../errors.js";
import { contextConfig, missingPermsLine, requireNotTimedOut } from "../../gate.js";
import { resolveKnoxRank } from "../../../../permissions/resolve.js";
import type { PermissionRoleRow } from "../../../../types.js";
import { aiStaysOut } from "../../reach.js";
import { lowerEnum, p, readTool, toolSchema } from "../../registry.js";
import type { AnyAgentTool, JsonObject, PermissionKey, ToolContext, ToolOutcome, UntrustedText } from "../../types.js";
import {
  BOTH_MODES,
  NOT_READ_THERE,
  NameLines,
  Places,
  blocksOf,
  cachedMembers,
  count,
  discordRead,
  flat,
  found,
  iso,
  lean,
  nameField,
  nameLabel,
  ofGuild,
  optional,
  peopleBlock,
  placeFinder,
  placeNames,
  staffHint,
  staffTurn,
  stamp,
  userLine,
  timeOf,
} from "./common.js";

const P = PermissionFlagsBits;

// ───────────────────────────────────────────────────────────── server_overview

const VERIFICATION: Record<GuildVerificationLevel, string> = {
  [GuildVerificationLevel.None]: "none",
  [GuildVerificationLevel.Low]: "low (verified email)",
  [GuildVerificationLevel.Medium]: "medium (Discord account older than 5 minutes)",
  [GuildVerificationLevel.High]: "high (member here for 10 minutes)",
  [GuildVerificationLevel.VeryHigh]: "highest (verified phone)",
};
const FILTER: Record<GuildExplicitContentFilter, string> = {
  [GuildExplicitContentFilter.Disabled]: "off",
  [GuildExplicitContentFilter.MembersWithoutRoles]: "members without roles",
  [GuildExplicitContentFilter.AllMembers]: "everyone",
};
const TIER: Record<GuildPremiumTier, number> = { [GuildPremiumTier.None]: 0, [GuildPremiumTier.Tier1]: 1, [GuildPremiumTier.Tier2]: 2, [GuildPremiumTier.Tier3]: 3 };
const MAX_FEATURES = 30;

const serverOverview = readTool<Record<string, never>>({
  name: "server_overview",
  group: "lookup",
  description:
    "Facts about this server as a whole: name, owner, member count, boosts and tier, creation date, verification level, rules and system channels, and which ZARU modules are on. Use it for questions about the server itself. It does not list channels, roles or members: use list_channels, list_roles or member_info for those.",
  inputSchema: toolSchema({}),
  input: z.object({}).strict(),
  modes: BOTH_MODES,
  minRank: "member",
  askerPerms: [],
  botPerms: [],
  async run(_input, ctx) {
    const { guild, settings } = ctx;
    const places = new Places(ctx);
    const find = placeFinder(ctx);
    const lines = new NameLines(await placeNames(ctx));
    const spot = async (id: string | null | undefined): Promise<JsonObject | undefined> => {
      const channel = await find(id);
      if (!channel) return undefined;
      places.add(channel);
      return { id: channel.id, ...nameField(lines, channel) };
    };
    const modules = Object.fromEntries(MODULE_IDS.map((id) => [id, settings.moduleFlags[id]]));
    const data = lean({
      name: nameLabel(guild.name),
      description: guild.description ? flat(guild.description, 200) : undefined,
      owner: `<@${guild.ownerId}>`,
      members: guild.memberCount,
      boosts: guild.premiumSubscriptionCount ?? 0,
      boostTier: TIER[guild.premiumTier] ?? 0,
      created: timeOf(guild.createdTimestamp),
      verification: VERIFICATION[guild.verificationLevel],
      rulesChannel: await spot(settings.features.rulesChannelId ?? guild.rulesChannelId),
      systemChannel: await spot(guild.systemChannelId),
      modules,
      commandPrefix: settings.features.commandPrefix,
      settingsMayBeStale: ctx.degraded || undefined,
    });
    if (staffTurn(ctx)) {
      Object.assign(
        data,
        lean({
          vanityCode: guild.vanityURLCode ?? undefined,
          features: guild.features.slice(0, MAX_FEATURES),
          explicitFilter: FILTER[guild.explicitContentFilter],
          afkChannel: await spot(guild.afkChannelId),
          roles: guild.roles.cache.size - 1,
        }),
      );
    }
    return found({
      summary: `This server has ${count(guild.memberCount, "member")}, is owned by <@${guild.ownerId}> and was made ${stamp(guild.createdTimestamp)}.`,
      data,
      untrusted: [...lines.blocks(), ...peopleBlock(ctx, cachedMembers(ctx, [guild.ownerId]))],
      places,
      open: true,
    });
  },
});

// ───────────────────────────────────────────────────────────── server_stats

const serverStats = readTool<{ days: number }>({
  name: "server_stats",
  group: "lookup",
  description:
    "Server activity for the last N days from ZARU's counters: messages, joins, leaves, voice minutes, and the most active members and channels. Members only see channels they can open.",
  inputSchema: toolSchema({ days: p.int("How many days back, today included (1-90)") }),
  input: z.object({ days: z.number().int().min(1).max(90) }).strict(),
  modes: BOTH_MODES,
  minRank: "member",
  askerPerms: [],
  botPerms: [],
  async run(input, ctx) {
    const stats = await statsSummary(ctx.client, ctx.guild.id, input.days);
    const places = new Places(ctx);
    const lines = new NameLines(await placeNames(ctx));
    const find = placeFinder(ctx);
    const channels: JsonObject[] = [];
    for (const row of stats.topChannels) {
      // counters outlive channels: only one that still exists and that the asker can open is named
      const open = ctx.guild.channels.cache.has(row.channelId) ? await find(row.channelId) : null;
      if (!open) continue;
      places.add(open);
      channels.push({ id: open.id, ...nameField(lines, open), messages: row.messages });
    }
    return found({
      summary: `In the last ${count(input.days, "day")}: ${count(stats.messages, "message")}, ${count(stats.joins, "join")}, ${count(stats.leaves, "leave")} and ${count(stats.voiceMinutes, "voice minute")}. Counted by ZARU since it joined; days are UTC days.`,
      data: {
        days: input.days,
        messages: stats.messages,
        joins: stats.joins,
        leaves: stats.leaves,
        voiceMinutes: stats.voiceMinutes,
        mostActiveMembers: stats.topMembers.map((row) => ({ who: `<@${row.userId}>`, messages: row.messages })),
        busyChannelsTheAskerCanOpen: channels,
      },
      untrusted: [...lines.blocks(), ...peopleBlock(ctx, cachedMembers(ctx, stats.topMembers.map((row) => row.userId)))],
      places,
      open: places.allPublic(),
    });
  },
});

// ───────────────────────────────────────────────────────────── list_events

const MAX_EVENTS = 25;
const MAX_ENDED_GIVEAWAYS = 10;
const EVENT_STATUS: Record<number, string> = {
  [GuildScheduledEventStatus.Scheduled]: "coming up",
  [GuildScheduledEventStatus.Active]: "happening now",
  [GuildScheduledEventStatus.Completed]: "over",
  [GuildScheduledEventStatus.Canceled]: "cancelled",
};

const listEvents = readTool<{ include_past: boolean }>({
  name: "list_events",
  group: "lookup",
  description:
    "What's coming up here: Discord scheduled events (time, place, how many are interested), active giveaways and the lottery; staff also see ZARU's scheduled posts. Regular events are often written down only in the server's knowledge: call server_faq in the same step. Times are Discord timestamps that show in each reader's own time zone.",
  inputSchema: toolSchema({ include_past: p.bool("true = also events and giveaways that are over, as far as they are still known") }),
  input: z.object({ include_past: z.boolean() }).strict(),
  modes: BOTH_MODES,
  minRank: "member",
  askerPerms: [],
  botPerms: [],
  async run(input, ctx) {
    const db = ctx.client.db;
    const guildId = ctx.guild.id;
    const staff = staffTurn(ctx);
    const [scheduled, gifts, lottery, posts, names] = await Promise.all([
      discordRead(ctx, "the scheduled events", () => ctx.guild.scheduledEvents.fetch({ withUserCount: true })).catch((err: unknown) => {
        if (err instanceof ToolRefusal) return null;
        throw err;
      }),
      // null = couldn't be read, which the answer says: "no giveaways" would be a guess
      optional(ctx, "giveaways", db.select().from(giveaways).where(eq(giveaways.guildId, guildId)).orderBy(desc(giveaways.endsAt)).limit(100), null),
      optional(ctx, "the lottery", db.select().from(lotteries).where(eq(lotteries.guildId, guildId)), null),
      staff ? optional(ctx, "scheduled posts", db.select().from(scheduledPosts).where(eq(scheduledPosts.guildId, guildId)).orderBy(scheduledPosts.nextRunAt).limit(50), null) : Promise.resolve([]),
      placeNames(ctx),
    ]);
    const places = new Places(ctx);
    const lines = new NameLines(names);
    const find = placeFinder(ctx);
    const texts: string[] = [];
    const people = new Set<string>();

    const events: JsonObject[] = [];
    const dated = [...(scheduled?.values() ?? [])].sort((a, b) => (a.scheduledStartTimestamp ?? 0) - (b.scheduledStartTimestamp ?? 0));
    for (const event of dated) {
      if (events.length >= MAX_EVENTS) break;
      const over = event.status === GuildScheduledEventStatus.Completed || event.status === GuildScheduledEventStatus.Canceled;
      if (over && !input.include_past) continue;
      // like Discord itself: an event in a channel you can't open doesn't exist for you
      const channel = event.channelId ? await find(event.channelId) : null;
      if (event.channelId && !channel) continue;
      if (channel) places.add(channel);
      if (event.creatorId) people.add(event.creatorId);
      const free = !!channel && (await aiStaysOut(channel));
      if (!free) texts.push(`event ${event.id}: ${flat(event.name, 100)}${event.description ? ` - ${flat(event.description, 300)}` : ""}${event.entityMetadata?.location ? ` (place: ${flat(event.entityMetadata.location, 100)})` : ""}`);
      events.push(
        lean({
          id: event.id,
          status: EVENT_STATUS[event.status],
          text: free ? NOT_READ_THERE : undefined,
          starts: event.scheduledStartTimestamp ? stamp(event.scheduledStartTimestamp) : undefined,
          startsIso: iso(event.scheduledStartTimestamp),
          ends: event.scheduledEndTimestamp ? stamp(event.scheduledEndTimestamp) : undefined,
          channel: channel ? { id: channel.id, ...nameField(lines, channel) } : undefined,
          elsewhere: event.channelId ? undefined : true,
          interested: event.userCount ?? undefined,
          by: event.creatorId ? `<@${event.creatorId}>` : undefined,
          repeats: event.recurrenceRule ? true : undefined,
          link: eventLink(guildId, event.id),
        }),
      );
    }

    const gifted: JsonObject[] = [];
    const giftRows = ofGuild(ctx, gifts ?? []);
    const running = giftRows.filter((row) => !row.ended).sort((a, b) => a.endsAt.getTime() - b.endsAt.getTime());
    const ended = input.include_past ? giftRows.filter((row) => row.ended).sort((a, b) => b.endsAt.getTime() - a.endsAt.getTime()).slice(0, MAX_ENDED_GIVEAWAYS) : [];
    for (const row of [...running.slice(0, MAX_EVENTS), ...ended]) {
      const channel = await find(row.channelId);
      if (!channel) continue;
      places.add(channel);
      const free = await aiStaysOut(channel);
      if (!free) texts.push(`giveaway ${row.id} prize: ${flat(row.prize, 200)}`);
      people.add(row.hostId);
      gifted.push(
        lean({
          id: row.id,
          text: free ? NOT_READ_THERE : undefined,
          over: row.ended || undefined,
          ends: stamp(row.endsAt),
          channel: { id: channel.id, ...nameField(lines, channel) },
          messageId: row.messageId,
          winners: row.winnerCount,
          entries: row.entries.length,
          host: `<@${row.hostId}>`,
          needsRole: row.requiredRoleId ? `<@&${row.requiredRoleId}>` : undefined,
        }),
      );
    }

    const pot = ofGuild(ctx, lottery ?? [])[0];
    const drawnIn = pot?.channelId ? await find(pot.channelId) : null;
    if (drawnIn) places.add(drawnIn);
    const draw = pot
      ? lean({ pot: pot.pot, ticketPrice: pot.ticketPrice, currency: flat(ctx.settings.features.currencyName, 30), draw: stamp(pot.drawAt), everyHours: pot.intervalHours, channel: drawnIn ? { id: drawnIn.id, ...nameField(lines, drawnIn) } : undefined })
      : null;

    const planned: JsonObject[] = [];
    for (const row of ofGuild(ctx, posts ?? []).sort((a, b) => a.nextRunAt.getTime() - b.nextRunAt.getTime()).slice(0, MAX_EVENTS)) {
      const channel = await find(row.channelId);
      if (!channel) continue;
      places.add(channel);
      const free = await aiStaysOut(channel);
      if (!free) texts.push(`scheduled post ${row.id}: ${flat(row.content, 300)}`);
      planned.push(lean({ id: row.id, text: free ? NOT_READ_THERE : undefined, channel: { id: channel.id, ...nameField(lines, channel) }, repeats: describeRule(row as unknown as ScheduleRule), next: stamp(row.nextRunAt), by: `<@${row.createdBy}>` }));
      people.add(row.createdBy);
    }

    const upcoming = events.filter((event) => event.status === EVENT_STATUS[GuildScheduledEventStatus.Scheduled] || event.status === EVENT_STATUS[GuildScheduledEventStatus.Active]).length;
    const live = gifted.filter((row) => !row.over).length;
    const known = [
      ...(scheduled ? [`${count(upcoming, "event")} coming up or happening`] : []),
      ...(gifts ? [count(live, "active giveaway")] : []),
      ...(draw ? ["a lottery"] : []),
      ...(staff && posts ? [`${count(planned.length, "scheduled post")} (staff only)`] : []),
    ];
    const unread = [...(scheduled ? [] : ["Discord's events"]), ...(gifts ? [] : ["the giveaways"]), ...(lottery ? [] : ["the lottery"]), ...(posts ? [] : ["the scheduled posts"])];
    return found({
      summary: `${unread.length ? `I couldn't read ${unread.join(", ")} right now, so there may be some. ` : ""}${known.length ? `${known.join(", ")}. ` : ""}${events.length ? "" : "Regular events may be written down only in server_faq. "}Copy the timestamps as they are.`,
      data: {
        events,
        giveaways: gifted,
        lottery: draw,
        ...(staff ? { scheduledPosts: planned } : {}),
        ...(scheduled ? {} : { eventsUnavailable: true }),
        ...(gifts ? {} : { giveawaysUnavailable: true }),
        ...(lottery ? {} : { lotteryUnavailable: true }),
        ...(posts ? {} : { scheduledPostsUnavailable: true }),
      },
      untrusted: [...blocksOf("other", texts), ...lines.blocks(), ...peopleBlock(ctx, cachedMembers(ctx, people))],
      places,
      open: places.allPublic(),
      staffOnly: planned.length > 0,
    });
  },
});

// ───────────────────────────────────────────────────────────── list_server_items

const ITEM_KINDS = ["invites", "webhooks", "automod_rules", "bans", "emojis", "stickers"] as const;
type ItemKind = (typeof ITEM_KINDS)[number];
type ItemsInput = { kind: ItemKind; query: string };
const ITEM_PERM: Record<Exclude<ItemKind, "emojis" | "stickers">, PermissionKey> = {
  invites: "ManageGuild",
  automod_rules: "ManageGuild",
  webhooks: "ManageWebhooks",
  bans: "BanMembers",
};
const MAX_ITEMS = 60;
const BAN_PAGE = 1_000;
const BAN_PAGES = 10;

/** members get emojis and stickers; the rest needs a staff turn and the permission Discord itself asks for */
function requireKind(kind: ItemKind, ctx: ToolContext): void {
  if (kind === "emojis" || kind === "stickers") return;
  if (!staffTurn(ctx) || !hasMinRank(ctx.rank, "mod")) throw new ToolRefusal("rank", `Only staff can list that; anyone may list the emojis and stickers.${staffHint(ctx)}`);
  requireNotTimedOut(ctx);
  const key = ITEM_PERM[kind];
  if (ctx.member.id !== ctx.guild.ownerId && !ctx.member.permissions.has(P[key])) throw new ToolRefusal("asker_permission", missingPermsLine("asker", [key], "server"));
  if (!ctx.me.permissions.has(P[key])) throw new ToolRefusal("bot_permission", missingPermsLine("bot", [key], "server"));
}

type Listed = { rows: JsonObject[]; texts: string[]; total: number; notShown: number; people: string[]; source: UntrustedText["source"]; partial?: boolean };

function matches(query: string, ...values: Array<string | null | undefined>): boolean {
  return !query || values.some((value) => value && flat(value, 200).toLowerCase().includes(query));
}

async function itemsOf(kind: ItemKind, query: string, ctx: ToolContext, places: Places, lines: NameLines): Promise<Listed> {
  const { guild } = ctx;
  const find = placeFinder(ctx);
  const out: Listed = { rows: [], texts: [], total: 0, notShown: 0, people: [], source: "names" };
  /** counts it, and lists it while there is room */
  const push = (row: JsonObject, text?: string) => {
    out.total++;
    if (out.rows.length >= MAX_ITEMS) return;
    out.rows.push(row);
    if (text) out.texts.push(text);
  };
  if (kind === "emojis") {
    for (const emoji of guild.emojis.cache.values()) {
      if (matches(query, emoji.name, emoji.id)) push(lean({ id: emoji.id, animated: emoji.animated || undefined, usable: emoji.available === false ? false : undefined }), `emoji ${emoji.id} = ${flat(emoji.name, 40)}`);
    }
  } else if (kind === "stickers") {
    for (const sticker of guild.stickers.cache.values()) {
      if (matches(query, sticker.name, sticker.id, sticker.tags)) push({ id: sticker.id }, `sticker ${sticker.id} = ${flat(sticker.name, 40)}${sticker.description ? ` - ${flat(sticker.description, 100)}` : ""}`);
    }
  } else if (kind === "invites") {
    const invites = await discordRead(ctx, "the invites", () => guild.invites.fetch());
    for (const invite of [...invites.values()].sort((a, b) => (b.uses ?? 0) - (a.uses ?? 0))) {
      const channel = await find(invite.channelId);
      if (!channel) {
        out.notShown++;
        continue;
      }
      if (!matches(query, invite.code, invite.inviterId, channel.id)) continue;
      if (out.rows.length < MAX_ITEMS) {
        places.add(channel);
        if (invite.inviterId) out.people.push(invite.inviterId);
      }
      push(
        lean({
          code: invite.code,
          channel: { id: channel.id, ...nameField(lines, channel) },
          by: invite.inviterId ? `<@${invite.inviterId}>` : undefined,
          uses: invite.uses ?? 0,
          maxUses: invite.maxUses || undefined,
          created: timeOf(invite.createdTimestamp),
          expires: invite.maxAge === 0 ? "never" : timeOf(invite.expiresTimestamp),
          temporaryMembership: invite.temporary || undefined,
        }),
      );
    }
  } else if (kind === "webhooks") {
    const hooks = await discordRead(ctx, "the webhooks", () => guild.fetchWebhooks());
    const types: Record<number, string> = { [WebhookType.Incoming]: "incoming", [WebhookType.ChannelFollower]: "follows another server's channel", [WebhookType.Application]: "an app's own" };
    for (const hook of hooks.values()) {
      const channel = await find(hook.channelId);
      if (!channel) {
        out.notShown++;
        continue;
      }
      if (!matches(query, hook.name, hook.id, channel.id)) continue;
      const maker = hook.owner?.id;
      if (out.rows.length < MAX_ITEMS) {
        places.add(channel);
        if (maker) out.people.push(maker);
      }
      // picked field by field: a webhook's token and address let anyone post as it, so they never leave this loop
      push(
        lean({ id: hook.id, channel: { id: channel.id, ...nameField(lines, channel) }, type: types[hook.type], by: maker ? `<@${maker}>` : undefined, created: timeOf(hook.createdTimestamp) }),
        `webhook ${hook.id} = ${flat(hook.name, 80)}`,
      );
    }
  } else if (kind === "automod_rules") {
    out.source = "other";
    const rules = await discordRead(ctx, "the AutoMod rules", () => guild.autoModerationRules.fetch());
    for (const rule of rules.values()) {
      if (!matches(query, rule.name, rule.id)) continue;
      const exempt: string[] = [];
      for (const id of rule.exemptChannels.keys()) {
        const channel = await find(id);
        if (!channel) continue;
        places.add(channel);
        exempt.push(`<#${channel.id}>`);
      }
      const actions: string[] = [];
      for (const action of rule.actions) {
        if (action.type === AutoModerationActionType.BlockMessage) actions.push("block the message");
        else if (action.type === AutoModerationActionType.Timeout) actions.push(`time out for ${action.metadata.durationSeconds ?? 0} s`);
        else if (action.type === AutoModerationActionType.SendAlertMessage) {
          const alert = await find(action.metadata.channelId);
          if (alert) places.add(alert);
          actions.push(alert ? `alert in <#${alert.id}>` : "alert staff");
        } else actions.push("stop the member from interacting");
      }
      if (rule.creatorId) out.people.push(rule.creatorId);
      const words = [...rule.triggerMetadata.keywordFilter, ...rule.triggerMetadata.regexPatterns];
      push(
        lean({
          id: rule.id,
          on: rule.enabled,
          watchesFor: AutoModerationRuleTriggerType[rule.triggerType],
          words: words.length || undefined,
          mentionLimit: rule.triggerMetadata.mentionTotalLimit ?? undefined,
          then: actions,
          exemptRoles: [...rule.exemptRoles.keys()].map((id) => `<@&${id}>`),
          exemptChannels: exempt,
          by: rule.creatorId ? `<@${rule.creatorId}>` : undefined,
        }),
        `rule ${rule.id} = ${flat(rule.name, 100)}${words.length ? `; words: ${flat(words.slice(0, 20).join(", "), 400)}${words.length > 20 ? ` and ${words.length - 20} more` : ""}` : ""}`,
      );
    }
  } else {
    out.source = "ban_reason";
    // Discord gives them by user id, so the newest accounts are on the last page
    let after: string | undefined;
    out.partial = true;
    for (let page = 0; page < BAN_PAGES && out.partial; page++) {
      const bans = await discordRead(ctx, "the bans", () => guild.bans.fetch({ limit: BAN_PAGE, cache: false, ...(after ? { after } : {}) }));
      for (const ban of bans.values()) {
        if (matches(query, ban.user.id, ban.user.username, ban.user.globalName)) push({ who: `<@${ban.user.id}>` }, `${userLine(ban.user)}: ${ban.reason ? flat(ban.reason, 200) : "(no reason given)"}`);
      }
      out.partial = bans.size === BAN_PAGE;
      after = [...bans.keys()].sort((a, b) => (BigInt(a) < BigInt(b) ? -1 : 1)).at(-1);
    }
  }
  return out;
}

const ITEM_WORDS: Record<ItemKind, [string, string]> = {
  invites: ["invite", "invites"],
  webhooks: ["webhook", "webhooks"],
  automod_rules: ["AutoMod rule", "AutoMod rules"],
  bans: ["ban", "bans"],
  emojis: ["emoji", "emojis"],
  stickers: ["sticker", "stickers"],
};

const itemsBase = readTool<ItemsInput>({
  name: "list_server_items",
  group: "lookup",
  description:
    "List server items: invites (uses and creator), webhooks, AutoMod rules, bans (with reasons), emojis or stickers. Members may only list emojis and stickers; the other kinds need staff rank plus the matching Discord permission (Manage Server for invites and AutoMod, Manage Webhooks, Ban Members).",
  inputSchema: toolSchema({ kind: p.str("What to list", ITEM_KINDS), query: p.str('"" = all; else part of a name, a code or an id') }),
  input: z.object({ kind: lowerEnum(ITEM_KINDS), query: z.string().max(100) }).strict(),
  modes: BOTH_MODES,
  minRank: "member",
  askerPerms: [],
  botPerms: [],
  async run(input, ctx): Promise<ToolOutcome> {
    requireKind(input.kind, ctx);
    const places = new Places(ctx);
    const lines = new NameLines(await placeNames(ctx));
    // a mention, an invite link, "@name" and ":emoji:" are how people write what is looked for
    const query = flat(input.query, 100)
      .toLowerCase()
      .replace(/^<(?:@!?|#|a?:\w+:)(\d+)>$/, "$1")
      .replace(/^(?:https?:\/\/)?(?:www\.)?(?:discord\.gg|discord(?:app)?\.com\/invite)\//, "")
      .replace(/^[@#]/, "")
      .replace(/^:(\w+):$/, "$1");
    const listed = await itemsOf(input.kind, query, ctx, places, lines);
    const [one, many] = ITEM_WORDS[input.kind];
    const more = listed.total - listed.rows.length;
    const open = input.kind === "emojis" || input.kind === "stickers";
    return found({
      summary: `${count(listed.total, one, many)}${query ? " matching that" : " here"}${more > 0 ? `; the first ${listed.rows.length} are listed` : ""}.${listed.partial ? ` Only the first ${BAN_PAGE * BAN_PAGES} bans were looked through.` : ""}${listed.notShown ? ` ${listed.notShown} more belong to channels the asker can't open.` : ""}`,
      data: { kind: input.kind, items: listed.rows, more, ...(listed.partial ? { partial: true } : {}), ...(listed.notShown ? { notShown: listed.notShown } : {}) },
      untrusted: [...blocksOf(listed.source, listed.texts), ...lines.blocks(), ...peopleBlock(ctx, cachedMembers(ctx, listed.people))],
      places,
      open,
      staffOnly: !open,
    });
  },
});

const listServerItems: AnyAgentTool = {
  ...itemsBase,
  async prepare(input: ItemsInput, ctx: ToolContext) {
    requireKind(input.kind, ctx);
    return itemsBase.prepare(input, ctx);
  },
};

// ───────────────────────────────────────────────────────────── staff_list

const HOLDERS_PER_RANK = 20;
const STAFF_RANKS = KNOX_RANKS.filter((rank): rank is "owner" | "admin" | "mod" => rank === "owner" || rank === "admin" || rank === "mod");

/** each person's last day with a message, from ZARU's counters (kept 90 days) */
export async function lastActiveDays(ctx: ToolContext, ids: readonly string[]): Promise<Map<string, string>> {
  if (!ids.length) return new Map();
  const rows = await optional(
    ctx,
    "last active days",
    ctx.client.db
      .select({ userId: memberDailyMessages.userId, day: max(memberDailyMessages.day) })
      .from(memberDailyMessages)
      .where(and(eq(memberDailyMessages.guildId, ctx.guild.id), inArray(memberDailyMessages.userId, [...ids]), gte(memberDailyMessages.day, dayKeyAgo(90))))
      .groupBy(memberDailyMessages.userId),
    [],
  );
  const days = new Map<string, string>();
  for (const row of rows) if (row.day && ids.includes(row.userId) && row.day > (days.get(row.userId) ?? "")) days.set(row.userId, row.day);
  return days;
}

const staffList = readTool<Record<string, never>>({
  name: "staff_list",
  group: "lookup",
  description:
    "Who the staff are (by ZARU rank and role) and how members reach them here; tickets, modmail or an appeal channel exist only if the result names them. Use it when someone needs a human, asks who the mods are, or asks for something only staff can do. Name people as <@id>, not as counts.",
  inputSchema: toolSchema({}),
  input: z.object({}).strict(),
  modes: BOTH_MODES,
  minRank: "member",
  askerPerms: [],
  botPerms: [],
  async run(_input, ctx) {
    const { guild, settings } = ctx;
    const rows = contextConfig(ctx)?.rows ?? [];
    const mapped = rows.filter((row) => (STAFF_RANKS as readonly KnoxRank[]).includes(row.rank) && guild.roles.cache.has(row.roleId));
    // the holders of a role are what the member cache knows: ask for everyone once when it is short
    if (guild.members.cache.size < guild.memberCount) await optional(ctx, "the member list", discordRead(ctx, "the member list", () => fetchAllMembers(guild)), null);
    const byRank = new Map<KnoxRank, GuildMember[]>();
    for (const member of guild.members.cache.values()) {
      if (member.user.bot) continue;
      // the rank people know them by: a co-owner of the AI is no owner to a member who looks for help
      const rank = resolveKnoxRank(member, rows as PermissionRoleRow[], { guessFromNames: false });
      if (!hasMinRank(rank, "mod")) continue;
      byRank.set(rank, [...(byRank.get(rank) ?? []), member]);
    }
    const shown = new Map<KnoxRank, GuildMember[]>();
    for (const rank of STAFF_RANKS) shown.set(rank, (byRank.get(rank) ?? []).sort((a, b) => b.roles.highest.position - a.roles.highest.position || (a.id < b.id ? -1 : 1)).slice(0, HOLDERS_PER_RANK));
    const people = [...shown.values()].flat();
    const active = await lastActiveDays(ctx, people.map((member) => member.id));
    const staff = STAFF_RANKS.map((rank) => {
      const all = byRank.get(rank) ?? [];
      return {
        rank,
        roles: mapped.filter((row) => row.rank === rank).map((row) => ({ id: row.roleId, name: nameLabel(guild.roles.cache.get(row.roleId)!.name) })),
        people: (shown.get(rank) ?? []).map((member) => lean({ who: `<@${member.id}>`, lastActive: active.get(member.id), guildOwner: member.id === guild.ownerId || undefined })),
        more: Math.max(0, all.length - HOLDERS_PER_RANK),
      };
    }).filter((group) => group.people.length || group.roles.length);

    const places = new Places(ctx);
    const find = placeFinder(ctx);
    const community = settings.moduleFlags.community;
    const [config] = ofGuild(ctx, await optional(ctx, "the appeal channel", ctx.client.db.select().from(quarantineConfig).where(eq(quarantineConfig.guildId, guild.id)), []));
    const modmail = community ? await find(settings.features.modmailChannelId) : null;
    const appeal = await find(config?.appealChannelId);
    for (const channel of [modmail, appeal]) if (channel) places.add(channel);
    const hasTickets = community && !!settings.features.ticketCategoryId;
    const hasModmail = community && !!settings.features.modmailChannelId;
    const ways = [
      ...(hasTickets ? [`open a ticket with the button on the ticket panel${staffTurn(ctx) ? "" : " (this answer also carries a [Talk to staff] button that opens one)"}`] : []),
      ...(hasModmail ? ["send ZARU a DM, which reaches the staff as modmail"] : []),
      ...(appeal ? [`appeal a punishment in <#${appeal.id}>`] : []),
    ];
    const total = STAFF_RANKS.reduce((sum, rank) => sum + (byRank.get(rank)?.length ?? 0), 0);
    return found({
      summary: `${count(total, "person", "people")} on staff${mapped.length ? "" : " (no staff roles are mapped in ZARU, so this goes by Discord permissions)"}. Members reach them this way: ${ways.length ? ways.join("; ") : "mention a mod or send one a direct message"}.`,
      data: { staff, humanRoute: { tickets: hasTickets, modmail: hasModmail, modmailChannelId: modmail?.id ?? null, appealChannelId: appeal?.id ?? null } },
      untrusted: peopleBlock(ctx, people),
      places,
      open: true,
    });
  },
});

export const SERVER_READS: readonly AnyAgentTool[] = [serverOverview, serverStats, listEvents, listServerItems, staffList];
