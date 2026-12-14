import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { FormError, TtlCache, discordRetryAfterMs, formErrorMessage, rankMappingAccess } from "./rules.ts";

const MANAGE_GUILD = String(0x20);
const ADMINISTRATOR = String(0x8 | 0x20);
const NOTHING = "0";

describe("rankMappingAccess", () => {
  const staff = [
    { rank: "admin", roleId: "111" },
    { rank: "mod", roleId: "222" },
  ];

  it("lets the server owner and Discord Administrators map ranks", () => {
    assert.equal(rankMappingAccess({ owner: true, permissions: NOTHING, rankRoles: staff }), "allowed");
    assert.equal(rankMappingAccess({ owner: false, permissions: ADMINISTRATOR, rankRoles: staff }), "allowed");
  });

  it("lets Manage Server set ranks up only while no admin or mod role is saved", () => {
    assert.equal(rankMappingAccess({ owner: false, permissions: MANAGE_GUILD, rankRoles: [] }), "allowed");
    assert.equal(
      rankMappingAccess({ owner: false, permissions: MANAGE_GUILD, rankRoles: [{ rank: "dj", roleId: "333" }] }),
      "allowed",
    );
    assert.equal(rankMappingAccess({ owner: false, permissions: NOTHING, rankRoles: [] }), "denied");
  });

  it("asks for roles once staff is mapped, and allows only holders of the admin role", () => {
    assert.equal(rankMappingAccess({ owner: false, permissions: MANAGE_GUILD, rankRoles: staff }), "need-roles");
    assert.equal(
      rankMappingAccess({ owner: false, permissions: MANAGE_GUILD, rankRoles: staff, memberRoleIds: ["111"] }),
      "allowed",
    );
    // a mod (or anyone else with Manage Server) can't promote themselves
    assert.equal(
      rankMappingAccess({ owner: false, permissions: MANAGE_GUILD, rankRoles: staff, memberRoleIds: ["222"] }),
      "denied",
    );
    assert.equal(
      rankMappingAccess({ owner: false, permissions: MANAGE_GUILD, rankRoles: staff, memberRoleIds: [] }),
      "denied",
    );
  });

  it("denies when only a mod role is saved: nobody but the owner and Administrators is admin then", () => {
    const modOnly = [{ rank: "mod", roleId: "222" }];
    assert.equal(rankMappingAccess({ owner: false, permissions: MANAGE_GUILD, rankRoles: modOnly }), "denied");
  });

  it("treats unreadable permissions as none", () => {
    assert.equal(rankMappingAccess({ owner: false, permissions: "not a number", rankRoles: [] }), "denied");
  });
});

describe("discordRetryAfterMs", () => {
  const headers = (values: Record<string, string>) => ({ get: (name: string) => values[name] ?? null });

  it("prefers the body's retry_after, then the reset-after and Retry-After headers", () => {
    assert.equal(discordRetryAfterMs({ retry_after: 1.234 }, headers({ "retry-after": "9" })), 1234);
    assert.equal(discordRetryAfterMs(null, headers({ "x-ratelimit-reset-after": "0.5", "retry-after": "9" })), 500);
    assert.equal(discordRetryAfterMs("not json", headers({ "retry-after": "2" })), 2000);
  });

  it("falls back to a second when Discord says nothing usable", () => {
    assert.equal(discordRetryAfterMs({ retry_after: "soon" }, headers({})), 1000);
  });
});

describe("formErrorMessage", () => {
  it("shows form errors and readable zod issues, and hides everything else", () => {
    assert.equal(formErrorMessage(new FormError("Colour must look like #E8FF47")), "Colour must look like #E8FF47");
    const zod = {
      name: "ZodError",
      issues: [{ path: ["features", "workMin"], message: "Number must be less than or equal to 1000000" }],
    };
    assert.equal(formErrorMessage(zod), "features.workMin: Number must be less than or equal to 1000000");
    assert.equal(formErrorMessage(new Error("connect ECONNREFUSED 10.0.0.5:5432")), null);
    assert.equal(formErrorMessage("boom"), null);
  });
});

describe("TtlCache", () => {
  it("forgets entries after their time and drops the oldest when full", () => {
    let now = 0;
    const cache = new TtlCache<number>(2, () => now);
    cache.set("a", 1, 100);
    assert.equal(cache.get("a"), 1);
    now = 100;
    assert.equal(cache.get("a"), undefined);

    cache.set("a", 1, 1_000);
    cache.set("b", 2, 1_000);
    cache.set("c", 3, 1_000);
    assert.equal(cache.size, 2);
    assert.equal(cache.get("a"), undefined);
    assert.equal(cache.get("c"), 3);
  });
});
