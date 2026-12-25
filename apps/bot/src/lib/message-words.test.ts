import { expect, it } from "vitest";
import { componentWords, embedWords } from "./message-words.js";

it("joins every part of an embed that has words", () => {
  expect(embedWords({ author: { name: "GitHub" }, title: "3 new commits", description: " ", fields: [{ name: "Branch", value: "main" }], footer: { text: "today" } })).toBe("GitHub - 3 new commits - Branch: main - today");
  expect(embedWords({})).toBe("");
});

it("finds the text and the labels of components, however deep they stand", () => {
  const row = { type: 1, components: [{ type: 2, label: "Open a ticket" }, { type: 3, placeholder: "Pick a role", options: [{ label: "Gamer" }, { label: "Artist" }] }] };
  const box = { type: 17, components: [{ type: 10, content: " Hello " }, { type: 9, components: [{ type: 10, content: "there" }], accessory: { type: 2, label: "Read more" } }, row] };
  expect(componentWords([box])).toEqual({ text: "Hello there", labels: ["Read more", "Open a ticket", "Pick a role", "Gamer", "Artist"] });
  expect(componentWords([{ toJSON: () => row }]).labels).toHaveLength(4);
  for (const nothing of [undefined, null, [], [null], [{}]]) expect(componentWords(nothing as never)).toEqual({ text: "", labels: [] });
});

it("stops in a message that never ends", () => {
  const loop: { type: number; components: unknown[] } = { type: 17, components: [] };
  loop.components.push({ type: 10, content: "again" }, loop);
  expect(componentWords([loop]).text.split(" ").length).toBeLessThan(10);
});
