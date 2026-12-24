import { describe, expect, it } from "vitest";
import { groundAnswer, inventedIn } from "./ground.js";
import { createMarks } from "./marks.js";
import type { KbEntry } from "./types.js";

const entry = (id: number, body: string, question = ""): KbEntry => ({ id, body, question }) as KbEntry;
const ground = (answer: string, cited: KbEntry[], question = "", others: KbEntry[] = [], blockedWords: string[] = []) => {
  const marks = createMarks();
  for (const one of [...cited, ...others]) marks.hide(one.id, one.body);
  return groundAnswer({ answer, question, cited, marks, blockedWords });
};

describe("what an answer may say", () => {
  const shop = entry(1, "The shop in <#111111111111111111> opens on Friday at 21:00 and 9 pm on Sunday. Use /shop buy. A role costs 5,000 coins.");

  it("is what its entries say, in any language", () => {
    for (const answer of [
      "The shop in <#111111111111111111> opens Friday at 21:00.",
      "Shop <#111111111111111111> mein hai, Friday 21:00 ko khulta hai. /shop use karo.",
      "Shop रविवार को ९ बजे खुलता है",
      "It opens on Fri and Sunday.",
      "Haan, 5,000 coins.",
    ]) expect(ground(answer, [shop]), answer).toEqual({ ok: true, text: answer });
  });

  it("is nothing else: another time, day, place, role, command, number or person", () => {
    for (const [answer, why] of [
      ["Opens at 22:00", "22"],
      ["Opens at 8 pm", "8 pm"],
      ["Opens on Monday", "mon"],
      ["Opens at 9 am", "9 am"],
      ["Opens at 21:00 pm", "21 pm"],
      ["Look in <#222222222222222222>", "<#222222222222222222>"],
      ["Get <@&333333333333333333>", "<@&333333333333333333>"],
      ["Use /admin", "/admin"],
      ["It costs 100 coins", "100"],
    ] as const) expect(inventedIn(answer, shop.body), answer).toBe(why);
    for (const answer of ["Ask <@444444444444444444>", "@everyone come", "", "x".repeat(701)]) expect(ground(answer, [shop]).ok, answer.slice(0, 20)).toBe(false);
  });

  it("isn't mistaken by a word that only begins like a day", () => {
    expect(inventedIn("It is on Monday", "Win money at the sunny event on Friday")).toBe("mon");
    expect(inventedIn("It is on Friday", "Open on Fridays")).toBeNull();
    expect(inventedIn("9 p.m.", "9 pm")).toBeNull();
  });

  it("may repeat a number from the question", () => {
    expect(ground("No, 30 is too many.", [entry(1, "Only a few are allowed.")], "can i have 30 alts?").ok).toBe(true);
  });

  it("has the addresses of the entries it names, whole, and no others", () => {
    const join = entry(1, "Join play.example.net or see https://example.org/join.");
    const other = entry(2, "Backup: https://backup.example.org/x");
    expect(ground("Join {L1}, or see {L2}", [join])).toEqual({ ok: true, text: "Join play.example.net, or see https://example.org/join" });
    for (const answer of ["See {L3}", "See {L9}", "See https://example.org/join", "Join play.example.net", "See evil.example/x", "discord.gg/abcdef"]) expect(ground(answer, [join], "", [other]).ok, answer).toBe(false);
  });

  it("never uses a blocked word", () => {
    expect(ground("Pineapple street", [entry(1, "Pineapple street")], "", [], ["pineapple"]).ok).toBe(false);
  });
});
