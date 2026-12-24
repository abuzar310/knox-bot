// Discord's own message search, for search_messages and for clearing one person's messages in every channel.
import { Routes, type APIMessage } from "discord.js";
import { ToolRefusal } from "./errors.js";
import { discordRead } from "./tools/read/common.js";
import type { ToolContext } from "./types.js";

/** Discord takes at most this many channels in one search */
export const MAX_SEARCH_CHANNELS = 500;
/** a server Discord hasn't indexed yet answers "try again in N seconds": wait for that once when it is this short */
const RETRY_WITHIN_S = 3;

type SearchAnswer = { total_results?: number; messages?: APIMessage[][]; code?: number; retry_after?: number };

/** Discord's search, or null when it isn't ready for this server (202) or doesn't work here */
export async function searchDiscord(ctx: ToolContext, params: URLSearchParams): Promise<Required<Pick<SearchAnswer, "messages">> & SearchAnswer | null> {
  for (let attempt = 0; attempt < 2; attempt++) {
    let answer: SearchAnswer;
    try {
      answer = await discordRead(ctx, "the message search", () => ctx.client.rest.get(Routes.guildMessagesSearch(ctx.guild.id), { query: params, signal: ctx.signal }) as Promise<SearchAnswer>);
    } catch (err) {
      // Stop and the read pause are final; anything else (no index, an outage) still leaves the plain scan
      if (ctx.signal.aborted || (err instanceof ToolRefusal && err.code === "limit")) throw err;
      ctx.log.debug({ err }, "Discord's message search didn't work; scanning instead");
      return null;
    }
    if (Array.isArray(answer?.messages)) return answer as Required<Pick<SearchAnswer, "messages">> & SearchAnswer;
    // 0 means "in a moment"
    const wait = answer?.retry_after === 0 ? 1 : Number(answer?.retry_after ?? 0);
    if (attempt > 0 || !(wait > 0 && wait <= RETRY_WITHIN_S)) return null;
    await new Promise((resolve) => setTimeout(resolve, wait * 1000));
  }
  return null;
}
