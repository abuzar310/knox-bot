import { PermissionFlagsBits } from "discord.js";
import { describe, expect, it } from "vitest";
import { memberPowersOnly } from "./apply-server-template.js";

describe("memberPowersOnly", () => {
  it("keeps plain member powers", () => {
    const bits = PermissionFlagsBits.ViewChannel | PermissionFlagsBits.SendMessages | PermissionFlagsBits.Connect;
    expect(memberPowersOnly(bits)).toEqual({ kept: bits, dropped: [] });
  });

  it("leaves staff powers off and names them", () => {
    const bits = PermissionFlagsBits.ViewChannel | PermissionFlagsBits.ManageMessages | PermissionFlagsBits.ManageChannels;
    const { kept, dropped } = memberPowersOnly(bits);
    expect(kept).toBe(PermissionFlagsBits.ViewChannel);
    expect(dropped.sort()).toEqual(["ManageChannels", "ManageMessages"]);
  });

  it("never keeps Administrator or bits Discord adds later", () => {
    const unknownFutureBit = 1n << 60n;
    const { kept } = memberPowersOnly(PermissionFlagsBits.Administrator | PermissionFlagsBits.BanMembers | unknownFutureBit);
    expect(kept).toBe(0n);
  });
});
