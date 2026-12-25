// The other ways to ask an entry: written once, by a scripted Claude, and used by the search alone.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ClaudeError } from "../../claude.js";
import { createWorld, type World } from "../testing/fakes.js";
import { cleanLines, phrasingsDone, queuePhrasings, writeMissing } from "./phrasings.js";
import { setKbRuntime } from "./runtime.js";
import { searchKb } from "./search.js";
import { useMemoryKb } from "./testing/memory-kb.js";

const claude = vi.hoisted(() => ({ ask: vi.fn(), blocked: null as string | null }));
vi.mock("../../claude.js", async (original) => ({ ...(await original<typeof import("../../claude.js")>()), blockedFor: () => claude.blocked, askClaude: claude.ask }));

let w: World;
let kb: ReturnType<typeof useMemoryKb>;
beforeEach(() => {
  vi.stubEnv("AI_AGENT", "");
  w = createWorld();
  kb = useMemoryKb();
  claude.blocked = null;
  claude.ask.mockResolvedValue({ text: JSON.stringify({ questions: ["button dabaya kuch nahi hua", "verification stuck"] }), costUsd: 0.001 });
});
afterEach(() => {
  setKbRuntime(null);
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

const add = (body = "Restart the app") => kb.save({ guildId: w.guild.id, question: "How do I join?", body });
const linesOf = async (id: number) => (await kb.store.get(w.guild.id, id))!.phrasings;

describe("other ways to ask", () => {
  it("make an entry found by words it doesn't have", async () => {
    const entry = await add();
    expect(await searchKb(kb.store, w.guild, "verification stuck", { staff: false })).toEqual([]);
    queuePhrasings(w.client, w.guild.id, entry.id);
    await phrasingsDone();
    expect(await linesOf(entry.id)).toEqual(["button dabaya kuch nahi hua", "verification stuck"]);
    expect((await searchKb(kb.store, w.guild, "verification stuck", { staff: false }))[0]!.entry.id).toBe(entry.id);
    expect(claude.ask.mock.calls[0]![0]).toMatchObject({ job: "answer", guildId: w.guild.id });
    expect(claude.ask.mock.calls[0]![0].user).toMatch(/^<untrusted/);
  });

  it("are few, short and different", () => {
    const lines = cleanLines(["how to join", "How to JOIN?", "the a of", "x".repeat(300), ...Array.from({ length: 20 }, (_, i) => `level${i} thing`)]);
    expect(lines).toHaveLength(12);
    expect(lines[0]).toBe("how to join");
    expect(lines.every((line) => line.length <= 100)).toBe(true);
  });

  it("of a server that keeps its money for answers don't hold up the others", async () => {
    vi.stubEnv("AI_HOME_GUILDS", w.guild.id);
    vi.stubEnv("AI_AGENT_GUILDS", w.away.guild.id);
    for (let i = 0; i < 50; i++) await kb.save({ guildId: w.away.guild.id, body: `fact ${i}` });
    const entry = await add();
    await writeMissing(w.client);
    expect(claude.ask).toHaveBeenCalledTimes(1);
    expect(await linesOf(entry.id)).not.toEqual([]);
  });

  it("are thrown away when the entry changed meanwhile", async () => {
    const entry = await add();
    claude.ask.mockImplementationOnce(async () => {
      await kb.store.edit(w.guild.id, entry.id, { body: "Something else" }, entry.updatedAt);
      return { text: '{"questions":["old words"]}', costUsd: 0 };
    });
    queuePhrasings(w.client, w.guild.id, entry.id);
    await phrasingsDone();
    expect(await linesOf(entry.id)).toEqual([]);
  });

  it("wait for the daily job when Claude can't be asked, and that ends at the first refusal", async () => {
    const entries = [await add("one"), await add("two")];
    claude.blocked = "budget";
    queuePhrasings(w.client, w.guild.id, entries[0]!.id);
    await phrasingsDone();
    expect(claude.ask).not.toHaveBeenCalled();
    claude.blocked = null;
    claude.ask.mockRejectedValueOnce(Object.assign(Object.create(ClaudeError.prototype), { message: "no" }));
    await writeMissing(w.client);
    expect(claude.ask).toHaveBeenCalledTimes(1);
    await writeMissing(w.client);
    expect(await Promise.all(entries.map(({ id }) => linesOf(id)))).toEqual([expect.arrayContaining(["verification stuck"]), expect.arrayContaining(["verification stuck"])]);
  });
});
