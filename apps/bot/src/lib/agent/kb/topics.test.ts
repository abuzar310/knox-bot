import { readFileSync } from "node:fs";
import { STARTER_TOPICS } from "@knox/config";
import { describe, expect, it } from "vitest";
import { asksSomething, topicNamed, topicOf } from "./topics.js";

const load = (name: string) => JSON.parse(readFileSync(new URL(`../evals/${name}.json`, import.meta.url), "utf8"));
const { caught, free } = load("topics") as { caught: string[]; free: string[] };
const release = load("paraphrases") as { ask: Array<[string, number]>; quiet: string[] };

describe("the topics that always go to a person", () => {
  it("catch every message that asks for one", () => {
    expect(caught).toHaveLength(23);
    expect(caught.filter((text) => !topicOf(text, STARTER_TOPICS))).toEqual([]);
  });

  it("leave ordinary questions about the same things alone", () => {
    expect(free).toHaveLength(22);
    expect(free.filter((text) => topicOf(text, STARTER_TOPICS))).toEqual([]);
    expect([...release.ask.map(([text]) => text), ...release.quiet].filter((text) => topicOf(text, STARTER_TOPICS))).toEqual([]);
  });

  it("name their topic and where it goes, and tell a question by its words", () => {
    expect(topicOf("refund please", STARTER_TOPICS)).toMatchObject({ name: "Payments", route: "admins" });
    expect(asksSomething("how do i report a member?")).toBe(true);
    expect(topicNamed("how do i report a member?", STARTER_TOPICS)?.name).toBe("Reports");
    expect(topicOf("unban the word me in the filter list", STARTER_TOPICS)).toMatchObject({ name: "Appeals" });
    expect(topicOf("unban this one other person, not me", STARTER_TOPICS)).toBeNull();
  });
});
