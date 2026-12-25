// archive_channel (design-wave2.md §7.7): an old channel is hidden from members and moved under the Archive category
// instead of deleted. Staff who can see it now keep it, and nobody else gains anything. Bringing it back puts exactly
// what ZARU recorded back, and needs that record: without it nobody could say what "as it was" means.
import { ChannelType, OverwriteType, PermissionFlagsBits, type CategoryChannel, type GuildMember } from "discord.js";
import { feedSubscriptions, scheduledPosts, stickyMessages } from "@knox/db";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { auditReason } from "../../audit.js";
import { ToolRefusal } from "../../errors.js";
import { commandFamily, isStaffRole, requireChannelPerms, requireHoldsPerms, requireMemberTarget, requireRoleInReach } from "../../gate.js";
import { stepEffect } from "../../policy.js";
import { p, toolSchema } from "../../registry.js";
import { resolveChannel, targetOf } from "../../resolve.js";
import { helpModeOf } from "../../kb/runtime.js";
import { pathsTo } from "../../recovery/repoint.js";
import { requireNoNewerAction, snapshotOverwrites, type OverwriteSnapshot } from "../../undo-kit.js";
import type { AgentTool, JsonValue, Prepared, TargetRef, ToolContext, ToolOutcome, UndoPlan, VelocityCharge } from "../../types.js";
import { requireServerPerms } from "../content/shared.js";
import { named, newestBy, overwriteUndo, overwritesDiff, prepareOverwriteUndo, restoreEffect, undoOverwrites, withoutQuarantined, type OverwriteUndo } from "../members/access.js";
import { CATEGORY_MAX } from "../members/channels.js";
import { MODES, areaStillHere, charge, cleanReason, dangerComingBack, editedEntry, freshMember, inSafeOrder, isServerOwner, joinAnd, keepZaruIn, permissionsAfter, plural, refuseLeavingAiFree, refuseLogChannel, refuseOpenTicket, rowsOf, sameEntry, settled, stillAs, undoData, undoneRow, withReason, writeEntries, type AreaChannel } from "../members/shared.js";

const P = PermissionFlagsBits;
const ARCHIVE = /^archive(?: \d+)?$/i;
const NO_RECORD = "I don't have the old permissions. Say who should see it and I'll set that.";

const input = z.object({ channel: z.string(), archived: z.boolean(), reason: z.string() }).strict();
/** `to`: the category it goes to, null for the top level; `make`: the name of the Archive category this step makes first */
type ArchiveStep = { channel: string; archived: boolean; reason: string; entries: OverwriteSnapshot[]; to: string | null; make: string | null; others: string[] };

/** what an archive or its opposite did: the entries it changed, where the channel was, where it went, and whether ZARU made that category for it */
const moveUndo = overwriteUndo.extend({ mode: z.enum(["archive", "unarchive"]), from: z.string().nullable(), to: z.string().nullable(), made: z.boolean() }).strict();
type MoveUndo = OverwriteUndo & { mode: "archive" | "unarchive"; from: string | null; to: string | null; made: boolean };

const isArchive = (category: CategoryChannel | null | undefined): category is CategoryChannel =>
  !!category && ARCHIVE.test(category.name) && !category.permissionsFor(category.guild.roles.everyone).has(P.ViewChannel);

/** the first Archive category with room that ZARU can use, or the name for a new one */
function archiveFor(ctx: ToolContext): { to: string } | { make: string } {
  const all = [...ctx.guild.channels.cache.values()].filter((one): one is CategoryChannel => one.type === ChannelType.GuildCategory && ARCHIVE.test(one.name));
  const free = all.filter((one) => isArchive(one) && one.children.cache.size < CATEGORY_MAX && [ctx.me, ctx.member].every((who) => one.permissionsFor(who).has(P.ViewChannel | P.ManageChannels)));
  const [first] = free.sort((a, b) => a.rawPosition - b.rawPosition);
  if (first) return { to: first.id };
  const taken = new Set(all.map((one) => one.name.toLowerCase()));
  let n = 1;
  while (taken.has(n === 1 ? "archive" : `archive ${n}`)) n++;
  return { make: n === 1 ? "Archive" : `Archive ${n}` };
}

/** how people say what ZARU does with a channel; any other setting is named by its path */
const USES: Readonly<Record<string, string>> = {
  "community.welcomeChannelId": "posts welcomes there",
  "community.goodbyeChannelId": "posts goodbyes there",
  "community.invitesChannelId": "posts who invited whom there",
  "features.levelUpChannelId": "posts level-ups there",
  "features.starboardChannelId": "posts starred messages there",
  "features.countingChannelId": "runs the counting game there",
  "features.birthdayChannelId": "posts birthdays there",
  "features.statsChannelId": "shows the member count there",
  "features.confessionChannelId": "posts confessions there",
  "features.announcementsChannelId": "posts announcements there",
  "features.digestChannelId": "posts the digest there",
  "features.freeGamesChannelId": "posts free games there",
  "features.musicChannelId": "plays music there",
  "features.aiChatChannelId": "answers there as the AI chat",
};

/** what ZARU or Discord does in this channel for everyone; hiding it stops that quietly, so a person confirms it */
async function usesOf(ctx: ToolContext, channel: AreaChannel): Promise<string[]> {
  const { client, guild } = ctx;
  const own = pathsTo(ctx.settings, [channel.id]).map((path) => USES[path] ?? `uses it in its settings (\`${path}\`)`);
  const rows = async (table: typeof feedSubscriptions | typeof scheduledPosts | typeof stickyMessages, what: string): Promise<string[]> => {
    const found = await client.db.select({ channelId: table.channelId }).from(table).where(and(eq(table.guildId, guild.id), eq(table.channelId, channel.id))).limit(1);
    return found.length ? [what] : [];
  };
  try {
    own.push(...(await rows(feedSubscriptions, "posts a feed there")), ...(await rows(scheduledPosts, "has a scheduled post for it")), ...(await rows(stickyMessages, "keeps a sticky note there")));
    const help = await helpModeOf(guild.id, channel.id);
    if (help) own.push(help === "answer" ? "answers questions there" : "watches it as a help channel");
  } catch (err) {
    ctx.log.warn({ err, channelId: channel.id }, "could not look up what ZARU does in a channel");
    own.push("may post there: I couldn't check");
  }
  return [...(own.length ? [`ZARU ${joinAnd(own.slice(0, 5))}.`] : []), ...(guild.systemChannelId === channel.id ? ["Discord posts who joined there."] : []), ...(guild.afkChannelId === channel.id ? ["It's the server's AFK channel."] : [])];
}

/** who still sees it afterwards through an entry of their own, and the single people who lose theirs */
type Closing = { entries: OverwriteSnapshot[]; stay: string[]; lose: GuildMember[] };

/** hidden from @everyone; staff roles that see it now keep it by name, other roles and people lose the View of their own */
async function closing(ctx: ToolContext, channel: AreaChannel): Promise<Closing> {
  const rows = rowsOf(ctx);
  const out: Closing = { entries: [], stay: [], lose: [] };
  const add = (id: string, type: "role" | "member", view: boolean | null): void => {
    const entry = settled(editedEntry(channel, id, type, { ViewChannel: view }));
    if (!sameEntry(entry, snapshotOverwrites(channel, [id])[0]!)) out.entries.push(entry);
  };
  for (const role of ctx.guild.roles.cache.values()) {
    const staff = !role.managed && isStaffRole(role, rows);
    if (staff && !role.permissions.has(P.Administrator) && channel.permissionsFor(role).has(P.ViewChannel)) add(role.id, "role", true);
  }
  for (const ow of channel.permissionOverwrites.cache.values()) {
    if (!ow.allow.has(P.ViewChannel) || ow.id === ctx.guild.id || ow.id === ctx.me.id || ctx.me.roles.cache.has(ow.id)) continue;
    if (ow.type === OverwriteType.Member) {
      const member = ctx.guild.members.cache.get(ow.id) ?? (await freshMember(ctx, ow.id));
      try {
        if (member) requireMemberTarget(ctx, member, { rule: "punish", protectedApplies: true });
      } catch (err) {
        if (!(err instanceof ToolRefusal)) throw err;
        out.stay.push(`<@${ow.id}>`);
        continue;
      }
      // someone who left just doesn't find it open when they come back
      if (member) out.lose.push(member);
      add(ow.id, "member", null);
      continue;
    }
    const role = ctx.guild.roles.cache.get(ow.id);
    if (!role || (!role.managed && isStaffRole(role, rows))) continue;
    try {
      requireRoleInReach(ctx, role);
      add(role.id, "role", null);
    } catch (err) {
      if (!(err instanceof ToolRefusal)) throw err;
      out.stay.push(`<@&${role.id}>`);
    }
  }
  add(ctx.guild.id, "role", false);
  return out;
}

const throughOwn = (stay: readonly string[]): string => `${named(stay)} can still see it through access of their own there`;

async function prepareArchive(ctx: ToolContext, channel: AreaChannel, reason: string): Promise<Prepared<ArchiveStep>> {
  const { guild } = ctx;
  if (channel.id === ctx.channel.id || channel.id === ctx.channel.parentId) throw new ToolRefusal("protected", "I won't archive the channel this conversation is in.");
  if (channel.id === guild.rulesChannelId || channel.id === guild.publicUpdatesChannelId) throw new ToolRefusal("unsupported", `Discord needs <#${channel.id}> while Community is on, so it can't be archived.`);
  await refuseOpenTicket(ctx, channel);
  const { parent } = channel;
  const hidden = !channel.permissionsFor(guild.roles.everyone).has(P.ViewChannel);
  if (isArchive(parent) && hidden) throw new ToolRefusal("invalid", `<#${channel.id}> is already archived.`);
  const place = isArchive(parent) ? { to: parent.id } : archiveFor(ctx);
  refuseLeavingAiFree(ctx, channel, "to" in place ? place.to : null, "archive");
  if ("make" in place) requireServerPerms(ctx, ["ManageChannels", "ManageRoles"]);
  const { entries, stay, lose } = await closing(ctx, channel);
  entries.push(...keepZaruIn(ctx, channel, entries).filter((mine) => !entries.some((one) => one.id === mine.id)));
  inSafeOrder(ctx, channel, entries);
  const diff = await overwritesDiff(ctx, channel, entries.filter((one) => one.id !== ctx.me.id));
  const uses = await usesOf(ctx, channel);
  const blind = !isServerOwner(ctx) && (permissionsAfter(ctx, channel, entries, ctx.member.id) & P.ViewChannel) === 0n;
  const velocity: VelocityCharge[] = [...("make" in place ? [charge("channel")] : []), ...lose.map((member) => charge("punish", member))];
  const warnings = [...uses, ...(stay.length ? [`${throughOwn(stay)}.`] : []), ...(blind ? ["You won't see it yourself after this."] : [])];
  return {
    input: { channel: channel.id, archived: true, reason, entries, to: "to" in place ? place.to : null, make: "make" in place ? place.make : null, others: stay },
    summary: withReason(`archive <#${channel.id}>: hide it from members and move it under ${"to" in place ? `<#${place.to}>` : `a new hidden category "${place.make}"`}`, reason),
    risk: uses.length ? "confirm" : "low",
    targets: [targetOf(channel), ...lose.map(targetOf)],
    ...("make" in place ? { creates: [{ kind: "category", name: place.make }] } : {}),
    ...(warnings.length ? { warnings } : {}),
    effect: stepEffect({ raises: true, punishes: lose.length > 0, grants: diff.grants, lowers: diff.lowers, access: diff.lines, gains: diff.gains }),
    ...(velocity.length ? { velocity } : {}),
  };
}

/** what ZARU's own archive left, when the channel is still exactly that way */
async function ownArchive(ctx: ToolContext, channel: AreaChannel): Promise<MoveUndo> {
  const parsed = moveUndo.safeParse((await newestBy(ctx, channel.id, "archive_channel"))?.undo?.data);
  const plan = parsed.success ? (parsed.data as MoveUndo) : null;
  if (plan?.mode !== "archive" || plan.channel !== channel.id || plan.to !== channel.parentId || !stillAs(channel, plan.after)) throw new ToolRefusal("unsupported", NO_RECORD);
  return plan;
}

/** the category it was in, or the top level when that one is gone, full or out of reach. One that is AI-free only through its category doesn't go there */
function oldPlace(ctx: ToolContext, channel: AreaChannel, id: string | null): { to: string | null; note: string[] } {
  if (id === null) return { to: null, note: [] };
  const category = ctx.guild.channels.cache.get(id);
  const fits = category?.type === ChannelType.GuildCategory && category.children.cache.size < CATEGORY_MAX && category.permissionsFor(ctx.me).has(P.ViewChannel | P.ManageChannels);
  if (fits) return { to: id, note: [] };
  refuseLeavingAiFree(ctx, channel, null, "move");
  return { to: null, note: [category ? "its old category is full or closed to ZARU, so it goes to the top level" : "its old category is gone, so it goes to the top level"] };
}

const asWarnings = (note: readonly string[]): string[] => note.map((line) => `ℹ️ ${line[0]!.toUpperCase()}${line.slice(1)}.`);

async function prepareReturn(ctx: ToolContext, channel: AreaChannel, reason: string): Promise<Prepared<ArchiveStep>> {
  const { before: recorded, from } = await ownArchive(ctx, channel);
  const { entries: before, notes: kept } = withoutQuarantined(ctx, channel, recorded);
  const danger = dangerComingBack(ctx, channel, before);
  if (danger.length) requireHoldsPerms(ctx, danger, channel);
  inSafeOrder(ctx, channel, before);
  const { to, note: placed } = oldPlace(ctx, channel, from);
  const note = [...placed, ...kept];
  return {
    input: { channel: channel.id, archived: false, reason, entries: before, to, make: null, others: note },
    summary: withReason(`take <#${channel.id}> out of the archive, exactly as it was before`, reason),
    risk: "low",
    targets: [targetOf(channel)],
    ...(note.length ? { warnings: asWarnings(note) } : {}),
    effect: await restoreEffect(ctx, channel, before),
    ...(danger.length ? { velocity: [charge("grant")] } : {}),
  };
}

/** hidden from the start, for staff and ZARU */
async function makeArchive(ctx: ToolContext, name: string, reason: string): Promise<CategoryChannel> {
  const staff = ctx.guild.roles.cache.filter((role) => !role.managed && isStaffRole(role, rowsOf(ctx)) && !role.permissions.has(P.Administrator));
  return ctx.guild.channels.create({
    name,
    type: ChannelType.GuildCategory,
    permissionOverwrites: [{ id: ctx.guild.id, deny: [P.ViewChannel] }, { id: ctx.me.id, type: OverwriteType.Member, allow: [P.ViewChannel, P.ManageChannels] }, ...staff.map((role) => ({ id: role.id, type: OverwriteType.Role, allow: [P.ViewChannel] }))],
    reason,
  });
}

/** its own permissions stay as they are, whatever the category has */
const move = (channel: AreaChannel, to: string | null, reason: string): Promise<unknown> => ("setParent" in channel ? channel.setParent(to, { lockPermissions: false, reason }) : Promise.resolve());

async function run({ input: step }: Prepared<ArchiveStep>, ctx: ToolContext): Promise<ToolOutcome> {
  const channel = areaStillHere(ctx, step.channel);
  const reason = auditReason(ctx.auditReason, step.reason);
  const from = channel.parentId;
  const before = snapshotOverwrites(channel, step.entries.map((one) => one.id));
  const mode = step.archived ? "archive" : "unarchive";
  let made: CategoryChannel | null = null;
  const done = (to: string | null): UndoPlan => ({
    tool: "archive_channel",
    data: { channel: channel.id, before, after: step.entries, mode, from, to, made: made !== null } satisfies MoveUndo as unknown as JsonValue,
    summary: step.archived ? `take <#${channel.id}> out of the archive, exactly as it was` : `archive <#${channel.id}> again`,
    fidelity: "full",
  });
  if (!step.archived) {
    if (from !== step.to) await move(channel, step.to, reason);
    await writeEntries(ctx, channel, step.entries, reason);
    return { ok: true, summary: [`<#${channel.id}> is out of the archive, as it was before`, ...step.others].join("; "), undo: done(step.to) };
  }
  if (step.make) made = await makeArchive(ctx, step.make, reason);
  const to = made?.id ?? step.to;
  // first closed, then moved: it is never open under a category where nobody looks for it
  await writeEntries(ctx, channel, step.entries, reason);
  const created = made ? { created: [{ kind: "category" as const, name: made.name, id: made.id }] } : {};
  try {
    if (from !== to) await move(channel, to, reason);
  } catch (err) {
    ctx.log.warn({ err, channelId: channel.id }, "an archived channel could not be moved");
    return { ok: false, summary: `<#${channel.id}> is hidden from members, but Discord didn't let me move it under the archive`, undo: done(from), ...created };
  }
  return { ok: true, summary: [`archived <#${channel.id}>: members don't see it now, and nothing in it is gone`, ...(step.others.length ? [throughOwn(step.others)] : [])].join("; "), undo: done(to), ...created };
}

// ───────────────────────────────────────────────────────────── undo

/** the part of an Undo that access.ts knows; the entries that were never changed have nothing to go back to */
const accessPart = ({ channel, before, after, mode }: MoveUndo): JsonValue => ({ channel, before, after, mode }) as unknown as JsonValue;
const changedAny = ({ before, after }: MoveUndo): boolean => before.some((one, i) => !sameEntry(one, after[i] ?? one));

/** the category ZARU made for this one channel, while nothing else is in it and it is as ZARU made it */
function madeForIt(ctx: ToolContext, plan: MoveUndo): CategoryChannel | null {
  const category = plan.made && plan.to ? ctx.guild.channels.cache.get(plan.to) : undefined;
  return category?.type === ChannelType.GuildCategory && isArchive(category) && category.children.cache.every((child) => child.id === plan.channel) ? category : null;
}

async function prepareUndo(data: JsonValue, ctx: ToolContext): Promise<Prepared> {
  const plan = undoData(moveUndo, data) as MoveUndo;
  const channel = areaStillHere(ctx, plan.channel);
  await requireChannelPerms(ctx, channel, ["ManageChannels"], "bot");
  // without View Channel: the archive itself may have hidden it from them
  if (!ctx.member.permissionsIn(channel).has(P.ManageChannels)) throw new ToolRefusal("asker_permission", `You need **Manage Channels** in <#${channel.id}> for that.`);
  if (channel.parentId !== plan.to) throw new ToolRefusal("drift", `Changed since: someone moved <#${channel.id}>.`);
  let step: Prepared;
  if (changedAny(plan)) step = await prepareOverwriteUndo(accessPart(plan), ctx);
  else {
    refuseLogChannel(ctx, channel);
    await requireChannelPerms(ctx, channel, ["ManageChannels"]);
    await requireNoNewerAction(ctx, await undoneRow(ctx), [channel.id]);
    step = { input: data, summary: "", risk: "low", targets: [targetOf(channel)], effect: stepEffect({ restores: true }) };
  }
  const empty = plan.mode === "archive" ? madeForIt(ctx, plan) : null;
  const warnings = [...asWarnings(oldPlace(ctx, channel, plan.from).note), ...(step.warnings ?? [])];
  return {
    ...step,
    input: data,
    summary: plan.mode === "archive" ? `take <#${channel.id}> out of the archive, exactly as it was${empty ? `, and delete the empty category <#${empty.id}>` : ""}` : `archive <#${channel.id}> again`,
    targets: [...step.targets, ...(empty ? [targetOf(empty) as TargetRef] : [])],
    ...(warnings.length ? { warnings } : {}),
  };
}

async function undo(prepared: Prepared, ctx: ToolContext): Promise<ToolOutcome> {
  const plan = undoData(moveUndo, prepared.input) as MoveUndo;
  const channel = areaStillHere(ctx, plan.channel);
  const reason = auditReason(ctx.auditReason, "undo");
  const { to, note } = oldPlace(ctx, channel, plan.from);
  const access = async (): Promise<ToolOutcome> => (changedAny(plan) ? undoOverwrites({ ...prepared, input: accessPart(plan) }, ctx) : { ok: true, summary: `put <#${channel.id}> back` });
  // out of the archive: moved first and opened last. Into it: closed first
  const closes = plan.mode === "unarchive";
  let result = closes ? await access() : null;
  if (result && !result.ok) return result;
  if (channel.parentId !== to) await move(channel, to, reason);
  result ??= await access();
  if (!result.ok) return result;
  const empty = plan.mode === "archive" ? madeForIt(ctx, plan) : null;
  if (empty && prepared.targets.some((target) => target.id === empty.id) && !empty.children.cache.size) {
    await empty.delete(reason).catch((err: unknown) => ctx.log.warn({ err, channelId: empty.id }, "an empty archive category could not be deleted"));
  }
  return { ok: true, summary: [closes ? `archived <#${channel.id}> again` : `took <#${channel.id}> out of the archive`, result.summary, ...note].join("; ") };
}

export const archiveChannel: AgentTool<z.infer<typeof input>, ArchiveStep> = {
  name: "archive_channel",
  group: "channels",
  description:
    "Hide a channel from members, under the Archive category: staff who see it keep it, nothing is deleted. Offer this when someone wants to delete a channel with messages.",
  inputSchema: toolSchema({ channel: p.str('A mention, an id, the exact name or "here"'), archived: p.bool("false puts it back as it was"), reason: p.str("Their own reason, or empty; never your guess") }),
  input,
  modes: MODES,
  minRank: "admin",
  askerPerms: [],
  botPerms: [],
  risk: "low",
  commands: commandFamily("lock"),
  targetRule: "none",
  mfa: true,
  async prepare({ channel: ref, archived, reason }, ctx) {
    const channel = await resolveChannel(ctx, ref, { exact: true });
    if (channel.isThread()) throw new ToolRefusal("unsupported", "A thread isn't archived this way; close the thread instead.");
    if ("children" in channel) throw new ToolRefusal("unsupported", `Archive the channels in <#${channel.id}> instead: ${plural(channel.children.cache.size, "channel")} ${channel.children.cache.size === 1 ? "is" : "are"} in it.`);
    refuseLogChannel(ctx, channel);
    await requireChannelPerms(ctx, channel, ["ManageChannels", "ManageRoles"]);
    return archived ? prepareArchive(ctx, channel, cleanReason(reason)) : prepareReturn(ctx, channel, cleanReason(reason));
  },
  execute: run,
  prepareUndo,
  undo,
};
