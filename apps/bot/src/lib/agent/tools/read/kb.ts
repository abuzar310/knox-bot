// The knowledge base for staff (knowledge.md §2.1, §2.2): saving, changing and removing what ZARU may tell people about
// this server, and looking it up. A text keeps the name of whoever wrote it: Claude gets it as plain data only when the
// server owner or the asker did, in a turn that had read nobody else's words.
import type { Message } from "discord.js";
import { z } from "zod";
import { KB_LIMITS } from "@knox/config";
import { spoken, fold } from "../../kb/fold.js";
import { originOf } from "../../kb/origin.js";
import { groupQuestions } from "../../kb/report.js";
import { kbRuntime, noteForTurn, type ContactAbout, type KbRuntime } from "../../kb/runtime.js";
import { linkTo, plainPlaces, titleOf } from "../../kb/search.js";
import { KbFull, type KbAudience, type KbEntry, type KbPatch } from "../../kb/types.js";
import { ToolRefusal } from "../../errors.js";
import { audienceCovers, checkPostText, commandFamily, contextConfig, everyReaderCanRead, isStaffMember, nonStaffCanView } from "../../gate.js";
import { stepEffect } from "../../policy.js";
import { aiStaysOut, hiddenAuthors } from "../../reach.js";
import { lowerEnum, p, readTool, toolSchema } from "../../registry.js";
import { discordCode, resolveMessage } from "../../resolve.js";
import { quoted } from "../../sanitize.js";
import type { AgentTool, JsonObject, JsonValue, Prepared, TargetRef, ToolContext, ToolOutcome, UntrustedText } from "../../types.js";
import { driftFields, fieldUndo, sameJson, type FieldUndoData } from "../../undo-kit.js";
import { STAFF_ONLY, blocksOf, count, flat, found, lean, mayRead, placeFinder, stamp, timeOf } from "./common.js";
import { ISO_WITH_OFFSET } from "./self.js";

const TWO_YEARS_MS = 2 * 366 * 86_400_000;
const ONE = stepEffect({ fanout: 1 });
const NOT_READY = "The knowledge base isn't available right now.";

export function requireKb(): KbRuntime {
  const kb = kbRuntime();
  if (!kb) throw new ToolRefusal("unsupported", NOT_READY);
  return kb;
}

/** the text may go to Claude as plain data: the owner or the asker wrote it, and nobody else's words were in it */
export const isOwnText = (ctx: ToolContext, entry: Pick<KbEntry, "authorId" | "originTainted">): boolean => !entry.originTainted && (entry.authorId === ctx.guild.ownerId || entry.authorId === ctx.member.id);

/** its words began as someone else's: marked so, or copied from their message */
export const isOthersText = ({ authorId, originTainted, source }: Pick<Text, "authorId" | "originTainted" | "source">, userId: string): boolean => originTainted || (source !== null && authorId !== userId);

const noEntry = (id: number): ToolRefusal => new ToolRefusal("not_found", `There's no entry #${id} here (knowledge_list shows them).`);
const drifted = (what: string): ToolRefusal => new ToolRefusal("drift", what);
const CHANGED = "the entry was changed.";

// ───────────────────────────────────────────────────────────── what a step binds

type Source = { channelId: string; messageId: string };
/** the text with whose it is: these change together, and an Undo brings them back together */
type Text = { body: string; authorId: string; originTainted: boolean; source: Source | null };
type Fields = { question: string; audience: KbAudience; until: string | null; text: Text };
type Step =
  | { action: "add"; fields: Fields; /** the text is the source message's, word for word */ copied: boolean }
  | { action: "edit"; id: number; stamp: string; change: Partial<Fields>; copied: boolean }
  | { action: "remove"; id: number; stamp: string };

type Input = { action: "add" | "edit" | "remove"; id: number; question: string; answer: string; message: string; audience: "staff" | "public" | "same"; until: string };

const fieldsOf = (entry: KbEntry): Fields => ({
  question: entry.question,
  audience: entry.audience,
  until: entry.validUntil?.toISOString() ?? null,
  text: { body: entry.body, authorId: entry.authorId, originTainted: entry.originTainted, source: entry.sourceChannelId && entry.sourceMessageId ? { channelId: entry.sourceChannelId, messageId: entry.sourceMessageId } : null },
});

const patchOf = ({ question, audience, until, text }: Partial<Fields>): KbPatch => ({
  ...(question === undefined ? {} : { question }),
  ...(audience === undefined ? {} : { audience }),
  ...(until === undefined ? {} : { validUntil: until === null ? null : new Date(until) }),
  ...(text === undefined ? {} : { body: text.body, authorId: text.authorId, originTainted: text.originTainted, sourceChannelId: text.source?.channelId ?? null, sourceMessageId: text.source?.messageId ?? null }),
});

const entryTarget = (id: number): TargetRef => ({ kind: "zaru_row", id: `kb:${id}`, label: `answer #${id}` });
/** one at a time in a server, so two at once can't save the same answer twice */
const listTarget = (ctx: ToolContext): TargetRef => ({ kind: "zaru_row", id: `kb-list:${ctx.guild.id}`, label: "the saved answers" });

const READERS: Record<KbAudience, string> = { public: "members may be told it", staff: "only staff may be told it" };

async function entryNow(ctx: ToolContext, id: number): Promise<KbEntry> {
  const entry = await requireKb().store.get(ctx.guild.id, id);
  if (!entry || entry.guildId !== ctx.guild.id) throw noEntry(id);
  return entry;
}

// ───────────────────────────────────────────────────────────── the text

/** what a message says, embeds included */
export function textOf(message: Message): string {
  return [message.content, ...message.embeds.flatMap((embed) => [embed.title, embed.description, ...embed.fields.map((field) => `${field.name}: ${field.value}`)])]
    .filter(Boolean)
    .join("\n")
    .trim();
}

/** a card stands in the channel, also after a private request, and shows the text. A form shows it to its sender alone */
function requireShareable(ctx: ToolContext, source: Message): void {
  if (originOf(ctx) || !source.inGuild()) return;
  const rows = contextConfig(ctx)?.rows;
  const here = ctx.channel;
  if (audienceCovers(source.channel, here, "messages") || (rows && !nonStaffCanView(here, rows) && everyReaderCanRead(source.channel, here))) return;
  throw new ToolRefusal("unsupported", `Not everyone here can read <#${source.channelId}>. Ask me there instead, so its text isn't shown here.`);
}

async function requireUsable(ctx: ToolContext, message: Message): Promise<void> {
  if (!message.inGuild() || !(await mayRead(ctx, message.channel))) throw new ToolRefusal("not_found", "I can't find that message (or you can't read that channel).");
  if (await aiStaysOut(message.channel)) throw new ToolRefusal("unsupported", `<#${message.channelId}> is AI-free, so I don't read it. Write the answer in your own words.`);
  if ((await hiddenAuthors(ctx.guild, "answer", ctx.member.id)).has(message.author.id)) throw new ToolRefusal("unsupported", `<@${message.author.id}> doesn't want ZARU's AI to use their messages. Write the answer in your own words.`);
}

function requireLength(text: string): void {
  if (text.length > KB_LIMITS.answer) throw new ToolRefusal("limit", `That is ${text.length} characters; an entry holds ${KB_LIMITS.answer}. Give me the short version.`);
}

/** the text this call brings, or null when it brings none */
async function givenText(input: Input, ctx: ToolContext): Promise<{ text: Text; copied: boolean } | null> {
  const typed = input.answer.trim();
  if (input.message.trim()) {
    if (typed) throw new ToolRefusal("invalid", "Give either answer or message, not both.");
    const message = await resolveMessage(ctx, input.message);
    await requireUsable(ctx, message);
    requireShareable(ctx, message);
    const body = textOf(message);
    if (!body) throw new ToolRefusal("invalid", "That message has no text I can save.");
    requireLength(body);
    return { text: { body, authorId: message.author.id, originTainted: ctx.tainted(), source: { channelId: message.channelId, messageId: message.id } }, copied: true };
  }
  if (!typed) return null;
  requireLength(typed);
  const origin = originOf(ctx);
  return { text: { body: typed, authorId: origin?.authorId ?? ctx.member.id, originTainted: ctx.tainted() || !!origin?.tainted, source: origin?.source ?? null }, copied: false };
}

function untilOf(raw: string): string | null {
  const text = raw.trim();
  if (!ISO_WITH_OFFSET.test(text) || Number.isNaN(Date.parse(text))) throw new ToolRefusal("invalid", "Write until as an ISO 8601 date-time with its offset, like 2027-01-31T23:59:00+05:30.");
  const at = Date.parse(text);
  if (at <= Date.now()) throw new ToolRefusal("invalid", "That end has already passed.");
  if (at > Date.now() + TWO_YEARS_MS) throw new ToolRefusal("limit", "An end can be two years ahead at most.");
  return new Date(at).toISOString();
}

// ───────────────────────────────────────────────────────────── the checks, at prepare and again before it is written

/** channels a text names that members can't open */
function hiddenPlaces(ctx: ToolContext, text: string): string[] {
  const rows = contextConfig(ctx)?.rows;
  const ids = [...new Set([...text.matchAll(/<#(\d{17,20})>/g)].map((match) => match[1]!))];
  return ids.filter((id) => {
    const channel = ctx.guild.channels.cache.get(id);
    return !!rows && !!channel && !nonStaffCanView(channel, rows);
  });
}

const namesHidden = (ctx: ToolContext, fields: Fields): string => {
  const ids = fields.audience === "public" ? hiddenPlaces(ctx, `${fields.question}\n${fields.text.body}`) : [];
  return ids.slice(0, 5).map((id) => `<#${id}>`).join(", ");
};

async function wroteAsStaff(ctx: ToolContext, userId: string): Promise<boolean> {
  if (userId === ctx.member.id) return true;
  const member = ctx.guild.members.cache.get(userId) ?? (await ctx.guild.members.fetch(userId).catch(() => null));
  return !!member && !member.user.bot && isStaffMember(member, contextConfig(ctx)?.rows ?? []);
}

/** the same words, small ones included: "how do I get the VIP role" is another question than "what is the VIP role" */
const sameWords = (a: string, b: string): boolean => spoken(a).join(" ") === spoken(b).join(" ") && flat(a, 60) !== "" && flat(b, 60) !== "";

async function requireNoTwin(ctx: ToolContext, fields: Fields, ownId: number | null): Promise<void> {
  const entries = await requireKb().store.titles(ctx.guild.id);
  if (ownId === null && entries.length >= KB_LIMITS.entries) throw full();
  const twin = entries.find((one) => one.id !== ownId && one.audience === fields.audience && (fields.question ? sameWords(one.question, fields.question) : !one.question && sameWords(one.body, fields.text.body)));
  if (twin) throw new ToolRefusal("invalid", `That is already answer #${twin.id}; edit it instead.`);
}

const full = (): ToolRefusal => new ToolRefusal("limit", `This server already has ${KB_LIMITS.entries} entries; remove some first.`);

/** what the entry would be, checked against the server as it is now. `was`: the entry it changes */
async function checked(ctx: ToolContext, fields: Fields, was: Fields | null, ownId: number | null): Promise<Pick<Prepared, "risk" | "warnings">> {
  checkPostText(ctx, fields.text.body);
  if (fields.question) checkPostText(ctx, fields.question);
  await requireNoTwin(ctx, fields, ownId);
  const warnings: string[] = [];
  const newText = !was || was.text.body !== fields.text.body;
  const opened = fields.audience === "public" && (!was || was.audience !== "public" || newText);
  if (was && was.audience !== "public" && opened) warnings.push("Until now only staff could be told this.");
  const { source, authorId } = fields.text;
  if (opened && source) {
    const place = ctx.guild.channels.cache.get(source.channelId);
    const rows = contextConfig(ctx)?.rows;
    if (!place || !rows || !nonStaffCanView(place, rows)) warnings.push(`This comes from <#${source.channelId}>, which members can't open.`);
  }
  if (newText && source && !(await wroteAsStaff(ctx, authorId))) warnings.push(`<@${authorId}> wrote this, not staff.`);
  const risk = warnings.length ? "confirm" : "low";
  const hidden = opened || (was && was.question !== fields.question) ? namesHidden(ctx, fields) : "";
  if (hidden) warnings.push(`It names ${hidden}, which members can't open.`);
  return { risk, ...(warnings.length ? { warnings } : {}) };
}

/** the message the text came from, once more: what was approved is what is saved */
async function requireSameSource(ctx: ToolContext, text: Text, copied: boolean): Promise<void> {
  if (!text.source) return;
  const channel = ctx.guild.channels.cache.get(text.source.channelId);
  if (!channel?.isTextBased()) throw drifted("the message is gone.");
  const message = await channel.messages.fetch({ message: text.source.messageId, force: true }).catch((err: unknown) => {
    throw drifted(discordCode(err) === 10008 ? "the message is gone." : "I couldn't read the message again.");
  });
  await requireUsable(ctx, message);
  if (copied && textOf(message) !== text.body) throw drifted("the message was edited.");
}

// ───────────────────────────────────────────────────────────── knowledge

const fromOthers = (fields: Partial<Fields>): string => (fields.text?.originTainted ? ", from someone else's words" : "");
/**
 * The texts a card shows. What only staff may be told never stands where members can read it. `from`: where the text is
 * by now. `told`: the new question of an entry that is opened, which members may read already
 */
function shown(ctx: ToolContext, audience: KbAudience, { question, text }: Partial<Fields>, from: "typed" | "message" | "entry", told?: string): Pick<Prepared, "text"> {
  const words = [question, text?.body].filter(Boolean).join("\n\n");
  if (!words) return {};
  const rows = contextConfig(ctx)?.rows;
  if (audience !== "staff" || originOf(ctx) || (rows && !nonStaffCanView(ctx.channel, rows))) return { text: words };
  // everyone here can read that message: requireShareable has seen to it
  if (text && from === "message") return { text: text.body };
  if (from === "typed" && ctx.tainted()) throw new ToolRefusal("unsupported", "Ask me in a staff channel, so you can read the text before it is saved.");
  return { text: [told, `(only staff may read this text, and members can read this channel${from === "entry" ? ": use /kb to see it first" : ""})`].filter(Boolean).join("\n\n") };
}

/** the texts of a change. Of an entry opened to members as it is, who approves that sees all of what they may be told from now on */
function shownChange(ctx: ToolContext, was: Fields, change: Partial<Fields>, from: "typed" | "message" | "entry"): Pick<Prepared, "text"> {
  const next = { ...was, ...change };
  const body = change.text && change.text.body !== was.text.body ? { text: change.text } : null;
  if (change.audience === "public" && !body) return shown(ctx, was.audience, next, "entry", change.question);
  return shown(ctx, next.audience, { question: change.question, ...body }, from);
}

function addStep(fields: Fields): string {
  // what only staff may be told isn't named: the log and the card may have other readers
  return `save an answer (${READERS[fields.audience]}${fromOthers(fields)})${fields.audience === "public" ? `: ${quoted(titleOf({ question: fields.question, body: fields.text.body }))}` : ""}`;
}

function editStep(id: number, change: Partial<Fields>): string {
  const what = [
    change.question === undefined ? "" : "question",
    change.text === undefined ? "" : "text",
    change.audience === undefined ? "" : `now ${READERS[change.audience]}`,
    change.until === undefined ? "" : change.until === null ? "no end" : `ends ${stamp(new Date(change.until))}`,
  ].filter(Boolean);
  return `change answer #${id} (${what.join(", ")}${fromOthers(change)})`;
}

/** only what is different from the entry as it is */
function changesOf(was: Fields, next: Fields): Partial<Fields> {
  return Object.fromEntries((Object.keys(next) as Array<keyof Fields>).filter((key) => !sameJson(was[key], next[key])).map((key) => [key, next[key]]));
}

async function prepareAdd(input: Input, ctx: ToolContext): Promise<Prepared<Step>> {
  const given = await givenText(input, ctx);
  if (!given) throw new ToolRefusal("invalid", "Say what the answer is, or which message to copy.");
  const until = input.until.trim();
  const fields: Fields = { question: flat(input.question, KB_LIMITS.question), audience: input.audience === "public" ? "public" : "staff", until: until && until !== "none" ? untilOf(until) : null, text: given.text };
  return { input: { action: "add", fields, copied: given.copied }, summary: addStep(fields), targets: [listTarget(ctx)], ...shown(ctx, fields.audience, fields, given.copied ? "message" : "typed"), effect: ONE, ...(await checked(ctx, fields, null, null)) };
}

async function prepareEdit(input: Input, ctx: ToolContext): Promise<Prepared<Step>> {
  const entry = await entryNow(ctx, input.id);
  const was = fieldsOf(entry);
  const given = await givenText(input, ctx);
  const until = input.until.trim();
  const question = input.question.trim() ? flat(input.question, KB_LIMITS.question) : was.question;
  let text = was.text;
  // a few changed words don't make somebody else's message the asker's own
  if (given) text = { ...given.text, originTainted: given.text.originTainted || (!given.copied && isOthersText(was.text, ctx.member.id)), source: given.text.source ?? was.text.source };
  // new words beside a text by somebody else: from then on neither counts as one person's own
  else if (question !== was.question && (ctx.tainted() || was.text.authorId !== ctx.member.id)) text = { ...was.text, originTainted: true };
  const next: Fields = { question, audience: input.audience === "same" ? was.audience : input.audience, until: !until ? was.until : until === "none" ? null : untilOf(until), text };
  const change = changesOf(was, next);
  if (!Object.keys(change).length) throw new ToolRefusal("invalid", "That changes nothing: say what should be different.");
  return {
    input: { action: "edit", id: entry.id, stamp: entry.updatedAt.toISOString(), change, copied: !!given?.copied },
    summary: editStep(entry.id, change),
    targets: [entryTarget(entry.id)],
    ...shownChange(ctx, was, change, given?.copied ? "message" : "typed"),
    effect: ONE,
    ...(await checked(ctx, next, was, entry.id)),
  };
}

async function entryAt(ctx: ToolContext, id: number, at: string): Promise<KbEntry> {
  const entry = await requireKb().store.get(ctx.guild.id, id);
  if (!entry) throw drifted(`entry #${id} is gone.`);
  if (entry.updatedAt.toISOString() !== at) throw drifted(CHANGED);
  return entry;
}

/** everything a removed entry needs to come back as it was */
const asJson = (entry: KbEntry): JsonObject => JSON.parse(JSON.stringify(entry)) as JsonObject;

async function addBack(ctx: ToolContext, raw: JsonValue): Promise<KbEntry> {
  const entry = raw as unknown as Record<keyof KbEntry, never>;
  const date = (value: unknown): Date | null => (typeof value === "string" ? new Date(value) : null);
  const { id: _id, updatedAt: _at, ...row } = entry as unknown as KbEntry;
  return save(ctx, { ...row, guildId: ctx.guild.id, validUntil: date(row.validUntil), sourceChangedAt: date(row.sourceChangedAt), createdAt: date(row.createdAt) ?? new Date() });
}

async function save(ctx: ToolContext, row: Parameters<KbRuntime["store"]["add"]>[0]): Promise<KbEntry> {
  const kb = requireKb();
  const entry = await kb.store.add(row).catch((err: unknown) => {
    throw err instanceof KbFull ? full() : err;
  });
  if (!entry.phrasings.length) kb.queuePhrasings(ctx.guild.id, entry.id);
  return entry;
}

const endsLine = (until: string | null): string => (until ? ` It stops being used <t:${Math.floor(Date.parse(until) / 1000)}:R>.` : "");

export const knowledge: AgentTool<Input, Step> = {
  name: "knowledge",
  group: "knowledge",
  description:
    'What you may tell people about this server: answers, and facts like event times. add: "remember that…", "save this as the answer to…". edit, remove: ids from knowledge_list. Not one person\'s notes (my_memory).',
  inputSchema: toolSchema({
    action: p.str("What", ["add", "edit", "remove"]),
    id: p.int("edit, remove: the entry; else 0"),
    question: p.str('As a member asks it; "" for a plain fact or no change'),
    answer: p.str('≤ 1,800 characters; "" with message or no change'),
    message: p.str('Copies a message word for word: link, id or last; else ""'),
    audience: p.str("add: staff unless members may be told. edit: same = no change", ["staff", "public", "same"]),
    until: p.str('Last moment it is true, ISO 8601 with offset; "" for none or no change; edit: none removes it'),
  }),
  input: z
    .object({
      action: lowerEnum(["add", "edit", "remove"]),
      id: z.number().int().min(0).max(2_147_483_647),
      question: z.string().max(KB_LIMITS.question * 2),
      answer: z.string().max(8_000),
      message: z.string().max(200),
      audience: lowerEnum(["staff", "public", "same"]),
      until: z.string().max(40),
    })
    .strict(),
  modes: STAFF_ONLY,
  minRank: "admin",
  askerPerms: ["ManageGuild"],
  botPerms: [],
  risk: "low",
  commands: commandFamily("zaru", "kb"),
  targetRule: "none",
  bindsIds: true,
  async prepare(input, ctx): Promise<Prepared<Step>> {
    requireKb();
    if (input.action === "add") return prepareAdd(input, ctx);
    if (input.id < 1) throw new ToolRefusal("invalid", "Say which entry: give its id (knowledge_list shows them).");
    if (input.action === "edit") return prepareEdit(input, ctx);
    const entry = await entryNow(ctx, input.id);
    return { input: { action: "remove", id: entry.id, stamp: entry.updatedAt.toISOString() }, summary: `remove answer #${entry.id}`, risk: "low", targets: [entryTarget(entry.id)], effect: ONE };
  },
  /** never brings in new text: what stands here is what was shown, or nothing is saved */
  async recheck(prepared, ctx): Promise<Prepared<Step>> {
    const step = prepared.input;
    if (step.action === "remove") {
      await entryAt(ctx, step.id, step.stamp);
      return prepared;
    }
    // the turn may have read other people's words after this step was made
    const marked = (text: Text): Text => ({ ...text, originTainted: text.originTainted || ctx.tainted() });
    if (step.action === "add") {
      await requireSameSource(ctx, step.fields.text, step.copied);
      const fields = { ...step.fields, text: marked(step.fields.text) };
      const { warnings: _old, ...rest } = prepared;
      return { ...rest, input: { ...step, fields }, ...(await checked(ctx, fields, null, null)) };
    }
    const was = fieldsOf(await entryAt(ctx, step.id, step.stamp));
    const change = step.change.text ? { ...step.change, text: marked(step.change.text) } : step.change;
    // typed over an old copy: its message needn't be there any more
    if (change.text && change.text.body !== was.text.body && (step.copied || !sameJson(change.text.source, was.text.source))) await requireSameSource(ctx, change.text, step.copied);
    const { warnings: _old, ...rest } = prepared;
    return { ...rest, input: { ...step, change }, ...(await checked(ctx, { ...was, ...change }, was, step.id)) };
  },
  async execute({ input }, ctx): Promise<ToolOutcome> {
    const { store, queuePhrasings } = requireKb();
    if (input.action === "add") {
      const { fields } = input;
      const { question = "", audience = "staff", validUntil = null, ...text } = patchOf(fields);
      const entry = await save(ctx, { guildId: ctx.guild.id, question, audience, validUntil, savedBy: ctx.member.id, ...(text as Required<Pick<KbPatch, "body" | "authorId" | "originTainted" | "sourceChannelId" | "sourceMessageId">>) });
      // saving asks for no tap, so nobody saw the step's warning: the answer says it
      const hidden = namesHidden(ctx, fields);
      return {
        ok: true,
        summary: `Saved as answer #${entry.id}; ${READERS[audience]}.${endsLine(fields.until)}${hidden ? ` It names ${hidden}, which members can't open.` : ""}`,
        data: { id: entry.id, audience },
        undo: { tool: "knowledge", data: { op: "remove", id: entry.id, stamp: entry.updatedAt.toISOString() }, summary: `remove answer #${entry.id}`, fidelity: "full" },
      };
    }
    if (input.action === "remove") {
      const gone = await store.remove(ctx.guild.id, input.id, new Date(input.stamp));
      if (!gone) throw drifted(CHANGED);
      return { ok: true, summary: `Answer #${input.id} is removed.`, data: { id: input.id }, undo: { tool: "knowledge", data: { op: "add", entry: asJson(gone) }, summary: `save answer #${input.id} again`, fidelity: "full" } };
    }
    const was = await entryAt(ctx, input.id, input.stamp);
    const entry = await store.edit(ctx.guild.id, input.id, patchOf(input.change), was.updatedAt);
    if (!entry) throw drifted(CHANGED);
    if (input.change.question !== undefined || input.change.text) queuePhrasings(ctx.guild.id, entry.id);
    const [before, after] = [fieldsOf(was), fieldsOf(entry)];
    const keys = Object.keys(input.change) as Array<keyof Fields>;
    const only = (fields: Fields): JsonObject => Object.fromEntries(keys.map((key) => [key, fields[key]])) as JsonObject;
    const hidden = namesHidden(ctx, after);
    return {
      ok: true,
      summary: `Answer #${entry.id} is changed; ${READERS[entry.audience]}.${input.change.until ? endsLine(input.change.until) : ""}${hidden ? ` It names ${hidden}, which members can't open.` : ""}`,
      data: { id: entry.id, audience: entry.audience },
      undo: { ...fieldUndo("knowledge", entryTarget(entry.id), only(before), only(after), `put answer #${entry.id} back`), data: { op: "edit", id: entry.id, target: entryTarget(entry.id), before: only(before), after: only(after) } },
    };
  },
  async prepareUndo(raw, ctx): Promise<Prepared> {
    const data = (raw ?? {}) as JsonObject;
    const { store } = requireKb();
    if (data.op === "remove" && typeof data.id === "number" && typeof data.stamp === "string") {
      await entryAt(ctx, data.id, data.stamp);
      return { input: data, summary: `remove answer #${data.id}`, risk: "low", targets: [entryTarget(data.id)], effect: ONE };
    }
    if (data.op === "add" && data.entry && typeof data.entry === "object" && !Array.isArray(data.entry)) {
      const { id, audience } = data.entry;
      if ((await store.titles(ctx.guild.id)).length >= KB_LIMITS.entries) throw full();
      return { input: data, summary: `save answer #${String(id)} again (${READERS[audience === "public" ? "public" : "staff"]})`, risk: "low", targets: [listTarget(ctx)], effect: ONE };
    }
    if (data.op !== "edit" || typeof data.id !== "number") throw new ToolRefusal("unsupported", "That can't be undone.");
    const entry = await store.get(ctx.guild.id, data.id);
    if (!entry) throw drifted(`entry #${data.id} is gone.`);
    const { restore, skipped } = driftFields(fieldsOf(entry) as unknown as JsonObject, data as unknown as FieldUndoData);
    if (!Object.keys(restore).length) throw drifted("Someone changed that again since then.");
    // telling members something that only staff may be told now is a decision, also as an Undo
    const opens = restore.audience === "public" && entry.audience !== "public";
    return {
      input: { op: "edit", id: entry.id, stamp: entry.updatedAt.toISOString(), restore },
      summary: `put answer #${entry.id} back${skipped.length ? ` (its ${skipped.join(" and ")} changed since and ${skipped.length > 1 ? "stay" : "stays"})` : ""}`,
      risk: opens ? "confirm" : "low",
      targets: [entryTarget(entry.id)],
      effect: ONE,
      ...(opens ? { warnings: ["Members may be told it again."], ...shownChange(ctx, fieldsOf(entry), restore as unknown as Partial<Fields>, "entry") } : {}),
    };
  },
  async undo({ input }, ctx): Promise<ToolOutcome> {
    const step = input as JsonObject;
    const { store, queuePhrasings } = requireKb();
    if (step.op === "add") {
      const entry = await addBack(ctx, step.entry!);
      return { ok: true, summary: `The answer is back, as #${entry.id}.`, data: { id: entry.id } };
    }
    const id = Number(step.id);
    const at = new Date(String(step.stamp));
    if (step.op === "remove") {
      if (!(await store.remove(ctx.guild.id, id, at))) throw drifted(CHANGED);
      return { ok: true, summary: `Answer #${id} is removed.` };
    }
    if (!(await store.edit(ctx.guild.id, id, patchOf(step.restore as unknown as Partial<Fields>), at))) throw drifted(CHANGED);
    queuePhrasings(ctx.guild.id, id);
    return { ok: true, summary: `Answer #${id} is back as it was.` };
  },
};

// ───────────────────────────────────────────────────────────── knowledge_list

const PER_PAGE = 10;
/** the days of questions the bot keeps */
const GAP_DAYS = 30;

type ListInput = { what: "entries" | "unanswered"; search: string; page: number };

export const knowledgeList = readTool<ListInput>({
  name: "knowledge_list",
  group: "knowledge",
  description: "The server's saved answers and facts with their ids, or members' questions that nothing answered. Use it before edit, remove.",
  inputSchema: toolSchema({ what: p.str("Which list", ["entries", "unanswered"]), search: p.str('Words, or ""'), page: p.int("From 1") }),
  input: z.object({ what: lowerEnum(["entries", "unanswered"]), search: z.string().max(200), page: z.number().int().min(1).max(1_000) }).strict(),
  modes: STAFF_ONLY,
  minRank: "admin",
  askerPerms: ["ManageGuild"],
  botPerms: [],
  commands: commandFamily("zaru", "kb"),
  run: (input, ctx) => (input.what === "entries" ? listEntries(input, ctx) : listGaps(input, ctx)),
});

async function listEntries({ search, page }: ListInput, ctx: ToolContext): Promise<ToolOutcome> {
  const { rows, total } = await requireKb().store.list(ctx.guild.id, { words: fold(plainPlaces(ctx.guild, search)), page, perPage: PER_PAGE });
  const entries = rows.filter((entry) => entry.guildId === ctx.guild.id);
  const place = placeFinder(ctx);
  // a short list shows them whole, so one can be edited without another look
  const size = entries.length > 3 ? 500 : KB_LIMITS.answer;
  const data: JsonObject[] = [];
  const others: string[] = [];
  for (const entry of entries) {
    const own = isOwnText(ctx, entry);
    const source = entry.sourceMessageId ? await place(entry.sourceChannelId) : null;
    const open = source && (await mayRead(ctx, source));
    data.push(
      lean({
        id: entry.id,
        audience: entry.audience,
        by: `<@${entry.authorId}>`,
        ends: timeOf(entry.validUntil),
        ended: entry.validUntil && entry.validUntil.getTime() <= Date.now() ? true : undefined,
        uses: entry.uses,
        helped: entry.helped || undefined,
        notHelped: entry.notHelped || undefined,
        link: open ? linkTo(ctx.guild.id, source.id, entry.sourceMessageId!) : undefined,
        sourceChanged: entry.sourceChangedAt ? true : undefined,
        ...(own ? { question: entry.question ? flat(entry.question, KB_LIMITS.question) : undefined, text: flat(entry.body, size) } : { textIn: "untrusted" }),
      }),
    );
    if (!own) others.push(`entry ${entry.id}: ${entry.question ? `${flat(entry.question, KB_LIMITS.question)} → ` : ""}${flat(entry.body, size)}`);
  }
  return {
    ...found({
      summary: total ? `${count(total, "saved entry", "saved entries")}${search.trim() ? " with those words" : ""}, page ${page} of ${Math.ceil(total / PER_PAGE)}.` : search.trim() ? "No saved entry has those words." : "Nothing is saved yet.",
      data: { entries: data },
      untrusted: blocksOf("fact", others),
    }),
    // the number counts staff's entries too, also when none of them stands on this page
    sensitive: total > 0 && (await requireKb().store.titles(ctx.guild.id)).some((entry) => entry.audience === "staff"),
  };
}

async function listGaps({ search, page }: ListInput, ctx: ToolContext): Promise<ToolOutcome> {
  const wanted = fold(search);
  const asked = (await requireKb().store.questions.since(ctx.guild.id, GAP_DAYS)).filter((one) => one.guildId === ctx.guild.id && one.outcome === "unanswered" && one.closedByEntry === null);
  const place = placeFinder(ctx);
  const open: typeof asked = [];
  let free = 0;
  for (const one of asked) {
    const channel = await place(one.channelId);
    if (!channel || !(await mayRead(ctx, channel))) continue;
    if (await aiStaysOut(channel)) free++;
    else open.push(one);
  }
  const groups = groupQuestions(open).filter((group) => !wanted.length || group.some((one) => fold(`${one.gist} ${one.question ?? ""}`).some((word) => wanted.includes(word))));
  const rows = groups.slice((page - 1) * PER_PAGE, page * PER_PAGE);
  const link = (channelId: string, messageId: string | null): string | undefined => (messageId ? linkTo(ctx.guild.id, channelId, messageId) : undefined);
  const untrusted: UntrustedText[] = blocksOf("other", rows.map((group) => `question ${group[0]!.id}: ${flat(group[0]!.question ?? group[0]!.gist, 300)}${group[0]!.gist && group[0]!.question ? ` (${flat(group[0]!.gist, 120)})` : ""}`));
  const hidden = asked.length - open.length - free;
  return {
    ...found({
      summary: `${groups.length ? `${count(groups.length, "question")} of the last ${GAP_DAYS} days that nothing answered, the most asked first, page ${page} of ${Math.ceil(groups.length / PER_PAGE)}.` : "No open questions."}${hidden ? ` ${hidden} more ${hidden === 1 ? "is" : "are"} from channels you can't open.` : ""}${free ? ` ${free} more ${free === 1 ? "is" : "are"} from channels ZARU's AI stays out of.` : ""}`,
      data: {
        questions: rows.map((group) => {
          const [latest] = group;
          const answered = group.find((one) => one.staffReplyId);
          return lean({ id: latest!.id, asked: group.length, last: timeOf(latest!.createdAt), link: link(latest!.channelId, latest!.messageId), staffReply: answered && link(answered.channelId, answered.staffReplyId) });
        }),
      },
      untrusted,
    }),
    sensitive: rows.length > 0 || hidden > 0 || free > 0,
  };
}


// ───────────────────────────────────────────────────────────── contact_staff

/** reads only: a person has to press the button and send the form, so no text can open a ticket in somebody's name */
export const contactStaff = readTool<{ about: ContactAbout }>({
  name: "contact_staff",
  group: "knowledge",
  description:
    "Puts a [Talk to staff] button under your answer. It opens a form with the asker's own question in it, which they check and send. Use it when they ask for a person, for an appeal or a report, when the tools don't answer a question about this server, or when they are still stuck. It sends nothing by itself: never say you told staff or opened a ticket.",
  inputSchema: toolSchema({ about: p.str("What it is about", ["question", "appeal", "report", "about_staff", "server_problem"]) }),
  input: z.object({ about: lowerEnum(["question", "appeal", "report", "about_staff", "server_problem"]) }).strict(),
  modes: ["answer"],
  minRank: "member",
  askerPerms: [],
  botPerms: [],
  async run({ about }, ctx) {
    const { routeOf } = await import("../../kb/contact.js");
    const route = await routeOf(ctx.client, ctx.guild, ctx.settings, ctx.member.user);
    if (!route) return found({ summary: "There is no ticket or modmail here. Name the staff instead (staff_list).", open: true });
    noteForTurn(ctx.turnId, { contact: about });
    return found({ summary: "A Talk to staff button will be under your answer. It opens a form that already holds their question, and staff see it once they send it. Now write that answer.", open: true });
  },
});
