// "Off" is off for everything that calls Claude: which files do, what each of them asks first, and what is refused in a
// step that is already under way.
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AiServerMode, AiUse } from "@knox/config";
import { aiPolicies } from "@knox/db";
import { logger } from "../../../logger.js";
import { SETTINGS_LOADING_REASON } from "../../../permissions/resolve.js";
import { ToolRefusal } from "../errors.js";
import { ACTIONS_OFF, agentRankOf, gateTool } from "../gate.js";
import { contextFor, createWorld, fakeTool, type World } from "../testing/fakes.js";
import { CHANNEL_CLOSED, isAiFree, mayAsk, whyNot } from "./allowed.js";
import { forgetGovernance } from "./policy-cache.js";

let w: World;
beforeEach(() => {
  w = createWorld();
  vi.spyOn(logger, "warn").mockImplementation(() => undefined);
});
afterEach(() => vi.restoreAllMocks());

const set = (policy: object): void => {
  w.db.rows.set(aiPolicies, [{ guildId: w.guild.id, policy, version: 1, ownerId: w.guild.ownerId, ownerTold: null, updatedBy: "1", updatedAt: new Date() }]);
  forgetGovernance(w.client, w.guild.id);
};

describe("who calls Claude", () => {
  const SRC = path.join(import.meta.dirname, "../../..");
  /** every file that does, and where it asks first */
  const CALLERS: Record<string, RegExp | string> = {
    "lib/ai-json.ts": "only the wrapper of the next ones",
    "lib/server-brain.ts": /aiAllowed\(guild, "staffAnswers"/,
    "lib/assistant/chat.ts": /whyClosed\(guild/,
    "lib/assistant/run.ts": /whyClosed\(guild, "staffActions"/,
    "lib/agent/kb/desk.ts": /aiAllowed\(guild, "memberAnswers"/,
    "lib/agent/kb/phrasings.ts": /aiAllowed\(guild, "memberAnswers"/,
    "lib/agent/loop.ts": "runs what turn.ts let through",
    "lib/ai-moderation.ts": "goes on: it has a switch of its own (/antiraid ai)",
  };

  it("are these files, and each one asks the server's settings before it does", () => {
    const calling = fs
      .readdirSync(SRC, { recursive: true, encoding: "utf8" })
      .map((name) => name.replaceAll(path.sep, "/"))
      .filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts") && !/\/(testing|stress)\//.test(name) && name !== "lib/claude.ts")
      .filter((name) => /\b(?:askClaude|claudeToolRequest|askJson|askText)\b(?:<\w+>)?\(|\?\? claudeToolRequest/.test(fs.readFileSync(path.join(SRC, name), "utf8")));
    expect(calling.sort()).toEqual(Object.keys(CALLERS).sort());
    for (const [name, asks] of Object.entries(CALLERS)) if (asks instanceof RegExp) expect(fs.readFileSync(path.join(SRC, name), "utf8"), name).toMatch(asks);
  });
});

describe("the question", () => {
  const uses: AiUse[] = ["memberAnswers", "staffAnswers", "staffActions"];
  it.each<[AiServerMode, boolean[]]>([
    ["on", [true, true, true]],
    ["answers", [true, true, false]],
    ["staff", [false, true, true]],
    ["off", [false, false, false]],
  ])("mode %s", async (mode, allowed) => {
    set({ mode });
    expect(await Promise.all(uses.map((use) => mayAsk(w.guild, use, null)))).toEqual(allowed);
  });

  it("an AI-free channel is closed for everyone, in every mode, and settings nobody can read close everything", async () => {
    set({ aiFreeChannelIds: [w.channels.general.id] });
    for (const use of uses) expect(await whyNot(w.guild, use, w.channels.general)).toBe(CHANNEL_CLOSED);
    expect(await whyNot(w.guild, "memberAnswers", w.channels.staff)).toBeNull();
    expect([await isAiFree(w.channels.general), await isAiFree(w.channels.staff)]).toEqual([true, false]);
    forgetGovernance(w.client, w.guild.id);
    w.db.failing.on = true;
    expect(await whyNot(w.guild, "staffActions", null)).toBe(SETTINGS_LOADING_REASON);
    expect(await isAiFree(w.channels.staff)).toBe(true);
  });
});

describe("a step", () => {
  const write = fakeTool({ name: "x", risk: "low" });
  const own = fakeTool({ name: "mine", risk: "low", targetRule: "self_only", modes: ["agent", "answer"], minRank: "member" });
  const refusal = async (tool: typeof write, over: Parameters<typeof contextFor>[2] = {}): Promise<string | null> => {
    const ctx = await contextFor(w, w.members.mod, over);
    try {
      gateTool(tool, ctx, []);
      return null;
    } catch (err) {
      return (err as ToolRefusal).reason;
    }
  };

  it("is refused by the server's switch before anything else is said, and an Undo is not", async () => {
    expect(await refusal(write)).toBeNull();
    set({ mode: "answers" });
    expect([await refusal(write), await refusal(own), await refusal(write, { undoOf: 7 })]).toEqual([ACTIONS_OFF, null, null]);
    set({ mode: "off" });
    expect([await refusal(write), await refusal(own)]).toEqual(Array(2).fill(expect.stringMatching(/keeps ZARU's AI off/)));
    expect(await refusal(write, { undoOf: 7 })).toBeNull();
  });

  it("is refused while the settings are unknown, and an Undo still runs", async () => {
    w.db.failing.on = true;
    expect(await refusal(write)).toBe(SETTINGS_LOADING_REASON);
    expect(await refusal(write, { undoOf: 7 })).toBeNull();
  });

  it("a rank is never raised by settings nobody could read", async () => {
    w.db.failing.on = true;
    const { permissionRows } = await w.client.guildConfig.get(w.guild.id);
    expect(agentRankOf(w.members.mod, permissionRows)).toBe("mod");
  });
});
