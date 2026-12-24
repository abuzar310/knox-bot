// What /ai shows: whether the AI works in this server and for whom, and the answer to a change of its mode. Every answer
// is private, and every press looks up who pressed it.
import { PermissionFlagsBits, type Guild, type GuildMember } from "discord.js";
import { modeAllows, type AiPolicy, type AiServerMode, type GuildSettings } from "@knox/config";
import { hasMinRank } from "@knox/shared";
import type { KnoxClient } from "../../../client.js";
import { aiProvider } from "../../ai-moderation.js";
import { blockedFor, claudeOnlyBusy, claudePausedUntil } from "../../claude.js";
import { agentReady } from "../entry.js";
import { agentEnabledFor, agentFlag, guildAiPolicy } from "../flags.js";
import { agentRankOf } from "../gate.js";
import { ADMINS_ONLY, MODE_WORDS, changePolicy, editorOf } from "./access.js";
import { listsPaused, loadGovernance, onList, policyFor, unknownLine, type Governance } from "./policy-cache.js";

const P = PermissionFlagsBits;
export const SPAM_CHECK = "The AI spam check is a switch of its own and is still on (`/antiraid ai`).";

export const spamCheckOn = ({ moderation, moduleFlags }: GuildSettings): boolean => moderation.aiModeration && moduleFlags.moderation && aiProvider() !== null;

const channelsSeen = (guild: Guild, member: GuildMember, ids: readonly string[]): string[] => ids.filter((id) => guild.channels.cache.get(id)?.permissionsFor(member)?.has(P.ViewChannel));
const mentions = (ids: readonly string[], sign: "#" | "@" | "@&" = "#"): string => ids.map((id) => `<${sign}${id}>`).join(", ");

/** "until 05:30: today's AI budget is used up"; null while Claude may be asked for this */
function restLine(job: "answer" | "agent"): string | null {
  const until = blockedFor(job) && !claudeOnlyBusy(job) ? claudePausedUntil(job) : null;
  return until ? `until <t:${Math.ceil(until / 1000)}:t>: today's AI budget is used up` : null;
}

function memberStatus(guild: Guild, member: GuildMember, policy: AiPolicy): string {
  if (!modeAllows(policy.mode, "memberAnswers")) return policy.mode === "off" ? "ZARU's AI is off in this server." : "ZARU's AI is for staff only in this server.";
  const rest = restLine("answer");
  const free = channelsSeen(guild, member, policy.aiFreeChannelIds);
  return [
    rest ? `ZARU's AI rests ${rest}.` : "ZARU's AI answers questions here: `/ask`, or start a message with `zaru`. It can't change the server for you.",
    ...(free.length ? [`It stays out of ${mentions(free)}.`] : []),
    "It may read recent messages of a channel to answer someone. `/privacy` changes that for yours.",
  ].join("\n");
}

/** what doesn't work as it reads, and why */
function troubles(guild: Guild, member: GuildMember, settings: GuildSettings, governance: Governance): string[] {
  const { policy } = governance;
  const flag = agentFlag();
  const { agent } = guildAiPolicy(guild);
  const acts = modeAllows(policy.mode, "staffActions");
  const gone = [...policy.aiFreeChannelIds, ...policy.noFollowUpChannelIds].filter((id) => !guild.channels.cache.has(id)).length;
  const rests = [...new Set([restLine("answer") && `Members get no answers ${restLine("answer")}.`, restLine("agent") && `Staff work rests ${restLine("agent")}.`])];
  return [
    !agentReady() && "ZARU's AI isn't running right now, so its older chat and planner answer.",
    ...rests,
    acts && !agent && "This server gets answers only: the person who runs ZARU decides that.",
    acts && agent && !agentEnabledFor("agent") && flag === "members" && "Staff orders go to ZARU's older assistant here, because the person who runs ZARU set it that way.",
    modeAllows(policy.mode, "memberAnswers") && flag === "staff" && "Members get ZARU's older chat here, because the person who runs ZARU set it that way.",
    gone > 0 && `${gone} channel${gone === 1 ? "" : "s"} on the lists of \`/ai channels\` ${gone === 1 ? "is" : "are"} gone.`,
    settings.features.aiChatChannelId && onList(policy.aiFreeChannelIds, guild, settings.features.aiChatChannelId) && `<#${settings.features.aiChatChannelId}> is the AI chat channel and AI-free: ZARU stays quiet there.`,
    listsPaused(guild, governance) && "This server has a new owner. Co-owners and 2FA-trusted roles are paused until they save `/ai trust`.",
  ].filter((line): line is string => !!line);
}

function staffStatus(guild: Guild, member: GuildMember, settings: GuildSettings, governance: Governance): string {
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
    ...troubles(guild, member, settings, governance).map((line) => `⚠️ ${line}`),
    ...(updatedBy && updatedAt ? [`-# Last changed by <@${updatedBy}> <t:${Math.floor(updatedAt.getTime() / 1000)}:R>`] : []),
  ].join("\n");
}

/** whether the AI works here, for whom, until when it rests and why. short: also for staff what members read */
export async function statusText(client: KnoxClient, guild: Guild, member: GuildMember, short = false): Promise<string> {
  const [governance, { settings, permissionRows }] = await Promise.all([loadGovernance(client, guild.id), client.guildConfig.get(guild.id)]);
  const staff = !short && hasMinRank(agentRankOf(member, permissionRows), "mod");
  if (!governance) return unknownLine(client, guild.id, staff);
  return staff ? staffStatus(guild, member, settings, governance) : memberStatus(guild, member, governance.policy);
}

/** /ai mode */
export async function setMode(client: KnoxClient, guild: Guild, userId: string, mode: AiServerMode): Promise<string> {
  const editor = await editorOf(client, guild, userId);
  if (!editor?.admin) return editor ? ADMINS_ONLY : unknownLine(client, guild.id, true);
  const now = await loadGovernance(client, guild.id);
  if (!now) return unknownLine(client, guild.id, true);
  const saved = await changePolicy(client, guild, editor, now.version, { mode }, `The AI's mode is **${mode}** now (${MODE_WORDS[mode]}). It was **${now.policy.mode}**.`);
  if (!saved.ok) return saved.line;
  const { settings } = await client.guildConfig.get(guild.id);
  const lines = mode === "off" ? ["ZARU's AI is off here. Commands, music and games still work, and so do Undo buttons. Switch it back with `/ai mode set:on`."] : [`ZARU's AI is set to **${mode}** here: ${MODE_WORDS[mode]}.`];
  if (mode === "off" && spamCheckOn(settings)) lines.push(SPAM_CHECK);
  return [...lines, ...(mode === "off" ? [] : troubles(guild, editor.member, settings, saved.governance).map((line) => `⚠️ ${line}`))].join("\n");
}
