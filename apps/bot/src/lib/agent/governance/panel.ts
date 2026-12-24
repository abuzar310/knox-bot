// What /ai shows: whether the AI works in this server and for whom, the answer to a change of its mode, and the panels
// for its channels and for the people it trusts. Every answer is private, and every press looks up who pressed it.
import { randomBytes } from "node:crypto";
import { ActionRowBuilder, ButtonBuilder, ButtonStyle, ChannelSelectMenuBuilder, ChannelType, GuildMFALevel, PermissionFlagsBits, RoleSelectMenuBuilder, UserSelectMenuBuilder, type Guild, type GuildMember, type Role, type MessageActionRowComponentBuilder } from "discord.js";
import { AI_POLICY_LIMITS, modeAllows, type AiPolicy, type AiServerMode, type GuildSettings } from "@knox/config";
import { hasMinRank } from "@knox/shared";
import type { KnoxClient } from "../../../client.js";
import { logger } from "../../../logger.js";
import type { PermissionRoleRow } from "../../../types.js";
import { aiProvider } from "../../ai-moderation.js";
import { OWNER_MOD_USER_IDS, isHomeGuild } from "../../assistant/owner-mod.js";
import { blockedFor, claudeOnlyBusy, claudePausedUntil } from "../../claude.js";
import type { AreaPress } from "../areas/types.js";
import { guildLimitUntil } from "../caps.js";
import { agentReady } from "../entry.js";
import { agentEnabledFor, agentFlag, guildAiPolicy } from "../flags.js";
import { agentRankOf, isStaffMember } from "../gate.js";
import { AI_BUTTON_PREFIX } from "../resolve.js";
import { agentRuntime } from "../runtime.js";
import type { AgentMode } from "../types.js";
import { ADMINS_ONLY, CHANGED_MEANWHILE, MODE_WORDS, OWNER_ONLY, changePolicy, coOwnersFrom, editorOf, hasLeft, trustable, type Editor } from "./access.js";
import { listsPaused, loadGovernance, onList, policyFor, unknownLine, type Governance } from "./policy-cache.js";

const P = PermissionFlagsBits;
export const SPAM_CHECK = "The AI spam check is a switch of its own and is still on (`/antiraid ai`).";

export const spamCheckOn = ({ moderation, moduleFlags }: GuildSettings): boolean => moderation.aiModeration && moduleFlags.moderation && aiProvider() !== null;

const channelsSeen = (guild: Guild, who: GuildMember | Role, ids: readonly string[]): string[] => ids.filter((id) => guild.channels.cache.get(id)?.permissionsFor(who)?.has(P.ViewChannel));
const mentions = (ids: readonly string[], sign: "#" | "@" | "@&" = "#"): string => ids.map((id) => `<${sign}${id}>`).join(", ");

type Rests = Record<AgentMode, string | null>;
/** "until 05:30: today's AI budget is used up", for each half of the AI; null while Claude may be asked for it */
async function restLines(guild: Guild): Promise<Rests> {
  const limit = await guildLimitUntil(agentRuntime()?.store, guild);
  const line = (job: AgentMode): string | null => {
    const until = blockedFor(job) && !claudeOnlyBusy(job) ? claudePausedUntil(job) : null;
    const rest = until ? { until, why: "today's AI budget" } : limit[job] ? { until: limit[job], why: "this server's AI limit for today" } : null;
    return rest && `until <t:${Math.ceil(rest.until / 1000)}:t>: ${rest.why} is used up`;
  };
  return { answer: line("answer"), agent: line("agent") };
}

/** typed: anybody may read the answer, so it names only channels that everybody can open */
async function memberStatus(guild: Guild, member: GuildMember, policy: AiPolicy, typed: boolean): Promise<string> {
  if (!modeAllows(policy.mode, "memberAnswers")) return policy.mode === "off" ? "ZARU's AI is off in this server." : "ZARU's AI is for staff only in this server.";
  const rest = (await restLines(guild)).answer;
  const free = channelsSeen(guild, typed ? guild.roles.everyone : member, policy.aiFreeChannelIds);
  return [
    rest ? `ZARU's AI rests ${rest}.` : "ZARU's AI answers questions here: `/ask`, or start a message with `zaru`. It can't change the server for you.",
    ...(free.length ? [`It stays out of ${mentions(free)}.`] : []),
    "It may read recent messages of a channel to answer someone. `/privacy` changes that for yours.",
  ].join("\n");
}

/** who and what on the lists of /ai trust counts for nothing. Someone Discord can't look up right now isn't named */
async function idleTrust(guild: Guild, { coOwnerIds, mfaTrustedRoleIds }: AiPolicy, rows: readonly PermissionRoleRow[]): Promise<string[]> {
  const gone = (mfaTrustedRoleIds ?? []).filter((id) => !guild.roles.cache.has(id)).length;
  const members = await Promise.all(coOwnerIds.map((id) => guild.members.fetch(id).then((member) => (isStaffMember(member, rows) ? null : id), (err: unknown) => (hasLeft(err) ? id : null))));
  return [
    ...(gone ? [`${gone} 2FA-trusted role${gone === 1 ? "" : "s"} on the list of \`/ai trust\` ${gone === 1 ? "is" : "are"} gone.`] : []),
    ...members.flatMap((id) => (id ? [`Co-owner <@${id}> counts for nothing until they have a staff role here.`] : [])),
  ];
}

/** what doesn't work as it reads, and why */
async function troubles(guild: Guild, settings: GuildSettings, rows: readonly PermissionRoleRow[], governance: Governance): Promise<string[]> {
  const { policy } = governance;
  const flag = agentFlag();
  const { agent } = guildAiPolicy(guild);
  const acts = modeAllows(policy.mode, "staffActions");
  const gone = [...policy.aiFreeChannelIds, ...policy.noFollowUpChannelIds].filter((id) => !guild.channels.cache.has(id)).length;
  const [rest, idle] = await Promise.all([restLines(guild), idleTrust(guild, policyFor(guild, governance), rows)]);
  const rests = [rest.answer && `Members get no answers ${rest.answer}.`, rest.agent && `Staff work rests ${rest.agent}.`];
  return [
    !agentReady() && "ZARU's AI isn't running right now, so its older chat and planner answer.",
    ...rests,
    acts && !agent && "This server gets answers only: the person who runs ZARU decides that.",
    acts && agent && !agentEnabledFor("agent") && flag === "members" && "Staff orders go to ZARU's older assistant here, because the person who runs ZARU set it that way.",
    modeAllows(policy.mode, "memberAnswers") && flag === "staff" && "Members get ZARU's older chat here, because the person who runs ZARU set it that way.",
    gone > 0 && `${gone} channel${gone === 1 ? "" : "s"} on the lists of \`/ai channels\` ${gone === 1 ? "is" : "are"} gone.`,
    settings.features.aiChatChannelId && onList(policy.aiFreeChannelIds, guild, settings.features.aiChatChannelId) && `<#${settings.features.aiChatChannelId}> is the AI chat channel and AI-free: ZARU stays quiet there.`,
    listsPaused(guild, governance) && "This server has a new owner. Co-owners and 2FA-trusted roles are paused until they save `/ai trust`.",
    ...idle,
  ].filter((line): line is string => !!line);
}

async function staffStatus(guild: Guild, member: GuildMember, settings: GuildSettings, rows: readonly PermissionRoleRow[], governance: Governance): Promise<string> {
  const { policy, updatedBy, updatedAt } = governance;
  const hidden = (ids: readonly string[]): string => {
    const seen = channelsSeen(guild, member, ids);
    const more = ids.filter((id) => guild.channels.cache.has(id)).length - seen.length;
    return [mentions(seen), more ? `${more} you can't open` : ""].filter(Boolean).join(" and ") || "nothing";
  };
  const { coOwnerIds, mfaTrustedRoleIds } = policyFor(guild, governance);
  return [
    "**ZARU's AI in this server**",
    `**Mode:** ${policy.mode}: ${MODE_WORDS[policy.mode]}`,
    `**Stays out of:** ${hidden(policy.aiFreeChannelIds)} · **no answers to plain replies in:** ${hidden(policy.noFollowUpChannelIds)}`,
    `**Co-owners:** ${mentions(coOwnerIds, "@") || "nobody"} · **2FA-trusted roles:** ${mentions(mfaTrustedRoleIds ?? [], "@&") || "none"}`,
    `**AI spam check:** ${spamCheckOn(settings) ? "on" : "off"} (\`/antiraid ai\`)`,
    ...(await troubles(guild, settings, rows, governance)).map((line) => `⚠️ ${line}`),
    ...(updatedBy && updatedAt ? [`-# Last changed by <@${updatedBy}> <t:${Math.floor(updatedAt.getTime() / 1000)}:R>`] : []),
  ].join("\n");
}

/** whether the AI works here, for whom, until when it rests and why. short: typed with a prefix, so staff read what members do */
export async function statusText(client: KnoxClient, guild: Guild, member: GuildMember, short = false): Promise<string> {
  const [governance, { settings, permissionRows }] = await Promise.all([loadGovernance(client, guild.id), client.guildConfig.get(guild.id)]);
  const staff = !short && hasMinRank(agentRankOf(member, permissionRows), "mod");
  if (!governance) return unknownLine(client, guild.id, staff);
  return staff ? staffStatus(guild, member, settings, permissionRows, governance) : memberStatus(guild, member, governance.policy, short);
}

/** /ai mode */
export async function setMode(client: KnoxClient, guild: Guild, userId: string, mode: AiServerMode): Promise<string> {
  const editor = await editorOf(client, guild, userId);
  if (!editor?.admin) return editor ? ADMINS_ONLY : unknownLine(client, guild.id, true);
  const now = await loadGovernance(client, guild.id);
  if (!now) return unknownLine(client, guild.id, true);
  const saved = await changePolicy(client, guild, editor, now.version, { mode }, `The AI's mode is **${mode}** now (${MODE_WORDS[mode]}). It was **${now.policy.mode}**.`);
  if (!saved.ok) return saved.line;
  const { settings, permissionRows } = await client.guildConfig.get(guild.id);
  const lines = mode === "off" ? ["ZARU's AI is off here. Commands, music and games still work, and so do Undo buttons. Switch it back with `/ai mode set:on`."] : [`ZARU's AI is set to **${mode}** here: ${MODE_WORDS[mode]}.`];
  if (mode === "off" && spamCheckOn(settings)) lines.push(SPAM_CHECK);
  return [...lines, ...(mode === "off" ? [] : (await troubles(guild, settings, permissionRows, saved.governance)).map((line) => `⚠️ ${line}`))].join("\n");
}

/** /ai usage */
export async function usage(client: KnoxClient, guild: Guild, userId: string): Promise<string> {
  const editor = await editorOf(client, guild, userId);
  if (!editor?.admin) return editor ? ADMINS_ONLY : unknownLine(client, guild.id, true);
  return (await import("../../../modules/admin/lib/ai-money-panel.js")).usageText(client, guild);
}

// ───────────────────────────────────────────────────────────── the panels

type Panel = { content: string; components: ActionRowBuilder<MessageActionRowComponentBuilder>[]; allowedMentions: { parse: [] } };
const panel = (lines: ReadonlyArray<string | false | null>, components: MessageActionRowComponentBuilder[] = []): Panel => {
  const buttons = components.filter((one): one is ButtonBuilder => one instanceof ButtonBuilder);
  const rows = [...components.filter((one) => !(one instanceof ButtonBuilder)).map((one) => [one]), ...(buttons.length ? [buttons] : [])];
  return { content: lines.filter(Boolean).join("\n").slice(0, 2_000), components: rows.map((row) => new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(row)), allowedMentions: { parse: [] } };
};
const idOf = (...words: Array<string | number>): string => `${AI_BUTTON_PREFIX}pol:${words.join(":")}`;
const NOT_RUNNING = "ZARU's AI isn't running right now, so these settings can't be changed. Try again in a minute.";

/** opens a panel for whoever may use it */
async function open(client: KnoxClient, guild: Guild, userId: string, forOwner: boolean, show: (editor: Editor, governance: Governance) => Promise<Panel>): Promise<Panel> {
  // its menus and buttons are answered by the running AI only
  if (!agentReady()) return panel([NOT_RUNNING]);
  const [editor, governance] = await Promise.all([editorOf(client, guild, userId), loadGovernance(client, guild.id)]);
  if (!editor || !governance) return panel([unknownLine(client, guild.id, true)]);
  if (forOwner ? !editor.owner : !editor.admin) return panel([forOwner ? OWNER_ONLY : ADMINS_ONLY]);
  return show(editor, governance);
}

// ── channels

const LISTS = {
  free: { key: "aiFreeChannelIds", hint: "ZARU's AI stays out of…", word: "ZARU's AI stays out of" },
  quiet: { key: "noFollowUpChannelIds", hint: "No answers to plain replies in…", word: "Plain replies to ZARU get no answer in" },
} as const;
const PLACES = [ChannelType.GuildText, ChannelType.GuildAnnouncement, ChannelType.GuildForum, ChannelType.GuildMedia, ChannelType.GuildVoice, ChannelType.GuildStageVoice, ChannelType.GuildCategory] as const;

/** what of a list this person can open, and what else is on it: that stays, whatever they pick */
function split(guild: Guild, member: GuildMember, ids: readonly string[]): { seen: string[]; hidden: string[] } {
  const seen = channelsSeen(guild, member, ids);
  return { seen, hidden: ids.filter((id) => !seen.includes(id) && guild.channels.cache.has(id)) };
}

async function channelsPanel(client: KnoxClient, { member }: Editor, governance: Governance, note?: string): Promise<Panel> {
  const { guild } = member;
  const { settings } = await client.guildConfig.get(guild.id);
  const { policy, version } = governance;
  const lists = Object.entries(LISTS).map(([word, { key, hint }]) => ({ word, hint, ...split(guild, member, policy[key]) }));
  const hidden = new Set(lists.flatMap((list) => list.hidden)).size;
  const chat = settings.features.aiChatChannelId;
  return panel(
    [
      "**Channels of ZARU's AI**",
      "**Stays out of:** the AI neither answers nor reads there, for staff and the server owner too. A category counts for all its channels, and threads follow their channel.",
      "**No answers to plain replies in:** people have to say `zaru` or mention it.",
      policy.aiFreeChannelIds.length > 0 && spamCheckOn(settings) && `⚠️ ${SPAM_CHECK} It still reads there.`,
      !!chat && onList(policy.aiFreeChannelIds, guild, chat) && `⚠️ <#${chat}> is the AI chat channel: ZARU stays quiet there now.`,
      hidden > 0 && `-# ${hidden} more on these lists ${hidden === 1 ? "is a channel" : "are channels"} you can't open; ${hidden === 1 ? "it stays" : "they stay"} there.`,
      !!note && `\n${note}`,
    ],
    lists.map(({ word, hint, seen }) => new ChannelSelectMenuBuilder().setCustomId(idOf(word, version)).setPlaceholder(hint).setChannelTypes(...PLACES).setMinValues(0).setMaxValues(AI_POLICY_LIMITS.channels).setDefaultChannels(seen)),
  );
}

export const openChannels = (client: KnoxClient, guild: Guild, userId: string): Promise<Panel> => open(client, guild, userId, false, (editor, governance) => channelsPanel(client, editor, governance));

/** only what changed: who made the change can open those, and nothing else on the list is named */
function changesIn(what: string, before: readonly string[], next: readonly string[]): string {
  const [added, gone] = [next.filter((id) => !before.includes(id)), before.filter((id) => !next.includes(id))];
  return `${what}: ${[added.length && `added ${mentions(added)}`, gone.length && `taken off ${mentions(gone)}`].filter(Boolean).join(", ") || "nothing new"}.`;
}

async function pickChannels(client: KnoxClient, guild: Guild, userId: string, list: (typeof LISTS)[keyof typeof LISTS], version: number, picked: readonly string[]): Promise<Panel> {
  return open(client, guild, userId, false, async (editor, now) => {
    if (now.version !== version) return channelsPanel(client, editor, now, CHANGED_MEANWHILE);
    const before = now.policy[list.key];
    // only what they can open can have been in their menu
    const next = [...split(guild, editor.member, before).hidden, ...channelsSeen(guild, editor.member, [...new Set(picked)])];
    if (next.length > AI_POLICY_LIMITS.channels) return channelsPanel(client, editor, now, `One list holds ${AI_POLICY_LIMITS.channels} channels. Pick a category instead.`);
    const saved = await changePolicy(client, guild, editor, version, { [list.key]: next }, changesIn(list.word, before, next));
    if (saved.ok) return channelsPanel(client, editor, saved.governance, "Saved.");
    return channelsPanel(client, editor, (await loadGovernance(client, guild.id)) ?? now, saved.line);
  });
}

// ── trust

type Draft = { /** in the ids of its panel: another panel of the same person has another one */ token: string; version: number; coOwnerIds: string[]; mfaTrustedRoleIds: string[] | null; at: number };
/** picked and not saved yet, by server and person */
const drafts = new Map<string, Draft>();
const DRAFT_MS = 15 * 60_000;
const TOO_LATE = "That took too long, so nothing was saved. This is what is set now.";
const OPENED_AGAIN = "You opened this panel again somewhere else. This is what is set now.";
const NOT_CHECKED = "I couldn't check that with Discord right now, so nothing changed. Try again in a minute.";

function startDraft(key: string, { version, policy }: Governance): Draft {
  for (const [one, { at }] of drafts) if (Math.abs(Date.now() - at) >= DRAFT_MS) drafts.delete(one);
  const draft: Draft = { token: randomBytes(4).toString("hex"), version, coOwnerIds: [...policy.coOwnerIds], mfaTrustedRoleIds: policy.mfaTrustedRoleIds && [...policy.mfaTrustedRoleIds], at: Date.now() };
  drafts.set(key, draft);
  return draft;
}

/** accounts the assistant from before trusts, in the server they were named for; they count only once the owner saved them */
const suggested = (guild: Guild, draft: Draft): string[] => (isHomeGuild(guild) ? [...OWNER_MOD_USER_IDS].filter((id) => id !== guild.ownerId && guild.members.cache.has(id) && !draft.coOwnerIds.includes(id)) : []).slice(0, AI_POLICY_LIMITS.coOwners - draft.coOwnerIds.length);

function trustPanel(guild: Guild, governance: Governance, draft: Draft, notes: readonly string[] = []): Panel {
  const { token, coOwnerIds, mfaTrustedRoleIds } = draft;
  const more = suggested(guild, draft);
  const roles = (mfaTrustedRoleIds ?? []).filter((id) => guild.roles.cache.has(id));
  return panel(
    [
      "**Who ZARU's AI trusts**",
      "**Co-owners** have owner rank for ZARU's AI. They still need their own Discord permissions, Discord's order of roles holds for them, and they can't change this list.",
      `**2FA-trusted roles:** ${guild.mfaLevel === GuildMFALevel.Elevated ? "this server asks moderators to use 2FA, and ZARU can't see who does. Pick a role only if everyone in it has 2FA on." : "this server doesn't require 2FA, so they do nothing right now."}`,
      listsPaused(guild, governance) && "⚠️ This server has a new owner, so what stands here is paused until you save it.",
      `\nAfter **Save** these count: ${mentions(coOwnerIds, "@") || "no co-owners"} · ${mfaTrustedRoleIds === null ? "2FA roles as ZARU's host set them" : mentions(roles, "@&") || "no 2FA-trusted roles"}`,
      more.length > 0 && `-# Suggested, because ZARU's older assistant trusts them here: ${mentions(more, "@")}`,
      ...notes,
    ],
    [
      new UserSelectMenuBuilder().setCustomId(idOf("co", token)).setPlaceholder("Co-owners").setMinValues(0).setMaxValues(AI_POLICY_LIMITS.coOwners).setDefaultUsers(coOwnerIds),
      new RoleSelectMenuBuilder().setCustomId(idOf("mfa", token)).setPlaceholder("2FA-trusted roles").setMinValues(0).setMaxValues(AI_POLICY_LIMITS.mfaRoles).setDefaultRoles(roles),
      new ButtonBuilder().setCustomId(idOf("save", token)).setLabel("Save").setStyle(ButtonStyle.Success),
      ...(more.length ? [new ButtonBuilder().setCustomId(idOf("add", token)).setLabel("Add the suggested").setStyle(ButtonStyle.Secondary)] : []),
    ],
  );
}

export const openTrust = (client: KnoxClient, guild: Guild, userId: string): Promise<Panel> => open(client, guild, userId, true, async (_editor, governance) => trustPanel(guild, governance, startDraft(`${guild.id}:${userId}`, governance)));

async function pressTrust(client: KnoxClient, guild: Guild, userId: string, word: string, token: string, picked: readonly string[]): Promise<Panel> {
  // who owns the server is asked of Discord itself: the last owner may press this a moment after giving it away
  if (word === "save") {
    const owner = await client.guilds.fetch({ guild: guild.id, force: true }).then(
      (now) => now.ownerId,
      () => null,
    );
    if (owner === null) return panel(["I couldn't check who owns this server, so nothing was saved. Try again in a minute."]);
  }
  return open(client, guild, userId, true, async (editor, governance) => {
    const key = `${guild.id}:${userId}`;
    const draft = drafts.get(key);
    const again = (note: string, now = governance): Panel => trustPanel(guild, now, startDraft(key, now), [`\n${note}`]);
    if (!draft || Math.abs(Date.now() - draft.at) >= DRAFT_MS) return again(TOO_LATE);
    if (draft.token !== token) return again(OPENED_AGAIN);
    if (draft.version !== governance.version) return again(CHANGED_MEANWHILE);
    draft.at = Date.now();
    const notes: string[] = [];
    try {
      if (word === "co" || word === "add" || word === "save") {
        const checked = await coOwnersFrom(client, guild, word === "co" ? picked : [...draft.coOwnerIds, ...(word === "add" ? suggested(guild, draft) : [])]);
        draft.coOwnerIds = checked.ids.slice(0, AI_POLICY_LIMITS.coOwners);
        notes.push(...checked.notes);
      }
      if (word === "mfa" || (word === "save" && draft.mfaTrustedRoleIds)) {
        const checked = await trustable(client, guild, word === "mfa" ? picked : draft.mfaTrustedRoleIds!);
        draft.mfaTrustedRoleIds = checked.ids.slice(0, AI_POLICY_LIMITS.mfaRoles);
        notes.push(...checked.notes);
      }
    } catch (err) {
      logger.warn({ err, guildId: guild.id }, "who is on a list of /ai trust could not be checked");
      return trustPanel(guild, governance, draft, [`\n${NOT_CHECKED}`]);
    }
    if (word !== "save") return trustPanel(guild, governance, draft, notes);
    const { coOwnerIds, mfaTrustedRoleIds, version } = draft;
    const saved = await changePolicy(client, guild, editor, version, { coOwnerIds, mfaTrustedRoleIds }, `Co-owners for ZARU's AI: ${mentions(coOwnerIds, "@") || "nobody"}. 2FA-trusted roles: ${mfaTrustedRoleIds === null ? "as ZARU's host set them" : mentions(mfaTrustedRoleIds, "@&") || "none"}.`);
    if (!saved.ok) return again(saved.line, (await loadGovernance(client, guild.id)) ?? governance);
    return trustPanel(guild, saved.governance, startDraft(key, saved.governance), [...notes, "\nSaved. They count from now on."]);
  });
}

/** every menu and button of these panels. They are private, and what the presser may do is looked up again */
export async function pressPolicy(press: AreaPress, [word = "", mark = ""]: string[], client: KnoxClient): Promise<void> {
  if (!press.isMessageComponent()) return;
  await press.deferUpdate();
  const picked = press.isAnySelectMenu() ? press.values : [];
  const { guild, user } = press;
  const next = word === "free" || word === "quiet" ? await pickChannels(client, guild, user.id, LISTS[word], Number(mark), picked) : await pressTrust(client, guild, user.id, word, mark, picked);
  await press.editReply(next);
}
