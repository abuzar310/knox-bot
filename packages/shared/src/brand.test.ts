import { describe, expect, it } from "vitest";
import { INVITE_PERMISSIONS } from "./brand.js";

// Discord permission bits (discord.js PermissionFlagsBits), spelled out so this package needs no discord.js
const BIT = {
  Administrator: 1n << 3n,
  MentionEveryone: 1n << 17n,
  MuteMembers: 1n << 22n,
  DeafenMembers: 1n << 23n,
  MoveMembers: 1n << 24n,
  ManageNicknames: 1n << 27n,
  ManageRoles: 1n << 28n,
  ManageWebhooks: 1n << 29n,
  ModerateMembers: 1n << 40n,
} as const;

const has = (bit: bigint) => (BigInt(INVITE_PERMISSIONS) & bit) === bit;

describe("INVITE_PERMISSIONS", () => {
  it("asks for what decancer, nicknames, voice mute/deafen and webhooks need", () => {
    expect(has(BIT.ManageNicknames)).toBe(true);
    expect(has(BIT.MuteMembers)).toBe(true);
    expect(has(BIT.DeafenMembers)).toBe(true);
    expect(has(BIT.ManageWebhooks)).toBe(true);
  });

  it("keeps the powers it already asked for", () => {
    expect(has(BIT.MoveMembers)).toBe(true);
    expect(has(BIT.ManageRoles)).toBe(true);
    expect(has(BIT.ModerateMembers)).toBe(true);
  });

  it("never asks for Administrator or Mention Everyone", () => {
    expect(has(BIT.Administrator)).toBe(false);
    expect(has(BIT.MentionEveryone)).toBe(false);
  });
});
