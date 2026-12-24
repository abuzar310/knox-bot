// ZARU's own content features (design.md §2.5): schedule_post, giveaway, sticky_note, tag, auto_response, feed and
// ticket_panel. Each runs the same code as its slash command. What ZARU will post again later never pings @everyone,
// @here or a role when it was set through the AI.
import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { autoResponses, customTags, feedSubscriptions, giveaways, scheduledPosts, type FeedKind } from "@knox/db";
import { blueskyActorFrom } from "../../../feeds/bluesky.js";
import { kickSlugFrom } from "../../../feeds/kick.js";
import { twitchLoginFrom } from "../../../feeds/twitch.js";
import { isSafePublicUrl } from "../../../safe-url.js";
import { REPEATS, describeRule, nextRun, type Repeat, type ScheduleRule } from "../../../schedule.js";
import { plainName } from "../../../server-brain.js";
import { KIND_LABEL, MAX_FEEDS } from "../../../../modules/alerts/commands/feed.js";
import { entriesWithout, finishGiveaway, pickWinners, shownPrize, MAX_PRIZE_LENGTH } from "../../../../modules/community/lib/giveaway-finish.js";
import { MATCHES, MAX_RESPONSES, normalizeTrigger, reloadGuildAutoResponses, type MatchKind } from "../../../../modules/community/lib/auto-responses.js";
import { renderScheduled } from "../../../../modules/community/lib/scheduled-posts.js";
import { knoxEmbed } from "../../../../interactions/embed.js";
import { ToolRefusal } from "../../errors.js";
import { canPingRole, checkPostText, commandFamily } from "../../gate.js";
import { stepEffect } from "../../policy.js";
import { lowerEnum, p, toolSchema } from "../../registry.js";
import { resolveRole } from "../../resolve.js";
import { cut, label, quoted } from "../../sanitize.js";
import type { AgentTool, JsonObject, JsonValue, Prepared, ToolContext, ToolOutcome } from "../../types.js";
import {
  P,
  RESTORES,
  boundTextChannel,
  checkStoredText,
  createdIdOf,
  driftSince,
  legacy,
  linkTo,
  moduleOffWarning,
  parseWhen,
  placeTarget,
  plural,
  postUndo,
  preparePostUndo,
  readUndo,
  requireLatest,
  requireSeenId,
  rowTarget,
  runPostUndo,
  shortHash,
  stamp,
  textPlace,
  warned,
} from "./shared.js";

const channelProp = (what: string) => p.str(`${what}: a mention, id or exact name, or here for this channel`);

// ───────────────────────────────────────────────────────────── schedule_post

/** as /schedule: this many repeating posts per server, this much text */
const MAX_SCHEDULED = 10;
const MAX_SCHEDULED_TEXT = 1_800;
const YEAR_MS = 365 * 86_400_000;

type SchedulePostInput = { action: "create" | "remove"; channel: string; text: string; repeat: Repeat; first_at: string; id: number };
type SavedPost = { channelId: string; content: string; repeat: Repeat; atUtc: string | null; weekday: number | null; nextRunAt: string; createdBy: string };
type SchedulePostPlan = { action: "create"; channelId: string; text: string; repeat: Repeat; firstAt: string | null; startAt: string } | { action: "remove"; id: number; saved: SavedPost };

const savedPost = z
  .object({ channelId: z.string(), content: z.string().max(4_000), repeat: z.enum(REPEATS), atUtc: z.string().nullable(), weekday: z.number().int().nullable(), nextRunAt: z.string(), createdBy: z.string() })
  .strict();
const scheduleUndo = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("remove"), id: z.number().int(), content: z.string() }).strict(),
  z.object({ kind: z.literal("restore"), saved: savedPost }).strict(),
]);

const postsOf = async (ctx: ToolContext) =>
  (await ctx.client.db.select().from(scheduledPosts).where(eq(scheduledPosts.guildId, ctx.guild.id))).filter((r) => r.guildId === ctx.guild.id);

/** what is stored for a channel the asker can see, or for one that is gone: the rest isn't named to them. ZARU needn't see it, or a feed it lost sight of could never be removed */
function inOpenChannels<T extends { channelId: string }>(ctx: ToolContext, rows: readonly T[]): T[] {
  return rows.filter(({ channelId }) => {
    const channel = ctx.guild.channels.cache.get(channelId);
    return !channel || !!channel.permissionsFor(ctx.member)?.has(P.ViewChannel);
  });
}

const postTarget = (ctx: ToolContext, key: string, name: string, channelId?: string) => rowTarget(ctx, `schedule:${key}`, name, channelId);

/** the time of day (and weekday) the repeat keeps, taken from its first time */
function ruleFrom(repeat: Repeat, first: Date | null): ScheduleRule {
  const atUtc = first ? `${String(first.getUTCHours()).padStart(2, "0")}:${String(first.getUTCMinutes()).padStart(2, "0")}` : null;
  return { repeat, atUtc, weekday: repeat === "weekly" && first ? first.getUTCDay() : null };
}

export const schedulePost: AgentTool<SchedulePostInput, SchedulePostPlan> = {
  name: "schedule_post",
  group: "messages",
  description:
    "Manage ZARU's repeating posts: create one (text, channel, repeat hourly/6h/12h/daily/weekly, first time as ISO 8601 with offset) or remove one by id. Posts made this way never ping anyone.",
  inputSchema: toolSchema({
    action: p.str("create a repeating post, or remove one", ["create", "remove"]),
    channel: channelProp("create: where it posts"),
    text: p.str("create: the exact text, up to 1800 characters; {server} and {membercount} are filled in. Empty for remove"),
    repeat: p.str("create: how often it posts. daily for remove", REPEATS),
    first_at: p.str("create: the first time, ISO 8601 with its UTC offset; needed for daily and weekly. Empty for the next full interval, and for remove"),
    id: p.int("remove: the post's id. 0 for create"),
  }),
  input: z
    .object({
      action: lowerEnum(["create", "remove"]),
      channel: z.string().max(200),
      text: z.string().max(MAX_SCHEDULED_TEXT, "at most 1800 characters"),
      repeat: lowerEnum(REPEATS),
      first_at: z.string().max(60),
      id: z.number().int().min(0),
    })
    .strict(),
  modes: ["agent"],
  minRank: "admin",
  askerPerms: ["ManageGuild"],
  botPerms: [],
  risk: "low",
  commands: commandFamily("schedule"),
  targetRule: "none",
  status: () => "Working on scheduled posts",
  async prepare(input, ctx) {
    const rows = await postsOf(ctx);
    if (input.action === "remove") {
      const open = inOpenChannels(ctx, rows);
      const row = open.find((r) => r.id === input.id);
      if (!row) throw new ToolRefusal("not_found", open.length ? `There's no scheduled post #${input.id}. The ids are ${open.map((r) => `#${r.id}`).join(", ")}.` : "There are no scheduled posts in the channels you can see.");
      const saved: SavedPost = { channelId: row.channelId, content: row.content, repeat: row.repeat as Repeat, atUtc: row.atUtc, weekday: row.weekday, nextRunAt: row.nextRunAt.toISOString(), createdBy: row.createdBy };
      return {
        input: { action: "remove", id: row.id, saved },
        summary: `remove scheduled post #${row.id} in <#${row.channelId}>`,
        risk: "low",
        targets: [postTarget(ctx, String(row.id), `scheduled post #${row.id}`, row.channelId)],
        effect: stepEffect({}),
      };
    }
    if (rows.length >= MAX_SCHEDULED) throw new ToolRefusal("limit", `This server already has ${MAX_SCHEDULED} scheduled posts; remove one first.`);
    if (!input.text.trim()) throw new ToolRefusal("invalid", "Give the text it should post.");
    const channel = await textPlace(ctx, input.channel, ["SendMessages"], ["SendMessages"]);
    const text = checkStoredText(ctx, input.text, { slash: "/schedule", rendered: renderScheduled(input.text, ctx.guild), noPeople: true });
    const first = input.first_at.trim() ? parseWhen(input.first_at, "first time") : null;
    if (!first && (input.repeat === "daily" || input.repeat === "weekly")) throw new ToolRefusal("invalid", "Say when it should post first, with a date and time.");
    if (first && first.getTime() > ctx.askedAt + YEAR_MS) throw new ToolRefusal("invalid", "The first time is more than a year away.");
    // a first time that is already past only sets the time of day
    const rule = ruleFrom(input.repeat, first);
    const startAt = first && first.getTime() > ctx.askedAt ? first : nextRun(rule, new Date(ctx.askedAt));
    const warnings = moduleOffWarning(ctx, "community");
    return {
      input: { action: "create", channelId: channel.id, text, repeat: input.repeat, firstAt: first?.toISOString() ?? null, startAt: startAt.toISOString() },
      summary: `post in <#${channel.id}> ${describeRule(rule)}, first ${stamp(startAt)}`,
      risk: "low",
      targets: [postTarget(ctx, `new:${channel.id}`, `new post in #${channel.name}`, channel.id)],
      text,
      warnings,
      effect: stepEffect({}),
    };
  },
  async execute({ input, warnings }, ctx): Promise<ToolOutcome> {
    if (input.action === "remove") {
      const gone = await ctx.client.db
        .delete(scheduledPosts)
        .where(and(eq(scheduledPosts.guildId, ctx.guild.id), eq(scheduledPosts.id, input.id)))
        .returning({ id: scheduledPosts.id });
      if (!gone.length) throw new ToolRefusal("drift", `Scheduled post #${input.id} is already gone.`);
      return {
        ok: true,
        summary: `removed scheduled post #${input.id}`,
        sensitive: false,
        undo: { tool: "schedule_post", data: { kind: "restore", saved: input.saved }, summary: "put the scheduled post back", fidelity: "full" },
      };
    }
    const done = await legacy(ctx, "schedule_message", { channel: `<#${input.channelId}>`, text: input.text, kind: input.repeat, ...(input.firstAt ? { when: input.firstAt } : {}) });
    const id = Number(/#(\d+)/.exec(done.line)?.[1] ?? 0);
    const rule = ruleFrom(input.repeat, input.firstAt ? new Date(input.firstAt) : null);
    // /schedule starts at the next matching time of day; here the asker named the first date itself
    const named = new Date(input.startAt);
    const startAt = named.getTime() > Date.now() ? named : nextRun(rule, new Date());
    if (id && startAt === named) {
      await ctx.client.db.update(scheduledPosts).set({ nextRunAt: startAt }).where(and(eq(scheduledPosts.guildId, ctx.guild.id), eq(scheduledPosts.id, id)));
    }
    return {
      ok: true,
      summary: warned(`scheduled post #${id || "?"} in <#${input.channelId}>, ${describeRule(rule)}, first ${stamp(startAt)}`, warnings ?? []),
      data: { id },
      sensitive: false,
      sourceChannelIds: [input.channelId],
      ...(id ? { undo: { tool: "schedule_post", data: { kind: "remove", id, content: input.text }, summary: `remove scheduled post #${id}`, fidelity: "full" as const } } : {}),
    };
  },
  async prepareUndo(data, ctx): Promise<Prepared> {
    const plan = readUndo(scheduleUndo, data);
    const rows = await postsOf(ctx);
    if (plan.kind === "remove") {
      const row = rows.find((r) => r.id === plan.id);
      if (!row) throw new ToolRefusal("drift", "That scheduled post is already gone.");
      if (row.content !== plan.content) throw driftSince("its text is different now");
      await requireLatest(ctx, [postTarget(ctx, String(row.id), "").id]);
      return { input: { kind: "remove", id: plan.id }, summary: `remove scheduled post #${plan.id}`, risk: "low", targets: [postTarget(ctx, String(plan.id), `scheduled post #${plan.id}`, row.channelId)], effect: RESTORES() };
    }
    if (rows.length >= MAX_SCHEDULED) throw new ToolRefusal("limit", `This server already has ${MAX_SCHEDULED} scheduled posts; remove one first.`);
    await boundTextChannel(ctx, plan.saved.channelId);
    // one made with /schedule may ping everyone; putting that back is worth a look
    const pings = /@everyone|@here|<@&?!?\d+>/.test(plan.saved.content);
    return {
      input: plan as unknown as JsonObject,
      summary: `put the scheduled post in <#${plan.saved.channelId}> back`,
      risk: pings ? "confirm" : "low",
      targets: [postTarget(ctx, `new:${plan.saved.channelId}`, "scheduled post", plan.saved.channelId)],
      text: plan.saved.content,
      ...(pings ? { warnings: ["It pings people each time it posts."] } : {}),
      effect: RESTORES(),
    };
  },
  async undo(prepared, ctx): Promise<ToolOutcome> {
    const plan = prepared.input as unknown as { kind: "remove"; id: number } | { kind: "restore"; saved: SavedPost };
    if (plan.kind === "remove") {
      await ctx.client.db.delete(scheduledPosts).where(and(eq(scheduledPosts.guildId, ctx.guild.id), eq(scheduledPosts.id, plan.id)));
      return { ok: true, summary: `removed scheduled post #${plan.id}`, sensitive: false };
    }
    const { nextRunAt, ...saved } = plan.saved;
    // a time that passed while it was away is skipped, not posted late
    const due = new Date(nextRunAt);
    const next = due.getTime() > Date.now() ? due : nextRun({ repeat: saved.repeat, atUtc: saved.atUtc, weekday: saved.weekday }, new Date());
    const [row] = await ctx.client.db
      .insert(scheduledPosts)
      .values({ guildId: ctx.guild.id, ...saved, nextRunAt: next })
      .returning({ id: scheduledPosts.id });
    return { ok: true, summary: `put the scheduled post in <#${saved.channelId}> back${row ? ` as #${row.id}` : ""}, next ${stamp(next)}`, sensitive: false };
  },
  redact: (plan): JsonValue => (plan.action === "create" ? { action: "create", channelId: plan.channelId, text: plan.text, repeat: plan.repeat, startAt: plan.startAt } : { action: "remove", id: plan.id }),
};

// ───────────────────────────────────────────────────────────── giveaway

const MAX_GIVEAWAY_MINUTES = 90 * 1_440;

type GiveawayInput = { action: "start" | "end" | "reroll"; channel: string; prize: string; minutes: number; winners: number; required_role: string };
type GiveawayPlan =
  | { action: "start"; channelId: string; prize: string; minutes: number; winners: number; roleId: string | null }
  | { action: "end" | "reroll"; channelId: string; rowId: number; messageId: string };

type GiveawayRow = typeof giveaways.$inferSelect;

const NOBODY_LEFT = "There's nobody left to pick: everyone who joined has already won, or nobody joined.";
/** a message's id, or its link */
const MESSAGE_REF = /^<?(?:https?:\/\/(?:(?:ptb|canary)\.)?discord(?:app)?\.com\/channels\/\d{17,20}\/\d{17,20}\/)?(\d{17,20})\/?>?$/i;

/** the channel's giveaways that are still running, or those that ended; the last one first */
async function giveawaysIn(ctx: ToolContext, channelId: string, ended: boolean): Promise<GiveawayRow[]> {
  const rows = await ctx.client.db
    .select()
    .from(giveaways)
    .where(and(eq(giveaways.guildId, ctx.guild.id), eq(giveaways.channelId, channelId), eq(giveaways.ended, ended)));
  const here = rows.filter((r) => r.guildId === ctx.guild.id && r.channelId === channelId && r.ended === ended);
  return here.sort((a, b) => (ended ? b.endsAt.getTime() - a.endsAt.getTime() : 0) || b.id - a.id);
}

/** the giveaway the asker means: the one they name by its prize or its message, or the only one it can be */
async function findGiveaway(ctx: ToolContext, channelId: string, action: "end" | "reroll", named: string): Promise<GiveawayRow> {
  const all = await giveawaysIn(ctx, channelId, action === "reroll");
  if (!all.length) throw new ToolRefusal("not_found", action === "end" ? `There's no running giveaway in <#${channelId}>.` : `No giveaway has ended in <#${channelId}> yet.`);
  let hits = all;
  if (named.trim()) {
    const messageId = MESSAGE_REF.exec(named.trim())?.[1];
    if (messageId) requireSeenId(ctx, messageId);
    const plain = plainName(named);
    hits = all.filter((r) => r.messageId === messageId || (!!plain && plainName(r.prize) === plain));
    if (!hits.length && !messageId && plain) hits = all.filter((r) => plainName(r.prize).includes(plain));
  }
  // one ended early keeps its planned end, so until that has passed the times don't say which one ended last
  const lastIsClear = action === "reroll" && hits.every((r) => r.endsAt.getTime() <= Date.now());
  if (hits[0] && (hits.length === 1 || lastIsClear)) return hits[0];
  throw new ToolRefusal(
    "ambiguous",
    `${hits.length ? "Several giveaways" : "None of the giveaways that"} ${action === "end" ? "are running" : "ended"} in <#${channelId}>${hits.length ? "" : " matches that"}; say which one by its prize or its message.`,
    (hits.length ? hits : all).slice(0, 10).map((r) => ({ id: r.messageId, label: label(r.prize, 80) })),
  );
}

async function startGiveaway(ctx: ToolContext, plan: Extract<GiveawayPlan, { action: "start" }>, warnings: readonly string[]): Promise<ToolOutcome> {
  const done = await legacy(ctx, "start_giveaway", { channel: `<#${plan.channelId}>`, text: plan.prize, minutes: plan.minutes, amount: plan.winners });
  const messageId = createdIdOf(done.created, "message");
  if (!messageId) return { ok: false, summary: "the giveaway message wasn't posted" };
  const created = [{ kind: "message" as const, name: `message-${messageId}`, id: messageId }];
  if (plan.roleId) {
    const [row] = await ctx.client.db
      .update(giveaways)
      .set({ requiredRoleId: plan.roleId })
      .where(and(eq(giveaways.guildId, ctx.guild.id), eq(giveaways.messageId, messageId)))
      .returning({ endsAt: giveaways.endsAt });
    if (!row) return { ok: false, summary: "the giveaway started, but I couldn't save its required role", created };
    const channel = await boundTextChannel(ctx, plan.channelId);
    await channel.messages.edit(messageId, {
      embeds: [
        knoxEmbed(ctx.settings.embedColor)
          .setTitle("Giveaway")
          .setDescription(`**${plan.prize}**\nWinners: **${plan.winners}**\nEnds ${stamp(row.endsAt, "R")}\n\n**Requirements**\n• Must have <@&${plan.roleId}>`)
          .setFooter({ text: "Click Join to enter" }),
      ],
    });
  }
  return {
    ok: true,
    summary: warned(`started a giveaway in <#${plan.channelId}>: ${plural(plan.winners, "winner")}, ${plan.minutes} min; ZARU can't undo this · ${linkTo(ctx, plan.channelId, messageId)}`, warnings),
    data: { message_id: messageId },
    sensitive: false,
    sourceChannelIds: [plan.channelId],
    created,
  };
}

async function rerollGiveaway(ctx: ToolContext, plan: Extract<GiveawayPlan, { action: "end" | "reroll" }>): Promise<ToolOutcome> {
  const row = (await giveawaysIn(ctx, plan.channelId, true)).find((r) => r.id === plan.rowId);
  if (!row) throw new ToolRefusal("drift", "That giveaway isn't there any more.");
  const [winner] = pickWinners(row.entries, 1);
  if (!winner) throw new ToolRefusal("not_found", NOBODY_LEFT);
  // the winner leaves the pool only while still in it, as /giveaway reroll does, so two rerolls can't pick the same person
  const [taken] = await ctx.client.db
    .update(giveaways)
    .set({ entries: entriesWithout([winner]) })
    .where(and(eq(giveaways.guildId, ctx.guild.id), eq(giveaways.id, row.id), sql`${giveaways.entries} @> ${JSON.stringify([winner])}::jsonb`))
    .returning({ id: giveaways.id });
  if (!taken) throw new ToolRefusal("drift", "Another reroll just picked from this giveaway; try again.");
  const channel = await boundTextChannel(ctx, plan.channelId);
  const sent = await channel.send({ content: `🎉 Reroll: <@${winner}> wins **${shownPrize(row.prize)}**!`, allowedMentions: { users: [winner] } });
  return {
    ok: true,
    summary: `rerolled the giveaway in <#${plan.channelId}>: <@${winner}> won; that can't be undone · ${linkTo(ctx, plan.channelId, row.messageId)}`,
    data: { winner_id: winner },
    sensitive: false,
    sourceChannelIds: [plan.channelId],
    created: [{ kind: "message", name: `message-${sent.id}`, id: sent.id }],
  };
}

export const giveaway: AgentTool<GiveawayInput, GiveawayPlan> = {
  name: "giveaway",
  group: "messages",
  description:
    "Start, end or reroll a giveaway. start needs the prize, minutes, winners (1-20) and an optional required role; end takes the one running in the channel and reroll the last one that ended there, or the one named by its prize or message link.",
  inputSchema: toolSchema({
    action: p.str("start a new one, end the running one now, or reroll a new winner for the last one that ended", ["start", "end", "reroll"]),
    channel: channelProp("The giveaway's channel"),
    prize: p.str("start: the prize, up to 200 characters. end and reroll: which giveaway, by its prize, message id or message link; empty when the asker didn't say which"),
    minutes: p.int("start: how long it runs in minutes (at most 129600, 90 days); 60 if the asker gave no length. 0 otherwise"),
    winners: p.int("start: how many winners, 1 to 20. 0 otherwise"),
    required_role: p.str("start: only members with this role may join (a mention, id or name); empty for everyone"),
  }),
  input: z
    .object({
      action: lowerEnum(["start", "end", "reroll"]),
      channel: z.string().max(200),
      prize: z.string().max(MAX_PRIZE_LENGTH, `at most ${MAX_PRIZE_LENGTH} characters`),
      minutes: z.number().int().min(0).max(MAX_GIVEAWAY_MINUTES, "at most 129600 minutes (90 days)"),
      winners: z.number().int().min(0).max(20, "at most 20 winners"),
      required_role: z.string().max(200),
    })
    .strict(),
  modes: ["agent"],
  minRank: "mod",
  askerPerms: ["ManageMessages"],
  botPerms: [],
  risk: "low",
  commands: commandFamily("giveaway"),
  targetRule: "none",
  status: () => "Working on a giveaway",
  async prepare(input, ctx) {
    const channel = await textPlace(ctx, input.channel, ["ManageMessages", "SendMessages"], ["SendMessages", "EmbedLinks"]);
    const warnings = moduleOffWarning(ctx, "community");
    if (input.action === "start") {
      if (!input.prize.trim()) throw new ToolRefusal("invalid", "Say what the prize is.");
      if (input.minutes < 1) throw new ToolRefusal("invalid", "Say how many minutes it runs, at least 1.");
      if (input.winners < 1) throw new ToolRefusal("invalid", "Say how many winners, 1 to 20.");
      const prize = checkPostText(ctx, input.prize.replace(/\s+/g, " ").trim());
      const role = input.required_role.trim() ? resolveRole(ctx, input.required_role) : null;
      return {
        input: { action: "start", channelId: channel.id, prize, minutes: input.minutes, winners: input.winners, roleId: role?.id ?? null },
        summary: `start a giveaway in <#${channel.id}> for ${input.minutes} min with ${plural(input.winners, "winner")}${role ? `, only for <@&${role.id}>` : ""}`,
        risk: "low",
        targets: [placeTarget("giveaway", channel)],
        text: prize,
        warnings,
        effect: stepEffect({}),
      };
    }
    const row = await findGiveaway(ctx, channel.id, input.action, input.prize);
    if (input.action === "reroll" && !pickWinners(row.entries, 1).length) throw new ToolRefusal("not_found", NOBODY_LEFT);
    const link = linkTo(ctx, channel.id, row.messageId);
    return {
      input: { action: input.action, channelId: channel.id, rowId: row.id, messageId: row.messageId },
      summary: input.action === "end" ? `end the giveaway in <#${channel.id}> now and draw ${plural(row.winnerCount, "winner")}: ${link}` : `draw a new winner for the giveaway that ended in <#${channel.id}>: ${link}`,
      risk: "low",
      targets: [{ kind: "message", id: row.messageId, label: label(row.prize, 60), channelId: channel.id }],
      irreversible: "A drawn winner can't be taken back.",
      effect: stepEffect({}),
    };
  },
  async execute({ input, warnings }, ctx): Promise<ToolOutcome> {
    if (input.action === "start") return startGiveaway(ctx, input, warnings ?? []);
    if (input.action === "reroll") return rerollGiveaway(ctx, input);
    const outcome = await finishGiveaway(ctx.client, input.rowId);
    if (outcome === "already-ended") throw new ToolRefusal("drift", "That giveaway has already ended.");
    if (outcome === "reopened") return { ok: false, summary: `I couldn't post the result in <#${input.channelId}>, so the giveaway is still open` };
    return {
      ok: true,
      summary: `ended the giveaway in <#${input.channelId}>${outcome === "unannounced" ? ", but I couldn't post the result" : " and posted the result"}; that can't be undone · ${linkTo(ctx, input.channelId, input.messageId)}`,
      sensitive: false,
      sourceChannelIds: [input.channelId],
    };
  },
};

// ───────────────────────────────────────────────────────────── sticky_note

const MAX_STICKY = 1_500;

type StickyInput = { channel: string; text: string };
type StickyPlan = { channelId: string; text: string | null; before: string | null };

const stickyUndo = z.object({ channelId: z.string(), before: z.string().max(4_000).nullable(), after: z.string().max(4_000).nullable() }).strict();

/** the note's row must be this server's: the cache is keyed by channel */
function currentSticky(ctx: ToolContext, channelId: string): string | null {
  const entry = ctx.client.stickies.get(channelId);
  return entry && entry.guildId === ctx.guild.id ? entry.content : null;
}

async function setSticky(ctx: ToolContext, channelId: string, text: string | null): Promise<void> {
  await legacy(ctx, text === null ? "remove_sticky" : "set_sticky", { channel: `<#${channelId}>`, ...(text === null ? {} : { text }) });
}

export const stickyNote: AgentTool<StickyInput, StickyPlan> = {
  name: "sticky_note",
  group: "messages",
  description: "Set the note that stays at the bottom of a channel, or remove it with an empty text.",
  inputSchema: toolSchema({
    channel: channelProp("The channel"),
    text: p.str("The exact note, up to 1500 characters; empty removes the one that is there"),
  }),
  input: z.object({ channel: z.string().max(200), text: z.string().max(MAX_STICKY, "at most 1500 characters") }).strict(),
  modes: ["agent"],
  minRank: "mod",
  askerPerms: ["ManageMessages"],
  botPerms: [],
  risk: "low",
  commands: [],
  targetRule: "none",
  status: () => "Working on a sticky note",
  async prepare(input, ctx) {
    const channel = await textPlace(ctx, input.channel, ["ManageMessages", "SendMessages"], ["SendMessages", "EmbedLinks"]);
    const before = currentSticky(ctx, channel.id);
    const text = input.text.trim() ? checkPostText(ctx, input.text) : null;
    if (text === null && before === null) throw new ToolRefusal("not_found", `<#${channel.id}> has no sticky note.`);
    if (text !== null && text === before) throw new ToolRefusal("invalid", `That's already the note in <#${channel.id}>.`);
    return {
      input: { channelId: channel.id, text, before },
      summary: text === null ? `remove the sticky note from <#${channel.id}>` : `${before === null ? "set" : "replace"} the sticky note in <#${channel.id}>`,
      risk: "low",
      targets: [placeTarget("sticky", channel)],
      ...(text === null ? {} : { text, warnings: moduleOffWarning(ctx, "community") }),
      effect: stepEffect({}),
    };
  },
  async execute({ input, warnings }, ctx): Promise<ToolOutcome> {
    await setSticky(ctx, input.channelId, input.text);
    return {
      ok: true,
      summary: warned(input.text === null ? `removed the sticky note from <#${input.channelId}>` : `set the sticky note in <#${input.channelId}>`, warnings ?? []),
      sensitive: false,
      sourceChannelIds: [input.channelId],
      undo: {
        tool: "sticky_note",
        data: { channelId: input.channelId, before: input.before, after: input.text },
        summary: input.before === null ? "remove the sticky note" : "put the earlier sticky note back",
        fidelity: "full",
      },
    };
  },
  async prepareUndo(data, ctx): Promise<Prepared> {
    const plan = readUndo(stickyUndo, data);
    const channel = await textPlace(ctx, `<#${plan.channelId}>`, ["ManageMessages", "SendMessages"], ["SendMessages"]);
    if (currentSticky(ctx, plan.channelId) !== plan.after) throw driftSince("the note is different now");
    const target = placeTarget("sticky", channel);
    await requireLatest(ctx, [target.id]);
    return {
      input: { channelId: plan.channelId, text: plan.before },
      summary: plan.before === null ? `remove the sticky note from <#${plan.channelId}>` : `put the earlier sticky note in <#${plan.channelId}> back`,
      risk: "low",
      targets: [target],
      ...(plan.before === null ? {} : { text: plan.before }),
      effect: RESTORES(),
    };
  },
  async undo(prepared, ctx): Promise<ToolOutcome> {
    const plan = prepared.input as { channelId: string; text: string | null };
    await setSticky(ctx, plan.channelId, plan.text);
    return { ok: true, summary: plan.text === null ? `removed the sticky note from <#${plan.channelId}>` : `put the earlier sticky note in <#${plan.channelId}> back`, sensitive: false, sourceChannelIds: [plan.channelId] };
  },
  redact: (plan) => ({ channelId: plan.channelId, text: plan.text }),
};

// ───────────────────────────────────────────────────────────── tag

const MAX_TAG = 1_800;

type TagInput = { action: "save" | "delete"; name: string; text: string };
type SavedText = { content: string; by: string };
type TagPlan = { name: string; text: string | null; before: SavedText | null };

const savedText = z.object({ content: z.string().max(4_000), by: z.string() }).strict();
const tagUndo = z.object({ name: z.string().max(64), before: savedText.nullable(), after: z.string().max(4_000).nullable() }).strict();

/** the name a new tag gets */
const tagName = (raw: string) => raw.trim().toLowerCase().replace(/^\?/, "").replace(/\s+/g, "-").slice(0, 32);

async function currentTag(ctx: ToolContext, name: string): Promise<SavedText | null> {
  const rows = await ctx.client.db
    .select()
    .from(customTags)
    .where(and(eq(customTags.guildId, ctx.guild.id), eq(customTags.name, name)));
  const row = rows.find((r) => r.guildId === ctx.guild.id && r.name === name);
  return row ? { content: row.content, by: row.authorId } : null;
}

/** the tag under the name it is stored with: one made with /tag keeps its spaces, so that name comes first */
async function findTag(ctx: ToolContext, raw: string): Promise<{ name: string; before: SavedText | null }> {
  const typed = raw.trim().toLowerCase().slice(0, 32);
  for (const name of new Set([typed, typed.replace(/^\?\s*/, ""), tagName(raw)])) {
    const before = await currentTag(ctx, name);
    if (before) return { name, before };
  }
  return { name: tagName(raw), before: null };
}

async function writeTag(ctx: ToolContext, name: string, text: SavedText): Promise<void> {
  const set = { content: text.content, authorId: text.by };
  await ctx.client.db
    .insert(customTags)
    .values({ guildId: ctx.guild.id, name, ...set })
    .onConflictDoUpdate({ target: [customTags.guildId, customTags.name], set });
}

async function dropTag(ctx: ToolContext, name: string): Promise<void> {
  const gone = await ctx.client.db
    .delete(customTags)
    .where(and(eq(customTags.guildId, ctx.guild.id), eq(customTags.name, name)))
    .returning({ name: customTags.name });
  if (!gone.length) throw new ToolRefusal("drift", "That tag is already gone.");
}

export const tag: AgentTool<TagInput, TagPlan> = {
  name: "tag",
  group: "messages",
  description: "Save or delete a custom tag that members post with /tag get <name>. Tags saved this way never ping anyone.",
  inputSchema: toolSchema({
    action: p.str("save (a new tag, or a new text for an old one) or delete", ["save", "delete"]),
    name: p.str("The tag's name, up to 32 characters; in a new one spaces become dashes"),
    text: p.str("save: the exact text, up to 1800 characters. Empty for delete"),
  }),
  input: z.object({ action: lowerEnum(["save", "delete"]), name: z.string().trim().min(1, "the tag needs a name").max(32, "at most 32 characters"), text: z.string().max(MAX_TAG, "at most 1800 characters") }).strict(),
  modes: ["agent"],
  minRank: "mod",
  askerPerms: ["ManageMessages"],
  botPerms: [],
  risk: "low",
  commands: commandFamily("tag"),
  targetRule: "none",
  status: () => "Working on a tag",
  async prepare(input, ctx) {
    const { name, before } = await findTag(ctx, input.name);
    if (!before && !/[\p{L}\p{N}]/u.test(name)) throw new ToolRefusal("invalid", "A tag's name needs letters or numbers.");
    const target = rowTarget(ctx, `tag:${name}`, `tag ${name}`);
    if (input.action === "delete") {
      if (!before) throw new ToolRefusal("not_found", `There's no tag called ${quoted(name, 40)}.`);
      return { input: { name, text: null, before }, summary: `delete the tag ${quoted(name, 40)}`, risk: "low", targets: [target], effect: stepEffect({}) };
    }
    if (!input.text.trim()) throw new ToolRefusal("invalid", "Give the text the tag should post.");
    checkPostText(ctx, name);
    const text = checkStoredText(ctx, input.text, { slash: "/tag" });
    if (before?.content === text) throw new ToolRefusal("invalid", `The tag ${quoted(name, 40)} already says that.`);
    return {
      input: { name, text, before },
      summary: `${before ? "replace the text of" : "save"} the tag ${quoted(name, 40)}`,
      risk: "low",
      targets: [target],
      text,
      warnings: [...(before ? ["There is already a tag with that name; its text is replaced."] : []), ...moduleOffWarning(ctx, "community")],
      effect: stepEffect({}),
    };
  },
  async execute({ input }, ctx) {
    // not through the planner's own action: that one writes dashes into every name
    if (input.text === null) await dropTag(ctx, input.name);
    else await writeTag(ctx, input.name, { content: input.text, by: ctx.member.id });
    return {
      ok: true,
      summary: input.text === null ? `deleted the tag ${quoted(input.name, 40)}` : `saved the tag ${quoted(input.name, 40)}, which members post with ${quoted(`/tag get ${input.name}`, 48)}`,
      sensitive: false,
      undo: { tool: "tag", data: { name: input.name, before: input.before, after: input.text }, summary: input.before ? "put the tag's earlier text back" : "delete the tag", fidelity: "full" },
    };
  },
  async prepareUndo(data, ctx): Promise<Prepared> {
    const plan = readUndo(tagUndo, data);
    const live = await currentTag(ctx, plan.name);
    if ((live?.content ?? null) !== plan.after) throw driftSince("the tag is different now");
    const target = rowTarget(ctx, `tag:${plan.name}`, `tag ${plan.name}`);
    await requireLatest(ctx, [target.id]);
    return {
      input: { name: plan.name, before: plan.before },
      summary: plan.before ? `put the tag ${quoted(plan.name, 40)} back` : `delete the tag ${quoted(plan.name, 40)}`,
      risk: "low",
      targets: [target],
      ...(plan.before ? { text: plan.before.content } : {}),
      effect: RESTORES(),
    };
  },
  async undo(prepared, ctx): Promise<ToolOutcome> {
    const { name, before } = prepared.input as { name: string; before: SavedText | null };
    if (!before) {
      await dropTag(ctx, name);
      return { ok: true, summary: `deleted the tag ${quoted(name, 40)}`, sensitive: false };
    }
    // with its first author, who /tag credits
    await writeTag(ctx, name, before);
    return { ok: true, summary: `put the tag ${quoted(name, 40)} back`, sensitive: false };
  },
  redact: (plan) => ({ name: plan.name, text: plan.text }),
};

// ───────────────────────────────────────────────────────────── auto_response

const MAX_TRIGGER = 100;
const MAX_REPLY = 1_000;

type AutoResponseInput = { action: "add" | "remove"; trigger: string; reply: string; match: MatchKind };
type SavedReply = { reply: string; match: MatchKind; by: string };
type AutoResponsePlan = { trigger: string; next: { reply: string; match: MatchKind } | null; before: SavedReply | null };

const autoUndo = z
  .object({
    trigger: z.string().max(200),
    before: z.object({ reply: z.string().max(4_000), match: z.enum(MATCHES), by: z.string() }).strict().nullable(),
    after: z.object({ reply: z.string().max(4_000), match: z.enum(MATCHES) }).strict().nullable(),
  })
  .strict();

const responsesOf = async (ctx: ToolContext) =>
  (await ctx.client.db.select().from(autoResponses).where(eq(autoResponses.guildId, ctx.guild.id))).filter((r) => r.guildId === ctx.guild.id);

const autoTarget = (ctx: ToolContext, trigger: string) => rowTarget(ctx, `autoresponse:${shortHash(trigger)}`, `auto-response ${trigger}`);

const MATCH_WORDS: Record<MatchKind, string> = { contains: "contains the trigger", exact: "is exactly the trigger", starts: "starts with the trigger" };

export const autoResponse: AgentTool<AutoResponseInput, AutoResponsePlan> = {
  name: "auto_response",
  group: "messages",
  description:
    "Add or remove an automatic reply: when a message contains, equals or starts with the trigger, ZARU answers with the reply. Replies saved this way never ping anyone.",
  inputSchema: toolSchema({
    action: p.str("add (or change) a reply, or remove one", ["add", "remove"]),
    trigger: p.str("The word or phrase it reacts to, 2 to 100 characters"),
    reply: p.str("add: the exact reply, up to 1000 characters; {username} and {server} are filled in. Empty for remove"),
    match: p.str("add: when the message contains the trigger as whole words, is exactly it, or starts with it. contains for remove", MATCHES),
  }),
  input: z
    .object({ action: lowerEnum(["add", "remove"]), trigger: z.string().max(MAX_TRIGGER, "at most 100 characters"), reply: z.string().max(MAX_REPLY, "at most 1000 characters"), match: lowerEnum(MATCHES) })
    .strict(),
  modes: ["agent"],
  minRank: "admin",
  askerPerms: ["ManageGuild"],
  botPerms: [],
  risk: "low",
  commands: commandFamily("autoresponse"),
  targetRule: "none",
  status: () => "Working on auto-responses",
  async prepare(input, ctx) {
    const trigger = normalizeTrigger(input.trigger);
    if (trigger.length < 2) throw new ToolRefusal("invalid", "A trigger needs at least 2 characters.");
    const rows = await responsesOf(ctx);
    const row = rows.find((r) => r.trigger === trigger);
    const before: SavedReply | null = row ? { reply: row.reply, match: (MATCHES as readonly string[]).includes(row.match) ? (row.match as MatchKind) : "contains", by: row.createdBy } : null;
    if (input.action === "remove") {
      if (!before) throw new ToolRefusal("not_found", "There's no auto-response with that trigger.");
      return { input: { trigger, next: null, before }, summary: "remove an auto-response", risk: "low", targets: [autoTarget(ctx, trigger)], effect: stepEffect({}) };
    }
    if (!before && rows.length >= MAX_RESPONSES) throw new ToolRefusal("limit", `This server already has ${MAX_RESPONSES} auto-responses; remove one first.`);
    if (!input.reply.trim()) throw new ToolRefusal("invalid", "Give the reply ZARU should send.");
    checkPostText(ctx, trigger);
    // {server} is the only part of a reply that isn't the member's own name
    const reply = checkStoredText(ctx, input.reply, { slash: "/autoresponse", rendered: input.reply.replace(/\{server\}/g, ctx.guild.name) });
    if (before && before.reply === reply && before.match === input.match) throw new ToolRefusal("invalid", "That auto-response is already set.");
    return {
      input: { trigger, next: { reply, match: input.match }, before },
      summary: `${before ? "change" : "add"} an auto-response: when a message ${MATCH_WORDS[input.match]}`,
      risk: "low",
      targets: [autoTarget(ctx, trigger)],
      text: `${trigger} → ${reply}`,
      warnings: [...(before ? ["That trigger already has a reply; it is replaced."] : []), ...moduleOffWarning(ctx, "community")],
      effect: stepEffect({}),
    };
  },
  async execute({ input }, ctx) {
    if (input.next) await legacy(ctx, "add_auto_response", { text: input.trigger, topic: input.next.reply, kind: input.next.match });
    else await legacy(ctx, "remove_auto_response", { text: input.trigger });
    return {
      ok: true,
      summary: input.next ? `saved an auto-response: when a message ${MATCH_WORDS[input.next.match]}, ZARU replies` : "removed the auto-response",
      sensitive: false,
      undo: { tool: "auto_response", data: { trigger: input.trigger, before: input.before, after: input.next }, summary: input.before ? "put the earlier auto-response back" : "remove the auto-response", fidelity: "full" },
    };
  },
  async prepareUndo(data, ctx): Promise<Prepared> {
    const plan = readUndo(autoUndo, data);
    const live = (await responsesOf(ctx)).find((r) => r.trigger === plan.trigger);
    const same = plan.after === null ? !live : !!live && live.reply === plan.after.reply && live.match === plan.after.match;
    if (!same) throw driftSince("the auto-response is different now");
    await requireLatest(ctx, [autoTarget(ctx, plan.trigger).id]);
    return {
      input: { trigger: plan.trigger, before: plan.before },
      summary: plan.before ? "put the earlier auto-response back" : "remove the auto-response",
      risk: "low",
      targets: [autoTarget(ctx, plan.trigger)],
      ...(plan.before ? { text: `${plan.trigger} → ${plan.before.reply}` } : {}),
      effect: RESTORES(),
    };
  },
  async undo(prepared, ctx): Promise<ToolOutcome> {
    const { trigger, before } = prepared.input as { trigger: string; before: SavedReply | null };
    if (!before) {
      await legacy(ctx, "remove_auto_response", { text: trigger });
      return { ok: true, summary: "removed the auto-response", sensitive: false };
    }
    const row = { reply: before.reply, match: before.match, createdBy: before.by };
    await ctx.client.db
      .insert(autoResponses)
      .values({ guildId: ctx.guild.id, trigger, ...row })
      .onConflictDoUpdate({ target: [autoResponses.guildId, autoResponses.trigger], set: row });
    await reloadGuildAutoResponses(ctx.client, ctx.guild.id);
    return { ok: true, summary: "put the earlier auto-response back", sensitive: false };
  },
  redact: (plan) => ({ trigger: plan.trigger, next: plan.next }),
};

// ───────────────────────────────────────────────────────────── feed

const FEED_KINDS = ["youtube", "rss", "twitch", "kick", "bluesky"] as const satisfies readonly FeedKind[];
/** how much of what a feed already announced its undo carries */
const KEPT_SEEN = 100;
/** the account a typed name or link means, as /feed stores it; a YouTube one is known by its name or channel id only */
const ACCOUNT_OF: Partial<Record<FeedKind, (typed: string) => string | null>> = { twitch: twitchLoginFrom, kick: kickSlugFrom, bluesky: blueskyActorFrom };

type FeedInput = { action: "add" | "remove"; kind: FeedKind; source: string; channel: string; ping_role: string };
type FeedRow = typeof feedSubscriptions.$inferSelect;
type SavedFeed = { channelId: string; kind: FeedKind; source: string; label: string; pingRoleId: string | null; template: string | null; seenIds: string[]; live: boolean; paused: boolean; createdBy: string };
type FeedPlan = { action: "add"; kind: FeedKind; source: string; channelId: string; roleId: string | null } | { action: "remove"; id: number; saved: SavedFeed };

const feedUndo = z.discriminatedUnion("do", [
  z
    .object({
      do: z.literal("remove"),
      id: z.number().int(),
      // as it was made; an older action's undo doesn't say
      made: z.object({ channelId: z.string(), pingRoleId: z.string().nullable(), template: z.string().nullable() }).strict().optional(),
    })
    .strict(),
  z
    .object({
      do: z.literal("restore"),
      saved: z
        .object({
          channelId: z.string(),
          kind: z.enum(FEED_KINDS),
          source: z.string(),
          label: z.string(),
          pingRoleId: z.string().nullable(),
          template: z.string().nullable(),
          seenIds: z.array(z.string()).max(KEPT_SEEN),
          live: z.boolean(),
          paused: z.boolean(),
          createdBy: z.string(),
        })
        .strict(),
    })
    .strict(),
]);

const feedsOf = async (ctx: ToolContext) =>
  (await ctx.client.db.select().from(feedSubscriptions).where(eq(feedSubscriptions.guildId, ctx.guild.id))).filter((r) => r.guildId === ctx.guild.id);

const feedTarget = (ctx: ToolContext, key: string, name: string, channelId: string) => rowTarget(ctx, `feed:${key}`, name, channelId);

/** ZARU fetches a feed's address again and again: only a public http(s) one */
async function requireFeedAddress(source: string): Promise<string> {
  const url = source.trim();
  if (!/^https?:\/\//i.test(url) || !(await isSafePublicUrl(url))) throw new ToolRefusal("invalid", "An RSS feed has to be a public http(s) address.");
  return url;
}

const addressOf = (source: string) => source.trim().toLowerCase().replace(/\/+$/, "");

/** the feed the asker means, by its name or its address, in one channel when one is named, among those they can see */
async function findFeed(ctx: ToolContext, input: FeedInput): Promise<FeedRow> {
  const want = addressOf(input.source);
  const account = ACCOUNT_OF[input.kind]?.(input.source)?.toLowerCase();
  const plain = plainName(input.source);
  if (!want) throw new ToolRefusal("invalid", "Say which feed.");
  const channel = input.channel.trim() ? await textPlace(ctx, input.channel, ["ViewChannel"], ["ViewChannel"]) : null;
  const rows = inOpenChannels(ctx, await feedsOf(ctx)).filter((r) => r.kind === input.kind && (!channel || r.channelId === channel.id));
  const exact = rows.filter((r) => [want, account].includes(addressOf(r.source)) || (!!plain && plainName(r.label) === plain));
  const hits = exact.length ? exact : rows.filter((r) => !!plain && plainName(r.label).includes(plain));
  if (!hits.length) throw new ToolRefusal("not_found", `No ${KIND_LABEL[input.kind]} feed matches that${channel ? ` in <#${channel.id}>` : ""}.`);
  // a candidate is known by the feed's id, which says nothing about who may read its channel's name: that stays out
  if (hits.length > 1) throw new ToolRefusal("ambiguous", "Several feeds match; name the channel, or the exact source.", hits.slice(0, 10).map((r) => ({ id: String(r.id), label: label(r.label, 80) })));
  return hits[0]!;
}

function saveFeed(row: FeedRow): SavedFeed {
  // a longer list doesn't fit, and what is cut off would be posted again. With none, the first check of the feed that
  // comes back only learns what is there; a stream is announced by its live state, so there the last ones are enough
  const relearn = row.seenIds.length > KEPT_SEEN && row.kind !== "twitch" && row.kind !== "kick";
  return {
    channelId: row.channelId,
    kind: row.kind,
    source: row.source,
    label: row.label,
    pingRoleId: row.pingRoleId,
    template: row.template,
    seenIds: relearn ? [] : row.seenIds.slice(-KEPT_SEEN).map((id) => cut(id, 300)),
    live: row.live,
    paused: row.paused,
    createdBy: row.createdBy,
  };
}

export const feed: AgentTool<FeedInput, FeedPlan> = {
  name: "feed",
  group: "messages",
  description:
    "Follow or stop following a YouTube channel, RSS feed, Twitch or Kick streamer, or Bluesky account, posting alerts in a channel with an optional ping role. A new RSS feed goes on the approval card, because ZARU will fetch that address on a schedule.",
  inputSchema: toolSchema({
    action: p.str("add a feed, or remove one", ["add", "remove"]),
    kind: p.str("What it follows", FEED_KINDS),
    source: p.str("add: the channel link, @handle, username or feed address. remove: the feed's name or address"),
    channel: channelProp("The channel the alerts go to"),
    ping_role: p.str("add: the role each alert pings (a mention, id or name); empty for none"),
  }),
  input: z
    .object({ action: lowerEnum(["add", "remove"]), kind: lowerEnum(FEED_KINDS), source: z.string().trim().min(1, "say what to follow").max(500), channel: z.string().max(200), ping_role: z.string().max(200) })
    .strict(),
  modes: ["agent"],
  minRank: "admin",
  askerPerms: ["ManageGuild"],
  botPerms: [],
  risk: "low",
  commands: commandFamily("feed"),
  targetRule: "none",
  status: () => "Working on feeds",
  async prepare(input, ctx) {
    if (input.action === "remove") {
      const row = await findFeed(ctx, input);
      return {
        input: { action: "remove", id: row.id, saved: saveFeed(row) },
        summary: `stop the ${KIND_LABEL[row.kind]} alerts in <#${row.channelId}> (feed ${row.id})`,
        risk: "low",
        targets: [feedTarget(ctx, String(row.id), row.label, row.channelId)],
        effect: stepEffect({}),
      };
    }
    const channel = await textPlace(ctx, input.channel, ["SendMessages"], ["SendMessages", "EmbedLinks"]);
    const source = input.kind === "rss" ? await requireFeedAddress(input.source) : input.source;
    // other sources are a handle, or a link to that service only
    if (input.kind !== "rss" && /^[a-z][a-z0-9+.-]*:/i.test(source) && !/^https?:\/\//i.test(source)) throw new ToolRefusal("invalid", "Give the account's name or its https:// link.");
    checkPostText(ctx, source);
    const role = input.ping_role.trim() ? resolveRole(ctx, input.ping_role) : null;
    if (role) {
      if (!canPingRole(ctx, role, channel)) throw new ToolRefusal("asker_permission", `You can't ping <@&${role.id}> in <#${channel.id}> yourself, so an alert can't either.`);
      if (!role.mentionable && !channel.permissionsFor(ctx.me)?.has(P.MentionEveryone)) {
        throw new ToolRefusal("bot_permission", `<@&${role.id}> isn't mentionable and ZARU is missing Mention Everyone in <#${channel.id}>, so the alerts wouldn't ping it.`);
      }
    }
    const rows = await feedsOf(ctx);
    if (rows.length >= MAX_FEEDS) throw new ToolRefusal("limit", `This server already follows ${MAX_FEEDS} feeds; remove one first.`);
    const rss = input.kind === "rss";
    return {
      input: { action: "add", kind: input.kind, source, channelId: channel.id, roleId: role?.id ?? null },
      summary: `post ${KIND_LABEL[input.kind]} alerts in <#${channel.id}>${role ? `, pinging <@&${role.id}>` : ""}`,
      risk: rss ? "confirm" : "low",
      targets: [feedTarget(ctx, `new:${channel.id}:${shortHash(`${input.kind}|${source.toLowerCase()}`)}`, `${KIND_LABEL[input.kind]} ${source}`, channel.id)],
      text: source,
      warnings: [...(rss ? ["ZARU will fetch that address again and again."] : []), ...moduleOffWarning(ctx, "alerts")],
      effect: stepEffect({}),
    };
  },
  async execute({ input, warnings }, ctx): Promise<ToolOutcome> {
    if (input.action === "remove") {
      const gone = await ctx.client.db
        .delete(feedSubscriptions)
        .where(and(eq(feedSubscriptions.guildId, ctx.guild.id), eq(feedSubscriptions.id, input.id)))
        .returning({ id: feedSubscriptions.id });
      if (!gone.length) throw new ToolRefusal("drift", "That feed is already gone.");
      return {
        ok: true,
        summary: `stopped the ${KIND_LABEL[input.saved.kind]} alerts in <#${input.saved.channelId}>`,
        sensitive: false,
        sourceChannelIds: [input.saved.channelId],
        undo: { tool: "feed", data: { do: "restore", saved: input.saved }, summary: "follow that feed again", fidelity: "full" },
      };
    }
    const known = new Set((await feedsOf(ctx)).map((r) => r.id));
    try {
      await legacy(ctx, "add_feed", { kind: input.kind, text: input.source, channel: `<#${input.channelId}>`, ...(input.roleId ? { role: `<@&${input.roleId}>` } : {}) });
    } catch (err) {
      // without the source's own name, which someone else wrote
      if (err instanceof Error && /already gets/.test(err.message)) throw new ToolRefusal("invalid", `<#${input.channelId}> already gets the alerts of that ${KIND_LABEL[input.kind]} source.`);
      throw err;
    }
    const made = (await feedsOf(ctx)).find((r) => !known.has(r.id) && r.channelId === input.channelId && r.kind === input.kind && r.createdBy === ctx.member.id);
    return {
      ok: true,
      summary: warned(`${KIND_LABEL[input.kind]} alerts now go to <#${input.channelId}>${input.roleId ? `, pinging <@&${input.roleId}>` : ""}`, (warnings ?? []).filter((w) => !w.startsWith("ZARU will fetch"))),
      ...(made
        ? {
            data: { feed_id: made.id },
            undo: { tool: "feed", data: { do: "remove", id: made.id, made: { channelId: made.channelId, pingRoleId: made.pingRoleId, template: made.template } }, summary: "stop following it", fidelity: "full" as const },
          }
        : {}),
      sensitive: false,
      sourceChannelIds: [input.channelId],
    };
  },
  async prepareUndo(data, ctx): Promise<Prepared> {
    const plan = readUndo(feedUndo, data);
    const rows = await feedsOf(ctx);
    if (plan.do === "remove") {
      const row = rows.find((r) => r.id === plan.id);
      if (!row) throw new ToolRefusal("drift", "That feed is already gone.");
      const { made } = plan;
      if (made && (row.channelId !== made.channelId || row.pingRoleId !== made.pingRoleId || row.template !== made.template)) throw driftSince("someone changed that feed");
      const target = feedTarget(ctx, String(row.id), row.label, row.channelId);
      await requireLatest(ctx, [target.id]);
      return { input: { do: "remove", id: row.id }, summary: `stop the ${KIND_LABEL[row.kind]} alerts in <#${row.channelId}> (feed ${row.id})`, risk: "low", targets: [target], effect: RESTORES() };
    }
    const { saved } = plan;
    const channel = await textPlace(ctx, `<#${saved.channelId}>`, ["SendMessages"], ["SendMessages"]);
    if (rows.some((r) => r.channelId === saved.channelId && r.kind === saved.kind && r.source === saved.source)) throw driftSince("that feed is followed again already");
    if (rows.length >= MAX_FEEDS) throw new ToolRefusal("limit", `This server already follows ${MAX_FEEDS} feeds; remove one first.`);
    if (saved.kind === "rss") await requireFeedAddress(saved.source);
    // a role deleted since, or one this person can't ping, stays off: the alerts themselves come back
    const role = saved.pingRoleId ? ctx.guild.roles.cache.get(saved.pingRoleId) : undefined;
    const pingRoleId = role && canPingRole(ctx, role, channel) ? role.id : null;
    return {
      input: { do: "restore", saved: { ...saved, pingRoleId } } as unknown as JsonObject,
      summary: `follow that ${KIND_LABEL[saved.kind]} feed in <#${saved.channelId}> again${pingRoleId ? `, pinging <@&${pingRoleId}>` : ""}`,
      risk: "low",
      targets: [feedTarget(ctx, `new:${saved.channelId}:${shortHash(`${saved.kind}|${saved.source.toLowerCase()}`)}`, saved.label, saved.channelId)],
      ...(saved.pingRoleId && !pingRoleId ? { warnings: ["Its ping role stays off: it is gone, or you can't ping it there."] } : {}),
      effect: RESTORES(),
    };
  },
  async undo(prepared, ctx): Promise<ToolOutcome> {
    const plan = prepared.input as unknown as { do: "remove"; id: number } | { do: "restore"; saved: SavedFeed };
    if (plan.do === "remove") {
      await ctx.client.db.delete(feedSubscriptions).where(and(eq(feedSubscriptions.guildId, ctx.guild.id), eq(feedSubscriptions.id, plan.id)));
      return { ok: true, summary: "stopped following that feed", sensitive: false };
    }
    const [row] = await ctx.client.db
      .insert(feedSubscriptions)
      .values({ guildId: ctx.guild.id, ...plan.saved })
      .onConflictDoNothing()
      .returning({ id: feedSubscriptions.id });
    if (!row) throw driftSince("that feed is followed again already");
    return { ok: true, summary: `the ${KIND_LABEL[plan.saved.kind]} alerts in <#${plan.saved.channelId}> are back`, sensitive: false, sourceChannelIds: [plan.saved.channelId] };
  },
  redact: (plan): JsonValue => (plan.action === "add" ? plan : { action: "remove", id: plan.id, source: plan.saved.source }),
};

// ───────────────────────────────────────────────────────────── ticket_panel

type TicketPanelInput = { channel: string };
type TicketPanelPlan = { channelId: string };

export const ticketPanel: AgentTool<TicketPanelInput, TicketPanelPlan> = {
  name: "ticket_panel",
  group: "messages",
  description: "Post the open-a-ticket panel in a channel. It needs ticket topics (made by /ticket topics or /setup auto) and a ticket category (the ticket_category setting).",
  inputSchema: toolSchema({ channel: channelProp("Where the panel goes") }),
  input: z.object({ channel: z.string().max(200) }).strict(),
  modes: ["agent"],
  minRank: "admin",
  askerPerms: ["ManageGuild"],
  botPerms: [],
  risk: "low",
  commands: [],
  targetRule: "none",
  status: () => "Posting the ticket panel",
  async prepare(input, ctx) {
    const channel = await textPlace(ctx, input.channel, ["SendMessages"], ["SendMessages", "EmbedLinks"]);
    const topics = ctx.settings.features.ticketTopics.length;
    if (!topics) throw new ToolRefusal("invalid", "There are no ticket topics yet: add one with /ticket topics add, or let /setup auto install the defaults.");
    // without it every ticket the panel opens is refused
    if (!ctx.guild.channels.cache.has(ctx.settings.features.ticketCategoryId ?? "")) {
      throw new ToolRefusal("invalid", "Tickets have no category to open in yet, so the panel wouldn't work: set ZARU's ticket_category setting first, or use /ticket panel, which asks for one.");
    }
    return {
      input: { channelId: channel.id },
      summary: `post the ticket panel in <#${channel.id}> (${plural(topics, "topic")})`,
      risk: "low",
      targets: [placeTarget("post", channel)],
      effect: stepEffect({}),
    };
  },
  async execute({ input }, ctx) {
    const done = await legacy(ctx, "ticket_panel", { channel: `<#${input.channelId}>` });
    const messageId = createdIdOf(done.created, "message");
    return {
      ok: true,
      summary: `posted the ticket panel in <#${input.channelId}>`,
      sensitive: false,
      sourceChannelIds: [input.channelId],
      ...(messageId
        ? {
            created: [{ kind: "message" as const, name: `message-${messageId}`, id: messageId }],
            undo: postUndo(ctx, "ticket_panel", { channelId: input.channelId, messageId }, `delete the panel in <#${input.channelId}>`, "full"),
          }
        : {}),
    };
  },
  prepareUndo: preparePostUndo,
  undo: runPostUndo,
};
