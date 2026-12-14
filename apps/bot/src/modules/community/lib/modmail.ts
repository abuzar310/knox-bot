// Modmail: a member DMs ZARU, staff answer in a thread of the modmail channel, and ZARU carries messages both ways.
import {
  ActionRowBuilder,
  StringSelectMenuBuilder,
  ThreadAutoArchiveDuration,
  type AnyThreadChannel,
  type Guild,
  type Message,
  type User,
} from "discord.js";
import { and, desc, eq, inArray } from "drizzle-orm";
import { modmailBlocks, modmailThreads } from "@knox/db";
import type { KnoxClient } from "../../../client.js";
import { knoxEmbed } from "../../../interactions/embed.js";
import { logger } from "../../../logger.js";
import { mailAfter, mailName, makeKeyedQueue, makeRenamer, staleLine, staleMailByGuild, threadLost, type MailStatus } from "./modmail-kit.js";

export const MODMAIL_PICK_ID = "knox:mm:pick";
/** a staff message starting with this stays in the thread */
export const NOTE_PREFIX = "//";
const CHOICE_TTL_MS = 30 * 60_000;
const NUDGE_TTL_MS = 60 * 60_000;

export type ModmailRow = { id: number; guildId: string; userId: string; status?: MailStatus };

let renamer: ReturnType<typeof makeRenamer> | null = null;
/** thread renames within Discord's limit (two in ten minutes per thread) */
function renames(client: KnoxClient) {
  renamer ??= makeRenamer(async (threadId, name) => {
    const channel = await client.channels.fetch(threadId).catch(() => null);
    if (channel?.isThread() && !channel.archived) await channel.setName(name).catch(() => undefined);
  });
  return renamer;
}

/** records who is waiting for whom, and shows it in front of the thread's name */
async function setMailStatus(client: KnoxClient, row: ModmailRow, next: MailStatus, thread: AnyThreadChannel | null) {
  if ((row.status ?? "open") === next) return;
  row.status = next;
  await client.db.update(modmailThreads).set({ status: next, statusAt: new Date(), remindedAt: null }).where(eq(modmailThreads.id, row.id));
  if (thread) renames(client).want(thread.id, mailName(thread.name, next));
}

/** whether this server takes this person's DMs: modmail on, community module on, they are a member, not blocked */
export async function modmailAccepts(client: KnoxClient, guild: Guild, user: User): Promise<boolean> {
  const cached = await client.guildConfig.get(guild.id);
  if (!cached.settings.moduleFlags.community || !cached.settings.features.modmailChannelId) return false;
  const member = guild.members.cache.get(user.id) ?? (await guild.members.fetch(user.id).catch(() => null));
  if (!member) return false;
  const [blocked] = await client.db
    .select({ userId: modmailBlocks.userId })
    .from(modmailBlocks)
    .where(and(eq(modmailBlocks.guildId, guild.id), eq(modmailBlocks.userId, user.id)))
    .limit(1);
  return !blocked;
}

/** the servers that could receive this person's DM */
export async function modmailGuildsFor(client: KnoxClient, user: User): Promise<Guild[]> {
  const out: Guild[] = [];
  for (const guild of client.guilds.cache.values()) {
    if (await modmailAccepts(client, guild, user)) out.push(guild);
  }
  return out;
}

export function openThreadFor(client: KnoxClient, guildId: string, userId: string): ModmailRow | null {
  for (const row of client.modmailThreads.values()) {
    if (row.guildId === guildId && row.userId === userId) return row;
  }
  return null;
}

function attachmentLines(message: Message) {
  return [...message.attachments.values()].map((a) => `[${a.name}](${a.url})`);
}

/** one opening at a time per member and server */
const opening = makeKeyedQueue();

/**
 * Starts a thread in the modmail channel with the member's details, and remembers it. When a conversation with
 * them is already open in this server, that one is returned (reused: true): two quick DMs, or a staff /modmail open
 * at the same moment, used to start two threads.
 */
export async function openModmail(
  client: KnoxClient,
  guild: Guild,
  user: User,
  openedBy: string,
): Promise<{ row: ModmailRow; thread: AnyThreadChannel; reused?: boolean } | null> {
  return opening.run(`${guild.id}:${user.id}`, async () => {
    let row = openThreadFor(client, guild.id, user.id);
    if (!row) {
      // the map is filled once at start, so ask the database too
      const [stored] = await client.db
        .select()
        .from(modmailThreads)
        .where(and(eq(modmailThreads.guildId, guild.id), eq(modmailThreads.userId, user.id), eq(modmailThreads.open, true)))
        .orderBy(desc(modmailThreads.id))
        .limit(1);
      if (stored) {
        row = { id: stored.id, guildId: stored.guildId, userId: stored.userId, status: stored.status === "waiting" ? "waiting" : "open" };
        client.modmailThreads.set(stored.threadId, row);
      }
    }
    if (row) {
      let found: AnyThreadChannel | "gone";
      try {
        found = await findThread(client, row);
      } catch (err) {
        // it may still be there: better no thread now than a second one
        logger.warn({ err, guildId: guild.id }, "modmail thread could not be checked");
        return null;
      }
      if (found !== "gone") return { row, thread: found, reused: true };
      await closeRow(client, row);
    }
    return startModmail(client, guild, user, openedBy);
  });
}

async function startModmail(client: KnoxClient, guild: Guild, user: User, openedBy: string): Promise<{ row: ModmailRow; thread: AnyThreadChannel } | null> {
  const cached = await client.guildConfig.get(guild.id);
  const features = cached.settings.features;
  if (!features.modmailChannelId) return null;
  const channel = await guild.channels.fetch(features.modmailChannelId).catch(() => null);
  if (!channel || !channel.isTextBased() || channel.isThread() || channel.isDMBased() || !("threads" in channel)) return null;
  const thread = await channel.threads
    .create({ name: mailName(`${user.username} · ${user.id}`, "open"), autoArchiveDuration: ThreadAutoArchiveDuration.OneWeek, reason: `Modmail ${openedBy}` })
    .catch((err) => {
      logger.warn({ err, guildId: guild.id }, "modmail thread could not be created");
      return null;
    });
  if (!thread) return null;
  const member = guild.members.cache.get(user.id) ?? (await guild.members.fetch(user.id).catch(() => null));
  const embed = knoxEmbed(cached.settings.embedColor)
    .setAuthor({ name: `${user.username} (${user.id})`, iconURL: user.displayAvatarURL() })
    .setTitle("New modmail")
    .setDescription(`Opened ${openedBy}. Reply in this thread and ZARU delivers it by DM; start a line with \`${NOTE_PREFIX}\` for a private note. \`/modmail close\` ends it.`)
    .addFields(
      { name: "Account created", value: `<t:${Math.floor(user.createdTimestamp / 1000)}:R>`, inline: true },
      { name: "Joined", value: member?.joinedTimestamp ? `<t:${Math.floor(member.joinedTimestamp / 1000)}:R>` : "not a member", inline: true },
      { name: "Roles", value: member ? String(Math.max(0, member.roles.cache.size - 1)) : "—", inline: true },
    );
  const ping = features.modmailPingRoleId ? `<@&${features.modmailPingRoleId}>` : "";
  const failed = await thread
    .send({ content: ping || undefined, embeds: [embed], allowedMentions: features.modmailPingRoleId ? { roles: [features.modmailPingRoleId] } : { parse: [] } })
    .then(
      () => null,
      (err: unknown) => err,
    );
  if (failed && threadLost(failed)) {
    // ZARU may start threads there but not write in them: nothing could reach the staff, and each DM would leave
    // another empty thread, so the member is told it couldn't be opened instead
    logger.warn({ err: failed, guildId: guild.id }, "modmail thread can't be written in");
    await thread.delete().catch(() => undefined);
    return null;
  }
  const [inserted] = await client.db.insert(modmailThreads).values({ guildId: guild.id, userId: user.id, threadId: thread.id }).returning({ id: modmailThreads.id });
  if (!inserted) return null;
  const row: ModmailRow = { id: inserted.id, guildId: guild.id, userId: user.id, status: "open" };
  client.modmailThreads.set(thread.id, row);
  return { row, thread };
}

/**
 * The conversation's thread, or "gone" when ZARU can't reach it any more (deleted, ZARU left the server or lost
 * access to the channel). Any other failure, such as Discord being slow or down, is thrown: the conversation is not
 * over because of it.
 */
async function findThread(client: KnoxClient, row: ModmailRow): Promise<AnyThreadChannel | "gone"> {
  const guild = client.guilds.cache.get(row.guildId);
  if (!guild) return "gone";
  const threadId = [...client.modmailThreads.entries()].find(([, r]) => r.id === row.id)?.[0];
  if (!threadId) return "gone";
  try {
    const channel = await guild.channels.fetch(threadId);
    return channel?.isThread() ? channel : "gone";
  } catch (err) {
    if (threadLost(err)) return "gone";
    throw err;
  }
}

async function threadOf(client: KnoxClient, row: ModmailRow): Promise<AnyThreadChannel | null> {
  const found = await findThread(client, row).catch(() => "gone" as const);
  return found === "gone" ? null : found;
}

/**
 * a member's DM → the staff thread. False when the thread is gone or ZARU lost access to it, which closes the
 * conversation; any other failure throws, and the conversation stays open so the member can send again.
 */
export async function relayToStaff(client: KnoxClient, row: ModmailRow, message: Message) {
  const thread = await findThread(client, row);
  if (thread === "gone") {
    await closeRow(client, row);
    return false;
  }
  if (thread.archived) await thread.setArchived(false).catch(() => undefined);
  const guild = client.guilds.cache.get(row.guildId);
  const cached = guild ? await client.guildConfig.get(guild.id) : null;
  const embed = knoxEmbed(cached?.settings.embedColor)
    .setAuthor({ name: message.author.username, iconURL: message.author.displayAvatarURL() })
    .setDescription(message.content.slice(0, 4000) || "*(no text)*")
    .setTimestamp(message.createdAt);
  const files = attachmentLines(message);
  if (files.length) embed.addFields({ name: "Attachments", value: files.join("\n").slice(0, 1024) });
  try {
    await thread.send({ embeds: [embed], allowedMentions: { parse: [] } });
  } catch (err) {
    // permissions changed so ZARU can't write there: "send it again" would never work, so the conversation ends
    // and the DM is routed afresh (another server, or a clear "couldn't open a thread there")
    if (!threadLost(err)) throw err;
    await closeRow(client, row);
    return false;
  }
  await message.react("📨").catch(() => undefined);
  await setMailStatus(client, row, mailAfter(row.status ?? "open", "member"), thread).catch(() => undefined);
  return true;
}

/** a staff message in the thread → the member's DM */
export async function relayToUser(client: KnoxClient, row: ModmailRow, message: Message) {
  const guild = client.guilds.cache.get(row.guildId);
  if (!guild) return;
  const user = await client.users.fetch(row.userId).catch(() => null);
  if (!user) return;
  const cached = await client.guildConfig.get(guild.id);
  const embed = knoxEmbed(cached.settings.embedColor)
    .setAuthor({ name: `${message.member?.displayName ?? message.author.username} · ${guild.name} staff`, iconURL: guild.iconURL() ?? undefined })
    .setDescription(message.content.slice(0, 4000) || "*(no text)*")
    .setTimestamp(message.createdAt);
  const files = attachmentLines(message);
  if (files.length) embed.addFields({ name: "Attachments", value: files.join("\n").slice(0, 1024) });
  const sent = await user.send({ embeds: [embed], allowedMentions: { parse: [] } }).then(() => true, () => false);
  await message.react(sent ? "📨" : "❌").catch(() => undefined);
  const thread = message.channel.isThread() ? message.channel : null;
  await setMailStatus(client, row, mailAfter(row.status ?? "open", "staff", sent), thread).catch(() => undefined);
  if (!sent) await message.reply({ content: "Couldn't deliver that: their DMs are closed or they blocked ZARU.", allowedMentions: { parse: [] } }).catch(() => undefined);
}

async function closeRow(client: KnoxClient, row: ModmailRow) {
  await client.db.update(modmailThreads).set({ open: false, closedAt: new Date(), status: "closed", statusAt: new Date() }).where(eq(modmailThreads.id, row.id));
  row.status = "closed";
  for (const [threadId, r] of client.modmailThreads) if (r.id === row.id) client.modmailThreads.delete(threadId);
}

/** ends a conversation: the member is told, the thread is locked and archived */
export async function closeModmail(client: KnoxClient, row: ModmailRow, closedBy: string, reason: string) {
  const thread = await threadOf(client, row);
  await closeRow(client, row);
  const guild = client.guilds.cache.get(row.guildId);
  const user = await client.users.fetch(row.userId).catch(() => null);
  await user
    ?.send({ content: `Your conversation with **${guild?.name ?? "the server"}** staff was closed${reason ? `: ${reason.slice(0, 500)}` : "."} Send a new message any time to start another.`, allowedMentions: { parse: [] } })
    .catch(() => undefined);
  if (thread) {
    await thread.send({ content: `Closed by ${closedBy}${reason ? `: ${reason.slice(0, 500)}` : "."}`, allowedMentions: { parse: [] } }).catch(() => undefined);
    // the name says it is over. Status changes use one rename per ten minutes, so Discord's second one is free
    // for this; the wait is capped all the same, so closing never hangs
    renames(client).forget(thread.id);
    await Promise.race([thread.setName(mailName(thread.name, "closed")).catch(() => undefined), new Promise((resolve) => setTimeout(resolve, 4000))]);
    await thread.setLocked(true).catch(() => undefined);
    await thread.setArchived(true).catch(() => undefined);
  }
}

/** when several servers could take the DM, the member picks one */
export function guildPicker(guilds: Guild[]) {
  // Discord rejects a menu with the same value twice
  const unique = [...new Map(guilds.map((g) => [g.id, g])).values()];
  return new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(
    new StringSelectMenuBuilder()
      .setCustomId(MODMAIL_PICK_ID)
      .setPlaceholder("Which server is this for?")
      .addOptions(unique.slice(0, 25).map((g) => ({ label: g.name.slice(0, 100), value: g.id }))),
  );
}

export function rememberChoice(client: KnoxClient, userId: string, guildId: string) {
  client.modmailChoice.set(userId, { guildId, at: Date.now() });
}

export function recentChoice(client: KnoxClient, userId: string): string | null {
  const choice = client.modmailChoice.get(userId);
  if (!choice) return null;
  if (Date.now() - choice.at > CHOICE_TTL_MS) {
    client.modmailChoice.delete(userId);
    return null;
  }
  return choice.guildId;
}

/** "nothing to do with your DM" is said at most once an hour per person */
export function shouldNudge(client: KnoxClient, userId: string) {
  const last = client.modmailNudged.get(userId) ?? 0;
  if (Date.now() - last < NUDGE_TTL_MS) return false;
  client.modmailNudged.set(userId, Date.now());
  return true;
}

/** the loop's job: tells the staff, in the mod-mail channel, which members have waited more than twelve hours */
export async function runModmailReminders(client: KnoxClient) {
  const waiting = await client.db
    .select()
    .from(modmailThreads)
    .where(and(eq(modmailThreads.open, true), eq(modmailThreads.status, "open")));
  // each server is listed and sent on its own, so one that can't be reminded never holds up the others
  for (const [guildId, rows] of staleMailByGuild(waiting, Date.now())) {
    const guild = client.guilds.cache.get(guildId);
    if (!guild) continue;
    try {
      const cached = await client.guildConfig.get(guildId);
      const channelId = cached.degraded ? null : cached.settings.features.modmailChannelId;
      if (!channelId || !cached.settings.moduleFlags.community) continue;
      const channel = await guild.channels.fetch(channelId).catch(() => null);
      if (!channel || !channel.isTextBased() || channel.isDMBased()) continue;
      const sent = await channel.send({ content: staleLine(rows), allowedMentions: { parse: [] } }).then(
        () => true,
        () => false,
      );
      if (sent) {
        await client.db
          .update(modmailThreads)
          .set({ remindedAt: new Date() })
          .where(inArray(modmailThreads.id, rows.map((row) => row.id)));
      }
    } catch (err) {
      logger.warn({ err, guildId }, "mod-mail reminder for a server failed");
    }
  }
}
