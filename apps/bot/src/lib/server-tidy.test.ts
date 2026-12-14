import { describe, expect, it } from "vitest";
import { OverwriteType, PermissionFlagsBits, PermissionsBitField } from "discord.js";
import { readOnlyOverwrites } from "./server-tidy.js";

describe("read-only channels from a tidy-up (ai-chat-12)", () => {
  it("members can't write, but ZARU keeps its own way in", () => {
    const me = { id: "bot", permissions: new PermissionsBitField([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.EmbedLinks]) };
    expect(readOnlyOverwrites("g1", me)).toEqual([
      { id: "g1", type: OverwriteType.Role, deny: [PermissionFlagsBits.SendMessages] },
      { id: "bot", type: OverwriteType.Member, allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.EmbedLinks] },
    ]);
  });

  it("only allows what ZARU has itself (Discord refuses the channel otherwise)", () => {
    const me = { id: "bot", permissions: new PermissionsBitField([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages]) };
    expect(readOnlyOverwrites("g1", me)[1]).toEqual({ id: "bot", type: OverwriteType.Member, allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages] });
  });
});
