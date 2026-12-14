import { describe, expect, it } from "vitest";
import { PermissionFlagsBits, type Role } from "discord.js";
import { roleGrantProblem } from "./roles.js";

function role(bits: bigint[], opts: { id?: string; managed?: boolean; editable?: boolean } = {}) {
  const held = bits.reduce((a, b) => a | b, 0n);
  return {
    id: opts.id ?? "r1",
    guild: { id: "g1" },
    managed: opts.managed ?? false,
    editable: opts.editable ?? true,
    permissions: { has: (bit: bigint) => (held & bit) === bit },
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
