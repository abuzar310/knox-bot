// Channel tools (design.md §2.4): create, edit one setting, delete (after a snapshot) and clone.
import { ChannelType, OverwriteType, type GuildBasedChannel, type NonThreadGuildBasedChannel } from "discord.js";
import { z } from "zod";
import { hasMinRank } from "@knox/shared";
import type { Action } from "../../../assistant/actions.js";
import { formatDuration, parseDuration } from "../../../../modules/moderation/lib/duration.js";
import { auditReason } from "../../audit.js";
import { ToolRefusal } from "../../errors.js";
import { checkPostText, commandFamily, requireChannelPerms } from "../../gate.js";
import { permissionKeysOf } from "../../perm-words.js";
import { stepEffect } from "../../policy.js";
import { lowerEnum, p, toolSchema } from "../../registry.js";
import { channelKind, pendingTarget, resolveChannel, targetOf } from "../../resolve.js";
import { bringBackPlan } from "../../recovery/shapes.js";
import { label, quoted } from "../../sanitize.js";
import { driftFields, fieldUndo, requireNoNewerAction, snapshotOverwrites, type FieldUndoData, type OverwriteSnapshot } from "../../undo-kit.js";
import type { AgentTool, CreatedKind, StepEffect, TargetRef, ToolContext } from "../../types.js";
import { permissionList } from "./access.js";
import { createdChannelUndo, prepareCreatedChannelUndo, undoCreatedChannel } from "./created.js";
import { channelSnapshot, settingsKeysFor } from "./snapshots.js";
import { CHANNEL_REF, MODES, ROLE_REF, areaStillHere, channelStillHere, charge, editedEntry, legacy, plural, refuseLeavingAiFree, refuseLogChannel, refuseOpenTicket, requireAdmin, roleOrPending, undoData, undoneRow, writeEntries } from "./shared.js";

const NAME_MAX = 100;
export const CHANNELS_MAX = 500;
const TOPIC_MAX = 1_024;
const FORUM_TOPIC_MAX = 4_096;
const SLOWMODE_MAX = 21_600;
export const CATEGORY_MAX = 50;

export function channelName(ctx: ToolContext, raw: string): string {
  const name = raw.replace(/\s+/g, " ").trim().replace(/^#/, "");
  if (!name) throw new ToolRefusal("invalid", "What should it be called?");
  if (name.length > NAME_MAX) throw new ToolRefusal("invalid", `Names are ${NAME_MAX} characters at most.`);
  return checkPostText(ctx, name);
}

function requireRoom(ctx: ToolContext): void {
  if (ctx.guild.channels.cache.filter((c) => !c.isThread()).size >= CHANNELS_MAX) throw new ToolRefusal("limit", `This server already has ${CHANNELS_MAX} channels, Discord's limit.`);
}

/** the kinds of channel Discord only has in Community servers */
export function requireCommunityFor(ctx: ToolContext, kind: string): void {
  if (!["announcement", "forum", "stage", "media"].includes(kind) || ctx.guild.features.includes("COMMUNITY")) return;
  throw new ToolRefusal("unsupported", `Discord only allows ${kind} channels in servers with Community switched on (Server Settings, Enable Community).`);
}

// ───────────────────────────────────────────────────────────── create_channel

const KINDS = ["text", "voice", "category", "announcement", "forum", "stage"] as const;
type Kind = (typeof KINDS)[number];
const TOPIC_KINDS: readonly Kind[] = ["text", "announcement", "forum"];

const createInput = z.object({ name: z.string(), kind: lowerEnum(KINDS), category: z.string(), private_to_role: z.string(), topic: z.string() }).strict();
type Create = { name: string; kind: Kind; category: string | null; role: string | null; topic: string };

/** a category by reference, or its name when an earlier step on the same card creates it. One that step made is found also when it is private to a role the asker doesn't have */
async function categoryOrPending(ctx: ToolContext, ref: string): Promise<GuildBasedChannel | { pending: string }> {
  try {
    return await resolveChannel(ctx, ref, { kinds: ["category"], exact: true });
  } catch (err) {
    if (!(err instanceof ToolRefusal) || err.code !== "not_found") throw err;
    const made = ctx.created.get("category", ref) ?? /^(?:<#)?(\d{17,20})>?$/.exec(ref.trim())?.[1];
    if (made === "pending") return { pending: ref.trim() };
    const category = made && ctx.created.made(made) ? ctx.guild.channels.cache.get(made) : undefined;
    if (category?.type === ChannelType.GuildCategory) return category;
    throw err;
  }
}

/** check 9 for the category a channel goes into: the asker and ZARU manage the channels there */
async function requireCategory(ctx: ToolContext, id: string): Promise<void> {
  const category = ctx.guild.channels.cache.get(id);
  if (!category) throw new ToolRefusal("not_found", "That category is gone.");
  // one made for them a moment ago may be private to a role they don't have; that they manage channels here was checked
  await requireChannelPerms(ctx, category, ["ManageChannels"], ctx.created.made(id) ? "bot" : "both");
  if ("children" in category && category.children.cache.size >= CATEGORY_MAX) throw new ToolRefusal("limit", `<#${id}> already has ${CATEGORY_MAX} channels, Discord's limit for a category.`);
}

/** whether someone who can't see the category could see the channel */
const seenByMore = (channel: NonThreadGuildBasedChannel, category: NonThreadGuildBasedChannel): boolean =>
  channel.guild.roles.cache.some((role) => channel.permissionsFor(role).has("ViewChannel") && !category.permissionsFor(role).has("ViewChannel")) ||
  category.permissionOverwrites.cache.some((ow) => ow.type === OverwriteType.Member && ow.deny.has("ViewChannel"));

/** private to one role, as the legacy private channels are: @everyone can't see it, the role and ZARU can */
function privateEntries(ctx: ToolContext, channel: NonThreadGuildBasedChannel, roleId: string): OverwriteSnapshot[] {
  return [
    editedEntry(channel, ctx.me.id, "member", { ViewChannel: true, SendMessages: true, ManageChannels: true, Connect: true }),
    editedEntry(channel, ctx.guild.id, "role", { ViewChannel: false }),
    editedEntry(channel, roleId, "role", { ViewChannel: true, SendMessages: true, Connect: true }),
  ];
}

const createChannel: AgentTool<z.infer<typeof createInput>, Create> = {
  name: "create_channel",
  group: "channels",
  description: "Create a text, voice, announcement, forum or stage channel, or a category, optionally inside a category and private to one role. Use names exactly as the asker gave them.",
  inputSchema: toolSchema({
    name: p.str("The channel's name, exactly as the asker gave it, up to 100 characters"),
    kind: p.str("What to create", KINDS),
    category: p.str("The category to put it in (an id or the exact name); empty string for none"),
    private_to_role: p.str(`Only this role can see it: ${ROLE_REF[0]!.toLowerCase()}${ROLE_REF.slice(1)}; empty string for a normal channel`),
    topic: p.str("The channel topic (text, announcement and forum channels); empty string for none"),
  }),
  input: createInput,
  strict: true,
  modes: MODES,
  minRank: "admin",
  askerPerms: ["ManageChannels"],
  botPerms: ["ManageChannels"],
  risk: "low",
  commands: [],
  targetRule: "none",
  async prepare(input, ctx) {
    const { kind } = input;
    const name = channelName(ctx, input.name);
    requireRoom(ctx);
    const topic = input.topic.trim();
    if (topic && !TOPIC_KINDS.includes(kind)) throw new ToolRefusal("invalid", `A ${kind} ${kind === "category" ? "" : "channel "}has no topic; leave it empty.`.replace("  ", " "));
    if (topic.length > (kind === "forum" ? FORUM_TOPIC_MAX : TOPIC_MAX)) throw new ToolRefusal("invalid", `That topic is too long; ${kind === "forum" ? FORUM_TOPIC_MAX : TOPIC_MAX} characters at most.`);
    if (topic) checkPostText(ctx, topic);
    requireCommunityFor(ctx, kind);
    if (kind === "category" && input.category.trim()) throw new ToolRefusal("invalid", "A category can't go inside another category.");
    const targets: TargetRef[] = [];
    const category = input.category.trim() ? await categoryOrPending(ctx, input.category) : null;
    if (category) targets.push("pending" in category ? pendingTarget("category", category.pending) : targetOf(category));
    const role = input.private_to_role.trim() ? roleOrPending(ctx, input.private_to_role) : null;
    if (category && !("pending" in category)) {
      await requireCategory(ctx, category.id);
      // it starts with the category's permissions; without them, a channel in a private category would be public
      if (!role && !category.isThread() && category.permissionOverwrites.cache.size) await requireChannelPerms(ctx, category, ["ManageRoles"], "bot");
    }
    if (role) {
      if (!ctx.member.permissions.has("ManageRoles")) throw new ToolRefusal("asker_permission", "You need **Manage Roles** yourself to make a private channel.");
      if (!ctx.me.permissions.has("ManageRoles")) throw new ToolRefusal("bot_permission", "ZARU needs **Manage Roles** to make a private channel.");
      targets.push("pending" in role ? pendingTarget("role", role.pending) : targetOf(role));
    }
    const what = kind === "category" ? "category" : `${kind} channel`;
    const inside = category ? ` in ${"pending" in category ? `the new category ${quoted(category.pending)}` : `<#${category.id}>`}` : "";
    const only = role ? `, only for ${"pending" in role ? `the new role ${quoted(role.pending)}` : `<@&${role.id}>`}` : "";
    return {
      input: { name, kind, category: category && !("pending" in category) ? category.id : null, role: role && !("pending" in role) ? role.id : null, topic },
      summary: `create ${kind === "announcement" ? "an" : "a"} ${what} called ${quoted(name)}${inside}${only}${topic ? ` with the topic ${quoted(topic)}` : ""}`,
      risk: "low",
      targets,
      creates: [{ kind: kind === "category" ? "category" : "channel", name }],
      effect: stepEffect({}),
      velocity: [charge("channel")],
    };
  },
  async execute({ input }, ctx) {
    const { name, kind, category, role, topic } = input;
    const action: Action =
      kind === "category" ? { type: "create_category", args: { name } } : { type: "create_channel", args: { name, kind, ...(category ? { category } : {}), ...(role ? { role } : {}), ...(topic ? { topic } : {}) } };
    const { line, createdId } = await legacy(ctx, action);
    const made: CreatedKind = kind === "category" ? "category" : "channel";
    const channel = createdId ? ctx.guild.channels.cache.get(createdId) : undefined;
    if (!channel || channel.isThread()) return { ok: true, summary: `created the ${kind} ${quoted(name)}`, cardLine: line };
    const notes: string[] = [];
    const note = (what: string) => (err: unknown) => {
      ctx.log.warn({ err, channelId: channel.id }, "a new channel is missing something");
      notes.push(what);
    };
    if (kind === "category" && role) await writeEntries(ctx, channel, privateEntries(ctx, channel, role), auditReason(ctx.auditReason)).catch(note("I couldn't make it private, so everyone can see it"));
    // a channel made in a category starts with the category's permissions, as it does by hand. They go in one request:
    // one by one, the category's deny could shut ZARU out before its allow is there
    const parent = category && !role && !channel.permissionsLocked ? channel.parent : null;
    if (parent) {
      const copying = channel.permissionOverwrites.set([...parent.permissionOverwrites.cache.values()], auditReason(ctx.auditReason, "follows its category"));
      const copied = await copying.then(() => true, (err: unknown) => (note("I couldn't copy the category's permissions to it")(err), false));
      if (!copied && seenByMore(channel, parent)) {
        const gone = await channel.delete(auditReason(ctx.auditReason, "it couldn't get its category's permissions")).then(() => true, () => false);
        const why = "I couldn't give the new channel its category's permissions";
        if (gone) return { ok: false, summary: `${why}, so I removed it again`, created: [{ kind: made, name, id: channel.id }], cardLine: line };
        return { ok: false, summary: `${why} or remove it again, so more people can see <#${channel.id}> than its category`, created: [{ kind: made, name, id: channel.id }], cardLine: line, undo: await createdChannelUndo("create_channel", channel) };
      }
    }
    if (topic && kind !== "text") await writeSetting(channel, "topic", topic, auditReason(ctx.auditReason)).catch(note("I couldn't set the topic"));
    return {
      ok: true,
      summary: `created <#${channel.id}>${role ? `, only for <@&${role}>` : ""}${notes.length ? `; ${notes.join("; ")}` : ""}${role && !channel.permissionsFor(ctx.member).has("ViewChannel") ? "; the asker can't see it themselves (Undo removes it)" : ""}`,
      data: { channel: channel.id, kind },
      created: [{ kind: made, name, id: channel.id }],
      cardLine: line,
      undo: await createdChannelUndo("create_channel", channel),
    };
  },
  prepareUndo: prepareCreatedChannelUndo,
  undo: undoCreatedChannel,
};

// ───────────────────────────────────────────────────────────── edit_channel

const SETTINGS = ["name", "topic", "slowmode_seconds", "nsfw", "user_limit", "bitrate_kbps", "voice_region", "position", "category"] as const;
type Setting = (typeof SETTINGS)[number];
/** the two a mod may change */
const MOD_SETTINGS: readonly Setting[] = ["topic", "slowmode_seconds"];
/** what other people may have written: the old value is never in what the model reads */
const TEXT_SETTINGS: readonly Setting[] = ["name", "topic"];
const VOICE_SETTINGS: readonly Setting[] = ["user_limit", "bitrate_kbps", "voice_region"];

const KEEPS_OWN = "It keeps its own permissions, so more people can see it than its new category; ask me to sync it";

const editInput = z.object({ channel: z.string(), setting: lowerEnum(SETTINGS), value: z.string() }).strict();
type Scalar = string | number | boolean | null;
/** `apart`: moved into a category that fewer people see than the channel, which keeps its own permissions */
type Edit = { channel: string; setting: Setting; value: Scalar; before: Scalar; apart: boolean };

/** the setting as it is now, in the form this tool stores; undefined when this channel doesn't have it */
function readSetting(channel: GuildBasedChannel, setting: Setting): Scalar | undefined {
  switch (setting) {
    case "name":
      return channel.name;
    case "topic":
      return "topic" in channel && !channel.isVoiceBased() ? (channel.topic ?? "") : undefined;
    case "slowmode_seconds":
      return "rateLimitPerUser" in channel ? (channel.rateLimitPerUser ?? 0) : undefined;
    case "nsfw":
      return "nsfw" in channel ? channel.nsfw : undefined;
    case "user_limit":
      return channel.isVoiceBased() ? channel.userLimit : undefined;
    case "bitrate_kbps":
      return channel.isVoiceBased() ? Math.round(channel.bitrate / 1000) : undefined;
    case "voice_region":
      return channel.isVoiceBased() ? (channel.rtcRegion ?? "auto") : undefined;
    case "position":
      return channel.isThread() ? undefined : channel.position;
    case "category":
      return channel.isThread() || channel.type === ChannelType.GuildCategory ? undefined : (channel.parentId ?? "none");
  }
}

/** Discord sorts categories, voice rooms and the rest apart, each within its category */
const sortedWith = (channel: GuildBasedChannel): string => (channel.type === ChannelType.GuildCategory ? "category" : `${channel.isVoiceBased() ? "voice" : "text"} ${channel.parentId}`);
const placesOf = (channel: GuildBasedChannel): number => channel.guild.channels.cache.filter((c) => !c.isThread() && sortedWith(c) === sortedWith(channel)).size;
const TOP_OR_BOTTOM = /^(top|bottom)$/i;
const NO_CATEGORY = /^(none)?$/i;

const YES = /^(true|yes|on|1)$/i;
const NO = /^(false|no|off|0)$/i;

function wholeNumber(raw: string, what: string, min: number, max: number): number {
  const n = /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
  if (!Number.isInteger(n) || n < min || n > max) throw new ToolRefusal("invalid", `Give the ${what} as a number from ${min} to ${max}.`);
  return n;
}

/** the new value, checked against what Discord accepts */
async function parseSetting(ctx: ToolContext, channel: GuildBasedChannel, setting: Setting, raw: string): Promise<Scalar> {
  const value = raw.trim();
  switch (setting) {
    case "name":
      return channelName(ctx, value);
    case "topic": {
      const max = channelKind(channel) === "forum" || channelKind(channel) === "media" ? FORUM_TOPIC_MAX : TOPIC_MAX;
      if (value.length > max) throw new ToolRefusal("invalid", `That topic is too long; ${max} characters at most.`);
      return value ? checkPostText(ctx, value) : "";
    }
    case "slowmode_seconds": {
      if (NO.test(value)) return 0;
      const ms = /^\d+$/.test(value) ? Number(value) * 1000 : parseDuration(value);
      return wholeNumber(ms === null ? "" : String(Math.round(ms / 1000)), "slowmode in seconds", 0, SLOWMODE_MAX);
    }
    case "nsfw":
      if (!YES.test(value) && !NO.test(value)) throw new ToolRefusal("invalid", "Say true or false for the age restriction.");
      return YES.test(value);
    case "user_limit":
      return NO.test(value) ? 0 : wholeNumber(value, "user limit (0 for none)", 0, channel.type === ChannelType.GuildStageVoice ? 10_000 : 99);
    case "bitrate_kbps":
      return wholeNumber(value.replace(/\s*kbps$/i, ""), "bitrate in kbps", 8, Math.floor((channel.type === ChannelType.GuildStageVoice ? ctx.guild.maximumStageBitrate : ctx.guild.maximumBitrate) / 1000));
    case "voice_region": {
      const region = value.toLowerCase().replace(/[\s_]+/g, "-");
      if (!region || region === "auto" || region === "automatic") return "auto";
      if (!/^[a-z-]{2,30}$/.test(region)) throw new ToolRefusal("invalid", 'Give a voice region like "rotterdam" or "us-east", or "auto".');
      return region;
    }
    case "position": {
      const places = placesOf(channel);
      if (TOP_OR_BOTTOM.test(value)) return /^top$/i.test(value) ? 0 : places - 1;
      return wholeNumber(value, "position (1 is the top; or say top or bottom)", 1, places) - 1;
    }
    case "category": {
      if (NO_CATEGORY.test(value)) return "none";
      return (await resolveChannel(ctx, value, { kinds: ["category"], exact: true })).id;
    }
  }
}

const WORDS: Record<Setting, string> = {
  name: "name",
  topic: "topic",
  slowmode_seconds: "slowmode",
  nsfw: "age restriction",
  user_limit: "user limit",
  bitrate_kbps: "bitrate",
  voice_region: "voice region",
  position: "position",
  category: "category",
};

function describe(channelId: string, setting: Setting, value: Scalar): string {
  const where = `<#${channelId}>`;
  switch (setting) {
    case "name":
      return `rename ${where} to ${quoted(String(value))}`;
    case "topic":
      return value ? `set the topic of ${where} to ${quoted(String(value), 200)}` : `clear the topic of ${where}`;
    case "slowmode_seconds":
      return value ? `set the slowmode in ${where} to ${formatDuration(Number(value) * 1000)}` : `turn slowmode off in ${where}`;
    case "nsfw":
      return `turn the age restriction of ${where} ${value ? "on" : "off"}`;
    case "user_limit":
      return value ? `limit ${where} to ${plural(Number(value), "person").replace("persons", "people")}` : `remove the user limit of ${where}`;
    case "bitrate_kbps":
      return `set the bitrate of ${where} to ${value} kbps`;
    case "voice_region":
      return `set the voice region of ${where} to ${value === "auto" ? "automatic" : value}`;
    case "position":
      return `move ${where} to ${typeof value === "string" ? `the ${value}` : `position ${Number(value) + 1}`}`;
    case "category":
      return value === "none" ? `move ${where} out of its category` : `move ${where} into <#${value}>`;
  }
}

/** today's executor for the change; null when it has none for this channel (a thread, a voice room's slowmode, no category) */
function executorFor(channel: GuildBasedChannel, setting: Setting, value: Scalar): Action | null {
  if (channel.isThread()) return null;
  const id = channel.id;
  const texty = channel.type === ChannelType.GuildText || channel.type === ChannelType.GuildAnnouncement;
  switch (setting) {
    case "name":
      return { type: "rename_channel", args: { channel: id, name: String(value) } };
    case "topic":
      return texty ? { type: "set_topic", args: { channel: id, topic: String(value) } } : null;
    case "slowmode_seconds":
      return texty ? { type: "set_slowmode", args: { channel: id, seconds: Number(value) } } : null;
    case "nsfw":
      return { type: "set_nsfw", args: { channel: id, enabled: value === true } };
    case "user_limit":
      return { type: "set_user_limit", args: { channel: id, amount: Number(value) } };
    case "bitrate_kbps":
      return { type: "set_bitrate", args: { channel: id, amount: Number(value) } };
    case "voice_region":
      return { type: "set_voice_region", args: { channel: id, name: String(value) } };
    case "position":
      return { type: "set_channel_position", args: { channel: id, amount: Number(value) } };
    case "category":
      return value === "none" ? null : { type: "move_channel", args: { channel: id, category: String(value) } };
  }
}

/** the same change without the legacy executor: for what it can't do, and for putting an exact value back */
async function writeSetting(channel: GuildBasedChannel, setting: Setting, value: Scalar, reason: string): Promise<void> {
  const edit = (patch: Record<string, unknown>) => (channel.edit as (options: Record<string, unknown>) => Promise<unknown>)({ ...patch, reason });
  switch (setting) {
    case "name":
      return void (await edit({ name: value }));
    case "topic":
      return void (await edit({ topic: value }));
    case "slowmode_seconds":
      return void (await edit({ rateLimitPerUser: value }));
    case "nsfw":
      return void (await edit({ nsfw: value }));
    case "user_limit":
      return void (await edit({ userLimit: value }));
    case "bitrate_kbps":
      return void (await edit({ bitrate: Number(value) * 1000 }));
    case "voice_region":
      return void (await edit({ rtcRegion: value === "auto" ? null : value }));
    case "position":
      if ("setPosition" in channel) await channel.setPosition(Number(value), { reason });
      return;
    case "category":
      if (!channel.isThread() && "setParent" in channel) await channel.setParent(value === "none" ? null : String(value), { lockPermissions: false, reason });
      return;
  }
}

/** who may change this setting here: mods the topic and slowmode, admins the rest; threads need Manage Threads */
async function requireSetting(ctx: ToolContext, channel: GuildBasedChannel, setting: Setting): Promise<void> {
  if (!MOD_SETTINGS.includes(setting)) requireAdmin(ctx, `change a channel's ${WORDS[setting]}`);
  await requireChannelPerms(ctx, channel, [channel.isThread() ? "ManageThreads" : "ManageChannels"]);
  if (channel.isThread() && channel.archived) throw new ToolRefusal("invalid", `<#${channel.id}> is archived; open it first.`);
}

function settingEffect(setting: Setting, before: Scalar, after: Scalar): StepEffect {
  // slowmode down is a routine change with an Undo, so it stays low (§2.0)
  if (setting === "slowmode_seconds") return stepEffect({ raises: Number(after) > Number(before) });
  if (setting === "nsfw") return stepEffect(after === true ? { raises: true } : { lowers: true });
  return stepEffect({});
}

// Discord takes about two new names or topics per channel in 10 minutes. discord.js would hold the next one back until
// it may go, minutes after ZARU said that it hadn't worked: ZARU counts its own and says when to ask again
const TEXTS_PER_WINDOW = 2;
const TEXT_WINDOW_MS = 10 * 60_000;
const textChanges = new Map<string, number[]>();

/** refuses a new name or topic that Discord wouldn't take now */
export function requireTextRoom(channelId: string, setting: Setting): void {
  if (!TEXT_SETTINGS.includes(setting)) return;
  const recent = recentTexts(channelId);
  if (recent.length < TEXTS_PER_WINDOW) return;
  const again = Math.ceil((recent[recent.length - TEXTS_PER_WINDOW]! + TEXT_WINDOW_MS) / 1000);
  throw new ToolRefusal("limit", `Discord takes only ${TEXTS_PER_WINDOW} changes of a channel's name or topic in 10 minutes; <#${channelId}> can be changed again <t:${again}:R>.`);
}

function recentTexts(channelId: string): number[] {
  const now = Date.now();
  for (const [id, times] of textChanges) {
    // a time still to come is from before the PC's clock was set back
    const kept = times.filter((at) => at <= now && now - at < TEXT_WINDOW_MS);
    if (kept.length) textChanges.set(id, kept);
    else textChanges.delete(id);
  }
  return textChanges.get(channelId) ?? [];
}

/** counted before it is sent: one that Discord is slow to answer counts too */
export function countText(channelId: string, setting: Setting): void {
  if (TEXT_SETTINGS.includes(setting)) textChanges.set(channelId, [...recentTexts(channelId), Date.now()]);
}

export function resetTextChangesForTests(): void {
  textChanges.clear();
}

const editUndo = z.object({
  target: z.object({ kind: z.enum(["channel", "category", "thread"]), id: z.string(), label: z.string() }),
  before: z.record(z.enum(SETTINGS), z.union([z.string(), z.number(), z.boolean(), z.null()])),
  after: z.record(z.enum(SETTINGS), z.union([z.string(), z.number(), z.boolean(), z.null()])),
});
const settingOf = (plan: { before: Partial<Record<Setting, Scalar>> }): Setting => Object.keys(plan.before)[0] as Setting;

const editChannel: AgentTool<z.infer<typeof editInput>, Edit> = {
  name: "edit_channel",
  group: "channels",
  description:
    "Change one setting of a channel: name, topic, slowmode_seconds, nsfw (true/false), user_limit, bitrate_kbps, voice_region, position (top, bottom or a number) or category (move it into another category). Mods may change topic and slowmode; the rest needs an admin. Turning age restriction off goes on the approval card.",
  inputSchema: toolSchema({
    channel: p.str(CHANNEL_REF),
    setting: p.str("Which setting to change", SETTINGS),
    value: p.str(
      'The new value as text: slowmode_seconds 0 to 21600; nsfw true or false; user_limit 0 to 99, or to 10000 in a stage (0 = none); bitrate_kbps from 8; voice_region a region id or "auto"; position "top", "bottom" or a number counted from 1; category an id, the exact name or "none"; an empty topic clears it',
    ),
  }),
  input: editInput,
  strict: true,
  modes: MODES,
  minRank: "mod",
  askerPerms: [],
  botPerms: [],
  risk: "low",
  commands: commandFamily("slowmode"),
  targetRule: "none",
  mfa: true,
  async prepare(input, ctx) {
    const { setting } = input;
    if (!MOD_SETTINGS.includes(setting) && !hasMinRank(ctx.rank, "admin")) requireAdmin(ctx, `change a channel's ${WORDS[setting]}`);
    const channel = await resolveChannel(ctx, input.channel, { exact: true });
    await requireSetting(ctx, channel, setting);
    const before = readSetting(channel, setting);
    if (before === undefined) throw new ToolRefusal("invalid", `<#${channel.id}> is a ${channelKind(channel)} channel; it has no ${WORDS[setting]}${VOICE_SETTINGS.includes(setting) ? " (only voice channels do)" : ""}.`);
    const into = setting === "category" && !NO_CATEGORY.test(input.value.trim()) ? await categoryOrPending(ctx, input.value) : null;
    if (into && "pending" in into) {
      refuseLeavingAiFree(ctx, channel, null, "move");
      // prepared again, with every check, once the card has made it
      return {
        input: { channel: channel.id, setting, value: null, before, apart: false },
        summary: `move <#${channel.id}> into the new category ${quoted(into.pending)}`,
        risk: "low",
        targets: [targetOf(channel), pendingTarget("category", into.pending)],
        effect: settingEffect(setting, before, null),
      };
    }
    const value = await parseSetting(ctx, channel, setting, input.value);
    if (value === before) throw new ToolRefusal("invalid", `Nothing to change: the ${WORDS[setting]} of <#${channel.id}> is already that.`);
    requireTextRoom(channel.id, setting);
    if (setting === "category") refuseLeavingAiFree(ctx, channel, value === "none" ? null : String(value), "move");
    const targets = [targetOf(channel)];
    let apart = false;
    if (setting === "category" && value !== "none") {
      await requireCategory(ctx, String(value));
      const category = ctx.guild.channels.cache.get(String(value))!;
      targets.push(targetOf(category));
      apart = !channel.isThread() && !category.isThread() && seenByMore(channel, category);
    }
    return {
      input: { channel: channel.id, setting, value, before, apart },
      // "the bottom" as they said it, not the number it comes down to
      summary: describe(channel.id, setting, setting === "position" && TOP_OR_BOTTOM.test(input.value.trim()) ? input.value.trim().toLowerCase() : value),
      risk: "low",
      targets,
      ...(apart ? { warnings: [`ℹ️ ${KEEPS_OWN}.`] } : {}),
      effect: settingEffect(setting, before, value),
    };
  },
  async execute({ input, targets, summary }, ctx) {
    const { setting, value, before, apart } = input;
    const channel = channelStillHere(ctx, input.channel);
    const action = executorFor(channel, setting, value);
    countText(channel.id, setting);
    const line = action ? (await legacy(ctx, action)).line : undefined;
    if (!action) await writeSetting(channel, setting, value, auditReason(ctx.auditReason));
    // read back: Discord settles where a channel ends up and how its name is written
    const after = readSetting(ctx.guild.channels.cache.get(channel.id) ?? channel, setting) ?? value;
    // people count places from 1, and today's executor's line from 0
    const place = setting === "position";
    const shown = place ? { before: Number(before) + 1, after: Number(after) + 1 } : { before, after };
    return {
      ok: true,
      summary: `done: ${summary}${apart ? `. ${KEEPS_OWN}` : ""}`,
      data: { channel: channel.id, setting, ...(TEXT_SETTINGS.includes(setting) ? {} : shown) },
      ...(line && !place ? { cardLine: line } : {}),
      undo: fieldUndo("edit_channel", targets[0]!, { [setting]: before }, { [setting]: after }, `put the ${WORDS[setting]} of <#${channel.id}> back`),
    };
  },
  async prepareUndo(data, ctx) {
    const plan = undoData(editUndo, data);
    const setting = settingOf(plan);
    const row = await undoneRow(ctx);
    const channel = channelStillHere(ctx, plan.target.id);
    await requireSetting(ctx, channel, setting);
    const live = readSetting(channel, setting);
    if (live === undefined || driftFields({ [setting]: live }, plan as unknown as FieldUndoData).skipped.length) throw new ToolRefusal("drift", `Changed since: the ${WORDS[setting]} of <#${channel.id}> isn't what ZARU set.`);
    const back = plan.before[setting] ?? null;
    if (setting === "category" && back !== "none") {
      if (!ctx.guild.channels.cache.has(String(back))) throw new ToolRefusal("drift", "The category it was in is gone.");
      await requireCategory(ctx, String(back));
    }
    await requireNoNewerAction(ctx, row, [channel.id]);
    requireTextRoom(channel.id, setting);
    const isText = TEXT_SETTINGS.includes(setting);
    return {
      input: data,
      summary: isText ? `put the ${WORDS[setting]} of <#${channel.id}> back` : describe(channel.id, setting, back),
      risk: "low",
      targets: [targetOf(channel)],
      // for the person on the card only
      ...(isText ? { warnings: [`ℹ️ the old ${WORDS[setting]}: ${back ? label(String(back), 200) : "none"}`] } : {}),
      effect: stepEffect({ restores: true }),
    };
  },
  async undo(prepared, ctx) {
    const plan = undoData(editUndo, prepared.input);
    const setting = settingOf(plan);
    const channel = channelStillHere(ctx, plan.target.id);
    countText(channel.id, setting);
    await writeSetting(channel, setting, plan.before[setting] ?? null, auditReason(ctx.auditReason, "undo"));
    return { ok: true, summary: `put the ${WORDS[setting]} of <#${plan.target.id}> back` };
  },
};

// ───────────────────────────────────────────────────────────── delete_channel

const oneChannel = z.object({ channel: z.string() }).strict();

const deleteChannel: AgentTool<z.infer<typeof oneChannel>, { channel: string }> = {
  name: "delete_channel",
  group: "channels",
  description:
    "Delete a channel or an empty category. Never the channel this conversation is in, and never a channel ZARU logs to (point that log somewhere else first). Its messages are gone for good; Undo brings back the channel, not its messages. Goes on the approval card.",
  inputSchema: toolSchema({ channel: p.str("A mention like <#123>, a channel id or the exact name") }),
  input: oneChannel,
  strict: true,
  modes: MODES,
  minRank: "admin",
  askerPerms: ["ManageChannels"],
  botPerms: ["ManageChannels"],
  risk: "confirm",
  commands: [],
  targetRule: "none",
  async prepare(input, ctx) {
    if (!input.channel.trim()) throw new ToolRefusal("invalid", "Say which channel to delete.");
    const channel = await resolveChannel(ctx, input.channel, { exact: true });
    if (channel.isThread()) throw new ToolRefusal("unsupported", "I delete channels and empty categories, not threads.");
    if (channel.id === ctx.channel.id || channel.id === ctx.channel.parentId) throw new ToolRefusal("protected", "I won't delete the channel this conversation is in.");
    refuseLogChannel(ctx, channel);
    await refuseOpenTicket(ctx, channel);
    if ("children" in channel && channel.children.cache.size) throw new ToolRefusal("invalid", `<#${channel.id}> still has ${plural(channel.children.cache.size, "channel")} in it; move or delete them first.`);
    if (channel.id === ctx.guild.rulesChannelId || channel.id === ctx.guild.publicUpdatesChannelId) throw new ToolRefusal("unsupported", `Discord needs <#${channel.id}> while Community is on, so it can't be deleted.`);
    await requireChannelPerms(ctx, channel, ["ManageChannels"]);
    const used = settingsKeysFor(ctx.settings, channel.id);
    return {
      input: { channel: channel.id },
      summary: `delete the ${channelKind(channel) === "category" ? "category" : `${channelKind(channel)} channel`} <#${channel.id}>`,
      risk: "confirm",
      targets: [targetOf(channel)],
      ...(channelKind(channel) === "category" ? {} : { irreversible: "its messages are gone for good" }),
      ...(used.length ? { warnings: [`ZARU uses it for ${used.slice(0, 5).join(", ")}${used.length > 5 ? ` and ${used.length - 5} more settings` : ""}.`] } : {}),
      effect: stepEffect({ destroys: true }),
      velocity: [charge("channel"), charge("channel_delete")],
    };
  },
  async execute({ input }, ctx) {
    const snapshot = await channelSnapshot(ctx, areaStillHere(ctx, input.channel));
    const { line } = await legacy(ctx, { type: "delete_channel", args: { channel: input.channel } });
    return { ok: true, summary: `deleted the ${snapshot.kind === "category" ? "category" : "channel"} (id ${input.channel})`, cardLine: line, snapshot, undo: bringBackPlan("channel", input.channel) };
  },
};

// ───────────────────────────────────────────────────────────── clone_channel

const cloneInput = z.object({ channel: z.string(), name: z.string() }).strict();

/** a new channel may only allow or deny what ZARU's role has on the server, and Manage Permissions only for an administrator: Discord refuses the whole copy otherwise */
function requireMayCopy(ctx: ToolContext, channel: NonThreadGuildBasedChannel): void {
  if (ctx.me.permissions.has("Administrator")) return;
  const set = channel.permissionOverwrites.cache.reduce((bits, ow) => bits | ow.allow.bitfield | ow.deny.bitfield, 0n);
  const missing = permissionKeysOf(set).filter((key) => key === "ManageRoles" || !ctx.me.permissions.has(key));
  if (missing.length) throw new ToolRefusal("bot_permission", `Discord doesn't let ZARU copy <#${channel.id}>: its permissions set ${permissionList(missing)}, and ${missing.includes("ManageRoles") ? "that takes Administrator" : "ZARU's role needs that on the server first"}.`);
}

const cloneChannel: AgentTool<z.infer<typeof cloneInput>, { channel: string; name: string }> = {
  name: "clone_channel",
  group: "channels",
  description: "Make a copy of a channel's settings and permissions as a new channel.",
  inputSchema: toolSchema({ channel: p.str(CHANNEL_REF), name: p.str("The copy's name; empty string for the same name") }),
  input: cloneInput,
  modes: MODES,
  minRank: "admin",
  askerPerms: ["ManageChannels"],
  botPerms: ["ManageChannels"],
  risk: "low",
  commands: [],
  targetRule: "none",
  async prepare(input, ctx) {
    const channel = await resolveChannel(ctx, input.channel, { exact: true });
    if (channel.isThread()) throw new ToolRefusal("unsupported", "Threads can't be copied.");
    await requireChannelPerms(ctx, channel, ["ManageChannels"]);
    if (channel.parentId) await requireCategory(ctx, channel.parentId);
    requireMayCopy(ctx, channel);
    requireRoom(ctx);
    const name = input.name.trim() ? channelName(ctx, input.name) : channel.name;
    return {
      input: { channel: channel.id, name },
      summary: `copy <#${channel.id}> as a new channel${input.name.trim() ? ` called ${quoted(name)}` : ""}`,
      risk: "low",
      targets: [targetOf(channel)],
      creates: [{ kind: channelKind(channel) === "category" ? "category" : "channel", name }],
      effect: stepEffect({}),
      velocity: [charge("channel")],
    };
  },
  async execute({ input }, ctx) {
    const { line, createdId } = await legacy(ctx, { type: "clone_channel", args: { channel: input.channel, name: input.name } });
    const copy = createdId ? ctx.guild.channels.cache.get(createdId) : undefined;
    if (!copy || copy.isThread()) return { ok: true, summary: `copied <#${input.channel}>`, cardLine: line };
    return {
      ok: true,
      summary: `created <#${copy.id}> as a copy of <#${input.channel}>`,
      data: { channel: copy.id },
      created: [{ kind: channelKind(copy) === "category" ? "category" : "channel", name: input.name, id: copy.id }],
      cardLine: line,
      undo: await createdChannelUndo("clone_channel", copy),
    };
  },
  prepareUndo: prepareCreatedChannelUndo,
  undo: undoCreatedChannel,
};

export const CHANNEL_TOOLS = [createChannel, editChannel, deleteChannel, cloneChannel];
