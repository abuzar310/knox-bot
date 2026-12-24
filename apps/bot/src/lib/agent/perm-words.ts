// The words staff use for Discord permissions (design.md §2.0 "Permission words"), shared by the overwrite, role
// and permissions_view tools, and the plain names ZARU uses when it says what is missing (Q10).
import { PermissionFlagsBits } from "discord.js";
import type { PermissionKey } from "./types.js";

const WORDS: Record<string, PermissionKey> = {
  view: "ViewChannel",
  see: "ViewChannel",
  read: "ViewChannel",
  send: "SendMessages",
  chat: "SendMessages",
  talk: "SendMessages",
  history: "ReadMessageHistory",
  attach: "AttachFiles",
  files: "AttachFiles",
  embed: "EmbedLinks",
  links: "EmbedLinks",
  react: "AddReactions",
  external_emojis: "UseExternalEmojis",
  external_stickers: "UseExternalStickers",
  connect: "Connect",
  speak: "Speak",
  stream: "Stream",
  video: "Stream",
  voice_activity: "UseVAD",
  priority_speaker: "PrioritySpeaker",
  soundboard: "UseSoundboard",
  set_voice_status: "SetVoiceChannelStatus",
  threads: "CreatePublicThreads",
  private_threads: "CreatePrivateThreads",
  send_in_threads: "SendMessagesInThreads",
  manage_threads: "ManageThreads",
  polls: "SendPolls",
  commands: "UseApplicationCommands",
  activities: "UseEmbeddedActivities",
  tts: "SendTTSMessages",
  invite: "CreateInstantInvite",
  pin: "PinMessages",
  manage_messages: "ManageMessages",
  mention_everyone: "MentionEveryone",
  bypass_slowmode: "BypassSlowmode",
  manage_channel: "ManageChannels",
  manage_channels: "ManageChannels",
  manage_permissions: "ManageRoles",
  manage_roles: "ManageRoles",
  manage_webhooks: "ManageWebhooks",
  manage_server: "ManageGuild",
  administrator: "Administrator",
  kick: "KickMembers",
  ban: "BanMembers",
  timeout: "ModerateMembers",
  mute_members: "MuteMembers",
  deafen_members: "DeafenMembers",
  move_members: "MoveMembers",
  manage_nicknames: "ManageNicknames",
  change_nickname: "ChangeNickname",
  manage_expressions: "ManageGuildExpressions",
  create_expressions: "CreateGuildExpressions",
  manage_events: "ManageEvents",
  create_events: "CreateEvents",
  view_audit_log: "ViewAuditLog",
};

const KEYS = Object.keys(PermissionFlagsBits) as PermissionKey[];
/** "banmembers" → "BanMembers": any exact flag name, case and separators ignored */
const BY_FOLDED = new Map<string, PermissionKey>(KEYS.map((key) => [key.toLowerCase(), key]));

function wordKey(raw: string): string {
  return raw
    .normalize("NFKC")
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_|_$/g, "");
}

/** staff words ("view", "send", "ban", "Ban Members", "manage_server") → flag names; what isn't a permission comes back in `unknown` */
export function parsePermissionWords(words: readonly string[]): { keys: PermissionKey[]; unknown: string[] } {
  const keys: PermissionKey[] = [];
  const unknown: string[] = [];
  for (const raw of words) {
    const word = wordKey(raw);
    if (!word) continue;
    const key = WORDS[word] ?? BY_FOLDED.get(word.replace(/_/g, ""));
    if (key) {
      if (!keys.includes(key)) keys.push(key);
    } else {
      unknown.push(raw);
    }
  }
  return { keys, unknown };
}

/** the names Discord's own settings use, where they differ from splitting the flag name */
const NAMES: Partial<Record<PermissionKey, string>> = {
  ManageGuild: "Manage Server",
  ManageGuildExpressions: "Manage Expressions",
  ManageEmojisAndStickers: "Manage Expressions",
  CreateGuildExpressions: "Create Expressions",
  ModerateMembers: "Timeout Members",
  UseVAD: "Use Voice Activity",
  SendTTSMessages: "Send Text-to-Speech Messages",
  CreateInstantInvite: "Create Invite",
  ViewGuildInsights: "View Server Insights",
  ViewAuditLog: "View Audit Log",
  UseEmbeddedActivities: "Use Activities",
  SetVoiceChannelStatus: "Set Voice Channel Status",
  ReadMessageHistory: "Read Message History",
  SendMessagesInThreads: "Send Messages in Threads",
  UseExternalEmojis: "Use External Emoji",
  UseApplicationCommands: "Use Application Commands",
  MentionEveryone: "Mention @everyone, @here and All Roles",
  Stream: "Video",
};

/** "BanMembers" → "Ban Members", "ManageGuild" → "Manage Server": the name an admin sees in Discord */
export function permissionWord(key: PermissionKey): string {
  return NAMES[key] ?? key.replace(/([a-z])([A-Z])/g, "$1 $2");
}

/** the flag names set in a bitfield, in Discord's order, without the deprecated alias of Manage Expressions */
export function permissionKeysOf(bits: bigint): PermissionKey[] {
  return KEYS.filter((key) => key !== "ManageEmojisAndStickers" && (bits & PermissionFlagsBits[key]) === PermissionFlagsBits[key]);
}

/** a bitfield from flag names */
export function bitsOf(keys: readonly PermissionKey[]): bigint {
  return keys.reduce((bits, key) => bits | PermissionFlagsBits[key], 0n);
}
