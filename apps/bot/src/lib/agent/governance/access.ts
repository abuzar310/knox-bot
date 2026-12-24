// Who may change a server's AI settings, and the one way they are saved (design-wave2.md §6.2, drafts/governance.md §1).
// Everyone is looked up afresh at the press; a save names the version it was made to; each one leaves a line in the mod
// log. No tool of the AI comes here.
import { PermissionFlagsBits, type Guild, type GuildMember } from "discord.js";
import { modeFits, trimPolicy, type AiPolicy, type AiServerMode } from "@knox/config";
import { claimOwnerNotice, saveAiPolicy } from "@knox/db";
import { hasMinRank } from "@knox/shared";
import type { KnoxClient } from "../../../client.js";
import { logger } from "../../../logger.js";
import { logLine } from "../../../modules/moderation/lib/modlog.js";
import { isConfigUnknown, overrideDecision } from "../../../permissions/resolve.js";
import { ownsPolicy } from "../flags.js";
import { agentRankOf } from "../gate.js";
import { forgetGovernance, listsPaused, loadGovernance, refreshGovernance, unknownLine, type Governance } from "./policy-cache.js";

const P = PermissionFlagsBits;

export type Editor = {
  member: GuildMember;
  staff: boolean;
  /** may change the mode and the channels */
  admin: boolean;
  /** may change everything: the server's owner, or an account that ZARU's host named for it */
  owner: boolean;
};

export const ADMINS_ONLY = "Only admins with **Manage Server** can change this.";
export const OWNER_ONLY = "Only the server owner can change this.";
export const CHANGED_MEANWHILE = "These settings changed while you had them open. Here they are again.";
const NOT_SAVED = "I couldn't save that. Try again in a minute.";

/** what this person may change right now, asked of Discord afresh; null while ZARU doesn't know the server's staff */
export async function editorOf(client: KnoxClient, guild: Guild, userId: string): Promise<Editor | null> {
  const [member, config] = await Promise.all([guild.members.fetch({ user: userId, force: true }), client.guildConfig.get(guild.id)]);
  if (config.degraded || isConfigUnknown(config.permissionRows) || isConfigUnknown(config.overrides)) return null;
  if (member.id === guild.ownerId) return { member, staff: true, admin: true, owner: true };
  const rank = agentRankOf(member, config.permissionRows);
  const staff = hasMinRank(rank, "mod");
  // Discord takes these powers from someone who is timed out too
  const blocked = member.user.bot || member.isCommunicationDisabled() || ["ai", "zaru"].some((command) => overrideDecision(member, command, config.overrides) === "deny");
  if (blocked) return { member, staff, admin: false, owner: false };
  const owner = ownsPolicy(guild, member.id);
  return { member, staff, admin: owner || (hasMinRank(rank, "admin") && member.permissions.has(P.ManageGuild)), owner };
}

export type Change = Partial<Pick<AiPolicy, "mode" | "aiFreeChannelIds" | "noFollowUpChannelIds">>;
export type Saved = { ok: true; governance: Governance } | { ok: false; line: string; /** somebody else saved meanwhile */ conflict?: true };

const no = (line: string): Saved => ({ ok: false, line });

/** why this person may not make this change; null when they may */
function refusal(editor: Editor, now: AiPolicy, change: Change): string | null {
  if (!editor.admin) return ADMINS_ONLY;
  if (editor.owner || change.mode === undefined || modeFits(change.mode, now.ownerMode ?? "on")) return null;
  return `The server owner set this to **${now.ownerMode}**, so only they can allow more than that.`;
}

/** saves one change to the version its maker saw. `said`: what the mod log says about it */
export async function changePolicy(client: KnoxClient, guild: Guild, editor: Editor, readVersion: number, change: Change, said: string): Promise<Saved> {
  forgetGovernance(client, guild.id);
  const now = await loadGovernance(client, guild.id);
  if (!now) return no(unknownLine(client, guild.id, true));
  const refused = refusal(editor, now.policy, change);
  if (refused) return no(refused);
  const conflict: Saved = { ok: false, line: CHANGED_MEANWHILE, conflict: true };
  if (now.version !== readVersion) return conflict;
  const next: AiPolicy = { ...now.policy, ...change, ...(change.mode && editor.owner ? { ownerMode: change.mode } : {}) };
  const [before, after] = [trimPolicy(now.policy), trimPolicy(next)];
  if (JSON.stringify(before) === JSON.stringify(after)) return { ok: true, governance: now };
  try {
    const version = await saveAiPolicy(client.db, { guild: { id: guild.id, name: guild.name, ownerId: guild.ownerId }, readVersion, policy: after, before, by: editor.member.id });
    if (version === null) return conflict;
    forgetGovernance(client, guild.id);
    await tell(client, guild, editor, said);
    return { ok: true, governance: { policy: next, version, ownerId: now.ownerId, updatedBy: editor.member.id, updatedAt: new Date() } };
  } catch (err) {
    logger.error({ err, guildId: guild.id }, "a change to this server's AI settings could not be saved");
    return no(NOT_SAVED);
  } finally {
    forgetGovernance(client, guild.id);
  }
}

/** the change stands: whatever goes wrong here is only logged. The server's owner hears of what the host's accounts change */
async function tell(client: KnoxClient, guild: Guild, { member }: Editor, said: string): Promise<void> {
  try {
    let missed = "";
    if (member.id !== guild.ownerId && ownsPolicy(guild, member.id)) {
      const reached = await dmOwner(client, guild, `**${guild.name}:** <@${member.id}> changed ZARU's AI settings. ${said}`);
      if (!reached) missed = " (the server owner's DMs are closed)";
    }
    await logLine(guild, (await client.guildConfig.get(guild.id)).settings, "ZARU's AI", `${said}\nChanged by <@${member.id}>${missed}`);
  } catch (err) {
    logger.warn({ err, guildId: guild.id }, "a change to this server's AI settings is saved, but the mod log didn't get its line");
  }
}

const dmOwner = (client: KnoxClient, guild: Guild, content: string): Promise<boolean> =>
  client.users.send(guild.ownerId, { content, allowedMentions: { parse: [] } }).then(
    () => true,
    () => false,
  );

/** every tick: all servers' settings again, and one message to an owner who took over a server with somebody's lists in it */
export async function lookAgain(client: KnoxClient): Promise<void> {
  for (const row of await refreshGovernance(client)) {
    const guild = client.guilds.cache.get(row.guildId);
    if (!guild?.available) continue;
    const governance = await loadGovernance(client, guild.id);
    if (!governance || !listsPaused(guild, governance) || row.ownerTold === guild.ownerId) continue;
    if (!(await claimOwnerNotice(client.db, guild.id, guild.ownerId))) continue;
    await dmOwner(client, guild, `**${guild.name}** has a new owner: you. The co-owners and 2FA-trusted roles of ZARU's AI are paused until you save them with \`/ai trust\`.`);
  }
}

export const MODE_WORDS: Record<AiServerMode, string> = {
  on: "everyone can ask, staff can act",
  answers: "everyone can ask, nobody can act",
  staff: "only staff can ask and act",
  off: "nobody can use it",
};
