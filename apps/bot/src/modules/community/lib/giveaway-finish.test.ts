import { describe, expect, it } from "vitest";
import { PgDialect } from "drizzle-orm/pg-core";
import { MAX_PRIZE_LENGTH, entriesWithout, pickWinners, shownPrize, withoutWinners } from "./giveaway-finish.js";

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

describe("shownPrize", () => {
  it("cuts long prizes so the result can still be posted", () => {
    expect(shownPrize("Nitro")).toBe("Nitro");
    const long = shownPrize("x".repeat(5000));
    expect(long.length).toBe(MAX_PRIZE_LENGTH);
    expect(long.endsWith("…")).toBe(true);
  });
});
