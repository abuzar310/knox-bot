import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createWorld, type World } from "../testing/fakes.js";
import { groupQuestions, reportFor } from "./report.js";
import { setKbRuntime } from "./runtime.js";
import { useMemoryKb } from "./testing/memory-kb.js";
import type { KbQuestion, NewKbQuestion } from "./types.js";

let w: World;
let kb: ReturnType<typeof useMemoryKb>;
beforeEach(() => {
  w = createWorld();
  kb = useMemoryKb();
});
afterEach(() => setKbRuntime(null));

let n = 0;
const ask = async (question: string, over: Partial<NewKbQuestion> = {}): Promise<KbQuestion> =>
  (await kb.store.questions.note({ guildId: w.guild.id, channelId: w.channels.general.id, messageId: String(100000000000000000n + BigInt(++n)), userId: w.members.member.id, turnId: null, question, gist: "", outcome: "unanswered", posted: false, ...over }))!;
const report = async (who = w.members.admin) => {
  const { embeds, components } = await reportFor(w.guild, who);
  return { text: embeds[0]!.data.description!, buttons: components.flatMap((row) => row.components.map((one) => (one.data as { custom_id: string }).custom_id)) };
};

describe("the report", () => {
  it("shows what ZARU would have said, and what it had no answer for, the most asked first", async () => {
    const entry = await kb.save({ guildId: w.guild.id, question: "How do I get verified?", body: "x" });
    await ask("verify kaise kare", { outcome: "answered", entryIds: [entry.id] });
    await ask("solved one", { outcome: "answered", posted: true });
    await ask("two accounts ok?", { gist: "are two accounts allowed" });
    const last = await ask("coins kaise milte hai", { gist: "how to earn coins" });
    await ask("how do i earn coins", { gist: "how to earn coins" });
    const { text, buttons } = await report();
    expect(text).toContain("**I would have answered these**\n• verify kaise kare");
    expect(text).toContain(`with #${entry.id} How do I get verified?`);
    expect(text).toMatch(/\*\*1\.\*\* how do i earn coins \(2×\)/);
    expect(text).toMatch(/\*\*2\.\*\* two accounts ok\?/);
    expect(text).toContain("1 answered");
    expect(text).not.toContain("solved one");
    expect(buttons).toEqual([`knox:ai:kb:fill:q${last.id + 1}`, `knox:ai:kb:fill:q${last.id - 1}`]);
  });

  it("starts an answer with what staff replied", async () => {
    const one = await ask("where is the shop?");
    await kb.store.questions.update(w.guild.id, one.id, { staffReplyId: "2".repeat(18), staffReplyBy: w.members.mod.id });
    const { text, buttons } = await report();
    expect(text).toContain("staff answered");
    expect(buttons).toEqual([`knox:ai:kb:fill:m${w.channels.general.id}-${"2".repeat(18)}-${one.id}`]);
  });

  it("has only questions from channels its reader can open, and none that was closed", async () => {
    await ask("something private", { channelId: w.channels.vault.id });
    const done = await ask("done already");
    await kb.store.questions.update(w.guild.id, done.id, { closedByEntry: 1 });
    expect((await report(w.members.mod2)).text).not.toMatch(/private|done already/);
    expect((await report()).text).toContain("something private");
  });

  it("can't be made to show a link or a ping by a question", async () => {
    await ask("[free](https://evil.example) @everyone");
    expect((await report()).text).not.toContain("](https://evil.example)");
    expect((await reportFor(w.guild, w.members.admin)).allowedMentions).toMatchObject({ parse: [] });
  });
});

it("groups by the words that count", () => {
  const q = (id: number, gist: string) => ({ id, gist, question: null }) as KbQuestion;
  expect(groupQuestions([q(1, "how to earn coins"), q(2, "are alts allowed"), q(3, "earning coins fast"), q(4, "earn coins")]).map((all) => all.map(({ id }) => id))).toEqual([[1, 3, 4], [2]]);
});
