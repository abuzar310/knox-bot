import { describe, expect, it } from "vitest";
import { channelRecord, emptyBackup } from "../testing/recovery-contract.js";
import { bits } from "../testing/fakes.js";
import { bigLoss, compare, tell, type Compared } from "./compare.js";
import type { Backup } from "./capture.js";
import type { ChannelShape, EmojiShape, RoleShape, RuleShape } from "./shapes.js";

const GUILD = "700000000000000001";
const id = (n: number): string => `7000000000000001${String(n).padStart(2, "0")}`;
const channel = (n: number, over: Partial<ChannelShape> = {}): ChannelShape => channelRecord({ id: id(n), name: `room-${n}`, position: n, ...over });
const role = (n: number, over: Partial<RoleShape> = {}): RoleShape => ({ what: "role", id: id(n), name: `role-${n}`, colors: { primary: 0, secondary: null, tertiary: null }, icon: null, emoji: null, permissions: "0", position: n, hoist: false, mentionable: false, holderCount: 0, holders: [], overwrites: [], ...over });
const emoji = (n: number, over: Partial<EmojiShape> = {}): EmojiShape => ({ what: "emoji", id: id(n), name: `face_${n}`, animated: false, roles: [], blob: null, ...over });
const rule = (n: number, over: Partial<RuleShape> = {}): RuleShape => ({ what: "automod_rule", id: id(n), name: "no links", event: 1, trigger: 1, metadata: { keywords: ["x"], regex: [], presets: [], allowList: [], mentionLimit: null, raidProtection: false }, actions: [{ type: 2, channel: id(90), seconds: null, message: null }], enabled: true, exemptRoles: [id(80)], exemptChannels: [], ...over });
const look = (then: Partial<Backup>, now: Partial<Backup>, links: Record<string, string> = {}, exists: readonly string[] = []): Compared => compare(emptyBackup(then), emptyBackup(now), { of: (one) => links[one] ?? one, exists: (_kind, one) => exists.includes(one) });
const NOTHING: Compared = { gone: [], changed: [], added: [], moved: { channels: false, roles: false }, server: [], holders: [] };
const words = (found: Compared, over: Partial<Parameters<typeof tell>[1]> = {}) => tell(found, { guildId: GUILD, open: () => true, deletedBy: () => null, here: () => true, ...over });

describe("compare", () => {
  it("finds nothing between two of the same", () => {
    const same = { channels: [channel(1), channel(2)], roles: [role(3)], emojis: [emoji(4)], automod: [rule(5)], holders: [[id(3), ["1"]]] as Backup["holders"] };
    expect(look(same, structuredClone(same))).toEqual(NOTHING);
  });

  it("tells a renamed channel from a deleted one that was made again by hand", () => {
    const renamed = look({ channels: [channel(1)] }, { channels: [channel(1, { name: "fun" })] });
    expect(renamed.gone).toEqual([]);
    expect(renamed.changed).toMatchObject([{ what: "channel", id: id(1), fields: ["name"], entries: [] }]);
    const again = look({ channels: [channel(1)] }, { channels: [channel(2, { name: "room-1" })] });
    expect(again).toMatchObject({ gone: [{ id: id(1) }], changed: [], added: [{ id: id(2) }] });
  });

  it("follows the ids of what came back, also in what names them", () => {
    const links = { [id(1)]: id(11), [id(3)]: id(13), [id(5)]: id(15), [id(80)]: id(81), [id(90)]: id(91), [id(6)]: id(16) };
    const then = { channels: [channel(5, { type: 4 }), channel(1, { category: id(5), overwrites: [{ id: id(3), type: "role", allow: "1024", deny: "0" }] })], roles: [role(3)], emojis: [emoji(6, { roles: [id(3)] })], automod: [rule(7)], holders: [[id(3), ["1"]]] as Backup["holders"] };
    const now = { channels: [channel(15, { type: 4, name: "room-5", position: 5 }), channel(11, { name: "room-1", position: 1, category: id(15), overwrites: [{ id: id(13), type: "role", allow: "1024", deny: "0" }] })], roles: [role(13, { name: "role-3", position: 3 })], emojis: [emoji(16, { name: "face_6", roles: [id(13)] })], automod: [rule(7, { exemptRoles: [id(81)], actions: [{ type: 2, channel: id(91), seconds: null, message: null }] })], holders: [[id(13), ["1"]]] as Backup["holders"] };
    expect(look(then, now, links)).toEqual(NOTHING);
  });

  it("calls nothing gone that is still there, or that nobody could read", () => {
    expect(look({ channels: [channel(1)] }, {}, {}, [id(1)]).gone).toEqual([]);
    expect(look({ automod: [rule(1)] }, { without: ["automod"] }).gone).toEqual([]);
    expect(look({ without: ["automod"] }, { automod: [rule(1)] }).added).toEqual([]);
    expect(look({ holders: [[id(3), ["1"]]], roles: [role(3)] }, { roles: [role(3)], without: ["holders"] }).holders).toEqual([]);
  });

  it("a channel moved to another category, the ones a deleted category left behind, and a new order are three things", () => {
    const cats = [channel(1, { type: 4 }), channel(2, { type: 4 })];
    const moved = look({ channels: [...cats, channel(3, { category: id(1) })] }, { channels: [...cats, channel(3, { category: id(2) })] });
    expect(moved.changed).toMatchObject([{ id: id(3), fields: ["category"] }]);
    const left = look({ channels: [...cats, channel(3, { category: id(1) })] }, { channels: [cats[1]!, channel(3, { category: null })] });
    expect(left).toMatchObject({ gone: [{ id: id(1) }], changed: [] });
    const order = look({ channels: [channel(3), channel(4), channel(5)] }, { channels: [channel(3, { position: 9 }), channel(4), channel(5)] });
    expect(order).toMatchObject({ changed: [], moved: { channels: true, roles: false } });
    // one that is new or gone moves the others along without changing their order
    expect(look({ roles: [role(3), role(4), role(5)] }, { roles: [role(4, { position: 7 }), role(5, { position: 8 }), role(6, { position: 1 })] }).moved.roles).toBe(false);
  });

  it("a deleted role takes its entries along without that being a change of every channel", () => {
    const entry = { id: id(3), type: "role" as const, allow: "1024", deny: "0" };
    expect(look({ roles: [role(3)], channels: [channel(1, { overwrites: [entry] })] }, { channels: [channel(1)] })).toMatchObject({ gone: [{ id: id(3) }], changed: [] });
    // the same entry gone while the role is there is one
    expect(look({ roles: [role(3)], channels: [channel(1, { overwrites: [entry] })] }, { roles: [role(3)], channels: [channel(1)] }).changed).toMatchObject([{ entries: [{ id: id(3), then: { allow: "1024" }, now: { allow: "0" } }] }]);
  });

  it("counts who lost and got a role, and names the server settings that changed", () => {
    const found = look({ roles: [role(3)], holders: [[id(3), ["1", "2", "3"]]] }, { roles: [role(3)], holders: [[id(3), ["3", "4"]]], server: { ...emptyBackup().server, verification: 0, afk: id(1) } });
    expect(found.holders).toEqual([{ role: id(3), lost: 2, got: 1 }]);
    expect(found.server).toEqual(["verification", "afk"]);
  });

  it("a picture ZARU saved later is no change of the emoji", () => {
    expect(look({ emojis: [emoji(1)] }, { emojis: [emoji(1, { blob: "abc" })] })).toEqual(NOTHING);
    expect(look({ emojis: [emoji(1)] }, { emojis: [emoji(1, { name: "other" })] }).changed).toHaveLength(1);
  });
});

describe("the differences in words", () => {
  const everything = look(
    {
      roles: [role(1), role(2, { permissions: bits("BanMembers") }), role(9, { managed: true, name: "OtherBot" })],
      channels: [channel(3, { slowmode: 5 }), channel(4), channel(5, { name: "gone \n**room**" }), channel(6)],
      holders: [[id(1), ["1"]]],
    },
    {
      roles: [role(1, { permissions: bits("ManageRoles", "SendMessages"), hoist: true }), role(2)],
      channels: [channel(3, { slowmode: 0, overwrites: [{ id: GUILD, type: "role", allow: bits("SendMessages"), deny: "0" }] }), channel(4, { overwrites: [{ id: "42", type: "member", allow: bits("ViewChannel"), deny: "0" }] }), channel(6, { overwrites: [{ id: id(1), type: "role", allow: bits("ManageWebhooks"), deny: "0" }] }), channel(7)],
      emojis: [emoji(8)],
    },
    {},
    [GUILD],
  );

  it("puts powers first, then who sees what, what is gone, the rest, and what is new", () => {
    const { lines, names, closed } = words(everything);
    expect(lines).toEqual([
      `<@&${id(1)}> gained Send Messages and Manage Roles`,
      `<@&${id(2)}> lost Ban Members`,
      `<#${id(6)}>, for <@&${id(1)}>: now allows Manage Webhooks`,
      `<#${id(4)}>, for <@42>: now allows View`,
      `gone: the role ${id(9)}: it belonged to a bot`,
      `gone: the channel ${id(5)}`,
      `<@&${id(1)}>: shown separately now`,
      `<#${id(3)}>, for @everyone: now allows Send Messages`,
      `<#${id(3)}>: slowmode 5 s → 0 s`,
      `<@&${id(1)}>: 1 member lost it`,
      `new: the channel <#${id(7)}>`,
      `new: the emoji ${id(8)}`,
    ]);
    // names are other people's text: they stand apart, one line each
    expect(names).toEqual([`${id(9)} = OtherBot (role)`, `${id(5)} = gone **room** (channel)`, `${id(8)} = face_8 (emoji)`]);
    expect(closed).toBe(0);
  });

  it("only counts what this person can't open, and says who had ZARU delete something", () => {
    const { lines, names, closed } = words(everything, { open: (shape) => shape.what === "role", deletedBy: (shape) => (shape.id === id(9) ? { by: "42", action: 7 } : null) });
    expect(closed).toBe(6);
    expect([...lines, ...names].join("\n")).not.toMatch(/channel|face_8/);
    expect(lines).toContain(`gone: the role ${id(9)}, deleted for <@42> through ZARU (action #7)`);
  });
});

describe("a big loss", () => {
  const all = (channels: number, roles: number, over: Partial<RoleShape> = {}) => ({ channels: Array.from({ length: channels }, (_, i) => channel(i)), roles: Array.from({ length: roles }, (_, i) => role(50 + i, over)) });
  const lost = (then: ReturnType<typeof all>, channels: number, roles: number, byZaru: (shape: { id: string }) => boolean = () => false) => bigLoss(look(then, { channels: then.channels.slice(channels), roles: then.roles.slice(roles) }), emptyBackup(then), byZaru);

  it("is three or more, and a tenth of the channels or of the roles", () => {
    expect(lost(all(10, 5), 2, 2)).toBeNull();
    expect(lost(all(10, 5), 3, 1)).toEqual({ channels: 3, roles: 1 });
    expect(lost(all(40, 5), 3, 0)).toBeNull();
    expect(lost(all(40, 5), 4, 0)).toEqual({ channels: 4, roles: 0 });
    expect(lost(all(40, 5), 0, 3)).toEqual({ channels: 0, roles: 3 });
  });

  it("isn't one when ZARU did it for someone, or when bots took their own roles along", () => {
    expect(lost(all(10, 0), 4, 0, (shape) => shape.id === id(0) || shape.id === id(1))).toBeNull();
    expect(lost(all(0, 5, { managed: true }), 0, 5)).toBeNull();
  });
});
