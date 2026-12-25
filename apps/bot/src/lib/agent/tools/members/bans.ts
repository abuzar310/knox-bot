// Bans (design.md §2.3, Q2): a mod may ban and unban through ZARU when they hold Ban Members themselves, always on a
// card. ban_user works for members and for the id of someone who isn't here; a temporary ban is a case with a length,
// which the same job that serves /tempban lifts.
import { RESTJSONErrorCodes, type GuildBan, type User } from "discord.js";
import { z } from "zod";
import { activeBanCases, createCase, deactivateActiveBans, hasNewerBanCase } from "../../../../modules/moderation/lib/cases.js";
import { formatDuration } from "../../../../modules/moderation/lib/duration.js";
import { notifyTarget, sendModLog } from "../../../../modules/moderation/lib/modlog.js";
import { auditReason } from "../../audit.js";
import { ToolRefusal } from "../../errors.js";
import { commandFamily, requireMemberTarget } from "../../gate.js";
import { stepEffect } from "../../policy.js";
import { p, toolSchema } from "../../registry.js";
import { discordCode, requireSeen, resolveUser, targetOf } from "../../resolve.js";
import { label } from "../../sanitize.js";
import { requireNoNewerAction } from "../../undo-kit.js";
import type { AgentTool, JsonValue, TargetRef, ToolContext, ToolOutcome } from "../../types.js";
import { messagesCharge, outsider, personOf } from "./bulk-kit.js";
import { MODES, caseLine, caseNote, caseReason, charge, cleanReason, freshMember, plural, reasonRef, stamp, undoData, undoneRow, withReason } from "./shared.js";

const HOUR_MS = 3_600_000;
const DAY_S = 86_400;
const BAN_PAGE = 1_000;
const BAN_PAGES = 5;

/** the ban as Discord has it, or null when they aren't banned; any other answer refuses */
async function fetchBan(ctx: ToolContext, userId: string): Promise<GuildBan | null> {
  try {
    return await ctx.guild.bans.fetch({ user: userId, force: true });
  } catch (err) {
    if (discordCode(err) === RESTJSONErrorCodes.UnknownBan) return null;
    throw new ToolRefusal("not_found", `I couldn't check the ban list for <@${userId}> right now; try again in a moment.`);
  }
}

const userTarget = (user: Pick<User, "id" | "username">): TargetRef => ({ kind: "user", id: user.id, label: label(`@${user.username}`, 40) });

type BanRun = { user: string; reason: string; deleteDays: number; durationMs: number | null };

/** the ban itself, then its case; a case that can't be written is said out loud, since only a case ends a temporary ban */
async function runBan(ctx: ToolContext, run: BanRun): Promise<{ caseNumber: number | null }> {
  const user = await ctx.client.users.fetch(run.user);
  const reason = caseReason(ctx, run.reason);
  const member = await freshMember(ctx, run.user);
  if (member) {
    requireMemberTarget(ctx, member, { rule: "punish", protectedApplies: true, botNeeds: "ban" });
    // a DM can't open once they are gone
    await notifyTarget(user, ctx.guild, "banned", reason, run.durationMs);
  }
  const why = run.durationMs === null ? reason : `${reason} (temporary, ${formatDuration(run.durationMs)})`;
  await ctx.guild.bans.create(run.user, { reason: auditReason(ctx.auditReason, why), deleteMessageSeconds: run.deleteDays * DAY_S });
  try {
    // this ban replaces any earlier one, so only this case's time decides when it ends
    await deactivateActiveBans(ctx.client.db, ctx.guild.id, run.user);
    const modCase = await createCase(ctx.client.db, { guildId: ctx.guild.id, type: "ban", targetId: run.user, moderatorId: ctx.member.id, reason, durationMs: run.durationMs, active: true });
    await sendModLog(ctx.guild, ctx.settings, {
      title: run.durationMs === null ? "Member banned" : "Member temporarily banned",
      caseNumber: modCase!.caseNumber,
      action: run.durationMs === null ? "ban" : "tempban",
      target: user,
      moderator: ctx.member.user,
      reason,
      durationMs: run.durationMs,
      color: 0xd7263d,
    });
    return { caseNumber: modCase!.caseNumber };
  } catch (err) {
    ctx.log.error({ err, userId: run.user }, "a ban's case could not be written");
    return { caseNumber: null };
  }
}

/** by id, so it works however long the ban list is */
async function runUnban(ctx: ToolContext, userId: string, reason: string): Promise<{ caseNumber: number | null }> {
  await ctx.guild.bans.remove(userId, auditReason(ctx.auditReason, reason));
  try {
    await deactivateActiveBans(ctx.client.db, ctx.guild.id, userId);
    const modCase = await createCase(ctx.client.db, { guildId: ctx.guild.id, type: "unban", targetId: userId, moderatorId: ctx.member.id, reason, active: false });
    const user = await ctx.client.users.fetch(userId).catch(() => null);
    if (user) await sendModLog(ctx.guild, ctx.settings, { title: "Member unbanned", caseNumber: modCase!.caseNumber, action: "unban", target: user, moderator: ctx.member.user, reason });
    return { caseNumber: modCase!.caseNumber };
  } catch (err) {
    ctx.log.error({ err, userId }, "an unban's case could not be written");
    return { caseNumber: null };
  }
}

// ───────────────────────────────────────────────────────────── ban_user

const banInput = z
  .object({ user: z.string(), reason: z.string(), delete_message_days: z.number().int().min(0).max(7), duration_hours: z.number().int().min(0).max(8_760) })
  .strict();
const banUndo = z.object({ user: z.string(), case: z.number().nullable() }).strict();
/** `running`: the temporary ban this one replaces */
type BanStep = { user: string; member: boolean; reason: string; deleteDays: number; hours: number; running: { case: number; ends: string } | null };

const banUser: AgentTool<z.infer<typeof banInput>, BanStep> = {
  name: "ban_user",
  group: "moderation",
  description:
    "Ban someone. Works for a member, and for a user id of someone who already left or never joined. duration_hours above 0 makes it a temporary ban that ZARU lifts automatically; delete_message_days removes their last 0-7 days of messages everywhere in the server. Always goes on the approval card.",
  inputSchema: toolSchema({
    user: p.str("A mention like <@123>, a user id (also of someone who isn't on the server), or a member's exact username or display name"),
    reason: p.str(reasonRef("the case, the DM and the audit log")),
    delete_message_days: p.int("0 to 7: how many days of their messages to delete. 0 unless the asker wants them gone"),
    duration_hours: p.int("0 to 8760 (a year). 0 = permanent"),
  }),
  input: banInput,
  strict: true,
  modes: MODES,
  minRank: "mod",
  askerPerms: ["BanMembers"],
  botPerms: ["BanMembers"],
  risk: "confirm",
  commands: commandFamily("ban"),
  targetRule: "punish",
  async prepare(input, ctx) {
    const who = await resolveUser(ctx, input.user);
    if (who.member) requireMemberTarget(ctx, who.member, { rule: "punish", protectedApplies: true, botNeeds: "ban" });
    const banned = who.member ? null : await fetchBan(ctx, who.id);
    let running: BanStep["running"] = null;
    if (banned) {
      const [latest] = await activeBanCases(ctx.client.db, ctx.guild.id, who.id);
      if (latest?.durationMs) running = { case: latest.caseNumber, ends: new Date(latest.createdAt.getTime() + latest.durationMs).toISOString() };
      if (input.duration_hours === 0 && !running) throw new ToolRefusal("invalid", `<@${who.id}> is already banned.`);
      // a temporary ban on top would lift the permanent one when it runs out
      if (input.duration_hours > 0 && !running) throw new ToolRefusal("invalid", `<@${who.id}> is already banned without an end date. Unban them first if the ban should end.`);
    }
    const reason = cleanReason(input.reason);
    const length = input.duration_hours > 0 ? `for ${formatDuration(input.duration_hours * HOUR_MS)}` : "permanently";
    const wipe = input.delete_message_days > 0 ? `, deleting their last ${plural(input.delete_message_days, "day")} of messages` : "";
    return {
      input: { user: who.id, member: who.member !== null, reason, deleteDays: input.delete_message_days, hours: input.duration_hours, running },
      summary: withReason(`ban <@${who.id}> ${length}${wipe}`, reason),
      risk: "confirm",
      targets: [who.member ? targetOf(who.member) : { kind: "user", id: who.id, label: who.label }],
      ...(wipe ? { irreversible: "the deleted messages stay deleted" } : {}),
      ...(banned ? { warnings: ["They are temporarily banned now; this replaces that ban."] } : who.member ? {} : { warnings: ["ℹ️ They aren't on the server."] }),
      effect: stepEffect({ punishes: true }),
      velocity: [charge("ban", who.member ?? { createdAt: who.createdAt }), ...(await messagesCharge(ctx, [who.member ? personOf(who.member) : outsider(who.id)], input.delete_message_days))],
    };
  },
  async recheck(prepared, ctx) {
    const { user, reason, deleteDays, hours, running } = prepared.input;
    const fresh = await banUser.prepare({ user: `<@${user}>`, reason, delete_message_days: deleteDays, duration_hours: hours }, ctx);
    const now = fresh.input.running;
    if (now && hours > 0 && now.case !== running?.case && Date.parse(now.ends) > Date.now() + hours * HOUR_MS) {
      throw new ToolRefusal("drift", `<@${user}> is banned until ${stamp(Date.parse(now.ends))} by now (case #${now.case}), and this would end it sooner.`);
    }
    return fresh;
  },
  async execute({ input }, ctx) {
    const durationMs = input.hours > 0 ? input.hours * HOUR_MS : null;
    const { caseNumber } = await runBan(ctx, { user: input.user, reason: input.reason, deleteDays: input.deleteDays, durationMs });
    const length = durationMs === null ? "" : ` for ${formatDuration(durationMs)}`;
    const lost = caseNumber === null ? (durationMs === null ? "; the case couldn't be saved" : "; the case couldn't be saved, so the ban will NOT end by itself: unban them by hand") : "";
    const outcome: ToolOutcome = { ok: true, summary: `banned <@${input.user}>${length}${caseNote(caseNumber)}${lost}`, data: { case: caseNumber } };
    // a ban that replaced another has no simple reverse
    if (!input.running) {
      outcome.undo = {
        tool: "ban_user",
        data: { user: input.user, case: caseNumber },
        summary: `unban <@${input.user}>${input.deleteDays ? "; the deleted messages stay deleted" : ""}`,
        fidelity: "partial",
      };
    }
    return outcome;
  },
  async prepareUndo(data, ctx) {
    const plan = undoData(banUndo, data);
    const row = await undoneRow(ctx);
    const ban = await fetchBan(ctx, plan.user);
    if (!ban) throw new ToolRefusal("drift", `<@${plan.user}> isn't banned any more.`);
    if (plan.case !== null && (await hasNewerBanCase(ctx.client.db, ctx.guild.id, plan.user, plan.case))) {
      throw new ToolRefusal("drift", `Changed since: there is a newer ban or unban case for <@${plan.user}>.`);
    }
    await requireNoNewerAction(ctx, row, [plan.user]);
    return {
      input: plan as JsonValue,
      summary: `unban <@${plan.user}>${caseNote(plan.case)}`,
      risk: "low",
      targets: [userTarget(ban.user)],
      effect: stepEffect({ lowers: true, restores: true }),
    };
  },
  async undo(prepared, ctx) {
    const plan = undoData(banUndo, prepared.input);
    const { caseNumber } = await runUnban(ctx, plan.user, `Undo${plan.case === null ? "" : ` of case #${plan.case}`}`);
    return { ok: true, summary: `unbanned <@${plan.user}>${caseNote(caseNumber)}` };
  },
};

// ───────────────────────────────────────────────────────────── unban_user

const fold = (name: string): string => name.normalize("NFKC").trim().toLowerCase();

/** the ban for an id or mention, or the one ban whose username or tag is exactly this */
async function resolveBan(ctx: ToolContext, ref: string): Promise<GuildBan> {
  const raw = ref.trim();
  const id = /^<@!?(\d{17,20})>$/.exec(raw)?.[1] ?? (/^\d{17,20}$/.test(raw) ? raw : null);
  if (id) {
    requireSeen(ctx, id);
    const ban = await fetchBan(ctx, id);
    if (!ban) throw new ToolRefusal("invalid", `<@${id}> isn't banned here.`);
    return ban;
  }
  const want = fold(raw.replace(/^@/, ""));
  if (!want) throw new ToolRefusal("invalid", "Say who to unban: a user id, or their exact username.");
  const same: GuildBan[] = [];
  let after: string | undefined;
  let complete = false;
  for (let page = 0; page < BAN_PAGES && !complete; page++) {
    const bans = await ctx.guild.bans.fetch({ limit: BAN_PAGE, ...(after ? { after } : {}), cache: false });
    for (const ban of bans.values()) {
      if ([ban.user.username, ban.user.tag, ban.user.globalName].some((name) => name && fold(name) === want)) same.push(ban);
    }
    complete = bans.size < BAN_PAGE;
    after = [...bans.keys()].sort((a, b) => (BigInt(a) < BigInt(b) ? -1 : 1)).at(-1);
  }
  if (same.length > 1) {
    throw new ToolRefusal("ambiguous", `${same.length} banned people are called that; which one did you mean?`, same.slice(0, 10).map((ban) => ({ id: ban.user.id, label: label(`@${ban.user.username}`, 40) })));
  }
  if (!same.length) throw new ToolRefusal("not_found", complete ? "Nobody on the ban list has exactly that name." : "I can't find that name in the first bans I checked; use their user id.");
  return same[0]!;
}

const unbanInput = z.object({ user: z.string(), reason: z.string() }).strict();
const banAgain = z.object({ user: z.string(), reason: z.string(), until: z.string().nullable() }).strict();

const unbanUser: AgentTool<z.infer<typeof unbanInput>, { user: string; reason: string; banReason: string; until: string | null }> = {
  name: "unban_user",
  group: "moderation",
  description:
    "Lift a ban. Accepts a user id, or a username or tag from the ban list. Unbanning lowers a protection, so it always goes on the approval card, which shows the ban's case and reason.",
  inputSchema: toolSchema({ user: p.str("A user id or mention, or the exact username from the ban list"), reason: p.str(reasonRef("the case and the audit log")) }),
  input: unbanInput,
  modes: MODES,
  minRank: "mod",
  askerPerms: ["BanMembers"],
  botPerms: ["BanMembers"],
  risk: "confirm",
  commands: commandFamily("ban"),
  targetRule: "affect",
  async prepare(input, ctx) {
    const ban = await resolveBan(ctx, input.user);
    const reason = cleanReason(input.reason);
    const [latest] = await activeBanCases(ctx.client.db, ctx.guild.id, ban.user.id).catch(() => []);
    const ends = latest?.durationMs ? latest.createdAt.getTime() + latest.durationMs : null;
    const banReason = latest?.reason ?? ban.reason ?? "";
    return {
      input: { user: ban.user.id, reason, banReason: cleanReason(banReason), until: ends === null ? null : new Date(ends).toISOString() },
      summary: withReason(`unban <@${ban.user.id}>${caseNote(latest?.caseNumber ?? null)}`, reason),
      risk: "confirm",
      targets: [userTarget(ban.user)],
      warnings: [latest ? caseLine(latest.caseNumber, latest.reason) : `🧾 banned without a ZARU case${ban.reason ? `: ${label(ban.reason, 200)}` : ", no reason on record"}`],
      effect: stepEffect({ lowers: true }),
    };
  },
  async execute({ input }, ctx) {
    const { caseNumber } = await runUnban(ctx, input.user, caseReason(ctx, input.reason));
    const over = input.until !== null && Date.parse(input.until) <= Date.now() + HOUR_MS;
    return {
      ok: true,
      summary: `unbanned <@${input.user}>${caseNote(caseNumber)}`,
      data: { case: caseNumber },
      ...(over ? {} : { undo: { tool: "unban_user", data: { user: input.user, reason: input.banReason, until: input.until }, summary: `ban <@${input.user}> again`, fidelity: "full" as const } }),
    };
  },
  async prepareUndo(data, ctx) {
    const plan = undoData(banAgain, data);
    const row = await undoneRow(ctx);
    if (plan.until !== null && Date.parse(plan.until) <= Date.now()) throw new ToolRefusal("drift", "That temporary ban would be over by now.");
    const member = await freshMember(ctx, plan.user);
    if (member) requireMemberTarget(ctx, member, { rule: "punish", protectedApplies: true, botNeeds: "ban" });
    else if (await fetchBan(ctx, plan.user)) throw new ToolRefusal("drift", `<@${plan.user}> is already banned again.`);
    await requireNoNewerAction(ctx, row, [plan.user]);
    const user = member?.user ?? (await ctx.client.users.fetch(plan.user));
    return {
      input: plan as JsonValue,
      summary: `ban <@${plan.user}> again${plan.until === null ? "" : ` until ${stamp(Date.parse(plan.until))}`}`,
      risk: "confirm",
      targets: [member ? targetOf(member) : userTarget(user)],
      effect: stepEffect({ punishes: true, restores: true }),
      velocity: [charge("ban", member ?? { createdAt: user.createdAt })],
    };
  },
  async undo(prepared, ctx) {
    const plan = undoData(banAgain, prepared.input);
    const durationMs = plan.until === null ? null : Math.max(60_000, Date.parse(plan.until) - Date.now());
    const { caseNumber } = await runBan(ctx, { user: plan.user, reason: plan.reason || "Undo: the ban is back", deleteDays: 0, durationMs });
    return { ok: true, summary: `banned <@${plan.user}> again${caseNote(caseNumber)}` };
  },
};

export const BAN_TOOLS = [banUser, unbanUser];
