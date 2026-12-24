// security_action (design.md §2.6): the server-wide emergency switches. Turning a protection on runs at once for a
// mod; turning it off, or undoing that it was turned on, needs an admin and a card. A lockdown touches only channels
// the asker can see and manage; the others stay as they are and are listed.
import { ChannelType, GuildFeature, PermissionFlagsBits, Routes, type APIGuild, type GuildBasedChannel } from "discord.js";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { auditLogs } from "@knox/db";
import { RANK_ORDER } from "@knox/shared";
import { DEFAULT_RAID_MINUTES } from "../../../../modules/moderation/lib/raid.js";
import { MAX_LOCKDOWN_CHANNELS, lockdownGuild, openChannels } from "../../../../modules/moderation/lib/lockdown.js";
import { auditReason } from "../../audit.js";
import { ToolRefusal } from "../../errors.js";
import { checkPostText, commandFamily, contextConfig, isStaffRole } from "../../gate.js";
import { logChannelReached, stepEffect } from "../../policy.js";
import { lowerEnum, p, toolSchema } from "../../registry.js";
import { oneLine } from "../../sanitize.js";
import type { AgentTool, JsonObject, PermissionKey, Prepared, TargetRef, ToolContext, ToolOutcome, UndoPlan } from "../../types.js";
import { driftSince, legacy, plural, readUndo, requireLatest, requireServerPerms, settingTarget, shortHash, stamp } from "./shared.js";

const ACTIONS = ["lockdown", "end_lockdown", "raid_mode_on", "raid_mode_off", "pause_invites", "resume_invites", "pause_dms", "resume_dms"] as const;
type SecurityName = (typeof ACTIONS)[number];

type SecurityInput = { action: SecurityName; hours: number; reason: string };
/** only: the channels an undo may touch (all of them otherwise); until: when a pause or raid mode ends; before: a pause it replaces */
type SecurityPlan = { action: SecurityName; reason: string; minutes: number; until: string | null; before: string | null; only: string[] | null };

const LOWERS: ReadonlySet<SecurityName> = new Set(["end_lockdown", "raid_mode_off", "resume_invites", "resume_dms"]);
const PERMS: Record<SecurityName, readonly PermissionKey[]> = {
  lockdown: ["ManageChannels", "ManageRoles"],
  end_lockdown: ["ManageChannels", "ManageRoles"],
  raid_mode_on: ["ManageGuild"],
  raid_mode_off: ["ManageGuild"],
  pause_invites: ["ManageGuild"],
  resume_invites: ["ManageGuild"],
  pause_dms: ["ManageGuild"],
  resume_dms: ["ManageGuild"],
};

const MAX_REASON = 200;
const HOUR_MS = 3_600_000;
/** Discord's limit on an incident action */
const DAY_MS = 24 * HOUR_MS;
const DEFAULT_PAUSE_HOURS = 1;
/** Discord may round a time it stores */
const CLOCK_SLACK_MS = 2_000;
const LISTED = 15;
const LISTED_ROLES = 5;
/** the most locked channels ZARU's settings remember (lockdown.ts) */
const MAX_RECORDED = 200;
/** the card shows at most 8 access lines, the last of them the count of the rest */
const ACCESS_LINES = 7;

// ───────────────────────────────────────────────────────────── who and where

function requireActor(ctx: ToolContext, action: SecurityName): void {
  if (LOWERS.has(action) && RANK_ORDER[ctx.rank] < RANK_ORDER.admin) {
    throw new ToolRefusal("rank", "Turning a protection off needs a ZARU admin; a mod can only turn it on.");
  }
  requireServerPerms(ctx, PERMS[action]);
}

/** the asker and ZARU can see this channel and edit its permissions, and no log of ZARU's is in it */
function manageable(ctx: ToolContext): (channel: GuildBasedChannel) => boolean {
  const need = PermissionFlagsBits.ViewChannel | PermissionFlagsBits.ManageRoles;
  return (channel) => {
    if (logChannelReached(channel, ctx.settings)) return false;
    const owner = ctx.member.id === ctx.guild.ownerId;
    return (owner || !!channel.permissionsFor(ctx.member)?.has(need)) && !!channel.permissionsFor(ctx.me)?.has(need);
  };
}

/** the channels left alone, by name only where the asker can see them */
function skippedLine(ctx: ToolContext, ids: readonly string[]): string {
  const owner = ctx.member.id === ctx.guild.ownerId;
  const visible = ids.filter((id) => owner || !!ctx.guild.channels.cache.get(id)?.permissionsFor(ctx.member)?.has(PermissionFlagsBits.ViewChannel));
  const listed = visible.slice(0, LISTED).map((id) => `<#${id}>`);
  const rest = ids.length - listed.length;
  return [...listed, ...(rest > 0 ? [`${rest} more`] : [])].join(", ");
}

const target = (ctx: ToolContext, action: SecurityName): TargetRef => {
  if (action === "lockdown" || action === "end_lockdown") return settingTarget(ctx, "lockdown", "lockdown");
  if (action === "raid_mode_on" || action === "raid_mode_off") return settingTarget(ctx, "raid_mode", "raid mode");
  return action === "pause_invites" || action === "resume_invites" ? settingTarget(ctx, "incident:invites", "invites") : settingTarget(ctx, "incident:dms", "member DMs");
};

// ───────────────────────────────────────────────────────────── lockdown

/** left: open ones too many for one lockdown */
type LockdownChannels = { ids: string[]; skipped: string[]; left: number };

/** which channels it would lock (or open) now, and which it leaves alone */
function lockdownChannels(ctx: ToolContext, action: "lockdown" | "end_lockdown", only: readonly string[] | null): LockdownChannels {
  const may = manageable(ctx);
  const wanted = only ? new Set(only) : null;
  const channels: GuildBasedChannel[] =
    action === "lockdown"
      ? openChannels(ctx.guild)
      : ctx.settings.moderation.lockdownChannelIds.flatMap((id) => {
          const channel = ctx.guild.channels.cache.get(id);
          return channel ? [channel] : [];
        });
  const asked = channels.filter((c) => !wanted || wanted.has(c.id));
  const ids = asked.filter(may).map((c) => c.id);
  // as lockdownGuild counts it: so many at once, and no more than the settings can remember
  const room = action === "lockdown" ? Math.max(0, Math.min(MAX_LOCKDOWN_CHANNELS, MAX_RECORDED - ctx.settings.moderation.lockdownChannelIds.length)) : ids.length;
  return { ids: ids.slice(0, room), skipped: asked.filter((c) => !may(c)).map((c) => c.id), left: Math.max(0, ids.length - room) };
}

/** what stays open because there are more channels than one lockdown locks */
function leftLine(ctx: ToolContext, { ids, left }: LockdownChannels): string[] {
  if (!left) return [];
  const full = ctx.settings.moderation.lockdownChannelIds.length + ids.length >= MAX_RECORDED;
  return [`${plural(left, "more channel")} ${left === 1 ? "stays" : "stay"} open: ${full ? `ZARU keeps at most ${MAX_RECORDED} channels locked` : `one lockdown locks ${MAX_LOCKDOWN_CHANNELS}; ask again for the rest`}`];
}

/**
 * Who can still write once `locked` are locked. A lockdown takes Send Messages from @everyone only: a role allowed to
 * write in one of them still may, and so may one a channel is open to on its own. Staff and bots aren't counted, nor
 * are channels that stay open to everyone (those are listed as skipped or left). null when there is nobody.
 */
function openThroughRoles(ctx: ToolContext, locked: readonly string[]): { roles: string; channels: string } | null {
  const rows = contextConfig(ctx)?.rows ?? [];
  const roles = [...ctx.guild.roles.cache.values()].filter((role) => role.id !== ctx.guild.id && !isStaffRole(role, rows) && !(role.managed && role.tags?.botId));
  const closing = new Set(locked);
  const open = new Set(openChannels(ctx.guild).map((c) => c.id));
  const through = new Set<string>();
  const where: string[] = [];
  for (const channel of ctx.guild.channels.cache.values()) {
    if (channel.type !== ChannelType.GuildText && channel.type !== ChannelType.GuildAnnouncement) continue;
    if (!channel.permissionsFor(ctx.me)?.has(PermissionFlagsBits.ViewChannel)) continue;
    const locks = closing.has(channel.id);
    if (open.has(channel.id) && !locks) continue;
    const writers = roles.filter((role) => {
      if (locks && !channel.permissionOverwrites.cache.get(role.id)?.allow.has(PermissionFlagsBits.SendMessages)) return false;
      return channel.permissionsFor(role).has(PermissionFlagsBits.ViewChannel | PermissionFlagsBits.SendMessages);
    });
    if (!writers.length) continue;
    where.push(channel.id);
    for (const role of writers) through.add(role.id);
  }
  if (!where.length) return null;
  const named = [...through].slice(0, LISTED_ROLES).map((id) => `<@&${id}>`);
  return { roles: [...named, ...(through.size > named.length ? [plural(through.size - named.length, "more role")] : [])].join(", "), channels: skippedLine(ctx, where) };
}

function stillWritesLine(ctx: ToolContext, locked: readonly string[]): string[] {
  const open = openThroughRoles(ctx, locked);
  return open ? [`${open.roles} can still write in ${open.channels}: a lockdown only covers @everyone`] : [];
}

/** the channels a moderator closed with /lock as well: ending the lockdown leaves those closed. None when the records can't be read, as in lockdown.ts */
async function lockedOnTheirOwn(ctx: ToolContext): Promise<Set<string>> {
  const records = await ctx.client.db
    .select({ payload: auditLogs.payload })
    .from(auditLogs)
    .where(and(eq(auditLogs.guildId, ctx.guild.id), eq(auditLogs.action, "channel-lock")))
    .catch(() => []);
  return new Set(records.map((r) => String(r.payload.channelId)));
}

async function prepareLockdown(ctx: ToolContext, action: "lockdown" | "end_lockdown", reason: string, only: string[] | null): Promise<Prepared<SecurityPlan>> {
  const on = action === "lockdown";
  const channels = lockdownChannels(ctx, action, only);
  const { skipped } = channels;
  const active = ctx.settings.moderation.lockdownChannelIds.length > 0;
  if (!on && !active) throw new ToolRefusal("invalid", "No lockdown is on.");
  const locks = on ? null : await lockedOnTheirOwn(ctx);
  const kept = channels.ids.filter((id) => locks?.has(id));
  const ids = channels.ids.filter((id) => !locks?.has(id));
  if (!ids.length && !kept.length) {
    if (channels.left) throw new ToolRefusal("limit", `A lockdown is already on. ${leftLine(ctx, channels)[0]}.`);
    if (on && !skipped.length) {
      const open = openThroughRoles(ctx, []);
      if (open && active) throw new ToolRefusal("invalid", `A lockdown is already on. ${open.roles} can still write in ${open.channels}: a lockdown only covers @everyone.`);
      if (open) throw new ToolRefusal("invalid", `The channels here are open through ${open.roles}, and a lockdown only covers @everyone, so nothing was locked.`);
    }
    if (skipped.length) throw new ToolRefusal("asker_permission", `There's no channel left that you and ZARU can both see and manage (Manage Permissions): ${skippedLine(ctx, skipped)}.`);
    throw new ToolRefusal("invalid", on ? (active ? "A lockdown is already on." : "No public channel is open, so there's nothing to lock.") : "The locked channels are all gone; /raidmode lockdown off clears the record.");
  }
  const lines = ids.slice(0, ACCESS_LINES).map((id) => `@everyone can now send messages in <#${id}>`);
  const access = ids.length > ACCESS_LINES ? [...lines, `(and ${ids.length - ACCESS_LINES} more changes)`] : lines;
  const warnings = [
    ...(skipped.length ? [`${on ? "Not locked" : "Still locked"}, because you or ZARU can't manage them (or ZARU logs there): ${skippedLine(ctx, skipped)}.`] : []),
    ...(on ? [...leftLine(ctx, channels), ...stillWritesLine(ctx, ids)].map((line) => `${line}.`) : []),
    ...(kept.length ? [`${skippedLine(ctx, kept)} ${kept.length === 1 ? "stays closed because of /lock; unlock it on its own" : "stay closed because of /lock; unlock them on their own"}.`] : []),
  ];
  const ends = ids.length ? `end the lockdown: open ${plural(ids.length, "channel")} again` : "end the lockdown (its channels stay closed by /lock)";
  return {
    input: { action, reason, minutes: 0, until: null, before: null, only },
    summary: on ? `lock ${plural(ids.length, "public channel")}` : ends,
    risk: on ? "low" : "confirm",
    // no count: how many channels it touches is in the summary and the effect, and it must never look like a long job
    targets: [target(ctx, action)],
    ...(reason ? { text: reason } : {}),
    warnings,
    effect: on
      ? stepEffect({ raises: true, fanout: ids.length })
      : // the lines name only the first channels; gains stands for every one that opens
        stepEffect({ lowers: true, restores: true, fanout: Math.max(1, ids.length), access, gains: shortHash([...ids].sort().join(",")) }),
  };
}

async function runLockdown(ctx: ToolContext, plan: SecurityPlan): Promise<{ summary: string; ids: string[] }> {
  const on = plan.action === "lockdown";
  const may = manageable(ctx);
  const only = plan.only ? new Set(plan.only) : null;
  // read before it runs: the lockdown rewrites the record these come from
  const channels = lockdownChannels(ctx, on ? "lockdown" : "end_lockdown", plan.only);
  const more = on ? leftLine(ctx, channels) : [];
  const locks = on ? null : await lockedOnTheirOwn(ctx);
  const result = await lockdownGuild(ctx.client, ctx.guild, on ? "on" : "off", plan.reason || null, ctx.member.user.tag, {
    include: (channel) => (!only || only.has(channel.id)) && may(channel),
    auditReason: auditReason(ctx.auditReason, plan.reason),
  });
  if (!result.ok) throw new ToolRefusal("drift", result.error);
  const kept = channels.ids.filter((id) => locks?.has(id) && !result.channelIds.includes(id) && !result.failedIds.includes(id));
  if (!result.count && !kept.length) throw new ToolRefusal("bot_permission", `Discord refused every channel, so nothing was ${on ? "locked" : "opened"}.`);
  // an undo leaves the other channels alone on purpose: only what this person can't manage is worth saying
  const skipped = result.skippedIds.filter((id) => !only || only.has(id));
  const left = skipped.length ? ` · skipped ${skipped.length} you or ZARU can't manage: ${skippedLine(ctx, skipped)}` : "";
  const refused = result.failedIds.length ? ` · Discord refused ${result.failedIds.length}: ${skippedLine(ctx, result.failedIds)}` : "";
  const open = on ? "; threads, forums and voice chats stay open" : "";
  const closed = kept.length ? ` · ${kept.length} ${kept.length === 1 ? "stays" : "stay"} closed by /lock: ${skippedLine(ctx, kept)}` : "";
  const also = [...more, ...(on ? stillWritesLine(ctx, result.channelIds) : [])].map((line) => ` · ${line}`).join("");
  const over = !result.count && !skipped.length && !result.failedIds.length;
  const did = over ? "ended the lockdown" : `${on ? "locked" : "opened"} ${plural(result.count, "channel")}`;
  return { summary: `${did}${open}${closed}${also}${left}${refused}`, ids: result.channelIds };
}

// ───────────────────────────────────────────────────────────── Discord's incident actions

/** `off`: invites paused without an end time, a server setting of its own */
type Pauses = { invites: Date | null; dms: Date | null; off: boolean };

/** the pauses in force now, straight from Discord: the cached ones may be hours old */
async function livePauses(ctx: ToolContext): Promise<Pauses> {
  const future = (at: string | number | Date | null | undefined): Date | null => {
    const date = at ? new Date(at) : null;
    return date && date.getTime() > Date.now() ? date : null;
  };
  try {
    const { incidents_data: data, features } = (await ctx.client.rest.get(Routes.guild(ctx.guild.id))) as APIGuild;
    return { invites: future(data?.invites_disabled_until), dms: future(data?.dms_disabled_until), off: !!features?.includes(GuildFeature.InvitesDisabled) };
  } catch {
    throw new ToolRefusal("not_found", "I couldn't check what is paused right now; try again in a moment.");
  }
}

const isInvites = (action: SecurityName) => action === "pause_invites" || action === "resume_invites";
const pauseWord = (action: SecurityName) => (isInvites(action) ? "invites" : "direct messages between members");

async function preparePause(ctx: ToolContext, action: SecurityName, opts: { hours: number; until?: Date; reason: string }): Promise<Prepared<SecurityPlan>> {
  const live = await livePauses(ctx);
  const now = isInvites(action) ? live.invites : live.dms;
  const base = { action, reason: opts.reason, minutes: 0, only: null };
  if (LOWERS.has(action)) {
    // also with a pause on top of it: ending that one alone would change nothing
    if (isInvites(action) && ctx.settings.moderation.raidMode) throw new ToolRefusal("invalid", "Raid mode is what keeps invites off: raid_mode_off ends it.");
    if (!now && isInvites(action) && live.off) throw new ToolRefusal("invalid", "Someone paused invites without an end time, which I don't lift; switch them on again in Discord.");
    if (!now) throw new ToolRefusal("invalid", `${isInvites(action) ? "Invites aren't" : "Direct messages aren't"} paused.`);
    return {
      input: { ...base, until: null, before: now.toISOString() },
      summary: `let ${pauseWord(action)} work again (paused until ${stamp(now)})`,
      risk: "confirm",
      targets: [target(ctx, action)],
      ...(isInvites(action) && live.off ? { warnings: ["Someone also switched invites off in Discord, which I don't lift, so they stay off."] } : {}),
      effect: stepEffect({ lowers: true }),
    };
  }
  // counted from the request, so the check right before it runs names the same time
  const until = opts.until ?? new Date(ctx.askedAt + (opts.hours || DEFAULT_PAUSE_HOURS) * HOUR_MS);
  if (now && now.getTime() >= until.getTime() - CLOCK_SLACK_MS) throw new ToolRefusal("invalid", `${isInvites(action) ? "Invites are" : "Direct messages are"} already paused until ${stamp(now)}.`);
  return {
    input: { ...base, until: until.toISOString(), before: now?.toISOString() ?? null },
    summary: `pause ${pauseWord(action)} until ${stamp(until)}`,
    risk: "low",
    targets: [target(ctx, action)],
    effect: stepEffect({ raises: true }),
  };
}

/** sets one pause and sends the other one's time along, so it stays as it is; returns what was in force right before */
async function setPause(ctx: ToolContext, action: SecurityName, until: Date | null): Promise<Pauses> {
  const live = await livePauses(ctx);
  const invites = isInvites(action) ? until : live.invites;
  const dms = isInvites(action) ? live.dms : until;
  await ctx.guild.setIncidentActions({ invitesDisabledUntil: invites, dmsDisabledUntil: dms });
  return live;
}

// ───────────────────────────────────────────────────────────── raid mode

/** what raid mode's end does to joins and invites: a pause of its own, or one set by hand in Discord, keeps invites off */
function afterRaid(pauses: Pauses | null, stillOff: boolean): string {
  if (stillOff) return "joins work again, but invites are still off; switch them on again in Discord";
  return pauses?.invites ? `joins work again; invites stay paused until ${stamp(pauses.invites)}` : "joins and invites work again";
}

async function prepareRaid(ctx: ToolContext, action: "raid_mode_on" | "raid_mode_off", minutes: number, reason: string): Promise<Prepared<SecurityPlan>> {
  const mod = ctx.settings.moderation;
  const on = action === "raid_mode_on";
  if (on && mod.raidMode) throw new ToolRefusal("invalid", `Raid mode is already on${mod.raidModeUntil ? ` until ${stamp(new Date(mod.raidModeUntil))}` : ""}.`);
  if (!on && !mod.raidMode) throw new ToolRefusal("invalid", "Raid mode isn't on.");
  const pauses = on ? null : await livePauses(ctx).catch(() => null);
  return {
    input: { action, reason, minutes: on ? minutes : 0, until: on ? null : mod.raidModeUntil, before: null, only: null },
    summary: on ? `turn raid mode on for ${minutes} min: new joins are turned away and invites pause` : `turn raid mode off: ${afterRaid(pauses, false)}`,
    risk: on ? "low" : "confirm",
    targets: [target(ctx, action)],
    effect: on ? stepEffect({ raises: true }) : stepEffect({ lowers: true }),
  };
}

// ───────────────────────────────────────────────────────────── run

const undoSchema = z
  .object({
    action: z.enum(ACTIONS),
    /** the end of the pause or raid mode this step set, or that it switched off */
    until: z.string().nullable(),
    /** the pause that was there before a longer one replaced it */
    before: z.string().nullable(),
    channelIds: z.array(z.string()).max(200),
  })
  .strict();
type SecurityUndo = z.infer<typeof undoSchema>;

const INVERSE: Record<SecurityName, SecurityName> = {
  lockdown: "end_lockdown",
  end_lockdown: "lockdown",
  raid_mode_on: "raid_mode_off",
  raid_mode_off: "raid_mode_on",
  pause_invites: "resume_invites",
  resume_invites: "pause_invites",
  pause_dms: "resume_dms",
  resume_dms: "pause_dms",
};

const UNDO_WORDS: Record<SecurityName, string> = {
  lockdown: "lock those channels again",
  end_lockdown: "open those channels again",
  raid_mode_on: "turn raid mode back on",
  raid_mode_off: "turn raid mode off",
  pause_invites: "pause invites again",
  resume_invites: "let invites work again",
  pause_dms: "pause member DMs again",
  resume_dms: "let member DMs work again",
};

async function run(ctx: ToolContext, plan: SecurityPlan, warnings: readonly string[]): Promise<ToolOutcome> {
  const undo = (data: Partial<SecurityUndo>): UndoPlan => {
    const action = INVERSE[plan.action];
    return { tool: "security_action", data: { action, until: null, before: null, channelIds: [], ...data }, summary: UNDO_WORDS[action], fidelity: "full" };
  };
  switch (plan.action) {
    case "lockdown":
    case "end_lockdown": {
      const done = await runLockdown(ctx, plan);
      return { ok: true, summary: done.summary, sensitive: false, ...(done.ids.length ? { undo: undo({ channelIds: done.ids }) } : {}) };
    }
    case "raid_mode_on": {
      await legacy(ctx, "raid_mode", { enabled: true, minutes: plan.minutes }, { reason: plan.reason });
      const { raidModeUntil } = (await ctx.client.guildConfig.get(ctx.guild.id)).settings.moderation;
      // raid mode goes on also when Discord refuses the invite pause
      const paused = ctx.guild.features.includes(GuildFeature.InvitesDisabled);
      return { ok: true, summary: `raid mode is on for ${plan.minutes} min: new joins are turned away${paused ? " and invites are paused" : ", but invites could not be paused"}`, sensitive: false, undo: undo({ until: raidModeUntil }) };
    }
    case "raid_mode_off": {
      await legacy(ctx, "raid_mode", { enabled: false }, { reason: plan.reason });
      // raid mode is off by now, whether or not this can be read
      const pauses = await livePauses(ctx).catch(() => null);
      return { ok: true, summary: `raid mode is off: ${afterRaid(pauses, pauses?.off ?? ctx.guild.features.includes(GuildFeature.InvitesDisabled))}`, sensitive: false, undo: undo({ until: plan.until }) };
    }
    case "pause_invites":
    case "pause_dms": {
      const until = new Date(plan.until!);
      // a card may be approved late: the time asked for is over by then
      if (until.getTime() <= Date.now()) throw new ToolRefusal("drift", "The time that pause was meant for is over; ask again.");
      await setPause(ctx, plan.action, until);
      return { ok: true, summary: `${pauseWord(plan.action)} are paused until ${stamp(until)}${warnings.length ? `. ${warnings.join(" ")}` : ""}`, sensitive: false, undo: undo({ until: plan.until, before: plan.before }) };
    }
    case "resume_invites":
    case "resume_dms": {
      // an undo of a longer pause goes back to the shorter one it replaced
      const earlier = plan.until ? new Date(plan.until) : null;
      const back = earlier && earlier.getTime() > Date.now() ? earlier : null;
      const { off } = await setPause(ctx, plan.action, back);
      const open = off && isInvites(plan.action) ? "the pause on invites is over, but they are still off: someone switched them off in Discord, which I don't lift" : `${pauseWord(plan.action)} work again`;
      return { ok: true, summary: back ? `${pauseWord(plan.action)} are paused until ${stamp(back)} again, as before` : open, sensitive: false, undo: undo({ until: plan.before }) };
    }
  }
}

export const securityAction: AgentTool<SecurityInput, SecurityPlan> = {
  name: "security_action",
  group: "security",
  description:
    "Server-wide emergency switches: lockdown and end_lockdown (lock every public channel you can manage, and put it back), raid_mode_on and raid_mode_off (turn away new joins and pause invites), pause_invites, resume_invites, pause_dms and resume_dms (Discord's incident actions, up to 24 hours). Turning protection on runs at once and needs a mod; turning it off needs an admin and goes on the approval card.",
  inputSchema: toolSchema({
    action: p.str("Which switch", ACTIONS),
    hours: p.int("raid_mode_on, pause_invites, pause_dms: how many hours, 1 to 24. 0 when the asker gave no time (raid mode 30 minutes, a pause 1 hour) and for the other actions"),
    reason: p.str("Why, in the asker's words, up to 200 characters. A lockdown posts it in every locked channel. Empty when they gave none"),
  }),
  input: z.object({ action: lowerEnum(ACTIONS), hours: z.number().int().min(0).max(24, "at most 24 hours"), reason: z.string().max(MAX_REASON, "at most 200 characters") }).strict(),
  strict: true,
  modes: ["agent"],
  minRank: "mod",
  askerPerms: [],
  botPerms: [],
  risk: "low",
  commands: commandFamily("raid"),
  targetRule: "none",
  mfa: true,
  status: () => "Changing the server's protection",
  async prepare(input, ctx) {
    requireActor(ctx, input.action);
    const reason = input.reason.trim() ? checkPostText(ctx, oneLine(input.reason, MAX_REASON)) : "";
    switch (input.action) {
      case "lockdown":
      case "end_lockdown":
        return prepareLockdown(ctx, input.action, reason, null);
      case "raid_mode_on":
      case "raid_mode_off":
        return prepareRaid(ctx, input.action, input.hours ? input.hours * 60 : DEFAULT_RAID_MINUTES, reason);
      default:
        return preparePause(ctx, input.action, { hours: input.hours, reason });
    }
  },
  execute: ({ input, warnings }, ctx) => run(ctx, input, input.action === "lockdown" ? [] : (warnings ?? [])),
  /** putting a protection back on runs at once; taking one off again needs an admin and a card, whoever turned it on (Q11) */
  async prepareUndo(data, ctx): Promise<Prepared> {
    const plan = readUndo(undoSchema, data);
    const { action } = plan;
    requireActor(ctx, action);
    const mod = ctx.settings.moderation;
    await requireLatest(ctx, [target(ctx, action).id]);
    let prepared: Prepared<SecurityPlan>;
    if (action === "lockdown" || action === "end_lockdown") {
      if (action === "end_lockdown" && !plan.channelIds.some((id) => mod.lockdownChannelIds.includes(id))) throw driftSince("that lockdown has already ended");
      prepared = await prepareLockdown(ctx, action, "", plan.channelIds);
    } else if (action === "raid_mode_off") {
      if (!mod.raidMode) throw driftSince("raid mode is already off");
      if (plan.until !== mod.raidModeUntil) throw driftSince("raid mode was set again");
      prepared = await prepareRaid(ctx, action, 0, "");
    } else if (action === "raid_mode_on") {
      const left = plan.until ? Math.ceil((Date.parse(plan.until) - Date.now()) / 60_000) : DEFAULT_RAID_MINUTES;
      if (!(left > 0)) throw new ToolRefusal("drift", "Raid mode would be over by now anyway.");
      prepared = await prepareRaid(ctx, action, left, "");
    } else if (action === "pause_invites" || action === "pause_dms") {
      const until = new Date(plan.until ?? 0);
      if (!(until.getTime() > Date.now())) throw new ToolRefusal("drift", "That pause would be over by now anyway.");
      if (until.getTime() > Date.now() + DAY_MS) throw new ToolRefusal("drift", "Discord only takes pauses up to 24 hours.");
      prepared = await preparePause(ctx, action, { hours: 0, until, reason: "" });
    } else {
      prepared = await preparePause(ctx, action, { hours: 0, reason: "" });
      const live = Date.parse(prepared.input.before ?? "");
      if (!plan.until || Math.abs(live - Date.parse(plan.until)) > CLOCK_SLACK_MS) throw driftSince("the pause was set to another time");
      const earlier = plan.before && Date.parse(plan.before) > Date.now() ? plan.before : null;
      if (earlier) prepared = { ...prepared, input: { ...prepared.input, until: earlier }, summary: `pause ${pauseWord(action)} only until ${stamp(new Date(earlier))} again` };
    }
    return { ...prepared, input: prepared.input as unknown as JsonObject };
  },
  async undo(prepared, ctx): Promise<ToolOutcome> {
    const { undo: _again, ...outcome } = await run(ctx, prepared.input as unknown as SecurityPlan, []);
    return outcome;
  },
};
