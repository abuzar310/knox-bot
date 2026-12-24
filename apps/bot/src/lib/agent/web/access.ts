// Who is asking from the dashboard (drafts/dashboard.md §3.2). The website has checked them already; this check is made
// on the live server for every request, and only it decides what they get to see.
import { PermissionFlagsBits, type Guild, type GuildMember } from "discord.js";
import type { GuildSettings } from "@knox/config";
import { hasMinRank } from "@knox/shared";
import type { KnoxClient } from "../../../client.js";
import { standInReason } from "../../../config/settings-origin.js";
import { logger } from "../../../logger.js";
import { SETTINGS_LOADING_REASON, isConfigUnknown, overrideDecision } from "../../../permissions/resolve.js";
import { agentRankOf } from "../gate.js";
import { loadGovernance } from "../governance/policy-cache.js";
import { discordCode } from "../resolve.js";

const P = PermissionFlagsBits;
const UNKNOWN_MEMBER = 10007;

export type WebViewer = {
  guild: Guild;
  member: GuildMember;
  settings: GuildSettings;
  rank: "admin" | "owner";
  /** has the crown, which is more than any rank */
  serverOwner: boolean;
  /** the Admin module, which the AI's staff work and questions belong to, is on */
  moduleOn: boolean;
};

export type WebAccess = { ok: true; viewer: WebViewer } | { ok: false; line: string };

const no = (line: string): WebAccess => ({ ok: false, line });

export async function webAccess(client: KnoxClient, guildId: string, userId: string): Promise<WebAccess> {
  if (!/^\d{17,20}$/.test(userId)) return no("ZARU couldn't tell who you are. Sign in again.");
  const guild = client.guilds.cache.get(guildId);
  if (!guild) return no("ZARU isn't in this server any more.");
  let member: GuildMember;
  try {
    // asked for fresh: a role taken away a moment ago counts
    member = await guild.members.fetch({ user: userId, force: true });
  } catch (err) {
    if (discordCode(err) === UNKNOWN_MEMBER) return no("You're not in this server any more.");
    logger.debug({ err, guildId }, "the dashboard's viewer could not be looked up");
    return no("ZARU couldn't check your roles right now. Try again in a minute.");
  }
  if (member.user.bot) return no("This page is for people.");

  // the server's AI settings too: agentRankOf asks them who is a co-owner
  const [config] = await Promise.all([client.guildConfig.get(guildId), loadGovernance(client, guildId)]);
  if (config.degraded || standInReason(config.settings) || isConfigUnknown(config.permissionRows) || isConfigUnknown(config.overrides)) return no(SETTINGS_LOADING_REASON);

  const serverOwner = member.id === guild.ownerId;
  const rank = agentRankOf(member, config.permissionRows);
  if (!serverOwner) {
    if (!hasMinRank(rank, "admin")) return no("This page is for the server owner and ZARU admins.");
    if (!member.permissions.has(P.ManageGuild)) return no("You need Manage Server in Discord to open this page.");
    // Discord takes nearly every permission from someone who is timed out, and Administrators can't be
    if (member.isCommunicationDisabled() && !member.permissions.has(P.Administrator)) return no("You're timed out in this server.");
    if (overrideDecision(member, "zaru", config.overrides) === "deny") return no("/safety blocks you from ZARU's AI here, so this page is closed for you.");
  }
  return { ok: true, viewer: { guild, member, settings: config.settings, rank: rank === "owner" ? "owner" : "admin", serverOwner, moduleOn: config.settings.moduleFlags.admin !== false } };
}
