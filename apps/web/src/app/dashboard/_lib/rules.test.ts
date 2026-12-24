import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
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
  saveAccess,
  saveRefusal,
  sharedLoad,
  zaruAdminAnswer,
} from "./rules.ts";

const MANAGE_GUILD = String(0x20);
const ADMINISTRATOR = String(0x8 | 0x20);
const NOTHING = "0";

describe("zaruAdminAnswer", () => {
  const staff = [
    { rank: "admin", roleId: "111" },
    { rank: "mod", roleId: "222" },
  ];

  it("lets the server owner and Discord Administrators map ranks", () => {
    assert.equal(zaruAdminAnswer({ owner: true, permissions: NOTHING, rankRoles: staff }), "allowed");
    assert.equal(zaruAdminAnswer({ owner: false, permissions: ADMINISTRATOR, rankRoles: staff }), "allowed");
  });

  it("lets Manage Server set ranks up only while no admin or mod role is saved", () => {
    assert.equal(zaruAdminAnswer({ owner: false, permissions: MANAGE_GUILD, rankRoles: [] }), "allowed");
    assert.equal(
      zaruAdminAnswer({ owner: false, permissions: MANAGE_GUILD, rankRoles: [{ rank: "dj", roleId: "333" }] }),
      "allowed",
    );
    assert.equal(zaruAdminAnswer({ owner: false, permissions: NOTHING, rankRoles: [] }), "denied");
  });

  it("asks for roles once staff is mapped, and allows only holders of the admin role", () => {
    assert.equal(zaruAdminAnswer({ owner: false, permissions: MANAGE_GUILD, rankRoles: staff }), "need-roles");
    assert.equal(
      zaruAdminAnswer({ owner: false, permissions: MANAGE_GUILD, rankRoles: staff, memberRoleIds: ["111"] }),
      "allowed",
    );
    // a mod (or anyone else with Manage Server) can't promote themselves
    assert.equal(
      zaruAdminAnswer({ owner: false, permissions: MANAGE_GUILD, rankRoles: staff, memberRoleIds: ["222"] }),
      "denied",
    );
    assert.equal(
      zaruAdminAnswer({ owner: false, permissions: MANAGE_GUILD, rankRoles: staff, memberRoleIds: [] }),
      "denied",
    );
  });

  it("denies when only a mod role is saved: nobody but the owner and Administrators is admin then", () => {
    const modOnly = [{ rank: "mod", roleId: "222" }];
    assert.equal(zaruAdminAnswer({ owner: false, permissions: MANAGE_GUILD, rankRoles: modOnly }), "denied");
  });

  it("treats unreadable permissions as none", () => {
    assert.equal(zaruAdminAnswer({ owner: false, permissions: "not a number", rankRoles: [] }), "denied");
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

describe("who may save", () => {
  const staff = [
    { rank: "admin", roleId: "111" },
    { rank: "mod", roleId: "222" },
  ];
  const ask = (
    guild: { owner?: boolean; permissions?: string },
    rankRoles: typeof staff | null,
    memberRoleIds: string[] | null = [],
  ) =>
    saveAccess(
      { owner: false, permissions: MANAGE_GUILD, ...guild },
      { rankRoles: async () => rankRoles, memberRoleIds: async () => memberRoleIds },
    );

  it("lets the owner save, even while the database and Discord don't answer", async () => {
    assert.equal(await ask({ owner: true, permissions: NOTHING }, staff), "allowed");
    assert.equal(await ask({ owner: true }, null, null), "allowed");
  });

  it("lets a ZARU admin save: the admin role, or Discord Administrator", async () => {
    assert.equal(await ask({}, staff, ["111"]), "allowed");
    assert.equal(await ask({ permissions: ADMINISTRATOR }, staff, null), "allowed");
  });

  it("refuses someone with only a Discord permission once staff roles are set", async () => {
    assert.equal(await ask({}, staff, ["999"]), "denied");
    // before any are set, the bot counts Manage Server as ZARU admin
    assert.equal(await ask({}, []), "allowed");
    assert.equal(await ask({ permissions: NOTHING }, []), "denied");
  });

  it("refuses a mod", async () => {
    assert.equal(await ask({}, staff, ["222"]), "denied");
  });

  it("refuses when the rank can't be worked out, and says so", async () => {
    assert.equal(await ask({}, null, ["111"]), "unknown");
    assert.equal(await ask({}, staff, null), "unknown");
    assert.equal(saveRefusal("allowed"), null);
    assert.match(saveRefusal("denied") ?? "", /server owner and ZARU admins/);
    assert.match(saveRefusal("unknown") ?? "", /nothing was saved/);
  });

  it("notices a rank taken away while the page was open", async () => {
    const cache = new TtlCache<Promise<string[]>>();
    let onDiscord = ["111"];
    const answer = (fresh: boolean) =>
      saveAccess(
        { owner: false, permissions: MANAGE_GUILD },
        {
          rankRoles: async () => staff,
          memberRoleIds: () => sharedLoad(cache, "someone", 30_000, async () => onDiscord, fresh),
        },
      );
    assert.equal(await answer(false), "allowed");
    onDiscord = [];
    assert.equal(await answer(true), "denied");
    // the page picks the fresh answer up too
    assert.equal(await answer(false), "denied");
  });

  it("is checked first by every action a browser can call", () => {
    const source = readFileSync(new URL("../[guildId]/actions.ts", import.meta.url), "utf8");
    const actions = source.split(/^export async function /m).slice(1);
    assert.ok(actions.length > 20);
    for (const action of actions) {
      const name = action.slice(0, action.indexOf("("));
      // runs the others by name
      if (name === "submitDashboardForm") continue;
      const statements = action.slice(action.indexOf("{\n") + 2).trim().split("\n");
      assert.equal(statements[0], 'const guildId = String(formData.get("guildId") ?? "");', name);
      assert.match(statements[1] ?? "", /^\s*(const \{.*\} = )?await requireSaveAccess\(guildId\);$/, name);
    }
  });
});

describe("sharedLoad", () => {
  it("shares one request, and forgets a failed one", async () => {
    const cache = new TtlCache<Promise<number>>();
    let calls = 0;
    const load = async () => ++calls;
    assert.deepEqual(await Promise.all([sharedLoad(cache, "a", 1_000, load), sharedLoad(cache, "a", 1_000, load)]), [1, 1]);
    await assert.rejects(sharedLoad(cache, "a", 1_000, () => Promise.reject(new Error("down")), true));
    assert.equal(await sharedLoad(cache, "a", 1_000, load), 2);
  });
});
