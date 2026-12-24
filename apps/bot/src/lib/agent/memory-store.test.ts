import { describe, expect, it } from "vitest";
import { createMemoryStore } from "./testing/memory-store.js";
import { storeContract } from "./testing/store-contract.js";
import { snowflake } from "./testing/ids.js";

storeContract("the memory store", () => {
  // rows get older while the caller's clock stands still, as shifting a database's rows back would do
  let shift = 0;
  const inner = createMemoryStore({ now: () => Date.now() + shift });
  // since-dates come from the caller's clock: move them along with the store's
  const store = { ...inner, velocity: { ...inner.velocity, sum: (g: string, u: string, since: Date) => inner.velocity.sum(g, u, new Date(since.getTime() + shift)) } };
  return {
    store,
    guildA: snowflake(1),
    guildB: snowflake(2),
    advance: (ms) => {
      shift += ms;
    },
  };
});

describe("the memory store", () => {
  it("copies rows in and out", async () => {
    const store = createMemoryStore();
    const row = { guildId: "g", userId: "u", reason: "burst" };
    const made = await store.holds.add(row);
    row.reason = "changed";
    made.reason = "changed too";
    expect((await store.holds.active("g", "u"))?.reason).toBe("burst");
  });
});
