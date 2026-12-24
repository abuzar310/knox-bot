// /kb channel and /kb settings (knowledge.md §3.1): where ZARU answers by itself, who is pinged when it can't, and where
// staff hear of it. Every change is checked against the rights of the admin who makes it and leaves one line in the log.
import { ChannelType, PermissionFlagsBits, type Guild, type GuildBasedChannel, type GuildMember, type GuildTextBasedChannel, type PermissionResolvable, type Role } from "discord.js";
import { KB_LIMITS, STARTER_TOPICS, type GuildSettings, type KbHelpChannel, type KbSettings } from "@knox/config";
import type { KnoxClient } from "../../../client.js";
import { logLine } from "../../../modules/moderation/lib/modlog.js";
import type { PermissionRoleRow } from "../../../types.js";
import { modelFor } from "../../claude.js";
import { agentEnabledFor } from "../flags.js";
import { missingPermsLine, nonStaffCanView } from "../gate.js";
import { aiStaysOut } from "../reach.js";
import { canRead } from "../resolve.js";
import { kbRuntime } from "./runtime.js";

export type HelpMode = KbHelpChannel["mode"] | "off";
type PermName = keyof typeof PermissionFlagsBits;

export const may = (member: GuildMember | null, channel: GuildBasedChannel, perm: PermissionResolvable): boolean => !!member && !!channel.permissionsFor(member)?.has(perm);

/** could ping this role by hand in that channel */
export const canPing = (member: GuildMember | null, role: Role, channel: GuildBasedChannel): boolean =>
  role.mentionable || member?.id === member?.guild.ownerId || may(member, channel, PermissionFlagsBits.MentionEveryone);

function missingIn(channel: GuildBasedChannel): PermName[] {
  const needs: PermName[] = ["ViewChannel", channel.type === ChannelType.GuildForum ? "SendMessagesInThreads" : "SendMessages", "EmbedLinks", "ReadMessageHistory"];
  return needs.filter((perm) => !may(channel.guild.members.me, channel, PermissionFlagsBits[perm]));
}

/** channels that have another job already */
function busyWith({ features, logChannelId, moduleFlags }: GuildSettings, kb: KbSettings, id: string): string | null {
  if (id === features.aiChatChannelId) return "ZARU answers everything there already: it's the AI chat channel";
  if (moduleFlags.music && id === features.musicChannelId) return "it's the music channel";
  if (id === kb.staffChannelId || [logChannelId, features.ticketLogChannelId, features.moneyLogChannelId, features.modmailChannelId].includes(id)) return "it's a channel for staff";
  return null;
}

/** why this can't be a help channel, or null */
async function blockOf(client: KnoxClient, member: GuildMember, channel: GuildBasedChannel, kb: KbSettings): Promise<string | null> {
  if (channel.type !== ChannelType.GuildText && channel.type !== ChannelType.GuildForum) return "A help channel is a text channel or a forum.";
  const { settings } = await client.guildConfig.get(member.guild.id);
  const other = busyWith(settings, kb, channel.id);
  if (other) return `<#${channel.id}> can't be a help channel: ${other}.`;
  // what ZARU lacks first: without it nobody but an admin can tell why the next check fails
  const missing = missingIn(channel);
  if (missing.length) return missingPermsLine("bot", missing, channel);
  if (!(await canRead(member, channel))) return "You can't open that channel yourself.";
  if (await aiStaysOut(channel)) return `<#${channel.id}> is AI-free, so ZARU doesn't read it.`;
  return null;
}

const changing = new Map<string, Promise<unknown>>();
/** one change after another in a server, each made to what stands there then: two at once would undo each other */
export function updateSettings(guildId: string, by: string, change: (now: KbSettings) => KbSettings | null): Promise<void> {
  const { settings } = kbRuntime()!.store;
  const mine = (changing.get(guildId) ?? Promise.resolve()).then(async () => {
    const next = change(await settings.get(guildId));
    if (next) await settings.save(guildId, next, by);
  });
  const done = mine.catch(() => undefined).then(() => void (changing.get(guildId) === done && changing.delete(guildId)));
  changing.set(guildId, done);
  return mine;
}

async function changed(client: KnoxClient, member: GuildMember, change: (now: KbSettings) => KbSettings, line: string): Promise<void> {
  const { guild } = member;
  await updateSettings(guild.id, member.id, change);
  await logLine(guild, (await client.guildConfig.get(guild.id)).settings, "Help desk", `${line}, by <@${member.id}>`);
}

/** what else to know about a channel that was just switched on */
async function notesFor(guild: Guild, channel: GuildBasedChannel, kb: KbSettings, mode: KbHelpChannel["mode"]): Promise<string[]> {
  const role = kb.helperRoleId ? guild.roles.cache.get(kb.helperRoleId) : undefined;
  const { total } = await kbRuntime()!.store.list(guild.id, { words: [], page: 1, perPage: 1 });
  const model = modelFor("answer");
  return [
    total === 0 && "Nothing is saved yet, so there is nothing to answer with. Start with `/kb add`.",
    role && !canPing(guild.members.me, role, channel) && `I can't ping <@&${role.id}> there.`,
    !agentEnabledFor("answer") && "ZARU's AI only works for staff right now (`AI_AGENT=staff`), so help channels wait until it is on for members too.",
    mode === "answer" && !/haiku/i.test(model) && `Each question is read by \`${model}\`. \`CLAUDE_ANSWER_MODEL=claude-haiku-5-5\` in ZARU's settings file makes that much cheaper.`,
  ].filter((note): note is string => !!note);
}

/** switches a help channel on, over or off; what to tell the admin */
export async function setHelpChannel(client: KnoxClient, member: GuildMember, channel: GuildBasedChannel, mode: HelpMode): Promise<{ ok: boolean; line: string }> {
  const { store } = kbRuntime()!;
  const kb = await store.settings.get(member.guild.id);
  const now = kb.helpChannels.find((one) => one.id === channel.id);
  const others = (all: KbSettings) => all.helpChannels.filter((one) => one.id !== channel.id);
  const no = (line: string) => ({ ok: false, line });
  const was = now ? ` (it was: ${now.mode})` : "";
  if (mode === "off") {
    if (!now) return no(`<#${channel.id}> isn't a help channel.`);
    await changed(client, member, (all) => ({ ...all, helpChannels: others(all) }), `<#${channel.id}> is no help channel any more${was}`);
    return { ok: true, line: `<#${channel.id}> is an ordinary channel again.` };
  }
  const block = await blockOf(client, member, channel, kb);
  if (block) return no(block);
  if (now?.mode === mode) return no(mode === "answer" ? `I already answer questions in <#${channel.id}>.` : `I'm already watching <#${channel.id}>.`);
  if (!now && others(kb).length >= KB_LIMITS.helpChannels) return no(`There can be at most ${KB_LIMITS.helpChannels} help channels.`);
  const role = kb.helperRoleId ? member.guild.roles.cache.get(kb.helperRoleId) : undefined;
  if (mode === "answer" && role && !canPing(member, role, channel)) return no(`I would ping <@&${role.id}> there, and you can't do that yourself. Ask an admin who can, or take the role away with \`/kb settings clear\`.`);
  const next: KbHelpChannel = { id: channel.id, mode, since: new Date().toISOString(), askedAt: null };
  await changed(client, member, (all) => ({ ...all, helpChannels: [...others(all), next] }), mode === "answer" ? `ZARU answers questions in <#${channel.id}> now${was}` : `ZARU watches <#${channel.id}> now and posts nothing there${was}`);
  const line =
    mode === "answer"
      ? `I answer questions in <#${channel.id}> now, when a saved answer fits.`
      : `I'm watching <#${channel.id}> now and post nothing there. In a week I tell staff what I would have answered; \`/kb report\` shows it any time.`;
  return { ok: true, line: [line, ...(await notesFor(member.guild, channel, kb, mode))].join("\n") };
}

export type SettingsChange = { helperRole?: Role | null; staffChannel?: GuildBasedChannel | null; topics?: boolean };

/** saves all of it or nothing; what to tell the admin */
export async function changeSettings(client: KnoxClient, member: GuildMember, { helperRole, staffChannel, topics }: SettingsChange): Promise<string> {
  const { guild } = member;
  const kb = await kbRuntime()!.store.settings.get(guild.id);
  const next: Partial<KbSettings> = {};
  const lines: string[] = [];
  if (helperRole) {
    if (helperRole.id === guild.id || helperRole.managed) return "Pick a role that people are given: not @everyone, and not one that Discord or a bot manages.";
    for (const { id } of kb.helpChannels) {
      const channel = guild.channels.cache.get(id);
      if (!channel) continue;
      if (!canPing(member, helperRole, channel)) return `You can't ping <@&${helperRole.id}> in <#${id}> yourself, so I won't either.`;
      if (!canPing(guild.members.me, helperRole, channel)) return `I can't ping <@&${helperRole.id}> in <#${id}>. Allow everyone to mention that role, or give me **Mention @everyone, @here, and All Roles** there.`;
    }
    next.helperRoleId = helperRole.id;
    lines.push(`<@&${helperRole.id}> is pinged when I have no answer, at most once in 10 minutes per channel`);
  } else if (helperRole === null && kb.helperRoleId) {
    next.helperRoleId = null;
    lines.push("No role is pinged any more");
  }
  if (staffChannel) {
    const { settings, permissionRows } = await client.guildConfig.get(guild.id);
    const missing = staffChannel.type === ChannelType.GuildText ? missingIn(staffChannel) : [];
    if (staffChannel.type !== ChannelType.GuildText) return "The staff channel has to be a text channel.";
    if (missing.length) return missingPermsLine("bot", missing, staffChannel);
    if (!(await canRead(member, staffChannel))) return "You can't open that channel yourself.";
    if (nonStaffCanView(staffChannel, permissionRows)) return `Members can read <#${staffChannel.id}>. Pick a channel that only staff can open.`;
    if (kb.helpChannels.some((one) => one.id === staffChannel.id) || staffChannel.id === settings.features.aiChatChannelId) return `<#${staffChannel.id}> has another job already.`;
    next.staffChannelId = staffChannel.id;
    lines.push(`Messages about the help desk go to <#${staffChannel.id}>`);
  } else if (staffChannel === null && kb.staffChannelId) {
    next.staffChannelId = null;
    lines.push("Messages about the help desk go to the log channel again");
  }
  if (topics !== undefined && topics !== kb.starterTopics) {
    next.starterTopics = topics;
    lines.push(topics ? `${TOPIC_NAMES} always go to staff` : `${TOPIC_NAMES} are handled like any other question`);
  }
  if (!lines.length) return "Nothing changed.";
  await changed(client, member, (all) => ({ ...all, ...next }), lines.join(". "));
  return lines.map((line) => `${line}.`).join("\n");
}

const TOPIC_NAMES = STARTER_TOPICS.map(({ name }, i) => (i ? name.toLowerCase() : name)).join(", ").replace(/, ([^,]*)$/, " and $1");

/** where staff hear of the help desk: the channel that was picked, else the log channel; null when members can read both */
export function staffChannelOf(guild: Guild, kb: KbSettings, settings: GuildSettings, rows: PermissionRoleRow[]): GuildTextBasedChannel | null {
  for (const id of [kb.staffChannelId, settings.logChannelId]) {
    const channel = id ? guild.channels.cache.get(id) : undefined;
    if (channel?.isTextBased() && !channel.isThread() && !nonStaffCanView(channel, rows) && !missingIn(channel).length) return channel;
  }
  return null;
}

/** everything that is set, and what of it doesn't work right now */
export async function settingsText(client: KnoxClient, member: GuildMember): Promise<string> {
  const { guild } = member;
  const kb = await kbRuntime()!.store.settings.get(guild.id);
  const { settings, permissionRows } = await client.guildConfig.get(guild.id);
  const lines: string[] = [];
  for (const { id, mode } of kb.helpChannels) {
    const channel = guild.channels.cache.get(id);
    const block = channel ? await blockOf(client, member, channel, kb) : "It's gone.";
    lines.push(`<#${id}>: ${mode === "answer" ? "I answer questions" : "I only watch"}${block ? `\n-# ⚠️ ${block}` : ""}`);
  }
  if (!lines.length) lines.push("No help channel yet. Start with `/kb channel`.");
  const role = kb.helperRoleId ? guild.roles.cache.get(kb.helperRoleId) : undefined;
  const mute = role && kb.helpChannels.filter(({ id }) => guild.channels.cache.has(id) && !canPing(guild.members.me, role, guild.channels.cache.get(id)!));
  lines.push(`**Pinged when I have no answer:** ${role ? `<@&${role.id}>` : kb.helperRoleId ? "a role that is gone" : "nobody"}`);
  if (mute?.length) lines.push(`-# ⚠️ I can't ping it in ${mute.map(({ id }) => `<#${id}>`).join(", ")}.`);
  const staff = staffChannelOf(guild, kb, settings, permissionRows);
  lines.push(`**Staff hear about it in:** ${staff ? `<#${staff.id}>` : "nowhere"}`);
  if (!staff) lines.push("-# ⚠️ Pick a channel that members can't read: `/kb settings staff_channel`.");
  lines.push(`**Always for staff:** ${kb.starterTopics ? TOPIC_NAMES : "nothing"}`);
  if (!settings.moduleFlags.community) lines.push("-# ⚠️ The Community module is off, so all of this rests.");
  return lines.join("\n");
}

/** a help channel that is gone, with the questions that were asked there */
export async function placeGone(guildId: string, channelId: string): Promise<void> {
  const { store } = kbRuntime()!;
  await store.channelsGone(guildId, [channelId]);
  await updateSettings(guildId, "0", (now) => {
    const helpChannels = now.helpChannels.filter((one) => one.id !== channelId);
    return helpChannels.length < now.helpChannels.length ? { ...now, helpChannels } : null;
  });
}
