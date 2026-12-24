import type { Guild, GuildBasedChannel } from "discord.js";
import { describe, expect, it, vi } from "vitest";
import { createWorld } from "../testing/fakes.js";
import { plainPlaces, searchKb, sourceLine, sourceLink, strongHit, titleOf, titlesHere, visibleHere, withMemory } from "./search.js";
import { createMemoryKb } from "./testing/memory-kb.js";
import type { NewKbEntry } from "./types.js";

const w = createWorld();
const entry = (over: Partial<NewKbEntry> = {}): NewKbEntry => ({ guildId: w.guild.id, question: "", body: "Press the button.", audience: "public", authorId: "1", savedBy: "1", originTainted: false, sourceChannelId: null, sourceMessageId: null, validUntil: null, ...over });

describe("who sees an entry", () => {
  it("is staff for staff's, everyone for a public one, and nobody after its end", () => {
    const at = 1_000_000;
    const see = (audience: "public" | "staff", ends: number | null, staff: boolean) => visibleHere({ audience, validUntil: ends === null ? null : new Date(ends) }, { staff }, at);
    expect([see("public", null, false), see("staff", null, false), see("staff", null, true)]).toEqual([true, false, true]);
    expect([see("public", at, false), see("public", at - 1, true), see("public", at + 1, false)]).toEqual([false, false, true]);
  });

  it("is asked again of titles from memory, which a write drops", async () => {
    const store = withMemory(createMemoryKb());
    const read = vi.spyOn(store, "titles");
    const kept = await store.add(entry({ question: "Verify?" }));
    await store.add(entry({ question: "Soon over?", validUntil: new Date(Date.now() + 40) }));
    expect((await titlesHere(store, w.guild.id, { staff: false }, 10)).map((title) => title.question)).toEqual(["Soon over?", "Verify?"]);
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect((await titlesHere(store, w.guild.id, { staff: false }, 10)).map((title) => title.question)).toEqual(["Verify?"]);
    await store.edit(w.guild.id, kept.id, { audience: "staff" }, kept.updatedAt);
    expect(await titlesHere(store, w.guild.id, { staff: false }, 10)).toEqual([]);
    expect(await titlesHere(store, w.guild.id, { staff: true }, 10)).toHaveLength(1);
    expect(read).toHaveBeenCalled();
  });

  it("doesn't keep titles that were read while an entry changed", async () => {
    const raw = createMemoryKb();
    const store = withMemory(raw);
    const kept = await store.add(entry({ question: "Secret?" }));
    let go: () => void = () => undefined;
    const slow = new Promise<void>((resolve) => (go = resolve));
    const real = raw.edit;
    raw.edit = async (...args) => (await slow, real(...args));
    const again = withMemory(raw);
    const change = again.edit(w.guild.id, kept.id, { audience: "staff" }, kept.updatedAt);
    expect(await titlesHere(again, w.guild.id, { staff: false }, 5)).toHaveLength(1);
    go();
    await change;
    expect(await titlesHere(again, w.guild.id, { staff: false }, 5)).toEqual([]);
  });
});

describe("what fits a question", () => {
  it("is ranked by the share of its words, and strong only when nothing else comes near", async () => {
    const store = createMemoryKb();
    const verify = await store.add(entry({ question: "How do I get verified?", body: `Press the button in <#${w.channels.general.id}>.` }));
    await store.add(entry({ question: "Movie night?", body: "Friday" }));
    const hits = await searchKb(store, w.guild, "verify kaise kare", { staff: false });
    expect(hits.map((hit) => hit.entry.id)).toEqual([verify.id]);
    // a channel in it counts by its name
    expect((await searchKb(store, w.guild, "button general", { staff: false }))[0]!.coverage).toBeGreaterThan((await searchKb(store, w.guild, "button elsewhere", { staff: false }))[0]!.coverage);
    expect(await searchKb(store, w.guild, "how do i", { staff: false })).toEqual([]);
    const at = (id: number, coverage: number) => ({ entry: { ...verify, id }, coverage });
    expect(strongHit([at(1, 0.9), at(2, 0.6)])?.id).toBe(1);
    expect(strongHit([at(1, 0.9), at(2, 0.8)])).toBeNull();
    expect(strongHit([at(1, 0.6)])).toBeNull();
    expect(plainPlaces(w.guild as Guild, `<#${w.channels.log.id}> <@123> <#1234567890123456789>`).trim().replace(/\s+/g, " ")).toBe("mod log");
  });
});

describe("where it is from", () => {
  it("links only what everyone here can open, and its name can't be anything but a name", async () => {
    const store = createMemoryKb();
    const from = (channel: GuildBasedChannel) => store.add(entry({ question: "How do I [get](https://x.example) *verified*?", sourceChannelId: channel.id, sourceMessageId: "9".repeat(18) }));
    const open = await from(w.channels.general);
    const hidden = await from(w.channels.staff);
    const link = `https://discord.com/channels/${w.guild.id}/${w.channels.general.id}/${"9".repeat(18)}`;
    expect(sourceLink(w.guild, open, w.channels.general)).toBe(link);
    expect(sourceLink(w.guild, hidden, w.channels.general)).toBeNull();
    const line = sourceLine(w.guild, open, w.channels.general);
    expect(line).toMatch(/^-# From: \[/);
    expect(line).toContain(`](${link}) · AI answer`);
    expect(line).not.toContain("https://x.example");
    expect(sourceLine(w.guild, hidden, w.channels.general)).not.toContain("discord.com");
    expect(titleOf({ question: "", body: "Opens at nine\nand more" })).toBe("Opens at nine");
  });
});

describe("messages behind entries and questions", () => {
  const question = (messageId: string) => ({ guildId: w.guild.id, channelId: "1", messageId, userId: "1", turnId: null, question: "x", gist: "", outcome: "unanswered" as const, posted: false });

  it("are the only ones the database is asked about", async () => {
    const inner = createMemoryKb();
    const calls = [vi.spyOn(inner, "messagesGone"), vi.spyOn(inner, "messageEdited"), vi.spyOn(inner.questions, "byMessage")];
    const store = withMemory(inner);
    await store.add(entry({ sourceChannelId: "1", sourceMessageId: "11" }));
    await store.questions.note(question("12"));
    await store.messagesGone(w.guild.id, ["1", "2"]);
    await store.messageEdited(w.guild.id, "1");
    expect(await store.questions.byMessage(w.guild.id, "1")).toBeNull();
    for (const call of calls) expect(call).not.toHaveBeenCalled();
    await store.messageEdited(w.guild.id, "11");
    expect(await store.questions.byMessage(w.guild.id, "12")).not.toBeNull();
    await store.messagesGone(w.guild.id, ["1", "12"]);
    expect(calls[0]).toHaveBeenCalledWith(w.guild.id, ["12"]);
    expect(await store.questions.since(w.guild.id, 1)).toEqual([]);
  });

  it("leave no question when they went before it was stored, or while it was", async () => {
    const inner = createMemoryKb();
    const store = withMemory(inner);
    await store.messagesGone(w.guild.id, ["21"]);
    expect(await store.questions.note(question("21"))).toBeNull();
    const slow = withMemory({
      ...inner,
      questions: {
        ...inner.questions,
        async note(row) {
          const made = await inner.questions.note(row);
          await slow.messagesGone(w.guild.id, ["22"]);
          return made;
        },
      },
    });
    expect(await slow.questions.note(question("22"))).toBeNull();
    expect(await inner.questions.since(w.guild.id, 1)).toEqual([]);
  });
});
