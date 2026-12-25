import { describe, expect, it } from "vitest";
import { PgDialect } from "drizzle-orm/pg-core";
import type { KnoxClient } from "../../../client.js";
import { MAX_PRIZE_LENGTH, entriesWithout, finishGiveaway, pickWinners, shownPrize, withoutWinners } from "./giveaway-finish.js";

describe("pickWinners", () => {
  it("never picks the same person twice, even with bonus entries", () => {
    const entries = ["a", "a", "a", "b", "c"];
    for (let i = 0; i < 50; i++) {
      const winners = pickWinners(entries, 3);
      expect(new Set(winners).size).toBe(winners.length);
      expect(winners.sort()).toEqual(["a", "b", "c"]);
    }
  });

  it("weights by entries: a pick lands on each copy", () => {
    // the first draw takes index floor(r * 4): 0-2 are "a" (three bonus entries), 3 is "b"
    expect(pickWinners(["a", "a", "a", "b"], 1, () => 0.7)).toEqual(["a"]);
    expect(pickWinners(["a", "a", "a", "b"], 1, () => 0.8)).toEqual(["b"]);
  });

  it("stops when the pool runs out", () => {
    expect(pickWinners([], 2)).toEqual([]);
    expect(pickWinners(["a", "a"], 5)).toEqual(["a"]);
  });
});

describe("withoutWinners", () => {
  it("drops every copy of each winner and keeps everyone else's weight", () => {
    expect(withoutWinners(["a", "b", "b", "c", "a"], ["a"])).toEqual(["b", "b", "c"]);
    expect(withoutWinners(["a"], [])).toEqual(["a"]);
  });
});

describe("entriesWithout", () => {
  it("takes each winner out in the database, one jsonb minus per winner", () => {
    const query = new PgDialect().sqlToQuery(entriesWithout(["1", "2"]));
    expect(query.sql).toBe('"giveaways"."entries" - $1::text - $2::text');
    expect(query.params).toEqual(["1", "2"]);
  });
});

describe("finishGiveaway", () => {
  /** one giveaway ends; what was stored, in order */
  async function finish(entries: string[], send: () => Promise<void> = async () => undefined) {
    const row = { id: 1, guildId: "g", channelId: "c", messageId: "m", prize: "Nitro", winnerCount: 1, entries };
    const sets: Array<Record<string, unknown>> = [];
    const update = () => ({
      set: (patch: Record<string, unknown>) => {
        sets.push(Object.fromEntries(Object.entries(patch).map(([key, value]) => [key, typeof value === "object" ? new PgDialect().sqlToQuery(value as never).sql : value])));
        return { where: () => Object.assign(Promise.resolve([row]), { returning: async () => [row] }) };
      },
    });
    const channel = { isTextBased: () => true, isDMBased: () => false, send, messages: { fetch: async () => null } };
    const client = { db: { update }, guilds: { cache: new Map([["g", { channels: { fetch: async () => channel } }]]) } } as unknown as KnoxClient;
    return { outcome: await finishGiveaway(client, 1), sets };
  }
  const NOW_AT_THE_LATEST = 'least("giveaways"."ends_at", now())';

  it("stores when an early one really ended, so that a reroll finds the channel's last one", async () => {
    expect(await finish(["1"])).toEqual({ outcome: "announced", sets: [{ ended: true }, { endsAt: NOW_AT_THE_LATEST, entries: '"giveaways"."entries" - $1::text' }] });
    expect(await finish([])).toEqual({ outcome: "announced", sets: [{ ended: true }, { endsAt: NOW_AT_THE_LATEST }] });
  });

  it("keeps the planned end while the result couldn't be posted", async () => {
    const { sets } = await finish(["1"], () => Promise.reject(new Error("timeout")));
    expect(sets.some((patch) => "endsAt" in patch)).toBe(false);
  });
});

describe("shownPrize", () => {
  it("cuts long prizes so the result can still be posted", () => {
    expect(shownPrize("Nitro")).toBe("Nitro");
    const long = shownPrize("x".repeat(5000));
    expect(long.length).toBe(MAX_PRIZE_LENGTH);
    expect(long.endsWith("…")).toBe(true);
  });
});
