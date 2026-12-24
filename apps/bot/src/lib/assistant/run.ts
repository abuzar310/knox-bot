// "ZARU, do this": the instruction, the server as the model sees it, a plan, a permission-checked run, a report.
import { ActionRowBuilder, ButtonBuilder, ButtonStyle, PermissionFlagsBits, type Guild, type GuildMember, type GuildTextBasedChannel } from "discord.js";
import { randomUUID } from "node:crypto";
import { hasMinRank, type KnoxRank } from "@knox/shared";
import type { KnoxClient } from "../../client.js";
import { persistGuildSettings } from "../../config/save-settings.js";
import { knoxEmbed } from "../../interactions/embed.js";
import { SETTINGS_LOADING_REASON, describeAsker, resolveKnoxRank } from "../../permissions/resolve.js";
import { standInReason } from "../../config/settings-origin.js";
import { whyClosed } from "../agent/entry.js";
import { askJson, type AskOptions } from "../ai-json.js";
import { aiProvider } from "../ai-moderation.js";
import { claudePausedUntil } from "../claude.js";
import { AGENT_PREFIX, PLAN_SCHEMA, RANK_FOR, SCAM_EVERYWHERE, actionAllowedForRank, describeAction, needsConfirmation, postedTexts, sanitizePlan, type Action, type Plan } from "./actions.js";
import { deniedByRank } from "./discord-perm.js";
import { serverContext } from "./context.js";
import { GROUNDED } from "./ground.js";
import { replyLanguage, visibilityBrief } from "./visibility.js";
import { checkedAnswer, duplicateReply, greetingReply, heldReason, loadRecentChat, makerReply, ownershipRefusal, recentSetupReply } from "./chat.js";
import { addLesson, lessonAck, lessonFrom, lessonStandsAlone, lessonsBrief } from "./lessons.js";
import { findOwnerRoleId, isHomeGuild, isOwnerMod, ownerModAskWho, ownerModCantBanOwner, ownerModCantBanSelf, ownerModMissing, ownerModNoOwnerRole, ownerModNoRole, ownerModReply, ownerModServerOwner, parseOwnerModOrder, personFromChat, wearsOwnerRole } from "./owner-mod.js";
import { pinTargets, resolveMember } from "./resolve.js";
import { isScamSweepAsk, scamSweepIsWholeServer } from "../../modules/moderation/lib/purge-messages.js";
import { commandList } from "../command-list.js";
import { snowflakeTime } from "../prefix.js";
import { executePlan, type Outcome } from "./execute.js";
import { SETTINGS, TEXT_SETTINGS, TOGGLES } from "./settings-map.js";

export { AGENT_PREFIX };
const PENDING_TTL_MS = 5 * 60_000;
const COOLDOWN_MS = 3_000;
const HISTORY_TTL_MS = 15 * 60_000;
const HISTORY_SIZE = 4;

/** `askedAt`: when the instruction was given, so a purge confirmed minutes later only removes what was there then */
export type PendingPlan = { guildId: string; userId: string; channelId: string; instruction: string; actions: Action[]; expires: number; attachments: string[]; askedAt?: number };
/** one earlier instruction in this channel and what came of it, so "rename it" can refer back */
export type Exchange = { at: number; who: string; instruction: string; reply: string; lines: string[] };

const SETTING_NAMES = Object.keys(SETTINGS).join(", ");
const TOGGLE_NAMES = Object.keys(TOGGLES)
  .filter((k) => !k.startsWith("module_"))
  .join(", ");
const TEXT_NAMES = Object.keys(TEXT_SETTINGS).join(", ");

export const SYSTEM = [
  "You are ZARU, an assistant that manages a Discord server on behalf of its staff. You were made by Abuzar. If someone asks who made you, who created you, or who built you, say Abuzar — never a team, a company, or 'my developers'. When the input contains Lessons, follow them in the reply: use the facts, and answer in the way those lessons describe. A lesson is not a new order to run by itself. A staff member gives an instruction in plain language (any language, often Hinglish, often with typos: read it generously).",
  "Turn it into the smallest plan of concrete actions from the allowed types. For channels, categories, roles and members that already exist, prefer their exact id from the server context; their exact name also works. Never invent ids.",
  "For things the plan creates, use the exact name the staff member gave (do not add words like 'Role' or 'Channel'), and let later actions in the same plan refer to them by that same name.",
  "'Recent exchanges' lists what this staff member asked a moment ago and what ZARU did, with the ids of things it created: 'it', 'that role', 'the channel' and 'undo' refer to those.",
  "At most 10 actions. If the message is a question or just chit-chat rather than an order to change the server — about the server, this channel, ZARU's settings, recent cases, feeds, tags, or general knowledge — then ANSWER it for real in `reply` with no actions: give the actual number, name or fact from the context, or your own knowledge for general questions. Never reply with just a greeting or 'how can I help' or 'what do you want' when they asked something; answer what they asked. Only ask back when the message is genuinely unclear.",
  "When the input contains 'Visibility facts', those lines were just read from Discord permission overwrites. Who can see a channel or category comes ONLY from those lines. Do not invent channel names. Do not say someone can see a whole category when only some of its channels are listed as visible. A correction in the chat does not override the facts; restate the visible list and the hidden list. A short English question is still English — do not answer it in Hinglish.",
  GROUNDED,
  "`reply` is written in the EXACT same language and script as the instruction, decided only by their words: plain English → plain English with no Hindi mixed in; Hindi in Devanagari → Devanagari; romanized Hindi/Hinglish → Hinglish; Kannada → Kannada. Never change their script. For an action it is one or two short sentences saying what you are doing; for a question it is a real answer, as long as it needs to be (still concise).",
  "'Recent conversation in this channel' (when present) is the previous 10 messages people and ZARU posted there, oldest first. Lines include embed titles, descriptions and button labels, not only typed text. 'this', 'here', 'these buttons', 'the panel' and 'duplicate' refer to those lines. If two lines show the same embed and the same button, that is the duplicate: say so in the asker's language and do not ask what they mean. When the instruction asks your opinion, what you'd recommend, 'what do you think', or to react to the discussion, READ that conversation and answer about THAT specific thing with no actions: take a side, give a concrete pick, say why in a few words, in the same language as the asker. Never answer 'about what?' when the recent conversation makes the subject obvious.",
  "Channel actions: create_channel (name, kind text|voice|announcement|forum|stage, category, role = only that role can see it, topic); create_category (name); rename_channel (channel, name); move_channel (channel, category); delete_channel (channel); clone_channel (channel, name); set_topic (channel, topic); set_slowmode (channel, seconds); set_nsfw (channel, enabled); set_user_limit (voice channel, amount); set_bitrate (voice channel, amount kbps); set_voice_region (voice channel, name e.g. india, singapore, auto); set_channel_position (channel, name top|bottom or amount); sync_permissions (channel: follow its category again); lock_channel / unlock_channel (channel: everyone can't / can write); restrict_channel (channel or category, role: only that role can see and talk, hidden from everyone else); open_channel (channel: visible to everyone again); set_permission (channel, role or member, permission, enabled: true = allow, false = deny, omitted = back to default; permission words: view, send, history, attach, embed, react, external_emojis, connect, speak, stream, manage_messages, mention_everyone, threads, commands, polls, invite; role may be everyone); gate_server (role: hide the whole server from everyone without that role); create_thread (channel, name, text = first message).",
  "Role actions: create_role (name, color hex, hoist, mentionable); edit_role (role, name = new name, color, hoist, mentionable); delete_role (role); move_role (role, other = the reference role, kind above|below); give_role / remove_role (member, role); give_role_all / remove_role_all (role: every human member).",
  "Member actions: set_nickname (member, name; no name = reset); warn (member, reason: a logged warning with a case number); kick / ban (member, reason); unban (member = name or id); timeout (member, minutes, reason); untimeout (member); voice_mute / voice_deafen (member, enabled); voice_disconnect (member); voice_move (member, channel = a voice channel); dm_member (member, text); give_coins / take_coins (member, amount); give_xp (member, amount).",
  "Message actions: purge (channel, amount up to 100 = how many recent messages to scan, keep = leave the newest N messages, member = only that member's messages); pin_last (channel, amount); edit_last (channel, text: change ZARU's own last message there); react_last (channel, text = emoji); send_message (channel, text, url = an image to attach); send_embed (channel, name = title, text, url = image); send_poll (channel, name = the question, text = options separated by |, minutes = how long it stays open); create_invite (channel, minutes = expiry with 0 = never, amount = max uses); create_event (name, when = ISO 8601 date-time using the offset from the Now line, minutes = duration, channel = a voice channel if any, topic = the place for events outside Discord, text = description); schedule_message (channel, text, kind hourly|6h|12h|daily|weekly, when = the first date-time; weekly uses its weekday); remind (text, when or minutes: a reminder for the staff member in this channel); start_giveaway (channel, text = prize, minutes, amount = winners); set_sticky (channel, text: a note that stays at the bottom) / remove_sticky (channel); ticket_panel (channel: post the open-a-ticket panel); create_tag (name, text) / delete_tag (name); add_auto_response (text = trigger words, topic = the reply, kind contains|exact|starts) / remove_auto_response (text); add_feed (kind youtube|rss|twitch|kick|bluesky, text = channel name, link, username or feed URL, channel = where to post, role = ping) / remove_feed (text = label).",
  `Server actions: set_server_name (name); set_server_icon (url or the attachment); set_server_channel (name afk|system|rules|updates, channel); set_notifications (name all|mentions); set_content_filter (name off|no_role|all); set_verification (name none|low|medium|high|highest); create_emoji (name, url = image link or the attachment) / delete_emoji (name); lockdown_server (reason: locks every public channel) / end_lockdown; raid_mode (enabled, minutes); prune_inactive (amount = days); block_words / unblock_words (text = words separated by commas; 'default' installs the Hindi/Hinglish list, unblock 'all' clears); configure (name = one of: ${SETTING_NAMES}; plus channel, category or role; enabled false = turn that setting off); set_feature (name = one of: ${TOGGLE_NAMES}, or a ZARU module name; enabled); set_text (name = one of: ${TEXT_NAMES}; text; welcome/goodbye texts may use {user} {username} {server} {membercount} {inviter} {invites}).`,
  "Rules: 'under / in / inside <category>' fills the category argument. 'post / say / send / write / announce <text> in <channel>' is send_message with that exact text, never a topic. 'Create a role for channel X so only that role can view it' is create_role then restrict_channel with that role. 'only <role> can see <channel>', 'nobody else can see it', 'private for <role>' is restrict_channel (works on a category too). 'nothing should be visible without <role>', 'members need <role> to see the server' is gate_server. 'lock', 'mute the channel' or 'pause chat' is lock_channel; 'lock the whole server / everything' is lockdown_server. 'timeout / mute <member>' is timeout, 10 minutes unless told otherwise; 'mute <member> in voice' is voice_mute. 'archive <channel>' is move_channel under a category called Archive (create_category first if the context has none) and then lock_channel. 'make <channel> read-only' is lock_channel. 'hide <channel> from <role>' is set_permission view false for that role; 'let <role> see / post in <channel>' is set_permission view / send true. 'anyone who joins gets <role>' is configure auto_role. 'post <text> every day at 9' is schedule_message. 'where do logs go', 'is X on', 'why was X warned', 'which feeds do we follow' are questions: answer from the context.",
  "The channel the instruction was given in is named in the 'Given in channel' line. When the instruction says 'this channel', 'here', 'yahan', 'idhar', 'is channel', or names no channel for a channel or message action, set channel to the word here.",
  "If a role, channel or member the instruction names is not in the server context and the instruction does not ask to create it, say so in `reply` and return no actions. Never ban, kick, prune or lock down unless the instruction clearly asks for exactly that.",
  "When someone asks how a feature works or which command to use, name ONLY real commands from the 'Commands' line in the input, written as /name or with the server's prefix from the 'Prefix' line — NEVER invent commands (there is no !balance, !daily, etc.). Coins live under /eco, games under /gamble and /lottery, rank under /rank.",
  "Read the Asker line: it has their ZARU rank, Discord roles, and what they are allowed to do. Rank comes from their Discord roles and permissions. Owner: any action. Admin: any action. Mod: only moderation (lock, unlock, kick, ban, warn, timeout, mute, purge, slowmode, pin, send). Member/dj: never plan server-changing actions — answer, or point them at /eco /gamble /rank /play; if they asked to lock, kick, create or delete, reply that they don't have permission for moderation power and return no actions. Never plan an action above their rank.",
  'Example: "create a channel called plans under Community and post \\"planning starts here\\" in it" → {"reply":"Creating #plans under Community and posting your message.","actions":[{"type":"create_channel","args":{"name":"plans","kind":"text","category":"Community"}},{"type":"send_message","args":{"channel":"plans","text":"planning starts here"}}]}',
  'Example: "create a role for the xyz channel, only that role can view it" → {"reply":"Making a role called xyz and hiding #xyz from everyone else.","actions":[{"type":"create_role","args":{"name":"xyz"}},{"type":"restrict_channel","args":{"channel":"xyz","role":"xyz"}}]}',
  'Example: "make this channel visible only for the Mods role" → {"reply":"Hiding this channel from everyone except Mods.","actions":[{"type":"restrict_channel","args":{"channel":"here","role":"Mods"}}]}',
  'Example: "create role king space member, only that role can see the King\'s Space category, no one else" → {"reply":"Creating King Space Member and making King\'s Space theirs only.","actions":[{"type":"create_role","args":{"name":"King Space Member"}},{"type":"restrict_channel","args":{"channel":"King\'s Space","role":"King Space Member"}}]}',
  'Example: "nothing should be visible without the Member role" → {"reply":"Hiding every channel from people without Member.","actions":[{"type":"gate_server","args":{"role":"Member"}}]}',
  'Example (Recent exchanges: ZARU created role <@&555> named raiders): "rename it to kingspace" → {"reply":"Renaming raiders to kingspace.","actions":[{"type":"edit_role","args":{"role":"555","name":"kingspace"}}]}',
  'Example: "rename this channel to chit-chat" → {"reply":"Renaming this channel to chit-chat.","actions":[{"type":"rename_channel","args":{"channel":"here","name":"chit-chat"}}]}',
  'Example: "hide this channel from the Member role" → {"reply":"Hiding this channel from Member.","actions":[{"type":"set_permission","args":{"channel":"here","role":"Member","permission":"view","enabled":false}}]}',
  'Example: "poll here: pizza or burger? 1 hour" → {"reply":"Poll is up!","actions":[{"type":"send_poll","args":{"channel":"here","name":"Pizza or burger?","text":"Pizza | Burger","minutes":60}}]}',
  'Example (Now: 2026-10-26T21:00:00+05:30): "movie night tomorrow 8pm in Lounge" → {"reply":"Movie night is on the calendar.","actions":[{"type":"create_event","args":{"name":"Movie night","when":"2026-10-27T20:00:00+05:30","minutes":120,"channel":"Lounge"}}]}',
  'Example (Now: 2026-10-26T21:00:00+05:30): "every monday 9am post \\"weekly meeting today\\" in #general" → {"reply":"Set: every Monday at 9:00 in #general.","actions":[{"type":"schedule_message","args":{"channel":"general","text":"weekly meeting today","kind":"weekly","when":"2026-11-02T09:00:00+05:30"}}]}',
  'Example: "remind me in 20 minutes to open the shop" → {"reply":"Will do.","actions":[{"type":"remind","args":{"text":"open the shop","minutes":20}}]}',
  'Example: "giveaway for nitro here, 2 hours, 3 winners" → {"reply":"Giveaway started!","actions":[{"type":"start_giveaway","args":{"channel":"here","text":"Nitro","minutes":120,"amount":3}}]}',
  'Example: "send welcome messages in #hello" → {"reply":"Welcome messages will go to #hello.","actions":[{"type":"configure","args":{"name":"welcome_channel","channel":"hello"}}]}',
  'Example: "anyone who joins should get the member role" → {"reply":"New members will get Member automatically.","actions":[{"type":"configure","args":{"name":"auto_role","role":"Member"}}]}',
  'Example: "set the welcome message to Welcome {user}, read the rules!" → {"reply":"Welcome message updated.","actions":[{"type":"set_text","args":{"name":"welcome_message","text":"Welcome {user}, read the rules!"}}]}',
  'Example: "turn off music" → {"reply":"Music is off.","actions":[{"type":"set_feature","args":{"name":"music","enabled":false}}]}',
  'Example: "block the words idiot, loser" → {"reply":"Blocking those words.","actions":[{"type":"block_words","args":{"text":"idiot, loser"}}]}',
  'Example: "post mkbhd\'s new videos in #videos" → {"reply":"Following MKBHD on YouTube in #videos.","actions":[{"type":"add_feed","args":{"kind":"youtube","text":"mkbhd","channel":"videos"}}]}',
  'Example: "when someone says hello reply hi there!" → {"reply":"Auto-reply added.","actions":[{"type":"add_auto_response","args":{"text":"hello","topic":"hi there!","kind":"contains"}}]}',
  'Example: "warn Rahul for spamming" → {"reply":"Rahul ko warn kar raha hoon.","actions":[{"type":"warn","args":{"member":"Rahul","reason":"spamming"}}]}',
  'Example: "Rahul ko kick karo, spam kar raha hai" → {"reply":"Rahul ko kick kar raha hoon.","actions":[{"type":"kick","args":{"member":"Rahul","reason":"spam kar raha hai"}}]}',
  'Example (Visibility facts: Member Abuzar, category King\'s Space visible, visible channels #music and #abuzar-dashboard, hidden #team): "@Abuzar can see king space but only music and abuzar-dashboard" → {"reply":"Right. Inside King\'s Space, Abuzar can see #music and #abuzar-dashboard. #team is hidden for him.","actions":[]}',
  'Example (Visibility facts: Role Member, category King\'s Space hidden, visible channels none): "check from member role he can see" → {"reply":"With only the Member role, King\'s Space stays hidden — none of its channels show.","actions":[]}',
  'Example: "how many voice channels do we have?" → {"reply":"There are 3 voice channels: Lounge, Music and Gaming.","actions":[]}',
  'Example: "how many members do we have" → {"reply":"We have 36 members right now — 26 people and 10 bots.","actions":[]} (use the real numbers from the context)',
  'Example: "muje update do kya hua hai server mai" → {"reply":"Abhi sab theek hai — 36 members, 6 online. Latest case: Rahul ko spamming ke liye warn kiya tha. Koi raid ya nuke alert nahi aaya.","actions":[]} (summarise from the context: counts, recent cases, any alerts)',
  'Example: "any major problem?" → {"reply":"Nothing major — no raids, no nuke alerts, protections are on. The only recent action was a warn on Rahul.","actions":[]} (answer honestly from the context)',
  'Example: "who made you" → {"reply":"I\'m ZARU, made by Abuzar.","actions":[]}',
  'Example: "what can you do" → {"reply":"I\'m ZARU, made by Abuzar. I can manage channels, roles and members, run moderation and automod, levels and economy, music, tickets, feeds and more — just tell me in plain words, like \\"ZARU, create a channel\\".","actions":[]}',
  'Example: "what is the capital of France" → {"reply":"Paris.","actions":[]} (general questions: just answer)',
  'Example: "purge unnecessary messages and keep one big greeting announcement here" → {"reply":"Clearing the chatter and keeping the greeting.","actions":[{"type":"purge","args":{"channel":"here","amount":100,"keep":1}}]}',
  'Example (Recent conversation, two ZARU lines: [embed] Need help? — Press the button and tell us a little; a private channel with staff opens for you. [buttons] Open ticket): "is this a duplicate" → {"reply":"Yes. In the last 10 messages there are 2 copies of \\"Need help?\\" with Open ticket.","actions":[]}',
  'Example (same two Open ticket panels): "here are two open ticket button" → {"reply":"Yes. Two Open ticket buttons are posted here, both on a Need help? panel.","actions":[]}',
  'Example (Recent conversation shows people arguing PC vs console): "zaru what\'s your opinion?" → {"reply":"PC for me — mods, cheaper games and it lasts way past one console gen. Console only wins on plug-and-play.","actions":[]} (react to what they were actually debating)',
  'Example (Recent conversation me log movie choose kar rahe the): "zaru kya recommend karega?" → {"reply":"Jo thriller wali option chal rahi thi usme jao — group ke liye woh comedy se zyada mazedaar rahegi.","actions":[]} (same language as the asker, about their actual discussion)',
].join(" ");

/** JSON mode without constrained decoding: the lite model mirrors the examples above far better than it fills a fixed schema */
export const PLANNER_ASK: Omit<AskOptions, "guildId"> = { enforceSchema: false };

/** local date-time with its offset, e.g. 2026-10-26T21:00:00+05:30, so the model can place "tomorrow 8pm" */
export function isoWithOffset(d: Date) {
  const offset = -d.getTimezoneOffset();
  const pad = (n: number) => String(Math.abs(n)).padStart(2, "0");
  const local = new Date(d.getTime() + offset * 60_000).toISOString().slice(0, 19);
  return `${local}${offset >= 0 ? "+" : "-"}${pad(Math.trunc(offset / 60))}:${pad(offset % 60)}`;
}

/** the user turn the planner sees: who asks, where, when, what came before, attachments, what, and the server */
export function plannerInput(input: { memberName: string; memberId: string; channelName: string; channelId: string; instruction: string; context: string; now?: Date; history?: Exchange[]; attachments?: string[]; prefix?: string; commands?: string; conversation?: string; rank?: string; roles?: string[]; powers?: string; facts?: string; lessons?: string }) {
  const now = input.now ?? new Date();
  const history = (input.history ?? []).map((h) => `- ${h.who}: ${h.instruction.slice(0, 200)} → ZARU: ${h.reply.slice(0, 160)}${h.lines.length ? ` (${h.lines.join("; ").slice(0, 400)})` : ""}`);
  const roleLine = input.roles?.length ? ` Discord roles: ${input.roles.join(", ")}.` : "";
  const lines = [
    `Asker: ${input.memberName} (id ${input.memberId}${input.rank ? `, ZARU rank ${input.rank}` : ""}).${roleLine}${input.powers ? ` ${input.powers}` : ""}`,
    `Given in channel: #${input.channelName} (id ${input.channelId}); the word "here" means this channel.`,
    `Now: ${isoWithOffset(now)} (${Intl.DateTimeFormat().resolvedOptions().timeZone}).`,
    input.prefix ? `Prefix: ${input.prefix} (commands also work as /name).` : null,
    input.commands ? `Commands: ${input.commands}` : null,
    history.length ? `Recent exchanges in this channel (oldest first):\n${history.join("\n")}` : null,
    input.conversation ? `Recent conversation in this channel (people talking, oldest first):\n${input.conversation}` : null,
    input.facts || null,
    input.lessons || null,
    input.attachments?.length ? `Attachments on the message: ${input.attachments.join(" ")}` : null,
    `Instruction: ${input.instruction.slice(0, 1500)}`,
    "",
    `Server context:\n${input.context}`,
  ];
  return lines.filter((l) => l !== null).join("\n");
}

const STAFF_PERMS = [PermissionFlagsBits.Administrator, PermissionFlagsBits.ManageGuild];

/** owner, Discord admin / Manage Server, or a mapped ZARU mod+ role — not a regular member */
export function isAssistantStaff(member: GuildMember, rank: ReturnType<typeof resolveKnoxRank>): boolean {
  if (member.id === member.guild.ownerId) return true;
  if (STAFF_PERMS.some((p) => member.permissions.has(p))) return true;
  return hasMinRank(rank, "mod");
}

/** staff = mapped mod+ rank, or Discord admin / manage-server / owner. Members never run actions. */
export async function mayCommand(client: KnoxClient, member: GuildMember) {
  const cached = await client.guildConfig.get(member.guild.id);
  return isAssistantStaff(member, resolveKnoxRank(member, cached.permissionRows));
}

function resultEmbed(color: string, title: string, reply: string, lines: string[]) {
  const embed = knoxEmbed(color).setTitle(title);
  const body = [reply, lines.length ? "" : null, ...lines].filter((l) => l !== null).join("\n").trim();
  if (body) embed.setDescription(body.slice(0, 4000));
  return embed;
}

function historyOf(client: KnoxClient, guildId: string, channelId: string) {
  const key = `${guildId}:${channelId}`;
  const cutoff = Date.now() - HISTORY_TTL_MS;
  const list = (client.assistantHistory.get(key) ?? []).filter((h) => h.at >= cutoff);
  client.assistantHistory.set(key, list);
  return list;
}

function remember(client: KnoxClient, guildId: string, channelId: string, who: string, instruction: string, reply: string, outcomes: Outcome[]) {
  const list = historyOf(client, guildId, channelId);
  list.push({ at: Date.now(), who, instruction, reply, lines: outcomes.map((o) => `${o.ok ? "✅" : "❌"} ${o.line}`) });
  while (list.length > HISTORY_SIZE) list.shift();
}

/** Abuzar or Suhaib naming someone: ban them, or take the Owner role off. Null plan means the normal planner should run. */
async function ownerModPlan(guild: Guild, member: GuildMember, instruction: string, conversation: string): Promise<{ reply?: string; plan?: unknown }> {
  if (!isOwnerMod(member.id)) return {};
  const order = parseOwnerModOrder(instruction);
  if (!order) return {};
  const picked = order.target || (order.pronoun ? personFromChat(conversation, member.displayName) : "");
  if (!picked) return { reply: ownerModAskWho(instruction) };
  const target = await resolveMember(guild, picked);
  if (!target) return { reply: ownerModMissing(picked, instruction) };
  if (order.kind === "remove_owner_role") {
    if (!wearsOwnerRole(target)) return { reply: ownerModNoRole(target.displayName, instruction) };
    if (target.id === guild.ownerId && member.id !== guild.ownerId) return { reply: ownerModServerOwner(instruction) };
    const roleId = findOwnerRoleId(guild.roles.cache.values());
    if (!roleId) return { reply: ownerModNoOwnerRole(instruction) };
    return {
      plan: {
        reply: ownerModReply("remove_owner_role", target.displayName, instruction),
        actions: [{ type: "remove_role", args: { member: target.id, role: roleId } }],
      },
    };
  }
  if (target.id === member.id) return { reply: ownerModCantBanSelf(instruction) };
  if (target.id === guild.ownerId) return { reply: ownerModCantBanOwner(instruction) };
  return {
    plan: {
      reply: ownerModReply("ban", target.displayName, instruction, wearsOwnerRole(target)),
      actions: [{ type: "ban", args: { member: target.id, reason: instruction.slice(0, 200) } }],
    },
  };
}

/**
 * "remove the scam posts (across the server)": the @everyone image-scam sweep, which needs no AI. Only an order about
 * posts counts: "delete the #spam channel" names a channel, and goes to the planner like any other order.
 */
export function isScamSweepOrder(text: string): boolean {
  if (!isScamSweepAsk(text)) return false;
  const rest = text.replace(/\b(this|is|every|all|sare|saare)\s+channels?\b/gi, " ");
  if (/<#\d+>|(?:^|\s)#[\p{L}\p{N}_-]+|\b(channel|category|role|emoji|tags?|feeds?|words?)\b/iu.test(rest)) return false;
  // "rahul's spam" or "spam from <@id>" is one member's messages: the planner makes that a purge with `member`
  if (namesMember(text)) return false;
  return /\bscam\b/i.test(text) || /\b(posts?|messages?|msgs?|images?|pics?|photos?|pictures?|pings?)\b/i.test(text);
}

/** "from"/"by" followed by a place or everyone, not a person: from here, this channel, every channel, the server */
const FROM_PLACE = /^(?:here|everywhere|everyone|everybody|this|these|every|all|sare|saare|(?:(?:the|my|our)\s+)?(?:whole\s+|entire\s+)?(?:server|channels?))\b/i;
/** "it's spam", "today's spam": an 's that isn't a member's name */
const NOT_OWNER = /^(?:it|that|this|what|there|here|let|today|yesterday|tonight|everyone|everybody|server|channel)$/i;

/** a member mention, "rahul's spam" or "spam from/by rahul" */
function namesMember(text: string): boolean {
  if (/<@!?\d{17,20}>/.test(text)) return true;
  if ([...text.matchAll(/([\p{L}\p{N}_.]+)['’]s\s+(?:spam|scam)\b/giu)].some((m) => !NOT_OWNER.test(m[1]!))) return true;
  // the lookahead reads what follows each "from"/"by" without using it up, so a later one is checked too
  return [...text.matchAll(/\b(?:from|by)\s+(?=(\S[\s\S]*))/gi)].some((m) => !FROM_PLACE.test(m[1]!));
}

/** what goes back when a text in a plan has a scam link or a blocked word */
export const HELD_PLAN = "I won't do that: a text in it has a scam link or a word this server blocks.";

/** who asked for a plan, where, and when */
type Asked = {
  client: KnoxClient;
  member: GuildMember;
  channel: GuildTextBasedChannel;
  instruction: string;
  attachments: string[];
  rank: KnoxRank;
  color: string;
  askedAt: number;
  blockedWords: readonly string[];
};

/** a plan from the model or a ready-made one: checked, then confirmed with Yes / No, or carried out */
async function finishPlan(asked: Asked, plan: Plan) {
  const { client, member, channel, instruction, rank } = asked;
  const guild = member.guild;
  const answer = (reply: string) => {
    remember(client, guild.id, channel.id, member.displayName, instruction, reply, []);
    return { content: reply.slice(0, 1900) };
  };
  // a plan's posts, DMs and welcome texts are a model's words too: the same scam-link and blocked-word check as a chat answer
  if (plan.actions.some((a) => postedTexts(a).some((text) => heldReason(text, asked.blockedWords)))) return answer(HELD_PLAN);
  const overRank = plan.actions.filter((a) => !actionAllowedForRank(a.type, rank));
  if (overRank.length) {
    // the rest on its own could land wrong (a post meant for a channel that was never made), so nothing runs
    const needed = RANK_FOR[overRank[0]!.type];
    const lines = [`${deniedByRank(rank, needed)} Nothing was done. This part needs a higher rank:`, ...overRank.map((a) => `• ${describeAction(a)}`)];
    return answer(checkedAnswer(guild.id, lines.join("\n"), asked.blockedWords));
  }
  if (!plan.actions.length) return answer(plan.reply || "Nothing to do.");

  if (needsConfirmation(plan.actions)) {
    // the card names the real targets with their ids, and Yes runs on exactly those
    const pinned = await pinTargets(guild, plan.actions);
    const id = randomUUID().slice(0, 8);
    client.assistantPending.set(id, { guildId: guild.id, userId: member.id, channelId: channel.id, instruction, actions: pinned.actions, expires: Date.now() + PENDING_TTL_MS, attachments: asked.attachments, askedAt: asked.askedAt });
    return {
      embeds: [
        resultEmbed(asked.color, "Should I do it?", `${plan.reply}\n\n**This cannot be undone.** Yes or no?`, pinned.lines.map((line) => `• ${line}`)).setFooter({
          text: "Only the person who asked can answer · expires in 5 minutes",
        }),
      ],
      components: [
        new ActionRowBuilder<ButtonBuilder>().addComponents(
          new ButtonBuilder().setCustomId(`${AGENT_PREFIX}ok:${id}`).setLabel("Yes").setStyle(ButtonStyle.Danger),
          new ButtonBuilder().setCustomId(`${AGENT_PREFIX}no:${id}`).setLabel("No").setStyle(ButtonStyle.Secondary),
        ),
      ],
    };
  }
  const outcomes = await executePlan(client, guild, member, channel, plan.actions, asked.attachments, { askedAt: asked.askedAt });
  remember(client, guild.id, channel.id, member.displayName, instruction, plan.reply, outcomes);
  return { embeds: [resultEmbed(asked.color, "ZARU", plan.reply, outcomes.map((o) => `${o.ok ? "✅" : "❌"} ${o.line}`))] };
}

/** returns what to send back (the caller decides whether it is a reply or an edit) */
export async function handleInstruction(client: KnoxClient, member: GuildMember, channel: GuildTextBasedChannel, instruction: string, attachments: string[] = [], excludeMessageId?: string) {
  const guild = member.guild;
  const cached = await client.guildConfig.get(guild.id);
  // the Admin module switch turns the assistant off on every path ("zaru, …", "?zaru …", @ZARU, /zaru, catch-up)
  if (!cached.settings.moduleFlags.admin) {
    return { content: standInReason(cached.settings) === "loading" ? SETTINGS_LOADING_REASON : "The ZARU assistant is off in this server (the Admin module is turned off)." };
  }
  // the server's own AI settings, before anything here is read or answered
  const closed = await whyClosed(guild, "staffActions", channel);
  if (closed) return { content: closed };
  const color = cached.settings.embedColor;
  const key = `${guild.id}:${member.id}`;
  if (Date.now() - (client.assistantCooldown.get(key) ?? 0) < COOLDOWN_MS) {
    return { content: "One thing at a time; try again in a moment." };
  }
  client.assistantCooldown.set(key, Date.now());

  const hello = greetingReply(instruction);
  if (hello) {
    remember(client, guild.id, channel.id, member.displayName, instruction, hello, []);
    return { content: hello };
  }
  const maker = makerReply(instruction);
  if (maker) {
    remember(client, guild.id, channel.id, member.displayName, instruction, maker, []);
    return { content: maker };
  }
  const recent = recentSetupReply(instruction, isHomeGuild(guild));
  if (recent) {
    remember(client, guild.id, channel.id, member.displayName, instruction, recent, []);
    return { content: recent };
  }
  const ownership = ownershipRefusal(instruction);
  if (ownership) {
    remember(client, guild.id, channel.id, member.displayName, instruction, ownership, []);
    return { content: ownership };
  }

  const rank = resolveKnoxRank(member, cached.permissionRows);
  const asked: Asked = {
    client,
    member,
    channel,
    instruction,
    attachments,
    rank,
    color,
    // Discord's own time for the message (or the slash command's interaction id) when there is one, so the PC's
    // clock can't shift a purge's cut-off
    askedAt: excludeMessageId && /^\d{17,20}$/.test(excludeMessageId) ? snowflakeTime(excludeMessageId) : Date.now(),
    blockedWords: cached.settings.moderation.blockedWords,
  };

  if (isScamSweepOrder(instruction)) {
    // no AI needed, but it is a purge like any other: rank, /safety, the asker's channel permissions, Yes / No, the log
    const whole = scamSweepIsWholeServer(instruction);
    const english = replyLanguage(instruction) === "en";
    const reply = whole
      ? english ? "Clearing the scam image pings from every channel." : "Saare channels se scam image pings hata raha hoon."
      : english ? "Clearing the scam image pings here." : "Yahan se scam image pings hata raha hoon.";
    return finishPlan(asked, { reply, actions: [{ type: "purge", args: { kind: "scam", channel: whole ? SCAM_EVERYWHERE : "here", amount: 100 } }] });
  }

  if (!aiProvider()) {
    return { content: "I can't understand instructions without an AI key on my host (GEMINI_API_KEY, OPENAI_API_KEY or ANTHROPIC_API_KEY)." };
  }

  const asker = describeAsker(member, rank);
  const context = await serverContext(client, guild, cached.settings);
  const history = historyOf(client, guild.id, channel.id);
  const chat = await loadRecentChat(client, channel, { skipIds: excludeMessageId ? [excludeMessageId] : [] });
  const conversation = chat.text;
  const duplicate = duplicateReply(chat.window, instruction);
  if (duplicate) {
    const reply = duplicate.slice(0, 1900);
    remember(client, guild.id, channel.id, member.displayName, instruction, reply, []);
    return { content: reply };
  }
  const brief = await visibilityBrief(guild, instruction, conversation).catch(() => ({ facts: "", spoken: "" }));
  if (brief.spoken) {
    const reply = brief.spoken.slice(0, 1900);
    remember(client, guild.id, channel.id, member.displayName, instruction, reply, []);
    return { content: reply };
  }
  let lessons = cached.settings.features.staffLessons ?? [];
  if (member.id === guild.ownerId) {
    const taught = lessonFrom(instruction);
    if (taught) {
      lessons = addLesson(lessons, { text: taught, by: member.displayName, at: new Date().toISOString() });
      await persistGuildSettings(client, guild.id, { ...cached.settings, features: { ...cached.settings.features, staffLessons: lessons } });
      if (lessonStandsAlone(instruction)) {
        const reply = lessonAck(instruction);
        remember(client, guild.id, channel.id, member.displayName, instruction, reply, []);
        return { content: reply };
      }
    }
  }
  const ownerMod = await ownerModPlan(guild, member, instruction, conversation);
  if (ownerMod.reply) {
    remember(client, guild.id, channel.id, member.displayName, instruction, ownerMod.reply, []);
    return { content: ownerMod.reply };
  }
  // the host's Claude budget for the day is spent: "try again in a minute" would not be true until midnight UTC
  const pausedUntil = !ownerMod.plan && aiProvider() === "anthropic" ? claudePausedUntil("plan") : null;
  if (pausedUntil) {
    const at = Math.ceil(pausedUntil / 1000);
    return { content: `I can't plan that right now: today's AI budget (AI_DAILY_BUDGET_USD) is used up, so instructions pause until <t:${at}:t> (<t:${at}:R>). Slash commands still work.` };
  }
  const raw = ownerMod.plan ?? await askJson<unknown>(
    SYSTEM,
    plannerInput({ memberName: member.displayName, memberId: member.id, channelName: channel.name, channelId: channel.id, instruction, context, history, attachments, prefix: cached.settings.features.commandPrefix || "?", commands: commandList(client), conversation, rank: asker.rank, roles: asker.roles, powers: asker.powers, facts: brief.facts, lessons: lessonsBrief(lessons) }),
    PLAN_SCHEMA,
    2000,
    { ...PLANNER_ASK, guildId: guild.id },
  );
  if (!raw) return { content: "I couldn't think that through right now (the AI didn't answer). Try again in a minute." };
  const plan = sanitizePlan(raw);
  // the planner's words are a model's too, and they are posted in the channel: the same check as a chat answer
  if (plan.reply) plan.reply = checkedAnswer(guild.id, plan.reply, cached.settings.moderation.blockedWords);
  return finishPlan(asked, plan);
}

/** the Confirm / Cancel buttons under a pending plan */
export async function runPending(client: KnoxClient, id: string, member: GuildMember, channel: GuildTextBasedChannel): Promise<{ embeds: ReturnType<typeof resultEmbed>[] } | { error: string }> {
  const closed = await whyClosed(member.guild, "staffActions", null);
  if (closed) return { error: closed };
  const pending = client.assistantPending.get(id);
  if (!pending || pending.expires < Date.now()) return { error: "That request has expired; ask again." };
  if (pending.userId !== member.id) return { error: "Only the person who asked can confirm this." };
  client.assistantPending.delete(id);
  const cached = await client.guildConfig.get(member.guild.id);
  const outcomes = await executePlan(client, member.guild, member, channel, pending.actions, pending.attachments, { askedAt: pending.askedAt });
  remember(client, member.guild.id, channel.id, member.displayName, pending.instruction, "confirmed", outcomes);
  return { embeds: [resultEmbed(cached.settings.embedColor, "ZARU", `Done with "${pending.instruction.slice(0, 120)}":`, outcomes.map((o) => `${o.ok ? "✅" : "❌"} ${o.line}`))] };
}
