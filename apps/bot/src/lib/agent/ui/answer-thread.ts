// A public answer that needs more than two messages goes on in a thread under its first one (design-wave2.md §7.2). The
// thread hangs on ZARU's own message in the same channel, so exactly the same people can read it. streamer.ts checks
// every page before a thread is opened; when there can be none, the answer is posted as it always was.
import { ChannelType, PermissionFlagsBits, ThreadAutoArchiveDuration, type GuildBasedChannel, type Message, type PublicThreadChannel, type SendableChannels } from "discord.js";
import { logger } from "../../../logger.js";
import { threadNameFor } from "../../../modules/community/lib/engagement.js";
import { answerSettings } from "../flags.js";

export const REST_BELOW = "-# The rest is in the thread below.";
/** what still doesn't fit goes in as a file */
export const MAX_THREAD_PAGES = 5;
const TITLE = "ZARU's answer";

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
/** more would fill the channel list */
const PER_CHANNEL_HOUR = 6;
const PER_GUILD_DAY = 20;

/** when threads were opened: by channel, and by server */
const opened = new Map<string, number[]>();
export type ThreadPlace = { channelId: string; guildId: string; at: number };

function recent(key: string, now: number, window: number): number[] {
  const times = (opened.get(key) ?? []).filter((at) => at <= now && now - at < window);
  if (times.length) opened.set(key, times);
  else opened.delete(key);
  return times;
}

/** a place for one more thread here, or null: switched off, a channel that has none, a permission ZARU lacks, or too many lately */
export function takeThread(channel: SendableChannels | GuildBasedChannel | null, now = Date.now()): ThreadPlace | null {
  if (!answerSettings().answerThreads || !channel || channel.isDMBased()) return null;
  if (channel.type !== ChannelType.GuildText && channel.type !== ChannelType.GuildAnnouncement) return null;
  const { guild } = channel;
  const me = guild.members.me;
  if (!me || !channel.permissionsFor(me)?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.CreatePublicThreads, PermissionFlagsBits.SendMessagesInThreads])) return null;
  const here = recent(channel.id, now, HOUR);
  const all = recent(guild.id, now, DAY);
  if (here.length >= PER_CHANNEL_HOUR || all.length >= PER_GUILD_DAY) return null;
  opened.set(channel.id, [...here, now]);
  opened.set(guild.id, [...all, now]);
  // places of other channels that ran out
  if (opened.size > 500) for (const key of [...opened.keys()]) recent(key, now, DAY);
  return { channelId: channel.id, guildId: guild.id, at: now };
}

/** no thread came of it */
export function giveBackThread({ channelId, guildId, at }: ThreadPlace): void {
  for (const key of [channelId, guildId]) {
    const times = opened.get(key);
    const i = times?.indexOf(at) ?? -1;
    if (i >= 0) times!.splice(i, 1);
  }
}

/** the thread under this message, named after the question when that is fit to stand there; null when Discord refuses */
export async function openThread(message: Message, question: string, fit: (title: string) => boolean): Promise<PublicThreadChannel | null> {
  const title = threadNameFor(question, TITLE);
  try {
    return (await message.startThread({ name: fit(title) ? title : TITLE, autoArchiveDuration: ThreadAutoArchiveDuration.OneHour, reason: "ZARU AI · long answer" })) as PublicThreadChannel;
  } catch (err) {
    logger.info({ err, channelId: message.channelId }, "no thread could be opened for a long AI answer: it is posted in the channel");
    return null;
  }
}

export function resetAnswerThreadsForTests(): void {
  opened.clear();
}
