// What the area "answers" plugs into the core: its tool and how much room that takes, its buttons, the line about how
// somebody wants to be answered, and what it keeps about one person.
import { aiMemberPrefs } from "@knox/db";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetPrefsForTests } from "../../ai-prefs.js";
import { buildHeader } from "../context/header.js";
import { countAsked, rememberAsked, resetAskedForTests } from "../more/asked.js";
import { createRegistry } from "../registry.js";
import { createWorld, type World } from "../testing/fakes.js";
import { AGENT_TOOLS } from "../tools/index.js";
import type { AgentMode, AnyAgentTool, ApiFlags } from "../types.js";
import { answers } from "./answers.js";
import { AREAS, headerLines, pressOf } from "./index.js";
import type { TurnEnd, TurnStart } from "./types.js";

vi.hoisted(() => void (process.env.LOG_LEVEL = "silent"));

let w: World;
beforeEach(() => {
  w = createWorld();
  resetPrefsForTests();
});
afterEach(() => {
  resetAskedForTests();
  vi.unstubAllEnvs();
});

describe("its tool", () => {
  const FLAGS = { strict: true, web: true, fallbacks: true } as ApiFlags;
  const all = AGENT_TOOLS as readonly AnyAgentTool[];
  const own = new Set(answers.tools!.map((tool) => tool.name));
  const listed = (tools: readonly AnyAgentTool[], mode: AgentMode, rank: "member" | "admin") => createRegistry(tools, { env: {} }).toolset(mode, rank, { search: true, fetch: true }, FLAGS);

  it("is one, for everyone in both kinds of turn", () => {
    expect([...own]).toEqual(["my_style"]);
    for (const [mode, rank] of [["answer", "member"], ["agent", "admin"]] as const) expect(listed(all, mode, rank).tools.map((tool) => tool.name)).toContain("my_style");
  });

  it("takes at most 210 tokens of the list", () => {
    for (const [mode, rank] of [["answer", "member"], ["agent", "admin"]] as const) {
      const size = (tools: readonly AnyAgentTool[]) => JSON.stringify(listed(tools, mode, rank).api).length / 3.5;
      expect(size(all) - size(all.filter((tool) => !own.has(tool.name)))).toBeLessThanOrEqual(210);
    }
  });
});

describe("its buttons", () => {
  it("answer to go, more and set, also with the Admin module off, because the AI channel doesn't need it", () => {
    for (const id of ["knox:ai:go:again:t1:p", "knox:ai:more:t1:p", "knox:ai:set:lang"]) expect(pressOf(id)).toMatchObject({ always: true });
  });

  it("stand under answers only", async () => {
    expect(await answers.under!({ mode: "agent" } as TurnEnd)).toBeNull();
  });
});

describe("how somebody wants to be answered", () => {
  const turn = (): TurnStart => ({ client: w.client, guild: w.guild, member: w.members.member }) as TurnStart;

  it("is one line for Claude, above the one about the language of the message", async () => {
    expect(await headerLines(turn())).toEqual([]);
    resetPrefsForTests();
    w.db.rows.set(aiMemberPrefs, [{ language: "hi", answerLength: "short" }]);
    const areaLines = await headerLines(turn());
    expect(areaLines).toEqual([expect.stringMatching(/^the asker set: answer in Hindi in Devanagari, short\./)]);
    const asker = { guildId: w.guild.id, userId: w.members.member.id, username: "plainuser", rank: "member", mode: "answer", roleNames: [], isGuildOwner: false } as never;
    const { text } = await buildHeader({ client: w.client, channel: w.channels.general, member: w.members.member, asker, entry: "mention", replied: null, text: "what is the best laptop for me", settings: w.settings, rows: [], store: w.store, searchesLeft: 5, publicReply: true, areaLines, now: new Date() });
    expect(text.indexOf("the asker set:")).toBeGreaterThan(0);
    expect(text.indexOf("the asker set:")).toBeLessThan(text.indexOf("language: the asker writes English"));
  });

  it("is left out when it can't be read: the answer comes all the same", async () => {
    w.db.failing.on = true;
    expect(await headerLines(turn())).toEqual([]);
  });
});

describe("what it keeps about one person", () => {
  const [guildId, userId] = ["1", "2"];
  const { lines, forget } = answers.personal!;

  it("is named in plain words", async () => {
    expect(await lines(w.client.db, guildId, userId)).toEqual([]);
    w.db.rows.set(aiMemberPrefs, [{ language: "hi", answerLength: "detailed" }]);
    rememberAsked("t1", { guildId, userId, question: "q", attachment: null, answer: "a" });
    expect(await lines(w.client.db, guildId, userId)).toEqual(["How I answer you: in Hindi, detailed", expect.stringMatching(/^1 private or \/ask answer, in memory for a day/)]);
  });

  it("goes together: the setting, and the questions in memory", async () => {
    rememberAsked("t1", { guildId, userId, question: "q", attachment: null, answer: "a" });
    rememberAsked("t2", { guildId, userId: "3", question: "q", attachment: null, answer: "a" });
    expect(await forget(w.client.db, guildId, userId)).toEqual({ ai_member_prefs: expect.any(Number) });
    expect([countAsked(guildId, userId), countAsked(guildId, "3")]).toEqual([0, 1]);
    expect(w.db.writes.map(({ op, table }) => [op, table === aiMemberPrefs])).toEqual([["delete", true], ["update", true]]);
  });

  it("belongs to this area alone", () => {
    expect(AREAS.filter((area) => area.tools?.some((tool) => tool.name === "my_style"))).toEqual([answers]);
  });
});
