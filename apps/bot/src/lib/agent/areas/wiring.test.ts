// When the bot loads the areas and calls their hooks: at the start, from a tick and for a press while the AI is on; with
// AI_AGENT=off never, not for a message either.
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const loaded = vi.hoisted(() => {
  process.env.AI_SPEND_FILE = `${process.env.TMPDIR ?? process.env.TEMP ?? "/tmp"}/zaru-areas-wiring-${process.pid}.json`;
  process.env.LOG_LEVEL = "silent";
  return { files: [] as string[], recover: vi.fn() };
});
// the factory runs when something imports the file. Every way into the areas goes through this one
vi.mock("./index.js", async (original) => {
  loaded.files.push("areas");
  return original<typeof import("./index.js")>();
});
vi.mock("../ui/recover.js", () => ({ recoverAfterRestart: loaded.recover }));
vi.mock("../retention.js", () => ({ pruneAgentData: vi.fn() }));

import { handleKnoxButton } from "../../../interactions/components.js";
import { handleKnoxModal } from "../../../interactions/modals.js";
import { registerInteractionRouter } from "../../../interactions/router.js";
import { tick } from "../../../jobs.js";
import { logger } from "../../../logger.js";
import { analyzeServer } from "../../server-brain.js";
import { agentReady, startAgentTurn, stopRunningTurns } from "../entry.js";
import { initAgentRuntime, recoverAgent } from "../init.js";
import { clearAgentRuntimeForTests } from "../runtime.js";
import { createWorld, type World } from "../testing/fakes.js";

const SRC = path.join(import.meta.dirname, "../../..");
let w: World;
beforeEach(() => {
  vi.stubEnv("AI_AGENT", "off");
  vi.stubEnv("ANTHROPIC_API_KEY", "");
  vi.stubEnv("GEMINI_API_KEY", "");
  vi.stubEnv("OPENAI_API_KEY", "");
  w = createWorld();
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  loaded.recover.mockReset();
  clearAgentRuntimeForTests();
});

describe("with AI_AGENT=off", () => {
  it("no area is loaded by the start, a message, a press, a tick or the server report", async () => {
    expect(await initAgentRuntime(w.client)).toBe(false);
    await recoverAgent(w.client, new Date());
    const { general } = w.channels;
    const message = await general.messages.fetch(w.home.addMessage(general.id, { authorId: w.members.mod.id, content: "zaru, lock this" }));
    expect(await startAgentTurn({ client: w.client, source: { kind: "message", message }, text: "lock this", entry: "zaru_word", private: false })).toBe("legacy");
    await tick(w.client);
    const answer = vi.fn(async () => undefined);
    const press = { customId: "knox:ai:go:1", reply: answer } as never;
    await handleKnoxButton(press, w.client);
    await handleKnoxModal(press, w.client);
    expect(answer).toHaveBeenCalledTimes(2);
    await analyzeServer({ guildId: w.guild.id, name: "Home", memberCount: 1, createdDaysAgo: 1, systemChannelId: null, rulesChannelId: null, categories: [], channels: [], roles: [], bots: [], automodRules: 0 } as never);
    await stopRunningTurns();
    expect(loaded.files).toEqual([]);
  });

  it("a menu or form of the AI says the same as its buttons, through the router", async () => {
    const heard: Array<(interaction: unknown) => Promise<void>> = [];
    registerInteractionRouter({ on: (event: string, run: (interaction: unknown) => Promise<void>) => void (event === "interactionCreate" && heard.push(run)) } as never);
    const by = { member: w.members.member, channel: w.channels.general, customId: "knox:ai:go:1" };
    for (const press of [w.discord.pickFromMenu({ ...by, values: ["1"] }), w.discord.sendForm({ ...by, fields: { words: "x" } }), w.discord.pressButton(by)]) {
      await heard[0]!(press.interaction);
      expect(press.seen()).toMatchObject([{ content: "ZARU's AI is off right now, so this button does nothing. Try again later.", alone: true }]);
    }
    expect(loaded.files).toEqual([]);
  });

  it("the start file asks for them only behind the AI's switch", () => {
    const code = fs.readFileSync(path.join(SRC, "index.ts"), "utf8");
    const loads = [...code.matchAll(/await import\("\.\/lib\/agent\/(?:areas\/index|reach)\.js"\)/g)].map((match) => match.index);
    const from = code.indexOf('if (agentFlag() !== "off") {');
    const to = code.indexOf("\n}\n", from);
    expect(from).toBeGreaterThan(0);
    expect(loads.length).toBe(2);
    expect(loads.every((at) => at > from && at < to)).toBe(true);
    // the rules are asked for before the first login
    expect(code.indexOf("areas.startReach(client)")).toBeLessThan(code.indexOf("client.login("));
  });
});

describe("with the AI on", () => {
  it("an area is set up with the AI, starts after the clean-up of the last run, and its jobs run with the ticks", async () => {
    vi.stubEnv("AI_AGENT", "");
    vi.stubEnv("ANTHROPIC_API_KEY", "test");
    vi.spyOn(logger, "error").mockImplementation(() => undefined);
    const calls: string[] = [];
    const note = (what: string) => async () => void calls.push(what);
    const { hands } = await import("./hands.js");
    const { resetAreasForTests } = await import("./index.js");
    const own = { ...hands };
    Object.assign(hands, { init: async () => void calls.push(agentReady() ? "init, with the store" : "init"), start: note("start"), jobs: [{ name: "one", every: "tick", wait: true, run: note("job") }] });
    try {
      expect(await initAgentRuntime(w.client)).toBe(true);
      await tick(w.client);
      loaded.recover.mockImplementation(note("recover"));
      await recoverAgent(w.client, new Date());
      await tick(w.client);
      expect(calls).toEqual(["init, with the store", "recover", "start", "job"]);
      // what the last run left behind has nothing to do with an area's own start
      loaded.recover.mockRejectedValue(new Error("no database"));
      await expect(recoverAgent(w.client, new Date())).rejects.toThrow("no database");
      expect(calls.at(-1)).toBe("start");
    } finally {
      for (const hook of ["init", "start", "jobs"] as const) delete hands[hook];
      Object.assign(hands, own);
      resetAreasForTests();
    }
  });
});
