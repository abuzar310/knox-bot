// create_event (design.md §2.5): a Discord scheduled event in a voice or stage channel, or somewhere else. Creating
// one needs Create Events, for the asker and for ZARU.
import { GuildScheduledEventEntityType, GuildScheduledEventPrivacyLevel, GuildScheduledEventStatus, type GuildScheduledEvent } from "discord.js";
import { z } from "zod";
import { ToolRefusal } from "../../errors.js";
import { checkPostText, requireChannelPerms } from "../../gate.js";
import { stepEffect } from "../../policy.js";
import { p, toolSchema } from "../../registry.js";
import { channelKind, discordCode, resolveChannel } from "../../resolve.js";
import { label } from "../../sanitize.js";
import type { AgentTool, JsonObject, PermissionKey, Prepared, ToolContext, ToolOutcome } from "../../types.js";
import { RESTORES, driftSince, parseWhen, readUndo, requireLatest, rowTarget, shortHash, stamp } from "./shared.js";

type CreateEventInput = { name: string; start: string; minutes: number; channel: string; location: string; description: string };
type CreateEventPlan = { name: string; startAt: string; endAt: string; channelId: string | null; stage: boolean; location: string | null; description: string | null };

/** what Discord asks for in the channel: a stage event is started by its moderators */
export const channelNeeds = (stage: boolean): PermissionKey[] => ["ViewChannel", "Connect", "CreateEvents", ...(stage ? (["ManageChannels", "MuteMembers", "MoveMembers"] as const) : [])];

/** the event as Discord made it; an older action's undo has no name or description */
const undoSchema = z.object({ eventId: z.string(), startAt: z.string(), name: z.string().optional(), description: z.string().nullable().optional() }).strict();

/** Discord takes events up to five years ahead */
export const MAX_AHEAD_MS = 5 * 365 * 86_400_000;

export async function fetchEvent(ctx: ToolContext, id: string): Promise<GuildScheduledEvent> {
  try {
    return await ctx.guild.scheduledEvents.fetch({ guildScheduledEvent: id, force: true });
  } catch (err) {
    if (discordCode(err) === 10070) throw new ToolRefusal("drift", "That event is already gone.");
    throw new ToolRefusal("not_found", "I couldn't check that event right now; try again in a moment.");
  }
}

export const createEvent: AgentTool<CreateEventInput, CreateEventPlan> = {
  name: "create_event",
  group: "events",
  description:
    "Create a Discord scheduled event: name, start time (ISO 8601 with offset, from the time in zaru_context), length in minutes, a voice or stage channel or an outside location, and a description.",
  inputSchema: toolSchema({
    name: p.str("The event's name, up to 100 characters"),
    start: p.str("When it starts, ISO 8601 with its UTC offset, like 2026-08-14T18:00:00+02:00"),
    minutes: p.int("How long it lasts in minutes: 15 to 10080 (a week). 60 if the asker gave no length"),
    channel: p.str("The voice or stage channel it happens in: a mention, id or name. Empty when it's somewhere else"),
    location: p.str("Where it happens when it isn't in a voice channel: a place, a link or a text channel. Empty with a channel"),
    description: p.str("What it is about, up to 1000 characters; empty for none"),
  }),
  input: z
    .object({
      name: z.string().trim().min(1, "the event needs a name").max(100, "at most 100 characters"),
      start: z.string().max(60),
      minutes: z.number().int().min(15, "at least 15 minutes").max(10_080, "at most 10080 minutes (a week)"),
      channel: z.string().max(200),
      location: z.string().trim().max(100, "at most 100 characters"),
      description: z.string().max(1_000, "at most 1000 characters"),
    })
    .strict(),
  modes: ["agent"],
  minRank: "admin",
  askerPerms: ["CreateEvents"],
  botPerms: ["CreateEvents"],
  risk: "low",
  commands: [],
  targetRule: "none",
  status: () => "Creating an event",
  async prepare(input, ctx) {
    const start = parseWhen(input.start, "start");
    // measured from the request, so the check right before it runs gives the same answer
    if (start.getTime() < Date.now() + 60_000) throw new ToolRefusal("invalid", "That start time is already past; events start at least a minute from now.");
    if (start.getTime() > ctx.askedAt + MAX_AHEAD_MS) throw new ToolRefusal("invalid", "Discord takes events up to five years ahead.");
    const end = new Date(start.getTime() + input.minutes * 60_000);
    if (!!input.channel.trim() === !!input.location) throw new ToolRefusal("invalid", "Give either a voice or stage channel, or a location, and leave the other one empty.");
    const text = [input.name, input.location, input.description.trim()].filter(Boolean).join("\n");
    checkPostText(ctx, text);
    let channelId: string | null = null;
    let stage = false;
    if (input.channel.trim()) {
      const channel = await resolveChannel(ctx, input.channel, { kinds: ["voice", "stage"] });
      stage = channelKind(channel) === "stage";
      await requireChannelPerms(ctx, channel, channelNeeds(stage));
      channelId = channel.id;
    }
    const where = channelId ? `<#${channelId}>` : "an outside location";
    return {
      input: { name: input.name, startAt: start.toISOString(), endAt: end.toISOString(), channelId, stage, location: input.location || null, description: input.description.trim() || null },
      summary: `create an event in ${where}, starting ${stamp(start)} for ${input.minutes} min`,
      risk: "low",
      targets: [rowTarget(ctx, `event:${shortHash(`${input.name}|${start.toISOString()}|${channelId ?? input.location}`)}`, input.name, channelId ?? undefined)],
      text,
      effect: stepEffect({}),
    };
  },
  async execute({ input }, ctx) {
    const event = await ctx.guild.scheduledEvents.create({
      name: input.name,
      scheduledStartTime: new Date(input.startAt),
      scheduledEndTime: new Date(input.endAt),
      privacyLevel: GuildScheduledEventPrivacyLevel.GuildOnly,
      entityType: !input.channelId ? GuildScheduledEventEntityType.External : input.stage ? GuildScheduledEventEntityType.StageInstance : GuildScheduledEventEntityType.Voice,
      ...(input.channelId ? { channel: input.channelId } : { entityMetadata: { location: input.location! } }),
      ...(input.description ? { description: input.description } : {}),
      reason: ctx.auditReason,
    }).catch((err: unknown) => {
      if (discordCode(err) === 30038) throw new ToolRefusal("limit", "This server already has 100 planned events, Discord's limit; one has to go first.");
      throw err;
    });
    const url = `https://discord.com/events/${ctx.guild.id}/${event.id}`;
    return {
      ok: true,
      summary: `created an event for ${stamp(new Date(input.startAt))}: ${url}`,
      data: { event_id: event.id, link: url },
      sensitive: false,
      ...(input.channelId ? { sourceChannelIds: [input.channelId] } : {}),
      created: [{ kind: "event", name: input.name, id: event.id }],
      undo: { tool: "create_event", data: { eventId: event.id, startAt: input.startAt, name: event.name, description: event.description || null }, summary: "delete the event ZARU created", fidelity: "full" },
    };
  },
  async prepareUndo(data, ctx): Promise<Prepared> {
    const { eventId, startAt, name, description } = readUndo(undoSchema, data);
    const event = await fetchEvent(ctx, eventId);
    if (event.creatorId !== ctx.me.id) throw new ToolRefusal("drift", "That event isn't ZARU's.");
    const started = event.status !== GuildScheduledEventStatus.Scheduled || (event.scheduledStartTimestamp !== null && event.scheduledStartTimestamp <= Date.now());
    if (started) throw new ToolRefusal("drift", "That event has already started, so I won't delete it.");
    const seconds = (at: number | null) => Math.floor((at ?? 0) / 1000);
    const changed =
      seconds(event.scheduledStartTimestamp) !== seconds(Date.parse(startAt)) ||
      (name !== undefined && event.name !== name) ||
      (description !== undefined && (event.description || null) !== description);
    if (changed) throw driftSince("someone changed that event");
    await requireLatest(ctx, [eventId]);
    return {
      input: { eventId } as JsonObject,
      summary: `delete event ${eventId}`,
      risk: "low",
      targets: [{ kind: "event", id: eventId, label: label(event.name, 60) }],
      effect: RESTORES(),
    };
  },
  async undo(prepared, ctx): Promise<ToolOutcome> {
    const { eventId } = prepared.input as { eventId: string };
    await ctx.guild.scheduledEvents.delete(eventId);
    return { ok: true, summary: "deleted the event ZARU created", sensitive: false };
  },
};
