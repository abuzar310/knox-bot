import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  FormError,
  TtlCache,
  discordRetryAfterMs,
  formErrorMessage,
  formId,
  formIdList,
  formInt,
  formRolePairs,
  formText,
  formWords,
  rankMappingAccess,
} from "./rules.ts";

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

describe("form fields", () => {
  const says = (text: RegExp) => (err: unknown) => err instanceof FormError && text.test(err.message);

  it("takes whole numbers in range and refuses the rest instead of changing them", () => {
    const volume = { label: "Volume", min: 1, max: 100 };
    assert.equal(formInt(" 40 ", volume), 40);
    for (const wrong of ["", "abc", "50.5", "-1", "0", "101", "1e1", null]) {
      assert.throws(() => formInt(wrong, volume), says(/^Volume: use a whole number between 1 and 100$/), String(wrong));
    }
  });

  it("refuses text that is too long, so an emoji is never cut in half", () => {
    assert.equal(formText("  hi ", { label: "Title", max: 80 }), "hi");
    assert.throws(() => formText("t".repeat(79) + "\u{1F3AE}", { label: "Title", max: 80 }), says(/^Title: use at most 80/));
  });

  it("names the field with a wrong Discord id", () => {
    assert.equal(formId("", "Voice log"), null);
    assert.equal(formId(" 300000000000000001 ", "Voice log"), "300000000000000001");
    assert.throws(() => formId("general", "Voice log"), says(/^Voice log: /));
  });

  it("reads id lists of any length and keeps each id once", () => {
    const ids = Array.from({ length: 200 }, (_, i) => String(300000000000000000n + BigInt(i)));
    assert.deepEqual(formIdList([...ids, ids[0]].join(", "), { label: "Channels" }), ids);
    assert.throws(() => formIdList(ids.join(","), { label: "Channels", max: 20 }), says(/^Channels: 20 is the limit$/));
    assert.throws(() => formIdList("x", { label: "Channels" }), says(/^Channels: use Discord ids/));
  });

  it("refuses words the detector would skip", () => {
    assert.deepEqual(formWords("bad, worse,, bad"), ["bad", "worse"]);
    assert.throws(() => formWords("ok, a"), says(/"a" must be 2 to 40/));
    assert.throws(() => formWords("w".repeat(41)), says(/must be 2 to 40/));
  });

  it("names the self-role line it can't use", () => {
    const role = "400000000000000001";
    assert.deepEqual(formRolePairs(`x ${role}\n\n y  ${role} `), [
      { emoji: "x", roleId: role },
      { emoji: "y", roleId: role },
    ]);
    assert.throws(() => formRolePairs(`x ${role}\ny nope`), says(/"y nope"/));
    assert.throws(() => formRolePairs(" "), says(/one pair per line/));
    assert.throws(() => formRolePairs(Array(21).fill(`x ${role}`).join("\n")), says(/20 is the limit/));
  });
});
