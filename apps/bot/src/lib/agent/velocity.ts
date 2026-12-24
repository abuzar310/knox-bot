// The agent's own brakes (design.md §4.3). Anti-nuke skips ZARU's own executor and the requester approves their own
// cards, so every AI write is counted per affected item against the person whose authority runs it, from Postgres
// (restarts don't reset anything). A per-minute trip puts a hold on that person until the guild owner lifts it, except
// that only making channels or roles waits instead; an hourly ceiling refuses more of that kind for the rest of the
// hour; a whole plan over one person's limits is refused before its card. Only the Discord guild owner is exempt:
// co-owners mapped to owner rank are counted like anyone.
import { ActionRowBuilder, ButtonBuilder, ButtonStyle, EmbedBuilder } from "discord.js";
import type { GuildSettings } from "@knox/config";
import { streamChannelId } from "../log-target.js";
import { logger } from "../../logger.js";
import { ToolRefusal } from "./errors.js";
import type { HoldRow, ToolContext, VelocityCharge, VelocityKind } from "./types.js";

/**
 * Limits per kind. perMinute is the established count per minute (over it: a hold); perMinuteFresh is the per-minute
 * count of fresh targets for the kinds that tell them apart (ban, kick, punish); perHour are the hourly ceilings.
 * Kinds that don't tell fresh from established compare their total with perMinute and perHour.established.
 */
export type VelocityLimits = { perMinute: number | null; perHour: { established: number; fresh: number } | null; perMinuteFresh?: number | null };

export const VELOCITY_KINDS: readonly VelocityKind[] = ["ban", "kick", "punish", "channel", "channel_delete", "thread", "role", "role_delete", "webhook", "messages", "grant", "members", "dm"];
/** kinds whose fresh targets (raid accounts) have their own, higher limits */
const FRESH_KINDS: ReadonlySet<VelocityKind> = new Set(["ban", "kick", "punish"]);

/** how many people one card may ban and kick, for the server owner and for everyone else */
export const CARD_BAN_MAX = { owner: 200, others: 10 } as const;

const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;

/** anti-nuke's defaults: L for each kind it watches */
const NUKE_DEFAULTS = { ban: 5, kick: 5, channel: 4, role: 4, webhook: 3 } as const;

function nukeLimit(settings: GuildSettings, kind: keyof typeof NUKE_DEFAULTS): number {
  const mod = settings.moderation;
  const guildValue =
    kind === "ban" ? mod.antiNukeBanLimit : kind === "kick" ? mod.antiNukeKickLimit : kind === "channel" ? mod.antiNukeChannelLimit : kind === "role" ? mod.antiNukeRoleLimit : mod.antiNukeWebhookLimit;
  const fallback = NUKE_DEFAULTS[kind];
  // a limit of 0 means the default, never "unlimited"; the lower of the guild's value and the default wins
  if (!mod.antiNuke || !Number.isFinite(guildValue) || guildValue <= 0) return fallback;
  return Math.min(guildValue, fallback);
}

/** limits per kind for this guild: per-minute ones follow anti-nuke (min of the guild's limit and the default; 0 means the default) */
export function velocityLimits(settings: GuildSettings): Record<VelocityCharge["kind"], VelocityLimits> {
  const below = (kind: keyof typeof NUKE_DEFAULTS) => Math.max(0, nukeLimit(settings, kind) - 1);
  const flat = (n: number) => ({ established: n, fresh: n });
  return {
    ban: { perMinute: below("ban"), perMinuteFresh: 30, perHour: { established: 20, fresh: 200 } },
    kick: { perMinute: below("kick"), perMinuteFresh: 30, perHour: { established: 20, fresh: 200 } },
    punish: { perMinute: 10, perMinuteFresh: 30, perHour: { established: 40, fresh: 200 } },
    channel: { perMinute: below("channel"), perHour: flat(10) },
    channel_delete: { perMinute: null, perHour: flat(5) },
    // apart from channels: starting threads must not use up the room for a lock or a new channel
    thread: { perMinute: null, perHour: flat(30) },
    role: { perMinute: below("role"), perHour: flat(10) },
    role_delete: { perMinute: null, perHour: flat(5) },
    messages: { perMinute: null, perHour: flat(2_000) },
    grant: { perMinute: 3, perHour: flat(10) },
    members: { perMinute: null, perHour: flat(1_000) },
    // wave 2: webhook creation and member DMs
    webhook: { perMinute: below("webhook"), perHour: flat(5) },
    dm: { perMinute: 3, perHour: flat(5) },
  };
}

type Counts = { established: number; fresh: number };
type Sums = Partial<Record<VelocityKind, Counts>>;

const WORDS: Record<VelocityKind, [string, string]> = {
  ban: ["ban", "bans"],
  kick: ["kick", "kicks"],
  punish: ["punishment (warn, timeout, quarantine, voice mute or role removal)", "punishments (warns, timeouts, quarantines, voice mutes, role removals)"],
  channel: ["channel created or deleted", "channels created or deleted"],
  channel_delete: ["channel delete", "channel deletes"],
  thread: ["thread", "threads"],
  role: ["role created or deleted", "roles created or deleted"],
  role_delete: ["role delete", "role deletes"],
  messages: ["deleted message", "deleted messages"],
  grant: ["dangerous permission given", "dangerous permissions given"],
  members: ["member changed by a mass role change", "members changed by mass role changes"],
  webhook: ["webhook", "webhooks"],
  dm: ["DM", "DMs"],
};

function words(kind: VelocityKind, n: number): string {
  return `${n} ${WORDS[kind][n === 1 ? 0 : 1]}`;
}

function sumCharges(charges: readonly VelocityCharge[]): Sums {
  const sums: Sums = {};
  for (const charge of charges) {
    const established = Math.max(0, Math.floor(charge.established || 0));
    const fresh = Math.max(0, Math.floor(charge.fresh || 0));
    if (!established && !fresh) continue;
    const entry = sums[charge.kind] ?? { established: 0, fresh: 0 };
    entry.established += established;
    entry.fresh += fresh;
    sums[charge.kind] = entry;
  }
  return sums;
}

function add(a: Counts | undefined, b: Counts): Counts {
  return { established: (a?.established ?? 0) + b.established, fresh: (a?.fresh ?? 0) + b.fresh };
}

type Over = { limit: number; count: number; which: "established" | "fresh" | "total" };

/** which per-minute limit these counts pass, if any: the number allowed and the count that passed it */
function overMinute(kind: VelocityKind, limits: VelocityLimits, counts: Counts): Over | null {
  if (FRESH_KINDS.has(kind)) {
    if (limits.perMinute !== null && counts.established > limits.perMinute) return { limit: limits.perMinute, count: counts.established, which: "established" };
    const fresh = limits.perMinuteFresh ?? null;
    if (fresh !== null && counts.fresh > fresh) return { limit: fresh, count: counts.fresh, which: "fresh" };
    return null;
  }
  const total = counts.established + counts.fresh;
  return limits.perMinute !== null && total > limits.perMinute ? { limit: limits.perMinute, count: total, which: "total" } : null;
}

function overHour(kind: VelocityKind, limits: VelocityLimits, counts: Counts): Over | null {
  if (!limits.perHour) return null;
  if (FRESH_KINDS.has(kind)) {
    if (counts.established > limits.perHour.established) return { limit: limits.perHour.established, count: counts.established, which: "established" };
    if (counts.fresh > limits.perHour.fresh) return { limit: limits.perHour.fresh, count: counts.fresh, which: "fresh" };
    return null;
  }
  const total = counts.established + counts.fresh;
  return total > limits.perHour.established ? { limit: limits.perHour.established, count: total, which: "total" } : null;
}

function part(counts: Counts, which: Over["which"]): number {
  return which === "established" ? counts.established : which === "fresh" ? counts.fresh : counts.established + counts.fresh;
}

const CANT_CHECK = "I can't check my safety limits right now, so I won't do that; try again in a minute.";

/**
 * How many more targets of this kind the requester may act on right now: the lower of what the minute and the hour
 * leave, for long-time members and for new accounts. Infinity for the guild owner. Reads only; refuses when it can't
 */
export async function roomLeft(ctx: ToolContext, kind: "ban" | "kick" | "punish"): Promise<Counts> {
  const requesterId = ctx.member.id;
  if (requesterId === ctx.guild.ownerId) return { established: Infinity, fresh: Infinity };
  const { perMinute, perMinuteFresh, perHour } = velocityLimits(ctx.settings)[kind];
  const now = Date.now();
  let minute: Sums;
  let hour: Sums;
  try {
    minute = await ctx.store.velocity.sum(ctx.guild.id, requesterId, new Date(now - MINUTE_MS));
    hour = await ctx.store.velocity.sum(ctx.guild.id, requesterId, new Date(now - HOUR_MS));
  } catch {
    throw new ToolRefusal("limit", CANT_CHECK);
  }
  const left = (which: keyof Counts, aMinute: number | null | undefined): number =>
    Math.max(0, Math.min((aMinute ?? Infinity) - (minute[kind]?.[which] ?? 0), (perHour?.[which] ?? Infinity) - (hour[kind]?.[which] ?? 0)));
  return { established: left("established", perMinute), fresh: left("fresh", perMinuteFresh) };
}

function heldRefusal(hold: HoldRow): ToolRefusal {
  return new ToolRefusal("held", `Your AI actions are paused since <t:${Math.floor(hold.createdAt.getTime() / 1000)}:R> (${hold.reason}). Only the server owner can lift it.`);
}

/** the hold alert: one mod-log post and one DM to the guild owner, each with a [Lift] button (handled by cards) */
async function alertHold(ctx: ToolContext, hold: HoldRow, line: string): Promise<void> {
  const guild = ctx.guild;
  const text = `${line}\nEvery AI action they ask for, approve or undo is refused until the server owner presses **Lift**.`;
  const embed = new EmbedBuilder().setColor(0xff3b30).setTitle("🛑 ZARU paused someone's AI actions").setDescription(text).setFooter({ text: `hold #${hold.id}` }).setTimestamp(new Date());
  const button = (customId: string) => new ActionRowBuilder<ButtonBuilder>().addComponents(new ButtonBuilder().setCustomId(customId).setLabel("Lift").setStyle(ButtonStyle.Danger));
  const channelId = streamChannelId(ctx.settings, "mod");
  if (channelId) {
    const channel = await guild.channels.fetch(channelId).catch(() => null);
    if (channel?.isTextBased()) {
      await channel
        .send({ embeds: [embed], components: [button(`knox:ai:lift:${hold.id}`)], allowedMentions: { parse: [] } })
        .catch((err: unknown) => logger.debug({ err, guildId: guild.id }, "hold alert post failed"));
    }
  }
  const owner = await guild.fetchOwner().catch(() => null);
  // a DM has no guild of its own, so its button carries the guild id
  await owner
    ?.send({ content: `🛑 **${guild.name}:** ${text}`, components: [button(`knox:ai:lift:${hold.id}:${guild.id}`)], allowedMentions: { parse: [] } })
    .catch((err: unknown) => logger.debug({ err, guildId: guild.id }, "hold alert DM failed"));
}

/**
 * Under the requester's lock: the guild owner passes; a held requester is refused ("held"); a per-hour ceiling refuses
 * ("limit"); a per-minute limit puts a hold on the requester, DMs the guild owner, posts to the mod log and refuses.
 * Otherwise records the charges (a reservation) and returns.
 */
export async function checkVelocity(ctx: ToolContext, charges: readonly VelocityCharge[]): Promise<void> {
  const guildId = ctx.guild.id;
  const requesterId = ctx.member.id;
  if (requesterId === ctx.guild.ownerId) return;
  const sums = sumCharges(charges);
  const kinds = Object.keys(sums) as VelocityKind[];
  let hold: HoldRow | null;
  try {
    hold = await ctx.store.holds.active(guildId, requesterId);
  } catch {
    throw new ToolRefusal("limit", CANT_CHECK);
  }
  if (hold) throw heldRefusal(hold);
  if (!kinds.length) return;
  const limits = velocityLimits(ctx.settings);

  // a step that alone passes a per-minute limit is too big for one person, not a burst: refused without a hold
  for (const kind of kinds) {
    const over = overMinute(kind, limits[kind], sums[kind]!);
    if (over) {
      throw new ToolRefusal("limit", `That step is ${words(kind, over.count)}; one person can do ${over.limit} a minute through ZARU here. The server owner can do it.`);
    }
  }

  const now = Date.now();
  let minute: Sums;
  let hour: Sums;
  try {
    minute = await ctx.store.velocity.sum(guildId, requesterId, new Date(now - MINUTE_MS));
    hour = await ctx.store.velocity.sum(guildId, requesterId, new Date(now - HOUR_MS));
  } catch {
    throw new ToolRefusal("limit", CANT_CHECK);
  }

  // a burst: hold the requester until the guild owner lifts it (as anti-nuke would stop them)
  for (const kind of kinds) {
    const over = overMinute(kind, limits[kind], add(minute[kind], sums[kind]!));
    if (!over) continue;
    // making several channels or roles is how a server is set up: that waits, unless this minute deletes some too
    if (kind === "channel" || kind === "role") {
      const mixed = !!sums[`${kind}_delete`] || !!minute[`${kind}_delete`];
      if (!mixed) throw new ToolRefusal("limit", `ZARU makes ${over.limit} ${kind === "channel" ? "channels" : "roles"} a minute for one person; ask again in a minute for the rest.`);
    }
    const line = `ZARU paused AI actions asked by <@${requesterId}>: ${words(kind, over.count)} in a minute (the limit is ${over.limit}).`;
    try {
      const added = await ctx.store.holds.add({ guildId, userId: requesterId, reason: `${words(kind, over.count)} in a minute` });
      await alertHold(ctx, added, line);
    } catch (err) {
      ctx.log.error({ err, guildId, requesterId }, "could not record a velocity hold");
    }
    ctx.log.warn({ guildId, requesterId, kind, count: over.count, limit: over.limit }, "velocity hold");
    throw new ToolRefusal("held", `That's more ${WORDS[kind][1]} in a minute than ZARU does for one person, so your AI actions are paused until the server owner lifts it.`);
  }

  // an hourly ceiling: no more of that kind this hour
  for (const kind of kinds) {
    const over = overHour(kind, limits[kind], add(hour[kind], sums[kind]!));
    if (over) {
      throw new ToolRefusal("limit", `That's the hourly limit for ${WORDS[kind][1]} through ZARU (${over.limit} an hour for one person); the server owner can do more.`);
    }
  }

  try {
    await ctx.store.velocity.record({ guildId, requesterId, charges: kinds.map((kind) => ({ kind, ...sums[kind]! })), actionId: null });
  } catch {
    throw new ToolRefusal("limit", CANT_CHECK);
  }
}

/**
 * A whole plan, before its card is stored and again before Approve runs step 1 (design.md §4.3): the guild owner passes;
 * a held requester is refused ("held"); charges that alone pass a per-minute limit, bans and kicks of more people than
 * one card takes, and charges that with the requester's last hour pass an hourly ceiling are refused ("limit"). Records
 * nothing: each step is still counted by checkVelocity.
 */
export async function checkPlanVelocity(ctx: ToolContext, charges: readonly VelocityCharge[]): Promise<void> {
  const guildId = ctx.guild.id;
  const requesterId = ctx.member.id;
  if (requesterId === ctx.guild.ownerId) return;
  let hold: HoldRow | null;
  try {
    hold = await ctx.store.holds.active(guildId, requesterId);
  } catch {
    throw new ToolRefusal("limit", CANT_CHECK);
  }
  if (hold) throw heldRefusal(hold);
  const sums = sumCharges(charges);
  const kinds = Object.keys(sums) as VelocityKind[];
  if (!kinds.length) return;
  const limits = velocityLimits(ctx.settings);
  for (const kind of kinds) {
    const over = overMinute(kind, limits[kind], sums[kind]!);
    if (over) throw new ToolRefusal("limit", `That plan has ${words(kind, over.count)}; one person can do ${over.limit} a minute through ZARU. The server owner can do it.`);
  }
  // whichever tools they come from, and new accounts too
  const removed = (["ban", "kick"] as const).reduce((n, kind) => n + part(sums[kind] ?? { established: 0, fresh: 0 }, "total"), 0);
  if (removed > CARD_BAN_MAX.others) throw new ToolRefusal("limit", `That plan bans or kicks ${removed} people; one card takes ${CARD_BAN_MAX.others}. Ask for ${CARD_BAN_MAX.others} first and for the rest once they are done.`);
  let hour: Sums;
  try {
    hour = await ctx.store.velocity.sum(guildId, requesterId, new Date(Date.now() - HOUR_MS));
  } catch {
    throw new ToolRefusal("limit", CANT_CHECK);
  }
  for (const kind of kinds) {
    const planned = sums[kind]!;
    const over = overHour(kind, limits[kind], add(hour[kind], planned));
    if (!over) continue;
    const inPlan = part(planned, over.which);
    const already = over.count - inPlan;
    const history = already > 0 ? ` and you had ${words(kind, already)} in the last hour` : "";
    throw new ToolRefusal("limit", `That plan has ${words(kind, inPlan)}${history}; one person can do ${over.limit} an hour through ZARU. The server owner can do it.`);
  }
}
