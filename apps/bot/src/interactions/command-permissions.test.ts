import { describe, expect, it } from "vitest";
import { ApplicationCommandPermissionType } from "discord.js";
import { integrationVerdict, type CommandOverride } from "./command-permissions.js";

const { Role, User, Channel } = ApplicationCommandPermissionType;
const guildId = "1000";
const allChannels = "999"; // Discord's "all channels" id is the guild id minus one

const base = { guildId, userId: "42", roleIds: ["7", guildId], channelId: "500" };
const verdict = (command: CommandOverride[], app: CommandOverride[] = []) => integrationVerdict({ ...base, command, app });

describe("integrationVerdict (Server Settings → Integrations, read like Discord does)", () => {
  it("says nothing when nothing was set", () => {
    expect(verdict([])).toEqual({ channel: null, member: null, memberFromCommand: false });
  });

  it("a command switched off for @everyone stops ?purge as it stops /purge", () => {
    expect(verdict([{ id: guildId, type: Role, permission: false }]).member).toBe(false);
  });

  it("a user setting beats their roles, and any allowed role beats denied ones", () => {
    expect(verdict([{ id: "7", type: Role, permission: true }, { id: "42", type: User, permission: false }]).member).toBe(false);
    expect(
      integrationVerdict({
        ...base,
        roleIds: ["7", "8"],
        command: [
          { id: "7", type: Role, permission: false },
          { id: "8", type: Role, permission: true },
          { id: guildId, type: Role, permission: false },
        ],
        app: [],
      }).member,
    ).toBe(true);
  });

  it("the command's own settings beat the app-wide ones", () => {
    const result = verdict([{ id: "7", type: Role, permission: true }], [{ id: guildId, type: Role, permission: false }]);
    expect(result).toEqual({ channel: null, member: true, memberFromCommand: true });
    const appOnly = verdict([], [{ id: guildId, type: Role, permission: false }]);
    expect(appOnly).toEqual({ channel: null, member: false, memberFromCommand: false });
  });

  it("reads the channel: this channel first, then all channels, then the app-wide settings", () => {
    expect(verdict([{ id: allChannels, type: Channel, permission: false }]).channel).toBe(false);
    expect(verdict([{ id: allChannels, type: Channel, permission: false }, { id: "500", type: Channel, permission: true }]).channel).toBe(true);
    expect(verdict([], [{ id: "500", type: Channel, permission: false }]).channel).toBe(false);
    expect(verdict([{ id: "501", type: Channel, permission: false }]).channel).toBeNull();
  });
});
