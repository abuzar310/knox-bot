import { describe, expect, it } from "vitest";
import { DEFAULT_TEMPORARY_MINUTES, planEmojiRole, temporaryMinutes } from "./emoji-role-plan.js";

const base = {
  roleId: "a",
  panelRoleIds: ["a", "b"],
  memberRoleIds: [] as string[],
  requiredRoleId: null as string | null,
  adding: true,
};

describe("planEmojiRole", () => {
  it("adds on react and removes on unreact", () => {
    expect(planEmojiRole({ ...base, mode: "toggle" }).add).toEqual(["a"]);
    expect(planEmojiRole({ ...base, mode: "toggle", adding: false, memberRoleIds: ["a"] }).remove).toEqual(["a"]);
  });

  it("unique clears the other roles on the panel", () => {
    const plan = planEmojiRole({ ...base, mode: "unique", memberRoleIds: ["b"] });
    expect(plan.add).toEqual(["a"]);
    expect(plan.remove).toEqual(["b"]);
  });

  it("verify grants once and drops the reaction", () => {
    const plan = planEmojiRole({ ...base, mode: "verify" });
    expect(plan).toMatchObject({ add: ["a"], dropReaction: true });
    expect(planEmojiRole({ ...base, mode: "verify", adding: false, memberRoleIds: ["a"] }).remove).toEqual([]);
  });

  it("reversed takes the role away while the reaction is on", () => {
    expect(planEmojiRole({ ...base, mode: "reversed", memberRoleIds: ["a"] }).remove).toEqual(["a"]);
    expect(planEmojiRole({ ...base, mode: "reversed", adding: false }).add).toEqual(["a"]);
  });

  it("binding refuses members who lack the required role", () => {
    const plan = planEmojiRole({ ...base, mode: "binding", requiredRoleId: "gate" });
    expect(plan.error).toBeTruthy();
    expect(plan.add).toEqual([]);
    expect(plan.dropReaction).toBe(true);
  });

  it("binding still takes the role away on un-react after the required role is gone", () => {
    const plan = planEmojiRole({ ...base, mode: "binding", requiredRoleId: "gate", adding: false, memberRoleIds: ["a"] });
    expect(plan).toMatchObject({ remove: ["a"], error: null });
  });
});

describe("temporaryMinutes", () => {
  it("gives temporary panels a length even when none was set", () => {
    expect(temporaryMinutes({ mode: "temporary", durationMinutes: 15 })).toBe(15);
    expect(temporaryMinutes({ mode: "temporary", durationMinutes: null })).toBe(DEFAULT_TEMPORARY_MINUTES);
    expect(temporaryMinutes({ mode: "toggle", durationMinutes: 15 })).toBeNull();
  });
});
