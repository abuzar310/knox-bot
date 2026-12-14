import { describe, expect, it } from "vitest";
import { SHOP_PAGE_SIZE, shopListPage, type ShopListItem } from "./shop-list.js";

const item = (n: number): ShopListItem => ({
  name: `item number ${n}`.padEnd(40, "x"),
  price: 1_000_000,
  roleId: "123456789012345678",
  stock: 100_000,
  description: "d".repeat(100),
});

describe("shop list pages", () => {
  it("splits a full shop into pages that each fit an embed", () => {
    const items = Array.from({ length: 25 }, (_, i) => item(i));
    const first = shopListPage(items, 1);
    expect(first.pages).toBe(3);
    expect(first.text.length).toBeLessThanOrEqual(4096);
    expect(first.text.split("\n> ").length - 1).toBe(SHOP_PAGE_SIZE);
    const last = shopListPage(items, 3);
    expect(last.text.split("\n> ").length - 1).toBe(5);
  });

  it("lands an out-of-range page on the nearest real one", () => {
    const items = Array.from({ length: 12 }, (_, i) => item(i));
    expect(shopListPage(items, 9).page).toBe(2);
    expect(shopListPage(items, 0).page).toBe(1);
    expect(shopListPage([], 1)).toEqual({ text: "", page: 1, pages: 1 });
  });
});
