// server_backups and backup (design-wave2.md §7.7): copies of the server's structure, what changed since one, and
// bringing back what is gone or was changed. A restore adds and repairs and never deletes. It always waits on a card,
// saves the server as it is first, and everything it does passes the check of the tool that does the same by hand.
import { ChannelType, type Role } from "discord.js";
import { z } from "zod";
import { plainName } from "../../../server-brain.js";
import { isDiscordPermissionError } from "../../../assistant/discord-perm.js";
import { accessDiff } from "../../access-diff.js";
import { auditReason } from "../../audit.js";
import { fetchAllMembers, runBatch, saveProgress } from "../../batch.js";
import { ToolRefusal } from "../../errors.js";
import { bindContextConfig, checkPostText, contextConfig, gateTool, requireChannelPerms } from "../../gate.js";
import { permissionKeysOf } from "../../perm-words.js";
import { stepEffect } from "../../policy.js";
import { lowerEnum, p, toolSchema } from "../../registry.js";
import { targetOf } from "../../resolve.js";
import { oneLine, quoted } from "../../sanitize.js";
import { COUNTED, allShapes, capture, roleFrom, storeBackup, unpacked, type Backup } from "../../recovery/capture.js";
import { compare, entryChanges, tell, type Compared } from "../../recovery/compare.js";
import { AI_STAYED_OUT, aiFreeAmong } from "../../recovery/repoint.js";
import { aliveAs, checkShape, linksFor, onServer, type Check, type Links, type RoleAccess } from "../../recovery/rebuild.js";
import { audienceCouldSee, channelShapeOf, couldSee, kindWord, leftOutRecord, permissionsNow, requireShapeGrantable, type ChannelShape, type RoleShape, type Shape, type ShapeKind, type Sight } from "../../recovery/shapes.js";
import { needStore, overLimit, type BackupKind, type BackupRow } from "../../recovery/store.js";
import type { AgentTool, AnyAgentTool, JsonObject, JsonValue, Prepared, TargetRef, ToolContext, ToolOutcome, UndoPlan, VelocityCharge } from "../../types.js";
import { snapshotOverwrites, type OverwriteSnapshot } from "../../undo-kit.js";
import { requireServerPerms } from "../content/shared.js";
import { overwritesDiff } from "../members/access.js";
import { createdState } from "../members/created.js";
import { MEMBER_TOOLS } from "../members/index.js";
import { MODES, areaStillHere, charge, dangerComingBack, fingerprint, inSafeOrder, isServerOwner, joinAnd, keepZaruIn, plural, roleStillHere, rowsOf, stamp, undoData, undoneRow, writeEntries } from "../members/shared.js";
import { STAFF_ONLY, blocksOf, count, found, lean, timeOf } from "../read/common.js";
import { bringBack, fromRow, giveBack, goneTarget, hasPowers, info, madeKind, membersCharge, peopleFor, refTo, requireGivable, requireUnused, roleNow, staffLines, takeAwayAgain, type Back, type MadeAgain, type People } from "./restore.js";

const MAKE_EVERY_MS = 10 * 60_000;
const NOTE_MAX = 100;
const PICTURES_PER_BACKUP = 50;
const THINGS_MAX = 200;
const PICTURES_MAX = 50;
const EDITS_MAX = 100;
const PEOPLE_MAX = 1_000;
const LINES_MAX = 60;
const LINES_CHARS = 6_000;
/** the room the names of what comes back get on the card; [Which ones?] shows all of them */
const NAMES_ROOM = 420;
/** the names of everyone who gets a role with powers; the card shows at least 8 lines of 300 characters when it fits in the second */
const STAFF_LINES_MAX = 6;
const [LINES_SHOWN, LINE_SHOWN, CARD_ROOM] = [8, 300, 3_200];
/** the Undo of the changes, in bytes; what doesn't fit can still be put back from the backup made before the restore */
const UNDO_ROOM = 36_000;
/** a restore's Undo lasts a day, and reads the backup it came from */
const KEEP_FOR_UNDO_DAYS = 2;
const OLDER_LOOKED_AT = 5;

const KIND_WORDS: Record<BackupKind, string> = { daily: "daily", manual: "on request", before_restore: "before a restore" };

const capital = (text: string): string => `${text.charAt(0).toUpperCase()}${text.slice(1)}`;
const many = (n: number, word: string): string => (word === "category" ? count(n, word, "categories") : plural(n, word));
const countsOf = (row: Pick<BackupRow, "counts">): string => joinAnd(COUNTED.flatMap(([key, one]) => (row.counts[key] ? [plural(row.counts[key], one)] : []))) || "nothing";
/** "12 channels, 1 category and 3 roles" */
function shapesInWords(shapes: ReadonlyArray<Pick<Shape, "what"> & { type?: number }>): string {
  const n = new Map<string, number>();
  for (const shape of shapes) n.set(kindWord(shape), (n.get(kindWord(shape)) ?? 0) + 1);
  return joinAnd([...n].map(([word, k]) => many(k, word)));
}
/** the same line once, with how often it was there */
function once(lines: readonly string[]): string[] {
  const n = new Map<string, number>();
  for (const line of lines) n.set(line, (n.get(line) ?? 0) + 1);
  return [...n].map(([line, times]) => (times > 1 ? `${line} (${times} times)` : line));
}

// ───────────────────────────────────────────────────────────── one backup, and the server now

type Opened = { row: BackupRow; content: Backup };

/** "" is the newest that isn't the copy a restore made of the state it replaced */
async function openBackup(ctx: ToolContext, ref: string): Promise<Opened> {
  const { backups } = needStore();
  const text = ref.trim();
  const id = /^(?:backup\s*)?#?(\d{1,10})$/i.exec(text)?.[1];
  if (text && !id) throw new ToolRefusal("invalid", "Give the number of a backup, like 41, or an empty text for the newest.");
  const rows = await backups.list(ctx.guild.id);
  const row = id ? rows.find((one) => one.id === Number(id)) : (rows.find((one) => one.kind !== "before_restore") ?? rows[0]);
  if (!row) throw new ToolRefusal("not_found", rows.length ? `There is no backup #${id}. server_backups lists them.` : "There is no backup of this server yet. I make one every day; you can also ask me for one now.");
  const stored = await backups.get(ctx.guild.id, row.id);
  if (!stored) throw new ToolRefusal("not_found", `Backup #${row.id} isn't there any more.`);
  return { row: stored.row, content: await unpacked(stored.data) };
}

type Deleted = { by: string; action: number };

/** who had ZARU delete it, by the id it had then */
export async function deletesSince(guildId: string, at: Date): Promise<ReadonlyMap<string, Deleted>> {
  const days = Math.ceil((Date.now() - at.getTime()) / 86_400_000) + 1;
  const rows = await needStore().deletes(guildId, { sinceDays: days, limit: 1_000 });
  return new Map(rows.flatMap((row) => (fromRow(row) ? [[fromRow(row)!.shape.id, { by: row.requesterId, action: row.id }] as const] : [])));
}

type Differences = { found: Compared; links: Links; deletedBy(shape: Shape): Deleted | null; /** could the asker open it */ open(shape: Shape): boolean };

/** `other`: another backup in place of the server now */
async function differences(ctx: ToolContext, { row, content }: Opened, other?: Opened): Promise<Differences> {
  const now = other?.content ?? (await capture(ctx, { newPictures: 0, signal: ctx.signal })).content;
  const [links, deleted] = await Promise.all([linksFor(ctx, allShapes(content)), deletesSince(ctx.guild.id, row.createdAt)]);
  links.now = permissionsNow(ctx);
  const deletedBy = (shape: Shape): Deleted | null => deleted.get(links.of(shape.id)) ?? deleted.get(shape.id) ?? null;
  return {
    found: compare(content, now, { of: links.of, exists: (kind, id) => !other && onServer(ctx.guild, kind, id) }),
    links,
    deletedBy,
    open: (shape) => couldSee(ctx, shape, links, deletedBy(shape)?.by),
  };
}

// ───────────────────────────────────────────────────────────── server_backups

const listInput = z.object({ action: lowerEnum(["list", "compare"] as const), backup: z.string().max(20), with: z.string().max(20) }).strict();

async function listBackups(ctx: ToolContext): Promise<ToolOutcome> {
  const rows = await needStore().backups.list(ctx.guild.id);
  const notes = rows.flatMap((row) => (row.note ? [`#${row.id} = ${oneLine(row.note, NOTE_MAX)}`] : []));
  return found({
    summary: rows.length ? `${count(rows.length, "backup")}, the newest first` : "no backup yet; ZARU makes one every day",
    data: rows.map((row) => lean({ backup: `#${row.id}`, made: timeOf(row.createdAt), kind: KIND_WORDS[row.kind], by: row.createdBy ? `<@${row.createdBy}>` : undefined, holds: countsOf(row), kept_until: timeOf(row.keepUntil) })),
    untrusted: blocksOf("other", notes),
    staffOnly: true,
  });
}

const WITHOUT: Record<Backup["without"][number], string> = { automod: "AutoMod rules weren't compared: ZARU couldn't read them", holders: "who has which role wasn't compared: it isn't in both", forgot: "someone deleted their data from this backup, so access or a role of one person that looks new may be old" };

async function compareBackup(ctx: ToolContext, { backup, with: other }: { backup: string; with: string }): Promise<ToolOutcome> {
  const then = await openBackup(ctx, backup);
  const second = other.trim() && !/^now$/i.test(other.trim()) ? await openBackup(ctx, other) : undefined;
  const { found: result, open, deletedBy, links } = await differences(ctx, then, second);
  const told = tell(result, { guildId: ctx.guild.id, open, deletedBy, here: (shape) => onServer(ctx.guild, shape.what, shape.id) });
  let room = LINES_CHARS;
  const lines = told.lines.slice(0, LINES_MAX).filter((line) => (room -= line.length + 3) > 0);
  const from = `backup #${then.row.id}`;
  const to = second ? `backup #${second.row.id}` : "the server now";
  const without = [...new Set([...then.content.without, ...(second?.content.without ?? [])])];
  // whoever can't open one of these places must not read about it; an id that isn't there any more counts as closed
  const places = [...lines.join().matchAll(/<#(\d+)>/g)].map(([, id]) => id!);
  const closed = result.gone.filter((shape) => shape.what === "channel" && open(shape) && !audienceCouldSee(ctx, shape, ctx.channel, links)).map((shape) => shape.id);
  const answer = found({
    summary: told.lines.length ? `${count(told.lines.length, "difference")} between ${from} and ${to}, the most important first` : `nothing is different between ${from} and ${to}`,
    data: lean({
      from: `#${then.row.id}, ${timeOf(then.row.createdAt)}`,
      with: second ? `#${second.row.id}, ${timeOf(second.row.createdAt)}` : "now",
      differences: lines,
      more: told.lines.length > lines.length ? `and ${told.lines.length - lines.length} more that aren't listed` : undefined,
      closed: told.closed ? `and ${told.closed} in places the asker can't open` : undefined,
      not_compared: without.length ? without.map((what) => WITHOUT[what]) : undefined,
    }),
    untrusted: blocksOf("names", told.names),
    staffOnly: true,
  });
  return { ...answer, sourceChannelIds: [...new Set([...places, ...closed])] };
}

export const serverBackups: AgentTool<z.infer<typeof listInput>, z.infer<typeof listInput>> = {
  name: "server_backups",
  group: "lookup",
  description: 'List the server\'s backups, or compare one with now ("what changed since yesterday") or with another: what is gone, changed or new.',
  inputSchema: toolSchema({
    action: p.str("Action", ["list", "compare"]),
    backup: p.str('Its number; "" is the newest'),
    with: p.str('"" is now, or a second number'),
  }),
  input: listInput,
  modes: STAFF_ONLY,
  minRank: "admin",
  askerPerms: [],
  botPerms: [],
  risk: "read",
  commands: [],
  targetRule: "none",
  status: () => "Looking at the backups",
  prepare: async (input) => ({ input, summary: `${input.action} backups`, risk: "read", targets: [] }),
  execute: ({ input }, ctx) => (input.action === "list" ? listBackups(ctx) : compareBackup(ctx, input)),
};

// ───────────────────────────────────────────────────────────── making one

const makeSchema = z.object({ action: z.literal("make"), note: z.string().nullable() }).strict();
type Make = z.infer<typeof makeSchema>;

async function prepareMake(ctx: ToolContext, note: string): Promise<Prepared<Make>> {
  requireServerPerms(ctx, ["ManageGuild"]);
  const newest = await needStore().backups.newest(ctx.guild.id, "manual");
  const age = newest ? Date.now() - newest.createdAt.getTime() : Infinity;
  if (age < MAKE_EVERY_MS) throw new ToolRefusal("limit", `The last one is ${plural(Math.max(1, Math.round(age / 60_000)), "minute")} old (#${newest!.id}). I make one every 10 minutes at most.`);
  const text = oneLine(note, NOTE_MAX);
  return {
    input: { action: "make", note: text ? checkPostText(ctx, text) : null },
    summary: "save a backup of the server now",
    risk: "low",
    targets: [{ kind: "setting", id: "server_backup", label: "server backup" }],
    effect: stepEffect({}),
  };
}

async function save(ctx: ToolContext, kind: BackupKind, newPictures: number, note: string | null = null): Promise<{ row: BackupRow; content: Backup }> {
  const captured = await capture(ctx, { newPictures, signal: ctx.signal });
  return { row: await storeBackup(ctx, captured, { kind, createdBy: ctx.member.id, note }), content: captured.content };
}

async function runMake({ note }: Make, ctx: ToolContext): Promise<ToolOutcome> {
  const { backups } = needStore();
  const before = await backups.list(ctx.guild.id);
  const { row, content } = await save(ctx, "manual", PICTURES_PER_BACKUP, note);
  const pushedOut = overLimit([row, ...before], "manual", Date.now()).map((id) => `#${id}`);
  const bare = [...content.emojis, ...content.stickers].filter((one) => !one.blob).length;
  const missing = [
    ...(bare ? [`${count(bare, "picture")} of emojis and stickers ${bare === 1 ? "isn't" : "aren't"} in it yet`] : []),
    ...(content.without.includes("holders") ? ["who has which role isn't in it"] : []),
    ...(content.without.includes("automod") ? ["AutoMod rules aren't in it: ZARU needs Manage Server to read them"] : []),
  ];
  return {
    ok: true,
    summary: `saved backup #${row.id} with ${countsOf(row)}${pushedOut.length ? `; ${joinAnd(pushedOut)} went for it, because the newest 10 are kept` : ""}${missing.length ? `. ${capital(joinAnd(missing))}` : ""}`,
    data: { backup: `#${row.id}` },
    sensitive: false,
  };
}

// ───────────────────────────────────────────────────────────── what a restore would do

const WHAT = ["missing", "changed", "both"] as const;
const kinds = z.enum(["channel", "role", "emoji", "sticker", "automod_rule"]);
const restoreSchema = z
  .object({
    action: z.literal("restore"),
    backup: z.number(),
    /** `seen`: what the card said about it; when that isn't so any more, it is left out */
    things: z.array(z.object({ kind: kinds, id: z.string(), seen: z.string() }).strict()),
    edits: z.array(z.object({ kind: z.enum(["channel", "role"]), id: z.string(), key: z.string(), seen: z.string() }).strict()),
    /** who gets which role back, by its old id. The last is what a role that is back already gave them on the card, "" for one this step makes */
    people: z.array(z.tuple([z.string(), z.array(z.string()), z.string()])),
    /** channels that go back into a category that comes back or did before: the channel, and the category's old id */
    loose: z.array(z.tuple([z.string(), z.string()])),
    /** how many names the card left out, for [Which ones?] */
    unnamed: z.number(),
  })
  .strict();
type Restore = z.infer<typeof restoreSchema>;
type Bound = Make | Restore;

type Editable = ChannelShape | RoleShape;
type ThingWish = { shape: Shape; seen?: string };
type EditWish = { shape: Editable; key: string; seen?: string };
/** one value, or a channel's permissions, that goes back: what the tool for it said, and the write itself */
type Edit = Required<EditWish> & Pick<Prepared, "effect" | "velocity" | "warnings"> & { notes: string[]; run(): Promise<UndoPlan | undefined> };
type Wishes = {
  things: readonly ThingWish[];
  edits: readonly EditWish[];
  /** roles and categories that came back earlier, maybe without their people or their channels: that restore ended early, or left some for the next */
  back: ReadonlyArray<RoleShape | ChannelShape>;
  /** the people on the card, when there is one */
  people?: ReadonlyMap<string, { ids: readonly string[]; seen: string }>;
};
type Look = {
  things: Array<Required<ThingWish>>;
  edits: Edit[];
  /** `staff`: the lines that name each of them, for a role with powers */
  people: Map<string, { name: string; ids: string[]; seen: string; staff: string[] }>;
  loose: Array<[string, string]>;
  /** roles with powers whose people the card has no room to name */
  noRoom: string[];
  /** what comes back differently */
  notes: string[];
  /** why something stays as it is → the things, by kind for those that are gone */
  left: Map<string, { shapes: Shape[]; refs: string[] }>;
  /** no longer what the card said */
  drifted: number;
  access: string[];
  gains: string[];
  grants: boolean;
  lowers: boolean;
  punishes: boolean;
  velocity: VelocityCharge[];
};

const keyOf = (shape: Pick<Shape, "what" | "id">): string => `${shape.what}:${shape.id}`;
const isPicture = (shape: Pick<Shape, "what">): boolean => shape.what === "emoji" || shape.what === "sticker";
const isCategory = (shape: Shape): boolean => shape.what === "channel" && shape.type === ChannelType.GuildCategory;
/** roles, categories, channels, AutoMod rules, then the pictures Discord may make ZARU wait for */
const RANKS = ["role", "category", "channel", "AutoMod rule", "emoji", "sticker"];
const inOrder = <T extends { shape: Shape }>(list: readonly T[]): T[] =>
  [...list].sort((a, b) => RANKS.indexOf(kindWord(a.shape)) - RANKS.indexOf(kindWord(b.shape)) || ("position" in a.shape && "position" in b.shape ? a.shape.position - b.shape.position : 0) || (a.shape.id < b.shape.id ? -1 : 1));

/** the call of the tool that puts one value back, or null when it is already as the backup has it. A channel's permissions go through accessEdit */
function editCall(ctx: ToolContext, shape: Editable, key: string, links: Links): { tool: string; input: JsonObject } | null {
  const id = links.of(shape.id);
  if (shape.what === "role") {
    const role = ctx.guild.roles.cache.get(id);
    if (!role) return null;
    if (key === "permissions") {
      const [was, is] = [BigInt(shape.permissions), role.permissions.bitfield];
      const input = { role: id === ctx.guild.id ? "everyone" : id, add: permissionKeysOf(was & ~is), remove: permissionKeysOf(is & ~was) };
      return input.add.length || input.remove.length ? { tool: "set_role_permissions", input } : null;
    }
    const hex = (color: number): string => `#${color.toString(16).padStart(6, "0")}`;
    const values: Record<string, [was: string, is: string]> = {
      name: [shape.name, role.name],
      color: [hex(shape.colors.primary), hex(role.colors.primaryColor)],
      hoist: [String(shape.hoist), String(role.hoist)],
      mentionable: [String(shape.mentionable), String(role.mentionable)],
    };
    const [was, is] = values[key]!;
    return was === is ? null : { tool: "edit_role", input: { role: id, setting: key, value: was } };
  }
  const channel = ctx.guild.channels.cache.get(id);
  if (!channel || channel.isThread()) return null;
  const kbps = (bitrate: number): string => String(Math.round(bitrate / 1000));
  const category = shape.category === null ? "none" : links.of(shape.category);
  const values: Record<string, [setting: string, was: string, is: string]> = {
    name: ["name", shape.name, channel.name],
    topic: ["topic", shape.topic ?? "", "topic" in channel ? (channel.topic ?? "") : ""],
    slowmode: ["slowmode_seconds", String(shape.slowmode), "rateLimitPerUser" in channel ? String(channel.rateLimitPerUser ?? 0) : "0"],
    userLimit: ["user_limit", String(shape.userLimit ?? 0), channel.isVoiceBased() ? String(channel.userLimit) : "0"],
    bitrate: ["bitrate_kbps", kbps(shape.bitrate ?? 64_000), channel.isVoiceBased() ? kbps(channel.bitrate) : ""],
    category: ["category", category, channel.parentId ?? "none"],
  };
  const [setting, was, is] = values[key]!;
  return was === is ? null : { tool: "edit_channel", input: { channel: id, setting, value: was } };
}

/** the ids come from the server and its backup, not from what somebody wrote: the edit tools need not have seen them this turn */
function ownIds(ctx: ToolContext): ToolContext {
  const own = { ...ctx, seenIds: null };
  const config = contextConfig(ctx);
  if (config) bindContextConfig(own, config);
  return own;
}

/** the tool that does the same by hand says whether it may be done, and what it means */
async function prepareLike(ctx: ToolContext, name: string, input: JsonObject): Promise<{ tool: AnyAgentTool; prepared: Prepared }> {
  const tool = MEMBER_TOOLS.find((one) => one.name === name)!;
  gateTool(tool, ctx, contextConfig(ctx)?.overrides ?? []);
  const parsed = tool.input.safeParse(input);
  if (!parsed.success) throw new ToolRefusal("invalid", "Discord wouldn't take the old value.");
  return { tool, prepared: await tool.prepare(parsed.data, ctx) };
}

/** its Undo, for whoever may use that tool now */
async function prepareUndoLike(ctx: ToolContext, name: string, data: JsonValue): Promise<{ tool: AnyAgentTool; prepared: Prepared }> {
  const tool = MEMBER_TOOLS.find((one) => one.name === name);
  if (!tool?.prepareUndo) throw new ToolRefusal("unsupported", "One of the changes can't be undone.");
  gateTool(tool, ctx, contextConfig(ctx)?.overrides ?? []);
  return { tool, prepared: await tool.prepareUndo(data, ctx) };
}

/** what the card said about a change: what it writes, and what it gives */
const seenOf = (writes: JsonValue, gains: string | undefined): string => `${fingerprint([JSON.stringify(writes)])}:${gains ?? ""}`;
/** the same write, that gives nothing the card didn't say */
function sameAsSeen(seen: string, now: string): boolean {
  const [[writes, gains], [writesNow, gainsNow]] = [seen, now].map((one) => one.split(":")) as [string[], string[]];
  return writes === writesNow && (!gainsNow || gainsNow === gains);
}

/** a channel's permissions as the backup has them: each entry passes the check of set_channel_access, and all are looked at as one change. `forgot`: someone deleted their data from the backup */
async function accessEdit(ctx: ToolContext, shape: ChannelShape, links: Links, forgot: boolean): Promise<Edit | null> {
  const { guild } = ctx;
  const channel = guild.channels.cache.get(links.of(shape.id));
  if (!channel || channel.isThread()) return null;
  const notes: string[] = [];
  const own: OverwriteSnapshot[] = [];
  let punishes = false;
  let refusal: ToolRefusal | null = null;
  for (const one of entryChanges(shape.overwrites, channelShapeOf(channel).overwrites, links.of, (id) => guild.roles.cache.has(id))) {
    const [allow, deny, allows, denies] = [one.then.allow, one.then.deny, one.now.allow, one.now.deny].map(BigInt) as [bigint, bigint, bigint, bigint];
    if (forgot && one.type === "member" && allow === 0n && allows !== 0n) {
      const line = `<@${one.id}> keeps what they have in <#${channel.id}>: this backup can't say whether it is new`;
      refusal ??= new ToolRefusal("unsupported", line);
      notes.push(line);
      continue;
    }
    const input = { channel: channel.id, who: one.id === guild.id ? "everyone" : one.id, allow: permissionKeysOf(allow & ~allows), deny: permissionKeysOf(deny & ~denies), reset: permissionKeysOf((allows | denies) & ~(allow | deny)) };
    try {
      const { prepared } = await prepareLike(ctx, "set_channel_access", input);
      own.push(...(prepared.input as { entries: OverwriteSnapshot[] }).entries.filter((entry) => entry.id === one.id));
      punishes ||= !!prepared.effect?.punishes;
    } catch (err) {
      if (!(err instanceof ToolRefusal)) throw err;
      refusal ??= err;
      notes.push(`the permissions of ${one.type === "member" ? `<@${one.id}>` : one.id === guild.id ? "@everyone" : `<@&${one.id}>`} in <#${channel.id}> stay as they are: ${err.reason}`);
    }
  }
  if (!own.length) {
    if (refusal) throw refusal;
    return null;
  }
  const entries = inSafeOrder(ctx, channel, [...own, ...keepZaruIn(ctx, channel, own)]);
  const diff = await overwritesDiff(ctx, channel, own);
  const danger = dangerComingBack(ctx, channel, own).length > 0;
  return {
    shape,
    key: "permissions",
    seen: seenOf(entries as unknown as JsonValue, diff.gains),
    notes,
    effect: stepEffect({ grants: diff.grants || danger, lowers: diff.lowers, punishes, access: diff.lines, gains: diff.gains }),
    velocity: [...(danger ? [charge("grant")] : []), ...(punishes ? [charge("punish")] : [])],
    async run() {
      const before = snapshotOverwrites(channel, entries.map((entry) => entry.id));
      await writeEntries(ctx, channel, entries, auditReason(ctx.auditReason, "as in a backup"));
      return { tool: "set_channel_access", data: { channel: channel.id, before, after: entries, mode: "access" } as unknown as JsonValue, summary: "", fidelity: "full" };
    },
  };
}

async function checkEdit(ctx: ToolContext, { shape, key }: EditWish, links: Links, { without }: Backup): Promise<Edit | null> {
  if (shape.what === "channel" && key === "permissions") return accessEdit(ctx, shape, links, without.includes("forgot"));
  const call = editCall(ctx, shape, key, links);
  if (!call) return null;
  const { tool, prepared } = await prepareLike(ctx, call.tool, call.input);
  return {
    shape,
    key,
    seen: seenOf(prepared.input, prepared.effect?.gains),
    notes: [],
    ...prepared,
    async run() {
      const outcome = await tool.execute(prepared, ctx);
      if (!outcome.ok) throw new ToolRefusal("unsupported", outcome.summary);
      return outcome.undo;
    },
  };
}

/** what a role that is on the server may do in single channels */
const accessOf = (role: Role): RoleAccess[] =>
  [...role.guild.channels.cache.values()].flatMap((channel) => {
    const allow = channel.isThread() ? undefined : channel.permissionOverwrites.cache.get(role.id)?.allow.bitfield;
    return allow ? [{ channel: channel.id, allow: allow.toString(), deny: "0" }] : [];
  });
const permissionsOf = (role: Role): string => role.permissions.bitfield.toString();

/** what of these can be done now, checked one by one like by hand */
async function lookAt(ctx: ToolContext, { things, edits, back, people }: Wishes, { row, content: recorded }: Opened): Promise<Look> {
  requireServerPerms(ctx, ["ManageChannels", "ManageRoles"]);
  const { guild } = ctx;
  const out: Look = { things: [], edits: [], people: new Map(), loose: [], noRoom: [], notes: [], left: new Map(), drifted: 0, access: [], gains: [], grants: false, lowers: false, punishes: false, velocity: [] };
  const coming = new Map<string, bigint>();
  const links = await linksFor(ctx, allShapes(recorded), { since: row.createdAt, coming });
  links.now = permissionsNow(ctx);
  const own = ownIds(ctx);
  const leave = (err: unknown, shape: Shape, ref?: string): void => {
    if (!(err instanceof ToolRefusal)) throw err;
    const { shapes, refs } = out.left.get(err.reason) ?? { shapes: [], refs: [] };
    out.left.set(err.reason, ref ? { shapes, refs: [...refs, ref] } : { shapes: [...shapes, shape], refs });
  };
  const add = (check: Pick<Check, "access" | "grants" | "lowers">, gains: readonly string[]): void => {
    out.access.push(...check.access);
    out.gains.push(...gains);
    out.grants ||= check.grants;
    out.lowers ||= check.lowers;
  };
  const made = { channel: 0, role: 0, grant: 0 };
  const waiting: Array<{ shape: RoleShape; who: People; seen: string; staff: boolean; channels: readonly RoleAccess[] }> = [];

  for (const { shape, seen } of inOrder(things)) {
    try {
      if (shape.what === "role" && shape.managed) throw new ToolRefusal("unsupported", "it belonged to a bot, and comes back when you invite that bot again");
      if (await aliveAs(ctx, shape, links)) continue;
      const oldIds = shape.what === "role" ? await needStore().forwards.chain(ctx.guild.id, links.of(shape.id)) : [];
      if (shape.what === "role") requireShapeGrantable(ctx, shape, oldIds);
      const check = await checkShape(ctx, shape, links, "in a channel that comes back", shape.what === "channel" ? made.channel : made.role);
      const is = fingerprint([keyOf(shape), ...check.opens, ...check.access]);
      if (seen !== undefined && seen !== is) {
        out.drifted++;
        continue;
      }
      add({ ...check, access: check.access.map((line) => line.replace(/^people with it /, "people with a role that comes back ")) }, check.opens);
      out.notes.push(...check.notes);
      let powers = check.grants;
      if (shape.what === "role") {
        const { channels = [] } = check;
        const staff = hasPowers(ctx, shape, oldIds, channels);
        waiting.push({ shape, who: await peopleFor(ctx, shape, oldIds, staff, people && (people.get(shape.id)?.ids ?? [])), seen: "", staff, channels });
        powers ||= staff;
      }
      if (shape.what === "channel" || shape.what === "role") made[shape.what]++;
      if (powers) made.grant++;
      out.grants ||= powers;
      if (shape.what === "role") coming.set(shape.id, BigInt(shape.permissions));
      else if (shape.what === "channel") coming.set(shape.id, 0n);
      out.things.push({ shape, seen: is });
    } catch (err) {
      leave(err, shape);
    }
  }

  const roles = back.filter((shape): shape is RoleShape => shape.what === "role" && shape.holders.length > 0);
  for (const then of roles) {
    const role = guild.roles.cache.get(links.of(then.id));
    if (!role) continue;
    try {
      await fetchAllMembers(guild);
      const holders = then.holders.filter((id) => guild.members.cache.get(id)?.roles.cache.has(role.id) === false);
      if (!holders.length) continue;
      // it counts as what it is now, not as what it was
      const shape = { ...then, permissions: permissionsOf(role), overwrites: [], holders, holderCount: holders.length };
      const channels = accessOf(role);
      const seen = fingerprint([shape.permissions, ...channels.map((one) => `${one.channel}:${one.allow}`)]);
      const card = people?.get(shape.id);
      if (card && card.seen !== seen) {
        out.drifted++;
        continue;
      }
      const oldIds = await needStore().forwards.chain(guild.id, role.id);
      const staff = hasPowers(ctx, shape, oldIds, channels);
      if (staff && !isServerOwner(ctx)) throw new ToolRefusal("owner", "only the server owner can hand it back to its people");
      const who = await peopleFor(ctx, shape, oldIds, staff, card?.ids);
      const members = who.ids.flatMap((id) => guild.members.cache.get(id) ?? []);
      if (!members.length) continue;
      requireGivable(ctx, role, members, staff);
      // whoever has the fewest roles gains the most from it
      const sample = members.reduce((a, b) => (b.roles.cache.size < a.roles.cache.size ? b : a));
      const diff = accessDiff(guild, { kind: "member_roles", memberId: sample.id, add: [role.id], remove: [] }, rowsOf(ctx));
      add({ access: diff.lines.map((line) => line.replaceAll(`<@${sample.id}>`, `people who get <@&${role.id}> back`)), grants: diff.grants || staff, lowers: diff.lowers }, [`${role.id}:${seen}`]);
      if (diff.grants || staff) made.grant++;
      waiting.push({ shape, who, seen, staff, channels });
    } catch (err) {
      leave(err, then, `<@&${role.id}>`);
    }
  }

  // the small ones first, so that one big role doesn't take the room of all others
  let room = PEOPLE_MAX;
  let staffRoom = STAFF_LINES_MAX;
  for (const { shape, who, seen, staff, channels } of waiting.sort((a, b) => a.who.ids.length - b.who.ids.length)) {
    const name = quoted(shape.name, 40);
    out.notes.push(...who.notes.map((note) => `${name}: ${note}`));
    const ids = who.ids.slice(0, room);
    const named = staff ? staffLines(shape, channels, ids) : [];
    if (named.length > staffRoom) {
      out.noRoom.push(name);
      continue;
    }
    [room, staffRoom] = [room - ids.length, staffRoom - named.length];
    if (ids.length) out.people.set(shape.id, { name, ids, seen, staff: named });
    const all = who.ids.length + who.more;
    if (ids.length < all) out.notes.push(`${name}: ${ids.length} of ${all} people get it back now; ask again for the rest`);
  }

  // channels that lost their category stand in none; one that has been put into another since stays there
  for (const shape of [...out.things.map((one) => one.shape), ...back]) {
    if (!isCategory(shape)) continue;
    for (const child of recorded.channels.filter((one) => one.category === shape.id)) {
      const channel = guild.channels.cache.get(links.of(child.id));
      if (!channel || channel.isThread() || channel.parent) continue;
      if (await requireChannelPerms(ctx, channel, ["ManageChannels"]).then(() => true, () => false)) out.loose.push([channel.id, shape.id]);
    }
  }

  const charges: VelocityCharge[] = [];
  for (const wish of edits) {
    try {
      const edit = await checkEdit(own, wish, links, recorded);
      if (!edit) continue;
      if (wish.seen !== undefined && !sameAsSeen(wish.seen, edit.seen)) {
        out.drifted++;
        continue;
      }
      const { effect, velocity, warnings } = edit;
      add({ access: effect?.access ?? [], grants: !!effect?.grants, lowers: !!effect?.lowers }, effect?.gains ? [effect.gains] : []);
      out.punishes ||= !!effect?.punishes;
      out.notes.push(...edit.notes, ...(warnings ?? []).map((line) => line.replace(/^ℹ️ /, "")));
      charges.push(...(velocity ?? []));
      out.edits.push(edit);
    } catch (err) {
      leave(err, wish.shape, editRef(ctx, wish, links));
    }
  }
  out.velocity = [...(["channel", "role", "grant"] as const).flatMap((kind) => (made[kind] ? [{ kind, established: made[kind], fresh: 0 }] : [])), ...charges];
  return out;
}

const isEmpty = (look: Look): boolean => !look.things.length && !look.edits.length && !look.people.size && !look.loose.length;

// ───────────────────────────────────────────────────────────── the card

/** names where everyone who reads this channel could have seen the thing, and a number for the rest */
function namesLine(ctx: ToolContext, shapes: readonly Shape[], links: Links): { line: string; unnamed: number } {
  const sight: Sight = { of: links.of, now: permissionsNow(ctx) };
  const groups = new Map<string, { names: string[]; more: number; closed: number }>();
  let room = NAMES_ROOM;
  for (const shape of shapes) {
    const word = kindWord(shape);
    const group = groups.get(word) ?? { names: [], more: 0, closed: 0 };
    groups.set(word, group);
    const name = quoted(shape.name, 40);
    if (!audienceCouldSee(ctx, shape, ctx.channel, sight)) group.closed++;
    else if ((room -= name.length + 2) > 0) group.names.push(name);
    else group.more++;
  }
  const parts = [...groups].map(([word, { names, more, closed }]) => {
    const all = names.length + more + closed;
    if (all === 1 && names.length) return `the ${word} ${names[0]}`;
    const rest = [...(more ? [`${more} more`] : []), ...(closed ? [`${closed} not everyone here can see`] : [])];
    return names.length || closed ? `${many(all, word)} (${joinAnd([...names, ...rest])})` : many(all, word);
  });
  return { line: `Comes back: ${parts.join("; ")}`, unnamed: [...groups.values()].reduce((sum, group) => sum + group.more + group.closed, 0) };
}

const KEY_WORDS: Record<string, string> = { color: "colour", userLimit: "user limit", hoist: "place in the member list", mentionable: "who can mention it" };

const editRef = (ctx: ToolContext, { shape, key }: EditWish, links: Links): string => `${thingRef(ctx, shape, links)} (${KEY_WORDS[key] ?? key})`;
function thingRef(ctx: ToolContext, shape: Editable, links: Links): string {
  const id = links.of(shape.id);
  return shape.what === "channel" ? `<#${id}>` : id === ctx.guild.id ? "@everyone" : `<@&${id}>`;
}

/** "<#1> (name, permissions), <@&2> (colour)" */
function editsLine(ctx: ToolContext, edits: readonly EditWish[], links: Links): string {
  const things = new Map<string, string[]>();
  for (const { shape, key } of edits) things.set(thingRef(ctx, shape, links), [...(things.get(thingRef(ctx, shape, links)) ?? []), KEY_WORDS[key] ?? key]);
  const all = [...things].map(([ref, keys]) => `${ref} (${keys.join(", ")})`);
  return `Goes back to how it was: ${mentioned(all)}`;
}

const mentioned = (refs: readonly string[]): string => (refs.length > 12 ? `${refs.slice(0, 12).join(", ")} and ${refs.length - 12} more` : joinAnd(refs));
const NOTES_SHOWN = 3;
const shortList = (lines: readonly string[], what: string): string[] => (lines.length > NOTES_SHOWN + 1 ? [...lines.slice(0, NOTES_SHOWN), `and ${lines.length - NOTES_SHOWN} more ${what}`] : [...lines]);

const leftLines = (left: Look["left"]): string[] => [...left].map(([reason, { shapes, refs }]) => `Left out: ${joinAnd([...(shapes.length ? [shapesInWords(shapes)] : []), ...refs.slice(0, 5), ...(refs.length > 5 ? [`${refs.length - 5} more`] : [])])}, because: ${reason}`);

/** how a restore names what it does, everywhere: counts, and where it comes from */
function inShort(look: Look, row: BackupRow): string {
  const parts = [
    ...(look.things.length ? [`bring back ${shapesInWords(look.things.map((one) => one.shape))}`] : []),
    ...(look.edits.length ? [`put back ${plural(look.edits.length, "change")}`] : []),
  ];
  // nothing is made or changed: it is only the rest of an earlier restore
  if (!parts.length && look.people.size) parts.push(`give ${plural(peopleOf(look).length, "member")} their roles back`);
  if (!parts.length) parts.push(`put ${plural(look.loose.length, "channel")} back into their category`);
  return `${joinAnd(parts)} from backup #${row.id} (${stamp(row.createdAt)})`;
}

/** everyone who gets a role; first those who get one with powers */
const peopleOf = (look: Look): string[] => [...new Set([...look.people.values()].sort((a, b) => Number(!a.staff.length) - Number(!b.staff.length)).flatMap((one) => one.ids))];

function boundOf(look: Look, row: BackupRow, unnamed: number): Restore {
  return {
    action: "restore",
    backup: row.id,
    things: look.things.map(({ shape, seen }) => ({ kind: shape.what, id: shape.id, seen })),
    edits: look.edits.map(({ shape, key, seen }) => ({ kind: shape.what, id: shape.id, key, seen })),
    people: [...look.people].map(([role, { ids, seen }]) => [role, ids, seen]),
    loose: look.loose,
    unnamed,
  };
}

function step(ctx: ToolContext, look: Look, row: BackupRow, links: Links, extra: readonly string[], aiFree = 0): Prepared<Restore> {
  const people = peopleOf(look);
  const members = people.flatMap((id) => ctx.guild.members.cache.get(id) ?? []);
  const { line, unnamed } = look.things.length ? namesLine(ctx, look.things.map((one) => one.shape), links) : { line: "", unnamed: 0 };
  const targets: TargetRef[] = [...look.things.map((one) => goneTarget(one.shape)), ...members.map(targetOf)];
  const touched = Math.max(1, look.things.length + look.edits.length, look.loose.length, people.length);
  return {
    input: boundOf(look, row, unnamed),
    summary: inShort(look, row),
    risk: "confirm",
    targets,
    // the card counts people with it; how many things there are is in the summary
    ...(people.length > 1 ? { count: people.length } : {}),
    warnings: [
      ...(line ? [line] : []),
      ...[...look.people.values()].flatMap((one) => one.staff),
      ...(look.noRoom.length ? [`There is no room here to name everyone who gets ${joinAnd(look.noRoom.slice(0, 4))}${look.noRoom.length > 4 ? ` and ${look.noRoom.length - 4} more` : ""} back, so nobody does yet; ask again for that`] : []),
      // before what a full card counts only
      ...(aiFree ? [`ZARU's AI stayed out of ${aiFree} of these; it may read there until ${aiFree === 1 ? "it is" : "they are"} added again in \`/ai channels\``] : []),
      ...(look.edits.length ? [editsLine(ctx, look.edits, links)] : []),
      ...(people.length ? [`${plural(people.length, "member")} ${people.length === 1 ? "gets" : "get"} ${look.people.size === 1 ? "a role" : "roles"} back: who had ${look.people.size === 1 ? "it" : "them"} on ${stamp(row.createdAt)}`] : []),
      ...(look.loose.length ? [`${plural(look.loose.length, "channel")} without a category ${look.loose.length === 1 ? "goes back into the one it was" : "go back into the one they were"} in`] : []),
      ...shortList(leftLines(look.left), "reasons why something is left out"),
      ...shortList(once(look.notes), "small differences"),
      ...extra,
      "Nothing newer is deleted, and I save a backup of now first",
    ].map(info),
    effect: stepEffect({ restores: !look.lowers, grants: look.grants, lowers: look.lowers, punishes: look.punishes, fanout: touched, access: once(look.access), gains: fingerprint(look.gains) }),
    velocity: [...look.velocity, ...membersCharge(members)],
  };
}

/** as long as a card can have it with every line that names someone (ui/cards.ts, the second of its sizes) */
function fitsCard({ summary, warnings = [], effect }: Prepared): boolean {
  const size = (lines: readonly string[]): number => lines.slice(0, LINES_SHOWN).reduce((sum, line) => sum + Math.min(line.length, LINE_SHOWN) + 6, 0);
  // one more line: the first ten people
  return summary.length + LINE_SHOWN + size(warnings) + size(effect?.access ?? []) < CARD_ROOM;
}

/** a role with powers comes back without its people when the card can't name each of them */
function withoutStaff(look: Look): Look {
  const all = [...look.people];
  return { ...look, people: new Map(all.filter(([, one]) => !one.staff.length)), noRoom: [...look.noRoom, ...all.flatMap(([, one]) => (one.staff.length ? [one.name] : []))] };
}

/** what a backup that doesn't say who had which role means for the roles in it, and the next older one that does */
async function withoutPeople(ctx: ToolContext, { row, content }: Opened, shapes: readonly Shape[]): Promise<string[]> {
  if (!content.without.includes("holders") || !shapes.some((shape) => shape.what === "role")) return [];
  const { backups } = needStore();
  const start = `backup #${row.id} doesn't say who had which role, so nobody gets one back`;
  for (const { id } of (await backups.list(ctx.guild.id)).filter((one) => one.id < row.id).slice(0, OLDER_LOOKED_AT)) {
    const older = await backups.get(ctx.guild.id, id);
    const has = older && (await unpacked(older.data).catch(() => null));
    if (has && !has.without.includes("holders")) return [`${start}. Backup #${id} does: restore from that one after this`];
  }
  return [start];
}

/** the asker's words fit a thing: its old id or a mention of what stands for it, its name then or now */
function wantedBy(only: readonly string[]): { fits(shape: Shape, live?: { id: string; name: string }): boolean; missed(): string[] } {
  const words = only.map((raw) => raw.trim()).filter(Boolean);
  const hit = new Set<string>();
  return {
    fits(shape, live) {
      if (!words.length) return true;
      const mine = words.filter((raw) => {
        const id = /^<(?:#|@&|a?:\w+:)(\d{17,20})>$/.exec(raw)?.[1] ?? raw;
        const name = plainName(raw.replace(/^[#@:]+|:+$/g, ""));
        return [shape, live].some((one) => one && (one.id === id || one.name === raw || (!!name && plainName(one.name) === name)));
      });
      for (const word of mine) hit.add(word);
      return mine.length > 0;
    },
    missed: () => words.filter((word) => !hit.has(word)),
  };
}

async function prepareRestore(ctx: ToolContext, input: { backup: string; what: (typeof WHAT)[number]; only: string[] }): Promise<Prepared<Restore>> {
  requireServerPerms(ctx, ["ManageChannels", "ManageRoles"]);
  const opened = await openBackup(ctx, input.backup);
  const { row, content } = opened;
  const { guild } = ctx;
  const { found: result, links, deletedBy, open } = await differences(ctx, opened);
  const wanted = wantedBy(input.only);
  const named = input.only.some((word) => word.trim());
  let closed = 0;
  let deletedHere = 0;
  const gone: ThingWish[] = [];
  for (const one of input.what === "changed" ? [] : result.gone) {
    if (!wanted.fits(one)) continue;
    if (!open(one)) closed++;
    // those were wanted: they stay gone unless somebody names them
    else if (!named && deletedBy(one)) deletedHere++;
    else gone.push({ shape: one.what === "role" ? roleFrom(content, one) : one });
  }
  const cameBack = (one: Shape, live: { id: string; name: string } | undefined): boolean => !!live && live.id !== one.id && wanted.fits(one, live);
  const back = [
    ...(input.what === "changed" ? [] : content.roles.filter((one) => cameBack(one, guild.roles.cache.get(links.of(one.id)))).map((one) => roleFrom(content, one))),
    // among the changes a channel without its category is one of them
    ...(input.what === "missing" ? content.channels.filter((one) => isCategory(one) && open(one) && cameBack(one, guild.channels.cache.get(links.of(one.id)))) : []),
  ];
  const edits: EditWish[] = [];
  const shown = new Set<string>();
  for (const change of input.what === "missing" ? [] : result.changed) {
    if (!wanted.fits(change.then, change.now)) continue;
    if (!open(change.now)) {
      closed++;
      continue;
    }
    if (change.what !== "role" && change.what !== "channel") {
      shown.add(`changed ${change.what === "automod_rule" ? "AutoMod rules" : `${change.what}s`}`);
      continue;
    }
    const { then, id } = change;
    for (const key of change.fields) {
      if (key === "nsfw" || key === "forum") shown.add(`the ${key === "nsfw" ? "age restriction" : "tags"} of <#${id}>`);
      else edits.push({ shape: then, key });
    }
    if (change.what === "role" ? change.gained | change.lost : change.entries.length) edits.push({ shape: then, key: "permissions" });
  }
  // what is given before what is taken away: @everyone comes after the other roles, and the channels after all roles
  const turn = ({ shape }: EditWish): number => (shape.what === "channel" ? 2 : shape.id === ctx.guild.id ? 1 : 0);
  edits.sort((a, b) => turn(a) - turn(b));
  const missed = wanted.missed();
  if (missed.length) throw new ToolRefusal("not_found", `Nothing that is ${input.what === "both" ? "gone or changed" : input.what === "missing" ? "gone" : "changed"} since backup #${row.id} fits ${joinAnd(missed.slice(0, 3).map((word) => quoted(word, 60)))}.`);
  if (input.what !== "missing" && !named) {
    if (result.server.length) shown.add("the server's own settings");
    if (result.moved.channels || result.moved.roles) shown.add("the order of channels and roles");
  }

  const pictures = inOrder(gone.filter((one) => isPicture(one.shape)));
  const all = [...inOrder(gone.filter((one) => !isPicture(one.shape))), ...pictures.slice(0, PICTURES_MAX)].slice(0, THINGS_MAX);
  const look = await lookAt(ctx, { things: all, edits: edits.slice(0, EDITS_MAX), back }, opened);
  const waiting = gone.length - all.length + Math.max(0, edits.length - EDITS_MAX);
  const aiFree = await aiFreeAmong(ctx, look.things.map((one) => one.shape), links);
  const extra = [
    ...(await withoutPeople(ctx, opened, look.things.map((one) => one.shape))),
    ...(waiting ? [`that is the first ${look.things.length + look.edits.length} of ${look.things.length + look.edits.length + waiting}; ask again for the rest`] : []),
    ...(shown.size ? [`only shown when you compare, not put back: ${joinAnd([...shown].slice(0, 5))}`] : []),
    ...(deletedHere ? [`${plural(deletedHere, "thing")} someone had ZARU delete ${deletedHere === 1 ? "stays" : "stay"} gone; name one to bring it back`] : []),
    ...(closed ? [`${plural(closed, "difference")} in places you can't open ${closed === 1 ? "is" : "are"} left out`] : []),
  ];
  if (isEmpty(look)) {
    const nothing = `There is nothing to put back from backup #${row.id}`;
    const why = [...leftLines(look.left).slice(0, 3), ...extra];
    // the newest may have been made after the loss: only a big loss keeps a copy for longer than an Undo needs it
    const kept = input.backup.trim() ? undefined : (await needStore().backups.list(guild.id)).find((one) => one.id < row.id && (one.keepUntil?.getTime() ?? 0) > Date.now() + KEEP_FOR_UNDO_DAYS * 86_400_000);
    const older = kept ? ` I keep #${kept.id} of ${stamp(kept.createdAt)} for longer, because a lot was gone after it: ask for that one by its number.` : "";
    throw new ToolRefusal(look.left.size ? "unsupported" : "not_found", `${nothing}: ${why.length ? why.map((line) => line.replace(/\.$/, "")).join("; ") : input.what === "changed" ? "nothing is changed" : input.what === "missing" ? "nothing is gone" : "nothing is gone or changed"}.${older}`);
  }
  const made = step(ctx, look, row, links, extra, aiFree);
  return fitsCard(made) || ![...look.people.values()].some((one) => one.staff.length) ? made : step(ctx, withoutStaff(look), row, links, extra, aiFree);
}

/** the wishes a card stands for, from the backup it came from */
function wishesOf(bound: Restore, content: Backup): Required<Wishes> & { things: Array<Required<ThingWish>>; edits: Array<Required<EditWish>>; shapes: Map<string, Shape> } {
  const shapes = new Map(allShapes(content).map((shape) => [keyOf(shape), shape]));
  const of = (kind: ShapeKind, id: string): Shape => {
    const shape = shapes.get(`${kind}:${id}`);
    if (!shape) throw new ToolRefusal("drift", "That isn't in the backup any more.");
    return shape;
  };
  const comes = new Set(bound.things.map((one) => one.id));
  const back = [...bound.people.map(([id]) => `role:${id}`), ...new Set(bound.loose.map(([, id]) => `channel:${id}`))].flatMap((key) => (shapes.has(key) && !comes.has(shapes.get(key)!.id) ? [shapes.get(key) as Editable] : []));
  return {
    things: bound.things.map((one) => ({ shape: of(one.kind, one.id), seen: one.seen })),
    edits: bound.edits.map((one) => ({ shape: of(one.kind, one.id) as Editable, key: one.key, seen: one.seen })),
    back,
    people: new Map(bound.people.map(([id, ids, seen]) => [id, { ids, seen }])),
    shapes,
  };
}

/** the same card again: it may do less than it said, never more, and nothing in another way */
async function recheckRestore(ctx: ToolContext, stored: Prepared<Bound>): Promise<Prepared<Restore>> {
  const bound = undoData(restoreSchema, stored.input);
  const opened = await openBackup(ctx, String(bound.backup));
  const { row, content } = opened;
  const wishes = wishesOf(bound, content);
  const { things, edits } = wishes;
  const look = await lookAt(ctx, wishes, opened);
  if (isEmpty(look)) throw new ToolRefusal("drift", "Everything on this card is back by now, or isn't the way the card said. Ask again to see what is left.");
  const links = await linksFor(ctx, [...things, ...edits].map((one) => one.shape));
  const left = look.drifted ? [`${plural(look.drifted, "thing")} changed since the card and ${look.drifted === 1 ? "is" : "are"} left out; ask again for ${look.drifted === 1 ? "it" : "them"}`] : [];
  const fresh = step(ctx, look, row, links, left);
  const loose = new Set(bound.loose.map(([id]) => id));
  return {
    ...fresh,
    input: { ...fresh.input, loose: fresh.input.loose.filter(([id]) => loose.has(id)) },
    // each part is as the card had it, so together they give no more than its lines say
    effect: { ...fresh.effect!, access: [...(stored.effect?.access ?? [])], gains: stored.effect?.gains ?? "" },
  };
}

/** what the card counted instead of naming, for [Which ones?]: only what this person could open */
export async function restoredShapes(ctx: ToolContext, input: JsonValue): Promise<Shape[]> {
  const bound = undoData(restoreSchema, input);
  const { row, content } = await openBackup(ctx, String(bound.backup));
  const shapes = wishesOf(bound, content).things.map((one) => one.shape);
  const [{ of }, deleted] = await Promise.all([linksFor(ctx, shapes), deletesSince(ctx.guild.id, row.createdAt)]);
  const sight: Sight = { of, now: permissionsNow(ctx) };
  return shapes.filter((shape) => couldSee(ctx, shape, sight, deleted.get(shape.id)?.by));
}

// ───────────────────────────────────────────────────────────── the restore itself

/** what it made, as it was then: the Undo takes it away only while it is still like that */
type MadeRow = [kind: ShapeKind, old: string, id: string, as: string];
type RestoreUndo = { backup: number; made: MadeRow[]; into: string[]; /** `gains`: what the Undo's card said it gives */ changes: Array<{ tool: string; data: JsonValue; gains?: string }> };
const asHash = (as: JsonValue): string => fingerprint([JSON.stringify(as)]);

/** a refusal nothing after it can get past: a full server, or Discord making ZARU wait; without a permission nothing goes on */
const ENDS_KIND = new Set(["limit"]);
const ENDS_ALL = new Set(["bot_permission"]);

async function runRestore(bound: Restore, ctx: ToolContext): Promise<ToolOutcome> {
  const { guild } = ctx;
  const opened = await openBackup(ctx, String(bound.backup));
  const { row, content } = opened;
  const { things, edits, shapes } = wishesOf(bound, content);
  const before = await save(ctx, "before_restore", 0).catch((err: unknown) => {
    ctx.log.error({ err }, "no backup before a restore, so it doesn't run");
    throw new ToolRefusal("unsupported", "I couldn't save a backup of the server as it is now, so I changed nothing. Try again in a few minutes.");
  });
  await needStore().backups.pin(guild.id, row.id, KEEP_FOR_UNDO_DAYS).catch((err: unknown) => ctx.log.warn({ err }, "could not keep the backup of a restore for its Undo"));

  const coming = new Map(things.flatMap(({ shape }) => (shape.what === "role" ? [[shape.id, BigInt(shape.permissions)] as const] : shape.what === "channel" ? [[shape.id, 0n] as const] : [])));
  const links = await linksFor(ctx, allShapes(content), { since: row.createdAt, coming });
  const total = things.length + edits.length;
  const made: Array<Back & { shape: Shape }> = [];
  const changed: Array<UndoPlan | undefined> = [];
  const notes = (await withoutPeople(ctx, opened, things.map((one) => one.shape))).map(info);
  /** what somebody has to set again; it never drowns among the small differences */
  const todo: string[] = [];
  let into: string[] = [];
  const given = new Set<string>();
  /** roles that were there already and went to people: their Undo takes them away again */
  const handedOut: UndoPlan[] = [];
  let error: string | null = null;
  let over = false;
  /** how much is left to do */
  let open = 0;

  /** one kind of thing after the other, 300 ms apart */
  const each = async <T>(list: readonly T[], work: (one: T) => Promise<void>): Promise<void> => {
    if (over) open += list.length;
    if (over || !list.length) return;
    const end = new AbortController();
    const result = await runBatch(
      list,
      async (one) => {
        try {
          await work(one);
          if (over) end.abort();
          return "done";
        } catch (err) {
          if (isDiscordPermissionError(err) || (err instanceof ToolRefusal && ENDS_ALL.has(err.code))) over = true;
          if (over || (err instanceof ToolRefusal && ENDS_KIND.has(err.code))) end.abort();
          throw err;
        }
      },
      {
        idOf: () => "",
        signal: AbortSignal.any([ctx.signal, end.signal]),
        onProgress: () => {
          ctx.progress(`Put back ${made.length + changed.length} of ${total}`);
          void saveProgress(ctx, made.map((one) => one.undo.id));
        },
      },
    );
    error ??= result.firstError;
    open += result.failed + result.skipped;
    over ||= ctx.signal.aborted;
  };
  const make = async ({ shape }: ThingWish): Promise<void> => {
    if (await aliveAs(ctx, shape, links)) return;
    try {
      const back = await bringBack(ctx, shape, links, []);
      made.push({ shape, ...back });
      const named = (note: string): string => note.replace(/^ℹ️ /, `ℹ️ ${back.ref}: `);
      todo.push(...back.todo.map(named));
      notes.push(...back.notes.map(named));
      // the next restore knows only what was noted down, so nothing more is made
      over ||= !back.stored;
    } catch (err) {
      // what comes after it does without it
      coming.delete(shape.id);
      throw err;
    }
  };
  const kind = (test: (shape: Shape) => boolean) => things.filter((one) => test(one.shape));

  await each(kind((shape) => shape.what === "role"), make);
  await each(kind(isCategory), make);
  await each(kind((shape) => shape.what === "channel" && !isCategory(shape)), make);
  const own = ownIds(ctx);
  await each(edits, async (wish) => {
    const edit = await checkEdit(own, wish, links, content);
    if (!edit) return;
    if (!sameAsSeen(wish.seen, edit.seen)) throw new ToolRefusal("drift", "Something would give more access than the card showed, or changed while I was at it, so I left it.");
    changed.push(await edit.run());
  });
  const backIn = bound.loose.filter(([, category]) => guild.channels.cache.has(links.of(category)));
  await each(backIn, async ([id, category]) => {
    const channel = guild.channels.cache.get(id);
    if (!channel || channel.isThread() || channel.parent || !("setParent" in channel)) return;
    await requireChannelPerms(ctx, channel, ["ManageChannels"]);
    await channel.setParent(links.of(category), { lockPermissions: false, reason: auditReason(ctx.auditReason, "back in its category") });
    into = [...into, id];
  });
  await each(kind((shape) => shape.what === "automod_rule"), make);
  for (const [old, ids] of bound.people) {
    const role = guild.roles.cache.get(links.of(old));
    const shape = shapes.get(`role:${old}`) as RoleShape | undefined;
    if (!role || !shape) continue;
    if (over) {
      open++;
      continue;
    }
    const fresh = made.find((one) => one.shape.id === old);
    const powers = fresh?.powers ?? hasPowers(ctx, { ...shape, permissions: permissionsOf(role) }, await needStore().forwards.chain(guild.id, role.id), accessOf(role));
    const { done, notes: more } = await giveBack(ctx, role, shape, ids, powers);
    for (const id of done) given.add(id);
    notes.push(...more.map((note) => info(`<@&${role.id}>: ${note}`)));
    if (!fresh && done.length) handedOut.push({ tool: "mass_role", data: { role: role.id, action: "add", ids: done }, summary: "", fidelity: "full" });
    if (ctx.signal.aborted) {
      over = true;
      if (done.length < ids.length) open++;
    }
  }
  await each(kind(isPicture), make);

  const stored = made.every((one) => one.stored);
  const why = ctx.signal.aborted ? "Stopped." : error ? `${capital(error).replace(/\.$/, "")}.` : "";
  if (!made.length && !changed.length && !into.length && !given.size) return { ok: false, summary: `nothing was brought back. ${why || "It is all there already."}`, sensitive: false };
  const parts = [
    ...(made.length ? [`brought back ${made.length < things.length ? `${made.length} of ${things.length}: ` : ""}${shapesInWords(made.map((one) => one.shape))}`] : []),
    ...(changed.length ? [`put ${changed.length < edits.length ? `${changed.length} of ` : ""}${plural(edits.length, "change")} back`] : []),
    ...(into.length ? [`put ${plural(into.length, "channel")} back into ${into.length === 1 ? "its" : "their"} category`] : []),
    ...(given.size ? [`gave ${plural(given.size, "member")} ${given.size === 1 ? "a role" : "their roles"} back`] : []),
  ];
  const small = once(notes);
  // where the AI may read now comes before everything else
  const again = [true, false].flatMap((first) => todo.filter((line) => line.includes(AI_STAYED_OUT) === first));
  const lines = [...again, ...small];
  const refs = made.map((one) => refTo(one.shape.what, one.undo.id, ctx));
  return {
    ok: true,
    summary: `${joinAnd(parts)} from backup #${row.id}${open || !stored ? `. ${why} ${stored ? "Ask again to do the rest" : "I stopped there, because I couldn't note down what came back"}` : ""}`.replace(/\s+/g, " "),
    data: {
      backup_before: `#${before.row.id}`,
      new: refs.slice(0, 50),
      ...(lines.length ? { notes: lines.slice(0, 20) } : {}),
    },
    sensitive: false,
    cardLine: [...again, ...(refs.length ? [`New: ${mentioned(refs)}`] : []), ...shortList(small, "small differences")].join("\n"),
    created: made.map((one) => ({ kind: madeKind(one.shape), name: one.shape.name, id: one.undo.id })),
    ...(made.some((one) => one.leftOut.length) ? { snapshot: leftOutRecord(made.flatMap((one) => one.leftOut)) } : {}),
    undo: undoOf(row, before.row, made, into, [...handedOut, ...changed.flatMap((one) => one ?? [])]),
  };
}

function undoOf(row: BackupRow, before: BackupRow, made: ReadonlyArray<{ shape: Shape; undo: MadeAgain }>, into: string[], changes: readonly UndoPlan[]): UndoPlan {
  let room = UNDO_ROOM;
  const kept = changes.filter((plan) => (room -= Buffer.byteLength(JSON.stringify(plan.data))) > 0).map(({ tool, data }) => ({ tool, data }));
  const data: RestoreUndo = { backup: row.id, made: made.map(({ shape, undo }) => [shape.what, shape.id, undo.id, asHash(undo.as)]), into, changes: kept };
  const rest = changes.length - kept.length;
  return {
    tool: "backup",
    data: data as unknown as JsonValue,
    summary: `take back what the restore from backup #${row.id} did, except what was used or changed since${rest ? `. ${plural(rest, "change")} can only be put back from backup #${before.id}` : ""}`,
    fidelity: "partial",
  };
}

// ───────────────────────────────────────────────────────────── undo

const undoSchema = z
  .object({ backup: z.number(), made: z.array(z.tuple([kinds, z.string(), z.string(), z.string()])), into: z.array(z.string()), changes: z.array(z.object({ tool: z.string(), data: z.unknown(), gains: z.string().optional() }).strict()) })
  .strict();

function stateNow(ctx: ToolContext, kind: ShapeKind, id: string, name: string): JsonValue {
  if (kind === "channel") return createdState(areaStillHere(ctx, id));
  if (kind === "role") return roleNow(roleStillHere(ctx, id));
  return kind === "emoji" ? (ctx.guild.emojis.cache.get(id)?.name ?? null) : kind === "sticker" ? (ctx.guild.stickers.cache.get(id)?.name ?? null) : name;
}

/** every id a restore made, by its Undo: the ledger row itself lists only the first ones */
export const restoredIds = (data: unknown): string[] => undoSchema.safeParse(data).data?.made.map(([, , id]) => id) ?? [];

const CHECKED_AT_ONCE = 10;

async function prepareRestoreUndo(data: JsonValue, ctx: ToolContext): Promise<Prepared> {
  const plan = undoData(undoSchema, data) as RestoreUndo;
  const row = await undoneRow(ctx);
  const { content } = await openBackup(ctx, String(plan.backup));
  const shapes = new Map(allShapes(content).map((shape) => [keyOf(shape), shape]));
  // an emoji Discord made ZARU wait for may have come after the restore ended
  const known = new Set(plan.made.map(([, , id]) => id));
  const late = (await needStore().forwards.madeBy(ctx.guild.id, row.id)).filter((one) => !known.has(one.newId) && isPicture({ what: one.kind }));
  const all: MadeRow[] = [...plan.made, ...late.map((one): MadeRow => [one.kind, one.oldId, one.newId, asHash(shapes.get(`${one.kind}:${one.oldId}`)?.name ?? "")])];
  const targets: TargetRef[] = [];
  const made: MadeRow[] = [];
  const stays: string[] = [];
  const refused = (err: unknown): string => {
    if (err instanceof ToolRefusal) return err.reason;
    throw err;
  };
  /** `ours`: what may be in a category that counts as unused: what ZARU put back into it, and what goes away with it */
  const check = async ([kind, old, id, as]: MadeRow, ours: readonly string[]): Promise<TargetRef[] | string> => {
    try {
      const shape = shapes.get(`${kind}:${old}`);
      const now = stateNow(ctx, kind, id, shape?.name ?? "");
      if (asHash(now) !== as) throw new ToolRefusal("drift", `Changed since: ${refTo(kind, id, ctx)} isn't the way ZARU made it any more.`);
      return await requireUnused(ctx, row, { kind, id, as: now, people: shape?.what === "role" ? shape.holders : [] }, ours);
    } catch (err) {
      return refused(err);
    }
  };
  const isParent = ([, , id]: MadeRow): boolean => ctx.guild.channels.cache.get(id)?.type === ChannelType.GuildCategory;
  // the channels before the categories they are in, here and when they go
  for (const list of [all.filter((one) => !isParent(one)), all.filter(isParent)]) {
    for (let i = 0; i < list.length; i += CHECKED_AT_ONCE) {
      const some = list.slice(i, i + CHECKED_AT_ONCE);
      const ours = [...plan.into, ...made.map(([, , id]) => id)];
      const checked = await Promise.all(some.map((one) => check(one, ours)));
      checked.forEach((result, k) => {
        if (typeof result === "string") return void stays.push(result);
        targets.push(...result);
        made.push(some[k]!);
      });
    }
  }
  const own = ownIds(ctx);
  const changes: RestoreUndo["changes"] = [];
  const back: Prepared[] = [];
  for (const change of plan.changes) {
    try {
      const { prepared } = await prepareUndoLike(own, change.tool, change.data);
      back.push(prepared);
      // who stays out of a channel; an old topic isn't for everyone who reads this card
      if (change.tool === "set_channel_access") stays.push(...(prepared.warnings ?? []).map((line) => line.replace(/^ℹ️ /, "")));
      changes.push({ ...change, gains: prepared.effect?.gains ?? "" });
    } catch (err) {
      stays.push(refused(err));
    }
  }
  if (!made.length && !changes.length) throw new ToolRefusal("drift", `I left everything as it is: ${once(stays).slice(0, 3).join(" ")}`);
  const unique = [...new Map([...targets, ...back.flatMap((one) => one.targets)].map((target) => [target.id, target])).values()];
  const velocity = back.flatMap((one) => one.velocity ?? []);
  const has = (flag: "grants" | "lowers" | "punishes"): boolean => back.some((one) => one.effect?.[flag]);
  const deletes = made.filter(([kind]) => kind === "channel" || kind === "role").map(([kind]) => ({ kind: kind as "channel" | "role", established: 1, fresh: 0 }));
  return {
    input: { ...plan, made, changes } as unknown as JsonValue,
    summary: `${joinAnd([...(made.length ? [`delete ${plural(made.length, "thing")} ZARU brought back and nobody has used`] : []), ...(changes.length ? [`put ${plural(changes.length, "value")} back as before the restore`] : [])])}`,
    risk: "low",
    targets: unique,
    count: Math.max(1, unique.length),
    ...(stays.length ? { warnings: shortList(once(stays), "things that stay").map(info) } : {}),
    effect: stepEffect({ restores: true, grants: has("grants"), lowers: has("lowers"), punishes: has("punishes"), fanout: unique.length, access: once(back.flatMap((one) => one.effect?.access ?? [])), gains: fingerprint(back.flatMap((one) => one.effect?.gains || [])) }),
    ...(velocity.length ? { velocity: [...velocity, ...deletes] } : { ownUnused: true as const }),
  };
}

async function undoRestore(prepared: Prepared, ctx: ToolContext): Promise<ToolOutcome> {
  const plan = undoData(undoSchema, prepared.input) as RestoreUndo;
  const own = ownIds(ctx);
  let n = 0;
  const run = (list: ReadonlyArray<() => Promise<unknown>>) =>
    runBatch(
      list,
      async (work) => {
        await work();
        n++;
        return "done";
      },
      { idOf: () => "", signal: ctx.signal },
    );
  const total = plan.changes.length + plan.made.length;
  const first = await run(
    // the last change first
    [...plan.changes].reverse().map(({ tool, data, gains }) => async () => {
      const { tool: one, prepared: step } = await prepareUndoLike(own, tool, data);
      if (step.effect?.gains && step.effect.gains !== gains) throw new ToolRefusal("drift", "One of them would give more access than you saw, so I left it.");
      await one.undo!(step, own);
    }),
  );
  const second = await run(plan.made.map(([kind, old, id]) => () => takeAwayAgain(ctx, kind, id, old)));
  const error = first.firstError ?? second.firstError;
  return { ok: n > 0, summary: `took back ${n === total ? plural(n, "thing") : `${n} of ${plural(total, "thing")}`} from the restore${error ? `: ${error}` : ""}`, sensitive: false };
}

// ───────────────────────────────────────────────────────────── the tool

const input = z.object({ action: lowerEnum(["make", "restore"] as const), note: z.string().max(300), backup: z.string().max(20), what: lowerEnum(WHAT), only: z.array(z.string().max(120)).max(100) }).strict();

export const backup: AgentTool<z.infer<typeof input>, Bound> = {
  name: "backup",
  group: "server",
  description: "make saves roles, channels, permissions, emojis and who has which role. restore brings back what is missing since a backup, puts back what was changed, or both. Nothing newer is deleted.",
  inputSchema: toolSchema({
    action: p.str("Action", ["make", "restore"]),
    note: p.str("make: a short note"),
    backup: p.str('restore: its number; "" is the newest'),
    what: p.str("restore: what", WHAT),
    only: p.strs("restore: only these names or ids; [] is all"),
  }),
  input,
  modes: MODES,
  minRank: "admin",
  askerPerms: [],
  botPerms: [],
  risk: "low",
  commands: [],
  targetRule: "none",
  mfa: true,
  bindsIds: true,
  status: ({ action }) => (action === "make" ? "Saving a backup" : "Comparing the server with a backup"),
  prepare: (asked, ctx): Promise<Prepared<Bound>> => (asked.action === "make" ? prepareMake(ctx, asked.note) : prepareRestore(ctx, asked)),
  recheck: (stored, ctx): Promise<Prepared<Bound>> => (stored.input.action === "make" ? prepareMake(ctx, stored.input.note ?? "") : recheckRestore(ctx, stored)),
  execute: ({ input: bound }, ctx) => (bound.action === "make" ? runMake(bound, ctx) : runRestore(bound, ctx)),
  prepareUndo: prepareRestoreUndo,
  undo: undoRestore,
  redact: (bound): JsonValue => (bound.action === "make" ? { action: "make" } : { action: "restore", backup: bound.backup, things: bound.things.length, edits: bound.edits.length, people: bound.people.length, loose: bound.loose.length }),
};
