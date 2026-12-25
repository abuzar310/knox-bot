// The website's own door to the AI pages (docs/ai-brain/wave2/drafts/dashboard.md §1). It can only refuse: what somebody
// who passes gets to see is decided by the running bot, or by the offline rule in ai-view.ts. The rules are plain
// functions, so `node --test` runs them; requireAiViewer at the end connects them to the login, Discord and the database.
import type { DiscordGuild } from "@/lib/guilds";
import type { SaveAccess } from "./rules";

const DISCORD_ID = /^\d{17,20}$/;

export type AiViewer = {
  ok: true;
  guildId: string;
  /** the Discord id from the login, never from the address or a form */
  userId: string;
  /** has the crown in Discord */
  serverOwner: boolean;
};
/** `to`: where to send them; `line`: what to tell them */
export type AiRefusal = { ok: false; to: string } | { ok: false; line: string };
export type AiAccess = AiViewer | AiRefusal;

export type CommandRule = { commandName: string; allowType: string; allowId: string; effect: string };

/**
 * Whether /safety takes a command from this person, by the bot's order (overrideDecision): a rule for the person beats
 * a rule for a role, and deny beats allow. The server owner is never denied. "need-roles": their roles decide and
 * nobody could read them.
 */
export function commandDenied(rules: readonly CommandRule[], who: { guildId: string; userId: string; serverOwner: boolean; roleIds: readonly string[] | null }, command: string): "no" | "denied" | "need-roles" {
  if (who.serverOwner) return "no";
  const own = rules.filter((rule) => rule.commandName === command);
  const personal = own.filter((rule) => rule.allowType === "user" && rule.allowId === who.userId);
  if (personal.length) return personal.some((rule) => rule.effect === "deny") ? "denied" : "no";
  const deniedRoles = own.filter((rule) => rule.allowType === "role" && rule.effect === "deny").map((rule) => rule.allowId);
  // everybody has the @everyone role, whose id is the server's, and Discord leaves it out of a member's list
  if (deniedRoles.includes(who.guildId)) return "denied";
  if (!deniedRoles.length) return "no";
  if (!who.roleIds) return "need-roles";
  return deniedRoles.some((id) => who.roleIds!.includes(id)) ? "denied" : "no";
}

export type AccessLookups = {
  session(): Promise<{ accessToken?: string; discordId?: string } | null>;
  guilds(accessToken: string): Promise<DiscordGuild[]>;
  canManage(guild: DiscordGuild): boolean;
  /** server owner or ZARU admin, by the saved ranks */
  adminAccess(guild: DiscordGuild, accessToken: string): Promise<SaveAccess>;
  rules(guildId: string): Promise<CommandRule[]>;
  memberRoleIds(accessToken: string, guildId: string): Promise<readonly string[] | null>;
};

const UNSURE = "ZARU couldn't check your roles in this server. Try again in a minute, or sign out and back in.";

/** every check in a row; the first one that fails ends it. The server id comes from the address, so it is only a wish until the end */
export async function aiAccess(guildId: string, look: AccessLookups): Promise<AiAccess> {
  const session = await look.session();
  if (!session?.accessToken) return { ok: false, to: "/login" };
  if (!session.discordId || !DISCORD_ID.test(session.discordId)) return { ok: false, to: "/login?error=expired" };
  const guild = DISCORD_ID.test(guildId) ? (await look.guilds(session.accessToken)).find((one) => one.id === guildId) : undefined;
  if (!guild || !look.canManage(guild)) return { ok: false, to: "/dashboard" };
  const admin = await look.adminAccess(guild, session.accessToken);
  if (admin === "unknown") return { ok: false, line: UNSURE };
  if (admin !== "allowed") return { ok: false, line: "This page is for the server owner and ZARU admins." };
  const who = { guildId, userId: session.discordId, serverOwner: guild.owner === true };
  const rules = await look.rules(guildId);
  let denied = commandDenied(rules, { ...who, roleIds: null }, "zaru");
  if (denied === "need-roles") denied = commandDenied(rules, { ...who, roleIds: await look.memberRoleIds(session.accessToken, guildId) }, "zaru");
  if (denied === "need-roles") return { ok: false, line: UNSURE };
  if (denied === "denied") return { ok: false, line: "/safety blocks you from ZARU's AI here, so this page is closed for you." };
  return { ok: true, ...who };
}

/** the first line of the AI page, and of every function that asks the bot or reads what the AI did */
export async function requireAiViewer(guildId: string): Promise<AiAccess> {
  const [{ auth }, { canManageGuild }, { getDb }, { getMemberRoleIds, getSaveAccess, getUserGuilds }, { commandOverridesOf }] = await Promise.all([
    import("@/auth"),
    import("@/lib/guilds"),
    import("@/lib/db"),
    import("./discord"),
    import("@knox/db"),
  ]);
  return aiAccess(guildId, {
    session: () => auth(),
    guilds: (token) => getUserGuilds(token),
    canManage: canManageGuild,
    adminAccess: (guild, token) => getSaveAccess(guild, token),
    rules: (id) => commandOverridesOf(getDb().db, id),
    memberRoleIds: (token, id) => getMemberRoleIds(token, id),
  });
}
