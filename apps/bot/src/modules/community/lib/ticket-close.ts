// Closing a ticket: transcript, log channel, optional soft-close (lock channel) vs hard delete.
import {
  ActionRowBuilder,
  AttachmentBuilder,
  ButtonBuilder,
  ButtonStyle,
  OverwriteType,
  type ButtonInteraction,
  type ChatInputCommandInteraction,
  type MessageComponentInteraction,
  type GuildTextBasedChannel,
} from "discord.js";
import { and, eq } from "drizzle-orm";
import { tickets } from "@knox/db";
import type { KnoxClient } from "../../../client.js";
import { knoxEmbed } from "../../../interactions/embed.js";
import { logger } from "../../../logger.js";
import { TICKET_REOPEN_ID, audienceOf, onlyAdminsRead, ticketStaffRoles } from "./ticket-open.js";

type TicketRow = typeof tickets.$inferSelect;

/** a file someone posted in the ticket */
export type TranscriptFile = { name: string; url: string; size: number; at: number };

/** the last few hundred messages of a channel as plain text, oldest first, and the files posted in them */
export async function buildTranscript(channel: GuildTextBasedChannel) {
  const all: { at: number; line: string }[] = [];
  const files: TranscriptFile[] = [];
  let before: string | undefined;
  for (let page = 0; page < 10; page++) {
    const batch = await channel.messages.fetch({ limit: 100, ...(before ? { before } : {}) }).catch(() => null);
    if (!batch || batch.size === 0) break;
    for (const m of batch.values()) {
      const when = new Date(m.createdTimestamp).toISOString().replace("T", " ").slice(0, 16);
      const attached = [...m.attachments.values()];
      for (const a of attached) files.push({ name: a.name, url: a.url, size: a.size, at: m.createdTimestamp });
      // the name as well as the link: the link stops working after a day or so, the copy in the log keeps the name
      const fileText = attached.length ? ` [files: ${attached.map((a) => `${a.name} <${a.url}>`).join(" ")}]` : "";
      const embeds = m.embeds.length && !m.content ? ` [embed: ${m.embeds[0]?.title ?? m.embeds[0]?.description?.slice(0, 80) ?? "…"}]` : "";
      all.push({ at: m.createdTimestamp, line: `[${when}] ${m.author.tag}: ${m.content}${fileText}${embeds}` });
    }
    before = batch.last()?.id;
    if (batch.size < 100) break;
  }
  all.sort((a, b) => a.at - b.at);
  files.sort((a, b) => a.at - b.at);
  return { text: all.map((x) => x.line).join("\n") || "(no messages)", count: all.length, files };
}

/** files re-uploaded to the log with a closed ticket: Discord's limit is ten a message and about 10 MB */
export const KEEP_FILES_MAX = 10;
export const KEEP_BYTES_MAX = 8 * 1024 * 1024;
const FILE_HOSTS = new Set(["cdn.discordapp.com", "media.discordapp.net"]);

/** which files to keep a copy of: oldest first, as many as fit, each under a name used once */
export function filesToKeep(files: readonly TranscriptFile[], maxFiles = KEEP_FILES_MAX, maxBytes = KEEP_BYTES_MAX) {
  const kept: { name: string; url: string; size: number }[] = [];
  const used = new Set<string>();
  let bytes = 0;
  for (const file of files) {
    if (kept.length >= maxFiles) break;
    if (bytes + file.size > maxBytes) continue;
    let host = "";
    try {
      host = new URL(file.url).hostname;
    } catch {
      continue;
    }
    // only Discord's own file links are fetched
    if (!FILE_HOSTS.has(host)) continue;
    let name = file.name || "file";
    for (let n = 2; used.has(name); n++) name = `${n}-${file.name || "file"}`;
    used.add(name);
    bytes += file.size;
    kept.push({ name, url: file.url, size: file.size });
  }
  return kept;
}

/**
 * The transcript only has links to the ticket's files, and Discord's file links expire within a day or so (and the
 * files go with a deleted channel). A copy posted in the log channel stays.
 */
async function keepFiles(log: { send(options: { content: string; files: AttachmentBuilder[]; allowedMentions: { parse: [] } }): Promise<unknown> }, name: string, files: readonly TranscriptFile[]) {
  const copies: AttachmentBuilder[] = [];
  // one deadline for all of them, so a slow connection can't hold the close up for long
  const signal = AbortSignal.timeout(30_000);
  for (const file of filesToKeep(files)) {
    if (signal.aborted) break;
    const data = await fetch(file.url, { signal })
      .then(async (res) => (res.ok ? Buffer.from(await res.arrayBuffer()) : null))
      .catch(() => null);
    if (data && data.length <= KEEP_BYTES_MAX) copies.push(new AttachmentBuilder(data, { name: file.name }));
  }
  if (!copies.length) return;
  const skipped = files.length - copies.length;
  await log
    .send({ content: `Files from **${name}**${skipped > 0 ? ` (${skipped} more too big or unavailable; see the links in the transcript)` : ""}`, files: copies, allowedMentions: { parse: [] } })
    .catch((err) => logger.warn({ err }, "ticket files could not be kept"));
}

/**
 * Discord allows a channel two renames in ten minutes, and discord.js waits out the rest of the ten minutes. The
 * rename gets a few seconds and is then left to finish on its own ("waiting"), so closing or reopening never hangs
 * on it.
 */
export async function renameChannel(
  channel: { setName(name: string, reason?: string): Promise<unknown> },
  name: string,
  reason: string,
  waitMs = 4000,
): Promise<"done" | "waiting" | "failed"> {
  let timer: NodeJS.Timeout | undefined;
  const done = channel.setName(name, reason).then(
    () => "done" as const,
    () => "failed" as const,
  );
  const late = new Promise<"waiting">((resolve) => {
    timer = setTimeout(() => resolve("waiting"), waitMs);
  });
  try {
    return await Promise.race([done, late]);
  } finally {
    clearTimeout(timer);
  }
}

function escapeHtml(s: string) {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export function buildTranscriptHtml(title: string, lines: string) {
  const body = escapeHtml(lines)
    .split("\n")
    .map((line) => `<div class="line">${line || "&nbsp;"}</div>`)
    .join("");
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><title>${escapeHtml(title)}</title>
<style>body{font-family:system-ui,sans-serif;background:#0b0f0c;color:#f3f6ef;padding:1rem;max-width:900px;margin:auto}
.line{padding:.35rem .5rem;border-bottom:1px solid #243028;font-size:14px;white-space:pre-wrap;word-break:break-word}</style></head>
<body><h1>${escapeHtml(title)}</h1>${body}</body></html>`;
}

function logChannelId(cached: Awaited<ReturnType<KnoxClient["guildConfig"]["get"]>>) {
  return cached.settings.features.ticketLogChannelId ?? cached.settings.logChannelId;
}

async function sendTranscriptBundle(
  guild: NonNullable<ChatInputCommandInteraction["guild"]>,
  client: KnoxClient,
  cached: Awaited<ReturnType<KnoxClient["guildConfig"]["get"]>>,
  row: TicketRow,
  name: string,
  transcript: { text: string; count: number; files?: TranscriptFile[] },
  summary: string,
  interactionUserTag: string,
  closedById: string,
): Promise<{ inLog: boolean }> {
  const fileName = `${name}-${new Date().toISOString().slice(0, 10)}.txt`;
  const htmlName = `${name}-${new Date().toISOString().slice(0, 10)}.html`;
  const txt = new AttachmentBuilder(Buffer.from(transcript.text, "utf8"), { name: fileName });
  const html = new AttachmentBuilder(Buffer.from(buildTranscriptHtml(name, transcript.text), "utf8"), { name: htmlName });

  const logId = logChannelId(cached);
  const found = logId ? await guild.channels.fetch(logId).catch(() => null) : null;
  const log = found && found.isTextBased() && !found.isDMBased() ? found : null;
  // an admins-only ticket is no news for the mods who read the log: not who opened it, not what it says, and so not who closed it either: that can be the opener
  const whole = audienceOf(row) === "staff" || (log !== null && onlyAdminsRead(log, cached.permissionRows));
  if (!whole) await log?.send({ content: `Ticket #${row.id} (admins only) closed`, allowedMentions: { parse: [] } }).catch(() => undefined);
  else await log?.send({ content: summary, files: [html, txt], allowedMentions: { parse: [] } }).catch(() => undefined);

  const opener = await client.users.fetch(row.openerId).catch(() => null);
  await opener
    ?.send({
      content: `Your ticket in **${guild.name}** was closed by ${interactionUserTag}.${transcript.count ? " Transcript attached." : ""}`,
      files: [html],
      allowedMentions: { parse: [] },
    })
    .catch(() => undefined);

  // last, so the opener's DM never waits on the copy (up to 30 s of downloads, then an upload of up to 8 MB); still
  // before the channel is deleted, while its files can be fetched. A message of its own, so files too big to send
  // never cost the transcript
  if (log && whole && transcript.files?.length) await keepFiles(log, name, transcript.files);
  return { inLog: whole };
}

export async function reopenTicket(
  client: KnoxClient,
  interaction: ChatInputCommandInteraction | MessageComponentInteraction,
  row: TicketRow,
) {
  const guild = interaction.guild;
  const channel = interaction.channel;
  if (!guild || !channel || !channel.isTextBased() || channel.isDMBased()) return;
  // only one Reopen does the work, however fast it's pressed twice
  const claimed = await client.db
    .update(tickets)
    .set({ open: true, claimedBy: null })
    .where(and(eq(tickets.id, row.id), eq(tickets.open, false)))
    .returning({ id: tickets.id });
  if (!claimed.length) {
    await interaction.reply({ content: "This ticket is already open.", ephemeral: true });
    return;
  }
  const cached = await client.guildConfig.get(guild.id);
  const adminsOnly = audienceOf(row) === "admins";
  const staffRoleIds = ticketStaffRoles(audienceOf(row), cached.permissionRows, guild);
  if (channel.isTextBased() && !channel.isDMBased() && !channel.isThread() && "permissionOverwrites" in channel) {
    // the type is given because discord.js can't tell a user from a role by a bare id it hasn't cached
    await channel.permissionOverwrites
      .edit(
        row.openerId,
        {
          ViewChannel: true,
          SendMessages: true,
          ReadMessageHistory: true,
          AttachFiles: true,
        },
        { type: OverwriteType.Member, reason: "Ticket reopened" },
      )
      .catch((err) => logger.warn({ err, channelId: channel.id }, "ticket opener could not be let back in"));
  }
  const base = row.topic ? row.topic.toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 20) : "ticket";
  const opener = await client.users.fetch(row.openerId).catch(() => null);
  const uname = opener?.username ?? "member";
  await renameChannel(channel, adminsOnly ? "admin-ticket" : `${base}-${uname}`.slice(0, 90).replace(/^closed-/, ""), "Ticket reopened");
  await interaction.reply({
    content: `Ticket reopened for ${opener ? `<@${row.openerId}>` : "the opener"}.${staffRoleIds.length ? ` ${staffRoleIds.map((id) => `<@&${id}>`).join(" ")}` : ""}`,
    allowedMentions: { users: [row.openerId], roles: staffRoleIds },
  });
}

export async function closeTicket(
  client: KnoxClient,
  interaction: ButtonInteraction | ChatInputCommandInteraction,
  row: TicketRow,
  reason = "",
) {
  const guild = interaction.guild;
  const channel = interaction.channel;
  if (!guild) return;
  const cached = await client.guildConfig.get(guild.id);
  let soft = cached.settings.features.ticketSoftClose ?? false;
  // only one Close does the work: a double click once sent the transcript and the DM twice
  const claimed = await client.db
    .update(tickets)
    .set({ open: false })
    .where(and(eq(tickets.id, row.id), eq(tickets.open, true)))
    .returning({ id: tickets.id });
  if (!claimed.length) {
    // a reply, never an edit: after the router's silent ack of the Close button, an edit would overwrite the
    // ticket's opening message (ack-guard turns this reply into a private follow-up)
    if (interaction.isRepliable()) await interaction.reply({ content: "This ticket is already closed.", ephemeral: true });
    return;
  }
  // the transcript and its files can take well over Discord's 3 s. Deferred here, the answer below is ZARU's own
  // message: left to the router's silent ack of the Close button, it would overwrite the ticket's opening message.
  // A failed defer must not stop the close itself
  if (interaction.isRepliable() && !interaction.replied) await interaction.deferReply({ ephemeral: soft || audienceOf(row) === "admins" }).catch(() => undefined);

  const name = channel && "name" in channel && channel.name ? channel.name : "ticket";
  const transcript =
    channel && channel.isTextBased() && !channel.isDMBased() ? await buildTranscript(channel as GuildTextBasedChannel) : null;
  const why = reason.trim() ? ` · reason: ${reason.trim().slice(0, 300)}` : "";
  const summary = `Ticket **${name}**${row.topic ? ` (${row.topic})` : ""} closed by ${interaction.user.tag} · opened by <@${row.openerId}>${row.claimedBy ? ` · claimed by <@${row.claimedBy}>` : ""} · ${transcript?.count ?? 0} messages${why}`;

  let saved = "Transcript saved.";
  if (transcript) {
    const { inLog } = await sendTranscriptBundle(guild, client, cached, row, name, transcript, summary, interaction.user.tag, interaction.user.id);
    if (!inLog) {
      // the channel is the only place its text is kept, so it is locked and never deleted
      soft = true;
      saved = "The transcript isn't in the log, because only admins may read it.";
    }
  }

  if (soft && channel && channel.isTextBased() && !channel.isDMBased() && !channel.isThread() && "permissionOverwrites" in channel) {
    await channel.permissionOverwrites
      .edit(row.openerId, { SendMessages: false }, { type: OverwriteType.Member, reason: "Ticket soft-closed" })
      .catch((err) => logger.warn({ err, channelId: channel.id }, "ticket opener could not be locked out"));
    const closedName = channel.name.startsWith("closed-") ? channel.name : `closed-${channel.name}`.slice(0, 90);
    await renameChannel(channel, closedName, "Ticket soft-closed");
    const embed = knoxEmbed(cached.settings.embedColor)
      .setTitle("Ticket closed")
      .setDescription(`${summary}\n\nChannel locked. Staff can **Reopen** or delete manually.`)
      .setTimestamp();
    await channel
      .send({
        embeds: [embed],
        components: [
          new ActionRowBuilder<ButtonBuilder>().addComponents(
            new ButtonBuilder().setCustomId(TICKET_REOPEN_ID).setLabel("Reopen").setStyle(ButtonStyle.Success),
          ),
        ],
      })
      .catch(() => undefined);
    if (interaction.isRepliable()) {
      if (interaction.deferred || interaction.replied) await interaction.editReply({ content: `Ticket closed and locked. ${saved}` });
      else await interaction.reply({ content: `Ticket closed and locked. ${saved}`, ephemeral: true });
    }
    return;
  }

  if (interaction.isRepliable()) {
    if (interaction.deferred || interaction.replied) {
      await interaction.editReply({ content: "Ticket closed. Transcript saved. Channel deleting in 5s." });
    } else {
      await interaction.reply({ content: "Ticket closed. Transcript saved. Channel deleting in 5s." });
    }
  }
  setTimeout(() => channel?.delete("ZARU ticket closed").catch(() => undefined), 5000);
}
