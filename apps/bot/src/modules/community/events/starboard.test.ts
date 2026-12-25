import { describe, expect, it, vi } from "vitest";
import { ChannelType } from "discord.js";
import { boardMayShow } from "./starboard.js";

vi.mock("../../../logger.js", () => ({ logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

type Role = { id: string };
const everyone: Role = { id: "everyone" };
const member: Role = { id: "member" };
const staff: Role = { id: "staff" };
const roles = new Map([everyone, member, staff].map((r) => [r.id, r]));
const guild = { roles: { cache: roles } };

/** a channel that the listed roles can see */
function channel(viewers: Role[], options: { nsfw?: boolean; type?: ChannelType; parent?: unknown } = {}) {
  const fake = {
    guild,
    type: options.type ?? ChannelType.GuildText,
    nsfw: options.nsfw ?? false,
    parent: options.parent ?? null,
    isThread: () => options.type === ChannelType.PublicThread || options.type === ChannelType.PrivateThread,
    permissionsFor: (role: Role) => ({ has: () => viewers.includes(role) }),
  };
  return fake as never;
}

describe("boardMayShow", () => {
  const board = channel([everyone, member, staff]);

  it("copies from a channel everyone who reads the board can read", () => {
    expect(boardMayShow(channel([everyone, member, staff]), board)).toBe(true);
  });

  it("never copies a staff-only channel to a public board", () => {
    expect(boardMayShow(channel([staff]), board)).toBe(false);
  });

  it("checks each role, not only @everyone (servers where members need a role to see anything)", () => {
    const memberBoard = channel([member, staff]);
    expect(boardMayShow(channel([member, staff]), memberBoard)).toBe(true);
    expect(boardMayShow(channel([staff]), memberBoard)).toBe(false);
  });

  it("allows a staff channel onto a staff-only board", () => {
    expect(boardMayShow(channel([staff]), channel([staff]))).toBe(true);
  });

  it("keeps NSFW messages off a board that isn't NSFW", () => {
    expect(boardMayShow(channel([everyone, member, staff], { nsfw: true }), board)).toBe(false);
    expect(boardMayShow(channel([everyone, member, staff], { nsfw: true }), channel([everyone, member, staff], { nsfw: true }))).toBe(true);
  });

  it("never copies from a private thread, and judges a public thread by its channel", () => {
    const open = channel([everyone, member, staff]);
    const hidden = channel([staff]);
    expect(boardMayShow(channel([everyone, member, staff], { type: ChannelType.PrivateThread, parent: open }), board)).toBe(false);
    expect(boardMayShow(channel([everyone, member, staff], { type: ChannelType.PublicThread, parent: open }), board)).toBe(true);
    expect(boardMayShow(channel([everyone, member, staff], { type: ChannelType.PublicThread, parent: hidden }), board)).toBe(false);
  });
});
