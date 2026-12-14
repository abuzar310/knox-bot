import { INVITE_PERMISSIONS } from "@knox/shared";

/** the bot's invite link, or null when no client id is set; with a server id, Discord preselects that server */
export function inviteUrl(guildId?: string) {
  // the same application id the login uses (auth.ts reads AUTH_DISCORD_ID first); either name works
  const clientId = process.env.DISCORD_CLIENT_ID || process.env.AUTH_DISCORD_ID;
  if (!clientId) return null;
  const params = new URLSearchParams({
    client_id: clientId,
    permissions: INVITE_PERMISSIONS,
    scope: "bot applications.commands",
  });
  if (guildId) {
    params.set("guild_id", guildId);
    params.set("disable_guild_select", "true");
  }
  return `https://discord.com/oauth2/authorize?${params.toString()}`;
}
