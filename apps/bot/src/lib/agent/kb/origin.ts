// Whose words a form was filled in with (knowledge.md §2.1, §3.3). Code tells the tool, never an argument Claude could
// set: the note sits beside the context, and prepare() copies it into what it binds.
import type { ToolContext } from "../types.js";

export type Origin = {
  /** who wrote the words the form began with; null: a member's question, so the answer itself is the admin's own */
  authorId: string | null;
  /** true for other people's words, also when the admin changed some of them */
  tainted: boolean;
  source: { channelId: string; messageId: string } | null;
};

const origins = new WeakMap<ToolContext, Origin>();

export const bindOrigin = (ctx: ToolContext, origin: Origin): void => void origins.set(ctx, origin);
export const originOf = (ctx: ToolContext): Origin | null => origins.get(ctx) ?? null;
