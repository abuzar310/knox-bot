// Who may read what someone wrote to ZARU (design-wave2.md §3.4). One rule for everything that shows it.
import { PRIVATE_TEXT_TOOLS } from "@knox/config";

export type WordsViewer = { userId: string; /** the crown, not a rank */ serverOwner: boolean };
/** tools: null while the turn runs, and after it was cut off */
export type WordsTurn = { userId: string; tools: readonly string[] | null };

/** nothing in the request can hold a private note or reminder. A turn whose tools nobody knows doesn't count as such */
export const isOpenTurn = (turn: Pick<WordsTurn, "tools">): boolean => turn.tools !== null && !turn.tools.some((tool) => PRIVATE_TEXT_TOOLS.has(tool));

/** the person who wrote it, always; the server owner, unless the request used a private tool; nobody else */
export function mayReadWords(viewer: WordsViewer, turn: WordsTurn): boolean {
  return viewer.userId === turn.userId || (viewer.serverOwner && isOpenTurn(turn));
}
