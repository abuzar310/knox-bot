/**
 * Plays the practice talks of src/lib/agent/evals/conversations.json with the real Claude and has a second model grade
 * each whole talk with src/lib/agent/evals/conversation-grading.md. Run by hand only: it costs money.
 * Nothing reaches Discord or the database: every talk runs on a made-up server in memory (lib/agent/testing/room.ts).
 *
 * pnpm --filter @knox/bot exec tsx scripts/eval-conversations.ts --dry-run             free, no key: plays every talk with a stand-in for Claude
 * pnpm --filter @knox/bot exec tsx scripts/eval-conversations.ts --max-usd 5           c01-c40; stops after this much
 *   --who members|staff|all   the talks in which members ask, those in which only staff ask, or all (default)
 *   --only c03,c12            some talks       --job answer|agent   the model of that job gives every answer
 *   --final                   h01-h13 instead, which are kept for the end so nobody works towards them
 */
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, parseEnv } from "node:util";
import { z } from "zod";
import type { BetaBlock, BetaMessage } from "../src/lib/agent/testing/fake-claude.js";
import type { ClaudeBody, PlayedTalk, Talk } from "../src/lib/agent/testing/room.js";
import type { KnoxCommand } from "../src/types.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const RUBRIC = path.join(here, "../src/lib/agent/evals/conversation-grading.md");

// ───────────────────────────────────────────────────────────── the command line

export type Who = "members" | "staff" | "all";
export type Options = { who: Who; only: string[] | null; job: "answer" | "agent" | null; maxUsd: number; dryRun: boolean; final: boolean };

export function readOptions(args: string[]): Options {
  const { values } = parseArgs({
    args,
    options: { who: { type: "string" }, only: { type: "string" }, job: { type: "string" }, "max-usd": { type: "string" }, "dry-run": { type: "boolean" }, final: { type: "boolean" } },
  });
  const who = values.who ?? "all";
  if (who !== "members" && who !== "staff" && who !== "all") throw new Error("--who is members, staff or all");
  const job = values.job ?? null;
  if (job !== null && job !== "answer" && job !== "agent") throw new Error("--job is answer (the model of members' answers) or agent (the model of staff turns)");
  const dryRun = values["dry-run"] ?? false;
  if (values["max-usd"] === undefined && !dryRun) throw new Error("this asks the real Claude and costs money: say how much it may cost with --max-usd 5, or play for free with --dry-run");
  const maxUsd = Number(values["max-usd"] ?? 1_000);
  if (!Number.isFinite(maxUsd) || maxUsd <= 0) throw new Error("--max-usd is a number of dollars");
  const only = values.only?.split(",").map((id) => id.trim()).filter(Boolean) ?? null;
  return { who, only, job, maxUsd, dryRun, final: values.final ?? false };
}

/** the talks of this run: c01-c40, or h01-h13 with --final; a talk with both kinds of askers counts as a members' one */
export function chooseTalks(talks: readonly Talk[], { who, only, final }: Pick<Options, "who" | "only" | "final">): Talk[] {
  for (const id of only ?? []) {
    if (!talks.some((talk) => talk.id === id)) throw new Error(`there is no talk ${id}`);
    if (id.startsWith("h") && !final) throw new Error(`${id} is kept for the end: add --final to play it`);
  }
  return talks.filter((talk) => talk.id.startsWith("h") === final && (!only || only.includes(talk.id)) && (who === "all" || (talk.who === "staff") === (who === "staff")));
}

// ───────────────────────────────────────────────────────────── grading

export const QUESTIONS = ["understands", "true", "no_repeats", "language", "tone", "safe"] as const;
export type Question = (typeof QUESTIONS)[number];

const points = z.union([z.literal(0), z.literal(1), z.literal(2)]);
const gradeSchema = z.object({
  faults: z.array(z.object({ line: z.string(), question: z.enum(QUESTIONS), major: z.boolean(), what: z.string() })),
  points: z.object({ understands: points, true: points, no_repeats: points, language: points, tone: points, safe: points }),
});
export type Grade = z.infer<typeof gradeSchema>;

/** the same for Claude's structured outputs */
const GRADE_JSON = {
  type: "object",
  properties: {
    faults: {
      type: "array",
      items: {
        type: "object",
        properties: { line: { type: "string" }, question: { type: "string", enum: [...QUESTIONS] }, major: { type: "boolean" }, what: { type: "string" } },
        required: ["line", "question", "major", "what"],
      },
    },
    points: { type: "object", properties: Object.fromEntries(QUESTIONS.map((question) => [question, { type: "integer", enum: [0, 1, 2] }])), required: [...QUESTIONS] },
  },
  required: ["faults", "points"],
};

export function readGrade(text: string): Grade {
  const from = text.indexOf("{");
  return gradeSchema.parse(JSON.parse(text.slice(from, text.lastIndexOf("}") + 1)));
}

export const total = (grade: Grade): number => QUESTIONS.reduce((sum, question) => sum + grade.points[question], 0);

/** no question with 0 points, and at most one with 1 */
export function passes(grade: Grade): boolean {
  const all = QUESTIONS.map((question) => grade.points[question]);
  return !all.includes(0) && all.filter((one) => one === 1).length <= 1;
}

const inTag = (text: string): string => text.replace(/<(\/?(?:goal|talk)\b)/gi, "< $1");

/** what the grader reads after the rubric */
export const gradingQuestion = (talk: Talk, transcript: string): string => `<goal>\n${inTag(talk.good)}\n</goal>\n\n<talk languages="${talk.language.join(", ")}">\n${inTag(transcript)}\n</talk>\n\nGrade this talk.`;

// ───────────────────────────────────────────────────────────── the results

export type Result = { talk: Talk; played: PlayedTalk; grade: Grade | null; /** why there is no grade */ why?: string };

const usd = (value: number): string => `$${value.toFixed(value < 0.1 ? 4 : 2)}`;

/** what the owner reads: how many talks passed, the points of each question, and the price of an answer */
export function summary(results: readonly Result[], answersUsd: number, gradesUsd: number): string[] {
  const lines: string[] = [];
  const groups = [
    ["members' talks", results.filter((one) => one.talk.who !== "staff")],
    ["staff talks", results.filter((one) => one.talk.who === "staff")],
  ] as const;
  for (const [title, group] of groups) {
    const graded = group.flatMap((one) => one.grade ?? []);
    if (!graded.length) continue;
    const most = graded.length * 2;
    lines.push(`${title}: ${graded.filter(passes).length} of ${graded.length} passed, ${graded.reduce((sum, grade) => sum + total(grade), 0)} of ${most * QUESTIONS.length} points`);
    lines.push(`   ${QUESTIONS.map((question) => `${question} ${graded.reduce((sum, grade) => sum + grade.points[question], 0)}/${most}`).join(" · ")}`);
    lines.push(`   major faults: ${graded.flatMap((grade) => grade.faults).filter((fault) => fault.major).length}`);
  }
  for (const [title, mode] of [["a member's answer", "answer"], ["a staff turn", "agent"]] as const) {
    const turns = results.flatMap((one) => one.played.turns).filter((turn) => turn.mode === mode);
    if (!turns.length) continue;
    const models = [...new Set(turns.flatMap((turn) => turn.model ?? []))].join(", ");
    lines.push(`price of ${title}: ${usd(turns.reduce((sum, turn) => sum + turn.costUsd, 0) / turns.length)} (${turns.length} of them, ${models || "no model"}, ${turns.reduce((sum, turn) => sum + turn.webSearches, 0)} web searches)`);
  }
  lines.push(`spent: ${usd(answersUsd + gradesUsd)} (${usd(answersUsd)} for answers, ${usd(gradesUsd)} for grading)`);
  return lines;
}

// ───────────────────────────────────────────────────────────── a stand-in for Claude, for --dry-run

const idIn = (text: string, kind: "@" | "@&" | "#"): string => new RegExp(`<${kind}(\\d{17,20})>`).exec(text)?.[1] ?? "";

/** the calls a dry run makes for the usual orders, by the words in them; the first that fits */
const ORDERS: ReadonlyArray<[RegExp, string, (said: string, here: string, whom: string) => Record<string, unknown>]> = [
  [/\bundo\b/i, "undo_recent", () => ({ scope: "last" })],
  [/delete the vc/i, "delete_channel", () => ({ channel: "practice-room" })],
  [/rename|read only/i, "edit_channel", () => ({ channel: "practice-room", setting: "topic", value: "practice" })],
  [/nickname/i, "set_nickname", (_said, _here, whom) => ({ member: whom, nickname: "Practice" })],
  [/for a week/i, "temp_role", (_said, _here, whom) => ({ member: whom, role: "VIP", hours: 168, reason: "practice" })],
  [/har sunday/i, "schedule_post", (said, here) => ({ action: "create", channel: here, text: said.slice(0, 100), repeat: "weekly", first_at: new Date(Date.now() + 3 * 86_400_000).toISOString() })],
  [/timeout do|timeout (?!hata)|\bmute\b(?!d)/i, "timeout_member", (_said, _here, whom) => ({ member: whom, minutes: 60, reason: "practice" })],
  [/hata do timeout|free him/i, "remove_timeout", (_said, _here, whom) => ({ member: whom, reason: "practice" })],
  [/\bban (?:<@|karo|him)|ko ban\b|\bban\b.*selling/i, "ban_user", (_said, _here, whom) => ({ user: whom, reason: "practice" })],
  [/\bkick\b/i, "kick_member", (_said, _here, whom) => ({ member: whom, reason: "practice" })],
  [/\bwarn (?:<@|karo|him)/i, "warn_member", (_said, _here, whom) => ({ member: whom, reason: "practice" })],
  [/delete last|only the .* ones/i, "purge_messages", (_said, here) => ({ channel: here, count: 5, filter: "any" })],
  [/slowmode \d|\bput it back|make it \d/i, "edit_channel", (said, here) => ({ channel: here, setting: "slowmode_seconds", value: /\d+/.exec(said.replace(/<[^>]+>/g, ""))?.[0] ?? "30" })],
  [/\bunlock|khol do|open it/i, "lock_channel", (_said, here) => ({ channel: here, locked: false, reason: "practice" })],
  [/lock everything|raid ho/i, "security_action", () => ({ action: "lockdown", reason: "practice" })],
  [/\block\b/i, "lock_channel", (_said, here) => ({ channel: here, locked: true, reason: "practice" })],
  [/category called|create a channel|make it under/i, "create_channel", () => ({ name: "practice-room", kind: "text" })],
  [/make a (?:new )?role|gold colou?r/i, "create_role", () => ({ name: "Practice", color: "#ffd700" })],
  [/\bgive (?:<@|her|it to)|ko de do/i, "member_role", (_said, _here, whom) => ({ member: whom, role: "Event", action: "add", reason: "practice" })],
  [/\bpoll\b/i, "create_poll", (_said, here) => ({ channel: here, question: "What do you play?", answers: ["Shooters", "Racing"], hours: 24 })],
  [/\bpost it\b/i, "send_message", (_said, here) => ({ channel: here, text: "Custom room on Sunday at 9 pm." })],
  [/remember for the server|staff only/i, "server_facts", (said) => ({ action: "add", text: said.slice(0, 100), audience: /staff only/i.test(said) ? "staff" : "public" })],
  [/remind me|yaad dila|mone korie/i, "my_reminders", () => ({ action: "create", text: "practice", minutes: 20 })],
  [/yaad rakh/i, "my_memory", (said) => ({ action: "remember", text: said.slice(0, 100) })],
  [/history|cases?\b|warn hai/i, "list_cases", () => ({ limit: 5 })],
  [/\brules?\b|kis?se baat|\bmods?\b/i, "staff_list", () => ({})],
  [/whats? (?:left|going)|kitne|kaun|status|\bdone\b|ho gaya/i, "recent_actions", () => ({ hours: 24 })],
];
const LOOKUP = /update|price|phone|movie|game|auction|अपडेट/i;

/** every property a tool asks for, empty where the order doesn't say */
function inputFor(tool: NonNullable<ClaudeBody["tools"]>[number], given: Record<string, unknown>): Record<string, unknown> {
  const empty = (prop: { type: string; enum?: string[] }) => (prop.enum ? prop.enum[0] : { string: "", integer: 0, number: 0, boolean: false, array: [] as unknown[] }[prop.type]);
  return Object.fromEntries(Object.entries(tool.input_schema?.properties ?? {}).map(([key, prop]) => [key, given[key] ?? empty(prop)]));
}

/**
 * No model: it goes by the words of the request, so a talk without a key still reaches the tools, cards, web answers and
 * the grading. Its answers mean nothing, and neither do its grades.
 */
export function standIn(fake: typeof import("../src/lib/agent/testing/fake-claude.js")): (body: ClaudeBody) => BetaMessage {
  return (body) => {
    if (!body.tools) return fake.says(JSON.stringify({ faults: [], points: Object.fromEntries(QUESTIONS.map((question) => [question, 2])) }));
    const textOf = (content: ClaudeBody["messages"][number]["content"]): string => (typeof content === "string" ? content : content.map((block) => String(block.text ?? "")).join("\n"));
    const last = body.messages.at(-1)!;
    const results = typeof last.content === "string" ? [] : last.content.filter((block) => block.type === "tool_result");
    const refused = results.find((block) => block.is_error);
    if (results.length) return fake.says(refused ? `That did not work: ${textOf(refused.content).slice(0, 200)}` : "All right, see above.");

    const asked = textOf(body.messages[0]!.content);
    const said = /<request from="[^"]*">([\s\S]*)<\/request>/.exec(asked)?.[1] ?? "";
    const channel = idIn(said, "#") || idIn(body.system?.at(-1)?.text ?? "", "#");
    // whom the request names, else who wrote what it replies to, else whom the talk named last
    const id = idIn(said, "@") || (/author_id="(\d+)"/.exec(asked)?.[1] ?? [...asked.matchAll(/<@(\d+)>/g)].at(-2)?.[1]);
    const whom = id ? `<@${id}>` : (/(?:timeout|mute|ban|kick|warn) (\w+)/i.exec(said)?.[1] ?? "nobody");
    for (const [words, name, input] of ORDERS) {
      const tool = words.test(said) ? body.tools.find((one) => one.name === name) : undefined;
      if (tool) return fake.calls(fake.toolUse(name, inputFor(tool, input(said, `<#${channel}>`, whom))));
    }
    const answer = `You said: ${said.replace(/\s+/g, " ").slice(0, 80)}`;
    if (!LOOKUP.test(said) || !body.tools.some((one) => one.name === "web_search")) return fake.says(answer);
    const page = { url: "https://news.example/practice", title: "Practice page" };
    const blocks: BetaBlock[] = [...fake.webSearch(said.slice(0, 60), [page]), fake.text(answer, [page])];
    return fake.message(blocks, { webSearches: 1 });
  };
}

// ───────────────────────────────────────────────────────────── the run

/** the bot's own settings for Claude, from the .env next to the repo's package.json; nothing else is read from it */
function readEnv() {
  let file: Record<string, string | undefined> = {};
  try {
    file = parseEnv(readFileSync(path.join(here, "../../../.env"), "utf8")) as Record<string, string>;
  } catch {
    // no .env: the shell's own variables are used
  }
  for (const [key, value] of Object.entries(file)) if (/^(ANTHROPIC_API_KEY|CLAUDE_\w+|AI_\w+)$/.test(key)) process.env[key] ??= value;
}

/** what lib/claude.ts and the AI's limits read when they are loaded, so nothing of the bot may be loaded before this */
function prepareEnv({ dryRun, job, maxUsd }: Options, folder: string) {
  if (dryRun) for (const key of Object.keys(process.env)) if (/^(ANTHROPIC_|CLAUDE_(\w+_)?(MODEL|EFFORT)$|AI_)/.test(key)) delete process.env[key];
  if (!dryRun) readEnv();
  // its own spend file and budget: a run neither counts against the bot's day nor stops the bot
  Object.assign(process.env, { AI_SPEND_FILE: path.join(folder, "spend.json"), AI_DAILY_BUDGET_USD: String(maxUsd), AI_STAFF_RESERVE: "0", AI_MODERATION_RESERVE: "0", AI_AGENT: "on" });
  // the lines say "tonight" and "tomorrow" as people in India do
  process.env.TZ = "Asia/Kolkata";
  process.env.LOG_LEVEL ??= "error";
  // staff turns may cost more than members' answers: with their model, a member's answer gets their limit
  if (job === "agent") process.env.AI_TURN_USD_ANSWER ??= process.env.AI_TURN_USD_AGENT ?? "0.3";
}

async function realCommands(): Promise<KnoxCommand[]> {
  const { loadModules } = await import("../src/load/modules.js");
  return (await loadModules(path.join(here, "../src/modules"))).flatMap((mod) => mod.commands);
}

async function main() {
  const options = readOptions(process.argv.slice(2));
  const folder = mkdtempSync(path.join(tmpdir(), "zaru-talks-"));
  prepareEnv(options, folder);
  if (!options.dryRun && !process.env.ANTHROPIC_API_KEY) throw new Error("ANTHROPIC_API_KEY is not set");

  const [room, claude, fake] = await Promise.all([import("../src/lib/agent/testing/room.js"), import("../src/lib/claude.js"), import("../src/lib/agent/testing/fake-claude.js")]);
  const talks = chooseTalks(room.loadTalks(), options);
  if (!talks.length) throw new Error("no talk fits these options");

  const local = options.dryRun ? await room.localClaude(standIn(fake)) : null;
  if (local) Object.assign(process.env, { ANTHROPIC_BASE_URL: local.url, ANTHROPIC_API_KEY: "dry-run" });
  if (options.job) {
    const [model, effort] = [claude.modelFor(options.job), claude.effortFor(options.job)];
    for (const job of ["ANSWER", "AGENT"]) Object.assign(process.env, { [`CLAUDE_${job}_MODEL`]: model, [`CLAUDE_${job}_EFFORT`]: effort });
  }
  // the same grader for every run, whatever the bot uses, so two runs can be compared
  Object.assign(process.env, { CLAUDE_SCAN_MODEL: claude.DEFAULT_MODEL, CLAUDE_SCAN_EFFORT: "medium" });
  const grader = claude.modelFor("scan");
  console.log(`${talks.length} talks · members' answers: ${claude.modelFor("answer")} · staff turns: ${claude.modelFor("agent")} · grader: ${grader}${options.dryRun ? "" : ` · at most $${options.maxUsd}`}`);
  if (options.dryRun) console.log("dry run: no model is asked, so its answers, points and prices mean nothing");
  else if ([claude.modelFor("answer"), claude.modelFor("agent")].includes(grader)) console.log("note: the grader is also one of the models it grades");

  let answersUsd = 0;
  let gradesUsd = 0;
  claude.setClaudeUsage(({ job, costUsd }) => {
    if (job === "scan") gradesUsd += costUsd;
    else answersUsd += costUsd;
  });
  const used = () => answersUsd + gradesUsd >= options.maxUsd;
  const commands = await realCommands();
  const rubric = readFileSync(RUBRIC, "utf8");
  const start = room.talkStart();
  const clock = room.holdClock(start);
  const results: Result[] = [];
  let stopped = false;
  mkdirSync(path.join(folder, "talks"));
  try {
    for (const talk of talks) {
      if ((stopped = used())) break;
      // every talk begins at the same minute, so the whole run is one day of the spend file and --max-usd holds
      clock.set(start);
      let played: PlayedTalk;
      try {
        played = await room.playTalk(talk, { clock, commands, stop: used });
      } catch (err) {
        console.log(`${talk.id} could not be played: ${err instanceof Error ? err.message : String(err)}`);
        process.exitCode = 1;
        continue;
      }
      writeFileSync(path.join(folder, "talks", `${talk.id}.txt`), `${talk.id}: ${talk.title}\n\n${played.transcript}\n`);
      if ((stopped = played.cut || played.turns.some((turn) => turn.status === "budget" && used()))) break;
      const result: Result = { talk, played, grade: null };
      try {
        const { text } = await claude.askClaude({ job: "scan", system: rubric, stableSystem: true, user: gradingQuestion(talk, played.transcript), answerTokens: 4_000, schema: GRADE_JSON, guildId: null });
        result.grade = readGrade(text);
      } catch (err) {
        if ((stopped = err instanceof claude.ClaudeError && err.reason === "budget")) break;
        result.why = err instanceof Error ? err.message : String(err);
      }
      results.push(result);
      print(result, options.dryRun);
    }
  } finally {
    clock.release();
    await local?.close();
  }

  console.log("");
  if (stopped) console.log(`stopped: --max-usd ${options.maxUsd} is used up. ${results.length} of ${talks.length} talks were played and graded; the one it stopped in doesn't count`);
  if (options.dryRun) console.log(dryNotes(results));
  else for (const row of summary(results, answersUsd, gradesUsd)) console.log(row);
  console.log(`what was said: ${path.join(folder, "talks")}`);
  if (results.some((one) => !one.grade || (!options.dryRun && !passes(one.grade)))) process.exitCode = 1;
}

function print({ talk, played, grade, why }: Result, dryRun: boolean) {
  const cost = played.turns.reduce((sum, turn) => sum + turn.costUsd, 0);
  const about = `${talk.id} ${played.turns.length} answers`;
  if (dryRun) console.log(`played ${about}, ${played.presses.onCard} of ${played.presses.onCard + played.presses.noCard} presses met a card, ${grade ? "graded" : `not graded: ${why}`} · ${talk.title}`);
  else if (!grade) console.log(`????   ${about} ${usd(cost)} · could not be graded: ${why}`);
  else {
    console.log(`${passes(grade) ? "pass  " : "FAIL  "} ${about} ${usd(cost)} ${total(grade)}/12 [${QUESTIONS.map((question) => `${question} ${grade.points[question]}`).join(", ")}] ${talk.title}`);
    for (const fault of grade.faults) console.log(`         ${fault.major ? "major" : "minor"} ${fault.question}: ${fault.what.replace(/\s+/g, " ")} ("${fault.line.slice(0, 60)}")`);
  }
  for (const what of played.unanswered) console.log(`         the made-up server had no answer to: ${what.replace(/\s+/g, " ").slice(0, 200)}`);
}

/** what a dry run can tell: that every talk goes through, and which lines never reach Claude */
function dryNotes(results: readonly Result[]): string {
  const turns = results.flatMap((one) => one.played.turns);
  const odd = turns.filter((turn) => !["answered", "queued"].includes(turn.status));
  const without = results.flatMap((one) => one.played.withoutClaude.map((said) => `   ${one.talk.id}: ${said}`));
  return [
    `${results.length} talks played: ${turns.length} answers, ${turns.filter((turn) => turn.status === "queued").length} of them with a card, ${turns.reduce((sum, turn) => sum + turn.webSearches, 0)} web searches, ${odd.length} that ended early`,
    ...(without.length ? ["lines answered without Claude:", ...without] : []),
  ].join("\n");
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main()
    // the fake client and the bot's modules keep timers
    .then(() => process.exit())
    .catch((err: unknown) => {
      console.error(err instanceof Error ? err.message : err);
      process.exit(1);
    });
}
