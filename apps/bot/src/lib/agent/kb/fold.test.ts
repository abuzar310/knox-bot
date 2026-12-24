// The folding of words, its literals for Postgres, and the release set of 50 questions (knowledge.md §5.2, §10).
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { coverage, fold, latin, spoken, trunk } from "./fold.js";
import { queryOf, vectorOf } from "./lexemes.js";

type Release = { entries: Array<{ id: number; q: string; a: string; also: string[] }>; ask: Array<[string, number]>; quiet: string[] };
const release = JSON.parse(readFileSync(new URL("../evals/paraphrases.json", import.meta.url), "utf8")) as Release;

describe("folding", () => {
  it("lets spellings, scripts and synonyms of one word meet", () => {
    for (const [a, b] of [
      ["kaise verify karu", "वेरिफाई कैसे करें"],
      ["what are the rules", "niyam kya hai"],
      ["नियम", "rule"],
      ["wapas", "vapas"],
      ["verification", "verified"],
      ["gaana bajao", "play a song"],
    ]) expect([...fold(a!)].sort(), `${a} / ${b}`).toEqual([...fold(b!)].sort());
  });

  it("keeps different things apart, and drops what says nothing", () => {
    expect(fold("mute")).not.toEqual(fold("music"));
    expect(fold("ban")).not.toEqual(fold("unban"));
    expect(fold("how do i get the")).toEqual([]);
    expect(fold("")).toEqual([]);
    expect(spoken("unban me")).not.toEqual(spoken("unban"));
    expect(latin("कैसे")).toBe("kaise");
    expect(trunk("verifi")).toBe("~verif");
    expect(trunk("ban")).toBeNull();
  });

  it("is quick with anything, and no word gets long", () => {
    for (const text of ["a".repeat(4_000), "ab ".repeat(1_400), "नियम".repeat(1_000), "😀".repeat(2_000), "\u0000\u200b<@123>".repeat(300), "((((".repeat(1_000)]) {
      const at = performance.now();
      const words = fold(text);
      expect(performance.now() - at).toBeLessThan(100);
      expect(words.every((word) => word.length <= 60)).toBe(true);
    }
  });
});

describe("literals", () => {
  it("quotes whatever somebody typed", () => {
    expect(queryOf(["a'b", "c\\d", "&|!():*<->"])).toBe(String.raw`'a''b' | 'c\\d' | '&|!():*<->'`);
    expect(queryOf([])).toBeNull();
    expect(queryOf(["\0"])).toBeNull();
    expect(vectorOf({ question: "How do I get verified?", phrasings: [], body: "Open the roles page" })).toBe("'verifi':1A 'open':2B 'role':3B 'page':4B '~verif':5D");
    expect(vectorOf({ question: "", phrasings: [], body: "the of a" })).toBe("");
  });

  it("stays within Postgres' limits for a very long text", () => {
    const vector = vectorOf({ question: "", phrasings: [], body: "word ".repeat(10_000) });
    expect(vector.split(",").length).toBeLessThanOrEqual(200);
    expect(queryOf(Array.from({ length: 500 }, (_, i) => `w${i}`))!.split(" | ")).toHaveLength(48);
  });
});

describe("the release set", () => {
  const index = release.entries.map((entry) => ({ id: entry.id, head: fold([entry.q, ...entry.also].join(" \n ")), body: fold(entry.a) }));
  const ranked = (question: string) =>
    index
      .map((entry) => ({ id: entry.id, share: coverage(fold(question), entry) }))
      .filter(({ share }) => share > 0)
      .sort((a, b) => b.share - a.share || a.id - b.id);

  it("has the right entry among the first five for at least 47 of 50 questions", () => {
    expect(release.ask).toHaveLength(50);
    expect(release.ask.filter(([question, id]) => ranked(question).slice(0, 5).some((hit) => hit.id === id)).length).toBeGreaterThanOrEqual(47);
  });
});
