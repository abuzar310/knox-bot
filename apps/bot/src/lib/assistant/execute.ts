// Carrying out a plan: each action is checked against what the asking member may do (their Discord permission,
// role hierarchy, the bot's own reach), then done, and reported one line at a time.
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  EmbedBuilder,
  GuildDefaultMessageNotifications,
  GuildExplicitContentFilter,
  GuildScheduledEventEntityType,
  GuildScheduledEventPrivacyLevel,
  GuildVerificationLevel,
  OverwriteType,
  PermissionFlagsBits,
  Role,
  ThreadAutoArchiveDuration,
  type Guild,
  type GuildBan,
  type GuildBasedChannel,
  type GuildMember,
  type GuildTextBasedChannel,
  type Message,
  type NewsChannel,
  type NonThreadGuildBasedChannel,
  type OverwriteResolvable,
  type PermissionOverwriteOptions,
  type TextChannel,
  type User,
} from "discord.js";
import { and, count, eq } from "drizzle-orm";
import { hasMinRank } from "@knox/shared";
import type { GuildSettings } from "@knox/config";
import { autoResponses, customTags, feedSubscriptions, giveaways, reminders, scheduledPosts, stickyMessages, type FeedKind } from "@knox/db";
import type { KnoxClient } from "../../client.js";
import { persistGuildSettings } from "../../config/save-settings.js";
import { knoxEmbed } from "../../interactions/embed.js";
import { KIND_LABEL, MAX_FEEDS, resolveSource } from "../../modules/alerts/commands/feed.js";
import { GIVEAWAY_JOIN_ID } from "../../modules/community/commands/giveaway.js";
import { normalizeTrigger, reloadGuildAutoResponses } from "../../modules/community/lib/auto-responses.js";
import { repostSticky } from "../../modules/community/lib/engagement.js";
import { panelComponents } from "../../modules/community/lib/ticket-open.js";
import { createCase, deactivateActiveBans, deactivateActiveMutes } from "../../modules/moderation/lib/cases.js";
import { applyWarnEscalation } from "../../modules/moderation/lib/escalation.js";
import { lockdownGuild } from "../../modules/moderation/lib/lockdown.js";
import { deleteMessages, isScamImagePing, pickKeepIds } from "../../modules/moderation/lib/purge-messages.js";
import { DM_NOT_DELIVERED, logLine, notifyTarget, protectedBlock, sendModLog } from "../../modules/moderation/lib/modlog.js";
import { syncBlockedWordsRule } from "../../modules/moderation/lib/native-automod.js";
import { disableRaidMode, enableRaidMode } from "../../modules/moderation/lib/raid.js";
import { aiProvider } from "../ai-moderation.js";
import { isSafePublicUrl } from "../safe-url.js";
import { HINGLISH_ABUSE, normalizeWords } from "../safety/blocked-words.js";
import { REPEATS, describeRule, nextRun, type Repeat } from "../schedule.js";
import { plainName } from "../server-brain.js";
import { logMoney } from "../money-log.js";
import { addWallet, addXp, takeWallet } from "../xp.js";
import { SETTINGS_LOADING_REASON, overrideDecision, resolveKnoxRank } from "../../permissions/resolve.js";
import { MAX_PRIZE_LENGTH } from "../../modules/community/lib/giveaway-finish.js";
import { applyLevelUp } from "../level-up.js";
import { logger } from "../../logger.js";
import { AGENT_PREFIX, PERMISSION_FOR, RANK_FOR, SCAM_EVERYWHERE, askerPermission, channelPermissions, describeAction, isHere, needsExactTarget, pingsBeyond, postMentions, type Action, type ActionType } from "./actions.js";
import { NO_BOT_PERMISSION, botPermissionLine, deniedByRank } from "./discord-perm.js";
import { MAX_EMOJI_BYTES, safeImage } from "./image.js";
import { isOwnerMod, isOwnerRole, ownerRolePeerBan } from "./owner-mod.js";
import { reasonText } from "../agent/audit.js";
import { cut } from "../agent/sanitize.js";
import type { CreatedKind } from "../agent/types.js";
import { resolveCategory, resolveChannel, resolveMember as findMember, resolveRole as findRole, type Created } from "./resolve.js";
import { SETTINGS, TOGGLES, applySetting, applyText, applyToggle, normalize, settingLabel } from "./settings-map.js";

export type Outcome = { ok: boolean; line: string };

const P = PermissionFlagsBits;

/** assistant actions that share a slash command, so /safety access deny applies in chat too */
const ACTION_COMMAND: Partial<Record<Action["type"], string>> = {
  kick: "kick",
  ban: "ban",
  unban: "unban",
  timeout: "mute",
  untimeout: "unmute",
  warn: "warn",
  purge: "purge",
  lock_channel: "lock",
  unlock_channel: "unlock",
  set_slowmode: "slowmode",
};

/** for the planner's own actions; the AI's are checked by its gate */
function may(invoker: GuildMember, action: Action) {
  if (invoker.id === invoker.guild.ownerId || invoker.permissions.has(P.Administrator)) return true;
  return invoker.permissions.has(askerPermission(action.type, false));
}

/** the asker outranks the target (owner outranks everyone), and the target is neither the asker nor the owner */
function outranks(invoker: GuildMember, target: GuildMember) {
  if (target.id === invoker.id || target.id === invoker.guild.ownerId) return false;
  if (invoker.id === invoker.guild.ownerId) return true;
  return invoker.roles.highest.comparePositionTo(target.roles.highest) > 0;
}

function roleWithinReach(invoker: GuildMember, role: Role) {
  if (role.managed || role.id === invoker.guild.id || !role.editable) return false;
  return invoker.id === invoker.guild.ownerId || invoker.roles.highest.position > role.position;
}

/** the asker must see the channel and hold what the action needs in it: a server-wide role is not enough when the channel shuts them out */
function within<T extends GuildBasedChannel>(invoker: GuildMember, type: ActionType, ch: T, byAgent: boolean): T {
  // the owner and Administrator get every permission here, so they always pass
  const perms = invoker.permissionsIn(ch);
  if (!perms.has(P.ViewChannel)) fail(`you can't see <#${ch.id}> yourself`);
  if (!channelPermissions(type, byAgent).every((p) => perms.has(p))) fail(`you don't have the permission for that in <#${ch.id}> yourself`);
  return ch;
}

/** a plan's Yes / No card (this one or someone else's): a purge must not delete it from under the button */
function isAgentCard(message: Message): boolean {
  return message.components.some((row) => "components" in row && row.components.some((c) => "customId" in c && typeof c.customId === "string" && c.customId.startsWith(AGENT_PREFIX)));
}

/** the first message id of the millisecond after `ms`: fetching before it returns what was posted up to `ms` */
export function snowflakeAfter(ms: number): string {
  return String(BigInt(Math.max(0, Math.floor(ms) + 1 - 1420070400000)) << 22n);
}

/**
 * `askedAt` is when the instruction was given (Discord's time when known): a purge confirmed later only removes
 * what was there then, not the Yes / No card or what people wrote while it waited.
 */
export async function executePlan(client: KnoxClient, guild: Guild, invoker: GuildMember, origin: GuildTextBasedChannel, actions: Action[], attachments: string[] = [], options: { askedAt?: number } = {}): Promise<Outcome[]> {
  const created: Created = new Map();
  const outcomes: Outcome[] = [];
  const me = guild.members.me ?? (await guild.members.fetchMe());
  const cached = await client.guildConfig.get(guild.id);
  // stand-ins while the database is slow have no protected roles or overrides: wait rather than act on guesses
  if (cached.degraded) return actions.map((action) => ({ ok: false, line: `${describeAction(action)}: ${SETTINGS_LOADING_REASON}` }));
  const rank = resolveKnoxRank(invoker, cached.permissionRows);
  const ctx: Ctx = { client, guild, invoker, origin, me, created, why: `ZARU assistant, asked by ${invoker.user.tag}`, settings: cached.settings, attachments, askedAt: options.askedAt ?? Date.now() };
  for (const action of actions) {
    const what = describeAction(action);
    const needed = RANK_FOR[action.type];
    const commandName = ACTION_COMMAND[action.type];
    const override = commandName ? overrideDecision(invoker, commandName, cached.overrides) : null;
    if (override === "deny" && invoker.id !== guild.ownerId) {
      outcomes.push({ ok: false, line: `${what}: You are blocked from this command.` });
      continue;
    }
    if (override !== "allow" && !hasMinRank(rank, needed)) {
      outcomes.push({ ok: false, line: `${what}: ${deniedByRank(rank, needed)}` });
      continue;
    }
    if (!may(invoker, action)) {
      outcomes.push({ ok: false, line: `${what}: you don't have the Discord permission for that.` });
      continue;
    }
    if (!me.permissions.has(P.Administrator) && !me.permissions.has(PERMISSION_FOR[action.type])) {
      outcomes.push({ ok: false, line: `${what}: ${NO_BOT_PERMISSION}` });
      continue;
    }
    try {
      const line = await run(action, ctx);
      outcomes.push({ ok: true, line: `${what}: ${line}` });
    } catch (err) {
      outcomes.push({ ok: false, line: `${what}: ${botPermissionLine(err)}` });
    }
  }
  await logLine(guild, ctx.settings, "Assistant", `${invoker.user.tag} asked ZARU to:\n${outcomes.map((o) => `${o.ok ? "✅" : "❌"} ${o.line}`).join("\n")}`.slice(0, 1900), 0x5865f2).catch(() => undefined);
  return outcomes;
}

type Ctx = { client: KnoxClient; guild: Guild; invoker: GuildMember; origin: GuildTextBasedChannel; me: GuildMember; created: Created; why: string; settings: GuildSettings; attachments: string[]; askedAt: number; agent?: AgentRun };

/** set only by runLegacyAction: the AI agent's call, with strict hierarchy, tag-first audit reasons and a record of what it touched. `told`: whether the member got their DM */
type AgentRun = { strictHierarchy: true; tag: string; created: Array<{ kind: CreatedKind; id: string }>; touched: Set<string>; signal?: AbortSignal; told?: boolean };

/** Discord's own limit on an audit-log reason */
const MAX_REASON = 512;

/** the agent tag always comes first, so nothing a person typed can push it past Discord's cut or imitate it */
function taggedReason(tag: string, reason?: string | null): string {
  const own = reasonText(reason);
  return cut(own ? `${tag} · ${own}` : tag, MAX_REASON);
}

/**
 * One planner action for the AI agent's tools (design.md §2.0 "Legacy bridge"). The agent's gate has already checked
 * rank, /safety and server permissions, and its ledger and mod log record the step, so this skips executePlan's
 * checks and log line and keeps run()'s own (channel permissions, hierarchy, protected roles, ZARU's reach). The
 * owner-mod exceptions don't apply here. Throws an Error with a plain line when the action can't be done.
 */
export async function runLegacyAction(
  client: KnoxClient,
  guild: Guild,
  invoker: GuildMember,
  origin: GuildTextBasedChannel,
  action: Action,
  opts: { tag: string; reason?: string; askedAt: number; attachments?: string[]; created?: Created; signal?: AbortSignal },
): Promise<{ line: string; created: Array<{ kind: CreatedKind; id: string }>; touchedIds: string[]; told?: boolean }> {
  const me = guild.members.me ?? (await guild.members.fetchMe());
  const cached = await client.guildConfig.get(guild.id);
  if (cached.degraded) fail(SETTINGS_LOADING_REASON);
  const agent: AgentRun = { strictHierarchy: true, tag: opts.tag, created: [], touched: new Set(), signal: opts.signal };
  const line = await run(action, {
    client,
    guild,
    invoker,
    origin,
    me,
    created: opts.created ?? new Map(),
    why: taggedReason(opts.tag, opts.reason),
    settings: cached.settings,
    attachments: opts.attachments ?? [],
    askedAt: opts.askedAt,
    agent,
  });
  return { line, created: agent.created, touchedIds: [...agent.touched], told: agent.told };
}

/** Discord's answer when ZARU lacks a permission for what it asked */
const MISSING_PERMISSIONS = 50013;
/** Discord's answer for someone who isn't banned */
const UNKNOWN_BAN = 10026;
/** how many bans Discord lists in one answer */
const BANS_PER_LIST = 1_000;

const TEXTISH = [ChannelType.GuildText, ChannelType.GuildAnnouncement];
const VOICEISH = [ChannelType.GuildVoice, ChannelType.GuildStageVoice];

/** a function declaration (not a const) so TypeScript treats every `if (bad) fail()` as a narrowing exit */
function fail(message: string): never {
  throw new Error(message);
}

/** the model writes "here" (or nothing) for the channel the instruction was given in */
function target(ref: string | undefined, origin: GuildTextBasedChannel) {
  return ref && !isHere(ref) ? ref : origin.id;
}

/** any real channel or category (not a thread) */
function guildChannel(guild: Guild, ref: string | undefined, created: Created, exact = false): NonThreadGuildBasedChannel {
  const ch = resolveChannel(guild, ref, created, undefined, exact) ?? fail(`I can't find a channel called ${ref ?? "?"}`);
  if (ch.isThread()) fail("that's a thread, not a channel");
  return ch;
}

/** a text or announcement channel */
function textChannel(guild: Guild, ref: string | undefined, created: Created, exact = false): TextChannel | NewsChannel {
  const ch = resolveChannel(guild, ref, created, TEXTISH, exact) ?? fail(`I can't find a text channel called ${ref ?? "?"}`);
  if (ch.type !== ChannelType.GuildText && ch.type !== ChannelType.GuildAnnouncement) fail("that isn't a text channel");
  return ch;
}

/** hide a channel from @everyone and hand it to one role: see + talk, or see + join for voice */
function privateOverwrites(guild: Guild, me: GuildMember, roleId: string, voice: boolean): OverwriteResolvable[] {
  return [
    { id: guild.id, deny: [P.ViewChannel] },
    { id: roleId, allow: voice ? [P.ViewChannel, P.Connect] : [P.ViewChannel, P.SendMessages] },
    { id: me.id, allow: [P.ViewChannel, P.SendMessages, P.ManageChannels] },
  ];
}

const idFrom = (ref: string) => ref.match(/\d{17,20}/)?.[0];
const parseColor = (color?: string) => (color && /^#?[0-9a-f]{6}$/i.test(color) ? (`#${color.replace("#", "")}` as `#${string}`) : undefined);
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** "a, b, and c" plus a count when the list is long */
function namePeople(names: string[]): string {
  const shown = names.slice(0, 20);
  const more = names.length - shown.length;
  if (shown.length <= 1) return shown[0] ?? "";
  const last = shown[shown.length - 1];
  const rest = shown.slice(0, -1).join(", ");
  return `${rest}, and ${last}${more ? `, and ${more} more` : ""}`;
}
const stamp = (d: Date, style = "F") => `<t:${Math.floor(d.getTime() / 1000)}:${style}>`;
const isHttp = (s?: string) => !!s && /^https?:\/\//i.test(s);

/** plain words for channel permissions, the way staff say them */
const PERMISSION_NAMES: Record<string, bigint> = {
  view: P.ViewChannel,
  see: P.ViewChannel,
  read: P.ViewChannel,
  view_channel: P.ViewChannel,
  send: P.SendMessages,
  chat: P.SendMessages,
  talk: P.SendMessages,
  write: P.SendMessages,
  post: P.SendMessages,
  send_messages: P.SendMessages,
  history: P.ReadMessageHistory,
  read_history: P.ReadMessageHistory,
  read_message_history: P.ReadMessageHistory,
  attach: P.AttachFiles,
  files: P.AttachFiles,
  images: P.AttachFiles,
  attach_files: P.AttachFiles,
  embed: P.EmbedLinks,
  links: P.EmbedLinks,
  embed_links: P.EmbedLinks,
  react: P.AddReactions,
  reactions: P.AddReactions,
  add_reactions: P.AddReactions,
  emojis: P.UseExternalEmojis,
  external_emojis: P.UseExternalEmojis,
  stickers: P.UseExternalStickers,
  connect: P.Connect,
  join: P.Connect,
  speak: P.Speak,
  stream: P.Stream,
  video: P.Stream,
  camera: P.Stream,
  manage_messages: P.ManageMessages,
  delete_messages: P.ManageMessages,
  pin: P.PinMessages,
  mention_everyone: P.MentionEveryone,
  everyone: P.MentionEveryone,
  ping_everyone: P.MentionEveryone,
  threads: P.CreatePublicThreads,
  create_threads: P.CreatePublicThreads,
  private_threads: P.CreatePrivateThreads,
  send_in_threads: P.SendMessagesInThreads,
  commands: P.UseApplicationCommands,
  slash_commands: P.UseApplicationCommands,
  manage_channel: P.ManageChannels,
  manage_channels: P.ManageChannels,
  manage_permissions: P.ManageRoles,
  polls: P.SendPolls,
  send_polls: P.SendPolls,
  invite: P.CreateInstantInvite,
  create_invite: P.CreateInstantInvite,
  mute_members: P.MuteMembers,
  deafen_members: P.DeafenMembers,
  move_members: P.MoveMembers,
  priority_speaker: P.PrioritySpeaker,
  tts: P.SendTTSMessages,
  voice_activity: P.UseVAD,
  soundboard: P.UseSoundboard,
  activities: P.UseEmbeddedActivities,
};

function permissionKey(name: string): keyof typeof PermissionFlagsBits | null {
  const n = normalize(name);
  const flag = PERMISSION_NAMES[n];
  const keys = Object.keys(P) as Array<keyof typeof PermissionFlagsBits>;
  if (flag !== undefined) return keys.find((k) => P[k] === flag) ?? null;
  return keys.find((k) => k.toLowerCase() === n.replace(/_/g, "")) ?? null;
}

const VERIFICATION: Record<string, GuildVerificationLevel> = {
  none: GuildVerificationLevel.None,
  off: GuildVerificationLevel.None,
  low: GuildVerificationLevel.Low,
  medium: GuildVerificationLevel.Medium,
  high: GuildVerificationLevel.High,
  highest: GuildVerificationLevel.VeryHigh,
  very_high: GuildVerificationLevel.VeryHigh,
};

const REGIONS: Record<string, string | null> = {
  auto: null,
  automatic: null,
  default: null,
  india: "india",
  mumbai: "india",
  singapore: "singapore",
  japan: "japan",
  tokyo: "japan",
  europe: "rotterdam",
  eu: "rotterdam",
  rotterdam: "rotterdam",
  brazil: "brazil",
  sydney: "sydney",
  australia: "sydney",
  hongkong: "hongkong",
  hong_kong: "hongkong",
  southafrica: "southafrica",
  south_africa: "southafrica",
  russia: "russia",
  us_east: "us-east",
  us_west: "us-west",
  us_central: "us-central",
  us_south: "us-south",
};

/** the latest message a person (not ZARU, not the instruction itself) wrote in a channel */
async function lastHumanMessage(ch: TextChannel | NewsChannel, me: GuildMember, invoker: GuildMember): Promise<Message | null> {
  const recent = await ch.messages.fetch({ limit: 20 });
  return [...recent.values()].find((m) => m.author.id !== me.id && !(m.author.id === invoker.id && /^(\?|zaru\b|<@!?\d{17,20}>)/i.test(m.content))) ?? null;
}

/**
 * The case and mod-log post for a punishment the assistant carried out, as the same command writes them.
 * Gives " · case #N" for the reply, or "" when the record could not be written: the action itself is done.
 */
async function caseNote(
  client: KnoxClient,
  guild: Guild,
  settings: GuildSettings,
  input: {
    type: "kick" | "ban" | "mute" | "unmute" | "unban";
    title: string;
    target: User;
    moderator: User;
    reason: string;
    durationMs?: number;
    active: boolean;
    note?: string;
  },
): Promise<string> {
  try {
    const modCase = await createCase(client.db, {
      guildId: guild.id,
      type: input.type,
      targetId: input.target.id,
      moderatorId: input.moderator.id,
      reason: input.reason,
      durationMs: input.durationMs ?? null,
      active: input.active,
    });
    await sendModLog(guild, settings, {
      title: input.title,
      caseNumber: modCase.caseNumber,
      action: input.type,
      target: input.target,
      moderator: input.moderator,
      reason: input.reason,
      durationMs: input.durationMs ?? null,
      note: input.note,
    }).catch(() => undefined);
    return ` · case #${modCase.caseNumber}`;
  } catch {
    return "";
  }
}

async function run(action: Action, ctx: Ctx): Promise<string> {
  const { client, guild, invoker, created, why, me, origin, agent } = ctx;
  const g = action.args;
  if (agent?.signal?.aborted) fail("stopped before it ran");
  /** the agent's record of what this action acted on (nothing is kept without an agent) */
  const touch = <T extends { id: string } | null>(x: T): T => {
    if (x) agent?.touched.add(x.id);
    return x;
  };
  const made = (kind: CreatedKind, id: string) => {
    agent?.created.push({ kind, id });
  };
  const resolveMember = async (...args: Parameters<typeof findMember>) => touch(await findMember(...args));
  const resolveRole = (...args: Parameters<typeof findRole>) => touch(findRole(...args));
  /** the audit-log reason of a punishment: the agent's tag first, or today's "reason (who asked)" */
  const because = (reason: string) => (agent ? taggedReason(agent.tag, reason) : `${reason} (${why})`);
  /** punishments, deletes and role grants only take an id, a mention or the exact name */
  const exact = needsExactTarget(action);
  /** the channel this action touches, if the asker may do it there */
  const reach = <T extends GuildBasedChannel>(ch: T): T => touch(within(invoker, action.type, ch, !!ctx.agent));

  /** a member the asker may act on; voice moves and nickname changes may target the asker too */
  const subject = async (allowSelf = false, ownerRoleBan = false) => {
    const member = (await resolveMember(guild, g.member, exact)) ?? fail(`I can't find a member called ${g.member ?? "?"}`);
    const peer = ownerRoleBan && !agent?.strictHierarchy && ownerRolePeerBan(invoker.id, member, guild.ownerId);
    if (!(allowSelf && member.id === invoker.id) && !outranks(invoker, member) && !peer) fail("they outrank you (or it's you, or the owner)");
    return member;
  };
  const shielded = (member: GuildMember) => {
    const line = protectedBlock(member, ctx.settings.features.protectedRoleIds);
    if (line) fail(line);
  };
  /** an image: the url argument, a link in text, or the attachment on the instruction; a link from elsewhere is fetched safely */
  const image = async (maxBytes?: number) => {
    const ref = (isHttp(g.url) ? g.url : isHttp(g.text) ? g.text : ctx.attachments[0]) ?? fail("attach an image or give me a link to one");
    return (await safeImage(ref, ctx.attachments, maxBytes)).attachment;
  };
  const save = async (next: GuildSettings) => {
    await persistGuildSettings(client, guild.id, next);
    ctx.settings = next;
  };

  switch (action.type) {
    // ─── channels ─────────────────────────────────────────────────────────────
    case "create_category": {
      const name = g.name ?? fail("no name given");
      const ch = await guild.channels.create({ name, type: ChannelType.GuildCategory, reason: why });
      created.set(plainName(name), ch.id);
      made("category", ch.id);
      return `created **${ch.name}**`;
    }
    case "create_channel": {
      const name = g.name ?? fail("no name given");
      const category = g.category ? resolveCategory(guild, g.category, created) : null;
      if (g.category && !category) fail(`I can't find a category called ${g.category}`);
      const role = g.role ? resolveRole(guild, g.role, created, exact) : null;
      if (g.role && !role) fail(`I can't find a role called ${g.role}`);
      const community = guild.features.includes("COMMUNITY");
      const type =
        g.kind === "voice" ? ChannelType.GuildVoice : g.kind === "stage" ? ChannelType.GuildStageVoice : g.kind === "forum" && community ? ChannelType.GuildForum : g.kind === "announcement" && community ? ChannelType.GuildAnnouncement : ChannelType.GuildText;
      const voice = type === ChannelType.GuildVoice || type === ChannelType.GuildStageVoice;
      const make = (permissionOverwrites: OverwriteResolvable[]) => guild.channels.create({ name, type, parent: category ?? undefined, topic: type === ChannelType.GuildText ? g.topic : undefined, permissionOverwrites, reason: why });
      const forRole = role && role.id !== guild.id ? privateOverwrites(guild, me, role.id, voice) : null;
      const copied = [...(category?.permissionOverwrites.cache.values() ?? [])];
      const ch = await make(forRole ?? copied).catch((err: { code?: unknown }) => {
        // Discord takes no entry with a permission ZARU lacks. A category that hides itself from nobody can do without the copy
        const open = !!category?.permissionsFor(guild.roles.everyone).has(P.ViewChannel) && copied.every((ow) => !ow.deny.has(P.ViewChannel));
        if (forRole || !copied.length || !open || err?.code !== MISSING_PERMISSIONS) throw err;
        return make([]);
      });
      created.set(plainName(name), ch.id);
      made("channel", ch.id);
      return `created <#${ch.id}>${role && role.id !== guild.id ? `, only <@&${role.id}> can see and ${voice ? "join" : "chat in"} it` : ""}`;
    }
    case "rename_channel": {
      const ch = reach(resolveChannel(guild, target(g.channel, origin), created) ?? fail(`I can't find a channel called ${g.channel ?? "?"}`));
      const name = g.name ?? fail("no new name given");
      await ch.setName(name, why);
      return `renamed to <#${ch.id}>`;
    }
    case "move_channel": {
      const ch = reach(guildChannel(guild, target(g.channel, origin), created, exact));
      if (ch.type === ChannelType.GuildCategory) fail("a category can't go inside another category");
      const category = resolveCategory(guild, g.category, created) ?? fail(`I can't find a category called ${g.category ?? "?"}`);
      await ch.setParent(category, { lockPermissions: false, reason: why });
      return `moved <#${ch.id}> under **${category.name}**`;
    }
    case "delete_channel": {
      if (!g.channel || isHere(g.channel)) fail("tell me which channel; I won't delete the one we're talking in");
      const ch = reach(resolveChannel(guild, g.channel, created, undefined, exact) ?? fail(`I can't find a channel called ${g.channel}`));
      if (ch.id === origin.id) fail("not the channel we're talking in");
      const name = ch.name;
      await ch.delete(why);
      return `deleted #${name}`;
    }
    case "clone_channel": {
      const ch = reach(guildChannel(guild, target(g.channel, origin), created, exact));
      const copy = await ch.clone({ name: g.name ?? undefined, reason: why });
      if (g.name) created.set(plainName(g.name), copy.id);
      made(copy.type === ChannelType.GuildCategory ? "category" : "channel", copy.id);
      return `created <#${copy.id}> as a copy of <#${ch.id}>`;
    }
    case "set_topic": {
      const ch = reach(textChannel(guild, target(g.channel, origin), created, exact));
      await ch.setTopic(g.topic ?? "", why);
      return `topic set on <#${ch.id}>`;
    }
    case "set_slowmode": {
      const ch = reach(textChannel(guild, target(g.channel, origin), created, exact));
      await ch.setRateLimitPerUser(g.seconds ?? 0, why);
      return `slowmode is ${g.seconds ?? 0}s in <#${ch.id}>`;
    }
    case "set_nsfw": {
      const ch = reach(guildChannel(guild, target(g.channel, origin), created, exact));
      if (!("setNSFW" in ch)) fail("that channel can't be age-restricted");
      await ch.setNSFW(g.enabled ?? true, why);
      return `<#${ch.id}> is ${(g.enabled ?? true) ? "now age-restricted" : "no longer age-restricted"}`;
    }
    case "set_user_limit":
    case "set_bitrate":
    case "set_voice_region": {
      const ch = reach(guildChannel(guild, target(g.channel, origin), created, exact));
      if (ch.type !== ChannelType.GuildVoice && ch.type !== ChannelType.GuildStageVoice) fail("that isn't a voice channel");
      if (action.type === "set_user_limit") {
        const limit = Math.min(ch.type === ChannelType.GuildStageVoice ? 10_000 : 99, g.amount ?? 0);
        await ch.setUserLimit(limit, why);
        return limit ? `<#${ch.id}> takes ${plural(limit, "person")} now` : `<#${ch.id}> has no user limit now`;
      }
      if (action.type === "set_bitrate") {
        const kbps = Math.min(384, Math.max(8, g.amount ?? 64));
        await ch.setBitrate(kbps * 1000, why);
        return `<#${ch.id}> runs at ${kbps} kbps`;
      }
      const key = normalize(g.name ?? "auto");
      const region = key in REGIONS ? REGIONS[key] : key.replace(/_/g, "-");
      await ch.setRTCRegion(region ?? null, why);
      return `<#${ch.id}> voice region is ${region ?? "automatic"}`;
    }
    case "set_channel_position": {
      const ch = reach(guildChannel(guild, target(g.channel, origin), created, exact));
      const siblings = ch.parent ? ch.parent.children.cache.size : guild.channels.cache.filter((c) => !c.isThread() && c.parentId === null && c.type !== ChannelType.GuildCategory).size;
      const position = g.name?.toLowerCase() === "bottom" ? Math.max(0, siblings - 1) : g.amount !== undefined ? g.amount : 0;
      await ch.setPosition(position, { reason: why });
      return `<#${ch.id}> is now at the ${position === 0 ? "top" : `position ${position}`}`;
    }
    case "sync_permissions": {
      const ch = reach(guildChannel(guild, target(g.channel, origin), created, exact));
      if (!ch.parent) fail("it isn't inside a category");
      // lockPermissions() takes no reason, and the agent's writes all carry one
      if (agent) await guild.channels.edit(ch, { permissionOverwrites: ch.parent.permissionOverwrites.cache.map(({ id, type, allow, deny }) => ({ id, type, allow, deny })), reason: why });
      else await ch.lockPermissions();
      return `<#${ch.id}> now follows **${ch.parent.name}**`;
    }
    case "lock_channel":
    case "unlock_channel": {
      const ch = reach(textChannel(guild, target(g.channel, origin), created, exact));
      await ch.permissionOverwrites.edit(guild.roles.everyone, { SendMessages: action.type === "lock_channel" ? false : null }, { reason: why });
      return action.type === "lock_channel" ? `<#${ch.id}> is locked` : `<#${ch.id}> is open again`;
    }
    case "restrict_channel":
    case "open_channel": {
      const ch = reach(guildChannel(guild, target(g.channel, origin), created, exact));
      if (action.type === "open_channel") {
        await ch.permissionOverwrites.edit(guild.roles.everyone, { ViewChannel: null }, { reason: why });
        return `<#${ch.id}> is visible to everyone again`;
      }
      const role = resolveRole(guild, g.role, created, exact) ?? fail(`I can't find a role called ${g.role ?? "?"}`);
      if (role.id === guild.id) fail("pick a role other than @everyone");
      const voice = ch.type === ChannelType.GuildVoice || ch.type === ChannelType.GuildStageVoice;
      const access = voice ? { ViewChannel: true, Connect: true } : { ViewChannel: true, SendMessages: true };
      // ZARU first and @everyone last: Discord takes no change to a channel ZARU can't see, and a step that fails
      // half-way must not leave the channel hidden from the role it was for
      await ch.permissionOverwrites.edit(me, access, { reason: why });
      await ch.permissionOverwrites.edit(role, access, { reason: why });
      await ch.permissionOverwrites.edit(guild.roles.everyone, { ViewChannel: false }, { reason: why });
      const others = ch.permissionOverwrites.cache
        .filter((o) => o.type === OverwriteType.Role && o.id !== role.id && o.id !== guild.id && o.allow.has(P.ViewChannel))
        .map((o) => `<@&${o.id}>`);
      const kind = ch.type === ChannelType.GuildCategory ? "category" : "channel";
      return `only <@&${role.id}> can see and ${voice ? "join" : "chat in"} the ${kind} <#${ch.id}> now${others.length ? `; ${others.join(", ")} keep their own access` : ""}`;
    }
    case "set_permission": {
      const ch = reach(guildChannel(guild, target(g.channel, origin), created, exact));
      const key = permissionKey(g.permission ?? "") ?? fail(`I don't know a permission called ${g.permission ?? "?"}`);
      const who = g.role ? (resolveRole(guild, g.role, created, exact) ?? fail(`I can't find a role called ${g.role}`)) : g.member ? ((await resolveMember(guild, g.member, exact)) ?? fail(`I can't find a member called ${g.member}`)) : fail("for which role or member?");
      if (invoker.id !== guild.ownerId && !invoker.permissionsIn(ch).has(P.Administrator) && !invoker.permissionsIn(ch).has(P[key])) fail(`you don't have ${key} there yourself`);
      if (who instanceof Role && who.id !== guild.id && !roleWithinReach(invoker, who)) fail("that role is above you or me");
      const options = { [key]: g.enabled ?? null } as PermissionOverwriteOptions;
      await ch.permissionOverwrites.edit(who, options, { reason: why });
      const label = who instanceof Role ? (who.id === guild.id ? "@everyone" : `<@&${who.id}>`) : `<@${who.id}>`;
      return `${key} is ${g.enabled === undefined ? "back to default" : g.enabled ? "allowed" : "denied"} for ${label} in <#${ch.id}>`;
    }
    case "gate_server": {
      const role = resolveRole(guild, g.role, created, exact) ?? fail(`I can't find a role called ${g.role ?? "?"}`);
      if (role.id === guild.id) fail("pick a role other than @everyone");
      const tops = [...guild.channels.cache.values()].filter((c) => !c.isThread() && (c.type === ChannelType.GuildCategory || c.parentId === null)).slice(0, 100);
      let done = 0;
      const failed: string[] = [];
      for (const c of tops) {
        if (c.isThread()) continue;
        // the same order as restrict_channel; an Administrator sees every channel without an entry of its own
        const zaru = me.permissions.has(P.Administrator) ? Promise.resolve() : c.permissionOverwrites.edit(me, { ViewChannel: true }, { reason: why });
        const ok = await zaru
          .then(() => c.permissionOverwrites.edit(role, { ViewChannel: true }, { reason: why }))
          .then(() => c.permissionOverwrites.edit(guild.roles.everyone, { ViewChannel: false }, { reason: why }))
          .then(() => true, () => false);
        if (ok) done++;
        else failed.push(c.name);
      }
      const unsynced = guild.channels.cache.filter((c) => !c.isThread() && c.parentId !== null && c.permissionsLocked === false).size;
      return `hidden from @everyone and opened to <@&${role.id}> on ${plural(done, "category/channel")}${failed.length ? ` (couldn't touch ${failed.slice(0, 5).join(", ")})` : ""}${unsynced ? `; ${plural(unsynced, "channel")} inside categories keep their own permissions` : ""}`;
    }
    case "create_thread": {
      const ch = reach(textChannel(guild, target(g.channel, origin), created, exact));
      if (ch.type !== ChannelType.GuildText) fail("threads like this only work in text channels");
      const name = (g.name ?? (g.text ?? "").slice(0, 60)).trim();
      if (!name) fail("what should the thread be called?");
      const thread = await ch.threads.create({ name, autoArchiveDuration: ThreadAutoArchiveDuration.OneDay, reason: why });
      made("thread", thread.id);
      if (g.text) await thread.send({ content: g.text, allowedMentions: { parse: [] } }).catch(() => undefined);
      return `started <#${thread.id}>`;
    }

    // ─── roles ────────────────────────────────────────────────────────────────
    case "create_role": {
      const name = g.name ?? fail("no name given");
      const role = await guild.roles.create({ name, color: parseColor(g.color), hoist: g.hoist ?? false, mentionable: g.mentionable ?? false, reason: why });
      created.set(`role:${plainName(name)}`, role.id);
      made("role", role.id);
      return `created <@&${role.id}>`;
    }
    case "edit_role": {
      const role = resolveRole(guild, g.role, created, exact) ?? fail(`I can't find a role called ${g.role ?? "?"}`);
      if (!roleWithinReach(invoker, role)) fail("that role is above you or me, or belongs to an integration");
      await role.edit({ name: g.name, color: parseColor(g.color), hoist: g.hoist, mentionable: g.mentionable, reason: why });
      if (g.name) created.set(`role:${plainName(g.name)}`, role.id);
      return `<@&${role.id}> updated`;
    }
    case "delete_role": {
      const role = resolveRole(guild, g.role, created, exact) ?? fail(`I can't find a role called ${g.role ?? "?"}`);
      if (!roleWithinReach(invoker, role)) fail("that role is above you or me, or belongs to an integration");
      const name = role.name;
      await role.delete(why);
      return `deleted role ${name}`;
    }
    case "move_role": {
      const role = resolveRole(guild, g.role, created, exact) ?? fail(`I can't find a role called ${g.role ?? "?"}`);
      const other = resolveRole(guild, g.other, created) ?? fail(`I can't find a role called ${g.other ?? "?"}`);
      if (role.id === other.id) fail("that's the same role twice");
      if (!roleWithinReach(invoker, role)) fail("that role is above you or me, or belongs to an integration");
      const below = g.kind === "below";
      const movingUp = role.position < other.position;
      // the sorted list loses the moved role before it is re-inserted, so the index shifts by one when moving up
      const index = movingUp ? (below ? other.position - 1 : other.position) : below ? other.position : other.position + 1;
      if (index >= me.roles.highest.position || (invoker.id !== guild.ownerId && index >= invoker.roles.highest.position)) fail("that would put it above me or above your own top role");
      await role.setPosition(Math.max(1, index), { reason: why });
      return `<@&${role.id}> now sits ${below ? "below" : "above"} <@&${other.id}>`;
    }
    case "give_role":
    case "remove_role": {
      const member = (await resolveMember(guild, g.member, exact)) ?? fail(`I can't find a member called ${g.member ?? "?"}`);
      const role = resolveRole(guild, g.role, created, exact) ?? fail(`I can't find a role called ${g.role ?? "?"}`);
      const strippingOwner = !agent?.strictHierarchy && action.type === "remove_role" && isOwnerMod(invoker.id) && isOwnerRole(role) && member.roles.cache.has(role.id);
      if (strippingOwner && member.id === guild.ownerId && invoker.id !== guild.ownerId) fail("I can't take roles off the server owner");
      if (strippingOwner && (role.managed || !role.editable)) fail("that Owner role is above me, so I can't take it off");
      if (!strippingOwner && !roleWithinReach(invoker, role)) fail("that role is above you or me, or belongs to an integration");
      if (action.type === "give_role") {
        await member.roles.add(role, why);
        return `<@${member.id}> now has <@&${role.id}>`;
      }
      await member.roles.remove(role, why);
      return `<@${member.id}> no longer has <@&${role.id}>`;
    }
    case "give_role_all":
    case "remove_role_all": {
      const role = resolveRole(guild, g.role, created, exact) ?? fail(`I can't find a role called ${g.role ?? "?"}`);
      if (!roleWithinReach(invoker, role)) fail("that role is above you or me, or belongs to an integration");
      const give = action.type === "give_role_all";
      const all = await guild.members.fetch();
      const targets = [...all.values()].filter((m) => !m.user.bot && (give ? !m.roles.cache.has(role.id) : m.roles.cache.has(role.id))).slice(0, 500);
      const named: string[] = [];
      for (const m of targets) {
        const ok = await (give ? m.roles.add(role, why) : m.roles.remove(role, why)).then(() => true, () => false);
        if (ok) named.push(m.displayName);
      }
      if (!targets.length) return give ? `Everyone already had <@&${role.id}>.` : `Nobody had <@&${role.id}>.`;
      if (!named.length) return `Couldn't change <@&${role.id}>.`;
      const who = namePeople(named);
      return give
        ? `These people didn't have <@&${role.id}>: ${who}. I gave it to them.`
        : `These people had <@&${role.id}>: ${who}. I took it off them.`;
    }

    // ─── members ──────────────────────────────────────────────────────────────
    case "set_nickname": {
      const member = await subject(true);
      if (!member.manageable) fail("their top role is above mine");
      await member.setNickname(g.name ?? null, why);
      return `<@${member.id}> is now called **${g.name ?? member.user.username}**`;
    }
    case "warn": {
      const member = await subject();
      const reason = g.reason ?? `asked by ${invoker.user.tag}`;
      const modCase = await createCase(client.db, { guildId: guild.id, type: "warn", targetId: member.id, moderatorId: invoker.id, reason });
      const log = (note?: string) => sendModLog(guild, ctx.settings, { title: "Member warned", caseNumber: modCase.caseNumber, action: "warn", target: member.user, moderator: invoker.user, reason, color: 0xf0c24b, note });
      const tell = () =>
        member.user.send({ embeds: [knoxEmbed(ctx.settings.embedColor).setTitle(`Warned in ${guild.name}`).setDescription(reason).setFooter({ text: `Case #${modCase.caseNumber}` })] }).then(
          () => true,
          () => false,
        );
      if (agent) {
        // the DM goes first, so the post can say how it went
        agent.told = await tell();
        await log(agent.told ? undefined : DM_NOT_DELIVERED);
      } else {
        await log();
        await tell();
      }
      const escalation = await applyWarnEscalation(client, guild, member, ctx.settings, agent?.tag);
      return `warned <@${member.id}> · case #${modCase.caseNumber}${escalation ? ` ${escalation}` : ""}`;
    }
    case "kick":
    case "ban":
    case "timeout":
    case "untimeout": {
      const member = await subject(false, action.type === "ban");
      const peerBan = action.type === "ban" && !agent?.strictHierarchy && ownerRolePeerBan(invoker.id, member, guild.ownerId);
      if (action.type !== "untimeout" && !peerBan) shielded(member);
      const reason = g.reason ?? `asked by ${invoker.user.tag}`;
      if (action.type === "kick") {
        if (!member.kickable) fail("I can't kick them: their top role is above mine");
        await notifyTarget(member.user, guild, "kicked", reason);
        await member.kick(because(reason));
        const note = await caseNote(client, guild, ctx.settings, { type: "kick", title: "Member kicked", target: member.user, moderator: invoker.user, reason, active: false });
        return `kicked <@${member.id}>${note}`;
      }
      if (action.type === "ban") {
        if (!member.bannable) fail("I can't ban them: their top role is above mine");
        await notifyTarget(member.user, guild, "banned", reason);
        await member.ban({ reason: because(reason) });
        const note = await caseNote(client, guild, ctx.settings, { type: "ban", title: "Member banned", target: member.user, moderator: invoker.user, reason, active: true });
        return `banned <@${member.id}>${note}`;
      }
      if (!member.moderatable) fail("I can't time them out: their top role is above mine");
      if (action.type === "untimeout") {
        await member.timeout(null, why);
        await deactivateActiveMutes(client.db, guild.id, member.id).catch(() => undefined);
        const note = await caseNote(client, guild, ctx.settings, { type: "unmute", title: "Member unmuted", target: member.user, moderator: invoker.user, reason, active: false });
        return `<@${member.id}> can talk again${note}`;
      }
      const minutes = g.minutes || 10;
      const told = await notifyTarget(member.user, guild, "timed out", reason, minutes * 60_000);
      if (agent) agent.told = told;
      await member.timeout(minutes * 60_000, because(reason));
      const note = await caseNote(client, guild, ctx.settings, {
        type: "mute",
        title: "Member muted",
        target: member.user,
        moderator: invoker.user,
        reason,
        durationMs: minutes * 60_000,
        active: true,
        note: agent && !told ? DM_NOT_DELIVERED : undefined,
      });
      return `<@${member.id}> timed out for ${minutes} min${note}`;
    }
    case "unban": {
      const ref = g.member ?? fail("who should I unban?");
      const want = plainName(ref.replace(/^@/, ""));
      const id = idFrom(ref);
      let hit: GuildBan | undefined;
      if (id) {
        // asked by id: the list has only the first 1,000 bans
        hit = await guild.bans.fetch({ user: id, force: true }).catch((err: { code?: unknown }) => {
          if (err?.code === UNKNOWN_BAN) return undefined;
          throw err;
        });
      } else {
        const bans = await guild.bans.fetch();
        // an emoji-only name reads as "", like every user without a global name: it must not unban whoever is first
        const named = (n: string | null) => want !== "" && plainName(n ?? "") === want;
        hit = bans.find((b) => named(b.user.username) || named(b.user.tag) || named(b.user.globalName));
        if (!hit && bans.size >= BANS_PER_LIST) fail(`nobody on the first ${BANS_PER_LIST.toLocaleString("en-US")} of the ban list matches ${ref}; give me their user id`);
      }
      if (!hit) fail(`nobody on the ban list matches ${ref}`);
      await guild.bans.remove(touch(hit.user), because(g.reason ?? "unbanned"));
      await deactivateActiveBans(client.db, guild.id, hit.user.id).catch(() => undefined);
      const note = await caseNote(client, guild, ctx.settings, {
        type: "unban",
        title: "Member unbanned",
        target: hit.user,
        moderator: invoker.user,
        reason: g.reason ?? `asked by ${invoker.user.tag}`,
        active: false,
      });
      return `unbanned ${hit.user.tag}${note}`;
    }
    case "voice_mute":
    case "voice_deafen":
    case "voice_disconnect":
    case "voice_move": {
      const member = await subject(action.type === "voice_move" || action.type === "voice_disconnect");
      if (!member.voice.channel) fail("they're not in a voice channel");
      const punishing =
        action.type === "voice_disconnect" ||
        ((action.type === "voice_mute" || action.type === "voice_deafen") && g.enabled !== false);
      if (punishing) shielded(member);
      if (action.type === "voice_mute") {
        await member.voice.setMute(g.enabled ?? true, why);
        return `<@${member.id}> is ${(g.enabled ?? true) ? "muted" : "unmuted"} in voice`;
      }
      if (action.type === "voice_deafen") {
        await member.voice.setDeaf(g.enabled ?? true, why);
        return `<@${member.id}> is ${(g.enabled ?? true) ? "deafened" : "undeafened"}`;
      }
      if (action.type === "voice_disconnect") {
        await member.voice.disconnect(why);
        return `<@${member.id}> was disconnected from voice`;
      }
      const vc = reach(resolveChannel(guild, g.channel, created, VOICEISH) ?? fail(`I can't find a voice channel called ${g.channel ?? "?"}`));
      if (!vc.isVoiceBased()) fail("that isn't a voice channel");
      await member.voice.setChannel(vc, why);
      return `moved <@${member.id}> to <#${vc.id}>`;
    }
    case "dm_member": {
      const member = (await resolveMember(guild, g.member, exact)) ?? fail(`I can't find a member called ${g.member ?? "?"}`);
      const text = g.text ?? fail("what should I tell them?");
      if (member.user.bot) fail("that's a bot");
      const sent = await member
        .send({ embeds: [knoxEmbed(ctx.settings.embedColor).setAuthor({ name: `Message from the staff of ${guild.name}` }).setDescription(text)] })
        .then(() => true, () => false);
      if (!sent) fail("their DMs are closed");
      return `sent a DM to <@${member.id}>`;
    }
    case "give_coins":
    case "take_coins":
    case "give_xp": {
      const member = (await resolveMember(guild, g.member, exact)) ?? fail(`I can't find a member called ${g.member ?? "?"}`);
      const amount = g.amount || fail("how many?");
      if (action.type === "give_coins") {
        const wallet = await addWallet(client.db, guild.id, member.id, amount);
        await logMoney(guild, ctx.settings, `<@${invoker.id}> gave <@${member.id}> **${amount}** coins. Wallet is now **${wallet}**.`);
        return `<@${member.id}> now has ${wallet} coins`;
      }
      if (action.type === "take_coins") {
        const ok = await takeWallet(client.db, guild.id, member.id, amount);
        if (!ok) fail("they don't have that much");
        await logMoney(guild, ctx.settings, `<@${invoker.id}> took **${amount}** coins from <@${member.id}>.`);
        return `took ${amount} coins from <@${member.id}>`;
      }
      const result = await addXp(client.db, guild.id, member.id, amount, 0);
      // XP given by the assistant counts like earned XP: reward roles and the level-up announcement
      if (result.leveled) {
        await applyLevelUp(client, guild, member, result.level, ctx.settings.embedColor, ctx.settings.features.levelUpChannelId, null, "chat", result.previousLevel)
          .catch((err) => logger.warn({ err, guildId: guild.id }, "level-up after give_xp failed"));
      }
      return `<@${member.id}> now has ${result.xp} XP (level ${result.level})${result.leveled ? " · level up!" : ""}`;
    }

    // ─── messages ─────────────────────────────────────────────────────────────
    case "purge": {
      const amount = Math.min(100, g.amount || 100);
      const keep = Math.min(20, g.keep ?? 0);
      // "remove the scam posts": only @everyone image piles, here or in every channel
      const scam = g.kind === "scam";
      const author = g.member ? ((await resolveMember(guild, g.member, exact)) ?? fail(`I can't find a member called ${g.member}`)) : null;
      /** what was there when the instruction was given, never a Yes / No card (deleting it broke the result) */
      const doomed = async (ch: GuildTextBasedChannel) => {
        const fetched = await ch.messages.fetch({ limit: amount, before: snowflakeAfter(ctx.askedAt) });
        let list = [...fetched.values()].filter((m) => !isAgentCard(m));
        if (author) list = list.filter((m) => m.author.id === author.id);
        if (scam) list = list.filter((m) => isScamImagePing({ content: m.content, pinned: m.pinned, mentionEveryone: m.mentions.everyone, attachments: m.attachments.size }));
        return list;
      };
      if (scam && g.channel === SCAM_EVERYWHERE) {
        await guild.channels.fetch().catch(() => undefined);
        const channels: GuildTextBasedChannel[] = [];
        for (const c of guild.channels.cache.values()) if (c.isTextBased() && !c.isThread()) channels.push(c);
        // only channels the asker could clear by hand; the rest are counted, not touched
        const allowed = channels.filter((c) => channelPermissions(action.type, !!ctx.agent).every((p) => invoker.permissionsIn(c).has(p)));
        let removed = 0;
        const names: string[] = [];
        for (const c of allowed) {
          if (agent?.signal?.aborted) break;
          const hits = await doomed(c).catch(() => []);
          if (!hits.length) continue;
          const n = await deleteMessages(c, hits).catch(() => 0);
          removed += n;
          if (n) names.push(`<#${c.id}>`);
        }
        const skipped = channels.length - allowed.length;
        const note = skipped ? ` (left ${plural(skipped, "channel")} you can't clear yourself)` : "";
        return removed
          ? `deleted ${plural(removed, "scam post")} in ${names.slice(0, 15).join(", ")}${note}`
          : `no scam image pings in the last ${amount} messages of ${plural(allowed.length, "channel")}${note}`;
      }
      // "here" is wherever the order was given, a thread or a voice channel's chat too, like the old scam sweep
      const ch = !g.channel || isHere(g.channel) ? reach(origin) : reach(textChannel(guild, g.channel, created, exact));
      const list = await doomed(ch);
      if (scam) {
        const n = list.length ? await deleteMessages(ch, list) : 0;
        return n ? `deleted ${plural(n, "scam post")} in <#${ch.id}>` : `no scam image pings in the last ${amount} messages of <#${ch.id}>`;
      }
      const keepIds = pickKeepIds(list, keep, ctx.invoker.id, me.id);
      const toDelete = list.filter((m) => !keepIds.has(m.id));
      const n = await deleteMessages(ch, toDelete);
      const kept = keep ? `, kept ${keepIds.size} announcement${keepIds.size === 1 ? "" : "s"}` : "";
      return `deleted ${plural(n, "message")} in <#${ch.id}>${kept}`;
    }
    case "pin_last": {
      const ch = reach(textChannel(guild, target(g.channel, origin), created, exact));
      const recent = await ch.messages.fetch({ limit: 20 });
      const picks = [...recent.values()]
        .filter((m) => !m.pinned && m.author.id !== me.id && !(m.author.id === invoker.id && /^(\?|zaru\b|<@!?\d{17,20}>)/i.test(m.content)))
        .slice(0, Math.min(5, g.amount || 1));
      if (!picks.length) fail("there's nothing to pin");
      for (const m of picks) await m.pin(why);
      return `pinned ${plural(picks.length, "message")} in <#${ch.id}>`;
    }
    case "edit_last": {
      const ch = reach(textChannel(guild, target(g.channel, origin), created, exact));
      const text = g.text ?? fail("what should it say now?");
      const recent = await ch.messages.fetch({ limit: 50 });
      const mine = [...recent.values()].find((m) => m.author.id === me.id && m.interaction === null && !m.reference) ?? fail("I have no recent message there");
      const first = mine.embeds[0];
      if (first && !mine.content) await mine.edit({ embeds: [EmbedBuilder.from(first).setDescription(text)] });
      else await mine.edit({ content: text, allowedMentions: { parse: [] } });
      return `edited ${mine.url}`;
    }
    case "react_last": {
      const ch = reach(textChannel(guild, target(g.channel, origin), created, exact));
      const message = (await lastHumanMessage(ch, me, invoker)) ?? fail("there's no message to react to");
      const wanted = (g.text ?? "👍").trim();
      const custom = guild.emojis.cache.find((e) => e.name !== null && (plainName(e.name) === plainName(wanted.replace(/:/g, "")) || `<${e.animated ? "a" : ""}:${e.name}:${e.id}>` === wanted));
      await message.react(custom ?? wanted);
      return `reacted ${custom ? `:${custom.name}:` : wanted} to ${message.url}`;
    }
    case "send_message": {
      const ch = reach(textChannel(guild, target(g.channel, origin), created, exact));
      const text = g.text ?? (ctx.attachments.length ? "" : fail("nothing to say"));
      // @everyone and any role only for someone who could ping them by hand in that channel
      const pingAll = invoker.permissionsIn(ch).has(P.MentionEveryone);
      const files = g.url && isHttp(g.url) ? [await safeImage(g.url, ctx.attachments)] : ctx.attachments.slice(0, 5);
      const sent = await ch.send({ content: text || undefined, files, allowedMentions: postMentions(text, pingAll, (id) => guild.roles.cache.get(id)?.mentionable === true) });
      made("message", sent.id);
      return `posted in <#${ch.id}>`;
    }
    case "send_embed": {
      const ch = reach(textChannel(guild, target(g.channel, origin), created, exact));
      if (!g.name && !g.text) fail("nothing to post");
      const embed = knoxEmbed(ctx.settings.embedColor);
      if (g.name) embed.setTitle(g.name.slice(0, 256));
      if (g.text) embed.setDescription(g.text);
      const picture = isHttp(g.url) ? g.url : ctx.attachments[0];
      if (picture) embed.setImage(picture);
      const sent = await ch.send({ embeds: [embed] });
      made("message", sent.id);
      return `posted in <#${ch.id}>`;
    }
    case "send_poll": {
      const ch = reach(textChannel(guild, target(g.channel, origin), created, exact));
      const question = (g.name ?? g.topic ?? fail("what's the question?")).slice(0, 300);
      const options = (g.text ?? "")
        .split(/\s*(?:\||\n|;)\s*|\s*,\s*/)
        .map((s) => s.trim())
        .filter(Boolean)
        .slice(0, 10);
      const answers = options.length >= 2 ? options : ["Yes", "No"];
      const hours = Math.min(768, Math.max(1, Math.round((g.minutes || 1440) / 60)));
      const sent = await ch.send({ poll: { question: { text: question }, answers: answers.map((text) => ({ text: text.slice(0, 55) })), duration: hours, allowMultiselect: false } });
      made("message", sent.id);
      return `poll is up in <#${ch.id}> (${answers.length} options, ${hours} h)`;
    }
    case "create_invite": {
      const ch = reach(guildChannel(guild, target(g.channel, origin), created, exact));
      if (!("createInvite" in ch)) fail("pick a channel, not a category");
      const maxAge = Math.min(7 * 86_400, (g.minutes ?? 1440) * 60);
      const invite = await ch.createInvite({ maxAge, maxUses: g.amount ?? 0, unique: true, reason: why });
      made("invite", invite.code);
      return `${invite.url} (${maxAge ? `expires in ${Math.round(maxAge / 60)} min` : "never expires"}${g.amount ? `, ${plural(g.amount, "use")}` : ""})`;
    }
    case "create_event": {
      const name = g.name ?? fail("what's the event called?");
      const start = g.when ? new Date(g.when) : null;
      if (!start || Number.isNaN(start.getTime())) fail("tell me when, with a date and time");
      if (start.getTime() < Date.now() + 60_000) fail("that time is already past");
      const end = new Date(start.getTime() + (g.minutes || 120) * 60_000);
      const found = g.channel && !isHere(g.channel) ? resolveChannel(guild, g.channel, created, VOICEISH) : null;
      const vc = found ? reach(found) : null;
      const event =
        vc && vc.isVoiceBased()
          ? await guild.scheduledEvents.create({
              name,
              scheduledStartTime: start,
              scheduledEndTime: end,
              privacyLevel: GuildScheduledEventPrivacyLevel.GuildOnly,
              entityType: vc.type === ChannelType.GuildStageVoice ? GuildScheduledEventEntityType.StageInstance : GuildScheduledEventEntityType.Voice,
              channel: vc.id,
              description: g.text?.slice(0, 1000),
              reason: why,
            })
          : await guild.scheduledEvents.create({
              name,
              scheduledStartTime: start,
              scheduledEndTime: end,
              privacyLevel: GuildScheduledEventPrivacyLevel.GuildOnly,
              entityType: GuildScheduledEventEntityType.External,
              entityMetadata: { location: (g.topic ?? "Discord").slice(0, 100) },
              description: g.text?.slice(0, 1000),
              reason: why,
            });
      made("event", event.id);
      return `**${event.name}** is on the calendar for ${stamp(start)} ${event.url}`;
    }
    case "schedule_message": {
      const ch = reach(textChannel(guild, target(g.channel, origin), created, exact));
      const content = g.text ?? fail("what should it post?");
      // the post goes out later with every ping allowed, so it may only ping what the asker could ping by hand
      if (pingsBeyond(content, invoker.permissionsIn(ch).has(P.MentionEveryone), (id) => guild.roles.cache.get(id)?.mentionable === true)) fail("you can't ping that there yourself");
      const repeat: Repeat = (REPEATS as readonly string[]).includes(g.kind ?? "") ? (g.kind as Repeat) : "daily";
      const at = g.when ? new Date(g.when) : null;
      if ((repeat === "daily" || repeat === "weekly") && (!at || Number.isNaN(at.getTime()))) fail("tell me the time of day (and the weekday for weekly)");
      const atUtc = at && !Number.isNaN(at.getTime()) ? `${String(at.getUTCHours()).padStart(2, "0")}:${String(at.getUTCMinutes()).padStart(2, "0")}` : null;
      const rule = { repeat, atUtc, weekday: repeat === "weekly" && at ? at.getUTCDay() : null };
      const first = nextRun(rule, new Date());
      const [row] = await client.db.insert(scheduledPosts).values({ guildId: guild.id, channelId: ch.id, content, repeat, atUtc: rule.atUtc, weekday: rule.weekday, nextRunAt: first, createdBy: invoker.id }).returning();
      return `scheduled post #${row?.id ?? "?"}: ${describeRule(rule)} → <#${ch.id}>, first ${stamp(first)}`;
    }
    case "remind": {
      const text = g.text ?? fail("remind you of what?");
      const at = g.when ? new Date(g.when) : null;
      const fireAt = at && !Number.isNaN(at.getTime()) && at.getTime() > Date.now() ? at : new Date(Date.now() + (g.minutes || 30) * 60_000);
      await client.db.insert(reminders).values({ guildId: guild.id, userId: invoker.id, channelId: origin.id, text, fireAt });
      return `I'll remind you ${stamp(fireAt, "R")}`;
    }
    case "start_giveaway": {
      const ch = reach(textChannel(guild, target(g.channel, origin), created, exact));
      const prize = (g.text ?? g.name ?? fail("what's the prize?")).slice(0, MAX_PRIZE_LENGTH);
      const minutes = g.minutes || 60;
      const winnerCount = Math.min(20, Math.max(1, g.amount || 1));
      const endsAt = new Date(Date.now() + minutes * 60_000);
      const message = await ch.send({
        embeds: [knoxEmbed(ctx.settings.embedColor).setTitle("Giveaway").setDescription(`**${prize}**\nWinners: **${winnerCount}**\nEnds ${stamp(endsAt, "R")}`).setFooter({ text: "Click Join to enter" })],
        components: [new ActionRowBuilder<ButtonBuilder>().addComponents(new ButtonBuilder().setCustomId(GIVEAWAY_JOIN_ID).setLabel("Join").setStyle(ButtonStyle.Success))],
      });
      try {
        await client.db.insert(giveaways).values({ guildId: guild.id, channelId: ch.id, messageId: message.id, prize, winnerCount, hostId: invoker.id, endsAt, entries: [] });
      } catch (err) {
        // nobody can join, and no winner is ever drawn for, a giveaway that isn't saved
        await message.delete().catch(() => undefined);
        throw err;
      }
      made("message", message.id);
      return `giveaway for **${prize}** is live in <#${ch.id}>, ends ${stamp(endsAt, "R")}`;
    }
    case "set_sticky": {
      const ch = reach(textChannel(guild, target(g.channel, origin), created, exact));
      const content = g.text ?? fail("what should the sticky note say?");
      await client.db
        .insert(stickyMessages)
        .values({ channelId: ch.id, guildId: guild.id, content, createdBy: invoker.id })
        .onConflictDoUpdate({ target: stickyMessages.channelId, set: { content, createdBy: invoker.id } });
      // read after the insert, as /sticky set does: a repost that finished meanwhile has its copy replaced, not left
      const previous = client.stickies.get(ch.id);
      await repostSticky(client, ch, { guildId: guild.id, content, lastMessageId: previous?.lastMessageId ?? null });
      return `sticky note set in <#${ch.id}>`;
    }
    case "remove_sticky": {
      const ch = reach(textChannel(guild, target(g.channel, origin), created, exact));
      const entry = client.stickies.get(ch.id) ?? fail(`<#${ch.id}> has no sticky note`);
      const timer = client.stickyTimers.get(ch.id);
      if (timer) clearTimeout(timer);
      client.stickyTimers.delete(ch.id);
      client.stickies.delete(ch.id);
      await client.db.delete(stickyMessages).where(eq(stickyMessages.channelId, ch.id));
      if (entry.lastMessageId) await ch.messages.delete(entry.lastMessageId).catch(() => undefined);
      return `sticky note removed from <#${ch.id}>`;
    }
    case "ticket_panel": {
      const ch = reach(textChannel(guild, target(g.channel, origin), created, exact));
      const topics = ctx.settings.features.ticketTopics;
      if (!topics.length) fail("no ticket topics yet: /ticket topics add, or /setup auto installs the defaults");
      const sent = await ch.send({
        embeds: [knoxEmbed(ctx.settings.embedColor).setTitle("Need help?").setDescription("Pick what your ticket is about and tell us a little; a private channel with staff opens for you.")],
        components: panelComponents(topics),
      });
      made("message", sent.id);
      return `ticket panel posted in <#${ch.id}>`;
    }
    case "create_tag":
    case "delete_tag": {
      const name = (g.name ?? "").toLowerCase().replace(/\s+/g, "-").slice(0, 32);
      if (!name) fail("what's the tag called?");
      if (action.type === "delete_tag") {
        const gone = await client.db.delete(customTags).where(and(eq(customTags.guildId, guild.id), eq(customTags.name, name))).returning({ name: customTags.name });
        if (!gone.length) fail(`there's no tag called ${name}`);
        return `tag \`${name}\` deleted`;
      }
      const content = g.text ?? fail("what should the tag say?");
      await client.db
        .insert(customTags)
        .values({ guildId: guild.id, name, content: content.slice(0, 1800), authorId: invoker.id })
        .onConflictDoUpdate({ target: [customTags.guildId, customTags.name], set: { content: content.slice(0, 1800), authorId: invoker.id } });
      return `tag \`${name}\` saved; /tag get ${name} posts it`;
    }
    case "add_auto_response":
    case "remove_auto_response": {
      const trigger = normalizeTrigger(g.text ?? fail("which words should trigger it?"));
      if (!trigger) fail("which words should trigger it?");
      if (action.type === "remove_auto_response") {
        const gone = await client.db.delete(autoResponses).where(and(eq(autoResponses.guildId, guild.id), eq(autoResponses.trigger, trigger))).returning({ trigger: autoResponses.trigger });
        if (!gone.length) fail(`there's no auto-reply for "${trigger}"`);
        await reloadGuildAutoResponses(client, guild.id);
        return `auto-reply for "${trigger}" removed`;
      }
      const reply = g.topic ?? g.other ?? fail("what should ZARU reply?");
      const match = g.kind === "exact" || g.kind === "starts" ? g.kind : "contains";
      await client.db
        .insert(autoResponses)
        .values({ guildId: guild.id, trigger, reply: reply.slice(0, 1800), match, createdBy: invoker.id })
        .onConflictDoUpdate({ target: [autoResponses.guildId, autoResponses.trigger], set: { reply: reply.slice(0, 1800), match, createdBy: invoker.id } });
      await reloadGuildAutoResponses(client, guild.id);
      return `when a message ${match === "exact" ? "is exactly" : match === "starts" ? "starts with" : "contains"} "${trigger}", ZARU replies`;
    }
    case "add_feed": {
      const kinds = Object.keys(KIND_LABEL) as FeedKind[];
      const kind = kinds.find((k) => k === (g.kind ?? "").toLowerCase()) ?? fail(`feed kinds are ${kinds.join(", ")}`);
      const input = g.text ?? g.url ?? fail("which channel, account or feed URL?");
      const ch = reach(textChannel(guild, target(g.channel, origin), created, exact));
      const role = g.role ? resolveRole(guild, g.role, created, exact) : null;
      const [existing] = await client.db.select({ n: count() }).from(feedSubscriptions).where(eq(feedSubscriptions.guildId, guild.id));
      if ((existing?.n ?? 0) >= MAX_FEEDS) fail(`this server already follows ${MAX_FEEDS} feeds; remove one first`);
      const resolved = await resolveSource(kind, input);
      const [row] = await client.db
        .insert(feedSubscriptions)
        .values({ guildId: guild.id, channelId: ch.id, kind, source: resolved.source, label: resolved.label, pingRoleId: role && role.id !== guild.id ? role.id : null, template: null, seenIds: resolved.seen, createdBy: invoker.id })
        .onConflictDoNothing()
        .returning();
      if (!row) fail(`<#${ch.id}> already gets ${KIND_LABEL[kind]} alerts for ${resolved.label}`);
      return `${KIND_LABEL[kind]} alerts for **${resolved.label}** go to <#${ch.id}>${role && role.id !== guild.id ? `, pinging <@&${role.id}>` : ""}`;
    }
    case "remove_feed": {
      const typed = g.text ?? g.url ?? g.name ?? fail("which feed?");
      const want = plainName(typed);
      if (!want) fail("which feed?");
      const kind = (Object.keys(KIND_LABEL) as FeedKind[]).find((k) => k === (g.kind ?? "").toLowerCase());
      const rows = (await client.db.select().from(feedSubscriptions).where(eq(feedSubscriptions.guildId, guild.id))).filter((r) => !kind || r.kind === kind);
      const address = (text: string) => text.trim().toLowerCase().replace(/\/+$/, "");
      const same = rows.filter((r) => plainName(r.label) === want || address(r.source) === address(typed));
      let hits = same.length ? same : rows.filter((r) => plainName(r.label).includes(want));
      if (!hits.length) fail("no feed matches that");
      if (hits.length > 1 && g.channel) {
        const at = textChannel(guild, target(g.channel, origin), created).id;
        hits = hits.filter((h) => h.channelId === at);
        if (!hits.length) fail("no feed like that in that channel");
      }
      if (hits.length > 1) fail(`${hits.length} feeds match: ${hits.map((h) => `${h.label} (${KIND_LABEL[h.kind]}) in <#${h.channelId}>`).join(", ")}; say which kind and channel`);
      const pick = hits[0]!;
      await client.db.delete(feedSubscriptions).where(eq(feedSubscriptions.id, pick.id));
      return `stopped ${KIND_LABEL[pick.kind]} alerts for **${pick.label}** in <#${pick.channelId}>`;
    }

    // ─── server and ZARU itself ───────────────────────────────────────────────
    case "set_server_name": {
      const name = g.name ?? fail("what should the server be called?");
      await guild.setName(name, why);
      return `the server is now called **${name}**`;
    }
    case "set_server_icon": {
      await guild.setIcon(await image(), why);
      return "server icon changed";
    }
    case "set_server_channel": {
      const which = normalize(g.name ?? "");
      if (which === "afk") {
        const ch = reach(guildChannel(guild, g.channel, created));
        if (ch.type !== ChannelType.GuildVoice) fail("the AFK channel must be a voice channel");
        await guild.setAFKChannel(ch, why);
        return `AFK channel is <#${ch.id}>`;
      }
      const ch = reach(textChannel(guild, target(g.channel, origin), created, exact));
      if (which === "system" || which === "system_messages") await guild.setSystemChannel(ch.id, why);
      else if (which === "rules") await guild.setRulesChannel(ch.id, why);
      else if (which === "updates" || which === "public_updates" || which === "moderator_updates") await guild.setPublicUpdatesChannel(ch.id, why);
      else fail("server channels are afk, system, rules or updates");
      return `the server's ${which} channel is <#${ch.id}>`;
    }
    case "set_notifications": {
      const which = normalize(g.name ?? "");
      const level = which === "all" || which === "all_messages" ? GuildDefaultMessageNotifications.AllMessages : which === "mentions" || which === "only_mentions" ? GuildDefaultMessageNotifications.OnlyMentions : fail("notifications are all or mentions");
      await guild.setDefaultMessageNotifications(level, why);
      return `default notifications: ${which === "all" || which === "all_messages" ? "all messages" : "only @mentions"}`;
    }
    case "set_content_filter": {
      const which = normalize(g.name ?? "");
      const level =
        which === "off" || which === "none" || which === "disabled"
          ? GuildExplicitContentFilter.Disabled
          : which === "no_role" || which === "members_without_roles" || which === "new"
            ? GuildExplicitContentFilter.MembersWithoutRoles
            : which === "all" || which === "everyone" || which === "all_members"
              ? GuildExplicitContentFilter.AllMembers
              : fail("filter levels are off, no_role or all");
      await guild.setExplicitContentFilter(level, why);
      return `explicit media filter: ${GuildExplicitContentFilter[level]}`;
    }
    case "set_verification": {
      const level = VERIFICATION[normalize(g.name ?? "")];
      if (level === undefined) fail("levels are none, low, medium, high or highest");
      await guild.setVerificationLevel(level, why);
      return `verification level is **${GuildVerificationLevel[level]}**`;
    }
    case "create_emoji": {
      const name = (g.name ?? "").replace(/[^a-zA-Z0-9_]/g, "_").replace(/^_+|_+$/g, "").slice(0, 32).padEnd(2, "_");
      if (!g.name) fail("what should the emoji be called?");
      const emoji = await guild.emojis.create({ attachment: await image(MAX_EMOJI_BYTES), name, reason: why });
      made("emoji", emoji.id);
      return `added ${emoji.toString()} (:${emoji.name}:)`;
    }
    case "delete_emoji": {
      const id = idFrom(g.name ?? "");
      const typed = (g.name ?? "").replace(/:/g, "").trim();
      const all = [...guild.emojis.cache.values()];
      const same = all.filter((e) => e.name === typed);
      const matches = id ? all.filter((e) => e.id === id) : same.length ? same : all.filter((e) => e.name !== null && plainName(e.name) === plainName(typed));
      if (matches.length > 1) fail(`${matches.length} emojis are called that: ${matches.slice(0, 10).map((e) => `${e.toString()} (${e.id})`).join(", ")}; give me the emoji itself or its id`);
      const emoji = matches[0] ?? fail(`there's no emoji called ${g.name ?? "?"}`);
      const label = emoji.name;
      await touch(emoji).delete(why);
      return `deleted :${label}:`;
    }
    case "lockdown_server":
    case "end_lockdown": {
      // for the agent, only the channels the person asking could lock or open themselves
      const own = agent && { include: (ch: GuildBasedChannel) => invoker.permissionsIn(ch).has([P.ViewChannel, P.ManageRoles]), auditReason: why };
      const result = await lockdownGuild(client, guild, action.type === "lockdown_server" ? "on" : "off", g.reason ?? null, invoker.user.tag, own);
      if (!result.ok) fail(result.error);
      return result.message;
    }
    case "raid_mode": {
      const on = g.enabled ?? true;
      const auditReason = agent ? why : undefined;
      const ok = on ? await enableRaidMode(client, guild, g.minutes || 30, why, false, auditReason) : await disableRaidMode(client, guild, why, auditReason);
      if (!ok) fail(on ? "raid mode is already on" : "raid mode wasn't on");
      return on ? `raid mode is on for ${g.minutes || 30} min` : "raid mode is off";
    }
    case "prune_inactive": {
      const days = Math.min(30, Math.max(1, g.amount || 30));
      const pruned = await guild.members.prune({ days, reason: why });
      return `removed ${plural(pruned ?? 0, "member")} inactive for ${days} days with no role`;
    }
    case "block_words":
    case "unblock_words": {
      const typed = (g.text ?? "").split(/[,\n]+/).map((w) => w.trim()).filter(Boolean);
      const current = normalizeWords(ctx.settings.moderation.blockedWords);
      const block = action.type === "block_words";
      const next = block ? (/^default$/i.test(g.text ?? "") ? normalizeWords([...current, ...HINGLISH_ABUSE]) : normalizeWords([...current, ...typed])) : /^(all|everything)$/i.test(g.text ?? "") ? [] : current.filter((w) => !normalizeWords(typed).includes(w));
      if (block && !typed.length) fail("which words?");
      await save({ ...ctx.settings, moderation: { ...ctx.settings.moderation, blockedWords: next } });
      const rows = await client.guildConfig.get(guild.id);
      const outcome = await syncBlockedWordsRule(guild, ctx.settings, rows.permissionRows, invoker.user.tag, agent ? why : undefined).catch((err) => `saved, but Discord refused the rule: ${err instanceof Error ? err.message.slice(0, 120) : "unknown error"}`);
      return `${next.length} blocked words now. ${outcome}`;
    }
    case "configure": {
      const name = g.name ?? fail("which setting?");
      const def = SETTINGS[normalize(name)] ?? fail(`I don't know a setting called ${name}. I know: ${Object.keys(SETTINGS).join(", ")}`);
      let value: string | null;
      if (g.enabled === false) value = null;
      else if (def.kind === "role") value = (resolveRole(guild, g.role ?? g.other, created) ?? fail(`I can't find a role called ${g.role ?? "?"}`)).id;
      else if (def.kind === "category") value = (resolveCategory(guild, g.category ?? g.channel, created) ?? fail(`I can't find a category called ${g.category ?? g.channel ?? "?"}`)).id;
      else {
        const ch = reach(guildChannel(guild, target(g.channel ?? g.category, origin), created));
        if (def.kind === "text" && !TEXTISH.includes(ch.type)) fail("that needs a text channel");
        if (def.kind === "voice" && !VOICEISH.includes(ch.type)) fail("that needs a voice channel");
        if (ch.type === ChannelType.GuildCategory) fail("that needs a channel, not a category");
        value = ch.id;
      }
      await save(applySetting(ctx.settings, name, value) ?? fail(`I can't change ${name}`));
      return value ? `ZARU's ${def.label} is now ${def.kind === "role" ? `<@&${value}>` : `<#${value}>`}` : `ZARU's ${def.label} is off`;
    }
    case "set_feature": {
      const name = g.name ?? fail("which switch?");
      const on = g.enabled ?? true;
      if (normalize(name) === "raid_mode") return run({ type: "raid_mode", args: { enabled: on, minutes: g.minutes } }, ctx);
      await save(applyToggle(ctx.settings, name, on) ?? fail(`I don't know a switch called ${name}. I know: ${Object.keys(TOGGLES).filter((k) => !k.startsWith("module_")).join(", ")}`));
      const note = normalize(name) === "ai_moderation" && on && !aiProvider() ? " (no AI key on my host yet, so it can't run)" : "";
      return `${settingLabel(name)} is ${on ? "on" : "off"}${note}`;
    }
    case "set_text": {
      const name = g.name ?? fail("which text? welcome_message, goodbye_message, welcome_dm or embed_color");
      const next = applyText(ctx.settings, name, g.text ?? g.topic ?? null);
      if (next === null) fail(`I don't know a text called ${name}; I know welcome_message, goodbye_message, welcome_dm and embed_color`);
      if (typeof next === "string") fail(next);
      // ZARU downloads the welcome card background on every join, from this PC: only a public web address
      const background = next.community.welcomeBackgroundUrl;
      if (normalize(name) === "welcome_background" && background && (!/^https:\/\//i.test(background) || !(await isSafePublicUrl(background)))) fail("the background must be a public https:// image link");
      await save(next);
      return `${settingLabel(name)} updated`;
    }
    default:
      return fail("I don't know how to do that");
  }
}
