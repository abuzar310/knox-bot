// my_style: which choices it takes, whose row it writes, Undo, and the line Claude gets about it.
import { aiMemberPrefs } from "@knox/db";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AI_LANGUAGES } from "../../../ai-languages.js";
import { resetPrefsForTests } from "../../../ai-prefs.js";
import { SET_LANGUAGE } from "../../context/language.js";
import { prepareCall } from "../../step.js";
import { contextFor, createWorld, type ContextOptions, type World } from "../../testing/fakes.js";
import type { JsonValue, ToolContext } from "../../types.js";
import { myStyle, styleLine, styleWords } from "./style.js";

let w: World;
beforeEach(() => {
  w = createWorld();
  resetPrefsForTests();
});

/** the row the fake database gives back from now on */
const stands = (row: object | null) => void w.db.rows.set(aiMemberPrefs, row ? [row] : []);
const written = () => w.db.writes.filter(({ table }) => table === aiMemberPrefs).map(({ op, values }) => ({ op, language: values.language, answerLength: values.answerLength, userId: values.userId }));
const ctx = (opts: ContextOptions = {}, member = w.members.member): Promise<ToolContext> => contextFor(w, member, opts);
async function use(input: Record<string, unknown>, opts: ContextOptions = {}) {
  const context = await ctx(opts);
  const call = await prepareCall(myStyle, { language: "", length: "", ...input }, context);
  return call.ok ? { prepared: call.prepared, outcome: await myStyle.execute(call.prepared as never, context) } : { error: call.error };
}

describe("my_style", () => {
  it("takes each of the 25 languages by name, and writes the asker's own row", async () => {
    for (const { name, code } of AI_LANGUAGES) {
      const { outcome } = await use({ language: name.toLowerCase() });
      expect(outcome).toMatchObject({ ok: true, summary: `Answers to <@${w.members.member.id}> are in ${name} from now on.` });
      expect(written().at(-1)).toMatchObject({ op: "insert", language: code, userId: w.members.member.id });
      expect(written().at(-1)!.answerLength).toBeUndefined();
    }
  });

  it("changes the length alone, and goes back to automatic", async () => {
    expect((await use({ length: "Short" })).outcome!.summary).toContain("are short from now on");
    expect(written().at(-1)).toMatchObject({ answerLength: "short", language: undefined });
    expect((await use({ language: "auto", length: "normal" })).outcome!.summary).toContain("in the language of each message, of normal length");
    expect(written().at(-1)).toMatchObject({ language: null, answerLength: null });
  });

  it("refuses what it can't keep", async () => {
    expect((await use({})).error).toContain("Tell me a language or a length.");
    expect((await use({ language: "Klingon" })).error).toMatch(/I can keep one of these languages: English, Hindi, Hinglish/);
    expect((await use({ length: "endless" })).error).toBeTruthy();
    expect(written()).toEqual([]);
  });

  it("is the asker's own business: a small step for everyone, about nobody else", async () => {
    expect(myStyle).toMatchObject({ risk: "low", targetRule: "self_only", minRank: "member", modes: ["agent", "answer"], commands: [] });
    expect(myStyle.strict).toBeUndefined();
    const { prepared } = await use({ language: "Hindi" });
    expect(prepared).toMatchObject({ risk: "low", targets: [{ kind: "zaru_row" }], effect: { fanout: 1, grants: false, lowers: false } });
  });

  it("says so when it can't be saved", async () => {
    const context = await ctx();
    const call = await prepareCall(myStyle, { language: "Hindi", length: "" }, context);
    vi.spyOn(w.client.db, "insert").mockImplementation(() => {
      throw new Error("database down");
    });
    await expect(myStyle.execute((call as { prepared: never }).prepared, context)).rejects.toMatchObject({ reason: "I couldn't save that. Try again in a minute." });
  });
});

describe("taking it back", () => {
  const undo = async (data: JsonValue, member = w.members.member) => {
    const context = await ctx({ undoOf: 1 }, member);
    return myStyle.undo!((await myStyle.prepareUndo!(data, context)) as never, context);
  };

  it("brings the old values back, and leaves what the change was not about", async () => {
    stands({ language: "ta", answerLength: "detailed" });
    const { outcome } = await use({ language: "Hindi" });
    const { data, tool } = outcome!.undo!;
    expect([tool, data]).toEqual(["my_style", { userId: w.members.member.id, before: { language: "ta" }, after: { language: "hi" } }]);
    stands({ language: "hi", answerLength: "short" });
    expect((await undo(data)).summary).toContain("in Tamil again");
    expect(written().at(-1)).toMatchObject({ language: "ta", answerLength: undefined });
  });

  it("is refused after another change, for somebody else, and for data it didn't write", async () => {
    const { outcome } = await use({ language: "Hindi", length: "short" });
    const { data } = outcome!.undo!;
    stands({ language: "hi", answerLength: "detailed" });
    await expect(undo(data)).rejects.toMatchObject({ code: "drift" });
    stands({ language: "hi", answerLength: "short" });
    await expect(undo(data, w.members.vip)).rejects.toMatchObject({ code: "self" });
    await expect(undo({ x: 1 })).rejects.toMatchObject({ code: "unsupported" });
    expect((await undo(data)).ok).toBe(true);
  });
});

describe("the line for Claude", () => {
  it("is there only when something is set", () => {
    expect(styleLine({ language: null, length: null })).toBeNull();
    expect(styleLine({ language: "nonsense", length: null })).toBeNull();
    expect(styleLine({ language: "hi", length: "short" })).toMatch(/^the asker set: answer in Hindi in Devanagari, short\./);
    expect(styleLine({ language: "hi-Latn", length: null })).toMatch(/^the asker set: answer in Hinglish \(Hindi in Latin letters\)\./);
    expect(styleLine({ language: null, length: "detailed" })).toMatch(/^the asker set: detailed\./);
  });

  it("puts the chosen language above the request's own, and what the request asks for above both", () => {
    const line = styleLine({ language: "hi", length: null })!;
    expect(line?.startsWith(SET_LANGUAGE)).toBe(true);
    expect(line).toContain("whatever language <request> is in, unless it asks for another one");
    expect(line).toContain("never for text you post or save for them");
    expect(line).not.toContain("\n");
    expect(styleLine({ language: null, length: "short" })).not.toContain("language:");
  });

  it("reads as plain words", () => {
    expect(styleWords({ language: "hi", length: "short" })).toBe("in Hindi, short");
    expect(styleWords({ language: null })).toBe("in the language of each message");
    expect(styleWords({})).toBe("");
  });
});
