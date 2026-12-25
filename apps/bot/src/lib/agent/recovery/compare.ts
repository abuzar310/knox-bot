// What is different between a backup and the server now (design-wave2.md §7.7). A pure function over two backups: the
// old one and one of now that was read a moment ago and stored nowhere. Ids of things that came back are followed, so a
// restored channel is neither gone nor new. The words are short and hold ids only; names of gone things come apart.
import { PermissionFlagsBits } from "discord.js";
import { DANGEROUS_PERMS } from "../gate.js";
import { bitsOf, permissionKeysOf } from "../perm-words.js";
import { oneLine } from "../sanitize.js";
import { sameJson } from "../undo-kit.js";
import { permissionList } from "../tools/members/access.js";
import { plural } from "../tools/members/shared.js";
import type { Backup } from "./capture.js";
import { kindWord, type ChannelShape, type EmojiShape, type Entry, type RoleShape, type RuleShape, type Shape, type ShapeKind, type StickerShape } from "./shapes.js";

const VIEW = PermissionFlagsBits.ViewChannel;
const DANGER = bitsOf(DANGEROUS_PERMS);

export type ChannelField = "name" | "topic" | "slowmode" | "nsfw" | "userLimit" | "bitrate" | "category" | "forum";
export type RoleField = "name" | "color" | "hoist" | "mentionable";

/** one entry of a channel's permissions, then and now; "0" for nothing */
export type EntryChange = { id: string; type: "role" | "member"; then: { allow: string; deny: string }; now: { allow: string; deny: string } };

export type Change =
  | { what: "channel"; id: string; then: ChannelShape; now: ChannelShape; fields: ChannelField[]; entries: EntryChange[] }
  | { what: "role"; id: string; then: RoleShape; now: RoleShape; fields: RoleField[]; gained: bigint; lost: bigint }
  | { what: "emoji" | "sticker" | "automod_rule"; id: string; then: EmojiShape | StickerShape | RuleShape; now: EmojiShape | StickerShape | RuleShape };

export type Compared = {
  gone: Shape[];
  changed: Change[];
  added: Shape[];
  /** the order in the lists; one line each, however many moved */
  moved: { channels: boolean; roles: boolean };
  /** Discord's own server settings that are different */
  server: Array<keyof Backup["server"]>;
  /** who has a role that is still there: how many people lost it and got it */
  holders: Array<{ role: string; lost: number; got: number }>;
};

type Seen = {
  /** what stands for an old id now */
  of(id: string): string;
  /** still on the server, though the reading of now left it out: ZARU can't see it, or it is a ticket by now */
  exists(kind: ShapeKind, id: string): boolean;
};

/** a channel's category as the backup would name it today */
const placed = (shape: ChannelShape, of: Seen["of"]): string | null => (shape.category === null ? null : of(shape.category));

const forumOf = (shape: ChannelShape) => shape.forum && { tags: shape.forum.tags.map((tag) => [tag.name, tag.moderated]), layout: shape.forum.layout, sort: shape.forum.sortOrder };

function channelFields(then: ChannelShape, now: ChannelShape, seen: Seen, still: (id: string) => boolean): ChannelField[] {
  const category = placed(then, seen.of);
  return [
    ...(then.name === now.name ? [] : (["name"] as const)),
    ...((then.topic ?? "") === (now.topic ?? "") ? [] : (["topic"] as const)),
    ...(then.slowmode === now.slowmode ? [] : (["slowmode"] as const)),
    ...(then.nsfw === now.nsfw ? [] : (["nsfw"] as const)),
    ...(then.userLimit === undefined || then.userLimit === now.userLimit ? [] : (["userLimit"] as const)),
    ...(then.bitrate === undefined || then.bitrate === now.bitrate ? [] : (["bitrate"] as const)),
    // a category that is gone left its channels behind: that is told once, with the category
    ...(category === now.category || (category !== null && !still(category)) ? [] : (["category"] as const)),
    ...(sameJson(forumOf(then) ?? null, forumOf(now) ?? null) ? [] : (["forum"] as const)),
  ];
}

/** `still`: a role that is gone took its entries with it, and that isn't a change of the channel */
export function entryChanges(then: readonly Entry[], now: readonly Entry[], of: Seen["of"], still: (id: string) => boolean): EntryChange[] {
  const before = new Map(then.map((one) => [one.type === "role" ? of(one.id) : one.id, one]));
  const after = new Map(now.map((one) => [one.id, one]));
  const out: EntryChange[] = [];
  for (const id of new Set([...before.keys(), ...after.keys()])) {
    const [a, b] = [before.get(id), after.get(id)];
    const type = (a ?? b)!.type;
    if (type === "role" && !still(id)) continue;
    const [was, is] = [a, b].map((one) => ({ allow: one?.allow ?? "0", deny: one?.deny ?? "0" })) as [EntryChange["then"], EntryChange["now"]];
    if (was.allow !== is.allow || was.deny !== is.deny) out.push({ id, type, then: was, now: is });
  }
  return out;
}

function roleFields(then: RoleShape, now: RoleShape): RoleField[] {
  return [
    ...(then.name === now.name ? [] : (["name"] as const)),
    ...(then.colors.primary === now.colors.primary ? [] : (["color"] as const)),
    ...(then.hoist === now.hoist ? [] : (["hoist"] as const)),
    ...(then.mentionable === now.mentionable ? [] : (["mentionable"] as const)),
  ];
}

/** an emoji, sticker or rule without what can't differ: its id, and the picture ZARU may have saved later */
const plain = (shape: Shape, of: Seen["of"]): unknown => {
  if (shape.what === "emoji") return { name: shape.name, roles: shape.roles.map(of).sort() };
  if (shape.what === "sticker") return { name: shape.name, description: shape.description ?? "", tags: shape.tags };
  if (shape.what !== "automod_rule") return shape;
  const { id: _id, ...rule } = shape;
  return { ...rule, exemptRoles: rule.exemptRoles.map(of).sort(), exemptChannels: rule.exemptChannels.map(of).sort(), actions: rule.actions.map((action) => ({ ...action, channel: action.channel && of(action.channel) })) };
};

/** the ids both have, in the order each shows them */
function reordered<T extends { id: string; position: number }>(then: readonly T[], now: readonly T[], of: Seen["of"], group: (one: T) => string): boolean {
  const both = new Set(now.map((one) => one.id));
  const order = (list: readonly T[], id: (one: T) => string): string[] =>
    [...list]
      .filter((one) => both.has(id(one)))
      .sort((a, b) => a.position - b.position || (a.id < b.id ? -1 : 1))
      .map(id);
  const first = order(then, (one) => of(one.id));
  const there = new Set(first);
  const second = order(now, (one) => one.id).filter((id) => there.has(id));
  const groupOf = new Map(now.map((one) => [one.id, group(one)]));
  // only the order inside one category: moving a whole category is one thing, not fifty
  for (const name of new Set(groupOf.values())) {
    const mine = (ids: readonly string[]): string => ids.filter((id) => groupOf.get(id) === name).join();
    if (mine(first) !== mine(second)) return true;
  }
  return false;
}

export function compare(then: Backup, now: Backup, seen: Seen): Compared {
  const { of, exists } = seen;
  const out: Compared = { gone: [], changed: [], added: [], moved: { channels: false, roles: false }, server: [], holders: [] };
  const roles = new Map(now.roles.map((role) => [role.id, role]));
  const channels = new Map(now.channels.map((channel) => [channel.id, channel]));
  const roleStays = (id: string): boolean => roles.has(id) || exists("role", id);
  const channelStays = (id: string): boolean => channels.has(id) || exists("channel", id);

  for (const role of then.roles) {
    const live = roles.get(of(role.id));
    if (!live) {
      if (!exists("role", of(role.id))) out.gone.push(role);
      continue;
    }
    const [was, is] = [BigInt(role.permissions), BigInt(live.permissions)];
    const fields = roleFields(role, live);
    if (fields.length || was !== is) out.changed.push({ what: "role", id: live.id, then: role, now: live, fields, gained: is & ~was, lost: was & ~is });
  }
  for (const channel of then.channels) {
    const live = channels.get(of(channel.id));
    if (!live) {
      if (!exists("channel", of(channel.id))) out.gone.push(channel);
      continue;
    }
    const fields = channelFields(channel, live, seen, channelStays);
    const entries = entryChanges(channel.overwrites, live.overwrites, of, roleStays);
    if (fields.length || entries.length) out.changed.push({ what: "channel", id: live.id, then: channel, now: live, fields, entries });
  }
  const small = [
    [then.emojis, now.emojis],
    [then.stickers, now.stickers],
    // without the permission to read them "gone" would be a guess
    ...(then.without.includes("automod") || now.without.includes("automod") ? [] : [[then.automod, now.automod] as const]),
  ] as ReadonlyArray<readonly [Array<EmojiShape | StickerShape | RuleShape>, Array<EmojiShape | StickerShape | RuleShape>]>;
  for (const [old, list] of small) {
    const live = new Map(list.map((one) => [one.id, one]));
    for (const one of old) {
      const is = live.get(of(one.id));
      if (!is) {
        if (!exists(one.what, of(one.id))) out.gone.push(one);
      } else if (!sameJson(plain(one, of), plain(is, (id) => id))) out.changed.push({ what: one.what, id: is.id, then: one, now: is });
    }
  }

  const all = (backup: Backup): Shape[] => [...backup.roles, ...backup.channels, ...backup.emojis, ...backup.stickers, ...backup.automod];
  const known = new Set(all(then).map((one) => of(one.id)));
  out.added = all(now).filter((one) => !known.has(one.id) && !(one.what === "automod_rule" && then.without.includes("automod")));
  out.moved = { channels: reordered(then.channels, now.channels, of, (one) => `${one.category}:${one.type}`), roles: reordered(then.roles, now.roles, of, () => "") };
  out.server = (Object.keys(then.server) as Array<keyof Backup["server"]>).filter((key) => {
    const was = then.server[key];
    return (typeof was === "string" && key !== "name" ? of(was) : was) !== now.server[key];
  });

  if (!then.without.includes("holders") && !now.without.includes("holders")) {
    const had = new Map(then.holders.map(([id, ids]) => [of(id), new Set(ids)]));
    const have = new Map(now.holders.map(([id, ids]) => [id, new Set(ids)]));
    for (const id of new Set([...had.keys(), ...have.keys()])) {
      // a role that is new, or gone, says so itself
      if (!roles.has(id) || !known.has(id)) continue;
      const [was, is] = [had.get(id) ?? new Set<string>(), have.get(id) ?? new Set<string>()];
      const lost = [...was].filter((one) => !is.has(one)).length;
      const got = [...is].filter((one) => !was.has(one)).length;
      if (lost || got) out.holders.push({ role: id, lost, got });
    }
  }
  return out;
}

// ───────────────────────────────────────────────────────────── in words

const words = (bits: bigint): string => permissionList(permissionKeysOf(bits));
const roleRef = (id: string, guildId: string): string => (id === guildId ? "@everyone" : `<@&${id}>`);

const entryBits = (one: EntryChange) => {
  const [allow, deny] = [BigInt(one.then.allow), BigInt(one.then.deny)];
  const [allowNow, denyNow] = [BigInt(one.now.allow), BigInt(one.now.deny)];
  return { allows: allowNow & ~allow, noAllow: allow & ~allowNow, blocks: denyNow & ~deny, noBlock: deny & ~denyNow };
};

/** "for <@&1>: now allows View; no longer blocks Send Messages" */
export function entryLine(one: EntryChange, guildId: string): string {
  const { allows, noAllow, blocks, noBlock } = entryBits(one);
  const parts = [
    ...(allows ? [`now allows ${words(allows)}`] : []),
    ...(noAllow ? [`no longer allows ${words(noAllow)}`] : []),
    ...(blocks ? [`now blocks ${words(blocks)}`] : []),
    ...(noBlock ? [`no longer blocks ${words(noBlock)}`] : []),
  ];
  return `for ${one.type === "member" ? `<@${one.id}>` : roleRef(one.id, guildId)}: ${parts.join(", ")}`;
}

const SERVER_WORDS: Record<keyof Backup["server"], string> = {
  name: "its name",
  verification: "the verification level",
  contentFilter: "the media filter",
  notifications: "the default notifications",
  afk: "the AFK channel",
  system: "the channel for Discord's own messages",
  rules: "the rules channel",
  updates: "the community updates channel",
};

const FIELD_LINES: Record<ChannelField, (then: ChannelShape, now: ChannelShape) => string> = {
  name: () => "renamed",
  topic: () => "another topic",
  slowmode: (then, now) => `slowmode ${then.slowmode} s → ${now.slowmode} s`,
  nsfw: (_then, now) => (now.nsfw ? "age-restricted now" : "not age-restricted any more"),
  userLimit: (then, now) => `user limit ${then.userLimit} → ${now.userLimit}`,
  bitrate: (then, now) => `bitrate ${Math.round((then.bitrate ?? 0) / 1000)} → ${Math.round((now.bitrate ?? 0) / 1000)} kbps`,
  category: (_then, now) => (now.category ? `moved to <#${now.category}>` : "moved to the top level"),
  forum: () => "other tags or another layout",
};
const ROLE_LINES: Record<RoleField, (now: RoleShape) => string> = {
  name: () => "renamed",
  color: () => "another colour",
  hoist: (now) => (now.hoist ? "shown separately now" : "not shown separately any more"),
  mentionable: (now) => (now.mentionable ? "everyone can mention it now" : "not mentionable any more"),
};

export type Told = { lines: string[]; /** "id = old name (kind)", for the untrusted block */ names: string[]; /** differences in places this person can't open */ closed: number };

type Teller = {
  guildId: string;
  /** may this person know of it: the live channel, or the record of a gone one */
  open(shape: Shape): boolean;
  /** who had ZARU delete it */
  deletedBy(shape: Shape): { by: string; action: number } | null;
  /** on the server now: Discord shows such a thing from its id, and everything else needs its name */
  here(shape: Shape): boolean;
};

/** the differences as lines, the heaviest first: powers, who sees what, what is gone, what else changed, what is new */
export function tell(found: Compared, { guildId, open, deletedBy, here }: Teller): Told {
  const lines: Array<[weight: number, line: string]> = [];
  const names: string[] = [];
  let closed = 0;
  const name = (id: string, shape: Shape, word = kindWord(shape)): void => void names.push(`${id} = ${oneLine(shape.name, 100)} (${word})`);

  for (const change of found.changed) {
    if (!open(change.now)) {
      closed++;
      continue;
    }
    if (change.what === "role") {
      const ref = roleRef(change.id, guildId);
      if (change.gained) lines.push([change.gained & DANGER ? 1 : 4, `${ref} gained ${words(change.gained)}`]);
      if (change.lost) lines.push([change.lost & DANGER ? 1 : 4, `${ref} lost ${words(change.lost)}`]);
      if (change.fields.length) lines.push([4, `${ref}: ${change.fields.map((field) => ROLE_LINES[field](change.now)).join(", ")}`]);
    } else if (change.what === "channel") {
      const ref = `<#${change.id}>`;
      for (const one of change.entries) {
        const bits = Object.values(entryBits(one)).reduce((sum, some) => sum | some, 0n);
        lines.push([bits & DANGER ? 1 : bits & VIEW ? 2 : 4, `${ref}, ${entryLine(one, guildId)}`]);
      }
      if (change.fields.length) lines.push([4, `${ref}: ${change.fields.map((field) => FIELD_LINES[field](change.then, change.now)).join(", ")}`]);
    } else lines.push([4, `the ${kindWord(change.now)} ${change.id} was changed`]);
    if (!here(change.now)) name(change.id, change.now);
    if (change.then.name !== change.now.name) name(change.id, change.then, `${kindWord(change.then)}, its old name`);
  }
  for (const shape of found.gone) {
    if (!open(shape)) {
      closed++;
      continue;
    }
    const who = deletedBy(shape);
    const bots = shape.what === "role" && shape.managed ? ": it belonged to a bot" : "";
    lines.push([3, `gone: the ${kindWord(shape)} ${shape.id}${who ? `, deleted for <@${who.by}> through ZARU (action #${who.action})` : bots}`]);
    name(shape.id, shape);
  }
  for (const { role, lost, got } of found.holders) lines.push([4, `${roleRef(role, guildId)}: ${[...(lost ? [`${plural(lost, "member")} lost it`] : []), ...(got ? [`${plural(got, "member")} got it`] : [])].join(", ")}`]);
  if (found.server.length) lines.push([4, `the server itself: ${found.server.map((key) => SERVER_WORDS[key]).join(", ")} changed`]);
  if (found.moved.channels) lines.push([4, "the order of the channels changed"]);
  if (found.moved.roles) lines.push([4, "the order of the roles changed"]);
  for (const shape of found.added) {
    if (!open(shape)) {
      closed++;
      continue;
    }
    const link = shape.what === "channel" ? `<#${shape.id}>` : shape.what === "role" ? `<@&${shape.id}>` : null;
    lines.push([5, `new: the ${kindWord(shape)} ${link ?? shape.id}`]);
    if (!link || !here(shape)) name(shape.id, shape);
  }
  return { lines: lines.sort(([a], [b]) => a - b).map(([, line]) => line), names, closed };
}

// ───────────────────────────────────────────────────────────── a big loss

const LOSS_MIN = 3;
const LOSS_SHARE = 0.1;

/** channels and roles that are gone and that nobody removed through ZARU, when they are many: 3 or more, and a tenth of all of them */
export function bigLoss(found: Compared, then: Backup, deletedHere: (shape: Shape) => boolean): { channels: number; roles: number } | null {
  const lost = found.gone.filter((one) => !deletedHere(one) && !(one.what === "role" && one.managed));
  const [channels, roles] = (["channel", "role"] as const).map((kind) => lost.filter((one) => one.what === kind).length) as [number, number];
  const big = (n: number, of: number): boolean => n >= LOSS_MIN && n >= of * LOSS_SHARE;
  return big(channels, then.channels.length) || big(roles, then.roles.filter((role) => !role.managed).length) ? { channels, roles } : null;
}
