export const BRAND = {
  name: "ZARU Bot",
  embedColor: 0xe8ff47,
  embedColorHex: "#E8FF47",
  bg: "#0B0F0C",
} as const;

/**
 * What the invite link asks for: only what the bot does (channels, roles, invites, kick/ban/timeout, messages,
 * threads, reactions, voice, moving, muting and deafening members, nicknames, webhooks, audit log).
 * Not Administrator, not Mention Everyone.
 * Without Manage Nicknames, Mute/Deafen Members and Manage Webhooks, decancer, nickname changes, voice mute and
 * deafen fail with Discord's "Missing Permissions" (50013).
 */
export const INVITE_PERMISSIONS = "1392642485495";
