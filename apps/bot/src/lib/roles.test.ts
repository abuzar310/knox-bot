import { describe, expect, it } from "vitest";
import { PermissionFlagsBits, PermissionsBitField, type Role } from "discord.js";
import { hasStaffPower, roleGrantProblem } from "./roles.js";

function role(bits: bigint[], opts: { id?: string; managed?: boolean; editable?: boolean } = {}) {
  const held = bits.reduce((a, b) => a | b, 0n);
  return {
    id: opts.id ?? "r1",
    guild: { id: "g1" },
    managed: opts.managed ?? false,
    editable: opts.editable ?? true,
    permissions: new PermissionsBitField(held),
  } as unknown as Role;
}

describe("roleGrantProblem", () => {
  it("lets a plain member role through", () => {
    const P = PermissionFlagsBits;
    expect(roleGrantProblem(role([P.ViewChannel, P.SendMessages, P.CreateGuildExpressions, P.CreateEvents, P.Connect, P.Speak]))).toBeNull();
  });

  it("refuses every staff power, including voice moderation, events, expressions and the audit log", () => {
    const P = PermissionFlagsBits;
    for (const bit of [
      P.ManageGuildExpressions,
      P.ManageEvents,
      P.MoveMembers,
      P.MuteMembers,
      P.DeafenMembers,
      P.ViewAuditLog,
      P.ViewGuildInsights,
      P.PinMessages,
      P.BypassSlowmode,
      P.ManageRoles,
      P.Administrator,
    ]) {
      expect(roleGrantProblem(role([P.SendMessages, bit]))).toMatch(/moderator powers/);
    }
  });

  it("refuses @everyone, integration roles and roles above ZARU", () => {
    expect(roleGrantProblem(role([], { id: "g1" }))).toMatch(/@everyone/);
    expect(roleGrantProblem(role([], { managed: true }))).toMatch(/integration/);
    expect(roleGrantProblem(role([], { editable: false }))).toMatch(/above/);
  });
});

describe("hasStaffPower", () => {
  it("says the same for the bits of a role that isn't there", () => {
    const P = PermissionFlagsBits;
    expect(hasStaffPower(P.ViewChannel | P.SendMessages | P.Connect)).toBe(false);
    for (const bit of [P.Administrator, P.ManageMessages, P.ModerateMembers, P.BypassSlowmode]) expect(hasStaffPower(P.ViewChannel | bit)).toBe(true);
  });
});
