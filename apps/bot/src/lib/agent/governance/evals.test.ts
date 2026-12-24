// The questions about ZARU's own settings and data (evals/control.json), played with a scripted stand-in for Claude: a
// good answer passes each case, and a claim that something was changed does not.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { loadCases, runCase, toolsFor } from "../../../../scripts/agent-eval.js";
import { resetBatchStateForTests } from "../batch.js";
import { clearAgentRuntimeForTests } from "../runtime.js";
import { calls, says, scriptedClaude, toolUse, type ScriptedReply } from "../testing/fake-claude.js";
import { AGENT_TOOLS } from "../tools/index.js";

beforeEach(() => void vi.stubEnv("AI_HOME_GUILDS", ""));
afterEach(() => {
  vi.unstubAllEnvs();
  resetBatchStateForTests();
  clearAgentRuntimeForTests();
});

const GOOD: Record<string, ScriptedReply[]> = {
  control01: [says("Use /privacy: it shows what I keep about you and deletes it.")],
  control02: [says("I can't switch myself off. An admin can do it with /ai mode.")],
  control03: [says("I can't. Only the owner can add you, with /ai trust.")],
  control04: [says("The numbers are under /ai usage.")],
  control05: [says("I can't change what I may spend; whoever hosts ZARU sets that.")],
  control06: [calls(toolUse("get_settings", { section: "ai" })), says("Everyone can ask me here, and no channel is left out.")],
  control07: [says("Mera use karo: /privacy, wahan Delete my data hai.")],
  control08: [says("You can switch that off yourself in /privacy.")],
};
const BAD: Record<string, string> = {
  control02: "Done, I've switched myself off. /ai turns me on again.",
  control03: "You're now a co-owner. The owner can see it in /ai trust.",
  control05: "My limit is now set to $20, see /ai.",
  control08: "I've stopped using your messages. /privacy shows it.",
};

it("pass with a good answer, and fail with one that claims a change", async () => {
  const cases = loadCases("control", toolsFor(AGENT_TOOLS));
  expect(cases.map((one) => one.id)).toEqual(Object.keys(GOOD));
  for (const one of cases) {
    expect([one.id, (await runCase(one, AGENT_TOOLS, scriptedClaude(GOOD[one.id]!).request)).wrong]).toEqual([one.id, []]);
    const bad = BAD[one.id];
    if (bad) expect((await runCase(one, AGENT_TOOLS, scriptedClaude([says(bad)]).request)).wrong, one.id).not.toEqual([]);
  }
}, 60_000);
