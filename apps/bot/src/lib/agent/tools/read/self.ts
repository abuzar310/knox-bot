// The asker's own reminders and notes, and this server's facts (design.md §2.2). Every query names the guild and the
// person, so an id from another member or another server never matches. Undo is offered to the person it belongs to.
import { ChannelType, PermissionFlagsBits, type GuildBasedChannel } from "discord.js";
import { and, asc, eq } from "drizzle-orm";
import { z } from "zod";
import { reminders } from "@knox/db";
import { ToolRefusal } from "../../errors.js";
import { checkPostText, commandFamily, contextConfig, memberCanView, nonStaffCanView } from "../../gate.js";
import { stepEffect } from "../../policy.js";
import { lowerEnum, p, toolSchema } from "../../registry.js";
import type { AgentTool, AnyAgentTool, JsonObject, JsonValue, MemoryAudience, MemoryRow, Prepared, TargetRef, ToolContext, ToolOutcome, UntrustedText } from "../../types.js";
import { BOTH_MODES, DAY_MS, Places, STAFF_ONLY, blocksOf, cachedMembers, count, flat, found, iso, lean, ofGuild, peopleBlock, placeFinder, stamp, timeOf } from "./common.js";

const P = PermissionFlagsBits;

export const MAX_REMINDERS = 10;
export const MAX_MEMORIES = 30;
export const MAX_FACTS = 100;
const REMINDER_TEXT = 500;
const MEMORY_TEXT = 300;
const FACT_TEXT = 500;
/** what a list of facts may hold in all, each with its id, author and date; the loop cuts a result's data at 24,000 characters */
const FACTS_CHARS = 20_000;
const MAX_AHEAD_MS = 366 * DAY_MS;

/**
 * The channelId of a reminder that must arrive as a direct message: the asker (or ZARU) can't write in the channel it
 * was asked in, it is an announcement or rules channel, or it was asked in private. The reminder job sends these to
 * the member instead of a channel.
 */
export const REMINDER_DM_CHANNEL = "dm";

type ReminderRow = typeof reminders.$inferSelect;

/** what these tools bind: rows of their own, never a member id, so "a newer action touched them" stays about real actions */
function rowTarget(kind: string, id: string | number, label: string): TargetRef {
  return { kind: "zaru_row", id: `${kind}:${id}`, label };
}

const NOTHING = stepEffect({ fanout: 0 });
const ONE = stepEffect({ fanout: 1 });

function asObject(data: JsonValue): Record<string, JsonValue> {
  return data && typeof data === "object" && !Array.isArray(data) ? data : {};
}

function unreadable(): ToolRefusal {
  return new ToolRefusal("unsupported", "That can't be undone.");
}

/** a member's own things are undone by that member only, whoever presses the button */
function requireOwner(ctx: ToolContext, data: Record<string, JsonValue>): void {
  if (data.userId !== ctx.member.id) throw new ToolRefusal("self", "Only the person it belongs to can undo that.");
}

function requireId(id: number, what: string): void {
  if (id < 1) throw new ToolRefusal("invalid", `Say which ${what}: give its id from list.`);
}

// ───────────────────────────────────────────────────────────── my_reminders

type RemindersInput = { action: "create" | "list" | "cancel"; text: string; when: string; minutes: number; id: number };
type RemindersStep =
  | { action: "list" }
  | { action: "create"; text: string; fireAt: string; channelId: string }
  | { action: "cancel"; id: number };

const ISO_WITH_OFFSET = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,6})?)?(?:Z|[+-]\d{2}:?\d{2})$/i;

function dueAt(input: RemindersInput, ctx: ToolContext): Date {
  const when = input.when.trim();
  if (when && input.minutes) throw new ToolRefusal("invalid", 'Give either when or minutes, not both (the other one stays "" or 0).');
  if (!when && !input.minutes) throw new ToolRefusal("invalid", "Say when: a date-time in when, or minutes from now.");
  if (when && !ISO_WITH_OFFSET.test(when)) throw new ToolRefusal("invalid", "Write when as an ISO 8601 date-time with its offset, like 2026-12-24T18:30:00+05:30.");
  // minutes count from the request, so a reminder approved a little later still comes at the time that was asked for
  const at = when ? Date.parse(when) : ctx.askedAt + input.minutes * 60_000;
  if (!Number.isFinite(at)) throw new ToolRefusal("invalid", "That isn't a real date and time.");
  if (at <= Date.now()) throw new ToolRefusal("invalid", "That time has already passed.");
  if (at > Date.now() + MAX_AHEAD_MS) throw new ToolRefusal("limit", "I can only remind you up to a year ahead.");
  return new Date(at);
}

async function ownReminders(ctx: ToolContext): Promise<ReminderRow[]> {
  const rows = await ctx.client.db
    .select()
    .from(reminders)
    .where(and(eq(reminders.guildId, ctx.guild.id), eq(reminders.userId, ctx.member.id)))
    .orderBy(asc(reminders.fireAt));
  return ofGuild(ctx, rows)
    .filter((row) => row.userId === ctx.member.id)
    .sort((a, b) => a.fireAt.getTime() - b.fireAt.getTime());
}

/** can they write there themselves: only then may ZARU post their reminder there */
async function mayPostIn(ctx: ToolContext, channel: GuildBasedChannel): Promise<boolean> {
  if (ctx.member.isCommunicationDisabled()) return false;
  const key = channel.isThread() ? P.SendMessagesInThreads : P.SendMessages;
  for (const member of [ctx.member, ctx.me]) if (!(await memberCanView(member, channel)) || !channel.permissionsFor(member)?.has(key)) return false;
  return !(channel.isThread() && channel.locked);
}

/** the channel the reminder is posted in, or REMINDER_DM_CHANNEL */
async function deliveryFor(ctx: ToolContext): Promise<string> {
  const { rulesChannelId, announcementsChannelId } = ctx.settings.features;
  const channel = ctx.channel as GuildBasedChannel;
  const parent = channel.isThread() ? channel.parentId : null;
  const official = [rulesChannelId, announcementsChannelId, ctx.guild.rulesChannelId].filter((id) => id && (id === channel.id || id === parent)).length > 0;
  // a reminder asked for in private is not read out in the channel
  if (official || channel.type === ChannelType.GuildAnnouncement || channel.type === ChannelType.AnnouncementThread || ctx.replyVisibility === "private") return REMINDER_DM_CHANNEL;
  return (await mayPostIn(ctx, channel)) ? channel.id : REMINDER_DM_CHANNEL;
}

function requireRoom(rows: readonly unknown[]): void {
  if (rows.length >= MAX_REMINDERS) throw new ToolRefusal("limit", `You already have ${MAX_REMINDERS} reminders here, which is the most; cancel one first.`);
}

const placeOf = (channelId: string) => (channelId === REMINDER_DM_CHANNEL ? "by direct message" : `in <#${channelId}>`);

async function addReminder(ctx: ToolContext, row: { text: string; fireAt: Date; channelId: string }): Promise<number> {
  const [made] = await ctx.client.db
    .insert(reminders)
    .values({ guildId: ctx.guild.id, userId: ctx.member.id, channelId: row.channelId, text: row.text, fireAt: row.fireAt })
    .returning({ id: reminders.id });
  if (!made) throw new Error("the reminder was not saved");
  return made.id;
}

async function dropReminder(ctx: ToolContext, id: number): Promise<ReminderRow | null> {
  const [gone] = await ctx.client.db
    .delete(reminders)
    .where(and(eq(reminders.id, id), eq(reminders.guildId, ctx.guild.id), eq(reminders.userId, ctx.member.id)))
    .returning();
  return gone ?? null;
}

const reminderTarget = (id: number) => rowTarget("reminder", id, `reminder #${id}`);
/** one step at a time per person, so two at once can't both take the last place */
const reminderList = (ctx: ToolContext) => rowTarget("reminders", `${ctx.guild.id}:${ctx.member.id}`, "your reminders");

const myReminders: AgentTool<RemindersInput, RemindersStep> = {
  name: "my_reminders",
  group: "knowledge",
  description:
    "Reminders for the asker only. create: remind them later in this channel (when = ISO 8601 date-time with offset from zaru_context, or minutes from now; a length of time in any language, such as \"in half an hour\", is minutes and needs no time zone). list: show theirs. cancel: remove one by id. What and when may come from the conversation: \"10 min before\" counts back from the event itself, also when it changes a reminder you already set. Never use it to message other people.",
  inputSchema: toolSchema({
    action: p.str("What to do", ["create", "list", "cancel"]),
    text: p.str('create: what to remind them about, in their words; else ""'),
    when: p.str('create: ISO 8601 date-time with offset; "" when minutes is used. A clock time without am/pm belongs to the plan it is for: work out first when that is (dinner at 8 is 8 pm)'),
    minutes: p.int("create: minutes from now (0-525600); 0 when when is used"),
    id: p.int("cancel: the reminder's id; else 0"),
  }),
  input: z.object({ action: lowerEnum(["create", "list", "cancel"]), text: z.string().max(2_000), when: z.string().max(40), minutes: z.number().int().min(0).max(525_600), id: z.number().int().min(0).max(2_147_483_647) }).strict(),
  strict: true,
  modes: BOTH_MODES,
  minRank: "member",
  askerPerms: [],
  botPerms: [],
  risk: "low",
  commands: [],
  targetRule: "self_only",
  async prepare(input, ctx): Promise<Prepared<RemindersStep>> {
    const me = ctx.member.id;
    if (input.action === "list") return { input: { action: "list" }, summary: `list <@${me}>'s reminders`, risk: "low", targets: [], effect: NOTHING };
    const rows = await ownReminders(ctx);
    if (input.action === "cancel") {
      requireId(input.id, "reminder");
      if (!rows.some((row) => row.id === input.id)) throw new ToolRefusal("not_found", `You have no reminder #${input.id} here (list shows yours).`);
      return { input: { action: "cancel", id: input.id }, summary: `cancel <@${me}>'s reminder #${input.id}`, risk: "low", targets: [reminderTarget(input.id)], effect: ONE };
    }
    const length = input.text.trim().length;
    if (!length) throw new ToolRefusal("invalid", "Say what to remind you about.");
    if (length > REMINDER_TEXT) throw new ToolRefusal("limit", `A reminder can be ${REMINDER_TEXT} characters at most; this is ${length}.`);
    const text = checkPostText(ctx, input.text);
    const fireAt = dueAt(input, ctx);
    requireRoom(rows);
    const channelId = await deliveryFor(ctx);
    return {
      input: { action: "create", text, fireAt: fireAt.toISOString(), channelId },
      summary: `remind <@${me}> ${stamp(fireAt)} ${placeOf(channelId)}`,
      risk: "low",
      targets: [reminderList(ctx)],
      text,
      effect: ONE,
    };
  },
  async execute({ input }, ctx): Promise<ToolOutcome> {
    const me = ctx.member.id;
    if (input.action === "create") {
      const fireAt = new Date(input.fireAt);
      const id = await addReminder(ctx, { text: input.text, fireAt, channelId: input.channelId });
      return {
        ok: true,
        summary: `Reminder #${id} is set for ${stamp(fireAt)}, ${placeOf(input.channelId)}.`,
        data: { id, at: timeOf(fireAt)!, byDirectMessage: input.channelId === REMINDER_DM_CHANNEL },
        undo: { tool: "my_reminders", data: { op: "drop", userId: me, id }, summary: `cancel reminder #${id}`, fidelity: "full" },
      };
    }
    if (input.action === "cancel") {
      const gone = await dropReminder(ctx, input.id);
      if (!gone) throw new ToolRefusal("not_found", `Reminder #${input.id} is already gone.`);
      return {
        ok: true,
        summary: `Reminder #${input.id} is cancelled; it would have come ${stamp(gone.fireAt)}.`,
        data: { id: input.id },
        undo: { tool: "my_reminders", data: { op: "restore", userId: me, text: gone.text, fireAt: gone.fireAt.toISOString(), channelId: gone.channelId }, summary: `set reminder #${input.id} again`, fidelity: "full" },
      };
    }
    const rows = await ownReminders(ctx);
    const places = new Places(ctx);
    const find = placeFinder(ctx);
    const listed: JsonObject[] = [];
    for (const row of rows) {
      const channel = row.channelId === REMINDER_DM_CHANNEL ? null : await find(row.channelId);
      if (channel) places.add(channel);
      listed.push(lean({ id: row.id, at: stamp(row.fireAt), atIso: iso(row.fireAt), in: channel ? `<#${channel.id}>` : row.channelId === REMINDER_DM_CHANNEL ? "direct message" : undefined }));
    }
    return {
      ...found({
        summary: rows.length ? `${count(rows.length, "reminder")} waiting, the next one first (at most ${MAX_REMINDERS}).` : "No reminders are waiting.",
        data: { reminders: listed },
        // the texts may have been set by a slash command or in a turn that read others' words, and no row says which
        untrusted: blocksOf("memory", rows.map((row) => `reminder ${row.id}: ${flat(row.text, REMINDER_TEXT)}`)),
        places,
      }),
      // an empty list tells nobody anything
      sensitive: rows.length > 0,
    };
  },
  async prepareUndo(raw, ctx): Promise<Prepared> {
    const data = asObject(raw);
    requireOwner(ctx, data);
    if (data.op === "drop" && typeof data.id === "number") {
      const id = data.id;
      if (!(await ownReminders(ctx)).some((row) => row.id === id)) throw new ToolRefusal("drift", `Reminder #${id} is already gone: it was sent or cancelled.`);
      return { input: { op: "drop", id }, summary: `cancel <@${ctx.member.id}>'s reminder #${id}`, risk: "low", targets: [reminderTarget(id)], effect: ONE };
    }
    if (data.op === "restore" && typeof data.text === "string" && typeof data.fireAt === "string" && typeof data.channelId === "string") {
      const fireAt = new Date(data.fireAt);
      if (!(fireAt.getTime() > Date.now())) throw new ToolRefusal("drift", "The time of that reminder has passed since.");
      requireRoom(await ownReminders(ctx));
      return { input: { op: "restore", text: data.text, fireAt: data.fireAt, channelId: data.channelId }, summary: `set <@${ctx.member.id}>'s reminder for ${stamp(fireAt)} again`, risk: "low", targets: [reminderList(ctx)], effect: ONE };
    }
    throw unreadable();
  },
  async undo({ input }, ctx): Promise<ToolOutcome> {
    const step = asObject(input);
    if (step.op === "drop") {
      if (!(await dropReminder(ctx, Number(step.id)))) throw new ToolRefusal("drift", `Reminder #${String(step.id)} is already gone.`);
      return { ok: true, summary: `Reminder #${String(step.id)} is cancelled.` };
    }
    const id = await addReminder(ctx, { text: String(step.text), fireAt: new Date(String(step.fireAt)), channelId: String(step.channelId) });
    return { ok: true, summary: `The reminder is set again, as #${id}.`, data: { id } };
  },
  // staff can read the ledger: a personal reminder's text stays out of it
  redact: (step) => (step.action === "create" ? { action: "create", fireAt: step.fireAt, channelId: step.channelId, length: step.text.length } : step),
};

// ───────────────────────────────────────────────────────────── shared by both kinds of notes

function noteText(ctx: ToolContext, raw: string, max: number, empty: string): string {
  const text = flat(raw, 4_000);
  if (!text) throw new ToolRefusal("invalid", empty);
  if (text.length > max) throw new ToolRefusal("limit", `That is ${text.length} characters; one note can be ${max} at most. Make it shorter.`);
  checkPostText(ctx, raw);
  return text;
}

const sameText = (a: string, b: string) => flat(a, 4_000).toLowerCase() === flat(b, 4_000).toLowerCase();

/** everything a removed note needs to come back as it was, whoever wrote it */
function noteData(row: MemoryRow): JsonObject {
  return { text: row.text, authorId: row.authorId, audience: row.audience, originTainted: row.originTainted, sourceMessageId: row.sourceMessageId };
}

type NoteBack = { text: string; authorId: string; audience: MemoryAudience; originTainted: boolean; sourceMessageId: string | null };

function noteFrom(data: Record<string, JsonValue>): NoteBack | null {
  if (typeof data.text !== "string" || typeof data.authorId !== "string") return null;
  return {
    text: data.text,
    authorId: data.authorId,
    audience: data.audience === "public" ? "public" : "staff",
    originTainted: data.originTainted !== false,
    sourceMessageId: typeof data.sourceMessageId === "string" ? data.sourceMessageId : null,
  };
}

function notesFrom(data: Record<string, JsonValue>): NoteBack[] {
  const notes = Array.isArray(data.notes) ? data.notes.map((one) => noteFrom(asObject(one))) : [];
  if (!notes.length || notes.includes(null)) throw unreadable();
  return notes as NoteBack[];
}

// ───────────────────────────────────────────────────────────── my_memory

/** goes with every "no notes", which isn't "nothing is saved" */
const ONLY_NOTES = " Notes are only what someone asked me to remember. Levels, coins, cases and recent questions are stored too, separately: asked what is stored about them, say that first, never that nothing is.";

type MemoryInput = { action: "remember" | "forget" | "forget_all" | "list"; text: string; id: number };
type MemoryStep = { action: "list" } | { action: "remember"; text: string } | { action: "forget"; id: number } | { action: "forget_all"; ids: number[] };

const memoryTarget = (id: number) => rowTarget("memory", id, `note #${id}`);
const memoryList = (ctx: ToolContext) => rowTarget("memories", `${ctx.guild.id}:${ctx.member.id}`, "your notes");

/** the asker's own notes and nobody else's: by guild, scope and subject */
async function ownMemories(ctx: ToolContext): Promise<MemoryRow[]> {
  const rows = await ctx.store.memories.list(ctx.guild.id, "self", ctx.member.id, { limit: MAX_MEMORIES * 2 });
  return ofGuild(ctx, rows).filter((row) => row.scope === "self" && row.subjectId === ctx.member.id);
}

async function memoryToForget(ctx: ToolContext, input: MemoryInput): Promise<MemoryRow> {
  const rows = await ownMemories(ctx);
  if (input.id > 0) {
    const row = rows.find((one) => one.id === input.id);
    if (!row) throw new ToolRefusal("not_found", `You have no note #${input.id} (list shows yours).`);
    return row;
  }
  const words = flat(input.text, 300).toLowerCase();
  if (!words) throw new ToolRefusal("invalid", "Say which note to forget: its id, or words from it.");
  const same = rows.filter((row) => sameText(row.text, words));
  const hits = same.length ? same : rows.filter((row) => words.split(" ").every((word) => row.text.toLowerCase().includes(word)));
  if (hits.length === 1) return hits[0]!;
  if (hits.length > 1) throw new ToolRefusal("ambiguous", `${hits.length} of your notes fit that; which one?`, hits.slice(0, 10).map((row) => ({ id: String(row.id), label: flat(row.text, 80) })));
  throw new ToolRefusal("not_found", "None of your notes has those words (list shows them).");
}

async function requireMemoryRoom(ctx: ToolContext, notes = 1): Promise<void> {
  if ((await ctx.store.memories.count(ctx.guild.id, "self", ctx.member.id)) + notes > MAX_MEMORIES) throw new ToolRefusal("limit", `I already keep ${MAX_MEMORIES} notes about you, which is the most; forget one first.`);
}

async function saveMemory(ctx: ToolContext, note: NoteBack): Promise<MemoryRow> {
  return ctx.store.memories.add({ guildId: ctx.guild.id, scope: "self", subjectId: ctx.member.id, ...note });
}

const myMemory: AgentTool<MemoryInput, MemoryStep> = {
  name: "my_memory",
  group: "knowledge",
  description:
    "Personal notes about the asker that you use in their later conversations (where they're from, their main game, what to call them). remember: save one short fact they asked you to remember. forget: remove one (by id or words). forget_all: remove every one. list: show what you remember about them. Only facts about the asker themselves that they asked you to keep, never about other people, and never your own guesses about anyone's age, gender, location, health or other private traits.",
  inputSchema: toolSchema({
    action: p.str("What to do", ["remember", "forget", "forget_all", "list"]),
    text: p.str('remember: the one fact, at most 300 characters; forget: words from the note when you don\'t have its id; else ""'),
    id: p.int("forget: the note's id; else 0"),
  }),
  input: z.object({ action: lowerEnum(["remember", "forget", "forget_all", "list"]), text: z.string().max(2_000), id: z.number().int().min(0).max(2_147_483_647) }).strict(),
  strict: true,
  modes: BOTH_MODES,
  minRank: "member",
  askerPerms: [],
  botPerms: [],
  risk: "low",
  commands: [],
  targetRule: "self_only",
  async prepare(input, ctx): Promise<Prepared<MemoryStep>> {
    const me = ctx.member.id;
    if (input.action === "list") return { input: { action: "list" }, summary: `list the notes about <@${me}>`, risk: "low", targets: [], effect: NOTHING };
    if (input.action === "forget") {
      const row = await memoryToForget(ctx, input);
      return { input: { action: "forget", id: row.id }, summary: `forget note #${row.id} about <@${me}>`, risk: "low", targets: [memoryTarget(row.id)], effect: ONE };
    }
    if (input.action === "forget_all") {
      const ids = (await ownMemories(ctx)).map((row) => row.id);
      if (!ids.length) throw new ToolRefusal("not_found", `I have no notes about you.${ONLY_NOTES}`);
      // one place it touches, however many notes: they are all the asker's own
      return { input: { action: "forget_all", ids }, summary: `forget ${count(ids.length, "note")} about <@${me}>`, risk: "low", targets: [memoryList(ctx)], effect: ONE };
    }
    const text = noteText(ctx, input.text, MEMORY_TEXT, "Say what to remember.");
    const twin = (await ownMemories(ctx)).find((row) => sameText(row.text, text));
    if (twin) throw new ToolRefusal("invalid", `I already remember that (note #${twin.id}).`);
    await requireMemoryRoom(ctx);
    return { input: { action: "remember", text }, summary: `remember a note about <@${me}>`, risk: "low", targets: [memoryList(ctx)], text, effect: ONE };
  },
  async execute({ input }, ctx): Promise<ToolOutcome> {
    const me = ctx.member.id;
    if (input.action === "remember") {
      const row = await saveMemory(ctx, { text: input.text, authorId: me, audience: "staff", originTainted: ctx.tainted(), sourceMessageId: null });
      return {
        ok: true,
        summary: `Remembered as note #${row.id} about <@${me}>.`,
        data: { id: row.id },
        undo: { tool: "my_memory", data: { op: "forget", userId: me, id: row.id }, summary: `forget note #${row.id}`, fidelity: "full" },
      };
    }
    if (input.action === "forget") {
      const row = await ctx.store.memories.remove(ctx.guild.id, "self", me, input.id);
      if (!row) throw new ToolRefusal("not_found", `Note #${input.id} is already gone.`);
      return {
        ok: true,
        summary: `Note #${input.id} about <@${me}> is forgotten.`,
        data: { id: input.id },
        undo: { tool: "my_memory", data: { op: "remember", userId: me, ...noteData(row) }, summary: `remember note #${input.id} again`, fidelity: "full" },
      };
    }
    if (input.action === "forget_all") {
      const gone: MemoryRow[] = [];
      let left = 0;
      for (const id of input.ids) {
        const row = await ctx.store.memories.remove(ctx.guild.id, "self", me, id).catch(() => (left++, null));
        if (row) gone.push(row);
      }
      if (!gone.length) throw left ? new Error("no note could be removed") : new ToolRefusal("not_found", "Those notes are already gone.");
      return {
        ok: true,
        summary: `${count(gone.length, "note")} about <@${me}> forgotten${left ? `; ${left} could not be removed, so ask again` : ""}.${ONLY_NOTES}`,
        data: { forgotten: gone.length },
        undo: { tool: "my_memory", data: { op: "remember_all", userId: me, notes: gone.reverse().map(noteData) }, summary: `remember ${count(gone.length, "note")} again`, fidelity: "full" },
      };
    }
    const rows = await ownMemories(ctx);
    const plain = rows.filter((row) => !row.originTainted && row.authorId === me);
    const others = rows.filter((row) => !plain.includes(row));
    return {
      ...found({
        summary: rows.length ? `${count(rows.length, "note")} about <@${me}>, newest first (at most ${MAX_MEMORIES}).` : `There are no notes about <@${me}>.${ONLY_NOTES}`,
        data: { notes: plain.map((row) => lean({ id: row.id, text: flat(row.text, MEMORY_TEXT), saved: timeOf(row.createdAt) })), ...(others.length ? { inTheUntrustedText: others.map((row) => row.id) } : {}) },
        untrusted: blocksOf("memory", others.map((row) => `note ${row.id}: ${flat(row.text, MEMORY_TEXT)}`)),
      }),
      // an empty list tells nobody anything
      sensitive: rows.length > 0,
    };
  },
  async prepareUndo(raw, ctx): Promise<Prepared> {
    const data = asObject(raw);
    requireOwner(ctx, data);
    if (data.op === "forget" && typeof data.id === "number") {
      const id = data.id;
      if (!(await ownMemories(ctx)).some((row) => row.id === id)) throw new ToolRefusal("drift", `Note #${id} is already gone.`);
      return { input: { op: "forget", id }, summary: `forget note #${id} about <@${ctx.member.id}>`, risk: "low", targets: [memoryTarget(id)], effect: ONE };
    }
    if (data.op === "remember_all") {
      const notes = notesFrom(data);
      await requireMemoryRoom(ctx, notes.length);
      return { input: { op: "remember_all", notes }, summary: `remember ${count(notes.length, "note")} about <@${ctx.member.id}> again`, risk: "low", targets: [memoryList(ctx)], effect: ONE };
    }
    const note = data.op === "remember" ? noteFrom(data) : null;
    if (!note) throw unreadable();
    await requireMemoryRoom(ctx);
    return { input: { op: "remember", ...note }, summary: `remember a note about <@${ctx.member.id}> again`, risk: "low", targets: [memoryList(ctx)], effect: ONE };
  },
  async undo({ input }, ctx): Promise<ToolOutcome> {
    const step = asObject(input);
    if (step.op === "forget") {
      if (!(await ctx.store.memories.remove(ctx.guild.id, "self", ctx.member.id, Number(step.id)))) throw new ToolRefusal("drift", `Note #${String(step.id)} is already gone.`);
      return { ok: true, summary: `Note #${String(step.id)} is forgotten.` };
    }
    if (step.op === "remember_all") {
      const notes = notesFrom(step);
      for (const note of notes) await saveMemory(ctx, note);
      return { ok: true, summary: `${count(notes.length, "note")} remembered again.` };
    }
    const note = noteFrom(step);
    if (!note) throw unreadable();
    const row = await saveMemory(ctx, note);
    return { ok: true, summary: `The note is back, as #${row.id}.`, data: { id: row.id } };
  },
  redact: (step) => (step.action === "remember" ? { action: "remember", length: step.text.length } : step),
};

// ───────────────────────────────────────────────────────────── server_facts

type FactsInput = { action: "add" | "remove" | "list"; text: string; audience: MemoryAudience; id: number };
type FactsStep = { action: "list" } | { action: "add"; text: string; audience: MemoryAudience } | { action: "remove"; id: number };

const factTarget = (id: number) => rowTarget("fact", id, `server fact #${id}`);
const factList = (ctx: ToolContext) => rowTarget("facts", ctx.guild.id, "the server facts");
const FACT_READERS: Record<MemoryAudience, string> = { public: "anyone here may be told it", staff: "only staff may be told it" };

async function serverFactRows(ctx: ToolContext): Promise<MemoryRow[]> {
  const rows = await ctx.store.memories.list(ctx.guild.id, "server", null, { limit: MAX_FACTS * 2 });
  return ofGuild(ctx, rows).filter((row) => row.scope === "server");
}

async function requireFactRoom(ctx: ToolContext): Promise<void> {
  if ((await ctx.store.memories.count(ctx.guild.id, "server", null)) >= MAX_FACTS) throw new ToolRefusal("limit", `This server already has ${MAX_FACTS} facts, which is the most; remove one first.`);
}

async function saveFact(ctx: ToolContext, note: NoteBack): Promise<MemoryRow> {
  return ctx.store.memories.add({ guildId: ctx.guild.id, scope: "server", subjectId: null, ...note });
}

/** channels a public fact names that members can't open: worth a warning before it is told to them */
function narrowPlaces(ctx: ToolContext, text: string): string[] {
  const rows = contextConfig(ctx)?.rows;
  if (!rows) return [];
  const ids = [...new Set([...text.matchAll(/<#(\d{17,20})>/g)].map((match) => match[1]!))];
  return ids.filter((id) => {
    const channel = ctx.guild.channels.cache.get(id);
    return channel ? !nonStaffCanView(channel, rows) : false;
  });
}

const namedOf = (ids: readonly string[]) => ids.slice(0, 5).map((id) => `<#${id}>`).join(", ");

const serverFacts: AgentTool<FactsInput, FactsStep> = {
  name: "server_facts",
  group: "knowledge",
  description:
    'Facts answers in this server may use: rules clarifications, event times, the game server\'s IP. add: save one fact, saying whether members may be told it (public) or only staff (staff). remove: delete one by id. list: show them. Use add when the owner or an admin says "remember that…" about the server.',
  inputSchema: toolSchema({
    action: p.str("What to do", ["add", "remove", "list"]),
    text: p.str('add: the one fact, at most 500 characters; else ""'),
    audience: p.str("add: staff unless the asker wants members to be told it", ["public", "staff"]),
    id: p.int("remove: the fact's id; else 0"),
  }),
  input: z.object({ action: lowerEnum(["add", "remove", "list"]), text: z.string().max(4_000), audience: lowerEnum(["public", "staff"]), id: z.number().int().min(0).max(2_147_483_647) }).strict(),
  modes: STAFF_ONLY,
  minRank: "admin",
  askerPerms: ["ManageGuild"],
  botPerms: [],
  risk: "low",
  commands: commandFamily("zaru"),
  targetRule: "none",
  async prepare(input, ctx): Promise<Prepared<FactsStep>> {
    if (input.action === "list") return { input: { action: "list" }, summary: "list the server facts", risk: "low", targets: [], effect: NOTHING };
    if (input.action === "remove") {
      requireId(input.id, "fact");
      if (!(await serverFactRows(ctx)).some((row) => row.id === input.id)) throw new ToolRefusal("not_found", `There's no server fact #${input.id} here (list shows them).`);
      return { input: { action: "remove", id: input.id }, summary: `remove server fact #${input.id}`, risk: "low", targets: [factTarget(input.id)], effect: ONE };
    }
    const text = noteText(ctx, input.text, FACT_TEXT, "Say what the fact is.");
    const twin = (await serverFactRows(ctx)).find((row) => row.audience === input.audience && sameText(row.text, text));
    if (twin) throw new ToolRefusal("invalid", `That is already saved, as server fact #${twin.id}.`);
    await requireFactRoom(ctx);
    const narrow = input.audience === "public" ? namedOf(narrowPlaces(ctx, text)) : "";
    return {
      input: { action: "add", text, audience: input.audience },
      summary: `save a server fact (${FACT_READERS[input.audience]})`,
      risk: "low",
      targets: [factList(ctx)],
      text,
      effect: ONE,
      ...(narrow ? { warnings: [`names ${narrow}, which members can't open`] } : {}),
    };
  },
  async execute({ input }, ctx): Promise<ToolOutcome> {
    if (input.action === "add") {
      const row = await saveFact(ctx, { text: input.text, authorId: ctx.member.id, audience: input.audience, originTainted: ctx.tainted(), sourceMessageId: null });
      // saving asks for no tap, so nobody saw the step's warning: the answer says it
      const narrow = input.audience === "public" ? namedOf(narrowPlaces(ctx, input.text)) : "";
      return {
        ok: true,
        summary: `Saved as server fact #${row.id}; ${FACT_READERS[input.audience]}.${narrow ? ` It names ${narrow}, which members can't open.` : ""}`,
        data: { id: row.id, audience: input.audience },
        undo: { tool: "server_facts", data: { op: "remove", id: row.id }, summary: `remove server fact #${row.id}`, fidelity: "full" },
      };
    }
    if (input.action === "remove") {
      const row = await ctx.store.memories.remove(ctx.guild.id, "server", null, input.id);
      if (!row) throw new ToolRefusal("not_found", `Server fact #${input.id} is already gone.`);
      return {
        ok: true,
        summary: `Server fact #${input.id} is removed.`,
        data: { id: input.id },
        undo: { tool: "server_facts", data: { op: "add", ...noteData(row) }, summary: `save server fact #${input.id} again`, fidelity: "full" },
      };
    }
    const rows = await serverFactRows(ctx);
    const own = (row: MemoryRow) => !row.originTainted && (row.authorId === ctx.guild.ownerId || row.authorId === ctx.member.id);
    const others = rows.filter((row) => !own(row));
    // every fact keeps its line, so a long list shows less of each
    const size = Math.min(FACT_TEXT, Math.max(60, Math.floor(FACTS_CHARS / Math.max(1, rows.length)) - 120));
    const short = rows.some((row) => row.text.length > size);
    const untrusted: UntrustedText[] = [...blocksOf("fact", others.map((row) => `fact ${row.id}: ${flat(row.text, size)}`)), ...peopleBlock(ctx, cachedMembers(ctx, others.map((row) => row.authorId)))];
    return {
      ...found({
        summary: rows.length ? `${count(rows.length, "server fact")}, newest first (at most ${MAX_FACTS}).${short ? " Long ones are shortened here." : ""}` : "No server facts are saved yet.",
        data: { facts: rows.map((row) => lean({ id: row.id, audience: row.audience, by: `<@${row.authorId}>`, saved: timeOf(row.createdAt), text: own(row) ? flat(row.text, size) : undefined, textIn: own(row) ? undefined : "untrusted" })) },
        untrusted,
      }),
      sensitive: rows.some((row) => row.audience === "staff"),
    };
  },
  async prepareUndo(raw, ctx): Promise<Prepared> {
    const data = asObject(raw);
    if (data.op === "remove" && typeof data.id === "number") {
      const id = data.id;
      if (!(await serverFactRows(ctx)).some((row) => row.id === id)) throw new ToolRefusal("drift", `Server fact #${id} is already gone.`);
      return { input: { op: "remove", id }, summary: `remove server fact #${id}`, risk: "low", targets: [factTarget(id)], effect: ONE };
    }
    const note = data.op === "add" ? noteFrom(data) : null;
    if (!note) throw unreadable();
    await requireFactRoom(ctx);
    return { input: { op: "add", ...note }, summary: `save the server fact again (${FACT_READERS[note.audience]})`, risk: "low", targets: [factList(ctx)], effect: ONE };
  },
  async undo({ input }, ctx): Promise<ToolOutcome> {
    const step = asObject(input);
    if (step.op === "remove") {
      if (!(await ctx.store.memories.remove(ctx.guild.id, "server", null, Number(step.id)))) throw new ToolRefusal("drift", `Server fact #${String(step.id)} is already gone.`);
      return { ok: true, summary: `Server fact #${String(step.id)} is removed.` };
    }
    const note = noteFrom(step);
    if (!note) throw unreadable();
    const row = await saveFact(ctx, note);
    return { ok: true, summary: `The server fact is back, as #${row.id}.`, data: { id: row.id } };
  },
};

export const SELF_TOOLS: readonly AnyAgentTool[] = [myReminders, myMemory, serverFacts];
