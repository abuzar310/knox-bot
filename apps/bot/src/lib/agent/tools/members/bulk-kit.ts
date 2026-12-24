// What members_bulk stands on (design-wave2.md §7.5): who may do it, who is never touched, who counts as new, how many
// one card takes, and reading many members from Discord instead of from what ZARU remembers.
import { PermissionFlagsBits, SnowflakeUtil, type GuildMember } from "discord.js";
import { and, eq, gte, inArray } from "drizzle-orm";
import { memberDailyMessages } from "@knox/db";
import { keptRoleAbove } from "../../../role-guard.js";
import { dayKeyAgo } from "../../../stats.js";
import { aiReadSlot } from "../../batch.js";
import { ToolRefusal } from "../../errors.js";
import { commandFamily, isStaffMember, missingPermsLine, requireCommands } from "../../gate.js";
import { discordCode, isFresh } from "../../resolve.js";
import type { CreatedRegistry, PermissionKey, ToolContext, VelocityCharge } from "../../types.js";
import { CARD_BAN_MAX, roomLeft, velocityLimits } from "../../velocity.js";
import { isServerOwner, joinAnd, mentions, plural, rowsOf } from "./shared.js";

export type BulkAction = "ban" | "kick" | "timeout";
/** the kind a step on these people is counted as */
export const KIND = { ban: "ban", kick: "kick", timeout: "punish" } as const satisfies Record<BulkAction, VelocityCharge["kind"]>;

/** people in one bulk timeout by anyone but the server owner */
const TIMEOUT_MAX = { fresh: 25, established: 10 } as const;
/** a bulk step leaves this much of the minute for single bans, so nobody is paused in the middle of a raid */
const KEEP_FREE = 5;

// ───────────────────────────────────────────────────────────── who may do it

const NEEDS: Record<BulkAction, { perm: PermissionKey; commands: readonly string[] }> = {
  ban: { perm: "BanMembers", commands: commandFamily("ban") },
  kick: { perm: "KickMembers", commands: commandFamily("kick") },
  timeout: { perm: "ModerateMembers", commands: commandFamily("mute") },
};

/** for whoever runs it now: no /safety deny on the action's commands, their own permission and ZARU's */
export function requireAction(ctx: ToolContext, action: BulkAction): void {
  const { perm, commands } = NEEDS[action];
  requireCommands(ctx, commands);
  if (!isServerOwner(ctx) && !ctx.member.permissions.has(PermissionFlagsBits[perm])) throw new ToolRefusal("asker_permission", missingPermsLine("asker", [perm], "server"));
  if (!ctx.me.permissions.has(PermissionFlagsBits[perm])) throw new ToolRefusal("bot_permission", missingPermsLine("bot", [perm], "server"));
}

// ───────────────────────────────────────────────────────────── who is left out

/** why someone isn't touched. "old": here a while, and more of them than one person may do; "gone": not on the server */
export type LeftOut = "staff" | "bot" | "above" | "protected" | "longer" | "old" | "gone" | "banned" | "queued";

/** when the member's running timeout ends, or null */
export function timeoutEnd(member: { communicationDisabledUntilTimestamp: number | null }): number | null {
  const end = member.communicationDisabledUntilTimestamp;
  return end !== null && end > Date.now() ? end : null;
}

/** why this member is left alone, or null. `until`: the end a new timeout would have; a bulk one never shortens a running one */
export function whyNot(ctx: ToolContext, member: GuildMember, until?: number): LeftOut | null {
  if (member.user.bot) return "bot";
  if (member.id === ctx.guild.ownerId || member.id === ctx.member.id || isStaffMember(member, rowsOf(ctx))) return "staff";
  const { highest } = ctx.member.roles;
  if (!isServerOwner(ctx) && (highest.comparePositionTo(member.roles.highest) <= 0 || keptRoleAbove(member, highest))) return "above";
  if (ctx.me.roles.highest.comparePositionTo(member.roles.highest) <= 0) return "above";
  if (ctx.settings.features.protectedRoleIds.some((id) => member.roles.cache.has(id))) return "protected";
  if (until !== undefined && (timeoutEnd(member) ?? 0) > until) return "longer";
  return null;
}

const LEFT_WORDS: Record<LeftOut, (n: number) => string> = {
  staff: (n) => `${n} staff`,
  bot: (n) => plural(n, "bot"),
  above: (n) => `${n} at or above you or ZARU`,
  protected: (n) => `${n} with a protected role`,
  longer: (n) => `${n} timed out for longer already`,
  old: (n) => `${n} who ${n === 1 ? "has" : "have"} been here a while`,
  gone: (n) => `${n} who ${n === 1 ? "isn't" : "aren't"} here`,
  banned: (n) => `${n} banned already`,
  queued: (n) => `${n} already on this card`,
};
/** these are named: someone may want to look at them one by one */
const NAMED: ReadonlySet<LeftOut> = new Set<LeftOut>(["staff", "above", "protected"]);

/** the people a step passes over, by reason */
export class Skipped {
  private readonly by = new Map<LeftOut, string[]>();

  add(why: LeftOut, ...ids: string[]): void {
    if (ids.length) this.by.set(why, [...(this.by.get(why) ?? []), ...ids]);
  }
  count(): number {
    return [...this.by.values()].reduce((n, ids) => n + ids.length, 0);
  }
  /** "3 staff (<@1>, <@2> and <@3>) and 1 bot"; `named: false` leaves the mentions out */
  words(named = true): string {
    return joinAnd([...this.by].filter(([why]) => !named || why !== "old").map(([why, ids]) => `${LEFT_WORDS[why](ids.length)}${named && NAMED.has(why) ? ` (${mentions(ids, "@", 5)})` : ""}`));
  }
  /** what the card says about them; "3 left out: they have been here a while (…). Ban them one by one." stands alone */
  lines(verb: string): string[] {
    const old = this.by.get("old") ?? [];
    const others = this.words();
    return [
      ...(old.length ? [`${old.length} left out: they have been here a while (${mentions(old, "@", 10)}). ${verb[0]!.toUpperCase()}${verb.slice(1)} them one by one.`] : []),
      ...(others ? [`ℹ️ Left out: ${others}`] : []),
    ];
  }
}

// ───────────────────────────────────────────────────────────── the people

/** `joined`: when they came, null while they aren't on the server. `fresh`: a new account by ZARU's limits */
export type Person = { id: string; fresh: boolean; joined: number | null };

export const personOf = (member: GuildMember): Person => ({ id: member.id, fresh: isFresh(member), joined: member.joinedTimestamp ?? 0 });
/** someone who isn't here: a new account while it is under 30 days old, which its id says */
export const outsider = (id: string): Person => ({ id, fresh: isFresh({ createdAt: new Date(SnowflakeUtil.timestampFrom(id)) }), joined: null });

const FETCH_WAIT_MS = 10_000;
const PEOPLE_PER_REQUEST = 100;

/** these ids as Discord has them now, never from memory. An id missing from a complete answer has left; no answer refuses */
export async function freshMembers(ctx: ToolContext, ids: readonly string[]): Promise<ReadonlyMap<string, GuildMember>> {
  const found = new Map<string, GuildMember>();
  try {
    for (let i = 0; i < ids.length; i += PEOPLE_PER_REQUEST) {
      const members = await ctx.guild.members.fetch({ user: ids.slice(i, i + PEOPLE_PER_REQUEST), time: FETCH_WAIT_MS });
      for (const member of members.values()) found.set(member.id, member);
    }
  } catch (err) {
    ctx.log.warn({ err }, "could not read the members of a bulk step");
    throw new ToolRefusal("not_found", "I couldn't check who is still on the server, so I did nothing; try again in a moment.");
  }
  return found;
}

const BAN_PAGE = 1_000;
const BAN_PAGES = 5;

/** which of these people, who aren't on the server, are banned already */
export async function bannedOf(ctx: ToolContext, ids: readonly string[]): Promise<ReadonlySet<string>> {
  const left = new Set(ids);
  const banned = new Set<string>();
  const { bans } = ctx.guild;
  try {
    let after: string | undefined;
    for (let page = 0; left.size && page < BAN_PAGES; page++) {
      await aiReadSlot(ctx.signal);
      const list = await bans.fetch({ limit: BAN_PAGE, cache: false, ...(after ? { after } : {}) });
      for (const id of list.keys()) if (left.delete(id)) banned.add(id);
      if (list.size < BAN_PAGE) return banned;
      after = list.lastKey();
    }
    // a longer list than that: ask for each of the rest
    for (const id of left) {
      await aiReadSlot(ctx.signal);
      if (await bans.fetch({ user: id, force: true, cache: false }).catch((err: unknown) => (discordCode(err) === 10026 ? null : Promise.reject(err)))) banned.add(id);
    }
  } catch (err) {
    if (err instanceof ToolRefusal) throw err;
    ctx.log.warn({ err }, "could not read the ban list for a bulk step");
    throw new ToolRefusal("not_found", "I couldn't read the ban list right now, so I did nothing; try again in a moment.");
  }
  return banned;
}

/** how much each of these people wrote here since `days` days ago (null: ever), as far as ZARU counted; null when it can't say */
export async function messagesBy(ctx: ToolContext, ids: readonly string[], days: number | null): Promise<ReadonlyMap<string, number> | null> {
  const total = new Map<string, number>();
  if (!ids.length) return total;
  const day = memberDailyMessages;
  try {
    const rows = await ctx.client.db
      .select({ userId: day.userId, messages: day.messages })
      .from(day)
      .where(and(eq(day.guildId, ctx.guild.id), inArray(day.userId, [...ids]), ...(days === null ? [] : [gte(day.day, dayKeyAgo(days))])));
    for (const row of rows) total.set(row.userId, (total.get(row.userId) ?? 0) + row.messages);
    return total;
  } catch (err) {
    ctx.log.warn({ err }, "could not read how much the members of a bulk step wrote");
    return null;
  }
}

/** what deleting their last days of messages counts as. New accounts' messages aren't counted, so a raid can be cleared away */
export async function messagesCharge(ctx: ToolContext, people: readonly Person[], days: number): Promise<VelocityCharge[]> {
  const old = people.filter((p) => !p.fresh).map((p) => p.id);
  if (!days || !old.length) return [];
  const wrote = await messagesBy(ctx, old, days);
  if (!wrote) throw new ToolRefusal("limit", "I can't check how many messages that deletes right now; try again in a minute.");
  const messages = [...wrote.values()].reduce((sum, n) => sum + n, 0);
  return messages ? [{ kind: "messages", established: messages, fresh: 0 }] : [];
}

// ───────────────────────────────────────────────────────────── how many

/**
 * The people the bulk bans and kicks of one card act on, so that a second step takes others and only as many as still
 * fit: a request's steps share its registry, and so do a card's when it runs. checkPlanVelocity counts the whole card
 */
const onCard = new WeakMap<CreatedRegistry, Set<string>>();

/** the people of this request or card an earlier bulk ban or kick already has */
export const alreadyOnCard = (ctx: ToolContext): ReadonlySet<string> => onCard.get(ctx.created) ?? new Set();
export function noteOnCard(ctx: ToolContext, people: readonly Person[]): void {
  onCard.set(ctx.created, new Set([...alreadyOnCard(ctx), ...people.map((p) => p.id)]));
}

const DID: Record<BulkAction, string> = { ban: "ban", kick: "kick", timeout: "time out" };

/**
 * The people of this list one step may act on now, and how many more fit. The server owner may do 200 of any kind. For
 * everyone else a list with both kinds only goes through whole when it fits what is left for long-time members; else
 * the new accounts go alone, as many as one card and the minute take. Long-time members alone are never cut down to fit
 */
export async function fitLimits(ctx: ToolContext, action: BulkAction, people: readonly Person[], skipped: Skipped): Promise<{ people: Person[]; more: number }> {
  const bans = action !== "timeout";
  const owner = isServerOwner(ctx);
  const perCard = owner ? CARD_BAN_MAX.owner : CARD_BAN_MAX.others;
  const cap = bans ? perCard - alreadyOnCard(ctx).size : owner ? perCard : TIMEOUT_MAX.fresh;
  if (cap <= 0) throw new ToolRefusal("limit", `This card already has the ${perCard} people one card may ban or kick. Once it ran, ask again for the rest.`);
  if (owner) return { people: people.slice(0, cap), more: Math.max(0, people.length - cap) };
  const room = await roomLeft(ctx, KIND[action]);
  const fresh = people.filter((p) => p.fresh);
  const old = people.filter((p) => !p.fresh);
  if (old.length && fresh.length) {
    // a ban or kick of both kinds counts everyone as here a while, for ZARU's limit and for anti-nuke's
    if (bans && people.length <= Math.min(cap, room.established)) return { people: [...people], more: 0 };
    if (bans || old.length > Math.min(TIMEOUT_MAX.established, room.established)) {
      skipped.add("old", ...old.map((p) => p.id));
      return fitLimits(ctx, action, fresh, skipped);
    }
  }
  if (fresh.length) {
    const free = Math.min(cap, room.fresh - KEEP_FREE);
    if (free <= 0) throw new ToolRefusal("limit", "You've done as many new accounts as one step may in the last minute; ask again in a minute.");
    const chosen = new Set([...old, ...fresh.slice(0, free)]);
    return { people: people.filter((p) => chosen.has(p)), more: people.length - chosen.size };
  }
  const aMinute = Math.min(velocityLimits(ctx.settings)[KIND[action]].perMinute ?? Infinity, bans ? Infinity : TIMEOUT_MAX.established);
  if (old.length > aMinute) {
    throw new ToolRefusal("limit", `That's ${old.length} people who have been here a while; one person can ${DID[action]} ${aMinute} a minute through ZARU. The server owner can do all ${old.length}.`);
  }
  if (old.length > cap) throw new ToolRefusal("limit", `This card has room for ${cap} more ${cap === 1 ? "person" : "people"}. Name ${cap === 1 ? "one" : "those"}, and ask again for the rest once it ran.`);
  return { people: [...people], more: 0 };
}

/** a ban or kick of new accounts only counts as such; any other counts everyone as here a while. Timeouts count each kind on its own */
export function chargeOf(action: BulkAction, people: readonly Person[]): VelocityCharge {
  const fresh = people.filter((p) => p.fresh).length;
  if (action === "timeout") return { kind: "punish", established: people.length - fresh, fresh };
  return fresh === people.length ? { kind: KIND[action], established: 0, fresh } : { kind: KIND[action], established: people.length, fresh: 0 };
}
