// Changing a card that still waits (design-wave2.md §7.1): what change_card, a reply to the card and [Change...] share.
// Nothing here can approve a card, and no stored step runs from here: Claude calls the tools again, and every step goes
// through the gate as if it were new. change_card is run by the loop itself, because it changes the rest of the turn.
import { randomInt } from "node:crypto";
import type { Guild } from "discord.js";
import { z } from "zod";
import { mayName } from "./context/header.js";
import { ToolRefusal } from "./errors.js";
import { lowerEnum, p, toolSchema } from "./registry.js";
import { cut, stripTrustedTags } from "./sanitize.js";
import type { AgentStore, AgentTool, JsonValue, PlanRecord, ToolContextBase } from "./types.js";
import { CANCELLED, closeCard, isChangeable, isUndoPlan } from "./ui/cards.js";

export const CHANGE_CARD = "change_card";
const WHAT = ["replace", "cancel"] as const;
export type ChangeCardInput = { card: string; what: (typeof WHAT)[number] };

const NOT_HERE = "No card of the asker's with that id waits where this answer can speak of it. <zaru_context> lists the ones that wait.";
const OVER = "That card has expired, was cancelled or already ran, so it can't be changed. Call the tools again if they still want it.";
const OTHER_CHANNEL = "That card stands in another channel, which not everyone here can read: tell the asker to change it there.";
const UNDO_CARD = "That card takes back something I did, so it can't be changed here: tell the asker to press Approve or Cancel on it.";
/** a second replace, or one after a write, would leave the asker guessing which steps belong to what */
export const NEW_MESSAGE = "This answer has already begun with something else, so tell the asker to do that in a new message.";
export const ALREADY_CHANGING = "That card is already being changed: call the tools for every step the new card should have.";
export const PRESS_CANCEL = "This answer has read other people's words, so it can't close a card: tell the asker to press Cancel on it.";
/** it ran, was cancelled or expired since */
export const gone = (): ToolRefusal => new ToolRefusal("drift", OVER);
export const CANCELLED_CARD = "The card is cancelled: nothing on it ran.";

/** the card's texts stay with the asker: said where others would read the change too */
export const privateCardLine = (plan: Pick<PlanRecord, "steps">): string =>
  isChangeable(plan) ? "That card came from a private request. Use [Change...] on it, or ask again with /zaru." : "That card came from a private request. Press Cancel on it and ask again with /zaru.";

// ───────────────────────────────────────────────────────────── the tool

const onlyInATurn = async (): Promise<never> => {
  throw new ToolRefusal("unsupported", "A card can only be changed while ZARU answers the person it waits for.");
};

export const changeCard: AgentTool<ChangeCardInput, ChangeCardInput> = {
  name: CHANGE_CARD,
  group: "messages",
  description: "For a card of the asker's that still waits. replace: call it first; you get its steps, then call the tools for every step of the new card. cancel: closes it.",
  inputSchema: toolSchema({ card: p.str("Its id in <zaru_context>"), what: p.str("What to do", WHAT) }),
  input: z.object({ card: z.string().min(1).max(60), what: lowerEnum(WHAT) }).strict(),
  modes: ["agent"],
  minRank: "mod",
  askerPerms: [],
  botPerms: [],
  risk: "low",
  commands: [],
  targetRule: "none",
  prepare: onlyInATurn,
  execute: onlyInATurn,
};

// ───────────────────────────────────────────────────────────── the card

export const DAY_MINUTES = 24 * 60;

/** 10 base36 characters, as every plan id */
export function newPlanId(): string {
  let id = "";
  for (let i = 0; i < 10; i++) id += randomInt(36).toString(36);
  return id;
}

/** a plan as it is now. One past its time comes back as expired by the database's clock, however wrong this PC's is */
export async function cardNow(store: AgentStore, guildId: string, planId: string): Promise<PlanRecord | null> {
  const plan = await store.plans.get(guildId, planId);
  if (plan?.status !== "pending") return plan;
  const mine = await store.plans.recent(guildId, { requesterId: plan.requesterId, sinceMinutes: DAY_MINUTES, limit: 50 });
  return mine.find((one) => one.id === planId) ?? plan;
}

/** the id as it stands in <zaru_context>, also when "card" or quotes came along with it */
export const cardIdOf = (input: Pick<ChangeCardInput, "card">): string => /[a-z0-9]+(?=\W*$)/.exec(input.card.toLowerCase())?.[0] ?? "";

/** the card this answer may change or close, or a refusal in words for Claude. Somebody else's card reads like one that isn't there */
export async function waitingCard(base: ToolContextBase, store: AgentStore, input: ChangeCardInput): Promise<PlanRecord> {
  const plan = await cardNow(store, base.guild.id, cardIdOf(input));
  const openly = base.replyVisibility !== "private";
  const place = plan?.cardChannelId ?? plan?.channelId;
  if (!plan || !place || plan.requesterId !== base.asker.userId || !mayName(base.guild, base.channel, openly, place)) throw new ToolRefusal("not_found", NOT_HERE);
  if (plan.status !== "pending") throw gone();
  if (!plan.cardMessageId) throw new ToolRefusal("not_found", NOT_HERE);
  if (isUndoPlan(plan)) throw new ToolRefusal("unsupported", UNDO_CARD);
  if (input.what === "replace") {
    // the new card stands in this channel for everyone, also when only the asker reads the answer
    if (!mayName(base.guild, base.channel, true, place, "messages")) throw new ToolRefusal("protected", OTHER_CHANNEL);
    if (openly && plan.replyVisibility === "private") throw new ToolRefusal("protected", privateCardLine(plan));
  }
  return plan;
}

/** pending → cancelled, and the card says so; false when it ran, was cancelled or expired in between */
export async function cancelCard(store: AgentStore, guild: Guild, plan: PlanRecord): Promise<boolean> {
  if (!(await store.plans.cancel(plan.id, plan.guildId, plan.requesterId))) return false;
  // the plan is over, whether or not Discord takes the edit
  void closeCard(guild, plan, CANCELLED).catch(() => undefined);
  return true;
}

/** whether the answer the card came from was held back from others; when nobody can say, it was */
export async function wasSensitive(store: AgentStore, plan: PlanRecord): Promise<boolean> {
  const turn = await store.turns.get(plan.guildId, plan.turnId).catch(() => null);
  return turn?.sensitive ?? true;
}

// ───────────────────────────────────────────────────────────── what the next card starts from

const idsIn = (text: string): string[] => text.match(/(?<!\d)\d{17,20}(?!\d)/g) ?? [];
/** a step on something another step is to create has no id yet, only a name */
const isPending = (id: string): boolean => id.startsWith("pending:");

const targetIds = (step: PlanRecord["steps"][number]): string[] => [...new Set(step.prepared.targets.flatMap((target) => [target.id, target.channelId ?? ""]).filter((id) => !isPending(id)).flatMap(idsIn))];

/** the ids the old steps really acted on, checked when the card was made. Ids that only stand in a step's text aren't among them: that is text Claude wrote */
export const seenOn = (plan: PlanRecord): string[] => [...new Set(plan.steps.flatMap(targetIds))];

/** "timeout_member on 123… + lock_channel on 456…": tool names and ids, so it may stand in <zaru_context> */
export function stepsInIds(plan: PlanRecord): string {
  return plan.steps.map((step) => {
    const ids = targetIds(step);
    return `${step.step}. ${step.tool}${ids.length ? ` on ${ids.slice(0, 5).join(", ")}${ids.length > 5 ? ` and ${ids.length - 5} more` : ""}` : ""}`;
  }).join(" · ");
}

/** how long each line may be so that all fit: short ones keep their length and leave the rest to the long ones */
function roomPerLine(lengths: readonly number[], max: number): number {
  let left = max;
  let lines = lengths.length;
  for (const length of [...lengths].sort((a, b) => a - b)) {
    const each = Math.floor(left / lines--);
    if (length > each) return each;
    left -= length;
  }
  return Infinity;
}

const tagless = (_key: string, value: unknown): unknown => (typeof value === "string" ? stripTrustedTags(value) : value);

/** the steps as Claude had called the tools, one JSON line each, with the ids they were on. A cut line says so: half a text must not be posted as the whole */
export function stepsAsCalls(plan: PlanRecord, max: number): string {
  const lines = plan.steps.map((step) => `${step.step}. ${JSON.stringify({ tool: step.tool, input: step.rawInput as JsonValue, on: targetIds(step).slice(0, 5) }, tagless)}`);
  const note = (length: number): string => ` (cut: ${length} characters in all; ask the asker for the whole text if this step stays)`;
  const room = roomPerLine(lines.map((line) => line.length + 1), max);
  return lines.map((line) => (line.length < room ? line : `${cut(line, Math.max(1, room - note(line.length).length - 1))}${note(line.length)}`)).join("\n");
}

/** what a plan keeps of the request (types.ts NewPlan, cut there too) */
const INSTRUCTION_MAX = 500;
const CHANGED = " / changed: ";

/** the old request with the change behind it. When both don't fit, the old part gives way */
export function changedInstruction(old: string, words: string): string {
  const fresh = cut(words.trim(), INSTRUCTION_MAX);
  const room = INSTRUCTION_MAX - CHANGED.length - fresh.length;
  return room > 0 && old.trim() ? `${cut(old.trim(), room)}${CHANGED}${fresh}` : fresh;
}
