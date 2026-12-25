// What the AI's cards look like (design.md §1.9): embeds and buttons only. Everything a person approves is written by
// code from the stored steps, with ids before names. Claude's own words come last, and only when the turn read
// nobody else's text and holds nothing private.
import { ActionRowBuilder, AttachmentBuilder, ButtonBuilder, ButtonStyle, EmbedBuilder, MessageFlags, escapeMarkdown, type ButtonComponent, type ButtonInteraction, type Guild, type Message, type MessageMentionOptions, type SendableChannels } from "discord.js";
import type { KnoxClient } from "../../../client.js";
import { knoxEmbed } from "../../../interactions/embed.js";
import { logger } from "../../../logger.js";
import { extractHosts } from "../../safety/phish-list.js";
import { TICKET_OPEN_ID } from "../../../modules/community/lib/ticket-open.js";
import { isGainLine } from "../access-diff.js";
import { AI_BUTTON_PREFIX } from "../resolve.js";
import { agentRuntime } from "../runtime.js";
import { cut } from "../sanitize.js";
import type { AgentStore, ExecutedStep, PlannedStep, PlanRecord, StepResult, TargetRef } from "../types.js";
import { scheduleEdit } from "./scheduler.js";

/** on every send and edit: an AI message never pings anyone */
export const NO_PINGS = { parse: [], repliedUser: false } as const satisfies MessageMentionOptions;

export const CARD_TITLE = "Approve these steps?";
export const CANT_UNDO = "⚠️ Can't be undone";
export const CANCELLED = "Cancelled.";
/** on a card whose changed version stands further down, or in another channel, which its readers may not know */
export const REPLACED = "Replaced by the card below.";
export const REPLACED_ELSEWHERE = "Replaced by a newer card.";
/** in place of a new card whose old one can't give way any more */
export const DROPPED = "That card already ran or expired, so I dropped the change.";
const DONE_TITLES = ["Done", "Done, except for some", "Not done"] as const;

const RED = 0xff3b30;
const DESCRIPTION_MAX = 4_096;
/** Claude's prose inside a card; longer prose is posted as its own message */
const PROSE_MAX = 1_500;
/** a Done block may share its message with a card, and Discord allows 6,000 characters of embeds in one message */
const DONE_MAX = 1_300;
export const TEXT_PREVIEW = 300;
const SAMPLE_MAX = 10;
const ROW_BUTTONS = 5;
const ROWS_MAX = 5;

// ───────────────────────────────────────────────────────────── text

/** what Discord renders from an id: people, roles, channels, times */
const TOKEN = /(<(?:@[!&]?\d{17,20}|#\d{17,20}|t:-?\d{1,13}(?::[tTdDfFRsS])?)>)/;
const ESCAPED = /\\([\\*_~`|>#[\]()-])/g;

function escapePiece(text: string): string {
  // labels arrive escaped: take that off first, so nothing is escaped twice
  return escapeMarkdown(text.replace(ESCAPED, "$1"), { heading: true, maskedLink: true, bulletedList: true, numberedList: true }).replace(/^(\s*)-#/gm, "$1\\-#");
}

/** a line as plain text: mentions, channels and times stay, every other markdown is shown as typed */
export function safeLine(text: string): string {
  return text
    .replace(/\s+/g, " ")
    .trim()
    .split(TOKEN)
    .map((piece, i) => (i % 2 ? piece : escapePiece(piece)))
    .join("");
}

/** a warning or access line: written by code, so its spoilers and bold stay; a link can't hide where it leads */
function codeLine(text: string): string {
  return text.replace(/\s+/g, " ").trim().replace(/\]\(/g, "]\u200b(");
}

/** cut without leaving half a mention, a lone backslash, an open spoiler or an open quote behind */
export function cutLine(text: string, max: number): string {
  if (text.length <= max) return text;
  const quotes = (of: string): number => of.match(/"/g)?.length ?? 0;
  let out = cut(text, max - 3).slice(0, -1).replace(/<[^>]*$/, "").replace(/\\+$/, "").trimEnd();
  // a summary puts typed names in quotes: where one ends must stay clear when more follows
  if (quotes(out) % 2 && quotes(text) % 2 === 0) out += '"';
  if ((out.match(/(?<!\\)\|\|/g)?.length ?? 0) % 2) out += "||";
  return `${out}…`;
}

const number = (n: number): string => n.toLocaleString("en-US");
const mention = (id: string): string => `<@${id}>`;
const unixTime = (at: Date): number => Math.floor(at.getTime() / 1000);

/** blocks at the most detail that fits; every block stays, whatever has to be shortened */
function fit(blocks: (level: number) => string[], levels: number, budget: number): string {
  for (let level = 0; level < levels; level++) {
    const text = blocks(level).join("\n");
    if (text.length <= budget) return text;
  }
  const last = blocks(levels - 1);
  const each = Math.floor(budget / Math.max(1, last.length)) - 1;
  return last.map((block) => cutLine(block, each)).join("\n");
}

// ───────────────────────────────────────────────────────────── one step on the card

/** `people`: how long the list of a mass step's people may be */
type Detail = { summary: number; text: number; access: number; warnings: number; line: number; people: number; names: boolean };
const DETAILS: readonly Detail[] = [
  { summary: 500, text: TEXT_PREVIEW, access: 8, warnings: 10, line: 600, people: 1_000, names: true },
  { summary: 300, text: TEXT_PREVIEW, access: 8, warnings: 8, line: 300, people: 600, names: true },
  { summary: 180, text: 150, access: 4, warnings: 4, line: 180, people: 300, names: true },
  { summary: 120, text: 60, access: 2, warnings: 2, line: 110, people: 0, names: false },
];
/** what a step gets on a card that is still too full: a short look at everything, or one line that counts what it leaves out */
const SHORT: Detail = { summary: 80, text: 20, access: 1, warnings: 1, line: 90, people: 0, names: false };
const BRIEF_MAX = 130;
const TOO_FULL = "⚠️ Too much for one card: some steps only count what isn't shown. To read all of it, cancel and ask for fewer steps at a time.";

const SUB = "   ↳ ";
/** Discord shows these from their id, so a name is only added when the step makes the thing disappear */
const SHOWN_BY_ID: ReadonlySet<TargetRef["kind"]> = new Set<TargetRef["kind"]>(["role", "channel", "category", "thread"]);
const NAMELESS: ReadonlySet<TargetRef["kind"]> = new Set<TargetRef["kind"]>(["zaru_row", "setting"]);

/** the names behind the ids, in brackets: "(@rahul)". Core escaped them already */
function namesOf(step: PlannedStep): string {
  const { targets, summary, effect } = step.prepared;
  if (targets.length > 3) return "";
  const names = targets
    .filter((t) => t.label && t.label !== t.id && !NAMELESS.has(t.kind) && !t.id.startsWith("pending:"))
    .filter((t) => !SHOWN_BY_ID.has(t.kind) || effect?.destroys)
    .map((t) => codeLine(t.label))
    .filter((name) => !summary.includes(name));
  return names.length ? ` (${[...new Set(names)].join(", ")})` : "";
}

function unitOf(step: PlannedStep): string {
  const kinds = new Set((step.prepared.velocity ?? []).map((charge) => charge.kind));
  const targets = step.prepared.targets.map((t) => t.kind);
  if (kinds.has("messages") || targets.includes("message")) return "messages";
  if (["members", "grant", "dm", "ban", "kick", "punish"].some((kind) => kinds.has(kind as never)) || targets.some((kind) => kind === "member" || kind === "user")) return "members";
  if (targets.length > 1 && targets.every((kind) => kind === "channel" || kind === "category")) return "channels";
  return "things";
}

const characters = (n: number): string => `${number(n)} character${n === 1 ? "" : "s"}`;

/** the exact text a step posts or keeps, quoted: its first 300 characters and how long it is */
function quotedText(what: string, text: string, max: number): string[] {
  const all = [...text];
  const shown = all.slice(0, max).join("");
  const head = `${what} (${all.length > max ? `the first ${number(max)} of ` : ""}${characters(all.length)}):`;
  const quoted = shown
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => `> ${line.split(TOKEN).map((piece, i) => (i % 2 ? piece : escapePiece(piece))).join("")}`);
  return [`${SUB}${head}`, ...quoted];
}

function subLines(lines: readonly string[], shown: number, line: number, what: string, render = codeLine): string[] {
  const out = lines.slice(0, shown).map((text) => `${SUB}${cutLine(render(text), line)}`);
  if (lines.length > shown) out.push(`${SUB}(and ${lines.length - shown} more ${what})`);
  return out;
}

/** the links in the part of a text that `quotedText` leaves out: who approves must know of them */
function hiddenLinks(text: string | undefined, max: number): string[] {
  const all = [...(text ?? "")];
  if (all.length <= max) return [];
  const seen = new Set(extractHosts(all.slice(0, max).join("")).map(({ host }) => host));
  const hosts = extractHosts(text!).map(({ host }) => host).filter((host) => !seen.has(host));
  return hosts.length ? [`The part not shown links to ${hosts.slice(0, 3).join(", ")}${hosts.length > 3 ? ` and ${hosts.length - 3} more` : ""}`] : [];
}

/** `textIsPrivate`: the card says nothing of what is in the text, its links included; the asker reads them in private */
const warningsOf = (step: PlannedStep, text: number, textIsPrivate = false): string[] => [...(textIsPrivate ? [] : hiddenLinks(step.prepared.text, text)), ...(step.prepared.warnings ?? [])];

/** what someone gains comes first, so the lines there is no room for are the others */
function accessOf(step: PlannedStep): string[] {
  const lines = step.prepared.effect?.access ?? [];
  return [...lines.filter(isGainLine), ...lines.filter((line) => !isGainLine(line))];
}

/** a mass step's first ten people, when the step names them. Whoever there is no room for is counted, never half a name */
function sampleLine(step: PlannedStep, max: number): string[] {
  const people = step.prepared.targets.filter((t) => t.kind === "member" || t.kind === "user");
  if (people.length <= 3) return [];
  const shown = people.slice(0, SAMPLE_MAX).map((t) => `${mention(t.id)} (${codeLine(t.label)})`);
  while (shown.length > 1 && shown.join(", ").length > max) shown.pop();
  const rest = Math.max(people.length, step.prepared.count ?? 0) - shown.length;
  return [`${SUB}${shown.join(", ")}${rest > 0 ? ` and ${number(rest)} more` : ""}`];
}

/** the tool that sends a member a message from the staff (tools/members/dm.ts) */
export const DM_TOOL = "dm_member";
/** what a step of these does with its text. Who approves one reads all of it: a DM, and an answer ZARU will give (tools/read/kb.ts), "DMs" below for both */
const WHOLE: ReadonlyMap<string, string> = new Map([[DM_TOOL, "this text"], ["knowledge", "saves this text"]]);
const isWhole = (step: PlannedStep): boolean => WHOLE.has(step.tool) && !!step.prepared.text;
const LONG_DMS = "The full texts are in the file.";
const NO_FILE = "⚠️ The texts are too long to show here, so this card can't be approved. Cancel it and ask again with shorter ones.";

const badgeOf = (step: PlannedStep): string => (step.why === "risk" || step.prepared.risk === "confirm" ? "⛔" : "🔶");

/** one step as the person approving it reads it: what it does, its text (or that they have it in private), who gains or loses what, warnings */
function stepBlock(step: PlannedStep, d: Detail, textIsPrivate = false, wholeDms = false): string {
  const { prepared } = step;
  const shownText = wholeDms && isWhole(step) ? Infinity : d.text;
  const undoes = step.undoOf === undefined ? "" : ` · undoes action #${step.undoOf}`;
  const count = (prepared.count ?? 0) > 1 ? ` · affects about ${number(prepared.count!)} ${unitOf(step)}` : "";
  const forever = prepared.irreversible ? ` · can't be fully undone (${cutLine(safeLine(prepared.irreversible), Math.min(160, d.line))})` : "";
  const lines = [`${step.step}. ${badgeOf(step)} ${cutLine(safeLine(prepared.summary), d.summary)}${d.names ? namesOf(step) : ""}${count}${undoes}${forever}`];
  if (prepared.text && textIsPrivate) lines.push(`${SUB}(their own text, ${characters([...prepared.text].length)}: only they see it)`);
  else if (prepared.text) lines.push(...quotedText(isPersonal(step.tool) ? "with this text" : (WHOLE.get(step.tool) ?? "posts this text"), prepared.text, shownText));
  lines.push(...subLines((prepared.effect?.access.length ?? 0) > d.access ? accessOf(step) : (prepared.effect?.access ?? []), d.access, d.line, "access changes"));
  if (d.names) lines.push(...sampleLine(step, d.people));
  lines.push(...subLines(warningsOf(step, shownText, textIsPrivate).map((w) => (/^\p{Extended_Pictographic}/u.test(w.trim()) ? w : `⚠️ ${w}`)), d.warnings, d.line, "warnings"));
  return lines.join("\n");
}

/** the text of a note or reminder asked for in private: the card is in the channel, so it goes to the asker alone (ownTexts) */
const isPrivateText = (plan: PlanRecord, step: PlannedStep): boolean => plan.replyVisibility === "private" && !!step.prepared.text && isPersonal(step.tool);

/** those steps with their texts, for the asker's private reply; null when the card shows everything */
export function ownTexts(plan: PlanRecord, color?: string): EmbedBuilder | null {
  const steps = plan.steps.filter((step) => isPrivateText(plan, step));
  if (!steps.length) return null;
  return knoxEmbed(color)
    .setTitle("On your card, for your eyes only")
    .setDescription(fit((level) => steps.map((step) => stepBlock(step, DETAILS[level]!)), DETAILS.length, DESCRIPTION_MAX));
}

/** a step on one line of at most `max` characters: the summary gives way, never the count of what isn't shown */
function briefBlock(step: PlannedStep, max: number, textIsPrivate = false): string {
  const { prepared } = step;
  const count = (n: number, what: string): string[] => (n ? [`${n} ${what}${n === 1 ? "" : "s"}`] : []);
  const left = [...count(warningsOf(step, 0, textIsPrivate).length, "warning"), ...count(prepared.effect?.access.length ?? 0, "access change"), ...(prepared.text ? ["its text"] : [])];
  const start = `${step.step}. ${badgeOf(step)} `;
  const end = left.length ? ` (not shown: ${left.join(", ")})` : "";
  return `${start}${cutLine(safeLine(prepared.summary), max - start.length - end.length)}${end}`;
}

/** the steps at the most detail that fits; the ones with a warning or an access line keep theirs longest. null when only counting them would, or shortening a DM */
function fitSteps(plan: PlanRecord, budget: number, tooFull: boolean, wholeDms: boolean): string | null {
  const { steps } = plan;
  const [, , , compact] = DETAILS;
  const careful = new Set(steps.filter((step) => step.prepared.effect?.access.length || warningsOf(step, SHORT.text, isPrivateText(plan, step)).length));
  const brief = (step: PlannedStep): string => briefBlock(step, BRIEF_MAX, isPrivateText(plan, step));
  const at = (d: Detail) => (step: PlannedStep): string => stepBlock(step, d, isPrivateText(plan, step), wholeDms);
  const ways: Array<[others: (step: PlannedStep) => string, careful: (step: PlannedStep) => string]> = tooFull
    ? [[brief, at(compact!)], [brief, at(SHORT)]]
    : [...DETAILS.map((d): [(step: PlannedStep) => string, (step: PlannedStep) => string] => [at(d), at(d)]), [at(SHORT), at(compact!)], [at(SHORT), at(SHORT)]];
  for (const [others, own] of ways) {
    const text = steps.map((step) => (careful.has(step) ? own : others)(step)).join("\n");
    if (text.length <= budget) return text;
  }
  return tooFull ? steps.map((step) => briefBlock(step, Math.min(BRIEF_MAX, Math.floor(budget / steps.length) - 1), isPrivateText(plan, step))).join("\n") : null;
}

/** "⚠️ Can't be undone: step 2 (delete <#…>), step 3 (kick <@…>)", or null */
function irreversibleLine(steps: readonly PlannedStep[], room = 900): string | null {
  const lasting = steps.filter((step) => step.prepared.irreversible);
  if (!lasting.length) return null;
  const full = `${CANT_UNDO}: ${lasting.map((step) => `step ${step.step} (${cutLine(safeLine(step.prepared.summary), 90)})`).join(", ")}`;
  if (full.length <= room) return full;
  return `${CANT_UNDO}: steps ${lasting.map((step) => step.step).join(", ")}`;
}

/** why the steps wait for a tap */
function reasonLine(plan: PlanRecord): string {
  const reasons: string[] = [];
  const effects = plan.steps.map((step) => step.prepared.effect);
  const has = (key: "destroys" | "punishes" | "grants" | "lowers" | "alarm") => effects.some((effect) => effect?.[key]);
  if (has("destroys") || plan.steps.some((step) => step.prepared.irreversible)) reasons.push("destructive");
  if (has("punishes")) reasons.push("acts against someone");
  if (has("grants")) reasons.push("gives access or power");
  if (has("lowers")) reasons.push("lowers a protection");
  if (has("alarm")) reasons.push("switches off or moves an alarm");
  if (effects.some((effect) => (effect?.fanout ?? 0) > 1) || plan.steps.some((step) => (step.prepared.count ?? 0) > 1)) reasons.push("touches several things at once");
  const read = plan.tainted ? `I read ${cutLine(plan.taintSources.length ? plan.taintSources.slice(0, 4).map(safeLine).join(", ") : "other people's text", 400)}, so I need your OK.` : null;
  if (reasons.length) return [`Needs a tap: ${reasons.join(", ")}.`, read].filter(Boolean).join(" ");
  return read ?? "Needs a tap: I want to be sure you meant this.";
}

// ───────────────────────────────────────────────────────────── buttons

export const planButtonId = (action: "ok" | "no", planId: string): string => `${AI_BUTTON_PREFIX}${action}:${planId}`;
export const undoButtonId = (kind: "a" | "p" | "t", id: string | number): string => `${AI_BUTTON_PREFIX}undo:${kind}:${id}`;
export const stopButtonId = (kind: "t" | "p", id: string): string => `${AI_BUTTON_PREFIX}stop:${kind}:${id}`;
export const showButtonId = (turnId: string): string => `${AI_BUTTON_PREFIX}show:${turnId}`;
/** [Change...] on a waiting card, and the form it opens */
export const editButtonId = (planId: string): string => `${AI_BUTTON_PREFIX}edit:${planId}`;
export const editFormId = (planId: string): string => `${AI_BUTTON_PREFIX}em:${planId}`;

/** [Archive instead] and [Which ones?] on a waiting card, and [Preview restore] under the note about a big loss (ui/pressed.ts) */
export const archiveButtonId = (planId: string): string => `${AI_BUTTON_PREFIX}arch:${planId}`;
export const namesButtonId = (planId: string): string => `${AI_BUTTON_PREFIX}names:${planId}`;
export const previewButtonId = (backupId: number): string => `${AI_BUTTON_PREFIX}bk:${backupId}`;

const button = (customId: string, label: string, style: ButtonStyle): ButtonBuilder => new ButtonBuilder().setCustomId(customId).setLabel(label).setStyle(style);

/** a card that takes earlier actions back is made from the ledger: there is nothing to change on it, only to approve or cancel */
export const isUndoPlan = (plan: Pick<PlanRecord, "steps">): boolean => plan.steps.some((step) => step.undoOf !== undefined);
/** steps can be left out of this one: with a single step, [Cancel] or a reply says the same */
export const isChangeable = (plan: Pick<PlanRecord, "steps">): boolean => plan.steps.length > 1 && !isUndoPlan(plan);

/** hiding a channel does what most deletes are for, and loses nothing. A category has no messages to keep */
export const canArchive = (plan: Pick<PlanRecord, "steps">): boolean => plan.steps.length === 1 && plan.steps[0]!.tool === "delete_channel" && !isUndoPlan(plan) && plan.steps[0]!.prepared.targets[0]?.kind === "channel";
/** the card counts names that not everyone who reads it may know */
export const leavesNamesOut = (plan: Pick<PlanRecord, "steps">): boolean => plan.steps.some(({ prepared: { input } }) => input !== null && typeof input === "object" && !Array.isArray(input) && Number(input.unnamed) > 0);

export const approveButtons = (plan: Pick<PlanRecord, "id" | "steps">): ButtonBuilder[] => [
  button(planButtonId("ok", plan.id), "Approve", ButtonStyle.Danger),
  ...(isChangeable(plan) ? [button(editButtonId(plan.id), "Change...", ButtonStyle.Secondary)] : []),
  ...(canArchive(plan) ? [button(archiveButtonId(plan.id), "Archive instead", ButtonStyle.Primary)] : []),
  ...(leavesNamesOut(plan) ? [button(namesButtonId(plan.id), "Which ones?", ButtonStyle.Secondary)] : []),
  button(planButtonId("no", plan.id), "Cancel", ButtonStyle.Secondary),
];
export const stopButton = (kind: "t" | "p", id: string): ButtonBuilder => button(stopButtonId(kind, id), "Stop", ButtonStyle.Secondary);
export const undoButton = (kind: "a" | "p" | "t", id: string | number): ButtonBuilder => button(undoButtonId(kind, id), kind === "p" ? "Undo all" : "Undo", ButtonStyle.Secondary);
export const previewButton = (backupId: number): ButtonBuilder => button(previewButtonId(backupId), "Preview restore", ButtonStyle.Primary);
export const showButton = (turnId: string): ButtonBuilder => button(showButtonId(turnId), "Show me", ButtonStyle.Primary);
/** opens the server's normal ticket form for whoever presses it; with another id, what that id's handler opens */
export const ticketButton = (id: string = TICKET_OPEN_ID): ButtonBuilder => button(id, "Talk to staff", ButtonStyle.Secondary).setEmoji("🎫");

export function rowsOf(buttons: readonly ButtonBuilder[]): ActionRowBuilder<ButtonBuilder>[] {
  const rows: ActionRowBuilder<ButtonBuilder>[] = [];
  for (let i = 0; i < buttons.length && rows.length < ROWS_MAX; i += ROW_BUTTONS) rows.push(new ActionRowBuilder<ButtonBuilder>().addComponents(buttons.slice(i, i + ROW_BUTTONS)));
  return rows;
}

// ───────────────────────────────────────────────────────────── the approval card

const planFooter = (planId: string): string => `plan #${planId}`;

export type ApprovalCard = {
  embed: EmbedBuilder;
  buttons: ButtonBuilder[];
  /** whether Claude's prose fitted on the card */
  proseShown: boolean;
  /** the texts that are approved whole, when they don't fit on the card: it has to be posted with the card */
  file: string | null;
};

/** every text of the card that is approved whole: a DM with whom it is for, an answer with what is done with it */
const dmFile = (plan: PlanRecord): string => {
  const headOf = ({ tool, prepared }: PlannedStep): string => (tool === DM_TOOL ? `to ${prepared.targets.map((t) => `${t.label} (${t.id})`).join(", ")}` : prepared.summary);
  return plan.steps.filter(isWhole).map((step) => `Step ${step.step}, ${headOf(step).replace(ESCAPED, "$1")}:\n\n${step.prepared.text}\n`).join("\n----------\n\n");
};

/** a card's or an answer's file, as part of the message it goes with */
export const filesOf = (text: string | null | undefined): { files?: AttachmentBuilder[] } => (text ? { files: [new AttachmentBuilder(Buffer.from(text, "utf8"), { name: "answer.md" })] } : {});

/**
 * What can't be undone, who acts, the steps, why they wait (and `notes`: what an undo leaves out), then Claude's
 * words, then who may approve and until when.
 * The prose is left out when the plan read others' text, whatever the caller passes; a sensitive turn passes none.
 * `sendsFile`: the caller posts `file` with the card. Where it can't, a card whose DMs or answers don't fit has no [Approve].
 */
export function approvalCard(plan: PlanRecord, opts: { color?: string; prose?: string | null; notes?: readonly string[]; sendsFile?: boolean }): ApprovalCard {
  const lasting = irreversibleLine(plan.steps);
  const notes = fit((level) => (opts.notes ?? []).map((note) => cutLine(safeLine(note), DETAILS[level]!.line)), DETAILS.length, 1_200);
  const foot = `Only ${mention(plan.requesterId)} can approve · expires <t:${unixTime(plan.expiresAt)}:R>`;
  const hasDms = plan.steps.some(isWhole);
  const lay = (tooFull: boolean, wholeDms: boolean) => {
    const first = tooFull ? irreversibleLine(plan.steps, 0) : lasting;
    const head = [...(first ? [first] : []), `Acting as ${mention(plan.requesterId)} with their own Discord permissions.`];
    const why = [...(tooFull ? [TOO_FULL] : []), ...(hasDms && !wholeDms ? [opts.sendsFile ? LONG_DMS : NO_FILE] : []), reasonLine(plan), ...(notes ? [notes] : [])].join("\n");
    // everything but the steps, with the line they go on
    const fixed = [...head, "", "", "", why, "", foot].join("\n").length;
    return { head, why, fixed, wholeDms, steps: fitSteps(plan, DESCRIPTION_MAX - fixed, tooFull, wholeDms) };
  };
  let view = lay(false, true);
  if (view.steps === null && hasDms) view = lay(false, false);
  if (view.steps === null) view = lay(true, false);
  const { head, why, fixed } = view;
  const steps = view.steps ?? "";
  const inFile = hasDms && !view.wholeDms;

  // a link in an embed could hide where it leads
  const prose = plan.tainted ? "" : (opts.prose ?? "").trim().replace(/\]\(/g, "]\u200b(");
  const room = Math.min(PROSE_MAX, DESCRIPTION_MAX - fixed - steps.length - 20);
  const proseShown = prose.length > 0 && prose.length <= room;
  const embed = knoxEmbed(opts.color)
    .setTitle(CARD_TITLE)
    .setDescription([...head, "", steps, "", why, ...(proseShown ? ["", `**ZARU:** ${prose}`] : []), "", foot].join("\n"))
    .setFooter({ text: planFooter(plan.id) });
  if (lasting) embed.setColor(RED);
  const [approve, ...others] = approveButtons(plan);
  return { embed, buttons: inFile && !opts.sendsFile ? others : [approve!, ...others], proseShown, file: inFile && opts.sendsFile ? dmFile(plan) : null };
}

// ───────────────────────────────────────────────────────────── the card while it runs, and after

/** one step's result on a card, with what its tool adds for people: a line for each of its lines */
export type StepView = StepResult & { detail?: string | null };

function resultLines(plan: PlanRecord, results: ReadonlyMap<number, StepView>, waiting: (step: PlannedStep) => string): (level: number) => string[] {
  return (level) => {
    const d = DETAILS[level]!;
    return plan.steps.map((step) => {
      const result = results.get(step.step);
      if (!result) return waiting(step);
      const lines = [`${step.step}. ${cutLine(safeLine(result.line), d.summary)}`];
      if (result.ok) {
        lines.push(...subLines(step.prepared.effect?.access ?? [], d.access, d.line, "access changes"));
        if (result.detail) lines.push(...subLines(result.detail.split("\n"), d.warnings, d.line, "notes", safeLine));
      }
      return lines.join("\n");
    });
  };
}

const shortStep = (step: PlannedStep): string => cutLine(safeLine(step.prepared.summary), 140);

/** ✅ done, ▸ running, ▢ waiting; with [Stop], which works between steps */
export function progressCard(plan: PlanRecord, state: { results: readonly StepView[]; current: number | null; note?: string | null; color?: string }): { embed: EmbedBuilder; buttons: ButtonBuilder[] } {
  const results = new Map(state.results.map((r) => [r.step, r]));
  const note = state.note ? cutLine(safeLine(state.note), 200) : null;
  const lines = resultLines(plan, results, (step) => (step.step === state.current ? [`${step.step}. ▸ ${shortStep(step)}`, ...(note ? [`${SUB}${note}`] : [])].join("\n") : `${step.step}. ▢ ${shortStep(step)}`));
  const head = state.current === null && note ? `${note}\n` : "";
  const embed = knoxEmbed(state.color)
    .setTitle("Working on it…")
    .setDescription(head + fit(lines, DETAILS.length, DESCRIPTION_MAX - head.length))
    .setFooter({ text: planFooter(plan.id) });
  return { embed, buttons: [stopButton("p", plan.id)] };
}

/** the card once a plan ended: ✅ and ❌ lines, ⏭ for what never ran, and [Undo all] when something can be undone */
export function resultCard(plan: PlanRecord, input: { title: string; note?: string | null; results: readonly StepView[]; undoable: boolean; color?: string }): { embed: EmbedBuilder; buttons: ButtonBuilder[] } {
  const results = new Map(input.results.filter((r) => !r.skipped).map((r) => [r.step, r]));
  const head = input.note ? `${cutLine(safeLine(input.note), 700)}\n\n` : "";
  const foot = plan.decidedBy ? `\n\nApproved by ${mention(plan.decidedBy)}` : "";
  const lines = resultLines(plan, results, (step) => `${step.step}. ⏭ ${shortStep(step)}`);
  const embed = knoxEmbed(input.color)
    .setTitle(input.title)
    .setDescription(head + fit(lines, DETAILS.length, DESCRIPTION_MAX - head.length - foot.length) + foot)
    .setFooter({ text: planFooter(plan.id) });
  if (input.results.some((r) => !r.ok && !r.skipped)) embed.setColor(RED);
  return { embed, buttons: input.undoable ? [undoButton("p", plan.id)] : [] };
}

/** a card that is over before it ran: "Cancelled.", "Expired. Ask again.", REPLACED */
export function closedCard(planId: string, text: string, color?: string): { embed: EmbedBuilder; buttons: ButtonBuilder[] } {
  return { embed: knoxEmbed(color).setDescription(text).setFooter({ text: planFooter(planId) }), buttons: [] };
}

// ───────────────────────────────────────────────────────────── steps that ran at once

/**
 * The "Done" block under an answer: ✅ and ❌ lines, with [Undo] when any step can be undone. A block that shows only some
 * of a turn's steps is `numbered` even with one line, so that undoing another step never marks this one.
 */
export function doneBlock(executed: readonly ExecutedStep[], opts: { turnId: string; color?: string; numbered?: boolean }): { embed: EmbedBuilder; buttons: ButtonBuilder[] } | null {
  if (!executed.length) return null;
  const numbered = opts.numbered ?? executed.length > 1;
  const worked = executed.filter((step) => step.ok).length;
  const title = worked === executed.length ? DONE_TITLES[0] : worked ? DONE_TITLES[1] : DONE_TITLES[2];
  const lines = (level: number): string[] =>
    executed.map((step) => {
      const d = DETAILS[level]!;
      return [`${numbered ? `${step.step}. ` : ""}${cutLine(safeLine(step.line), d.summary)}`, ...subLines(step.access ?? [], d.access, d.line, "access changes")].join("\n");
    });
  return {
    embed: knoxEmbed(opts.color).setTitle(title).setDescription(fit(lines, DETAILS.length, DONE_MAX)),
    buttons: executed.some((step) => step.undoable) ? [undoButton("t", opts.turnId)] : [],
  };
}

const UNDONE = "↩️ undone by";

/** adds "↩️ undone by <@x>" to the lines of these steps; "only" is a block with a single, unnumbered step */
export function markUndone(description: string, steps: ReadonlySet<number>, by: string): string {
  const lines = description.split("\n");
  const numbered = lines.some((line) => /^\d+\. /.test(line));
  const marked = lines.map((line) => {
    const at = /^(\d+)\. ✅/.exec(line);
    const hit = numbered ? at !== null && steps.has(Number(at[1])) : line.startsWith("✅");
    return hit && !line.includes(UNDONE) ? `${line} · ${UNDONE} ${mention(by)}` : line;
  });
  const out = marked.join("\n");
  return out.length <= DESCRIPTION_MAX ? out : description;
}

// ───────────────────────────────────────────────────────────── editing a posted message

/** what our own edits answered with: the gateway repeats an edit a moment later, and the next patch must not miss it */
const edited = new Map<string, Message>();
const EDITED_MAX = 200;

/** the message as Discord last reported it: the one on a button press grows old while a plan runs */
function latest(message: Message): Message {
  const known = [message, message.channel?.messages?.cache.get(message.id), edited.get(message.id)].filter((m): m is Message => m != null);
  return known.reduce((newest, m) => ((m.editedTimestamp ?? 0) >= (newest.editedTimestamp ?? 0) ? m : newest));
}

/**
 * Runs `work`, which posts or edits in this channel. Discord takes no edit in an archived thread, and a new message
 * opens one for good: where ZARU may archive it again, the thread is open just while this runs.
 */
export async function inOpenThread<T>(channel: Message["channel"] | SendableChannels | null, work: () => Promise<T>): Promise<T> {
  if (!channel?.isThread() || !channel.archived || !channel.manageable) return work();
  const archive = (on: boolean) => channel.setArchived(on, "ZARU AI · its message in an archived thread").catch((err: unknown) => logger.warn({ err, channelId: channel.id }, "a thread could not be opened for a message and archived again"));
  await archive(false);
  return work().finally(() => archive(true));
}

/** edits a posted card in its channel's order; the patch starts from what the message shows by then */
export function editMessage(message: Message, patch: (now: Message) => MessagePatch & { content?: string }, final = true): Promise<boolean> {
  const edit = async (): Promise<void> => {
    const now = await message.edit(patch(latest(message)));
    edited.delete(message.id);
    edited.set(message.id, now);
    for (const id of edited.keys()) if (edited.size > EDITED_MAX) edited.delete(id);
  };
  // only what stays on the card is worth opening a thread for
  return scheduleEdit(message.channelId, message.id, () => (final ? inOpenThread(message.channel, edit) : edit()), { final });
}

/**
 * Stores which message a plan's card is, as soon as it is posted: Approve works on that message only. Tried twice.
 * After false nobody can ever approve it, so the caller cancels the plan and takes the card away.
 */
export async function bindCard(store: AgentStore, plan: PlanRecord, message: Message): Promise<boolean> {
  for (const lastTry of [false, true]) {
    try {
      await store.plans.setCard(plan.id, plan.guildId, message.channelId, message.id);
      return true;
    } catch (err) {
      logger.warn({ err, planId: plan.id, lastTry }, "could not store where an approval card is");
    }
  }
  return false;
}

/** a card's message by its stored ids, only in this guild; null when it is gone */
export async function findMessage(guild: Guild, channelId: string | null, messageId: string | null): Promise<Message | null> {
  if (!channelId || !messageId) return null;
  try {
    const channel = guild.channels.cache.get(channelId) ?? (await guild.channels.fetch(channelId));
    if (!channel?.isTextBased() || channel.guildId !== guild.id) return null;
    return await channel.messages.fetch(messageId);
  } catch (err) {
    logger.debug({ err, guildId: guild.id, channelId, messageId }, "an AI card's message can't be read");
    return null;
  }
}

/** the card of a plan that is over without having run, wherever it stands: this line, and its buttons go. Only looks: Approve asks the database */
export async function closeCard(guild: Guild, plan: Pick<PlanRecord, "id" | "cardChannelId" | "cardMessageId">, line: string): Promise<void> {
  const message = await findMessage(guild, plan.cardChannelId, plan.cardMessageId);
  if (!message) return;
  const color = await cardColor(guild.client as unknown as KnoxClient, guild.id);
  await editMessage(message, (now) => withPlanCard(now, plan.id, closedCard(plan.id, line, color)));
}

/** a tool that only writes the asker's own notes or reminders: nobody else's business, so the mod log leaves its steps out */
export function isPersonal(tool: string): boolean {
  return agentRuntime()?.registry.get(tool)?.targetRule === "self_only";
}

/** the same for a step that ran, also one that took such a step back */
export const wasPersonal = (step: ExecutedStep): boolean => step.personal === true || isPersonal(step.tool);

/** the server's embed colour; undefined (the default) while its settings can't be read */
export async function cardColor(client: KnoxClient, guildId: string): Promise<string | undefined> {
  return client.guildConfig.get(guildId).then(
    (config) => config.settings.embedColor,
    () => undefined,
  );
}

/** an answer only the person who pressed the button sees */
export async function tell(interaction: ButtonInteraction, content: string): Promise<void> {
  const body = { content: cut(content, 2_000), allowedMentions: NO_PINGS } as const;
  try {
    if (interaction.deferred || interaction.replied) await interaction.followUp({ ...body, flags: MessageFlags.Ephemeral });
    else await interaction.reply({ ...body, flags: MessageFlags.Ephemeral });
  } catch (err) {
    logger.debug({ err, customId: interaction.customId }, "could not answer an AI button");
  }
}

export type MessagePatch = { embeds: EmbedBuilder[]; components: ActionRowBuilder<ButtonBuilder>[]; allowedMentions: typeof NO_PINGS };

function buttonsOf(message: Message): ButtonBuilder[] {
  const out: ButtonBuilder[] = [];
  for (const row of message.components ?? []) {
    const inner = (row as { components?: unknown }).components;
    if (!Array.isArray(inner)) continue;
    for (const part of inner as ButtonComponent[]) if (typeof part.customId === "string") out.push(ButtonBuilder.from(part));
  }
  return out;
}

const customIdOf = (b: ButtonBuilder): string => (b.data as { custom_id?: string }).custom_id ?? "";
const isPlanEmbed = (embed: { footer: { text: string } | null }, planId: string): boolean => embed.footer?.text === planFooter(planId);
const isDoneEmbed = (embed: { title: string | null; footer: unknown }): boolean => !embed.footer && (DONE_TITLES as readonly string[]).includes(embed.title ?? "");

/** the embeds ZARU wrote: Discord adds the previews of links itself, and sent back they would stay as copies */
const ownEmbeds = (message: Message) => message.embeds.filter((embed) => (embed.data.type ?? "rich") === "rich");

/** a message with one plan's card and buttons replaced; an answer's Done block, [Undo] and [Show me] stay as they are */
export function withPlanCard(message: Message, planId: string, card: { embed: EmbedBuilder; buttons: ButtonBuilder[] }): MessagePatch {
  let placed = false;
  const embeds = ownEmbeds(message).map((embed) => {
    if (!isPlanEmbed(embed, planId)) return EmbedBuilder.from(embed);
    placed = true;
    return card.embed;
  });
  if (!placed) embeds.unshift(card.embed);
  const own = new Set([planButtonId("ok", planId), editButtonId(planId), planButtonId("no", planId), archiveButtonId(planId), namesButtonId(planId), stopButtonId("p", planId), undoButtonId("p", planId)]);
  return { embeds, components: rowsOf([...card.buttons, ...buttonsOf(message).filter((b) => !own.has(customIdOf(b)))]), allowedMentions: NO_PINGS };
}

/** a message without some of its buttons */
export function withoutButtons(message: Message, customIds: readonly string[]): MessagePatch {
  const gone = new Set(customIds);
  return { embeds: ownEmbeds(message).map((embed) => EmbedBuilder.from(embed)), components: rowsOf(buttonsOf(message).filter((b) => !gone.has(customIdOf(b)))), allowedMentions: NO_PINGS };
}

/** a message whose undone steps say so: on a plan's card, or in the Done block of a turn; `done` drops the Undo button, and the one `pressed` always goes */
export function withUndone(message: Message, where: { planId: string } | { turnId: string }, steps: ReadonlySet<number>, by: string, done: boolean, pressed: string | null = null): MessagePatch {
  const embeds = ownEmbeds(message).map((embed) => {
    const mine = "planId" in where ? isPlanEmbed(embed, where.planId) : isDoneEmbed(embed);
    const copy = EmbedBuilder.from(embed);
    return mine && embed.description ? copy.setDescription(markUndone(embed.description, steps, by)) : copy;
  });
  const undo = "planId" in where ? undoButtonId("p", where.planId) : undoButtonId("t", where.turnId);
  return { embeds, components: rowsOf(buttonsOf(message).filter((b) => customIdOf(b) !== pressed && (!done || customIdOf(b) !== undo))), allowedMentions: NO_PINGS };
}

/** adds one line under an alert's text, without its button ("Lifted by <@owner>") */
export function withNote(message: Message, note: string): MessagePatch & { content?: string } {
  const [first, ...rest] = ownEmbeds(message).map((embed) => EmbedBuilder.from(embed));
  const patch = { components: [], allowedMentions: NO_PINGS };
  if (!first) return { ...patch, embeds: [], content: cut(`${message.content}\n${note}`, 2_000) };
  const text = first.data.description ?? "";
  return { ...patch, embeds: [first.setDescription(`${cut(text, DESCRIPTION_MAX - note.length - 1)}\n${note}`), ...rest] };
}
