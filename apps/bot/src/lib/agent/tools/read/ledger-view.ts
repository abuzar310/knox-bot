// One ledger row as one person may see it (design-wave2.md §3.4). recent_actions and the dashboard both ask here, so
// they show the same rows in the same words.
import { PERSONAL_TOOLS } from "@knox/config";
import type { Guild, GuildBasedChannel } from "discord.js";
import { withoutTyped } from "../../sanitize.js";
import type { ActionRow } from "../../types.js";

const CHANNEL_IDS = /<#(\d{17,20})>/g;

/** the part of a row that anyone's view is made from */
export type ViewedRow = Pick<ActionRow, "channelId" | "tool" | "requesterId" | "summary" | "error" | "targetIds" | "createdIds" | "undoNote"> & {
  progressIds: readonly string[];
  undoState: string;
  undoExpiresAt: Date | null;
};

export type Viewer = {
  guild: Guild;
  userId: string;
  /** the server owner and Administrators: no channel is closed to them */
  everything: boolean;
  /** the channel when this person can open it, else null */
  find(id: string): Promise<GuildBasedChannel | null>;
};

export type UndoWord = "possible" | "already undone" | "being undone" | "too late" | "tried and failed" | "not possible";

/** `open` is the database's word on the time limit, for a reader that has it */
export function undoWord(row: Pick<ViewedRow, "undoState" | "undoExpiresAt">, open = !!row.undoExpiresAt && row.undoExpiresAt.getTime() > Date.now()): UndoWord {
  switch (row.undoState) {
    case "available":
      return open ? "possible" : "too late";
    case "done":
      return "already undone";
    case "running":
      return "being undone";
    case "expired":
      return "too late";
    case "failed":
      return "tried and failed";
    default:
      return "not possible";
  }
}

/** the channels among these texts and ids that a viewer must be able to open, or null when one is closed to them */
export async function openChannels(viewer: Viewer, input: { text: string; ids: readonly string[]; own: boolean }): Promise<GuildBasedChannel[] | null> {
  const channels = viewer.guild.channels.cache;
  const mentioned = [...input.text.matchAll(CHANNEL_IDS)].map((match) => match[1]!);
  // a place that isn't cached is gone or an archived thread: someone else's action on it isn't shown unless it proves open
  const ids = new Set([...mentioned.filter((id) => channels.has(id) || !input.own), ...input.ids.filter((id) => channels.has(id))]);
  const open: GuildBasedChannel[] = [];
  for (const id of ids) {
    const channel = await viewer.find(id);
    if (channel) open.push(channel);
  }
  return !viewer.everything && open.length < ids.size ? null : open;
}

/** the channels a row is about, or null when this person may not see the row */
export async function rowPlaces(viewer: Viewer, row: ViewedRow): Promise<GuildBasedChannel[] | null> {
  const own = row.requesterId === viewer.userId;
  // a person's own reminders and notes change nothing here and are nobody else's business, staff included
  if (!own && PERSONAL_TOOLS.has(row.tool)) return null;
  return openChannels(viewer, { text: own ? row.summary : withoutTyped(row.summary), ids: [...row.targetIds, ...row.progressIds, ...row.createdIds], own });
}

export type ActionView = {
  /** what was done, with people, roles and channels as mentions; without the words that were typed for it unless `full` */
  text: string;
  /** what it made, as mentions: the typed names of someone else's channels and roles are left out of the text */
  made: string[];
  /** the channels the text or `made` names */
  named: GuildBasedChannel[];
  /** where it was asked, if they can open it */
  askedIn: GuildBasedChannel | null;
  undo: UndoWord;
  /** the error, and what came of an Undo; only with `details` */
  error?: string;
  note?: string;
};

/** a row whose places are open, in words. full: with what was typed; details: also why it failed */
export async function viewOf(viewer: Viewer, row: ViewedRow, places: readonly GuildBasedChannel[], opts: { full: boolean; details: boolean }): Promise<ActionView> {
  const words = (text: string) => (opts.full ? text : withoutTyped(text));
  const text = words(row.summary);
  const made = row.createdIds.slice(0, 5).flatMap((id) => (places.some((channel) => channel.id === id) ? [`<#${id}>`] : viewer.guild.roles.cache.has(id) ? [`<@&${id}>`] : []));
  return {
    text,
    made,
    named: places.filter((channel) => text.includes(channel.id) || made.includes(`<#${channel.id}>`)),
    askedIn: await viewer.find(row.channelId),
    undo: undoWord(row),
    ...(opts.details && row.error ? { error: words(row.error) } : {}),
    ...(opts.details && row.undoNote ? { note: words(row.undoNote) } : {}),
  };
}

/** both in one: null when this person may not see the row */
export async function actionView(viewer: Viewer, row: ViewedRow, opts: { full: boolean; details: boolean }): Promise<ActionView | null> {
  const places = await rowPlaces(viewer, row);
  return places && viewOf(viewer, row, places, opts);
}
