// What the area adds to every turn: its tools and their size, and what an answer leaves for staff.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { keepGap } from "../kb/report.js";
import { kbRuntime, noteForTurn, notesOf, setKbRuntime } from "../kb/runtime.js";
import { useMemoryKb } from "../kb/testing/memory-kb.js";
import { validateToolDefinition } from "../registry.js";
import { createWorld, type World } from "../testing/fakes.js";
import { knowledge } from "./knowledge.js";
import type { TurnEnd } from "./types.js";

let w: World;
let kb: ReturnType<typeof useMemoryKb>;
beforeEach(() => {
  w = createWorld();
  kb = useMemoryKb();
});
afterEach(() => {
  setKbRuntime(null);
  vi.restoreAllMocks();
});

describe("its tools", () => {
  it("are valid, and take at most 460 tokens of an admin's list", () => {
    const tools = knowledge.tools!;
    expect(tools.flatMap(validateToolDefinition)).toEqual([]);
    const inStaffTurns = tools.filter((tool) => tool.modes.includes("agent"));
    expect(inStaffTurns.map((tool) => [tool.name, tool.minRank, tool.risk, [...tool.askerPerms], [...tool.commands]])).toEqual([
      ["knowledge_list", "admin", "read", ["ManageGuild"], ["zaru", "kb"]],
      ["knowledge", "admin", "low", ["ManageGuild"], ["zaru", "kb"]],
    ]);
    const size = JSON.stringify(inStaffTurns.map((tool) => ({ name: tool.name, description: tool.description, input_schema: tool.inputSchema }))).length / 3.5;
    expect(size).toBeLessThanOrEqual(460);
  });
});

describe("a question the server has no answer to", () => {
  const end = async (over: Record<string, unknown> = {}): Promise<TurnEnd> => {
    const { general } = w.channels;
    const question = await general.messages.fetch(w.home.addMessage(general.id, { authorId: w.members.member.id, content: "two accounts ok?" }));
    const { permissionRows: rows } = await w.client.guildConfig.get(w.guild.id);
    return { turnId: "t1", guild: w.guild, channel: general, member: w.members.member, mode: "answer", text: "two accounts ok?", question, burst: [], rerun: null, isPrivate: false, held: false, rows, result: { status: "answered", toolsUsed: ["server_faq"] }, ...over } as unknown as TurnEnd;
  };
  const kept = () => kb.store.questions.since(w.guild.id, 1);

  it("is kept with its message, once the answer stands", async () => {
    noteForTurn("t1", { gap: "are two accounts allowed" });
    const turn = await end();
    await keepGap(turn, ["77"]);
    expect(await kept()).toMatchObject([{ messageId: turn.question!.id, userId: w.members.member.id, question: "two accounts ok?", gist: "are two accounts allowed", outcome: "unanswered", posted: true, replyMessageId: "77", turnId: "t1" }]);
    expect(notesOf("t1")).toEqual({});
  });

  it("is kept without words and name after a slash command", async () => {
    noteForTurn("t1", { gap: "are two accounts allowed" });
    await keepGap(await end({ question: null }), []);
    expect(await kept()).toMatchObject([{ messageId: null, userId: null, question: null, gist: "are two accounts allowed" }]);
  });

  it("is not kept when it was private, a staff turn's, asked where only staff read, or answered from elsewhere", async () => {
    for (const over of [{ isPrivate: true }, { held: true }, { mode: "agent" }, { channel: w.channels.staff }, { rerun: {} }, { result: { status: "failed", toolsUsed: [] } }, { result: { status: "answered", toolsUsed: ["server_faq", "web_search"] } }]) {
      noteForTurn("t1", { gap: "x" });
      await keepGap(await end(over), []);
    }
    // a later search in the same turn found it
    noteForTurn("t1", { gap: "x" });
    noteForTurn("t1", { gap: undefined });
    await keepGap(await end(), []);
    await keepGap(await end({ turnId: "t2" }), []);
    expect(await kept()).toEqual([]);
  });
});

describe("the area itself", () => {
  it("sets up the knowledge base with the AI, and indexes older entries by itself", async () => {
    setKbRuntime(null);
    await knowledge.init!(w.client);
    expect(kbRuntime()).not.toBeNull();
    const again = useMemoryKb();
    const reindex = vi.spyOn(again.store, "reindex").mockResolvedValueOnce(100).mockResolvedValueOnce(3).mockResolvedValue(0);
    await knowledge.start!(w.client);
    await vi.waitFor(() => expect(reindex).toHaveBeenCalledTimes(3));
  });
});
