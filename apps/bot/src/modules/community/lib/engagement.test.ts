import type { GuildTextBasedChannel } from "discord.js";
import { describe, expect, it, vi } from "vitest";
import type { KnoxClient } from "../../../client.js";
import { isBumpDone, repostSticky, threadNameFor, type StickyEntry } from "./engagement.js";

describe("threadNameFor", () => {
  it("uses the first non-empty line without links or mentions", () => {
    expect(threadNameFor("\n\n  Patch notes 1.2 <@123> https://example.com/x  \nmore", "fallback")).toBe("Patch notes 1.2");
  });
  it("cuts long titles and falls back when nothing is left", () => {
    expect(threadNameFor("a".repeat(120), "fallback")).toBe(`${"a".repeat(77)}…`);
    expect(threadNameFor("https://example.com <#1>", "Zaru's post")).toBe("Zaru's post");
  });
});

describe("isBumpDone", () => {
  it("recognises DISBOARD's confirmation and nothing else", () => {
    expect(isBumpDone(":thumbsup: Bump done! Check it out on DISBOARD.")).toBe(true);
    expect(isBumpDone("Please wait another 1 hour 12 minutes until the server can be bumped")).toBe(false);
    expect(isBumpDone(null)).toBe(false);
  });
});

describe("repostSticky", () => {
  // a client and channel just big enough for a repost; `during` runs while the send is on its way
  function setup(during: (stickies: Map<string, StickyEntry>) => void = () => undefined) {
    const stickies = new Map<string, StickyEntry>();
    const deleted = vi.fn(async () => undefined);
    const dbWrites = vi.fn(async () => undefined);
    const client = {
      stickies,
      guildConfig: { get: async () => ({ settings: { embedColor: "#E8FF47" } }) },
      db: { update: () => ({ set: () => ({ where: dbWrites }) }) },
    } as unknown as KnoxClient;
    const channel = {
      id: "c1",
      messages: { delete: async () => undefined },
      send: async () => {
        during(stickies);
        return { id: "new", delete: deleted };
      },
    } as unknown as GuildTextBasedChannel;
    return { client, channel, stickies, deleted, dbWrites };
  }

  it("records the new copy when nothing changed meanwhile", async () => {
    const { client, channel, stickies, deleted, dbWrites } = setup();
    const entry = { guildId: "g", content: "read the rules", lastMessageId: "old" };
    stickies.set("c1", entry);
    await repostSticky(client, channel, entry);
    expect(stickies.get("c1")?.lastMessageId).toBe("new");
    expect(deleted).not.toHaveBeenCalled();
    expect(dbWrites).toHaveBeenCalledOnce();
  });

  it("takes its copy back down when the note was removed while it was posting", async () => {
    const { client, channel, stickies, deleted, dbWrites } = setup((map) => map.delete("c1"));
    const entry = { guildId: "g", content: "read the rules", lastMessageId: "old" };
    stickies.set("c1", entry);
    await repostSticky(client, channel, entry);
    expect(stickies.has("c1")).toBe(false);
    expect(deleted).toHaveBeenCalledOnce();
    expect(dbWrites).not.toHaveBeenCalled();
  });

  it("doesn't bring an old note back over a newer one", async () => {
    const newer = { guildId: "g", content: "new rules", lastMessageId: null };
    const { client, channel, stickies, deleted } = setup((map) => map.set("c1", newer));
    const entry = { guildId: "g", content: "read the rules", lastMessageId: "old" };
    stickies.set("c1", entry);
    await repostSticky(client, channel, entry);
    expect(stickies.get("c1")).toBe(newer);
    expect(deleted).toHaveBeenCalledOnce();
  });

  it("a new note its caller never put in the map still beats a repost of the old one on its way", async () => {
    // the assistant's set_sticky hands over a fresh entry; the event timer's repost of the old note is mid-send
    const stickies = new Map<string, StickyEntry>();
    const gates: Array<() => void> = [];
    const sent: Array<{ id: string; delete: ReturnType<typeof vi.fn> }> = [];
    const client = {
      stickies,
      guildConfig: { get: async () => ({ settings: { embedColor: "#E8FF47" } }) },
      db: { update: () => ({ set: () => ({ where: async () => undefined }) }) },
    } as unknown as KnoxClient;
    const channel = {
      id: "c1",
      messages: { delete: async () => undefined },
      send: async () => {
        const message = { id: `m${sent.length}`, delete: vi.fn(async () => undefined) };
        sent.push(message);
        await new Promise<void>((resolve) => gates.push(resolve));
        return message;
      },
    } as unknown as GuildTextBasedChannel;
    const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

    const old = { guildId: "g", content: "old rules", lastMessageId: "first" };
    stickies.set("c1", old);
    const timerRepost = repostSticky(client, channel, old);
    await flush();
    const assistantRepost = repostSticky(client, channel, { guildId: "g", content: "new rules", lastMessageId: "first" });
    await flush();
    // the old note's send finishes first, then the new one's
    gates[0]!();
    await timerRepost;
    gates[1]!();
    await assistantRepost;

    expect(stickies.get("c1")).toEqual({ guildId: "g", content: "new rules", lastMessageId: "m1" });
    expect(sent[0]!.delete).toHaveBeenCalledOnce();
    expect(sent[1]!.delete).not.toHaveBeenCalled();
  });
});
