// members_bulk (design-wave2.md §7.5): ban, kick or time out many members on one card. Who they are is worked out once,
// when the card is made, and bound: nobody who fits later is touched. Approve reads every one of them again and only
// ever leaves people out.
import { RESTJSONErrorCodes, SnowflakeUtil, type GuildMember } from "discord.js";
import { and, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import { modCases } from "@knox/db";
import { createCases, deactivateActiveBansOf, newerBanCases, type ModCaseType } from "../../../../modules/moderation/lib/cases.js";
import { formatDuration } from "../../../../modules/moderation/lib/duration.js";
import { sendMassModLog } from "../../../../modules/moderation/lib/modlog.js";
import { isDiscordPermissionError } from "../../../assistant/discord-perm.js";
import { auditReason } from "../../audit.js";
import { fetchAllMembers, runBatch, saveProgress } from "../../batch.js";
import { ToolRefusal } from "../../errors.js";
import { requireMemberTarget } from "../../gate.js";
import { stepEffect } from "../../policy.js";
import { lowerEnum, p, toolSchema } from "../../registry.js";
import { aiDiscordPausedUntil, pausedLine } from "../../rest-guard.js";
import { discordCode, isFresh, requireSeen, resolveMember, resolveRole, targetOf } from "../../resolve.js";
import { cleanText, label, quoted } from "../../sanitize.js";
import { changedSince } from "../../undo-kit.js";
import type { AgentTool, JsonValue, Prepared, TargetRef, ToolContext } from "../../types.js";
import { CARD_BAN_MAX } from "../../velocity.js";
import {
  Skipped,
  alreadyOnCard,
  bannedOf,
  chargeOf,
  fitLimits,
  freshMembers,
  messagesBy,
  messagesCharge,
  noteOnCard,
  outsider,
  personOf,
  requireAction,
  timeoutEnd,
  whyNot,
  type BulkAction,
  type Person,
} from "./bulk-kit.js";
import { MODES, caseReason, cleanReason, plural, reasonRef, undoData, undoneRow, withReason } from "./shared.js";
import { someOf } from "./mass-role.js";

const ACTIONS = ["ban", "kick", "timeout"] as const;
const MINUTE_MS = 60_000;
const DAY_S = 86_400;
const DAY_MS = DAY_S * 1_000;
const NAME_MIN = 3;
/** how many go to Discord, get their cases and are saved as done at a time */
const AT_ONCE = 100;
const ONE_BY_ONE = 10;
/** Discord keeps a timeout's end to the millisecond; the clocks may differ a little */
const SAME_END_MS = 2_000;

const bulkInput = z
  .object({
    action: lowerEnum(ACTIONS),
    members: z.array(z.string()).max(CARD_BAN_MAX.owner),
    joined_within_minutes: z.number().int().min(0).max(10_080),
    account_younger_than_days: z.number().int().min(0).max(36_500),
    name_contains: z.string().max(32),
    has_role: z.string(),
    no_avatar: z.boolean(),
    limit: z.number().int().min(1).max(CARD_BAN_MAX.owner),
    minutes: z.number().int().min(0).max(40_320),
    delete_message_days: z.number().int().min(0).max(7),
    reason: z.string(),
  })
  .strict();
type BulkInput = z.infer<typeof bulkInput>;

/** `more`: who else fits but not on this card; `dropped`: who was on the card and no longer fits */
type Bound = { action: BulkAction; people: Person[]; how: string; more: number; dropped: number; minutes: number; days: number; reason: string };

const DO: Record<BulkAction, string> = { ban: "ban", kick: "kick", timeout: "time out" };
const DONE: Record<BulkAction, string> = { ban: "banned", kick: "kicked", timeout: "timed out" };
const CASE: Record<BulkAction, ModCaseType> = { ban: "ban", kick: "kick", timeout: "mute" };

// ───────────────────────────────────────────────────────────── who

/** everyone on the server, or what ZARU knows of them when that is enough for the joins asked about */
async function pool(ctx: ToolContext, minutes: number, warnings: string[]): Promise<GuildMember[]> {
  const cache = ctx.guild.members.cache;
  const since = ctx.client.membersSince.get(ctx.guild.id);
  // every join of a time ZARU was here for without a gap is in the cache: no request in the middle of a raid
  if (minutes && since !== undefined && since <= Date.now() - minutes * MINUTE_MS) return [...cache.values()];
  try {
    await fetchAllMembers(ctx.guild);
  } catch (err) {
    if (!minutes) throw err instanceof ToolRefusal ? err : new ToolRefusal("limit", "I can't read the whole member list right now; try again in 30 seconds.");
    warnings.push("This list may be incomplete: I couldn't read all members just now. Ask again in 30 seconds for the rest.");
  }
  return [...cache.values()];
}

const named = (member: GuildMember, part: string): boolean => [member.user.username, member.user.globalName, member.nickname].some((name) => name && cleanText(name, 200).toLowerCase().includes(part));

/** who the asker means: exactly these, or whoever fits the filters now, the newest joins first */
async function pick(ctx: ToolContext, input: BulkInput, skipped: Skipped, warnings: string[]): Promise<{ members: GuildMember[]; away: string[]; how: string }> {
  const part = cleanText(input.name_contains, 32).trim().toLowerCase();
  const filters = !!(input.joined_within_minutes || input.account_younger_than_days || part || input.has_role.trim());
  if (input.members.length) {
    if (filters || input.no_avatar) throw new ToolRefusal("invalid", "Give a list or filters, not both.");
    const ids: string[] = [];
    for (const ref of input.members) {
      const id = /^<@!?(\d{17,20})>$|^(\d{17,20})$/.exec(ref.trim());
      if (id) requireSeen(ctx, (id[1] ?? id[2])!);
      ids.push(id ? (id[1] ?? id[2])! : (await resolveMember(ctx, ref, { exact: true })).id);
    }
    const wanted = [...new Set(ids)];
    const here = await freshMembers(ctx, wanted);
    const away = wanted.filter((id) => !here.has(id));
    if (input.action !== "ban") skipped.add("gone", ...away);
    return { members: wanted.flatMap((id) => here.get(id) ?? []), away: input.action === "ban" ? away : [], how: "" };
  }
  if (!filters) throw new ToolRefusal("invalid", "Say who: a list of people, or a filter such as when they joined.");
  if (part && [...part].length < NAME_MIN) throw new ToolRefusal("invalid", `Give at least ${NAME_MIN} letters of the name.`);
  const role = input.has_role.trim() ? resolveRole(ctx, input.has_role, { exact: true }) : null;
  const now = Date.now();
  const how = [
    ...(input.joined_within_minutes ? [`joined in the last ${formatDuration(input.joined_within_minutes * MINUTE_MS)}`] : []),
    ...(input.account_younger_than_days ? [`account under ${plural(input.account_younger_than_days, "day")} old`] : []),
    ...(part ? [`${quoted(part, 40)} in the name`] : []),
    ...(role ? [`with <@&${role.id}>`] : []),
    ...(input.no_avatar ? ["no avatar"] : []),
  ].join(", ");
  const members = (await pool(ctx, input.joined_within_minutes, warnings)).filter(
    (m) =>
      (!input.joined_within_minutes || (m.joinedTimestamp !== null && now - m.joinedTimestamp <= input.joined_within_minutes * MINUTE_MS)) &&
      (!input.account_younger_than_days || now - m.user.createdTimestamp < input.account_younger_than_days * DAY_MS) &&
      (!part || named(m, part)) &&
      (!role || m.roles.cache.has(role.id)) &&
      (!input.no_avatar || m.user.avatar === null),
  );
  members.sort((a, b) => (b.joinedTimestamp ?? 0) - (a.joinedTimestamp ?? 0) || (a.id < b.id ? -1 : 1));
  return { members, away: [], how };
}

// ───────────────────────────────────────────────────────────── the card

/** "6m", "5h", "40d", "3y" */
function age(ms: number): string {
  const minutes = Math.max(0, ms) / MINUTE_MS;
  if (minutes < 60) return `${Math.floor(minutes)}m`;
  if (minutes < 48 * 60) return `${Math.floor(minutes / 60)}h`;
  const days = Math.floor(minutes / 1_440);
  return days < 730 ? `${days}d` : `${Math.floor(days / 365)}y`;
}

/** the people as the card shows them. Whoever is most likely there by mistake comes first: most messages here, then the oldest account */
async function targetsOf(ctx: ToolContext, people: readonly Person[]): Promise<TargetRef[]> {
  const wrote = (await messagesBy(ctx, people.map((one) => one.id), null)) ?? new Map<string, number>();
  const born = (id: string): number => SnowflakeUtil.timestampFrom(id);
  const now = Date.now();
  return [...people]
    .sort((a, b) => (wrote.get(b.id) ?? 0) - (wrote.get(a.id) ?? 0) || born(a.id) - born(b.id))
    .map(({ id, joined }) => {
      const member = ctx.guild.members.cache.get(id);
      const messages = wrote.get(id);
      const about = [joined === null ? "not here" : `here ${age(now - joined)}`, `account ${age(now - born(id))}`, ...(messages ? [plural(messages, "msg")] : [])];
      if (!member) return { kind: "user", id, label: about.join(" · ") };
      const target = targetOf(member);
      return { ...target, label: [target.label, ...about].join(" · ") };
    });
}

async function bulkStep(ctx: ToolContext, input: Bound, targets: TargetRef[], warnings: readonly string[]): Promise<Prepared<Bound>> {
  const { action, people, days, how, more, dropped } = input;
  const listed = people.length + dropped;
  const notes = [how, more ? `the first ${listed} of ${listed + more}; ask again for the rest` : ""].filter(Boolean).join("; ");
  const length = action === "timeout" ? ` for ${formatDuration(input.minutes * MINUTE_MS)}` : "";
  const wipe = days ? ` and delete their last ${days === 1 ? "day" : `${days} days`} of messages` : "";
  return {
    input,
    summary: withReason(`${DO[action]} ${someOf(people.map((one) => one.id))}${length}${wipe}${notes ? ` (${notes})` : ""}`, input.reason),
    risk: "confirm",
    targets,
    count: people.length,
    ...(action === "kick" ? { irreversible: "they can rejoin with an invite" } : days ? { irreversible: "the deleted messages stay deleted" } : {}),
    ...(warnings.length ? { warnings: [...warnings] } : {}),
    effect: stepEffect({ punishes: true, fanout: people.length }),
    velocity: [chargeOf(action, people), ...(await messagesCharge(ctx, people, days))],
  };
}

// ───────────────────────────────────────────────────────────── the work

type DoneOne = z.infer<typeof doneOne>;
const doneOne = z.object({ id: z.string(), case: z.number().nullable(), until: z.string().optional(), before: z.string().optional() }).strict();
type Run = { done: DoneOne[]; failed: number; skipped: number; stopped: string | null };

const endOf = (input: Bound): number | undefined => (input.action === "timeout" ? Date.now() + input.minutes * MINUTE_MS : undefined);
const refusedRest = (err: unknown): string => `Discord refused the rest (${err instanceof Error ? err.message : "no answer"})`;

/** as they were on the card: here since the same join, still a new account if they were one, and nobody ZARU leaves alone */
const stillFits = (ctx: ToolContext, person: Person, member: GuildMember, input: Bound): boolean =>
  personOf(member).joined === person.joined && (!person.fresh || isFresh(member)) && whyNot(ctx, member, endOf(input)) === null;

/** right before a write, from what ZARU knows. A ban also reaches someone who left */
function reachable(ctx: ToolContext, person: Person, input: Bound): boolean {
  const member = ctx.guild.members.cache.get(person.id);
  return member ? stillFits(ctx, person, member, input) : input.action === "ban";
}

/** Discord's own bulk ban asks for Manage Server too, so the person needs it as much as ZARU does */
const mayBanAtOnce = (ctx: ToolContext): boolean => [ctx.member, ctx.me].every((who) => who.permissions.has(["BanMembers", "ManageGuild"]));

async function writeCases(ctx: ToolContext, type: ModCaseType, ids: readonly string[], about: { reason: string; durationMs?: number | null; active: boolean }): Promise<Map<string, number>> {
  if (!ids.length) return new Map();
  const { db } = ctx.client;
  try {
    // this ban replaces any earlier one, as with /ban
    if (type === "ban" || type === "unban") await deactivateActiveBansOf(db, ctx.guild.id, ids);
    const cases = await createCases(db, { guildId: ctx.guild.id, type, moderatorId: ctx.member.id, targetIds: ids, ...about });
    return new Map(cases.map((one) => [one.targetId, one.caseNumber]));
  } catch (err) {
    ctx.log.error({ err, type, count: ids.length }, "the cases of a bulk step could not be written");
    return new Map();
  }
}

/** Stop, or Discord refusing too much from this PC: nobody else is tried */
function endedBy(ctx: ToolContext): string | null {
  const paused = aiDiscordPausedUntil();
  return ctx.signal.aborted ? "stopped before the rest" : paused ? pausedLine(paused) : null;
}

/** one chunk after the other, each with its cases and what is done so far, so a restart loses the notes of one chunk at most */
async function inChunks<T extends { id: string }>(
  ctx: ToolContext,
  items: readonly T[],
  size: number,
  did: string,
  work: (chunk: readonly T[], result: Run) => Promise<DoneOne[]>,
): Promise<Run> {
  const result: Run = { done: [], failed: 0, skipped: 0, stopped: null };
  for (let i = 0; i < items.length && !result.stopped; i += size) {
    result.stopped = endedBy(ctx);
    if (result.stopped) break;
    result.done.push(...(await work(items.slice(i, i + size), result)));
    ctx.progress(`${did[0]!.toUpperCase()}${did.slice(1)} ${result.done.length}/${items.length} members`);
    await saveProgress(ctx, result.done.map((one) => one.id));
  }
  return result;
}

/** one person at a time; a missing permission ends the whole step, one person Discord refuses doesn't */
async function oneByOne<T extends { id: string }>(ctx: ToolContext, chunk: readonly T[], result: Run, write: (item: T) => Promise<"done" | "skipped">): Promise<string[]> {
  let reached = 0;
  let denied: unknown = null;
  const batch = await runBatch(
    chunk,
    (item) => {
      reached++;
      return write(item).catch((err: unknown) => {
        if (isDiscordPermissionError(err)) denied = err;
        throw err;
      });
    },
    { idOf: (item) => item.id, signal: ctx.signal },
  );
  // whom the permission was missing for is one of "the rest"
  result.failed += batch.failed - (denied ? 1 : 0);
  result.skipped += reached - batch.done - batch.failed;
  if (denied) result.stopped = refusedRest(denied);
  else if (reached < chunk.length) result.stopped = endedBy(ctx) ?? "stopped before the rest";
  return batch.doneIds;
}

/** up to 100 in one request. "Failed to ban users" means none of these, which says nothing about the next hundred */
async function banAtOnce(ctx: ToolContext, chunk: readonly Person[], result: Run, input: Bound, reason: string): Promise<string[]> {
  const fit = chunk.filter((one) => reachable(ctx, one, input));
  result.skipped += chunk.length - fit.length;
  if (!fit.length) return [];
  try {
    const { bannedUsers } = await ctx.guild.bans.bulkCreate(fit.map((one) => one.id), { deleteMessageSeconds: input.days * DAY_S, reason });
    result.failed += fit.length - bannedUsers.length;
    return [...bannedUsers];
  } catch (err) {
    if (discordCode(err) === RESTJSONErrorCodes.FailedToBanUsers) result.failed += fit.length;
    else result.stopped = refusedRest(err);
    return [];
  }
}

async function run(ctx: ToolContext, input: Bound, reason: string): Promise<Run> {
  const { action, people } = input;
  const why = auditReason(ctx.auditReason, reason);
  const atOnce = action === "ban" && mayBanAtOnce(ctx);
  const ms = input.minutes * MINUTE_MS;
  return inChunks(ctx, people, atOnce ? AT_ONCE : ONE_BY_ONE, DONE[action], async (chunk, result) => {
    const ends = new Map<string, Pick<DoneOne, "until" | "before">>();
    const ids = atOnce
      ? await banAtOnce(ctx, chunk, result, input, why)
      : await oneByOne(ctx, chunk, result, async (one) => {
          if (!reachable(ctx, one, input)) return "skipped";
          if (action === "ban") {
            await ctx.guild.bans.create(one.id, { deleteMessageSeconds: input.days * DAY_S, reason: why });
            return "done";
          }
          const member = ctx.guild.members.cache.get(one.id)!;
          if (action === "kick") {
            await member.kick(why);
            return "done";
          }
          const before = timeoutEnd(member);
          const until = (await member.timeout(ms, why)).communicationDisabledUntilTimestamp ?? Date.now() + ms;
          ends.set(one.id, { until: new Date(until).toISOString(), ...(before === null ? {} : { before: new Date(before).toISOString() }) });
          return "done";
        });
    const cases = await writeCases(ctx, CASE[action], ids, { reason, durationMs: action === "timeout" ? ms : null, active: action !== "kick" });
    return ids.map((id) => ({ id, case: cases.get(id) ?? null, ...ends.get(id) }));
  });
}

const casesOf = (done: readonly DoneOne[]): { from: number; to: number } | null => {
  const numbers = done.flatMap((one) => one.case ?? []);
  return numbers.length ? { from: Math.min(...numbers), to: Math.max(...numbers) } : null;
};
const caseRange = (cases: { from: number; to: number } | null): string => (!cases ? "" : cases.from === cases.to ? `case #${cases.from}` : `cases #${cases.from} to #${cases.to}`);
const inBrackets = (text: string): string => (text ? ` (${text})` : "");

/** the one post of a bulk step. What ZARU knows of their names is enough: the ids are there too */
async function postLog(ctx: ToolContext, title: string, done: readonly DoneOne[], about: { reason: string; durationMs?: number; color?: number }): Promise<void> {
  const people = done.map(({ id }) => ({ id, name: ctx.client.users.cache.get(id)?.username ?? "unknown name" }));
  await sendMassModLog(ctx.guild, ctx.settings, { title, cases: casesOf(done), people, moderator: ctx.member.user, ...about });
}

/** "banned 24 members (cases #40 to #63); 2 could not be banned" */
function outcomeLine(did: string, total: number, result: Run, length = ""): string {
  const n = result.done.length;
  const cases = casesOf(result.done);
  const rest = [
    ...(result.failed ? [`${result.failed} could not be ${did}`] : []),
    ...(result.skipped ? [`${result.skipped} skipped: changed in the meantime`] : []),
    ...(n && !cases ? ["the cases couldn't be saved"] : []),
  ].join("; ");
  if (result.stopped) return `${did} ${n} of ${plural(total, "member")}${length}${inBrackets(caseRange(cases))}: ${rest ? `${rest}; ` : ""}${result.stopped}`;
  return `${did} ${n ? plural(n, "member") : "nobody"}${length}${inBrackets(caseRange(cases))}${rest ? `; ${rest}` : ""}`;
}

// ───────────────────────────────────────────────────────────── the tool

const bulkUndo = z.object({ action: z.enum(["ban", "timeout"]), people: z.array(doneOne) }).strict();
type BulkUndo = z.infer<typeof bulkUndo>;

/** the bans of this step that still stand as ZARU left them */
async function bansToLift(ctx: ToolContext, people: readonly DoneOne[]): Promise<DoneOne[]> {
  const banned = await bannedOf(ctx, people.map((one) => one.id));
  const newer = await newerBanCases(ctx.client.db, ctx.guild.id, people.flatMap((one) => (one.case === null ? [] : [{ targetId: one.id, caseNumber: one.case }])));
  return people.filter((one) => banned.has(one.id) && !newer.has(one.id));
}

/** the timeouts that still end when ZARU set them, of people whoever presses Undo may act on now */
async function timeoutsToEnd(ctx: ToolContext, people: readonly DoneOne[]): Promise<DoneOne[]> {
  const here = await freshMembers(ctx, people.map((one) => one.id));
  return people.filter((one) => {
    const member = here.get(one.id);
    const end = member ? timeoutEnd(member) : null;
    if (!member || end === null || !one.until || Math.abs(end - Date.parse(one.until)) > SAME_END_MS) return false;
    try {
      requireMemberTarget(ctx, member, { rule: "affect", protectedApplies: false, botNeeds: "moderate" });
      return true;
    } catch (err) {
      if (err instanceof ToolRefusal) return false;
      throw err;
    }
  });
}

const membersBulk: AgentTool<BulkInput, Bound> = {
  name: "members_bulk",
  group: "moderation",
  description:
    "Ban, kick or time out many members on one card, such as raid or spam accounts: by filters, or a list (for a ban also ids of people who left). ZARU leaves out staff, bots and protected members and binds the exact accounts. One card bans or kicks 10 people, 200 for the server owner; say how many are left. For one person use ban_user, kick_member or timeout_member. It is not for members who went quiet: that is Prune in Discord's Server Settings.",
  inputSchema: toolSchema({
    action: p.str("What to do", ACTIONS),
    members: p.strs("Exactly these people; [] = use the filters"),
    joined_within_minutes: p.int("Joined in the last N minutes, up to 10080; 0 = any"),
    account_younger_than_days: p.int("0 = any"),
    name_contains: p.str('3 letters or more; "" = any'),
    has_role: p.str('"" = any'),
    no_avatar: p.bool("Only those without a picture"),
    limit: p.int("1 to 200, newest joins first; 200 unless the asker gave a number"),
    minutes: p.int("Timeout only: 1 to 40320; else 0"),
    delete_message_days: p.int("Ban only: 0 to 7 days of their messages; else 0"),
    reason: p.str(reasonRef()),
  }),
  input: bulkInput,
  modes: MODES,
  minRank: "mod",
  // which permission it takes depends on the action: requireAction
  askerPerms: [],
  botPerms: [],
  risk: "confirm",
  commands: [],
  targetRule: "punish",
  mfa: true,
  bindsIds: true,
  async prepare(input, ctx) {
    const { action } = input;
    requireAction(ctx, action);
    if (action === "timeout" ? !input.minutes : input.minutes) throw new ToolRefusal("invalid", action === "timeout" ? "Say for how many minutes, 1 to 40320." : "minutes is for a timeout only.");
    if (action !== "ban" && input.delete_message_days) throw new ToolRefusal("invalid", "Only a ban deletes messages: delete_message_days must be 0 here.");
    const until = action === "timeout" ? Date.now() + input.minutes * MINUTE_MS : undefined;
    const skipped = new Skipped();
    const warnings: string[] = [];
    const { members, away, how } = await pick(ctx, input, skipped, warnings);
    const queued = action === "timeout" ? new Set<string>() : alreadyOnCard(ctx);
    const banned = away.length ? await bannedOf(ctx, away) : new Set<string>();
    const fit: Person[] = [];
    for (const member of members) {
      const why = queued.has(member.id) ? "queued" : whyNot(ctx, member, until);
      if (why) skipped.add(why, member.id);
      else fit.push(personOf(member));
    }
    for (const id of away) {
      const why = queued.has(id) ? "queued" : banned.has(id) ? "banned" : null;
      if (why) skipped.add(why, id);
      else fit.push(outsider(id));
    }
    if (!fit.length) throw new ToolRefusal("not_found", `Nobody to ${DO[action]}: ${skipped.count() ? `${skipped.words(false)} fit, and I leave those out` : "no member fits"}.`);
    const wanted = fit.slice(0, input.limit);
    const newest = fit.length > wanted.length ? `the newest ${wanted.length} of ${fit.length}` : "";
    const { people, more } = await fitLimits(ctx, action, wanted, skipped);
    const bound: Bound = { action, people, how: [how, newest].filter(Boolean).join(", "), more, dropped: 0, minutes: input.minutes, days: input.delete_message_days, reason: cleanReason(input.reason) };
    const step = await bulkStep(ctx, bound, await targetsOf(ctx, people), [...skipped.lines(DO[action]), ...warnings]);
    if (action !== "timeout") noteOnCard(ctx, people);
    return step;
  },
  async recheck(prepared, ctx) {
    const bound = prepared.input;
    requireAction(ctx, bound.action);
    const here = await freshMembers(ctx, bound.people.map((one) => one.id));
    const away = bound.people.map((one) => one.id).filter((id) => !here.has(id));
    // raid accounts often leave first: a ban goes by id, so it still reaches them. A ban made since stays whose it is
    const banned = bound.action === "ban" && away.length ? await bannedOf(ctx, away) : null;
    const fit = bound.people.filter((one) => {
      const member = here.get(one.id);
      return member ? stillFits(ctx, one, member, bound) : banned !== null && !banned.has(one.id);
    });
    if (!fit.length) throw new ToolRefusal("drift", "Nobody on that list still fits, so I did nothing.");
    const { people } = await fitLimits(ctx, bound.action, fit, new Skipped());
    const left = new Set(people.map((one) => one.id));
    const now: Bound = { ...bound, people, dropped: bound.dropped + bound.people.length - people.length };
    const step = await bulkStep(ctx, now, prepared.targets.filter((target) => left.has(target.id)), prepared.warnings ?? []);
    if (bound.action !== "timeout") noteOnCard(ctx, people);
    return step;
  },
  async execute({ input }, ctx) {
    const { action, people, more } = input;
    const reason = caseReason(ctx, input.reason);
    const result = await run(ctx, input, reason);
    result.skipped += input.dropped;
    const { done } = result;
    const ms = input.minutes * MINUTE_MS;
    if (done.length) await postLog(ctx, `Members ${DONE[action]}`, done, { reason, ...(action === "timeout" ? { durationMs: ms } : { color: 0xd7263d }) });
    const line = outcomeLine(DONE[action], people.length + input.dropped, result, action === "timeout" ? ` for ${formatDuration(ms)}` : "");
    return {
      ok: done.length > 0,
      summary: `${line}${more ? `; ${more} more fit, ask again for them` : ""}`,
      data: { done: done.length, failed: result.failed, skipped: result.skipped, left: more, cases: casesOf(done) },
      ...(done.length && action !== "kick"
        ? {
            undo: {
              tool: "members_bulk",
              data: { action, people: done } as JsonValue,
              summary: action === "ban" ? `unban the ${plural(done.length, "member")} it banned` : `end the timeouts of the ${plural(done.length, "member")}`,
              fidelity: action === "ban" ? ("partial" as const) : ("full" as const),
            },
          }
        : {}),
    };
  },
  async prepareUndo(data, ctx) {
    const plan = undoData(bulkUndo, data);
    requireAction(ctx, plan.action);
    const row = await undoneRow(ctx);
    const still = plan.action === "ban" ? await bansToLift(ctx, plan.people) : await timeoutsToEnd(ctx, plan.people);
    const changed = await changedSince(ctx, row, still.map((one) => one.id), plan.people.flatMap((one) => one.case ?? []));
    const people = still.filter((one) => !changed.has(one.id));
    if (!people.length) throw new ToolRefusal("drift", "Changed since: none of those members are still the way ZARU left them.");
    const out = plan.people.length - people.length;
    const ids = people.map((one) => one.id);
    const back = people.filter((one) => one.before && Date.parse(one.before) > Date.now()).length;
    return {
      input: { action: plan.action, people } as JsonValue,
      summary: plan.action === "ban" ? `unban ${someOf(ids)}` : `end the timeout of ${someOf(ids)}${back ? `; ${back} go back to an earlier one` : ""}`,
      risk: "low",
      targets: people.map(({ id }) => ({ kind: "user", id, label: label(ctx.client.users.cache.get(id)?.username ?? id, 40) })),
      count: people.length,
      ...(out ? { warnings: [`ℹ️ ${plural(out, "member")} left out: gone, changed since, or at or above you or ZARU`] } : {}),
      effect: stepEffect({ lowers: true, restores: true, fanout: people.length }),
    };
  },
  async undo(prepared, ctx) {
    const plan: BulkUndo = undoData(bulkUndo, prepared.input);
    const ban = plan.action === "ban";
    const reason = `Undo${inBrackets(caseRange(casesOf(plan.people)))}`;
    const why = auditReason(ctx.auditReason, reason);
    const own = new Map(plan.people.map((one) => [one.id, one]));
    const did = ban ? "unbanned" : "released";
    const result = await inChunks(ctx, plan.people, ONE_BY_ONE, did, async (chunk, state) => {
      const ids = await oneByOne(ctx, chunk, state, async ({ id, before }) => {
        if (ban) {
          await ctx.guild.bans.remove(id, why);
          return "done";
        }
        const left = before ? Date.parse(before) - Date.now() : 0;
        const member = ctx.guild.members.cache.get(id);
        if (!member) return "skipped";
        await member.timeout(left > 0 ? left : null, why);
        return "done";
      });
      if (!ban) await closeMutes(ctx, ids.flatMap((id) => own.get(id)?.case ?? []));
      const cases = await writeCases(ctx, ban ? "unban" : "unmute", ids, { reason, active: false });
      return ids.map((id) => ({ id, case: cases.get(id) ?? null }));
    });
    if (result.done.length) await postLog(ctx, ban ? "Members unbanned" : "Timeouts ended", result.done, { reason });
    return { ok: result.done.length > 0, summary: ban ? outcomeLine(did, plan.people.length, result) : outcomeLine(did, plan.people.length, result, " from their timeout") };
  },
  redact: ({ action, people, how, reason, minutes, days }) => ({ action, count: people.length, first: people.slice(0, 20).map((one) => one.id), how, minutes, days, reason }),
};

/** the timeouts' own cases, which are over now */
async function closeMutes(ctx: ToolContext, cases: readonly number[]): Promise<void> {
  if (!cases.length) return;
  await ctx.client.db
    .update(modCases)
    .set({ active: false })
    .where(and(eq(modCases.guildId, ctx.guild.id), inArray(modCases.caseNumber, [...cases]), eq(modCases.type, "mute")))
    .catch((err: unknown) => ctx.log.warn({ err }, "the cases of ended timeouts could not be closed"));
}

export const BULK_TOOLS = [membersBulk];
