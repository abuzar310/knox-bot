// restore_deleted (design-wave2.md §7.7): brings one deleted thing back from the record of its delete, or from a backup
// when someone else deleted it. It is also the Undo of delete_channel, delete_role and of deleting an emoji. The step
// holds ids and where the record is, never a name: names of gone things stand only where everyone could have seen them.
import type { GuildMember, Role } from "discord.js";
import { tempRoles } from "@knox/db";
import { z } from "zod";
import { isQuarantined, quarantineRoleOf } from "../../../role-guard.js";
import { plainName } from "../../../server-brain.js";
import { auditReason } from "../../audit.js";
import { fetchAllMembers, runBatch, saveProgress } from "../../batch.js";
import { ToolRefusal, type Candidate } from "../../errors.js";
import { DANGEROUS_PERMS, requireGrantable, requireRoleInReach, selfRolePanelRoleIds } from "../../gate.js";
import { bitsOf, permissionKeysOf } from "../../perm-words.js";
import { stepEffect } from "../../policy.js";
import { lowerEnum, p, toolSchema } from "../../registry.js";
import { discordCode, isFresh, targetOf } from "../../resolve.js";
import { quoted } from "../../sanitize.js";
import { allShapes, unpacked } from "../../recovery/capture.js";
import { aliveAs, checkShape, linksFor, rebuildShape, type Links, type RoleAccess } from "../../recovery/rebuild.js";
import { aiFreeAmong, recordedHelp, recordedPowers, repoint } from "../../recovery/repoint.js";
import { audienceCouldSee, couldSee, isPowerful, kindWord, leftOutRecord, requireShapeGrantable, shapeOf, staffMark, type LeftOut, type RoleShape, type Shape, type ShapeKind } from "../../recovery/shapes.js";
import { needStore } from "../../recovery/store.js";
import { requireNoNewerAction, sameJson } from "../../undo-kit.js";
import type { ActionRow, AgentTool, JsonObject, JsonValue, Prepared, TargetRef, ToolContext, ToolOutcome, VelocityCharge } from "../../types.js";
import { requireServerPerms } from "../content/shared.js";
import { permissionList } from "../members/access.js";
import { createdChannelUndo, prepareCreatedChannelUndo } from "../members/created.js";
import { MODES, charge, fingerprint, isServerOwner, joinAnd, mentions, plural, roleStillHere, stamp, undoData, undoneRow } from "../members/shared.js";

const DAYS = 90;
const LOOK_AT = 200;
const CANDIDATES_MAX = 10;
/** the server owner may hand a role with powers back to this many people, each one named */
const POWER_PEOPLE_MAX = 25;
const NAMED_IN_SUMMARY = 10;
const DANGER_BITS = bitsOf(DANGEROUS_PERMS);
const NOTHING = "I have no copy of that, and Discord can't bring it back either.";

const KINDS = ["any", "channel", "role", "emoji", "sticker", "automod_rule"] as const;

/** where the record is: the ledger row of the delete, or a backup */
export type Source = { action: number | null; backup: number | null };
export type Found = Source & { shape: Shape; at: Date; by: string | null; /** a backup that doesn't know who had which role */ noPeople?: boolean };

const boundSchema = z
  .object({
    kind: z.enum(["channel", "role", "emoji", "sticker", "automod_rule"]),
    old: z.string(),
    action: z.number().nullable(),
    backup: z.number().nullable(),
    /** who gets the role back */
    people: z.array(z.string()),
    /** how many names the card left out, for [Which ones?] */
    unnamed: z.number(),
  })
  .strict();
type Bound = z.infer<typeof boundSchema>;

// ───────────────────────────────────────────────────────────── finding it

export const fromRow = (row: ActionRow | null): Found | null => {
  const shape = row && row.status === "done" ? shapeOf(row.snapshot) : null;
  return shape && { shape, action: row!.id, backup: null, at: row!.createdAt, by: row!.requesterId };
};

/** the same record again, by where it is */
export async function load(ctx: ToolContext, kind: ShapeKind, old: string, source: Source): Promise<Found> {
  const gone = new ToolRefusal("drift", "The copy of that isn't there any more.");
  if (source.action !== null) {
    const found = fromRow(await ctx.store.actions.get(ctx.guild.id, source.action));
    if (found?.shape.what !== kind || found.shape.id !== old) throw gone;
    return found;
  }
  const backup = source.backup === null ? null : await needStore().backups.get(ctx.guild.id, source.backup);
  const content = backup && (await unpacked(backup.data));
  const shape = content && allShapes(content).find((one) => one.what === kind && one.id === old);
  if (!shape) throw gone;
  return { shape, action: null, backup: backup.row.id, at: backup.row.createdAt, by: null, noPeople: content.without.includes("holders") };
}

/** what the card counted instead of naming, for [Which ones?]: only when this person could open it */
export async function namedShape(ctx: ToolContext, input: JsonValue): Promise<Shape[]> {
  const bound = undoData(boundSchema, input);
  const { shape, by } = await load(ctx, bound.kind, bound.old, bound);
  return couldSee(ctx, shape, await linksFor(ctx, [shape]), by) ? [shape] : [];
}

const nameOf = (shape: Shape): string => plainName(shape.name);

/** the asker's words: an action's number, an id, a mention, or the name it had */
function wanted(raw: string): { action: number | null; id: string | null; name: string } {
  const text = raw.trim();
  const id = /^<(?:#|@&|a?:\w+:)(\d{17,20})>$/.exec(text)?.[1] ?? (/^\d{17,20}$/.test(text) ? text : null);
  const action = /^(?:action\s*)?#?(\d{1,10})$/i.exec(text)?.[1];
  return { action: action ? Number(action) : null, id, name: text.replace(/^[#@:]+|:+$/g, "").trim() };
}

function candidate(ctx: ToolContext, found: Found, links: Links): Candidate {
  const { shape } = found;
  const named = audienceCouldSee(ctx, shape, ctx.channel, links);
  const from = found.action === null ? `gone since backup #${found.backup}` : `deleted ${stamp(found.at)} for <@${found.by}>`;
  return { id: found.action === null ? shape.id : `#${found.action}`, label: named ? `${kindWord(shape)} ${quoted(shape.name, 60)}` : `a deleted ${kindWord(shape)}`, detail: from };
}

/** everything on record that is gone, that this person could open, and that fits their words */
async function find(ctx: ToolContext, what: (typeof KINDS)[number], item: string): Promise<Found> {
  const want = wanted(item);
  const store = needStore();
  let back: string | null = null;
  const seen = new Set<string>();
  /** what is still gone, once for each thing: `list` begins with the newest record */
  const stillGone = async (list: readonly Found[]): Promise<Found[]> => {
    const links = await linksFor(ctx, list.map((one) => one.shape));
    const gone: Found[] = [];
    for (const one of list) {
      const { shape } = one;
      if (seen.has(links.of(shape.id)) || !couldSee(ctx, shape, links, one.by)) continue;
      seen.add(links.of(shape.id));
      const alive = await aliveAs(ctx, shape, links);
      if (alive) back ??= alive;
      else gone.push(one);
    }
    return gone;
  };
  const fits = (one: Found): boolean => what === "any" || one.shape.what === what;
  /** by id, then the exact name, then the name without its decoration; all of them when no name was given */
  const matching = (list: readonly Found[]): readonly Found[] => {
    if (!item.trim()) return list;
    for (const same of [(one: Found) => one.shape.id === want.id, (one: Found) => one.shape.name === want.name, (one: Found) => !!plainName(want.name) && nameOf(one.shape) === plainName(want.name)]) {
      const hits = list.filter(same);
      if (hits.length) return hits;
    }
    return [];
  };
  /** the one that fits. Without a name nothing was chosen yet, so then a single one is listed too */
  const only = async (hits: readonly Found[]): Promise<Found | null> => {
    if (!hits.length || (hits.length === 1 && item.trim())) return hits[0] ?? null;
    const shown = hits.slice(0, CANDIDATES_MAX);
    const links = await linksFor(ctx, shown.map((one) => one.shape));
    const what = hits.length === 1 ? "One deleted thing is on record. Call it by its number or id to bring it back." : "Several deleted things fit; which one? Call it by its number or id.";
    throw new ToolRefusal("ambiguous", `${what}${hits.length > shown.length ? ` These are the newest ${shown.length} of ${hits.length}.` : ""}`, shown.map((one) => candidate(ctx, one, links)));
  };

  if (want.action !== null) {
    const row = fromRow(await store.deletes(ctx.guild.id, { sinceDays: DAYS, limit: 1_000 }).then((rows) => rows.find((one) => one.id === want.action) ?? null));
    const hit = row && fits(row) ? await only(await stillGone([row])) : null;
    if (hit) return hit;
  }
  const deleted = (await store.deletes(ctx.guild.id, { sinceDays: DAYS, limit: LOOK_AT })).flatMap((row) => fromRow(row) ?? []).filter(fits);
  const hit = await only(await stillGone(matching(deleted)));
  if (hit) return hit;
  // deleted by hand, or by someone who wrecked the server
  for (const row of await store.backups.list(ctx.guild.id)) {
    const backup = await store.backups.get(ctx.guild.id, row.id);
    const content = backup && (await unpacked(backup.data).catch(() => null));
    if (!content) continue;
    const list = allShapes(content).map((shape): Found => ({ shape, action: null, backup: row.id, at: row.createdAt, by: null, noPeople: content.without.includes("holders") }));
    const old = await only(await stillGone(matching(list.filter(fits))));
    if (old) return old;
  }
  if (back) throw new ToolRefusal("invalid", `That's already back: ${back}.`);
  throw new ToolRefusal("not_found", NOTHING);
}

// ───────────────────────────────────────────────────────────── the people of a role

/** `more`: how many others may have it too, when it is one of those only a few people get at once */
export type People = { ids: string[]; more: number; notes: string[] };

/** a role with powers on the server, in a channel by its record or in `channels`, which it gets or has now, or one that means staff to ZARU */
export const hasPowers = (ctx: ToolContext, shape: RoleShape, ids: readonly string[], channels: readonly RoleAccess[] = []): boolean =>
  isPowerful(shape) || staffMark(ctx, shape, ids) !== null || [...shape.overwrites, ...channels].some((one) => (BigInt(one.allow) & DANGER_BITS) !== 0n);

/**
 * Who gets the role back: whoever had it, without those who left, whose time with it was over, who are quarantined, or who
 * are at or above the asker or ZARU, and without the asker unless members can take the role themselves. A role with
 * powers only the server owner hands back, to a few people. `ids`: every id the role had. `only`: the ones on the card
 */
export async function peopleFor(ctx: ToolContext, shape: RoleShape, ids: readonly string[], powers: boolean, only?: readonly string[]): Promise<People> {
  const { guild, me, member: asker } = ctx;
  const had = only ? shape.holders.filter((id) => only.includes(id)) : shape.holders;
  if (!had.length) return { ids: [], more: 0, notes: [] };
  const owner = isServerOwner(ctx);
  if (ids.includes(quarantineRoleOf(guild.id) ?? "")) return { ids: [], more: 0, notes: ["nobody gets it back: it was the quarantine role"] };
  if (powers && !owner) return { ids: [], more: 0, notes: [`it comes back without its people: only the server owner can hand it back to its ${plural(shape.holderCount, "member")}`] };
  if (had.some((id) => !guild.members.cache.has(id))) await fetchAllMembers(guild);
  const ends = new Map(shape.holderEnds);
  const out = { left: 0, over: 0, above: 0, quarantined: 0, bots: 0, you: 0 };
  const fit: string[] = [];
  const why = (member: GuildMember | undefined, id: string): keyof typeof out | null => {
    if (!member) return "left";
    const end = ends.get(id);
    if (end !== undefined && Date.parse(end) <= Date.now()) return "over";
    if (id === asker.id && !owner && !ids.some((one) => selfRolePanelRoleIds(ctx).has(one))) return "you";
    if (isQuarantined(guild.id, id)) return "quarantined";
    if (member.user.bot && powers) return "bots";
    if (id !== asker.id && !owner && (id === guild.ownerId || asker.roles.highest.comparePositionTo(member.roles.highest) <= 0)) return "above";
    return id === me.id || me.roles.highest.comparePositionTo(member.roles.highest) <= 0 ? "above" : null;
  };
  for (const id of had) {
    const not = why(guild.members.cache.get(id), id);
    if (not) out[not]++;
    else fit.push(id);
  }
  const chosen = powers ? fit.slice(0, POWER_PEOPLE_MAX) : fit;
  const skipped = [
    ...(out.left ? [`${plural(out.left, "member")} left the server`] : []),
    ...(out.over ? [`${out.over} had it only for a while and ${out.over === 1 ? "that time is" : "their time is"} over`] : []),
    ...(out.quarantined ? [`${plural(out.quarantined, "member")} ${out.quarantined === 1 ? "is" : "are"} quarantined`] : []),
    ...(out.above ? [`${plural(out.above, "member")} ${out.above === 1 ? "is" : "are"} at or above you or ZARU`] : []),
    ...(out.bots ? [`${plural(out.bots, "bot")}`] : []),
    ...(out.you ? ["you can't give it to yourself"] : []),
  ];
  return {
    ids: chosen,
    more: fit.length - chosen.length,
    notes: [
      ...(skipped.length ? [`not everyone gets it back: ${joinAnd(skipped)}`] : []),
      ...(shape.holderCount > shape.holders.length ? [`only the first ${shape.holders.length.toLocaleString("en-US")} of ${shape.holderCount.toLocaleString("en-US")} people are on record`] : []),
      ...(shape.holderEnds || !chosen.length ? [] : ["ZARU can't tell who had it only for a while"]),
    ],
  };
}

const NAMES_LINE = 285;
/** every one of the people who get a role with powers back, by name, in lines short enough that the card cuts none of them */
export function staffLines(shape: RoleShape, channels: readonly RoleAccess[], people: readonly string[]): string[] {
  const has = permissionKeysOf([shape.permissions, ...[...shape.overwrites, ...channels].map((one) => one.allow)].reduce((sum, bits) => sum | BigInt(bits), 0n) & DANGER_BITS);
  const role = quoted(shape.name, 40);
  const lines: string[] = [];
  let line = `${role} (${has.length ? `${permissionList(has.slice(0, 3))}${has.length > 3 ? " and more" : ""}` : "a staff role"}) goes back to:`;
  for (const id of people) {
    if (line.length + id.length + 5 > NAMES_LINE) {
      lines.push(line.slice(0, -1));
      line = `${role} also goes back to:`;
    }
    line += ` <@${id}>,`;
  }
  return people.length ? [...lines, line.slice(0, -1)] : [];
}

export function membersCharge(members: readonly GuildMember[]): VelocityCharge[] {
  const fresh = members.filter(isFresh).length;
  return members.length ? [{ kind: "members", established: members.length - fresh, fresh }] : [];
}

/** the check that every other grant passes: for each of them when the server owner hands out powers, else for all at once */
export function requireGivable(ctx: ToolContext, role: Role, members: readonly GuildMember[], powers: boolean): void {
  if (powers || members.length === 1) for (const member of members) requireGrantable(ctx, role, member);
  else requireGrantable(ctx, role, "many");
}

/** gives the role that came back to these people, once the live role passed its check */
export async function giveBack(ctx: ToolContext, role: Role, shape: RoleShape, people: readonly string[], powers: boolean): Promise<{ done: string[]; notes: string[] }> {
  if (!people.length) return { done: [], notes: [] };
  const members = people.flatMap((id) => ctx.guild.members.cache.get(id) ?? []);
  try {
    requireGivable(ctx, role, members, powers);
  } catch (err) {
    if (!(err instanceof ToolRefusal)) throw err;
    return { done: [], notes: [`Nobody got it back: ${err.reason}`] };
  }
  const now = Date.now();
  const ends = (shape.holderEnds ?? []).filter(([id, until]) => people.includes(id) && Date.parse(until) > now);
  if (ends.length) {
    try {
      // first the end, then the role: it never stays with someone who had it for a while
      await ctx.client.db
        .insert(tempRoles)
        .values(ends.map(([userId, until]) => ({ guildId: ctx.guild.id, userId, roleId: role.id, expiresAt: new Date(until), grantedBy: ctx.member.id, reason: "brought back with its role" })))
        .onConflictDoNothing();
    } catch (err) {
      ctx.log.error({ err, roleId: role.id }, "the ends of temporary roles could not be stored");
      return { done: [], notes: ["Nobody got it back: I couldn't store until when some of them have it."] };
    }
  }
  const result = await runBatch(
    members,
    async (member) => {
      if (member.roles.cache.has(role.id) || isQuarantined(ctx.guild.id, member.id)) return "skipped";
      await member.roles.add(role.id, auditReason(ctx.auditReason, "brought back"));
      return "done";
    },
    {
      idOf: (member) => member.id,
      signal: ctx.signal,
      onProgress: (n, total, doneIds) => {
        ctx.progress(`Gave <@&${role.id}> back to ${n}/${total} members`);
        void saveProgress(ctx, doneIds);
      },
    },
  );
  const rest = people.length - result.done;
  return { done: result.doneIds, notes: rest ? [`${plural(rest, "member")} didn't get it back: ${ctx.signal.aborted ? "stopped" : (result.firstError ?? "they left, or have it already")}.`] : [] };
}

// ───────────────────────────────────────────────────────────── one thing

const from = (found: Source): string => (found.action === null ? `backup #${found.backup}` : `action #${found.action}`);
export const info = (line: string): string => `ℹ️ ${line.charAt(0).toUpperCase()}${line.slice(1)}${/[.!?]$/.test(line) ? "" : "."}`;

/** a category is a channel everywhere but in names */
export const madeKind = (shape: Shape): ShapeKind | "category" => (kindWord(shape) === "category" ? "category" : shape.what);

/** a gone thing as a target: its old id, and never its name */
export const goneTarget = (shape: Shape): TargetRef => ({ kind: madeKind(shape), id: shape.id, label: `a deleted ${kindWord(shape)}` });

async function prepareOne(ctx: ToolContext, found: Found, only?: readonly string[]): Promise<Prepared<Bound>> {
  const { shape } = found;
  const links = await linksFor(ctx, [shape], { since: found.at });
  if (!couldSee(ctx, shape, links, found.by)) throw new ToolRefusal("not_found", NOTHING);
  const alive = await aliveAs(ctx, shape, links);
  if (alive) throw new ToolRefusal("drift", `That's already back: ${alive}.`);
  if (shape.what === "role" && shape.managed) throw new ToolRefusal("unsupported", "That role belonged to a bot. It comes back when you invite that bot again.");
  const oldIds = shape.what === "role" ? await needStore().forwards.chain(ctx.guild.id, links.of(shape.id)) : [];
  if (shape.what === "role") requireShapeGrantable(ctx, shape, oldIds);
  const check = await checkShape(ctx, shape, links);
  const staff = shape.what === "role" && hasPowers(ctx, shape, oldIds, check.channels);
  const people = shape.what === "role" ? await peopleFor(ctx, shape, oldIds, staff, only) : { ids: [], more: 0, notes: [] };
  const members = people.ids.flatMap((id) => ctx.guild.members.cache.get(id) ?? []);
  const named = audienceCouldSee(ctx, shape, ctx.channel, links);
  const rule = shape.what === "automod_rule";
  const aiFree = await aiFreeAmong(ctx, [shape], links);
  const powers = check.grants || staff;
  return {
    input: { kind: shape.what, old: shape.id, action: found.action, backup: found.backup, people: people.ids, unnamed: named ? 0 : 1 },
    summary: `bring back the deleted ${kindWord(shape)} from ${from(found)}${people.ids.length ? ` and give it to ${people.ids.length <= NAMED_IN_SUMMARY ? mentions(people.ids, "@", NAMED_IN_SUMMARY) : plural(people.ids.length, "member")}` : ""}`,
    // a backup only knows who had the role back then
    risk: found.action === null && people.ids.length ? "confirm" : "low",
    targets: [goneTarget(shape), ...members.map(targetOf)],
    count: Math.max(1, members.length),
    creates: [{ kind: madeKind(shape), name: shape.name }],
    warnings: [
      ...(staff ? staffLines(shape, check.channels ?? [], people.ids).map(info) : []),
      ...(named ? [`ℹ️ It was called ${quoted(shape.name, 60)}.`] : []),
      ...(aiFree ? [info(`ZARU's AI stayed out of it; it may read and answer there until the new one is added in \`/ai channels\``)] : []),
      ...(found.action === null && people.ids.length ? [`ℹ️ ${plural(people.ids.length, "member")} had it on ${stamp(found.at)}.`] : []),
      ...(shape.what === "role" && found.noPeople ? [info(`backup #${found.backup} doesn't say who had it, so nobody gets it back`)] : []),
      ...(people.more ? [info(`only the first ${people.ids.length} of ${people.ids.length + people.more} people get it back: it has powers`)] : []),
      ...[...check.notes, ...people.notes].map(info),
    ],
    effect: stepEffect({ restores: !rule && !check.lowers, raises: rule, lowers: check.lowers, grants: powers, fanout: members.length, access: check.access, gains: fingerprint(check.opens) }),
    velocity: [...(shape.what === "channel" ? [charge("channel")] : shape.what === "role" ? [charge("role")] : []), ...(powers ? [charge("grant")] : []), ...membersCharge(members)],
  };
}

/** what came back as what, for the Undo: everything it needs to know that nobody has touched it since */
export type MadeAgain = { kind: ShapeKind; id: string; as: JsonValue; people: string[] };

export const roleNow = (role: Role): JsonObject => ({ name: role.name, permissions: role.permissions.bitfield.toString(), color: role.colors.primaryColor, hoist: role.hoist, mentionable: role.mentionable });

export type Back = { id: string; ref: string; /** what somebody has to do or set again now */ todo: string[]; /** what came back differently */ notes: string[]; undo: MadeAgain; given: number; /** a role with powers */ powers: boolean; stored: boolean; leftOut: LeftOut[] };

export const refTo = (kind: ShapeKind, id: string, ctx: ToolContext): string => (kind === "channel" ? `<#${id}>` : kind === "role" ? `<@&${id}>` : kind === "emoji" ? (ctx.guild.emojis.cache.get(id)?.toString() ?? "the emoji") : `the ${kindWord({ what: kind })} (id ${id})`);

/** makes it, moves ZARU's settings to it, and gives a role back to its people. Throws only while nothing was made */
export async function bringBack(ctx: ToolContext, shape: Shape, links: Links, people: readonly string[]): Promise<Back> {
  const made = await rebuildShape(ctx, shape, links);
  const id = made.newId;
  const notes = made.notes.map(info);
  const todo: string[] = [];
  if (!made.stored) todo.push(info(`I couldn't note down that ${refTo(shape.what, id, ctx)} stands for the old one. Undo this before you ask for it again, or there will be two`));
  let as: JsonValue = shape.name;
  let given: string[] = [];
  let powers = false;
  try {
    const chain = await needStore().forwards.chain(ctx.guild.id, id).catch(() => [shape.id]);
    if (shape.what === "channel" || shape.what === "role") todo.push(...(await repoint(ctx, shape.what, { from: chain, to: id, ...(shape.what === "channel" ? { category: shape.category } : {}) })).map(info));
    if (shape.what === "channel") {
      todo.push(...recordedHelp(shape).map(info));
      const channel = ctx.guild.channels.cache.get(id);
      if (channel && !channel.isThread()) as = (await createdChannelUndo("restore_deleted", channel)).data;
    }
    if (shape.what === "role") {
      const role = roleStillHere(ctx, id);
      as = roleNow(role);
      todo.push(...recordedPowers(ctx, shape).map(info));
      powers = hasPowers(ctx, shape, chain, made.channels);
      const back = await giveBack(ctx, role, shape, people, powers);
      given = back.done;
      notes.push(...back.notes.map(info));
    }
  } catch (err) {
    ctx.log.error({ err, kind: shape.what, id }, "something that came back isn't complete");
    todo.push("ℹ️ Something went wrong after it was made, so it may not be complete.");
  }
  return { id, ref: refTo(shape.what, id, ctx), todo: [...new Set(todo)], notes: [...new Set(notes)], undo: { kind: shape.what, id, as, people: given }, given: given.length, powers, stored: made.stored, leftOut: made.leftOut ?? [] };
}

async function runOne(prepared: Prepared<Bound>, ctx: ToolContext): Promise<ToolOutcome> {
  const { kind, old, action, backup, people } = prepared.input;
  const { shape, at } = await load(ctx, kind, old, { action, backup });
  const back = await bringBack(ctx, shape, await linksFor(ctx, [shape], { since: at }), people);
  const word = kindWord(shape);
  const notes = [...back.todo, ...back.notes];
  return {
    ok: true,
    summary: `brought back ${kind === "emoji" ? "the emoji " : ""}${back.ref}${back.given ? ` and gave it to ${plural(back.given, "member")}` : ""}${kind === "channel" && word !== "category" ? "; its messages are gone" : ""}`,
    data: { old_id: old, new_id: back.id, ...(notes.length ? { notes } : {}) },
    sensitive: false,
    ...(notes.length ? { cardLine: notes.join("\n") } : {}),
    created: [{ kind: madeKind(shape), name: shape.name, id: back.id }],
    ...(back.leftOut.length ? { snapshot: leftOutRecord(back.leftOut) } : {}),
    undo: { tool: "restore_deleted", data: { do: "remove_again", old, ...back.undo } as unknown as JsonValue, summary: `delete ${back.ref} again if nobody has used it`, fidelity: "partial" },
  };
}

// ───────────────────────────────────────────────────────────── undo

const undoSchema = z.discriminatedUnion("do", [
  z.object({ do: z.literal("bring_back"), kind: boundSchema.shape.kind, id: z.string() }).strict(),
  z.object({ do: z.literal("remove_again"), old: z.string(), kind: boundSchema.shape.kind, id: z.string(), as: z.unknown(), people: z.array(z.string()) }).strict(),
]);

const COMES_BACK: Record<ShapeKind, string> = {
  channel: "Its name, topic, place, settings and permissions come back. Its messages, threads, invites and webhooks don't.",
  role: "Its name, colours, permissions and people come back. It gets a new id.",
  emoji: "Its name and picture come back. Messages that used the old one keep showing its name only.",
  sticker: "Its name and picture come back.",
  automod_rule: "The rule comes back as it was.",
};

/** the Undo of a delete always shows a card: it says what comes back and what doesn't */
async function prepareBringBack(ctx: ToolContext, kind: ShapeKind, id: string): Promise<Prepared> {
  const row = await undoneRow(ctx);
  const found = fromRow(row);
  if (found?.shape.what !== kind || found.shape.id !== id) throw new ToolRefusal("drift", "The copy of that isn't there any more.");
  const step = await prepareOne(ctx, found);
  const what = kindWord(found.shape) === "category" ? "Its name, place and permissions come back. Channels that were in it stay where they are." : COMES_BACK[kind];
  return { ...step, input: step.input as unknown as JsonValue, risk: "confirm", warnings: [`ℹ️ ${what}`, ...(step.warnings ?? [])] };
}

/** what a restore made goes again while nobody has used it and it is as ZARU made it. `ours`: the channels ZARU put into a category it brought back */
export async function requireUnused(ctx: ToolContext, row: ActionRow, made: MadeAgain, ours: readonly string[] = []): Promise<TargetRef[]> {
  const { guild } = ctx;
  if (made.kind === "channel" || made.kind === "role") requireServerPerms(ctx, [made.kind === "channel" ? "ManageChannels" : "ManageRoles"]);
  if (made.kind === "channel") return (await prepareCreatedChannelUndo(made.as, ctx, ours)).targets;
  await requireNoNewerAction(ctx, row, [made.id]);
  if (made.kind === "role") {
    const role = roleStillHere(ctx, made.id);
    requireRoleInReach(ctx, role);
    if (!sameJson(roleNow(role), made.as)) throw new ToolRefusal("drift", `Changed since: <@&${role.id}> isn't the way ZARU made it any more.`);
    await fetchAllMembers(guild).catch(() => undefined);
    const others = role.members.filter((member) => !made.people.includes(member.id)).size;
    if (others) throw new ToolRefusal("drift", `I left <@&${role.id}> alone: ${plural(others, "member")} got it since.`);
    return [targetOf(role), ...role.members.map(targetOf)];
  }
  const label = `a ${kindWord({ what: made.kind })} ZARU brought back`;
  if (made.kind === "automod_rule") {
    requireServerPerms(ctx, ["ManageGuild"]);
    return [{ kind: made.kind, id: made.id, label }];
  }
  requireServerPerms(ctx, ["ManageGuildExpressions"]);
  const live = made.kind === "emoji" ? guild.emojis.cache.get(made.id) : guild.stickers.cache.get(made.id);
  if (!live) throw new ToolRefusal("drift", `That ${made.kind} is already gone.`);
  if (live.name !== made.as) throw new ToolRefusal("drift", `Changed since: someone renamed that ${made.kind}.`);
  return [{ kind: made.kind, id: made.id, label }];
}

/** deletes it, and everything that was moved to it names the old one again, so that it can be brought back once more */
export async function takeAwayAgain(ctx: ToolContext, kind: ShapeKind, id: string, old: string): Promise<void> {
  const { guild } = ctx;
  const reason = auditReason(ctx.auditReason, "undo: it was just brought back");
  try {
    if (kind === "channel") await guild.channels.delete(id, reason);
    else if (kind === "role") await guild.roles.delete(id, reason);
    else if (kind === "emoji") await guild.emojis.delete(id, reason);
    else if (kind === "sticker") await guild.stickers.delete(id, reason);
    else await guild.autoModerationRules.delete(id, reason);
  } catch (err) {
    // gone already: what named it still goes back
    if (![10003, 10011, 10014, 10060, 10066].includes(discordCode(err) ?? 0)) throw err;
  }
  if (kind === "channel" || kind === "role") await repoint(ctx, kind, { from: [id], to: old, back: true });
  await needStore()
    .forwards.remove(guild.id, [id])
    .catch((err: unknown) => ctx.log.error({ err, id }, "could not forget what came back as what"));
}

// ───────────────────────────────────────────────────────────── the tool

const input = z.object({ what: lowerEnum(KINDS), item: z.string().max(120) }).strict();

export const restoreDeleted: AgentTool<z.infer<typeof input>, Bound> = {
  name: "restore_deleted",
  group: "undo",
  description: "Bring back one deleted channel, category, role, emoji, sticker or AutoMod rule from ZARU's copy (90 days) or a backup, with its settings, permissions and people. It gets a new id; messages never come back.",
  inputSchema: toolSchema({
    what: p.str("What it was", KINDS),
    item: p.str('Its old name or id, or the action number; "" lists them'),
  }),
  input,
  modes: MODES,
  minRank: "admin",
  askerPerms: [],
  botPerms: [],
  risk: "low",
  commands: [],
  targetRule: "none",
  mfa: true,
  bindsIds: true,
  status: () => "Bringing something back",
  prepare: async ({ what, item }, ctx) => prepareOne(ctx, await find(ctx, what, item)),
  recheck: async ({ input: bound }, ctx) => prepareOne(ctx, await load(ctx, bound.kind, bound.old, bound), bound.people),
  execute: runOne,
  async prepareUndo(data, ctx) {
    const plan = undoData(undoSchema, data);
    if (plan.do === "bring_back") return prepareBringBack(ctx, plan.kind, plan.id);
    const targets = await requireUnused(ctx, await undoneRow(ctx), plan as MadeAgain);
    const people = targets.filter((target) => target.kind === "member").length;
    return {
      input: plan as unknown as JsonValue,
      summary: `delete ${refTo(plan.kind, plan.id, ctx)}, which ZARU just brought back and nobody has used`,
      risk: "low",
      targets,
      count: Math.max(1, people),
      effect: stepEffect({ restores: true, fanout: people }),
      ownUnused: true,
    };
  },
  async undo(prepared, ctx) {
    const plan = undoSchema.safeParse(prepared.input);
    if (!plan.success) return runOne({ ...prepared, input: undoData(boundSchema, prepared.input) }, ctx);
    if (plan.data.do === "bring_back") throw new ToolRefusal("drift", "I can't read what that step recorded, so I won't undo it.");
    await takeAwayAgain(ctx, plan.data.kind, plan.data.id, plan.data.old);
    return { ok: true, summary: `deleted the ${kindWord({ what: plan.data.kind })} ZARU had brought back`, sensitive: false };
  },
  redact: (bound) => ({ kind: bound.kind, old: bound.old, action: bound.action, backup: bound.backup, people: bound.people.length }),
};
