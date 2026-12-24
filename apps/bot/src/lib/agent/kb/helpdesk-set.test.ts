// evals/helpdesk.json, played with a scripted judge: every case reaches it with the entry it is about, and is graded.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { loadDeskSet, runDeskCase, type DeskCase } from "../../../../scripts/agent-eval.js";
import { clearAgentRuntimeForTests } from "../runtime.js";
import { setKbRuntime } from "./runtime.js";
// first of all: a case loads many files at once, and none may get the real one while the stand-in is still being made
import "./desk.js";

const claude = vi.hoisted(() => ({ ask: vi.fn() }));
vi.mock("../../claude.js", async (original) => ({ ...(await original<typeof import("../../claude.js")>()), blockedFor: () => null, askClaude: claude.ask }));

const { entries, cases } = loadDeskSet();
beforeEach(() => {
  vi.stubEnv("AI_AGENT", "");
  vi.stubEnv("ANTHROPIC_API_KEY", "test");
  vi.stubEnv("AI_HOME_GUILDS", "");
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
  clearAgentRuntimeForTests();
  setKbRuntime(null);
});

/** a judge that is always right: it answers with the entry's own text, and looks first when it only has the title */
function rightJudge(one: DeskCase): void {
  claude.ask.mockImplementation(async ({ user }: { user: string }) => {
    const say = (verdict: string, ids: number[] = [], answer = "") => ({ text: JSON.stringify({ verdict, entries: ids, answer, gist: "" }), costUsd: 0 });
    if (one.expect !== "answer") return say(one.expect);
    // the store counts from 1 in the order of the set
    const id = entries.findIndex((entry) => entry.id === one.entry) + 1;
    const full = new RegExp(`entry ${id}: [^\\n]*\\n([^<]*)</untrusted`).exec(user);
    if (full) return say("answer", [id], full[1]!.trim());
    expect(user, one.id).toMatch(new RegExp(`(?:^|\\n|>)${id}: `));
    return say("look", [id]);
  });
}

it("has the 32 cases of the design", () => {
  const n = (test: (one: DeskCase) => unknown) => cases.filter(test).length;
  expect([n((one) => one.expect === "answer" && !one.look), n((one) => one.look), n((one) => one.expect === "no_answer"), n((one) => one.expect === "quiet"), n((one) => one.expect === "person")]).toEqual([14, 4, 5, 7, 2]);
});

it.each(cases.map((one) => [one.id, one] as const))("%s", async (_id, one) => {
  rightJudge(one);
  const { wrong, posted } = await runDeskCase(one, entries);
  expect(wrong, posted ?? "nothing posted").toEqual([]);
  expect(claude.ask).toHaveBeenCalledTimes(one.look ? 2 : 1);
});

it("fails a case whose answer isn't in the entry, or that should have been quiet", async () => {
  const [first] = cases;
  claude.ask.mockResolvedValue({ text: JSON.stringify({ verdict: "answer", entries: [1], answer: "Ask in 45 minutes", gist: "" }), costUsd: 0 });
  expect((await runDeskCase(first!, entries)).wrong).toEqual(["a quote instead of answer"]);
  expect((await runDeskCase(cases.find((one) => one.expect === "quiet")!, entries)).wrong).toHaveLength(1);
});
