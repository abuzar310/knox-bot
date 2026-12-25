// The member, moderation, channel and role tools (design.md §2.3, §2.4): 28 tools, all agent mode only.
import type { AnyAgentTool } from "../../types.js";
import { ACCESS_TOOLS } from "./access.js";
import { BAN_TOOLS } from "./bans.js";
import { CHANNEL_TOOLS } from "./channels.js";
import { MASS_ROLE_TOOLS } from "./mass-role.js";
import { MEMBER_ROLE_TOOLS } from "./member-roles.js";
import { MODERATION_TOOLS } from "./moderation.js";
import { PURGE_TOOLS } from "./purge.js";
import { QUARANTINE_TOOLS } from "./quarantine.js";
import { ROLE_TOOLS } from "./roles.js";
import { THREAD_TOOLS } from "./threads.js";
import { VOICE_TOOLS } from "./voice.js";

export const MEMBER_TOOLS: readonly AnyAgentTool[] = [
  ...MODERATION_TOOLS,
  ...BAN_TOOLS,
  ...VOICE_TOOLS,
  ...PURGE_TOOLS,
  ...QUARANTINE_TOOLS,
  ...MEMBER_ROLE_TOOLS,
  ...MASS_ROLE_TOOLS,
  ...CHANNEL_TOOLS,
  ...ACCESS_TOOLS,
  ...THREAD_TOOLS,
  ...ROLE_TOOLS,
];
