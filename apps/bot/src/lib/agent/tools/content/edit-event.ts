// edit_event (channels-content.md §2.6): one field of a scheduled event, or its start, end or cancelling. Who may do it
// depends on the event: one ZARU made for the asker is theirs, any other takes Manage Events.
import { GuildScheduledEventEntityType, GuildScheduledEventStatus, type GuildScheduledEvent, type GuildScheduledEventEditOptions } from "discord.js";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { eventReminders } from "@knox/db";
import { isSafePublicUrl } from "../../../safe-url.js";
import { assetFromTurn } from "../../assets.js";
import { auditReason } from "../../audit.js";
import { ToolRefusal } from "../../errors.js";
import { checkPostText, requireChannelPerms } from "../../gate.js";
import { stepEffect } from "../../policy.js";
import { lowerEnum, p, toolSchema } from "../../registry.js";
import { channelKind, discordCode, requireSeen, resolveChannel } from "../../resolve.js";
import { label, quoted } from "../../sanitize.js";
import { sameJson } from "../../undo-kit.js";
import type { AgentTool, JsonObject, PermissionKey, Prepared, TargetRef, ToolContext, ToolOutcome } from "../../types.js";
import { MAX_AHEAD_MS, channelNeeds, fetchEvent } from "./events.js";
import { boundChannel, driftSince, parseWhen, plural, readUndo, requireLatest, requireServerPerms, shownLink, stamp } from "./shared.js";

const ACTIONS = ["edit", "start", "end", "cancel"] as const;
const SETTINGS = ["name", "description", "start_time", "length_minutes", "place", "image"] as const;
type Action = (typeof ACTIONS)[number];
type Setting = (typeof SETTINGS)[number];

/** a start this close to its time is what everyone expects */
const ON_TIME_MS = 30 * 60_000;
const MINUTE = 60_000;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const IMAGE_TYPES = ["image/png", "image/jpeg"];
const OVER = "That event is already over.";
const LINK = /^<?https:\/\/(?:\w+\.)?discord(?:app)?\.com\/events\/(\d{17,20})\/(\d{17,20})/i;

/** what can be put back; a step changes some of these */
const fieldsShape = z.object({ name: z.string(), description: z.string().nullable(), start: z.string(), end: z.string().nullable(), channel: z.string().nullable(), location: z.string().nullable() }).partial().strict();
type Fields = z.infer<typeof fieldsShape>;
const undoShape = z.object({ event: z.string(), before: fieldsShape, after: fieldsShape }).strict();

type EventInput = { event: string; action: Action; setting: Setting; value: string };
/** `image`: which picture, or "" */
type EventStep = { event: string; action: Action; fields: Fields; image: string };

// ───────────────────────────────────────────────────────────── the event

const iso = (at: number | null): string | null => (at === null ? null : new Date(at).toISOString());
/** Discord says "no description" in two ways */
const fieldsOf = (event: GuildScheduledEvent): Required<Fields> => ({
  name: event.name,
  description: event.description || null,
  start: iso(event.scheduledStartTimestamp) ?? "",
  end: iso(event.scheduledEndTimestamp),
  channel: event.channelId,
  location: event.entityMetadata?.location ?? null,
});
const pick = (all: Required<Fields>, like: Fields): Fields => Object.fromEntries(Object.keys(like).map((key) => [key, all[key as keyof Fields]]));

const isOver = (event: GuildScheduledEvent): boolean => event.status === GuildScheduledEventStatus.Completed || event.status === GuildScheduledEventStatus.Canceled;
const isRunning = (event: GuildScheduledEvent): boolean => event.status === GuildScheduledEventStatus.Active;

/** by link, id or exact name; an event in a channel the asker can't open answers as one that isn't there */
async function findEvent(ctx: ToolContext, ref: string): Promise<GuildScheduledEvent> {
  const raw = ref.trim();
  const link = LINK.exec(raw);
  if (link && link[1] !== ctx.guild.id) throw new ToolRefusal("not_found", "That link is to an event on another server.");
  const id = link?.[2] ?? (/^\d{17,20}$/.test(raw) ? raw : null);
  if (id) requireSeen(ctx, id);
  const all = await ctx.guild.scheduledEvents.fetch({ withUserCount: true }).catch(() => {
    throw new ToolRefusal("not_found", "I couldn't read the events right now; try again in a moment.");
  });
  const shown = all.filter((event) => !event.channelId || !!event.channel?.permissionsFor(ctx.member).has("ViewChannel"));
  const wanted = raw.toLowerCase();
  const hits = [...shown.values()].filter((event) => (id ? event.id === id : event.name.trim().toLowerCase() === wanted));
  if (!raw || !hits.length) throw new ToolRefusal("not_found", "I can't find that event; give its link, its id or its exact name.");
  if (hits.length > 1) {
    throw new ToolRefusal("ambiguous", `${hits.length} events are called that; which one?`, hits.slice(0, 10).map((event) => ({ id: event.id, label: label(event.name, 60), detail: event.scheduledStartTimestamp ? stamp(event.scheduledStartTimestamp) : undefined })));
  }
  return hits[0]!;
}

/** the permission this event takes from each side, on the server and in its channel */
async function requireMayChange(ctx: ToolContext, event: GuildScheduledEvent, channelId: string | null): Promise<void> {
  const isZarus = event.creatorId === ctx.me.id;
  const madeFor = isZarus ? await ctx.store.actions.creatorOf(ctx.guild.id, event.id).catch(() => null) : null;
  const needs: Record<"bot" | "asker", PermissionKey> = { bot: isZarus ? "CreateEvents" : "ManageEvents", asker: madeFor?.requesterId === ctx.member.id ? "CreateEvents" : "ManageEvents" };
  const places = [...new Set([event.channelId, channelId])].filter((id): id is string => id !== null);
  for (const who of ["asker", "bot"] as const) {
    requireServerPerms(ctx, [needs[who]], who);
    for (const id of places) {
      const channel = await boundChannel(ctx, id);
      await requireChannelPerms(ctx, channel, [needs[who], ...channelNeeds(channelKind(channel) === "stage").filter((perm) => perm !== "CreateEvents")], who);
    }
  }
}

// ───────────────────────────────────────────────────────────── one new value

/** a new start, checked: it moves the end along */
function movedTo(ctx: ToolContext, event: GuildScheduledEvent, start: Date): Fields {
  if (isRunning(event)) throw new ToolRefusal("invalid", "It's running already, so its start can't move.");
  if (start.getTime() < Date.now() + MINUTE) throw new ToolRefusal("invalid", "That start time is already past; events start at least a minute from now.");
  if (start.getTime() > ctx.askedAt + MAX_AHEAD_MS) throw new ToolRefusal("invalid", "Discord takes events up to five years ahead.");
  const end = event.scheduledEndTimestamp === null ? null : event.scheduledEndTimestamp + start.getTime() - event.scheduledStartTimestamp!;
  return { start: start.toISOString(), end: iso(end) };
}

/** a voice or stage channel, or else a place outside, which Discord wants an end time for */
async function placeOf(ctx: ToolContext, event: GuildScheduledEvent, value: string): Promise<Fields> {
  const channel = await resolveChannel(ctx, value, { kinds: ["voice", "stage"] }).catch((err: unknown) => {
    if (err instanceof ToolRefusal && err.code === "not_found" && !/^(?:<#|\d{17,20}$|https:\/\/\S*discord\S*\/channels\/)/i.test(value)) return null;
    throw err;
  });
  // an event outside has an end: named here, so that the Undo sets it too
  if (channel) return { channel: channel.id, location: null, ...(event.channelId ? {} : { end: iso(event.scheduledEndTimestamp) }) };
  if (value.length > 100) throw new ToolRefusal("invalid", "A place is 100 characters at most.");
  return { channel: null, location: checkPostText(ctx, value), end: iso(event.scheduledEndTimestamp ?? event.scheduledStartTimestamp! + 60 * MINUTE) };
}

async function imageOf(ctx: ToolContext, value: string): Promise<{ image: string; from: string }> {
  const own = ctx.attachments.some((a) => a.authorId === ctx.asker.userId && a.url === value);
  if (own || !value) return { image: String((await assetFromTurn(ctx, value, MAX_IMAGE_BYTES, IMAGE_TYPES)).attachment), from: "your attached picture" };
  if (!/^https:\/\//i.test(value) || !(await isSafePublicUrl(value))) throw new ToolRefusal("invalid", "The picture has to be a public https:// link, or one attached to your message.");
  return { image: value, from: `the picture at ${shownLink(value)}` };
}

type Edit = { fields: Fields; image?: string; did: string; text?: string };
async function editOf(ctx: ToolContext, event: GuildScheduledEvent, setting: Setting, raw: string): Promise<Edit> {
  const value = raw.trim();
  const it = `event ${event.id}`;
  switch (setting) {
    case "name":
      if (!value || value.length > 100) throw new ToolRefusal("invalid", "An event's name is 1 to 100 characters.");
      return { fields: { name: checkPostText(ctx, value) }, did: `rename ${it} to ${quoted(value)}`, text: value };
    case "description":
      if (value.length > 1_000) throw new ToolRefusal("invalid", "A description is 1000 characters at most.");
      return { fields: { description: value ? checkPostText(ctx, value) : null }, did: `${value ? "change" : "take away"} the description of ${it}`, ...(value ? { text: value } : {}) };
    case "start_time": {
      const start = parseWhen(value, "start");
      return { fields: movedTo(ctx, event, start), did: `move ${it} to ${stamp(start)}` };
    }
    case "length_minutes": {
      const minutes = /^\d+$/.test(value) ? Number(value) : 0;
      if (minutes < 15 || minutes > 10_080) throw new ToolRefusal("invalid", "Give the length in minutes, from 15 to 10080 (a week).");
      const end = event.scheduledStartTimestamp! + minutes * MINUTE;
      if (end <= Date.now()) throw new ToolRefusal("invalid", "It would be over already; end it instead.");
      return { fields: { end: iso(end) }, did: `make ${it} ${minutes} min long, until ${stamp(end)}` };
    }
    case "place": {
      if (!value) throw new ToolRefusal("invalid", "Say where it is: a voice or stage channel, or a place.");
      const fields = await placeOf(ctx, event, value);
      return { fields, did: `move ${it} to ${fields.channel ? `<#${fields.channel}>` : quoted(value)}`, ...(fields.location ? { text: fields.location } : {}) };
    }
    case "image": {
      const { image, from } = await imageOf(ctx, value);
      return { fields: {}, image, did: `change the picture of ${it} to ${from}` };
    }
  }
}

// ───────────────────────────────────────────────────────────── writing it

type AnyEdit = GuildScheduledEventEditOptions<GuildScheduledEventStatus, never>;
type Patch = Omit<AnyEdit, "status"> & { status?: GuildScheduledEventStatus };

function patchOf(ctx: ToolContext, fields: Fields): Patch {
  const { name, description, start, end, channel, location } = fields;
  const room = channel ? ctx.guild.channels.cache.get(channel) : null;
  const inRoom = room && channelKind(room) === "stage" ? GuildScheduledEventEntityType.StageInstance : GuildScheduledEventEntityType.Voice;
  return {
    ...(name === undefined ? {} : { name }),
    // Discord clears it with null, which discord.js passes on
    ...(description === undefined ? {} : { description: description as string }),
    ...(start === undefined ? {} : { scheduledStartTime: start }),
    ...(end === undefined ? {} : { scheduledEndTime: end as string }),
    ...(channel === undefined ? {} : channel === null ? { channel: null, entityType: GuildScheduledEventEntityType.External, entityMetadata: { location: location! } } : { channel, entityType: inRoom }),
  };
}

async function write(ctx: ToolContext, event: GuildScheduledEvent, patch: Patch, reason: string): Promise<GuildScheduledEvent> {
  const now = await ctx.guild.scheduledEvents.edit(event.id, { ...patch, reason } as AnyEdit).catch((err: unknown) => {
    if (discordCode(err) === 180_000) throw new ToolRefusal("drift", OVER);
    throw err;
  });
  // the reminder goes out again for the new time
  if (patch.scheduledStartTime) {
    await ctx.client.db
      .delete(eventReminders)
      .where(and(eq(eventReminders.eventId, event.id), eq(eventReminders.guildId, ctx.guild.id)))
      .catch((err: unknown) => ctx.log.warn({ err, eventId: event.id }, "the reminder of a moved event could not be reset"));
  }
  return now as GuildScheduledEvent;
}

// ───────────────────────────────────────────────────────────── the tool

const targetOf = (event: GuildScheduledEvent): TargetRef => ({ kind: "event", id: event.id, label: label(event.name, 60) });
const interested = (event: GuildScheduledEvent): string => `${plural(event.userCount ?? 0, "person").replace("persons", "people")} interested`;
/** which event this is, for people: its name is somebody's words */
const whichOne = (event: GuildScheduledEvent): string => `ℹ️ ${label(event.name, 100)}, ${stamp(event.scheduledStartTimestamp ?? 0)}, ${interested(event)}`;

const STATUS = { start: GuildScheduledEventStatus.Active, end: GuildScheduledEventStatus.Completed, cancel: GuildScheduledEventStatus.Canceled } as const;
const DONE = { start: "started", end: "ended", cancel: "cancelled" } as const;

/** start, end and cancel: what Discord allows from here, and how much it takes away */
function statusStep(event: GuildScheduledEvent, action: Exclude<Action, "edit">): Pick<Prepared, "summary" | "risk" | "irreversible" | "effect"> {
  if (action === "end" && !isRunning(event)) throw new ToolRefusal("invalid", "It hasn't started; cancel it instead.");
  if (action === "cancel" && isRunning(event)) throw new ToolRefusal("invalid", "It's running; end it instead.");
  if (action === "start" && isRunning(event)) throw new ToolRefusal("invalid", "It's running already.");
  const early = action === "start" && event.scheduledStartTimestamp! - Date.now() > ON_TIME_MS;
  return {
    summary: `${action} event ${event.id} (${interested(event)})`,
    risk: action !== "start" || early ? "confirm" : "low",
    irreversible: action === "start" ? "Discord can't unstart it" : "it can't be opened again",
    effect: stepEffect({ destroys: action !== "start" }),
  };
}

export const editEvent: AgentTool<EventInput, EventStep> = {
  name: "edit_event",
  group: "events",
  description: "Change one thing about a scheduled event, or start, end or cancel it. Moving the start keeps the length. Ending, cancelling and an early start go on the card.",
  inputSchema: toolSchema({
    event: p.str("Its id, link or exact name"),
    action: p.str("cancel: before it starts; end: once it runs", ACTIONS),
    setting: p.str("For edit; else name", SETTINGS),
    value: p.str("For edit. start_time: ISO 8601 with offset; place: a voice or stage channel, or a place; image: a link, or empty for the attached picture. Else empty"),
  }),
  input: z.object({ event: z.string().max(200), action: lowerEnum(ACTIONS), setting: lowerEnum(SETTINGS), value: z.string().max(2_000) }).strict(),
  modes: ["agent"],
  minRank: "admin",
  // Create Events or Manage Events: it depends on who made the event
  askerPerms: [],
  botPerms: [],
  risk: "low",
  commands: [],
  targetRule: "none",
  status: () => "Changing an event",
  async prepare(input, ctx) {
    const { action } = input;
    const event = await findEvent(ctx, input.event);
    await requireMayChange(ctx, event, null);
    if (isOver(event)) throw new ToolRefusal("invalid", OVER);
    const step = { targets: [targetOf(event)], warnings: [whichOne(event), ...(event.recurrenceRule && action !== "start" && action !== "end" ? ["It repeats, and this changes every one of them."] : [])] };
    if (action !== "edit") return { ...step, input: { event: event.id, action, fields: {}, image: "" }, ...statusStep(event, action) };
    const edit = await editOf(ctx, event, input.setting, input.value);
    if (edit.fields.channel) await requireMayChange(ctx, event, edit.fields.channel);
    if (!edit.image && sameJson(pick(fieldsOf(event), edit.fields), edit.fields)) throw new ToolRefusal("invalid", "Nothing to change: it is that way already.");
    return { ...step, input: { event: event.id, action, fields: edit.fields, image: edit.image ?? "" }, summary: `${edit.did} (${interested(event)})`, risk: "low", ...(edit.text ? { text: edit.text } : {}), effect: stepEffect({}) };
  },
  async execute({ input, summary }, ctx): Promise<ToolOutcome> {
    const event = await fetchEvent(ctx, input.event);
    const reason = auditReason(ctx.auditReason);
    const places = event.channelId ? { sourceChannelIds: [event.channelId] } : {};
    if (input.action !== "edit") {
      const before = fieldsOf(event);
      await write(ctx, event, { status: STATUS[input.action] }, reason);
      const isStage = input.action === "start" && event.entityType === GuildScheduledEventEntityType.StageInstance;
      return { ok: true, summary: `${DONE[input.action]} event ${event.id}${isStage ? "; someone has to speak within a few minutes, or Discord closes the stage" : ""}`, sensitive: false, ...places, ...(input.action === "start" ? {} : { snapshot: before as JsonObject }) };
    }
    const image = input.image ? (await assetFromTurn(ctx, input.image, MAX_IMAGE_BYTES, IMAGE_TYPES)).attachment : null;
    const before = pick(fieldsOf(event), input.fields);
    const now = await write(ctx, event, { ...patchOf(ctx, input.fields), ...(image ? { image } : {}) }, reason);
    return {
      ok: true,
      summary: `done: ${summary}`,
      sensitive: false,
      ...places,
      ...(image ? {} : { undo: { tool: "edit_event", data: { event: event.id, before, after: pick(fieldsOf(now), input.fields) }, summary: `put event ${event.id} back the way it was`, fidelity: "full" as const } }),
    };
  },
  async prepareUndo(data, ctx): Promise<Prepared> {
    const { event: id, before, after } = readUndo(undoShape, data);
    const event = await fetchEvent(ctx, id);
    if (isOver(event)) throw new ToolRefusal("drift", OVER);
    if (!sameJson(pick(fieldsOf(event), after), after)) throw driftSince("someone changed that event");
    if (before.start) movedTo(ctx, event, new Date(before.start));
    await requireMayChange(ctx, event, before.channel ?? null);
    await requireLatest(ctx, [id]);
    return { input: data as JsonObject, summary: `put event ${id} back the way it was`, risk: "low", targets: [targetOf(event)], warnings: [whichOne(event)], effect: stepEffect({ restores: true }) };
  },
  async undo(prepared, ctx): Promise<ToolOutcome> {
    const { event: id, before } = readUndo(undoShape, prepared.input);
    await write(ctx, await fetchEvent(ctx, id), patchOf(ctx, before), auditReason(ctx.auditReason, "undo"));
    return { ok: true, summary: `put event ${id} back the way it was`, sensitive: false };
  },
};

export const EDIT_EVENT_TOOLS = [editEvent];
