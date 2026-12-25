import { ChannelType, Events, type Message, type StringSelectMenuInteraction } from "discord.js";
import { eq } from "drizzle-orm";
import { modmailThreads } from "@knox/db";
import type { KnoxBoundEvent } from "../../../types.js";
import type { KnoxClient } from "../../../client.js";
import { logger } from "../../../logger.js";
import {
  NOTE_PREFIX,
  guildPicker,
  modmailAccepts,
  modmailGuildsFor,
  openModmail,
  openThreadFor,
  recentChoice,
  relayToStaff,
  relayToUser,
  rememberChoice,
  shouldNudge,
  type ModmailRow,
} from "../lib/modmail.js";
import { makeKeyedQueue, onePerGuild } from "../lib/modmail-kit.js";

/** open conversations are loaded once at start, so each message costs a Map lookup */
export const modmailSweepEvent: KnoxBoundEvent = {
  name: Events.ClientReady,
  once: true,
  async execute(...args: unknown[]) {
    const client = args[0] as KnoxClient;
    const rows = await client.db.select().from(modmailThreads).where(eq(modmailThreads.open, true));
    for (const row of rows) {
      const status = row.status === "waiting" ? "waiting" : "open";
      client.modmailThreads.set(row.threadId, { id: row.id, guildId: row.guildId, userId: row.userId, status });
    }
  },
};

/** each person's DMs and server picks are handled one at a time, in order (two quick DMs once opened two threads) */
const perMember = makeKeyedQueue();
/** DMs waiting for the member to pick a server, kept as long as a choice is remembered */
const PENDING_TTL_MS = 30 * 60_000;
const PENDING_MAX = 10;
const waitingForPick = new Map<string, { messages: Message[]; at: number }>();

/** keeps a DM until the member picks a server; all of them are passed on (the last ten), not just the last one */
function holdForPick(message: Message) {
  const now = Date.now();
  for (const [userId, entry] of waitingForPick) if (now - entry.at > PENDING_TTL_MS) waitingForPick.delete(userId);
  const entry = waitingForPick.get(message.author.id) ?? { messages: [], at: now };
  entry.messages.push(message);
  if (entry.messages.length > PENDING_MAX) entry.messages.shift();
  entry.at = now;
  waitingForPick.set(message.author.id, entry);
}

function takeHeld(userId: string): Message[] {
  const entry = waitingForPick.get(userId);
  waitingForPick.delete(userId);
  return entry && Date.now() - entry.at <= PENDING_TTL_MS ? entry.messages : [];
}

const RETRY_LATER = "I couldn't pass that on to the staff just now. Please send it again in a few minutes, or reach them another way.";

/** "sent"; "gone" when the conversation's thread was deleted or ZARU lost access to it (it is now closed); "failed" for anything else */
async function deliver(client: KnoxClient, row: ModmailRow, message: Message): Promise<"sent" | "gone" | "failed"> {
  try {
    return (await relayToStaff(client, row, message)) ? "sent" : "gone";
  } catch (err) {
    logger.warn({ err, userId: message.author.id, guildId: row.guildId }, "modmail relay to staff failed");
    return "failed";
  }
}

async function routeDm(client: KnoxClient, message: Message, firstTry = true): Promise<void> {
  const open = onePerGuild([...client.modmailThreads.values()].filter((r) => r.userId === message.author.id));
  const chosen = recentChoice(client, message.author.id);
  const target = open.length === 1 ? open[0] : open.find((r) => r.guildId === chosen);
  if (target) {
    const result = await deliver(client, target, message);
    // the thread was deleted or is out of ZARU's reach, so that conversation is over: this DM starts afresh instead of being dropped
    if (result === "gone" && firstTry) return routeDm(client, message, false);
    if (result !== "sent") await message.reply(RETRY_LATER).catch(() => undefined);
    return;
  }
  if (open.length > 1) {
    holdForPick(message);
    const guilds = open.map((r) => client.guilds.cache.get(r.guildId)).filter((g): g is NonNullable<typeof g> => Boolean(g));
    await message.reply({ content: "You have conversations open with several servers. Which one is this for?", components: [guildPicker(guilds)] });
    return;
  }
  const candidates = await modmailGuildsFor(client, message.author);
  if (!candidates.length) {
    if (shouldNudge(client, message.author.id)) {
      await message.reply("Hi! I'm ZARU. None of the servers we share has modmail switched on, so nobody will read this here. Ask in the server instead.").catch(() => undefined);
    }
    return;
  }
  const guild = candidates.length === 1 ? candidates[0]! : candidates.find((g) => g.id === chosen);
  if (!guild) {
    holdForPick(message);
    await message.reply({ content: "Which server would you like to contact?", components: [guildPicker(candidates)] });
    return;
  }
  const opened = await openModmail(client, guild, message.author, "by the member");
  if (!opened) {
    await message.reply(`**${guild.name}** has modmail on, but I couldn't open a thread there (channel or permissions). Please tell the staff another way.`).catch(() => undefined);
    return;
  }
  rememberChoice(client, message.author.id, guild.id);
  const result = await deliver(client, opened.row, message);
  if (result !== "sent") {
    await message.reply(RETRY_LATER).catch(() => undefined);
    return;
  }
  await message.reply(`Your message reached **${guild.name}** staff. Keep writing here; replies arrive as DMs.`).catch(() => undefined);
}

/** a DM to ZARU: into the open conversation, or a new one with the right server */
export const modmailDmEvent: KnoxBoundEvent = {
  name: Events.MessageCreate,
  async execute(...args: unknown[]) {
    const message = args[0] as Message;
    if (message.author.bot || message.channel.type !== ChannelType.DM) return;
    if (!message.content.trim() && !message.attachments.size) return;
    const client = message.client as KnoxClient;
    await perMember
      .run(message.author.id, () => routeDm(client, message))
      .catch((err) => logger.warn({ err, userId: message.author.id }, "modmail DM failed"));
  },
};

/** staff writing in a modmail thread */
export const modmailThreadEvent: KnoxBoundEvent = {
  name: Events.MessageCreate,
  async execute(...args: unknown[]) {
    const message = args[0] as Message;
    if (!message.guild || message.author.bot || !message.channel.isThread()) return;
    const client = message.client as KnoxClient;
    const row = client.modmailThreads.get(message.channelId);
    if (!row) return;
    if (message.content.trimStart().startsWith(NOTE_PREFIX)) {
      await message.react("🗒️").catch(() => undefined);
      return;
    }
    const cached = await client.guildConfig.get(message.guild.id);
    if (!cached.settings.moduleFlags.community) return;
    await relayToUser(client, row, message).catch((err) => logger.warn({ err, threadId: message.channelId }, "modmail relay to member failed"));
  },
};

/** the member picked a server for their pending DMs */
export async function handleModmailPick(interaction: StringSelectMenuInteraction, client: KnoxClient) {
  await perMember.run(interaction.user.id, () => pickServer(interaction, client));
}

async function pickServer(interaction: StringSelectMenuInteraction, client: KnoxClient) {
  const guildId = interaction.values[0];
  const guild = guildId ? client.guilds.cache.get(guildId) : null;
  const pending = takeHeld(interaction.user.id);
  if (!guild) {
    await interaction.update({ content: "That server isn't available any more.", components: [] });
    return;
  }
  let row = openThreadFor(client, guild.id, interaction.user.id);
  if (!row) {
    // an old menu still works, so check again: blocked since, left the server, or modmail switched off
    if (!(await modmailAccepts(client, guild, interaction.user))) {
      await interaction.update({ content: `**${guild.name}** isn't taking modmail from you right now.`, components: [] });
      return;
    }
    const opened = await openModmail(client, guild, interaction.user, "by the member");
    if (!opened) {
      await interaction.update({ content: `I couldn't open a thread in **${guild.name}** (channel or permissions).`, components: [] });
      return;
    }
    row = opened.row;
  }
  rememberChoice(client, interaction.user.id, guild.id);
  let failed = 0;
  for (const message of pending) {
    if ((await deliver(client, row, message)) !== "sent") failed++;
  }
  const content = !failed
    ? `Sent to **${guild.name}** staff. Keep writing here; replies arrive as DMs.`
    : failed === pending.length
      ? `That didn't reach **${guild.name}** staff just now. Please send it again in a few minutes.`
      : `Only part of it reached **${guild.name}** staff (${failed} message${failed === 1 ? "" : "s"} didn't). Please send those again.`;
  await interaction.update({ content, components: [] });
}
