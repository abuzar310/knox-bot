// The lookups, knowledge and self tools of ZARU's AI (design.md §2.1-§2.2), in the order the design lists them.
import type { AnyAgentTool } from "../../types.js";
import { CHANNEL_READS } from "./channels.js";
import { KNOWLEDGE_READS } from "./knowledge.js";
import { LINK_READS } from "./links.js";
import { MEMBER_READS } from "./members.js";
import { MESSAGE_READS } from "./messages.js";
import { MODERATION_READS } from "./moderation-reads.js";
import { ROLE_READS } from "./roles.js";
import { SELF_TOOLS } from "./self.js";
import { SERVER_READS } from "./server.js";
import { SETTINGS_READS } from "./settings-reads.js";

const ORDER = [
  "server_overview",
  "list_channels",
  "channel_info",
  "who_can_see",
  "list_roles",
  "role_info",
  "member_info",
  "list_members",
  "read_messages",
  "search_messages",
  "audit_log",
  "list_cases",
  "server_stats",
  "list_events",
  "list_managed",
  "get_settings",
  "find_command",
  "check_link",
  "server_faq",
  "staff_list",
  "my_status",
  "permissions_view",
  "list_server_items",
  "recent_actions",
  "voice_overview",
  "my_reminders",
  "my_memory",
  "server_facts",
] as const;

const all = new Map<string, AnyAgentTool>(
  [...SERVER_READS, ...CHANNEL_READS, ...ROLE_READS, ...MEMBER_READS, ...MESSAGE_READS, ...MODERATION_READS, ...SETTINGS_READS, ...KNOWLEDGE_READS, ...LINK_READS, ...SELF_TOOLS].map((tool) => [tool.name, tool]),
);

export const READ_TOOLS: readonly AnyAgentTool[] = ORDER.map((name) => {
  const tool = all.get(name);
  if (!tool) throw new Error(`the read tool ${name} is missing`);
  return tool;
});
