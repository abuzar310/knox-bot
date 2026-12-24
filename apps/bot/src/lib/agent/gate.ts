// Authority is code, not words (design.md §1.2). gateTool runs checks 1-7 of the gate for every tool call (again at
// Approve and Undo with the live member); the require* helpers implement 9-13 for the tools' prepare(). Every
// permission refusal names what is missing and where, and every hierarchy refusal names the role ZARU must sit
// above (Q10).
import {
  ChannelType,
  GuildMFALevel,
  OverwriteType,
  PermissionFlagsBits,
  PermissionsBitField,
  type Guild,
  type GuildBasedChannel,
  type GuildMember,
  type MessageMentionOptions,
  type NonThreadGuildBasedChannel,
  type Role,
  type ThreadChannel,
} from "discord.js";
import { eq } from "drizzle-orm";
import { reactionPanels } from "@knox/db";
import { modeAllows } from "@knox/config";
import { RANK_ORDER, hasMinRank, type KnoxRank } from "@knox/shared";
import type { CommandOverrideRow, PermissionRoleRow } from "../../types.js";
import type { KnoxClient } from "../../client.js";
import { SETTINGS_LOADING_REASON, isConfigUnknown, overrideDecision, resolveKnoxRank } from "../../permissions/resolve.js";
import { checkReply } from "../ai-reply-guard.js";
import { keptRoleAbove } from "../role-guard.js";
import { roleGrantProblem } from "../roles.js";
import { findPhishingHost } from "../safety/phish-list.js";
import { ToolRefusal } from "./errors.js";
import { agentCaps, guildAiPolicy } from "./flags.js";
import { peekGovernance, peekPolicy, policyFor, unknownLine, type Governance } from "./governance/policy-cache.js";
import { bitsOf, permissionKeysOf, permissionWord } from "./perm-words.js";
import { soon } from "./context/soon.js";
import { cleanText, oneLine } from "./sanitize.js";
import type { AnyAgentTool, Asker, PermissionKey, TargetRule, ToolContext } from "./types.js";

const P = PermissionFlagsBits;

// ───────────────────────────────────────────────────────────── permission lists

/** granting one makes the step confirm and counts toward the "grant" velocity (design.md §2.0) */
export const DANGEROUS_PERMS: readonly PermissionKey[] = [
  "Administrator",
  "ManageGuild",
  "ManageRoles",
  "ManageChannels",
  "ManageWebhooks",
  "BanMembers",
  "KickMembers",
  "ModerateMembers",
  "ManageMessages",
  "MentionEveryone",
  "ManageNicknames",
  "ManageGuildExpressions",
  "ManageEvents",
  "ManageThreads",
  "ViewAuditLog",
  "MoveMembers",
  "MuteMembers",
  "DeafenMembers",
];

/**
 * Permissions Discord gates behind the user's 2FA in a guild with elevated MFA: the ones its permission table marks
 * with "*" (Kick, Ban, Administrator, Manage Channels, Server, Messages, Roles, Webhooks, Threads, Expressions,
 * monetization analytics). Timeout and Pin Messages aren't marked; they are kept here on purpose, since both are
 * moderation: a wrong "yes" here only means the owner decides.
 */
export const MFA_PERMS: readonly PermissionKey[] = [
  "KickMembers",
  "BanMembers",
  "Administrator",
  "ManageChannels",
  "ManageGuild",
  "ManageMessages",
  "ManageRoles",
  "ManageWebhooks",
  "ManageThreads",
  "ManageGuildExpressions",
  "ModerateMembers",
  "ViewCreatorMonetizationAnalytics",
  "PinMessages",
];

/** what makes a role "staff" for the leak guard and the access diff: every dangerous power but Mention Everyone */
export const MODERATION_POWERS: readonly PermissionKey[] = DANGEROUS_PERMS.filter((key) => key !== "MentionEveryone");

/** the dangerous permissions among these (a role's bitfield, or flag names) */
export function grantsDanger(perms: readonly PermissionKey[] | bigint): PermissionKey[] {
  const bits = typeof perms === "bigint" ? perms : bitsOf(perms);
  return DANGEROUS_PERMS.filter((key) => (bits & P[key]) === P[key]);
}

// ───────────────────────────────────────────────────────────── /safety command families (design.md §1.2 check 3)

/** each tool lists its whole family in tool.commands; a test checks every name is a real slash command */
export const COMMAND_FAMILIES = {
  ban: ["ban", "tempban", "unban"],
  kick: ["kick"],
  mute: ["mute", "unmute"],
  warn: ["warn"],
  purge: ["purge"],
  lock: ["lock", "unlock"],
  slowmode: ["slowmode"],
  quarantine: ["quarantine"],
  temprole: ["temprole"],
  raid: ["raidmode", "antiraid"],
  giveaway: ["giveaway"],
  tag: ["tag"],
  schedule: ["schedule"],
  autoresponse: ["autoresponse"],
  feed: ["feed"],
  automod: ["automod"],
  case: ["case"],
  modmail: ["modmail"],
  kb: ["kb"],
  zaru: ["zaru"],
  ask: ["ask"],
} as const satisfies Record<string, readonly string[]>;

export type CommandFamily = keyof typeof COMMAND_FAMILIES;

/** the real slash command names of a family, for tool.commands */
export function commandFamily(...families: CommandFamily[]): readonly string[] {
  return [...new Set(families.flatMap((family) => COMMAND_FAMILIES[family]))];
}

// ───────────────────────────────────────────────────────────── the config a context was built with

type ContextConfig = {
  rows: readonly PermissionRoleRow[];
  overrides: readonly CommandOverrideRow[];
  /** the server's own AI settings; null: unknown, which refuses every write */
  governance: Governance | null;
};
const contextConfigs = new WeakMap<object, ContextConfig>();

/** makeToolContext records the staff mapping and /safety overrides it read, so the sync helpers below use the same ones */
export function bindContextConfig(ctx: ToolContext, config: ContextConfig): void {
  contextConfigs.set(ctx, config);
}

/** the staff mapping and overrides for this context: what makeToolContext read, else the cached config, else null (unknown) */
export function contextConfig(ctx: ToolContext): ContextConfig | null {
  const bound = contextConfigs.get(ctx);
  if (bound) return bound;
  const cached = (ctx.client as Partial<KnoxClient>).guildConfig?.peek?.(ctx.guild.id);
  return cached ? { rows: cached.permissionRows, overrides: cached.overrides, governance: peekGovernance(ctx.client, ctx.guild.id) } : null;
}

// ───────────────────────────────────────────────────────────── ranks

/**
 * The guild owner; else the owner's staff mapping (resolveKnoxRank without name guesses); else real Discord powers. Staff
 * on the owner's own list (/ai trust) count as owner for the AI: the list lifts staff, and never makes anyone staff
 */
export function agentRankOf(member: GuildMember, rows: readonly PermissionRoleRow[]): KnoxRank {
  const rank = resolveKnoxRank(member, rows as PermissionRoleRow[], { guessFromNames: false });
  return hasMinRank(rank, "mod") && peekPolicy(member.guild)?.coOwnerIds.includes(member.id) ? "owner" : rank;
}

const STAFF_RANKS: ReadonlySet<KnoxRank> = new Set<KnoxRank>(["owner", "admin", "mod"]);

/** a staff role: rank-mapped to mod or above, or holding a moderation power */
export function isStaffRole(role: Role, rows: readonly PermissionRoleRow[]): boolean {
  if (role.id === role.guild.id) return false;
  if (rows.some((row) => row.roleId === role.id && STAFF_RANKS.has(row.rank))) return true;
  return MODERATION_POWERS.some((key) => role.permissions.has(P[key]));
}

/** the owner, or a member holding a staff role */
export function isStaffMember(member: GuildMember, rows: readonly PermissionRoleRow[]): boolean {
  if (member.id === member.guild.ownerId) return true;
  for (const role of member.roles.cache.values()) if (isStaffRole(role, rows)) return true;
  return false;
}

/** the server switched the AI's work off (/ai mode). Settings nobody could read yet say nothing here: gateTool refuses on those */
export function actionsOff(guild: Guild): boolean {
  const policy = peekPolicy(guild);
  return !!policy && !modeAllows(policy.mode, "staffActions");
}

/** the snapshot of who is asking, for prompts and records only: every check re-reads the live member */
export function askerFrom(member: GuildMember, rank: KnoxRank, channelId: string): Asker {
  const guild = member.guild;
  const isGuildOwner = member.id === guild.ownerId;
  const overrides = (member.client as unknown as Partial<KnoxClient>).guildConfig?.peek?.(guild.id)?.overrides ?? [];
  const zaruDenied = !isGuildOwner && overrideDecision(member, "zaru", overrides as CommandOverrideRow[]) === "deny";
  const roleNames = [...member.roles.cache.values()]
    .filter((r) => r.id !== guild.id && !r.managed)
    .sort((a, b) => b.position - a.position)
    .slice(0, 12)
    .map((r) => oneLine(r.name, 100));
  return {
    guildId: guild.id,
    channelId,
    userId: member.id,
    username: oneLine(member.user.username, 40),
    rank,
    mode: hasMinRank(rank, "mod") && guildAiPolicy(guild).agent && !zaruDenied && !actionsOff(guild) ? "agent" : "answer",
    isGuildOwner,
    roleNames,
  };
}

// ───────────────────────────────────────────────────────────── Q10 lines

const SPLITS: Partial<Record<PermissionKey, string>> = {
  PinMessages: "Discord split it from Manage Messages in 2026",
  CreateGuildExpressions: "Discord split it from Manage Expressions",
  CreateEvents: "Discord split it from Manage Events",
};

function joinAnd(items: string[]): string {
  if (items.length <= 1) return items[0] ?? "";
  return `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

/**
 * Q10: what is missing and how to grant it, for refusals and failed steps: "ZARU is missing **Pin Messages** in <#1>. An
 * admin can add it to ZARU's role (Server Settings → Roles) or in that channel's permissions; Discord split it from
 * Manage Messages in 2026." For the asker: "You need **Ban Members** for that."
 */
export function missingPermsLine(who: "bot" | "asker", missing: readonly PermissionKey[], where: GuildBasedChannel | "server"): string {
  // discord.js lists Manage Expressions twice (its old name is an alias of the same bit)
  const keys = [...new Set(missing.map((key): PermissionKey => (key === "ManageEmojisAndStickers" ? "ManageGuildExpressions" : key)))];
  const names = joinAnd([...new Set(keys.map((key) => `**${permissionWord(key)}**`))]) || "a permission";
  if (who === "asker") return where === "server" ? `You need ${names} for that.` : `You need ${names} in <#${where.id}> for that.`;
  const it = keys.length > 1 ? "them" : "it";
  const place = where === "server" ? "on this server" : `in <#${where.id}>`;
  const how = where === "server" ? `An admin can add ${it} to ZARU's role (Server Settings → Roles)` : `An admin can add ${it} to ZARU's role (Server Settings → Roles) or in that channel's permissions`;
  const splits = keys.map((key) => SPLITS[key]).filter((s): s is string => !!s);
  return `ZARU is missing ${names} ${place}. ${how}${splits.length ? `; ${splits.join("; ")}` : ""}.`;
}

/** the hierarchy fix an admin can make (Q10): ZARU's own role must sit above this one */
export function dragAboveLine(role: Role): string {
  return role.id === role.guild.id ? "" : `Drag ZARU's role above <@&${role.id}> in Server Settings → Roles.`;
}

// ───────────────────────────────────────────────────────────── gate checks 1-7

function isMfaTool(tool: AnyAgentTool): boolean {
  return tool.mfa ?? tool.askerPerms.some((perm) => MFA_PERMS.includes(perm));
}

/** the commands for talking to ZARU, not for doing something through it */
const TALKING: ReadonlySet<string> = new Set([...COMMAND_FAMILIES.zaru, ...COMMAND_FAMILIES.ask]);

/** a timeout takes every power away in Discord until it ends (administrators and the owner can't be timed out), so ZARU lends none */
export function requireNotTimedOut(ctx: ToolContext): void {
  const { member } = ctx;
  if (member.id === ctx.guild.ownerId || !member.isCommunicationDisabled() || member.permissions.has(P.Administrator)) return;
  throw new ToolRefusal("asker_permission", "You're timed out on this server, so I can't do that for you.");
}

const deniedLine = (command: string): string => `You're blocked from /${command} on this server, so I can't do that for you.`;

/**
 * Check 3 for one action of a tool that has several, each with its own commands (one tool that bans, kicks or times
 * out): a /safety deny on any of them refuses, except for the guild owner. An allow lifts nothing here. Like a write in
 * gateTool, it refuses on stand-in settings and unknown overrides
 */
export function requireCommands(ctx: ToolContext, commands: readonly string[]): void {
  const overrides = contextConfig(ctx)?.overrides;
  if (ctx.degraded || !overrides || isConfigUnknown(overrides)) throw new ToolRefusal("settings_loading", SETTINGS_LOADING_REASON);
  if (ctx.member.id === ctx.guild.ownerId) return;
  const denied = commands.find((name) => overrideDecision(ctx.member, name, overrides as CommandOverrideRow[]) === "deny");
  if (denied) throw new ToolRefusal("rank", deniedLine(denied));
}

export const ACTIONS_OFF = "ZARU's actions are switched off in this server (`/ai mode`). I can still answer questions.";
const ALL_OFF = "This server keeps ZARU's AI off (`/ai mode`).";

/** the server's own switch (/ai mode) and settings nobody can read. An Undo works in every mode: it only takes changes back */
function requireSwitchedOn(tool: AnyAgentTool, ctx: ToolContext, write: boolean): void {
  if (ctx.undoOf !== null) return;
  const governance = contextConfig(ctx)?.governance;
  if (!governance) {
    if (write) throw new ToolRefusal("settings_loading", unknownLine(ctx.client, ctx.guild.id, hasMinRank(ctx.rank, "mod")));
    return;
  }
  const { mode } = policyFor(ctx.guild, governance);
  if (mode === "off") throw new ToolRefusal("disabled", ALL_OFF);
  if (write && tool.targetRule !== "self_only" && hasMinRank(ctx.rank, "mod") && !modeAllows(mode, "staffActions")) throw new ToolRefusal("disabled", ACTIONS_OFF);
}

/** checks 1-7 of §1.2 with ctx.rank and ctx.mode (live); throws ToolRefusal */
export function gateTool(tool: AnyAgentTool, ctx: ToolContext, overrides: readonly CommandOverrideRow[]): void {
  const write = tool.risk !== "read";
  const isOwner = ctx.member.id === ctx.guild.ownerId;

  // the owner's switch is named first, or staff would read that this is a staff tool
  requireSwitchedOn(tool, ctx, write);

  // 1. the tool belongs to the live mode; members' toolsets have no server-changing tools
  if (!tool.modes.includes(ctx.mode) || (write && tool.targetRule !== "self_only" && ctx.mode !== "agent")) {
    throw new ToolRefusal("unsupported", ctx.mode === "agent" ? "That tool isn't available here." : "That's a staff tool, so it isn't available to you.");
  }

  // 2. stand-in settings (or an unknown staff mapping or overrides) refuse every write
  if (write && (ctx.degraded || isConfigUnknown(overrides))) throw new ToolRefusal("settings_loading", SETTINGS_LOADING_REASON);

  // 3. /safety access: a deny on any command of the family refuses (not the guild owner); an allow on the whole family
  // lifts check 4. An allow on /zaru or /ask only lets someone talk to ZARU: it never raises their rank
  let lifted = false;
  if (!isOwner && tool.commands.length) {
    const decisions = tool.commands.map((name) => overrideDecision(ctx.member, name, overrides as CommandOverrideRow[]));
    const denied = tool.commands.find((_, i) => decisions[i] === "deny");
    if (denied) throw new ToolRefusal("rank", deniedLine(denied));
    const own = decisions.filter((_, i) => !TALKING.has(tool.commands[i]!));
    lifted = own.length > 0 && own.every((decision) => decision === "allow");
  }

  // 4. the live agent rank
  if (!lifted && !hasMinRank(ctx.rank, tool.minRank)) {
    throw new ToolRefusal("rank", `That needs ZARU rank **${tool.minRank}** or higher, and you are **${ctx.rank}**.`);
  }

  // 5. the asker's own server-wide permissions (owner and Administrator pass), while they may use them. A tool for the
  // asker's own things (a reminder to themselves) lends nobody any power
  if ((write && tool.targetRule !== "self_only") || tool.askerPerms.length) requireNotTimedOut(ctx);
  if (!isOwner) {
    const missing = ctx.member.permissions.missing([...tool.askerPerms]) as PermissionKey[];
    if (missing.length) throw new ToolRefusal("asker_permission", missingPermsLine("asker", missing, "server"));
  }

  // 6. ZARU's own server-wide permissions (Q10: say what to grant)
  if (write && ctx.me.isCommunicationDisabled() && !ctx.me.permissions.has(P.Administrator)) throw new ToolRefusal("bot_permission", "ZARU is timed out on this server; someone has to end its timeout first.");
  const botMissing = ctx.me.permissions.missing([...tool.botPerms]) as PermissionKey[];
  if (botMissing.length) throw new ToolRefusal("bot_permission", missingPermsLine("bot", botMissing, "server"));

  // 7. server 2FA: ZARU can't see who uses it, so the owner decides who is trusted (Q12)
  if (ctx.guild.mfaLevel === GuildMFALevel.Elevated && isMfaTool(tool) && !isOwner) {
    const governance = contextConfig(ctx)?.governance;
    // an Undo doesn't wait for settings nobody can read: then the host's own line counts
    const trusted = governance ? (policyFor(ctx.guild, governance).mfaTrustedRoleIds ?? agentCaps().mfaTrustedRoleIds) : ctx.undoOf !== null ? agentCaps().mfaTrustedRoleIds : [];
    if (!trusted.some((id) => ctx.member.roles.cache.has(id))) {
      throw new ToolRefusal(
        "mfa",
        "This server requires 2FA for moderation, and ZARU can't check whether your account uses it, so only the server owner (or a role the owner trusts) can do this through ZARU. You can still do it yourself in Discord.",
      );
    }
  }
}

// ───────────────────────────────────────────────────────────── channels (check 9)

/** when ZARU read a private thread's whole member list (from then on the gateway keeps the cached one true), or was refused it */
const listedThreads = new WeakMap<ThreadChannel, { at: number; refused: boolean }>();
/** Discord's "Missing Access": ZARU isn't in that thread */
const NO_ACCESS = 50001;
const LISTED_MS = 600_000;

/** View Channel by discord.js's math; a private thread also needs membership or Manage Threads in its parent */
export async function memberCanView(member: GuildMember, channel: GuildBasedChannel): Promise<boolean> {
  if (channel.guild.id !== member.guild.id) return false;
  const perms = channel.permissionsFor(member);
  if (!perms?.has(P.ViewChannel)) return false;
  if (channel.type !== ChannelType.PrivateThread) return true;
  // discord.js gives a thread its parent's permissions; a private thread is only for its members
  if (perms.has(P.ManageThreads)) return true;
  const thread = channel as ThreadChannel;
  if (thread.members.cache.has(member.id)) return true;
  const listed = listedThreads.get(thread);
  // a refusal lasts until someone adds ZARU to the thread
  if (listed && Date.now() - listed.at < LISTED_MS && !(listed.refused && thread.joined)) return false;
  // the whole list at once: asking about one person at a time costs a request for each of them, every time
  return thread.members.fetch().then(
    (all) => {
      listedThreads.set(thread, { at: Date.now(), refused: false });
      return all.has(member.id);
    },
    (err: unknown) => {
      if ((err as { code?: unknown } | null)?.code === NO_ACCESS) listedThreads.set(thread, { at: Date.now(), refused: true });
      return false;
    },
  );
}

/** the one answer for a channel that doesn't exist, is on another server or can't be seen, so it never says which; staff are reminded that ZARU has to see it too */
export const noSuchChannel = (ctx: ToolContext): string => (ctx.asker.mode === "answer" ? "I can't find that channel." : "I can't find that among the channels we can both open.");

function missingIn(member: GuildMember, channel: GuildBasedChannel, perms: readonly PermissionKey[]): PermissionKey[] {
  const held = channel.permissionsFor(member);
  if (!held) return [...perms];
  const missing = perms.filter((perm) => !held.has(P[perm]));
  // in a voice or stage channel nothing but View Channel works without Connect
  if (channel.isVoiceBased() && !held.has(P.Connect) && !missing.includes("Connect") && perms.some((perm) => perm !== "ViewChannel")) missing.push("Connect");
  return missing;
}

/** the asker and/or ZARU hold these in the channel; a place the asker can't see reads as not found */
export async function requireChannelPerms(ctx: ToolContext, channel: GuildBasedChannel, perms: readonly PermissionKey[], who: "both" | "asker" | "bot" = "both"): Promise<void> {
  if (channel.guild.id !== ctx.guild.id) throw new ToolRefusal("not_found", noSuchChannel(ctx));
  const needs = [...new Set(perms)];
  if (who !== "bot") {
    if (!(await memberCanView(ctx.member, channel))) throw new ToolRefusal("not_found", noSuchChannel(ctx));
    const missing = missingIn(ctx.member, channel, needs);
    if (missing.length) throw new ToolRefusal("asker_permission", missingPermsLine("asker", missing, channel));
  }
  if (who !== "asker") {
    if (!(await memberCanView(ctx.me, channel))) throw new ToolRefusal("bot_permission", missingPermsLine("bot", ["ViewChannel"], channel));
    const missing = missingIn(ctx.me, channel, needs);
    if (missing.length) throw new ToolRefusal("bot_permission", missingPermsLine("bot", missing, channel));
  }
}

// ───────────────────────────────────────────────────────────── member targets (check 10)

const BOT_NEEDS: Record<"kick" | "ban" | "moderate", PermissionKey> = { kick: "KickMembers", ban: "BanMembers", moderate: "ModerateMembers" };

/** ZARU can act on this member: the permission, then its role above theirs (the refusal names the role to drag it above) */
function requireBotCanAct(ctx: ToolContext, target: GuildMember, needs: "kick" | "ban" | "moderate" | "manage"): void {
  if (needs !== "manage") {
    const perm = BOT_NEEDS[needs];
    if (!ctx.me.permissions.has(P[perm])) throw new ToolRefusal("bot_permission", missingPermsLine("bot", [perm], "server"));
  }
  if (ctx.me.roles.highest.comparePositionTo(target.roles.highest) <= 0) {
    throw new ToolRefusal("hierarchy", `<@${target.id}>'s top role (<@&${target.roles.highest.id}>) is at or above ZARU's, so ZARU can't do that. ${dragAboveLine(target.roles.highest)}`.trim());
  }
}

/**
 * Who a member target may be (§1.2 check 10): never the guild owner, never ZARU or another bot, never a member at or
 * above the asker; the asker only where the rule allows; protected roles where they apply; ZARU able to act.
 */
export function requireMemberTarget(
  ctx: ToolContext,
  target: GuildMember,
  opts: { rule: TargetRule; allowSelf?: boolean; protectedApplies: boolean; botNeeds?: "kick" | "ban" | "moderate" | "manage" | "none" },
): void {
  if (target.guild.id !== ctx.guild.id) throw new ToolRefusal("not_found", "That member isn't on this server.");
  const self = target.id === ctx.member.id;
  if (opts.rule === "none") throw new ToolRefusal("invalid", "This tool doesn't act on members.");
  if (opts.rule === "self_only") {
    if (!self) throw new ToolRefusal("self", "I can only do that for you yourself, not for someone else.");
    return;
  }
  if (target.id === ctx.guild.ownerId) throw new ToolRefusal("owner", "That's the server owner: nobody can do that to them through ZARU.");
  if (target.id === ctx.me.id || target.id === ctx.client.user?.id) throw new ToolRefusal("protected", "That's me, ZARU. I won't do that to myself.");
  if (target.user.bot) throw new ToolRefusal("protected", `<@${target.id}> is a bot; use Discord's own tools for bots.`);
  if (self) {
    if (opts.rule === "punish" || !opts.allowSelf) throw new ToolRefusal("self", "You can't do that to yourself through ZARU.");
  } else {
    // before the ranks: this one holds for everyone who asks
    if (opts.botNeeds === "moderate" && target.permissions.has(P.Administrator)) {
      throw new ToolRefusal("hierarchy", `<@${target.id}> has Administrator, and Discord doesn't let anyone time out an administrator.`);
    }
    if (ctx.member.id !== ctx.guild.ownerId && ctx.member.roles.highest.comparePositionTo(target.roles.highest) <= 0) {
      throw new ToolRefusal("hierarchy", `<@${target.id}>'s top role is at or above yours, so you can't do that to them.`);
    }
    const kept = ctx.member.id === ctx.guild.ownerId ? null : keptRoleAbove(target, ctx.member.roles.highest);
    if (kept) throw new ToolRefusal("hierarchy", `<@${target.id}> is quarantined and gets <@&${kept.id}> back after it, at or above your own top role, so you can't do that to them.`);
    if (opts.protectedApplies) {
      const hit = ctx.settings.features.protectedRoleIds.find((id) => target.roles.cache.has(id));
      if (hit) throw new ToolRefusal("protected", `<@${target.id}> has a protected role (<@&${hit}>), so ZARU won't do that to them.`);
    }
  }
  const needs = opts.botNeeds ?? "none";
  if (needs !== "none") requireBotCanAct(ctx, target, needs);
}

// ───────────────────────────────────────────────────────────── role targets (check 11) and grants (check 12)

/** not managed, not @everyone unless allowed, below the asker's top role (owner exempt) and below ZARU's */
export function requireRoleInReach(ctx: ToolContext, role: Role, opts: { allowEveryone?: boolean } = {}): void {
  if (role.guild.id !== ctx.guild.id) throw new ToolRefusal("not_found", "That role isn't on this server.");
  if (role.id === ctx.guild.id) {
    if (!opts.allowEveryone) throw new ToolRefusal("protected", "That's @everyone; name a real role.");
    return;
  }
  if (role.managed) throw new ToolRefusal("protected", `<@&${role.id}> belongs to an integration (a bot or server boosts), so nobody can give or take it.`);
  if (ctx.member.id !== ctx.guild.ownerId && ctx.member.roles.highest.comparePositionTo(role) <= 0) {
    throw new ToolRefusal("hierarchy", `<@&${role.id}> is at or above your top role, so you can't manage it.`);
  }
  if (!ctx.me.permissions.has(P.ManageRoles)) throw new ToolRefusal("bot_permission", missingPermsLine("bot", ["ManageRoles"], "server"));
  if (ctx.me.roles.highest.comparePositionTo(role) <= 0) {
    throw new ToolRefusal("hierarchy", `<@&${role.id}> is at or above ZARU's top role, so ZARU can't manage it. ${dragAboveLine(role)}`.trim());
  }
}

/** the asker holds every permission they allow, deny or grant (stricter than Discord: no handing an alt powers you lack) */
export function requireHoldsPerms(ctx: ToolContext, perms: readonly PermissionKey[] | bigint, channel?: GuildBasedChannel): void {
  if (ctx.member.id === ctx.guild.ownerId) return;
  const keys = typeof perms === "bigint" ? permissionKeysOf(perms) : [...new Set(perms)];
  const held = channel ? channel.permissionsFor(ctx.member) : ctx.member.permissions;
  const isAdmin = !!held?.has(P.Administrator);
  const where = !channel ? "" : held?.has(P.ViewChannel) ? ` in <#${channel.id}>` : " in a channel you can't see";
  // Discord lets only administrators allow or deny Manage Permissions in a channel
  if (channel && !isAdmin && keys.includes("ManageRoles")) {
    throw new ToolRefusal("asker_permission", `Only an administrator can change who has **${permissionWord("ManageRoles")}** (Manage Permissions)${where}.`);
  }
  if (typeof perms === "bigint" && !isAdmin && (perms & ~(held?.bitfield ?? 0n) & ~PermissionsBitField.All) !== 0n) {
    throw new ToolRefusal("asker_permission", "That has a permission ZARU doesn't know yet and you don't have, so only the server owner can give it.");
  }
  const missing = keys.filter((key) => !held?.has(P[key]));
  if (missing.length) {
    const names = joinAnd(missing.map((key) => `**${permissionWord(key)}**`));
    throw new ToolRefusal("asker_permission", `You need ${names}${where} yourself to give it to someone else.`);
  }
}

// self-role panels from the reaction_panels table, cached per guild (the settings' emoji panels are read live)
const PANEL_TTL_MS = 60_000;
const panelCache = new Map<string, { at: number; roleIds: ReadonlySet<string> }>();

/** reloads the guild's self-role panel roles when the cached copy is older than a minute; never throws */
export async function loadSelfRolePanels(client: KnoxClient, guildId: string, now = Date.now()): Promise<void> {
  const cached = panelCache.get(guildId);
  if (cached && now - cached.at < PANEL_TTL_MS) return;
  try {
    const rows = await soon(client.db.select({ mapping: reactionPanels.mapping }).from(reactionPanels).where(eq(reactionPanels.guildId, guildId)));
    const ids = new Set<string>();
    for (const row of rows) for (const entry of row.mapping ?? []) if (entry?.roleId) ids.add(entry.roleId);
    panelCache.set(guildId, { at: now, roleIds: ids });
  } catch {
    // unknown panels: self-grants fall back to the panels in the settings only
  }
}

/** tests: what the reaction_panels table offers in a guild */
export function setSelfRolePanelsForTests(guildId: string, roleIds: readonly string[]): void {
  panelCache.set(guildId, { at: Date.now(), roleIds: new Set(roleIds) });
}

/** every role a self-role panel of this server hands out (reaction panels and emoji panels) */
export function selfRolePanelRoleIds(ctx: ToolContext): ReadonlySet<string> {
  const ids = new Set(panelCache.get(ctx.guild.id)?.roleIds ?? []);
  for (const panel of ctx.settings.features.emojiRolePanels ?? []) for (const pair of panel.pairs ?? []) ids.add(pair.roleId);
  return ids;
}

/** the moderator powers a role holds only in single channels, from their permission overwrites: giving the role gives those too */
function requireChannelPowers(ctx: ToolContext, role: Role, to: GuildMember | "automatic" | "many"): void {
  for (const channel of ctx.guild.channels.cache.values()) {
    if (channel.isThread()) continue;
    const powers = grantsDanger(channel.permissionOverwrites.cache.get(role.id)?.allow.bitfield ?? 0n);
    if (!powers.length) continue;
    if (typeof to === "string") throw new ToolRefusal("protected", `ZARU won't hand out <@&${role.id}> automatically: that role has moderator powers in a channel.`);
    requireHoldsPerms(ctx, powers, channel);
  }
}

/**
 * A role being given: never managed, above the asker or ZARU; rank-mapped and protected roles only by the guild owner,
 * to one member at a time;
 * a self-grant only for roles the server's own self-role panels offer; the asker holds every permission it carries, on
 * the server and in single channels;
 * automatic grants (auto role, verify role, everyone at once) must also pass roleGrantProblem.
 */
export function requireGrantable(ctx: ToolContext, role: Role, to: GuildMember | "automatic" | "many"): void {
  requireRoleInReach(ctx, role);
  const isOwner = ctx.member.id === ctx.guild.ownerId;
  const inBulk = typeof to === "string";
  if (!isOwner || inBulk) {
    const config = contextConfig(ctx);
    if (!config || isConfigUnknown(config.rows)) throw new ToolRefusal("settings_loading", SETTINGS_LOADING_REASON);
    const mapped = config.rows.find((row) => row.roleId === role.id);
    // the owner may give a staff role to someone, but nobody hands one to everyone who joins or fits a filter
    const who = inBulk ? "ZARU won't hand it out automatically" : "only the server owner can give it";
    if (mapped) throw new ToolRefusal("protected", `<@&${role.id}> is mapped to ZARU rank **${mapped.rank}**, so ${who}.`);
    if (ctx.settings.features.protectedRoleIds.includes(role.id)) throw new ToolRefusal("protected", `<@&${role.id}> is a protected role, so ${who}.`);
    if ((config.governance?.policy.mfaTrustedRoleIds ?? agentCaps().mfaTrustedRoleIds).includes(role.id)) throw new ToolRefusal("protected", `<@&${role.id}> is trusted to moderate without a 2FA check (\`/ai trust\`), so ${who}.`);
  }
  if (!isOwner && !inBulk && to.id === ctx.member.id && !selfRolePanelRoleIds(ctx).has(role.id)) {
    throw new ToolRefusal("asker_permission", "You can only give yourself roles the server's self-role panels offer.");
  }
  requireHoldsPerms(ctx, role.permissions.bitfield);
  if (!isOwner) requireChannelPowers(ctx, role, to);
  if (inBulk) {
    const problem = roleGrantProblem(role);
    if (problem) throw new ToolRefusal("protected", `ZARU won't hand out <@&${role.id}> automatically: ${problem}.`);
  }
}

// ───────────────────────────────────────────────────────────── audiences (the leak guard)

function isBotRole(role: Role): boolean {
  return role.managed && !!role.tags?.botId;
}

/** a role without staff rank, or a member named in the channel's overwrites, holds this permission there; true for a member ZARU doesn't know */
function nonStaffHas(channel: NonThreadGuildBasedChannel, perm: bigint, rows: readonly PermissionRoleRow[]): boolean {
  for (const role of channel.guild.roles.cache.values()) {
    if (!isBotRole(role) && !isStaffRole(role, rows) && channel.permissionsFor(role)?.has(perm)) return true;
  }
  for (const overwrite of channel.permissionOverwrites.cache.values()) {
    if (overwrite.type !== OverwriteType.Member || !overwrite.allow.has(perm)) continue;
    const member = channel.guild.members.cache.get(overwrite.id);
    if (!member || (!member.user.bot && !isStaffMember(member, rows))) return true;
  }
  return false;
}

/** a member without staff rank can view it: @everyone, or any role that is not rank-mapped and has no moderation power */
export function nonStaffCanView(channel: GuildBasedChannel, rows: readonly PermissionRoleRow[]): boolean {
  try {
    const guild = channel.guild;
    if (channel.type === ChannelType.PrivateThread) {
      const thread = channel as ThreadChannel;
      // seen by everyone with Manage Threads in its channel…
      if (!thread.parent || nonStaffHas(thread.parent, P.ManageThreads, rows)) return true;
      // …and by its members: staff-only only when ZARU knows every member and all of them are staff
      const known = [...thread.members.cache.values()];
      // Discord stops counting at 50
      if (thread.memberCount === null || thread.memberCount >= 50 || known.length < thread.memberCount) return true;
      return known.some((tm) => {
        const member = tm.guildMember ?? guild.members.cache.get(tm.id);
        return !member || (!member.user.bot && !isStaffMember(member, rows));
      });
    }
    const base = channel.isThread() ? channel.parent : channel;
    if (!base) return true;
    for (const role of guild.roles.cache.values()) {
      if (isBotRole(role) || isStaffRole(role, rows)) continue;
      if (base.permissionsFor(role)?.has(P.ViewChannel)) return true;
    }
    for (const overwrite of base.permissionOverwrites.cache.values()) {
      if (overwrite.type !== OverwriteType.Member || !overwrite.allow.has(P.ViewChannel)) continue;
      const member = guild.members.cache.get(overwrite.id);
      if (!member) return true;
      if (!member.user.bot && !isStaffMember(member, rows) && base.permissionsFor(member)?.has(P.ViewChannel)) return true;
    }
    return false;
  } catch {
    return true;
  }
}

function holds(channel: GuildBasedChannel, who: Role | GuildMember, needs: bigint, fallback: boolean): boolean {
  const perms = channel.permissionsFor(who);
  return perms ? perms.has(needs) : fallback;
}

/** what someone needs to read what was written in a channel: its history, and Connect in a voice or stage channel */
const readNeeds = (channel: GuildBasedChannel): bigint => P.ViewChannel | P.ReadMessageHistory | (channel.isVoiceBased() ? P.Connect : 0n);

/** ZARU has every member of the server in its cache */
const knowsEveryone = (guild: Guild): boolean => guild.memberCount > 0 && guild.members.cache.size >= guild.memberCount;

/**
 * Every role that can view `reply` can also view `source` (starboard's boardMayShow rule); a private thread is never
 * covered; false whenever it can't decide. `what`: only that the place exists (its name), or what was written in it,
 * which needs Read Message History, and Connect in a voice or stage channel. Bots don't count as readers
 */
export function audienceCovers(source: GuildBasedChannel, reply: GuildBasedChannel, what: "place" | "messages" = "place"): boolean {
  try {
    if (source.id === reply.id) return true;
    if (source.guild.id !== reply.guild.id) return false;
    if (source.type === ChannelType.PrivateThread) return false;
    const from = source.isThread() ? source.parent : source;
    const to = reply.isThread() ? reply.parent : reply;
    if (!from || !to) return false;
    if (from.id === to.id) return true;
    const guild = source.guild;
    const needs = what === "place" ? P.ViewChannel : readNeeds(from);
    const outside = (who: Role | GuildMember): boolean => holds(to, who, P.ViewChannel, true) && !holds(from, who, needs, false);
    for (const role of guild.roles.cache.values()) {
      // unknown → assume the role reads the reply and can't read the source. A bot's own role is held by that bot alone
      if (!isBotRole(role) && outside(role)) return false;
    }
    // members named in either channel's overwrites
    const named = new Set<string>();
    for (const channel of [from, to]) {
      for (const overwrite of channel.permissionOverwrites.cache.values()) if (overwrite.type === OverwriteType.Member) named.add(overwrite.id);
    }
    for (const id of named) {
      const member = guild.members.cache.get(id);
      if (!member || (!member.user.bot && outside(member))) return false;
    }
    // a role that denies it on the source can still read the reply through another role: check its holders
    const denying = [...from.permissionOverwrites.cache.values()].filter(
      (o) => o.type === OverwriteType.Role && o.id !== guild.id && (o.deny.bitfield & ~o.allow.bitfield & needs) !== 0n,
    );
    if (denying.length) {
      if (!knowsEveryone(guild)) return false;
      for (const overwrite of denying) {
        const role = guild.roles.cache.get(overwrite.id);
        if (!role) return false;
        for (const member of role.members.values()) if (!member.user.bot && outside(member)) return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

/** everyone but bots who can open `reply`, or null while ZARU doesn't know every member. It looks at all of them, so ask once for a whole turn */
export function readersOf(reply: GuildBasedChannel): readonly GuildMember[] | null {
  try {
    if (!knowsEveryone(reply.guild)) return null;
    // someone it can't decide about counts as a reader; in a private thread, everyone who can open its channel does
    return [...reply.guild.members.cache.values()].filter((member) => !member.user.bot && holds(reply, member, P.ViewChannel, true));
  } catch {
    return null;
  }
}

/**
 * Every single person who can open `reply` can also read what was written in `told`. audienceCovers goes role by role,
 * so it says no where everyone in a small room happens to hold the right roles; this one asks about each of them. It
 * knows only the people who are here now, so use it together with !nonStaffCanView(reply, rows): in a room that members
 * can open, audienceCovers decides. A private thread is never covered; false whenever it can't decide
 */
export function everyReaderCanRead(told: GuildBasedChannel, reply: GuildBasedChannel, readers: readonly GuildMember[] | null = readersOf(reply)): boolean {
  try {
    if (!readers || told.guild.id !== reply.guild.id || told.type === ChannelType.PrivateThread) return false;
    const needs = readNeeds(told);
    return readers.every((member) => holds(told, member, needs, false));
  } catch {
    return false;
  }
}

// ───────────────────────────────────────────────────────────── posted text (check 13)

const SECRETS: Array<[RegExp, string]> = [
  [/[MNO][A-Za-z\d_-]{23,27}\.[A-Za-z\d_-]{6}\.[A-Za-z\d_-]{27,40}/, "Discord bot token"],
  [/sk-ant-[A-Za-z0-9_-]{20,}/, "Anthropic API key"],
  [/\bsk-(?:proj-)?[A-Za-z0-9_-]{32,}/, "API key"],
  [/\bgh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{50,}/, "GitHub token"],
  [/\bAKIA[0-9A-Z]{16}\b/, "AWS key"],
  [/\bAIza[0-9A-Za-z_-]{35}\b/, "Google API key"],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}/, "Slack token"],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----/, "private key"],
  [/discord(?:app)?\.com\/api\/(?:v\d+\/)?webhooks\/\d{17,20}\/[\w-]{20,}/i, "webhook link"],
  [/[A-Za-z0-9+/]{200,}={0,2}/, "long encoded blob"],
];

/** what kind of secret the text seems to hold, or null */
export function secretIn(text: string): string | null {
  for (const [pattern, kind] of SECRETS) if (pattern.test(text)) return kind;
  return null;
}

/** a host name at the start of a link's text, with or without https:// ("Node.js" isn't one: js is no top-level domain) */
const SHOWN_HOST = /^(?:https?:\/\/)?((?:[\p{L}\p{N}][\p{L}\p{N}\p{M}-]*\.)+(?!jsx?\b)\p{L}[\p{L}\p{N}\p{M}-]+)/u;

const hostOf = (url: string): string => new URL(url).hostname.toLowerCase().replace(/^www\./, "");

/** a masked link whose text starts with another site's name: "[discord.com](https://evil.example)". Takes cleaned text */
function deceptiveMaskedLink(text: string): boolean {
  for (const match of text.matchAll(/\[((?:[^\]\n]|\](?!\()){1,300})\]\(\s*<?(https?:\/\/[^\s)>]+)/gi)) {
    // what a reader sees: without markup, and from the first letter on
    const shown = match[1]!.replace(/[*_~|`\\]/g, "").replace(/[。｡]/g, ".").replace(/^[^\p{L}\p{N}]+/u, "").toLowerCase();
    const said = SHOWN_HOST.exec(shown)?.[1];
    if (!said) continue;
    try {
      if (hostOf(match[2]!) !== hostOf(`https://${said}`)) return true;
    } catch {
      return true;
    }
  }
  return false;
}

/** where each link in the text really goes, as a browser reads it: "https://a@b%2dc.example/x" → "https://b-c.example/" */
function linkTargets(text: string): string {
  const hosts = new Set<string>();
  for (const [link] of text.matchAll(/https?:\/\/[^\s<>)\]]+/gi)) {
    try {
      hosts.add(new URL(link).hostname);
    } catch {
      // not a link a browser would open
    }
  }
  return [...hosts].map((host) => `https://${host}/`).join("\n");
}

/** the text ZARU may post for the asker, or a "blocked_text" refusal: scam and look-alike links, blocked words, secrets, disguised links */
export function checkPostText(ctx: Pick<ToolContext, "settings">, text: string): string {
  const raw = String(text ?? "");
  if (!raw.trim()) throw new ToolRefusal("invalid", "There's nothing to post.");
  // as written, as a reader sees it (look-alike letters, invisible characters), and where its links lead
  const seen = cleanText(raw, Infinity);
  for (const said of new Set([raw, seen, linkTargets(`${raw}\n${seen}`)])) {
    if (!said.trim()) continue;
    const checked = checkReply(said, { hasScamLink: (part) => findPhishingHost(part) !== null, blockedWords: ctx.settings.moderation.blockedWords });
    if (!checked.ok) {
      if (checked.reason === "scam link") throw new ToolRefusal("blocked_text", "That text has a link that looks like a scam or a fake Discord site, so I won't post it.");
      if (checked.reason === "blocked word") throw new ToolRefusal("blocked_text", "That text has one of this server's blocked words, so I won't post it.");
      throw new ToolRefusal("blocked_text", "I can't post that text.");
    }
    const secret = secretIn(said);
    if (secret) throw new ToolRefusal("blocked_text", `That text looks like it holds a ${secret}; ZARU never posts secrets.`);
  }
  if (deceptiveMaskedLink(seen)) throw new ToolRefusal("blocked_text", "That text hides a link behind link text that points somewhere else, so I won't post it.");
  return raw.trim();
}

/** the asker could ping this role by hand in that channel (mentionable, or Mention Everyone there) */
export function canPingRole(ctx: ToolContext, role: Role, channel: GuildBasedChannel): boolean {
  if (role.guild.id !== ctx.guild.id) return false;
  const mentionEveryone = ctx.member.id === ctx.guild.ownerId || (channel.permissionsFor(ctx.member)?.has(P.MentionEveryone) ?? false);
  if (role.id === ctx.guild.id) return mentionEveryone;
  return role.mentionable || mentionEveryone;
}

/** who a post may ping: people, the roles the asker could ping by hand there, and @everyone/@here only with Mention Everyone there */
export function mentionsFor(ctx: ToolContext, channel: GuildBasedChannel, text: string): MessageMentionOptions {
  const mentionEveryone = ctx.member.id === ctx.guild.ownerId || (channel.permissionsFor(ctx.member)?.has(P.MentionEveryone) ?? false);
  const roles = [...new Set([...String(text).matchAll(/<@&(\d{17,20})>/g)].map((m) => m[1]!))].filter((id) => {
    const role = ctx.guild.roles.cache.get(id);
    return !!role && canPingRole(ctx, role, channel);
  });
  const everyone = mentionEveryone && /@(everyone|here)\b/.test(String(text));
  return { parse: everyone ? ["users", "everyone"] : ["users"], roles, repliedUser: false };
}

/** a staff member's rank compared to another's, for "strictly higher" rules (undo, posts made for someone) */
export function outranksRank(a: KnoxRank, b: KnoxRank): boolean {
  return RANK_ORDER[a] > RANK_ORDER[b];
}

/** tests and tools: the server-level guild of a context, for code that only has a channel */
export function guildOf(channel: GuildBasedChannel): Guild {
  return channel.guild;
}
