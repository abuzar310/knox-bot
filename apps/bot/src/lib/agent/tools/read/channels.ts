// Channel lookups (design.md §2.1): list_channels, channel_info, who_can_see, voice_overview and permissions_view.
// Everything here is Discord's own permission math on the live cache, filtered to the places the asker can open.
import { ChannelType, OverwriteType, PermissionFlagsBits, type GuildBasedChannel, type Role, type VoiceBasedChannel } from "discord.js";
import { z } from "zod";
import { classifyChannelName } from "../../../server-brain.js";
import { ToolRefusal } from "../../errors.js";
import { commandFamily, contextConfig, grantsDanger, nonStaffCanView } from "../../gate.js";
import { permissionKeysOf, permissionWord } from "../../perm-words.js";
import { lowerEnum, p, readTool, toolSchema } from "../../registry.js";
import type { AnyAgentTool, JsonObject, JsonValue, PermissionKey, ToolContext, UntrustedText } from "../../types.js";
import {
  BOTH_MODES,
  NameLines,
  Places,
  STAFF_ONLY,
  blocksOf,
  cachedMembers,
  count,
  flat,
  found,
  isNsfw,
  kindOf,
  lean,
  madeAt,
  mayOpen,
  nameField,
  nameLabel,
  openPlaces,
  peopleBlock,
  placeNames,
  resolvePlace,
  resolveSubject,
  staffHint,
  staffTurn,
  subjectMention,
  subjectSees,
  type Subject,
  timeOf,
} from "./common.js";

const P = PermissionFlagsBits;

const MAX_ROWS = 80;
const MAX_OVERWRITES = 50;
const MAX_ROOMS = 30;
/** what who_can_see lists in all, categories included; the loop cuts a result's data at 24,000 characters */
const LISTED_CHARS = 20_000;
const TOPIC_MAX = 120;

type NonThread = Exclude<GuildBasedChannel, { isThread(): true }>;

function parentOf(channel: GuildBasedChannel): GuildBasedChannel | null {
  return channel.parent ?? null;
}

/** the category a channel (or a thread's parent channel) sits in */
function categoryOf(channel: GuildBasedChannel): GuildBasedChannel | null {
  const parent = parentOf(channel);
  if (!parent) return null;
  return parent.type === ChannelType.GuildCategory ? parent : parentOf(parent);
}

function topicOf(channel: GuildBasedChannel): string {
  return "topic" in channel && typeof channel.topic === "string" ? channel.topic : "";
}

function slowmodeOf(channel: GuildBasedChannel): number {
  return "rateLimitPerUser" in channel ? (channel.rateLimitPerUser ?? 0) : 0;
}

const isRoom = (channel: GuildBasedChannel): channel is VoiceBasedChannel => channel.type === ChannelType.GuildVoice || channel.type === ChannelType.GuildStageVoice;

function purposeOf(ctx: ToolContext, channel: GuildBasedChannel): string {
  const known = ctx.client.serverBrain.get(ctx.guild.id)?.analysis.purposes[channel.id];
  if (known) return known;
  const kind = kindOf(channel);
  const plain = kind === "media" ? "forum" : kind === "thread" ? "other" : kind;
  return classifyChannelName(channel.name, plain as Parameters<typeof classifyChannelName>[1], topicOf(channel));
}

// ───────────────────────────────────────────────────────────── list_channels

const CHANNEL_KINDS = ["any", "text", "voice", "forum", "announcement", "stage", "category"] as const;

const listChannels = readTool<{ category: string; kind: (typeof CHANNEL_KINDS)[number] }>({
  name: "list_channels",
  group: "lookup",
  description:
    "List the channels the asker can open, grouped by category, with each one's topic, slowmode, age restriction, people in voice and what it is for. Use it to answer \"where do I post X\" or to find a channel's id. Channels the asker can't see are never shown (staff get a count of them).",
  inputSchema: toolSchema({
    category: p.str('A category: <#id>, an id or its name. "" = all'),
    kind: p.str("Which kind of channel; any = all of them", CHANNEL_KINDS),
  }),
  input: z.object({ category: z.string().max(200), kind: lowerEnum(CHANNEL_KINDS) }).strict(),
  modes: BOTH_MODES,
  minRank: "member",
  askerPerms: [],
  botPerms: [],
  status: () => "Looking at the channels…",
  async run(input, ctx) {
    const only = input.category.trim() ? await resolvePlace(ctx, input.category, { kinds: ["category"] }) : null;
    const [open, names] = await Promise.all([openPlaces(ctx), placeNames(ctx)]);
    const lines = new NameLines(names);
    const places = new Places(ctx);
    const visible = new Set(open.map((channel) => channel.id));
    const wanted = open.filter((channel) => {
      const kind = kindOf(channel);
      if (only && channel.id !== only.id && categoryOf(channel)?.id !== only.id) return false;
      if (input.kind === "any") return kind !== "category";
      return kind === input.kind || (input.kind === "forum" && kind === "media");
    });
    // threads and posts come after the channels, so a busy forum can't push real channels off the list
    wanted.sort((a, b) => Number(a.isThread()) - Number(b.isThread()));
    const shown = wanted.slice(0, MAX_ROWS);

    const topics: string[] = [];
    const row = (channel: GuildBasedChannel): JsonObject => {
      places.add(channel);
      const named = nameField(lines, channel);
      const topic = topicOf(channel);
      const label = "name" in named && topic ? flat(topic, TOPIC_MAX) : undefined;
      if (topic && label === undefined) topics.push(`<#${channel.id}> topic: ${flat(topic, TOPIC_MAX)}`);
      const inVoice = isRoom(channel) ? channel.members.size : 0;
      return lean({
        id: channel.id,
        kind: kindOf(channel),
        ...named,
        topic: label,
        in: channel.isThread() && channel.parentId && visible.has(channel.parentId) ? channel.parentId : undefined,
        slowmodeSeconds: slowmodeOf(channel) || undefined,
        ageRestricted: isNsfw(channel) || undefined,
        inVoice: inVoice || undefined,
        for: channel.isThread() || channel.type === ChannelType.GuildCategory ? undefined : purposeOf(ctx, channel),
      });
    };

    const groups = new Map<string, { category: JsonValue; channels: JsonObject[] }>();
    for (const channel of shown) {
      const own = channel.type === ChannelType.GuildCategory ? null : categoryOf(channel);
      const category = own && visible.has(own.id) ? own : null;
      const key = category?.id ?? "none";
      let group = groups.get(key);
      if (!group) {
        if (category) places.add(category);
        groups.set(key, (group = { category: category ? { id: category.id, name: nameLabel(category.name) } : null, channels: [] }));
      }
      group.channels.push(row(channel));
    }

    const more = wanted.length - shown.length;
    const hidden = staffTurn(ctx) ? [...ctx.guild.channels.cache.values()].filter((channel) => !channel.isThread() && !visible.has(channel.id)).length : 0;
    return found({
      summary: `${count(wanted.length, "place")} the asker can open${only ? ` in <#${only.id}>` : ""}${more > 0 ? `; the first ${shown.length} are listed and ${more} more are not` : ""}.${hidden ? ` ${count(hidden, "more channel")} here ${hidden === 1 ? "is" : "are"} not listed: either the asker or ZARU can't open ${hidden === 1 ? "it" : "them"}.` : ""}`,
      data: { groups: [...groups.values()], more, ...(staffTurn(ctx) ? { notShown: hidden } : {}) },
      untrusted: [...lines.blocks(), ...blocksOf("other", topics)],
      places,
      open: places.allPublic(),
    });
  },
});

// ───────────────────────────────────────────────────────────── channel_info

function overwriteRows(channel: GuildBasedChannel): { rows: JsonObject[]; memberIds: string[]; more: number } {
  if (!("permissionOverwrites" in channel)) return { rows: [], memberIds: [], more: 0 };
  const all = [...channel.permissionOverwrites.cache.values()];
  const words = (bits: bigint) => permissionKeysOf(bits).map(permissionWord);
  const rows = all.slice(0, MAX_OVERWRITES).map((overwrite) =>
    lean({
      who: overwrite.type === OverwriteType.Member ? `<@${overwrite.id}>` : overwrite.id === channel.guild.id ? "@everyone" : `<@&${overwrite.id}>`,
      allowed: overwrite.allow.bitfield ? words(overwrite.allow.bitfield) : undefined,
      denied: overwrite.deny.bitfield ? words(overwrite.deny.bitfield) : undefined,
    }),
  );
  return { rows, memberIds: all.filter((o) => o.type === OverwriteType.Member).map((o) => o.id), more: Math.max(0, all.length - rows.length) };
}

const channelInfo = readTool<{ channel: string }>({
  name: "channel_info",
  group: "lookup",
  description:
    'Details of one channel the asker can open: type, topic, category, slowmode, voice limits, thread defaults and last activity. For staff it also lists the permission overwrites (which roles and members are allowed or denied what). It doesn\'t say what goes on there: for that use read_messages. For "can X see Y" questions use who_can_see.',
  inputSchema: toolSchema({ channel: p.str('A channel: <#id>, an id, its name, or "here" for the channel asked in') }),
  input: z.object({ channel: z.string().max(200) }).strict(),
  modes: BOTH_MODES,
  minRank: "member",
  askerPerms: [],
  botPerms: [],
  async run(input, ctx) {
    const channel = await resolvePlace(ctx, input.channel);
    const names = await placeNames(ctx);
    const lines = new NameLines(names);
    const places = new Places(ctx);
    places.add(channel);
    const untrusted: string[] = [];
    const people = new Set<string>();

    const named = nameField(lines, channel);
    const topic = topicOf(channel);
    if (topic && !("name" in named)) untrusted.push(`<#${channel.id}> topic: ${flat(topic, TOPIC_MAX)}`);

    const parent = parentOf(channel);
    const category = categoryOf(channel);
    const shownCategory = category && (await mayOpen(ctx, category)) ? category : null;
    if (shownCategory) places.add(shownCategory);
    const shownParent = channel.isThread() && parent && (await mayOpen(ctx, parent)) ? parent : null;
    if (shownParent) places.add(shownParent);

    const last = "lastMessageId" in channel && channel.lastMessageId ? timeOf(madeAt(channel.lastMessageId)) : undefined;
    const data = lean({
      id: channel.id,
      kind: kindOf(channel),
      ...named,
      topic: "name" in named && topic ? flat(topic, TOPIC_MAX) : undefined,
      category: shownCategory ? { id: shownCategory.id, name: nameLabel(shownCategory.name) } : undefined,
      created: timeOf(channel.createdTimestamp),
      lastMessage: last,
      slowmodeSeconds: channel.type === ChannelType.GuildCategory ? undefined : slowmodeOf(channel),
      ageRestricted: isNsfw(channel) || undefined,
    });
    if (isRoom(channel)) Object.assign(data, { inVoice: channel.members.size, userLimit: channel.userLimit, bitrateKbps: Math.round(channel.bitrate / 1000) });
    if (channel.isThread()) {
      Object.assign(
        data,
        lean({
          parent: shownParent?.id,
          private: channel.type === ChannelType.PrivateThread,
          archived: channel.archived ?? undefined,
          locked: channel.locked ?? undefined,
          startedBy: channel.ownerId ? `<@${channel.ownerId}>` : undefined,
          messages: channel.totalMessageSent ?? undefined,
          autoArchiveMinutes: channel.autoArchiveDuration ?? undefined,
        }),
      );
      if (channel.ownerId) people.add(channel.ownerId);
    } else if (channel.isThreadOnly()) {
      Object.assign(data, lean({ postSlowmodeSeconds: channel.defaultThreadRateLimitPerUser ?? undefined, autoArchiveMinutes: channel.defaultAutoArchiveDuration ?? undefined, tags: channel.availableTags.length }));
      if (channel.availableTags.length) untrusted.push(`post tags: ${channel.availableTags.map((tag) => flat(tag.name, 40)).join(", ")}`);
    } else if ("defaultAutoArchiveDuration" in channel) {
      Object.assign(data, lean({ threadAutoArchiveMinutes: channel.defaultAutoArchiveDuration ?? undefined, threadSlowmodeSeconds: channel.defaultThreadRateLimitPerUser || undefined }));
    }
    const staff = staffTurn(ctx);
    if (staff) {
      const rows = contextConfig(ctx)?.rows;
      if (rows) data.nonStaffCanOpen = nonStaffCanView(channel, rows);
      if (!channel.isThread()) {
        const overwrites = overwriteRows(channel);
        data.overwrites = overwrites.rows;
        if (overwrites.more) data.moreOverwrites = overwrites.more;
        data.syncedWithCategory = "permissionsLocked" in channel ? (channel.permissionsLocked ?? null) : null;
        for (const id of overwrites.memberIds) people.add(id);
      }
    }
    return found({
      summary: `<#${channel.id}> is a ${kindOf(channel)}${kindOf(channel) === "thread" || kindOf(channel) === "category" ? "" : " channel"} the asker can open.`,
      data,
      untrusted: [...lines.blocks(), ...blocksOf("other", untrusted), ...peopleBlock(ctx, cachedMembers(ctx, people))],
      places,
      staffOnly: staff,
    });
  },
});

// ───────────────────────────────────────────────────────────── who_can_see

function mayPost(subject: Subject, channel: GuildBasedChannel): boolean {
  const perms = channel.permissionsFor(subject.holder);
  if (!perms) return false;
  if (channel.isThread()) return perms.has(P.SendMessagesInThreads) && (!channel.locked || perms.has(P.ManageThreads));
  if (isRoom(channel)) return perms.has(P.Connect);
  return perms.has(P.SendMessages);
}

type SeenChannel = { channel: GuildBasedChannel; sees: boolean; readOnly: boolean };

const whoCanSee = readTool<{ subject: string; place: string }>({
  name: "who_can_see",
  group: "lookup",
  description:
    "Work out which categories and channels a member, a role or everyone can see and post in, from Discord's real permissions. Members may only ask about themselves; staff may ask about anyone. Use this instead of guessing from channel names.",
  inputSchema: toolSchema({
    subject: p.str('"" = the asker; else a member, a role or everyone (a mention, an id or the exact name)'),
    place: p.str('"" = the whole server; else a category or a channel'),
  }),
  input: z.object({ subject: z.string().max(200), place: z.string().max(200) }).strict(),
  modes: BOTH_MODES,
  minRank: "member",
  askerPerms: [],
  botPerms: [],
  async run(input, ctx) {
    const subject = await resolveSubject(ctx, input.subject);
    const aboutOthers = !(subject.kind === "member" && subject.id === ctx.member.id);
    if (aboutOthers && !staffTurn(ctx)) {
      throw new ToolRefusal("rank", `I can only tell you what you yourself can see; staff can ask about other people and roles.${staffHint(ctx)}`);
    }
    const place = input.place.trim() ? await resolvePlace(ctx, input.place) : null;
    const [open, names] = await Promise.all([openPlaces(ctx, { threads: false }), placeNames(ctx)]);
    const lines = new NameLines(names);
    const places = new Places(ctx);
    const inScope = open.filter((channel) => {
      if (channel.type === ChannelType.GuildCategory) return false;
      if (!place) return true;
      return place.type === ChannelType.GuildCategory ? channel.parentId === place.id : channel.id === place.id;
    });
    if (place && place.type !== ChannelType.GuildCategory && !inScope.some((channel) => channel.id === place.id)) inScope.push(place);

    // an id follows every name, because a name in an answer isn't clickable; member-made names are left to the block
    const shownName = (channel: GuildBasedChannel) => {
      const label = lines.label(channel);
      const kind = kindOf(channel);
      return [label, kind === "text" || kind === "category" ? "" : `(${kind})`, `<#${channel.id}>`].filter(Boolean).join(" ");
    };
    const groups = new Map<string, { category: GuildBasedChannel | null; channels: SeenChannel[] }>();
    const visible = new Set(open.map((channel) => channel.id));
    if (place?.type === ChannelType.GuildCategory) groups.set(place.id, { category: place, channels: [] });
    for (const channel of inScope) {
      const own = categoryOf(channel);
      const category = own && visible.has(own.id) ? own : null;
      const key = category?.id ?? "none";
      const group = groups.get(key) ?? { category, channels: [] };
      groups.set(key, group);
      places.add(channel);
      const see = await subjectSees(subject, channel);
      group.channels.push({ channel, sees: see, readOnly: see && !mayPost(subject, channel) });
    }

    // the hidden channels of every category take their place first, then those they can see but not write in: what a
    // long list leaves out is only channels they can use
    const all = [...groups.values()].flatMap((group) => group.channels);
    const listed = new Map<SeenChannel, string>();
    let room = LISTED_CHARS - [...groups.values()].reduce((sum, { category }) => sum + (category ? nameLabel(category.name).length : 0) + 100, 0);
    for (const one of [...all.filter((c) => !c.sees), ...all.filter((c) => c.readOnly), ...all.filter((c) => c.sees && !c.readOnly)]) {
      // measured first: only a listed channel's name goes into the names block
      if (room < nameLabel(one.channel.name).length + 60) break;
      const text = shownName(one.channel);
      room -= text.length + (one.readOnly ? 28 : 3);
      listed.set(one, text);
    }
    const rows: JsonObject[] = [];
    for (const { category, channels } of groups.values()) {
      if (category) places.add(category);
      const which = (sees: boolean) => channels.flatMap((one) => (one.sees === sees && listed.has(one) ? [listed.get(one)!] : []));
      rows.push({ category: category ? shownName(category) : null, categoryVisible: category ? await subjectSees(subject, category) : null, hidden: which(false), sees: which(true) });
    }
    const who = subjectMention(subject);
    const sees = all.filter((one) => one.sees).length;
    const more = all.length - listed.size;
    return found({
      summary: `${who} can see ${sees} of ${count(all.length, "channel")} checked${place ? ` (<#${place.id}>)` : ""}. Only channels the asker can open were checked${more ? `; ${more} more are not listed, so name a category to see those` : ""}.`,
      data: {
        subject: { kind: subject.kind, id: subject.id },
        sees,
        checked: all.length,
        categories: rows,
        seesButCannotPostIn: all.filter((one) => one.readOnly && listed.has(one)).map((one) => `<#${one.channel.id}>`),
        ...(more ? { more } : {}),
      },
      untrusted: [...lines.blocks(), ...(subject.kind === "member" ? peopleBlock(ctx, [subject.holder]) : [])],
      places,
      staffOnly: aboutOthers,
    });
  },
});

// ───────────────────────────────────────────────────────────── voice_overview

const voiceOverview = readTool<{ channel: string }>({
  name: "voice_overview",
  group: "lookup",
  description: "Who is in which voice channel right now (only channels the asker can see), with mute, deafen and streaming flags.",
  inputSchema: toolSchema({ channel: p.str('A voice or stage channel: <#id>, an id or its name. "" = all') }),
  input: z.object({ channel: z.string().max(200) }).strict(),
  modes: BOTH_MODES,
  minRank: "member",
  askerPerms: [],
  botPerms: [],
  async run(input, ctx) {
    const one = input.channel.trim() ? await resolvePlace(ctx, input.channel, { kinds: ["voice", "stage"] }) : null;
    const rooms = (one ? [one] : await openPlaces(ctx, { threads: false })).filter(isRoom);
    const names = await placeNames(ctx);
    const lines = new NameLines(names);
    const places = new Places(ctx);
    const people = new Set<string>();
    const statuses: string[] = [];
    const states = [...ctx.guild.voiceStates.cache.values()];
    const busy = rooms
      .map((room) => ({ room, inside: states.filter((state) => state.channelId === room.id) }))
      .filter(({ inside }) => one !== null || inside.length > 0)
      .sort((a, b) => b.inside.length - a.inside.length);
    const shown = busy.slice(0, MAX_ROOMS);
    const data = shown.map(({ room, inside }) => {
      places.add(room);
      // discord.js 14.27 doesn't keep the status line people set on a room; a later version may
      const status = (room as { status?: unknown }).status;
      if (typeof status === "string" && status) statuses.push(`<#${room.id}> status: ${flat(status, 200)}`);
      return lean({
        id: room.id,
        kind: kindOf(room),
        ...nameField(lines, room),
        userLimit: room.userLimit || undefined,
        people: inside.slice(0, 50).map((state) => {
          people.add(state.id);
          return lean({
            who: `<@${state.id}>`,
            muted: state.serverMute ? "by staff" : state.selfMute ? "self" : undefined,
            deafened: state.serverDeaf ? "by staff" : state.selfDeaf ? "self" : undefined,
            streaming: state.streaming || undefined,
            camera: state.selfVideo || undefined,
            audience: (room.type === ChannelType.GuildStageVoice && state.suppress) || undefined,
          });
        }),
        morePeople: inside.length > 50 ? inside.length - 50 : undefined,
      });
    });
    const total = busy.reduce((sum, { inside }) => sum + inside.length, 0);
    return found({
      summary: total
        ? `${count(total, "person", "people")} in ${count(busy.filter(({ inside }) => inside.length).length, "voice room")} the asker can see${busy.length > shown.length ? ` (the ${shown.length} busiest are listed)` : ""}.`
        : one
          ? `Nobody is in <#${one.id}> right now.`
          : "Nobody is in a voice room the asker can see.",
      data: { rooms: data },
      untrusted: [...lines.blocks(), ...blocksOf("other", statuses), ...peopleBlock(ctx, cachedMembers(ctx, people))],
      places,
      open: places.allPublic(),
    });
  },
});

// ───────────────────────────────────────────────────────────── permissions_view

const TEXT_KEYS: readonly PermissionKey[] = [
  "ViewChannel",
  "SendMessages",
  "ReadMessageHistory",
  "AttachFiles",
  "EmbedLinks",
  "AddReactions",
  "UseExternalEmojis",
  "CreatePublicThreads",
  "CreatePrivateThreads",
  "SendMessagesInThreads",
  "SendPolls",
  "SendVoiceMessages",
  "UseApplicationCommands",
  "MentionEveryone",
  "ManageMessages",
  "PinMessages",
  "ManageThreads",
  "BypassSlowmode",
  "ManageChannels",
  "ManageRoles",
  "ManageWebhooks",
];
const VOICE_KEYS: readonly PermissionKey[] = [
  "ViewChannel",
  "Connect",
  "Speak",
  "Stream",
  "UseVAD",
  "UseSoundboard",
  "PrioritySpeaker",
  "SendMessages",
  "MuteMembers",
  "DeafenMembers",
  "MoveMembers",
  "ManageChannels",
  "ManageRoles",
];

type Decision = { by: "server owner" | "Administrator" | "member overwrite" | "role overwrite" | "@everyone overwrite" | "server role" | "nothing"; roles?: Role[] };

function rolesOf(subject: Subject): Role[] {
  if (subject.kind !== "member") return subject.kind === "everyone" ? [subject.holder] : [subject.holder, subject.holder.guild.roles.everyone];
  return [...subject.holder.roles.cache.values()].sort((a, b) => b.position - a.position);
}

/** Discord's order: owner, Administrator, then the member's own overwrite, their roles' (allow beats deny), @everyone's, then the roles' server permissions */
function decide(subject: Subject, key: PermissionKey, channel: NonThread | null): Decision {
  const bit = P[key];
  const roles = rolesOf(subject);
  const guild = subject.holder.guild;
  if (subject.kind === "member" && subject.id === guild.ownerId) return { by: "server owner" };
  const admins = roles.filter((role) => role.permissions.has(P.Administrator, false));
  if (admins.length && key !== "Administrator") return { by: "Administrator", roles: admins };
  if (channel && "permissionOverwrites" in channel) {
    const overwrites = channel.permissionOverwrites.cache;
    const own = subject.kind === "member" ? overwrites.get(subject.id) : undefined;
    if (own && (own.allow.has(bit, false) || own.deny.has(bit, false))) return { by: "member overwrite" };
    const named = roles.filter((role) => role.id !== guild.id);
    const allowing = named.filter((role) => overwrites.get(role.id)?.allow.has(bit, false));
    if (allowing.length) return { by: "role overwrite", roles: allowing };
    const denying = named.filter((role) => overwrites.get(role.id)?.deny.has(bit, false));
    if (denying.length) return { by: "role overwrite", roles: denying };
    const everyone = overwrites.get(guild.id);
    if (everyone && (everyone.allow.has(bit, false) || everyone.deny.has(bit, false))) return { by: "@everyone overwrite" };
  }
  const giving = roles.filter((role) => role.permissions.has(bit, false));
  return giving.length ? { by: "server role", roles: giving } : { by: "nothing" };
}

const roleMention = (role: Role) => (role.id === role.guild.id ? "@everyone" : `<@&${role.id}>`);

const permissionsView = readTool<{ subject: string; channel: string }>({
  name: "permissions_view",
  group: "lookup",
  description:
    'Explain a member\'s or role\'s effective permissions, server-wide or in one channel, and which role or overwrite decides each one. Use it for "why can\'t X talk in #Y" or "what can the Helper role do".',
  inputSchema: toolSchema({
    subject: p.str('A member, a role or everyone (a mention, an id or the exact name). "" = the asker'),
    channel: p.str('A channel or category. "" = server-wide'),
  }),
  input: z.object({ subject: z.string().max(200), channel: z.string().max(200) }).strict(),
  modes: STAFF_ONLY,
  minRank: "mod",
  askerPerms: [],
  botPerms: [],
  commands: commandFamily("zaru"),
  async run(input, ctx) {
    const subject = await resolveSubject(ctx, input.subject);
    const who = subjectMention(subject);
    const places = new Places(ctx);
    const notes: string[] = [];
    if (subject.kind === "member") {
      const until = subject.holder.communicationDisabledUntilTimestamp;
      if (until && until > Date.now()) notes.push(`${who} is timed out until ${timeOf(until)}: until then they can only read, whatever the list says.`);
      if (subject.holder.pending) notes.push(`${who} hasn't passed the server's membership screening yet, so they can't write anywhere.`);
    }
    const names = subject.kind === "member" ? peopleBlock(ctx, [subject.holder]) : [];

    if (!input.channel.trim()) {
      const bits = subject.holder.permissions.bitfield | (subject.kind === "role" ? ctx.guild.roles.everyone.permissions.bitfield : 0n);
      const held = permissionKeysOf(bits);
      const rows = held.map((key) => {
        const decision = decide(subject, key, null);
        return lean({ permission: permissionWord(key), from: decision.roles?.length ? decision.roles.slice(0, 6).map(roleMention) : decision.by });
      });
      const danger = grantsDanger(bits).map(permissionWord);
      const owner = subject.kind === "member" && subject.id === ctx.guild.ownerId;
      return found({
        summary:
          owner || bits & P.Administrator
            ? `${who} ${owner ? "owns this server" : "has Administrator"}: every permission in every channel, and no channel setting can take any away.`
            : `${who} has ${count(held.length, "server-wide permission")}${danger.length ? `, including ${danger.slice(0, 6).join(", ")}${danger.length > 6 ? " and more" : ""}` : " and no staff power"}. Channels can still allow or deny them things.`,
        data: { subject: { kind: subject.kind, id: subject.id }, permissions: rows, ...(notes.length ? { notes } : {}) },
        untrusted: names,
      });
    }

    const channel = await resolvePlace(ctx, input.channel);
    places.add(channel);
    // a thread has its parent's permissions
    const base = (channel.isThread() ? channel.parent : channel) as NonThread | null;
    if (channel.isThread()) {
      if (base && (await mayOpen(ctx, base))) places.add(base);
      notes.push("A thread uses the permissions of the channel it is in; writing in it needs Send Messages in Threads.");
      if (channel.locked) notes.push(`This thread is locked: only people with Manage Threads can write in it, whatever the list says.${channel.archived ? " It is closed (archived) too, and only they can open it again." : ""}`);
    }
    const perms = channel.permissionsFor(subject.holder);
    const sees = await subjectSees(subject, channel);
    // only a private thread stays shut to someone who can see the channel it is in
    const uninvited = !sees && !!perms?.has(P.ViewChannel);
    if (!sees) notes.push(`${who} ${uninvited ? "isn't in this private thread, so they can't see it and" : "can't see the channel, so"} nothing else in the list works for them there.`);
    else if (channel.type === ChannelType.PrivateThread) notes.push(`${who} can open this private thread.`);
    if (isRoom(channel) && subject.kind === "member" && subject.holder.voice.channelId === channel.id) {
      const { serverMute, serverDeaf, suppress } = subject.holder.voice;
      if (serverMute) notes.push(`${who} is muted there by staff: nobody hears them until that is lifted, whatever the list says.`);
      if (serverDeaf) notes.push(`${who} is deafened there by staff: they hear nobody until that is lifted.`);
      if (suppress && channel.type === ChannelType.GuildStageVoice) notes.push(`${who} is in the audience of this stage: they can't speak until they are made a speaker.`);
    }
    const locked = base && "permissionsLocked" in base ? base.permissionsLocked : null;
    if (locked && base?.parent && (await mayOpen(ctx, base.parent))) {
      places.add(base.parent);
      notes.push(`This channel is synced with its category <#${base.parent.id}>, so its overwrites are the category's.`);
    }
    if (slowmodeOf(channel) > 0) notes.push(`Slowmode is ${slowmodeOf(channel)} s.`);
    const keys = isRoom(channel) ? VOICE_KEYS : TEXT_KEYS;
    const rows = keys.map((key) => {
      if (key === "ViewChannel" && uninvited) return lean({ permission: permissionWord(key), allowed: false, decidedBy: "not in this private thread" });
      const decision = decide(subject, key, base);
      return lean({ permission: permissionWord(key), allowed: !!perms?.has(P[key]), decidedBy: decision.by, roles: decision.roles?.slice(0, 6).map(roleMention) });
    });
    const blocked = rows.filter((row) => !row.allowed).length;
    return found({
      summary: `In <#${channel.id}>, ${who} ${sees ? "can see the channel" : "can't see the channel"} and has ${rows.length - blocked} of the ${rows.length} permissions listed.`,
      data: { subject: { kind: subject.kind, id: subject.id }, channelId: channel.id, permissions: rows, ...(notes.length ? { notes } : {}) },
      untrusted: names satisfies UntrustedText[],
      places,
    });
  },
});

export const CHANNEL_READS: readonly AnyAgentTool[] = [listChannels, channelInfo, whoCanSee, voiceOverview, permissionsView];
