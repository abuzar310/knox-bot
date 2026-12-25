import { describe, expect, it } from "vitest";
import {
  ANIMAL_ORDER,
  ANIMAL_TYPES,
  MAX_RACE_MULTIPLIER,
  RACE_FIELD,
  botOpponent,
  isAnimalType,
  performance,
  pickAnimal,
  raceOdds,
  raceWinMultiplier,
  type Animal,
  type AnimalStats,
} from "./animals.js";

/** a small seeded generator, so the race simulations give the same numbers every run */
function seeded(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** average coins back per coin bet over `races` races, paid the way /animal race pays */
function averageReturn(a: AnimalStats, races: number, seed: number) {
  const multiplier = raceWinMultiplier(raceOdds(a, 3_000, seeded(seed)));
  const rng = seeded(seed + 1);
  let back = 0;
  for (let i = 0; i < races; i += 1) {
    const mine = performance(a, rng);
    let ahead = 0;
    for (let k = 1; k < RACE_FIELD; k += 1) if (performance(botOpponent(a.type, rng), rng) > mine) ahead += 1;
    back += ahead === 0 ? Math.floor(100 * multiplier) / 100 : ahead === 1 ? 1 : 0;
  }
  return back / races;
}

const fixedRng = () => 0; // drop the random term so scores are deterministic

describe("animal performance", () => {
  it("a well-fed, healthy animal beats a weak one of the same type", () => {
    const strong = performance({ type: "horse", age: 15, health: 100, energy: 100, experience: 500 }, fixedRng);
    const weak = performance({ type: "horse", age: 1, health: 20, energy: 10, experience: 0 }, fixedRng);
    expect(strong).toBeGreaterThan(weak);
  });

  it("is strongest in the middle of life", () => {
    const base = { type: "greyhound", health: 80, energy: 80, experience: 100 } as const;
    const mid = performance({ ...base, age: 12 }, fixedRng); // lifespan 25 → peak ~12.5
    const young = performance({ ...base, age: 0 }, fixedRng);
    const old = performance({ ...base, age: 24 }, fixedRng);
    expect(mid).toBeGreaterThan(young);
    expect(mid).toBeGreaterThan(old);
  });

  it("a faster species outruns a slower one when otherwise equal", () => {
    const stats = { age: 5, health: 80, energy: 80, experience: 100 };
    expect(performance({ ...stats, type: "horse" }, fixedRng)).toBeGreaterThan(performance({ ...stats, type: "snail" }, fixedRng));
  });
});

describe("isAnimalType", () => {
  it("accepts the four types and rejects anything else", () => {
    expect(isAnimalType("horse")).toBe(true);
    expect(isAnimalType("snail")).toBe(true);
    expect(isAnimalType("dragon")).toBe(false);
    expect(isAnimalType("toString")).toBe(false);
  });
});

describe("pickAnimal", () => {
  const mk = (id: number, type: string, nickname: string | null): Animal =>
    ({ id, guildId: "g", userId: "u", type, nickname, age: 0, health: 80, energy: 80, experience: 0, createdAt: new Date() } as Animal);
  const list = [mk(1, "horse", "Thunder"), mk(2, "snail", null), mk(3, "horse", "Lightning")];

  it("finds by exact nickname, then type, then partial, and defaults to the first", () => {
    expect(pickAnimal(list, "thunder")?.id).toBe(1);
    expect(pickAnimal(list, "snail")?.id).toBe(2);
    expect(pickAnimal(list, "light")?.id).toBe(3);
    expect(pickAnimal(list, null)?.id).toBe(1);
    expect(pickAnimal([], "x")).toBeNull();
  });
});

describe("prices", () => {
  it("get pricier from snail to horse", () => {
    expect(ANIMAL_TYPES.snail.price).toBeLessThan(ANIMAL_TYPES.pigeon.price);
    expect(ANIMAL_TYPES.pigeon.price).toBeLessThan(ANIMAL_TYPES.greyhound.price);
    expect(ANIMAL_TYPES.greyhound.price).toBeLessThan(ANIMAL_TYPES.horse.price);
  });
});

describe("race odds", () => {
  it("prices a win from the odds: ×1 for a sure thing, capped for a long shot", () => {
    expect(raceWinMultiplier({ first: 0.99, second: 0.01 })).toBe(1);
    expect(raceWinMultiplier({ first: 0, second: 0 })).toBe(MAX_RACE_MULTIPLIER);
    expect(raceWinMultiplier({ first: 0.01, second: 0.1 })).toBe(MAX_RACE_MULTIPLIER);
    // (0.95 - 0.25) / 0.35 = 2
    expect(raceWinMultiplier({ first: 0.35, second: 0.25 })).toBe(2);
  });

  it("never pays a profit on average, however well the animal is kept", () => {
    for (const type of ANIMAL_ORDER) {
      const peak = Math.floor(ANIMAL_TYPES[type].lifespan / 2);
      const kept: AnimalStats[] = [
        { type, age: peak, health: 100, energy: 100, experience: 300 }, // perfect
        { type, age: peak, health: 80, energy: 100, experience: 100 }, // fed at mid-life (99.7% wins before)
        { type, age: 0, health: 80, energy: 100, experience: 0 }, // just bought
      ];
      kept.forEach((a, i) => expect(averageReturn(a, 12_000, 1_000 * (i + 1) + type.length)).toBeLessThan(1));
    }
  });

  it("meets a real field: a perfect animal is favoured but far from certain, a new one rarely wins", () => {
    const perfect = raceOdds({ type: "horse", age: 15, health: 100, energy: 100, experience: 300 }, 4_000, seeded(7));
    const fresh = raceOdds({ type: "horse", age: 0, health: 80, energy: 100, experience: 0 }, 4_000, seeded(8));
    expect(perfect.first).toBeGreaterThan(0.25);
    expect(perfect.first).toBeLessThan(0.8);
    expect(fresh.first).toBeLessThan(perfect.first);
  });
});
