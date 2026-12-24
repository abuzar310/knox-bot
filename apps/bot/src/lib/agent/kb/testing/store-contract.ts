// What every KbStore must do: the one in memory and the one on Postgres both run this. Tests only.
import { KB_LIMITS } from "@knox/config";
import { beforeEach, describe, expect, it } from "vitest";
import { fold } from "../fold.js";
import { KbFull, type KbEntry, type KbStore, type NewKbEntry, type NewKbQuestion } from "../types.js";

export type KbHarness = { store: KbStore; guildA: string; guildB: string };

const SOON = 60_000;
const HOUR = 3_600_000;

export function kbStoreContract(name: string, make: () => Promise<KbHarness>): void {
  describe(`${name} keeps the contract`, () => {
    let h: KbHarness;
    let s: KbStore;
    beforeEach(async () => {
      h = await make();
      s = h.store;
    });
    const entry = (over: Partial<NewKbEntry> = {}): NewKbEntry => ({ guildId: h.guildA, question: "How do I get verified?", body: "Press the button in #verify.", audience: "public", authorId: "11", savedBy: "12", originTainted: false, sourceChannelId: null, sourceMessageId: null, validUntil: null, ...over });
    const asked = (over: Partial<NewKbQuestion> = {}): NewKbQuestion => ({ guildId: h.guildA, channelId: "21", messageId: "31", userId: "41", turnId: null, question: "verify kaise kare", gist: "how to verify", outcome: "unanswered", posted: true, ...over });
    const found = async (question: string, staff = false, guildId = h.guildA) => (await s.find(guildId, fold(question), { staff }, 40)).map((one) => one.id);
    const ids = (list: readonly KbEntry[]) => list.map((one) => one.id);

    it("gives an entry back as it was saved, to its own server only", async () => {
      const made = await s.add(entry({ originTainted: true, sourceChannelId: "1", sourceMessageId: "2" }));
      expect(made).toMatchObject({ ...entry({ originTainted: true, sourceChannelId: "1", sourceMessageId: "2" }), phrasings: [], uses: 0, helped: 0, notHelped: 0, sourceChangedAt: null });
      expect(await s.get(h.guildA, made.id)).toEqual(made);
      expect(await s.get(h.guildB, made.id)).toBeNull();
      expect(await s.edit(h.guildB, made.id, { body: "x" }, made.updatedAt)).toBeNull();
      expect(await s.remove(h.guildB, made.id, made.updatedAt)).toBeNull();
      expect(await found("verify", false, h.guildB)).toEqual([]);
      expect(await s.titles(h.guildB)).toEqual([]);
      expect((await s.list(h.guildB, { words: [], page: 1, perPage: 10 })).total).toBe(0);
      await s.touch(h.guildB, [made.id]);
      expect((await s.get(h.guildA, made.id))!.uses).toBe(0);
      for (const id of [0, -1, 1.5, 2_147_483_648]) expect(await s.get(h.guildA, id)).toBeNull();
    });

    it("changes and removes only what nobody changed since", async () => {
      const made = await s.add(entry());
      const next = await s.edit(h.guildA, made.id, { body: "Restart Discord.", audience: "staff" }, made.updatedAt);
      expect(next).toMatchObject({ body: "Restart Discord.", audience: "staff", question: made.question, createdAt: made.createdAt });
      expect(next!.updatedAt.getTime()).toBeGreaterThan(made.updatedAt.getTime());
      expect(await s.edit(h.guildA, made.id, { body: "late" }, made.updatedAt)).toBeNull();
      expect(await s.remove(h.guildA, made.id, made.updatedAt)).toBeNull();
      expect(await s.remove(h.guildA, made.id, next!.updatedAt)).toEqual(next);
      expect(await s.get(h.guildA, made.id)).toBeNull();
    });

    it("finds by the words of now, in any spelling, and forgets the old ones", async () => {
      const made = await s.add(entry());
      expect(await found("वेरिफाई कैसे करें")).toEqual([made.id]);
      const next = await s.edit(h.guildA, made.id, { question: "When is movie night?", body: "Friday" }, made.updatedAt);
      expect(await found("verification")).toEqual([]);
      expect(await found("movie")).toEqual([made.id]);
      await s.setPhrasings(h.guildA, made.id, ["film kab hai"], next!.updatedAt);
      expect(await found("film")).toEqual([made.id]);
      // the other ways to ask it aren't a change somebody made
      expect((await s.get(h.guildA, made.id))!.updatedAt).toEqual(next!.updatedAt);
      await s.setPhrasings(h.guildA, made.id, ["something older"], made.updatedAt);
      expect((await s.get(h.guildA, made.id))!.phrasings).toEqual(["film kab hai"]);
      expect(await s.find(h.guildA, [], { staff: true }, 5)).toEqual([]);
      for (const typed of ["a & | ! ( ) : * <->", "'; drop table kb_entries; --", "\\", "\u0000", "😀"]) expect(await found(typed)).toEqual([]);
    });

    it("keeps from members what only staff may be told, and from everyone what has ended", async () => {
      const staff = await s.add(entry({ audience: "staff" }));
      const open = await s.add(entry({ validUntil: new Date(Date.now() + HOUR) }));
      await s.add(entry({ validUntil: new Date(Date.now() - 1_000) }));
      expect(await found("verify")).toEqual([open.id]);
      expect((await found("verify", true)).sort()).toEqual([staff.id, open.id].sort());
    });

    it("gives the one right public answer its place when many hidden ones fit better", async () => {
      for (let i = 0; i < 60; i++) await s.add(entry({ audience: "staff", question: `verify verified verification ${i}` }));
      const open = await s.add(entry({ question: "", body: "Members verify by pressing the button." }));
      expect((await s.find(h.guildA, fold("verify"), { staff: false }, 5)).map((one) => one.id)).toEqual([open.id]);
    });

    it("lists for staff in pages, newest first, and by words", async () => {
      const made = [];
      for (let i = 0; i < 12; i++) made.push(await s.add(entry({ question: `Question ${i}?`, body: i % 2 ? "about coins" : "about roles" })));
      const first = await s.list(h.guildA, { words: [], page: 1, perPage: 10 });
      expect(first.total).toBe(12);
      expect(ids(first.rows)).toEqual(ids(made).reverse().slice(0, 10));
      expect(ids((await s.list(h.guildA, { words: [], page: 2, perPage: 10 })).rows)).toEqual(ids(made).reverse().slice(10));
      expect((await s.list(h.guildA, { words: fold("coins"), page: 1, perPage: 10 })).total).toBe(6);
    });

    it("counts uses, and names the most used first", async () => {
      const [a, b] = [await s.add(entry()), await s.add(entry())];
      await s.touch(h.guildA, [a.id]);
      await s.touch(h.guildA, [a.id], "helped");
      await s.touch(h.guildA, [a.id, b.id], "not_helped");
      expect(await s.get(h.guildA, a.id)).toMatchObject({ uses: 1, helped: 1, notHelped: 1, updatedAt: a.updatedAt });
      expect((await s.titles(h.guildA)).map((title) => title.id)).toEqual([a.id, b.id]);
    });

    it("holds so many and no more, also when two are saved at once", async () => {
      for (let i = 1; i < KB_LIMITS.entries; i++) await s.add(entry({ question: `q${i}` }));
      const both = await Promise.allSettled([s.add(entry()), s.add(entry())]);
      expect(both.map((one) => one.status).sort()).toEqual(["fulfilled", "rejected"]);
      expect((both.find((one) => one.status === "rejected") as PromiseRejectedResult).reason).toBeInstanceOf(KbFull);
      await expect(s.add(entry({ guildId: h.guildB }))).resolves.toBeTruthy();
    }, 60_000);

    it("knows which ends come and which entries have no other ways to ask them", async () => {
      const mine = (list: readonly KbEntry[]) => list.filter((one) => one.guildId === h.guildA).map((one) => one.id);
      const soon = await s.add(entry({ validUntil: new Date(Date.now() + 20 * HOUR) }));
      const later = await s.add(entry({ validUntil: new Date(Date.now() + 60 * HOUR) }));
      expect(mine(await s.ending(48))).toEqual([soon.id]);
      await s.reminded(h.guildA, soon.id);
      expect(mine(await s.ending(48))).toEqual([]);
      const longer = await s.edit(h.guildA, soon.id, { validUntil: new Date(Date.now() + 30 * HOUR) }, soon.updatedAt);
      expect(mine(await s.ending(48))).toEqual([soon.id]);
      expect(mine(await s.withoutPhrasings([h.guildA, h.guildB], 1_000))).toEqual([soon.id, later.id]);
      await s.setPhrasings(h.guildA, soon.id, ["x"], longer!.updatedAt);
      expect(mine(await s.withoutPhrasings([h.guildA, h.guildB], 1_000))).toEqual([later.id]);
    });

    it("keeps a question once per turn, and drops it with its message, its channel or its asker", async () => {
      const first = await s.questions.note(asked({ turnId: "t1" }));
      expect(first).toMatchObject({ ...asked({ turnId: "t1" }), topic: null, entryIds: [], helped: null, closedByEntry: null });
      expect(await s.questions.note(asked({ turnId: "t1" }))).toBeNull();
      const other = await s.questions.note(asked({ messageId: "32", channelId: "22", userId: "42" }));
      await s.questions.note(asked({ messageId: "33", userId: "43", guildId: h.guildB }));
      const third = await s.questions.note(asked({ messageId: "34", userId: "44" }));
      expect((await s.questions.since(h.guildA, 7)).map((one) => one.id)).toEqual([third!.id, other!.id, first!.id]);
      expect((await s.questions.channelIds(h.guildA)).sort()).toEqual(["21", "22"]);
      expect((await s.messageIds(h.guildA)).sort()).toEqual(["31", "32", "34"]);
      expect((await s.questions.byMessage(h.guildA, "32"))!.id).toBe(other!.id);
      expect(await s.questions.byMessage(h.guildB, "32")).toBeNull();
      await s.questions.update(h.guildA, first!.id, { outcome: "answered", helped: true, closedByEntry: 9 });
      await s.questions.update(h.guildB, first!.id, { outcome: "to_staff" });
      expect(await s.questions.get(h.guildA, first!.id)).toMatchObject({ outcome: "answered", helped: true, closedByEntry: 9 });
      await s.messagesGone(h.guildB, ["31"]);
      expect(await s.questions.get(h.guildA, first!.id)).not.toBeNull();
      await s.messagesGone(h.guildA, ["31"]);
      await s.channelsGone(h.guildA, ["22"]);
      expect(await s.questions.forgetUser(h.guildA, "44")).toBe(1);
      expect(await s.questions.since(h.guildA, 7)).toEqual([]);
      expect(await s.questions.since(h.guildB, 7)).toHaveLength(1);
    });

    it("keeps a saved entry whose message went or changed, and says so", async () => {
      const made = await s.add(entry({ sourceChannelId: "21", sourceMessageId: "91" }));
      expect(await s.messageIds(h.guildA)).toEqual(["91"]);
      await s.messageEdited(h.guildB, "91");
      expect((await s.get(h.guildA, made.id))!.sourceChangedAt).toBeNull();
      await s.messageEdited(h.guildA, "91");
      const marked = await s.get(h.guildA, made.id);
      expect(marked!.sourceChangedAt).toBeInstanceOf(Date);
      expect(marked!.updatedAt).toEqual(made.updatedAt);
      await s.messagesGone(h.guildA, ["91"]);
      expect(await s.get(h.guildA, made.id)).not.toBeNull();
    });

    it("keeps each server's settings, and nothing set reads as nothing set", async () => {
      expect(await s.settings.get(h.guildA)).toEqual({ helpChannels: [], starterTopics: true, helperRoleId: null, staffChannelId: null });
      const next = { helpChannels: [{ id: "123456789012345678", mode: "watch" as const, since: new Date(Date.now() - SOON).toISOString(), askedAt: null }], starterTopics: false, helperRoleId: null, staffChannelId: "123456789012345679" };
      await s.settings.save(h.guildA, next, "11");
      expect(await s.settings.get(h.guildA)).toEqual(next);
      expect(await s.settings.guildIds()).toContain(h.guildA);
      expect(await s.settings.guildIds()).not.toContain(h.guildB);
      await s.settings.save(h.guildA, { ...next, helpChannels: [] }, "11");
      expect(await s.settings.guildIds()).not.toContain(h.guildA);
      await expect(s.settings.save(h.guildA, { ...next, staffChannelId: "here" }, "11")).rejects.toThrow();
    });
  });
}
