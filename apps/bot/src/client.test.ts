import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { sweepStaleMaps, trackMembersSince } from "./client.js";

const DAY = 24 * 60 * 60_000;

function maps() {
  return {
    gambleCooldown: new Map<string, number>(),
    chatMoneyCooldown: new Map<string, number>(),
    highlightCooldown: new Map<string, number>(),
    autoResponseCooldown: new Map<string, number>(),
    confessCooldown: new Map<string, number>(),
    assistantCooldown: new Map<string, number>(),
    nukePunished: new Map<string, number>(),
    modmailNudged: new Map<string, number>(),
    lastSeen: new Map<string, { channelId: string; at: number }>(),
    modmailChoice: new Map<string, { guildId: string; at: number }>(),
    nukeActions: new Map<string, number[]>(),
    joinTimes: new Map<string, number[]>(),
    assistantPending: new Map<string, never>(),
    assistantHistory: new Map<string, never[]>(),
    serverBrain: new Map<string, never>(),
  };
}

describe("sweepStaleMaps (levels-economy-24)", () => {
  it("drops cooldowns and activity nothing reads any more, and keeps recent ones", () => {
    const now = 10 * DAY;
    const m = maps();
    m.gambleCooldown.set("g:old", now - 2 * DAY).set("g:new", now - 1_000);
    m.chatMoneyCooldown.set("g:day", now - DAY); // a one-day chat-money cooldown may still be running
    m.lastSeen.set("g:old", { channelId: "c", at: now - 2 * DAY }).set("g:new", { channelId: "c", at: now });
    m.nukeActions.set("old", [now - 3 * DAY]).set("new", [now - 3 * DAY, now - 5_000]);
    m.assistantPending.set("expired", { expires: now - 1 } as never).set("live", { expires: now + 60_000 } as never);
    m.assistantHistory.set("c", [{ at: now - 2 * DAY } as never]);
    m.serverBrain.set("g", { at: now - 2 * 60 * 60_000 } as never);
    sweepStaleMaps(m, now);
    expect([...m.gambleCooldown.keys()]).toEqual(["g:new"]);
    expect(m.chatMoneyCooldown.has("g:day")).toBe(true);
    expect([...m.lastSeen.keys()]).toEqual(["g:new"]);
    expect([...m.nukeActions.keys()]).toEqual(["new"]);
    expect([...m.assistantPending.keys()]).toEqual(["live"]);
    expect(m.assistantHistory.size).toBe(0);
    expect(m.serverBrain.size).toBe(0);
  });
});

describe("since when a server's members are complete", () => {
  it("starts anew each time Discord sends the server", () => {
    vi.useFakeTimers({ toFake: ["Date"], now: 1_000 });
    try {
      const client = Object.assign(new EventEmitter(), { membersSince: new Map<string, number>() });
      trackMembersSince(client as never);
      client.emit("guildCreate", { id: "a" });
      client.emit("guildAvailable", { id: "b" });
      vi.setSystemTime(5_000);
      client.emit("guildAvailable", { id: "b" });
      // a mere resume brings the missed events instead
      client.emit("shardResume", 0, 3);
      expect([...client.membersSince]).toEqual([["a", 1_000], ["b", 5_000]]);
    } finally {
      vi.useRealTimers();
    }
  });
});
