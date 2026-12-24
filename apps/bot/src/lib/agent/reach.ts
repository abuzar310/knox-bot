// Where ZARU's AI may read, for whom it may work and whose messages it leaves out: one place that answers this for the
// recent chat, the reply chain, the message tools, the old chat and the server report (design-wave2.md §3.5). The
// rules themselves come from an area (areas/index.ts asks for them once at the start). Nobody has any: everything is as
// it always was. Somebody has some and they can't be read: closed, never open. This file loads nothing of the AI.
import type { Guild, GuildBasedChannel } from "discord.js";
import { logger } from "../../logger.js";
import { soon } from "./context/soon.js";
import type { AgentMode } from "./types.js";

export type ReachRules = {
  /** may Claude be called for this server, about this channel, for this kind of use? */
  aiAllowed(guild: Guild, use: "memberAnswers" | "staffAnswers" | "staffActions", channel: GuildBasedChannel | null): Promise<boolean>;
  /** an AI-free channel: neither read nor answered, in both modes, for everyone */
  aiStaysOut(channel: GuildBasedChannel): Promise<boolean>;
  /** whose messages are left out. mode "agent": nobody. mode "answer": everyone who switched it off, whoever asks */
  hiddenAuthors(guild: Guild, mode: AgentMode): Promise<{ has(userId: string): boolean }>;
};

/** undefined: no part of the bot has rules for this. null: one has, and they aren't there */
let rules: ReachRules | null | undefined;

/** null: there are rules, but they can't be read (yet), so every question gets the closed answer */
export function setReach(next: ReachRules | null): void {
  rules = next;
}

export function resetReachForTests(): void {
  rules = undefined;
}

/** a rule that takes longer counts as one that can't be read */
const RULE_MS = 2_000;

async function ask<T>(rule: keyof ReachRules, answers: { open: T; closed: T }, from: (rules: ReachRules) => Promise<T>): Promise<T> {
  const now = rules;
  if (now === undefined) return answers.open;
  if (now === null) return answers.closed;
  try {
    return await soon(Promise.resolve().then(() => from(now)), RULE_MS);
  } catch (err) {
    logger.warn({ err, rule }, "a rule about where ZARU's AI may read or work could not be asked: it counts as closed");
    return answers.closed;
  }
}

/** ReachRules.aiAllowed; a caller that can't name the server gets the closed answer wherever there are rules */
export function aiAllowed(guild: Guild | null, use: Parameters<ReachRules["aiAllowed"]>[1], channel: GuildBasedChannel | null): Promise<boolean> {
  return ask("aiAllowed", { open: true, closed: false }, async (now) => guild !== null && now.aiAllowed(guild, use, channel));
}

/** ReachRules.aiStaysOut: nothing of this channel goes to Claude */
export function aiStaysOut(channel: GuildBasedChannel): Promise<boolean> {
  return ask("aiStaysOut", { open: false, closed: true }, (now) => now.aiStaysOut(channel));
}

export type HiddenAuthors = { has(userId: string): boolean };
const NOBODY: HiddenAuthors = { has: () => false };
const EVERYBODY: HiddenAuthors = { has: () => true };

/** ReachRules.hiddenAuthors, without the asker: their own lines always stay. Staff turns leave nobody out, or the switch would hide people from moderators */
export async function hiddenAuthors(guild: Guild, mode: AgentMode, askerId: string | undefined): Promise<HiddenAuthors> {
  if (mode === "agent") return NOBODY;
  const hidden = await ask("hiddenAuthors", { open: NOBODY, closed: EVERYBODY }, (now) => now.hiddenAuthors(guild, mode));
  return { has: (userId) => userId !== askerId && hidden.has(userId) };
}

/** stands where a left-out message is named all the same, like the one somebody replied to */
export const NOT_SHARED = "(this message isn't shared with ZARU's AI)";
