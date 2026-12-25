// What the dashboard and the running bot say to each other (docs/ai-brain/wave2/drafts/dashboard.md §3). The website
// writes a question into ai_web_requests, the bot checks the person live and writes the answer. Both sides read the
// other's words through these shapes, so two versions that don't fit say so instead of guessing.
import { z } from "zod";
import { PERSONAL_TOOLS, PRIVATE_TEXT_TOOLS } from "./ai-tools.js";

const id = z.string().regex(/^\d{17,20}$/);
/** turn and plan ids: lowercase, as the buttons have them */
const key = z.string().regex(/^[a-z0-9]{1,40}$/);
const rowId = z.number().int().positive().max(2_147_483_647);

/** a page opens: which of these rows, requests and cards may this person see, and in which words */
const look = z
  .object({
    kind: z.literal("look"),
    actionIds: z.array(rowId).max(50),
    turnIds: z.array(key).max(50),
    planIds: z.array(key).max(25),
    /** other ids the page wants a name for, like the one in a filter */
    ids: z.array(id).max(20),
  })
  .strict();

/** one member per kind; undo, lift and knowledge join here */
export const webRequestSchema = z.discriminatedUnion("kind", [look]);
export type WebRequest = z.infer<typeof webRequestSchema>;
export type LookRequest = z.infer<typeof look>;

const link = z.string().regex(/^https:\/\/discord\.com\/channels\/\d{17,20}\/\d{17,20}(?:\/\d{17,20})?$/);

const lookAnswer = z.object({
  rank: z.enum(["admin", "owner"]),
  /** the crown, not only the rank */
  serverOwner: z.boolean(),
  /** what the AI does in this server right now */
  ai: z.object({ mode: z.enum(["on", "answers", "staff", "off"]), actions: z.boolean() }),
  /** by action id; one that is missing is not theirs to see and is only counted */
  rows: z.record(
    z.object({
      text: z.string(),
      /** where it was asked and a link there, only when they can open that place */
      in: id.optional(),
      link: link.optional(),
      /** only on their own rows, and for the server owner */
      error: z.string().optional(),
      note: z.string().optional(),
    }),
  ),
  /** the requests whose words they may read */
  words: z.array(key),
  /** the waiting cards they may know about */
  cards: z.record(z.object({ by: id, in: id, steps: z.number().int(), link: link.optional() })),
  /** whose AI actions are paused */
  holds: z.array(z.object({ userId: id, reason: z.string(), since: z.string().datetime() })),
  /** a channel that isn't in here is one they can't open, or gone */
  names: z.record(z.object({ kind: z.enum(["channel", "role", "person"]), name: z.string() })),
});
export const lookAnswerSchema = lookAnswer;
export type LookAnswer = z.infer<typeof lookAnswer>;
export type LookNames = LookAnswer["names"];

/** what stands in `result` when nothing was done: one line for the person who asked */
export const webRefusalSchema = z.object({ line: z.string().max(500), code: z.literal("version").optional() });
export type WebRefusal = z.infer<typeof webRefusalSchema>;

// ───────────────────────────────────────────────────────────── the tools, in words

/** every tool that leaves a step in the ledger, as the page's filter shows it */
export const LEDGER_TOOL_WORDS: Readonly<Record<string, string>> = {
  adjust_economy: "Change coins or levels",
  archive_channel: "Archive a channel",
  auto_response: "Automatic replies",
  backup: "Backups",
  ban_user: "Ban",
  block_words: "Blocked words",
  clone_channel: "Copy a channel",
  create_channel: "Create a channel",
  create_event: "Create an event",
  create_poll: "Create a poll",
  create_role: "Create a role",
  create_thread: "Create a thread",
  delete_channel: "Delete a channel",
  delete_message: "Delete a message",
  delete_role: "Delete a role",
  dm_member: "Send a member a message",
  edit_channel: "Edit a channel",
  edit_event: "Change an event",
  edit_message: "Edit a message",
  edit_role: "Edit a role",
  edit_thread: "Change a thread",
  emoji: "Emoji",
  feed: "Feeds",
  giveaway: "Giveaways",
  invite: "Invites",
  kick_member: "Kick",
  knowledge: "Saved answers",
  lock_channel: "Lock or unlock a channel",
  make_private: "Make a channel private",
  manage_case: "Correct a case",
  mass_role: "Give or take a role, many people",
  member_role: "Give or take a role",
  members_bulk: "Ban, kick or time out many people",
  message_action: "Pin, react or publish",
  my_memory: "Your own notes",
  my_reminders: "Your own reminders",
  my_style: "How ZARU answers you",
  purge_messages: "Delete many messages",
  quarantine_member: "Quarantine",
  release_member: "End a quarantine",
  remove_timeout: "End a timeout",
  restore_deleted: "Bring back something deleted",
  schedule_post: "Scheduled posts",
  security_action: "Raid mode and lockdown",
  send_embed: "Post an embed",
  send_message: "Post a message",
  // rows of the tool that "knowledge" took over from
  server_facts: "Facts about the server",
  server_setting: "Server settings",
  set_channel_access: "Channel access",
  set_nickname: "Nicknames",
  set_role_permissions: "Role permissions",
  sticky_note: "Sticky notes",
  sync_channel_permissions: "Sync a channel's permissions",
  tag: "Tags",
  temp_role: "Role for a while",
  ticket_panel: "Ticket panels",
  timeout_member: "Timeout",
  unban_user: "Unban",
  undo_recent: "Undo",
  voice_action: "Voice: mute, move, disconnect",
  voice_move_all: "Voice: move everyone",
  warn_member: "Warn",
  zaru_channel_setting: "ZARU's channels",
  zaru_role_setting: "ZARU's roles",
  zaru_switch: "ZARU's switches",
  zaru_text: "ZARU's texts",
};

/** the tools that only look something up, or change nothing but the turn itself */
const LOOKUPS = [
  "audit_log", "change_card", "channel_info", "check_link", "find_command", "contact_staff", "get_settings", "knowledge_list", "list_cases", "list_channels", "list_events",
  "list_managed", "list_members", "list_roles", "list_server_items", "member_info", "my_status", "permissions_view", "read_messages",
  "recent_actions", "role_info", "search_messages", "server_backups", "server_faq", "server_overview", "server_stats", "staff_list", "voice_overview",
  "web_fetch", "web_search", "who_can_see",
];
const KNOWN: ReadonlySet<string> = new Set([...Object.keys(LEDGER_TOOL_WORDS), ...LOOKUPS]);

/**
 * This version knows the tool, and knows that nothing private is in its calls. Without the bot the website shows other
 * people's requests only when this holds for every tool in them, so a tool that is missing here stays hidden.
 */
export const isOpenTool = (name: string): boolean => KNOWN.has(name) && !PERSONAL_TOOLS.has(name) && !PRIVATE_TEXT_TOOLS.has(name);
export const isKnownTool = (name: string): boolean => KNOWN.has(name);
