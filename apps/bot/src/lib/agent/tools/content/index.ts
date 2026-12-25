// The content package's tools (design.md §2.5 and §2.6): posts, message actions, ZARU's content features, events,
// server settings, emergency switches, blocked words, emoji, invites, ZARU's own settings and the economy.
import type { AnyAgentTool } from "../../types.js";
import { adjustEconomy } from "./economy.js";
import { createEvent } from "./events.js";
import { emoji } from "./expressions.js";
import { autoResponse, feed, giveaway, schedulePost, stickyNote, tag, ticketPanel } from "./features.js";
import { invite } from "./invites.js";
import { messageAction } from "./message-actions.js";
import { createPoll, sendEmbed, sendMessage } from "./post.js";
import { securityAction } from "./security.js";
import { blockWords, serverSetting } from "./server.js";
import { zaruChannelSetting, zaruRoleSetting, zaruSwitch, zaruText } from "./zaru.js";

export const CONTENT_TOOLS: readonly AnyAgentTool[] = [
  sendMessage,
  sendEmbed,
  createPoll,
  messageAction,
  schedulePost,
  giveaway,
  stickyNote,
  tag,
  autoResponse,
  feed,
  ticketPanel,
  createEvent,
  serverSetting,
  securityAction,
  blockWords,
  emoji,
  invite,
  zaruChannelSetting,
  zaruRoleSetting,
  zaruSwitch,
  zaruText,
  adjustEconomy,
];
