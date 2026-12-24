// How ZARU answers one person from now on: the language and the length they chose (design-wave2.md §7.2). Only fixed
// choices are stored, so nothing written here can become an instruction, and only the asker's own row is touched. Undo
// is offered to that person alone.
import { z } from "zod";
import { AI_LANGUAGES, languageOf } from "../../../ai-languages.js";
import { prefsOf, setPref, type AiPrefs, type AnswerLength } from "../../../ai-prefs.js";
import { ToolRefusal } from "../../errors.js";
import { stepEffect } from "../../policy.js";
import { lowerEnum, p, toolSchema } from "../../registry.js";
import type { AgentTool, JsonObject, JsonValue, Prepared, TargetRef, ToolContext, ToolOutcome } from "../../types.js";
import { BOTH_MODES } from "./common.js";

type StyleInput = { language: string; length: "" | "normal" | AnswerLength };
/** what changes; null: back to automatic or normal */
type Style = Partial<Pick<AiPrefs, "language" | "length">>;

const LENGTH_WORDS: Record<AnswerLength, string> = { short: "short", detailed: "detailed" };

/** "in Hindi, short": a whole setting, or the part that changes */
export function styleWords(style: Style): string {
  const parts = [
    ...(style.language === undefined ? [] : [style.language ? `in ${languageOf(style.language)?.name ?? "the language of each message"}` : "in the language of each message"]),
    ...(style.length === undefined ? [] : [style.length ? LENGTH_WORDS[style.length] : "of normal length"]),
  ];
  return parts.join(", ");
}

/** the trusted line for <zaru_context>, in fixed words; null when nothing is set */
export function styleLine({ language, length }: Pick<AiPrefs, "language" | "length">): string | null {
  const chosen = languageOf(language);
  if (!chosen && !length) return null;
  const set = [...(chosen ? [`answer in ${chosen.words ?? chosen.name}`] : []), ...(length ? [LENGTH_WORDS[length]] : [])].join(", ");
  return [
    `the asker set: ${set}. This is for what you say to the asker, never for text you post or save for them`,
    ...(chosen ? [`Write in ${chosen.name} whatever a "language:" or "letters:" line below says, unless <request> itself asks for another language: then use that one, for this answer`] : []),
    ...(length === "short" ? ["short: at most 3 short lines, unless <request> or a button asks for more"] : length === "detailed" ? ["detailed: with reasons, steps or an example"] : []),
  ].join(". ");
}

const styleOf = (step: JsonValue): Style => step as Style;
const json = (style: Style): JsonObject => Object.fromEntries(Object.entries(style).filter(([, value]) => value !== undefined)) as JsonObject;
const target = (ctx: ToolContext): TargetRef => ({ kind: "zaru_row", id: `style:${ctx.guild.id}:${ctx.member.id}`, label: "how I answer you" });

async function save(ctx: ToolContext, style: Style): Promise<void> {
  try {
    await setPref(ctx.client.db, ctx.guild.id, ctx.member.id, style);
  } catch (err) {
    ctx.log.warn({ err }, "how somebody wants to be answered could not be saved");
    throw new ToolRefusal("unsupported", "I couldn't save that. Try again in a minute.");
  }
}

/** the parts of a setting that a change is about */
const only = (prefs: Style, keys: Style): Style => ({ ...(keys.language === undefined ? {} : { language: prefs.language ?? null }), ...(keys.length === undefined ? {} : { length: prefs.length ?? null }) });

export const myStyle: AgentTool<StyleInput, JsonObject> = {
  name: "my_style",
  group: "knowledge",
  description: 'How you answer the asker from now on. Only when they want it to last ("always answer me in Hindi", "keep your answers short from now on"); for one answer, just do it.',
  inputSchema: toolSchema({
    language: p.str('its English name, Hinglish too; "auto": the language of each message; "" leaves it'),
    length: p.str('normal, short or detailed; "" leaves it'),
  }),
  input: z.object({ language: z.string().max(40), length: lowerEnum(["", "normal", "short", "detailed"]) }).strict(),
  modes: BOTH_MODES,
  minRank: "member",
  askerPerms: [],
  botPerms: [],
  risk: "low",
  commands: [],
  targetRule: "self_only",
  async prepare(input, ctx): Promise<Prepared<JsonObject>> {
    const wanted = input.language.trim().toLowerCase();
    const language = languageOf(wanted);
    if (wanted && wanted !== "auto" && !language) throw new ToolRefusal("invalid", `I can keep one of these languages: ${AI_LANGUAGES.map(({ name }) => name).join(", ")}.`);
    const style: Style = { ...(wanted ? { language: language?.code ?? null } : {}), ...(input.length ? { length: input.length === "normal" ? null : input.length } : {}) };
    if (!Object.keys(style).length) throw new ToolRefusal("invalid", "Tell me a language or a length.");
    return { input: json(style), summary: `answer <@${ctx.member.id}> ${styleWords(style)} from now on`, risk: "low", targets: [target(ctx)], effect: stepEffect({ fanout: 1 }) };
  },
  async execute({ input }, ctx): Promise<ToolOutcome> {
    const style = styleOf(input);
    const before = only(await prefsOf(ctx.client.db, ctx.guild.id, ctx.member.id, { fresh: true }), style);
    await save(ctx, style);
    return {
      ok: true,
      summary: `Answers to <@${ctx.member.id}> are ${styleWords(style)} from now on.`,
      data: { note: "This answer already follows it." },
      undo: { tool: "my_style", data: { userId: ctx.member.id, before: json(before), after: json(style) }, summary: `answer ${styleWords(before)} again`, fidelity: "full" },
    };
  },
  async prepareUndo(raw, ctx): Promise<Prepared> {
    const { userId, before, after } = (raw ?? {}) as { userId?: string; before?: Style; after?: Style };
    if (!before || !after) throw new ToolRefusal("unsupported", "That can't be undone.");
    if (userId !== ctx.member.id) throw new ToolRefusal("self", "Only the person it belongs to can undo that.");
    const now = only(await prefsOf(ctx.client.db, ctx.guild.id, ctx.member.id, { fresh: true }), after);
    if (now.language !== after.language || now.length !== after.length) throw new ToolRefusal("drift", "You changed that again since then.");
    return { input: json(before), summary: `answer <@${ctx.member.id}> ${styleWords(before)} again`, risk: "low", targets: [target(ctx)], effect: stepEffect({ fanout: 1 }) };
  },
  async undo({ input }, ctx): Promise<ToolOutcome> {
    const style = styleOf(input);
    await save(ctx, style);
    return { ok: true, summary: `Answers to <@${ctx.member.id}> are ${styleWords(style)} again.` };
  },
};
