// Opening a ticket: the panel's button or topic menu asks for a short reason in a pop-up, then the private channel
// is created with that reason as its first message and the staff rank roles pinged.
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  ModalBuilder,
  OverwriteType,
  PermissionFlagsBits,
  StringSelectMenuBuilder,
  TextInputBuilder,
  TextInputStyle,
  type ButtonInteraction,
  type EmbedBuilder,
  type Guild,
  type GuildBasedChannel,
  type GuildMember,
  type GuildTextBasedChannel,
  type Message,
  type ModalSubmitInteraction,
  type PartialMessage,
  type StringSelectMenuInteraction,
  type User,
} from "discord.js";
import { and, eq } from "drizzle-orm";
import { tickets } from "@knox/db";
import type { FeatureConfig, GuildSettings } from "@knox/config";
import { hasMinRank } from "@knox/shared";
import type { KnoxClient } from "../../../client.js";
import { knoxEmbed } from "../../../interactions/embed.js";
import { streamChannelId } from "../../../lib/log-target.js";
import { logger } from "../../../logger.js";
import { resolveKnoxRank } from "../../../permissions/resolve.js";
import type { PermissionRoleRow } from "../../../types.js";

export const TICKET_OPEN_ID = "knox:ticket:open";
export const TICKET_CLOSE_ID = "knox:ticket:close";
export const TICKET_CLAIM_ID = "knox:ticket:claim";
export const TICKET_REOPEN_ID = "knox:ticket:reopen";
export const TICKET_TOPIC_ID = "knox:ticket:topic";
const MODAL_PREFIX = "knox:ticket:modal:";

export type TicketTopic = FeatureConfig["ticketTopics"][number];

export function ticketModalId(topicIndex: number) {
  return `${MODAL_PREFIX}${topicIndex}`;
}

export function parseTicketModalId(customId: string): number | null {
  if (!customId.startsWith(MODAL_PREFIX)) return null;
  const n = Number(customId.slice(MODAL_PREFIX.length));
  return Number.isInteger(n) && n >= -1 ? n : null;
}

/** the panel's control: a topic menu when topics exist, a single button otherwise */
export function panelComponents(topics: TicketTopic[]) {
  if (topics.length) {
    const menu = new StringSelectMenuBuilder()
      .setCustomId(TICKET_TOPIC_ID)
      .setPlaceholder("What is your ticket about?")
      .addOptions(
        topics.slice(0, 25).map((t, i) => ({
          label: t.name.slice(0, 100),
          value: String(i),
          ...(t.description ? { description: t.description.slice(0, 100) } : {}),
          ...(t.emoji ? { emoji: t.emoji } : {}),
        })),
      );
    return [new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(menu)];
  }
  return [new ActionRowBuilder<ButtonBuilder>().addComponents(new ButtonBuilder().setCustomId(TICKET_OPEN_ID).setLabel("Open ticket").setStyle(ButtonStyle.Primary).setEmoji("🎫"))];
}

export async function countOpenTickets(client: KnoxClient, guildId: string, userId: string) {
  const rows = await client.db
    .select({ id: tickets.id })
    .from(tickets)
    .where(and(eq(tickets.guildId, guildId), eq(tickets.openerId, userId), eq(tickets.open, true)));
  return rows.length;
}

/** @deprecated use countOpenTickets against maxOpenTicketsPerUser */
export async function openTicketOf(client: KnoxClient, guildId: string, userId: string) {
  const [row] = await client.db
    .select()
    .from(tickets)
    .where(and(eq(tickets.guildId, guildId), eq(tickets.openerId, userId), eq(tickets.open, true)))
    .limit(1);
  return row ?? null;
}

/** why this person can open no ticket right now, or null */
export async function ticketLimitBlock(client: KnoxClient, guildId: string, userId: string) {
  const cached = await client.guildConfig.get(guildId);
  const max = cached.settings.features.maxOpenTicketsPerUser ?? 1;
  const open = await countOpenTickets(client, guildId, userId);
  if (open >= max) {
    return `You already have **${open}** open ticket${open === 1 ? "" : "s"} (max **${max}**). Close one before opening another.`;
  }
  return null;
}

/** asks what the ticket is about (topicIndex -1 = no topic) */
export async function openTicketModal(interaction: ButtonInteraction | StringSelectMenuInteraction, client: KnoxClient, topicIndex: number) {
  const guild = interaction.guild;
  if (!guild) return;
  const cached = await client.guildConfig.get(guild.id);
  if (!cached.settings.features.ticketCategoryId) {
    await interaction.reply({ content: "Tickets are not set up. An admin must run `/ticket panel`.", ephemeral: true });
    return;
  }
  const limitMsg = await ticketLimitBlock(client, guild.id, interaction.user.id);
  if (limitMsg) {
    await interaction.reply({ content: limitMsg, ephemeral: true });
    return;
  }
  const topic = topicIndex >= 0 ? cached.settings.features.ticketTopics[topicIndex] : undefined;
  const modal = new ModalBuilder()
    .setCustomId(ticketModalId(topic ? topicIndex : -1))
    .setTitle((topic ? `${topic.name} ticket` : "Open a ticket").slice(0, 45))
    .addComponents(
      new ActionRowBuilder<TextInputBuilder>().addComponents(
        new TextInputBuilder()
          .setCustomId("reason")
          .setLabel("What do you need help with?")
          .setStyle(TextInputStyle.Paragraph)
          .setRequired(true)
          .setMinLength(5)
          .setMaxLength(500),
      ),
    );
  await interaction.showModal(modal);
}

function slug(value: string) {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 20) || "ticket";
}

/** who works on a ticket: all staff, or only admins (a complaint about a moderator) */
export type TicketAudience = "staff" | "admins";
export const audienceOf = (row: { audience: string }): TicketAudience => (row.audience === "admins" ? "admins" : "staff");

/** the roles that see a ticket and are pinged in it */
export function ticketStaffRoles(audience: TicketAudience, rows: readonly PermissionRoleRow[], guild: Guild): string[] {
  const staff = rows.filter((r) => r.rank === "admin" || (audience === "staff" && r.rank === "mod")).map((r) => r.roleId);
  return [...new Set(staff)].filter((id) => guild.roles.cache.has(id));
}

/** may claim, close and reopen it. For an admins ticket only the rank counts: Manage Channels alone isn't enough */
export function mayWorkOn(row: { audience: string }, member: GuildMember, rows: readonly PermissionRoleRow[]): boolean {
  if (audienceOf(row) === "admins") return hasMinRank(resolveKnoxRank(member, rows as PermissionRoleRow[], { guessFromNames: false }), "admin");
  return member.permissions.has(PermissionFlagsBits.ManageChannels) || hasMinRank(resolveKnoxRank(member, rows as PermissionRoleRow[]), "mod");
}

export const ADMINS_ONLY_TICKET = "Only an admin can do this in an admins-only ticket.";

/** nobody below admin can open this channel; false when that can't be said for sure */
export function onlyAdminsRead(channel: GuildBasedChannel, rows: readonly PermissionRoleRow[]): boolean {
  const { guild } = channel;
  // Discord hides the list of who sees a channel from a bot that doesn't see it itself
  if (channel.isThread() || !guild.members.me || !channel.permissionsFor(guild.members.me).has(PermissionFlagsBits.ViewChannel)) return false;
  const admin = (member: GuildMember): boolean => member.user.bot || hasMinRank(resolveKnoxRank(member, rows as PermissionRoleRow[], { guessFromNames: false }), "admin");
  for (const role of guild.roles.cache.values()) {
    if ((role.managed && role.tags?.botId) || role.permissions.has(PermissionFlagsBits.Administrator)) continue;
    if (rows.some((r) => r.roleId === role.id && (r.rank === "admin" || r.rank === "owner"))) continue;
    if (channel.permissionsFor(role)?.has(PermissionFlagsBits.ViewChannel) !== false) return false;
  }
  for (const overwrite of channel.permissionOverwrites.cache.values()) {
    if (overwrite.type !== OverwriteType.Member || !overwrite.allow.has(PermissionFlagsBits.ViewChannel)) continue;
    const member = guild.members.cache.get(overwrite.id);
    if (!member || !admin(member)) return false;
  }
  return true;
}

/** channels of admins-only tickets, closed ones too, so what is edited or deleted there isn't copied to a log mods read */
let adminTickets: Promise<Set<string>> | null = null;

export async function isAdminTicket(client: KnoxClient, channelId: string): Promise<boolean> {
  adminTickets ??= Promise.resolve(client.db.select({ channelId: tickets.channelId }).from(tickets).where(eq(tickets.audience, "admins"))).then((rows) => new Set(rows.map((row) => row.channelId)));
  return (await adminTickets.catch((err: unknown) => {
    adminTickets = null;
    throw err;
  })).has(channelId);
}

/** what stands in an admins-only ticket goes to no log that others can open */
export async function mayCopy(client: KnoxClient, from: Message["channel"] | PartialMessage["channel"], log: GuildBasedChannel): Promise<boolean> {
  const { settings, permissionRows } = await client.guildConfig.get(log.guild.id);
  // a thread in a ticket is as private as the ticket
  const place = "isThread" in from && from.isThread() && from.parentId ? { id: from.parentId, parentId: from.parent?.parentId ?? null } : { id: from.id, parentId: "parentId" in from ? from.parentId : null };
  const isTicket = await isAdminTicket(client, place.id).catch((err: unknown) => {
    logger.warn({ err, channelId: from.id }, "nobody can say whether this is an admins-only ticket: one in the ticket category counts as one");
    return place.parentId !== null && place.parentId === settings.features.ticketCategoryId;
  });
  return !isTicket || onlyAdminsRead(log, permissionRows);
}

/** the words of a message may stand in the mod log: not those of an admins-only ticket, when others read the log */
export async function mayQuote(message: Message<true>, settings: GuildSettings): Promise<boolean> {
  const id = streamChannelId(settings, "mod");
  const log = id ? await message.guild.channels.fetch(id).catch(() => null) : null;
  return !log || mayCopy(message.client as KnoxClient, message.channel, log);
}

export function forgetAdminTicketsForTests() {
  adminTickets = null;
}

export type OpenTicketInput = {
  topic: TicketTopic | null;
  /** the member's own words */
  reason: string;
  /** shown under them: where they asked, what ZARU answered */
  extra?: EmbedBuilder[];
  audience?: TicketAudience;
};

/** the one way a ticket is opened: the channel, its first message with a ping, and the row. Limits are the caller's to check */
export async function openTicket(client: KnoxClient, guild: Guild, opener: User, input: OpenTicketInput): Promise<{ ok: true; channelId: string; ticketId: number | null } | { ok: false; message: string }> {
  const { topic, reason, extra = [], audience = "staff" } = input;
  const cached = await client.guildConfig.get(guild.id);
  const categoryId = cached.settings.features.ticketCategoryId;
  if (!categoryId) return { ok: false, message: "Tickets are not set up any more." };
  const adminsOnly = audience === "admins";
  // the opener, the bot, and the ticket's staff roles can see it
  const staffRoleIds = ticketStaffRoles(audience, cached.permissionRows, guild);
  // a failure here (no Manage Channels, a deleted or full category, the database) must still answer the member,
  // or they are left looking at "thinking…"
  let channel: GuildTextBasedChannel | null = null;
  let row: typeof tickets.$inferSelect | undefined;
  try {
    channel = await guild.channels.create({
      // the name and topic of an admins ticket name nobody: they also stand in Discord's audit log
      name: adminsOnly ? "admin-ticket" : `${topic ? slug(topic.name) : "ticket"}-${opener.username}`.slice(0, 90),
      type: ChannelType.GuildText,
      parent: categoryId,
      topic: adminsOnly ? "Ticket · admins only" : `Ticket · ${opener.tag} (${opener.id})${topic ? ` · ${topic.name}` : ""}`.slice(0, 1024),
      permissionOverwrites: [
        { id: guild.id, deny: [PermissionFlagsBits.ViewChannel] },
        {
          id: opener.id,
          allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.ReadMessageHistory, PermissionFlagsBits.AttachFiles],
        },
        {
          id: client.user!.id,
          allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.ManageChannels, PermissionFlagsBits.ReadMessageHistory],
        },
        ...staffRoleIds.map((roleId) => ({
          id: roleId,
          allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.ReadMessageHistory, PermissionFlagsBits.AttachFiles],
        })),
      ],
    });
    [row] = await client.db
      .insert(tickets)
      .values({ guildId: guild.id, channelId: channel.id, openerId: opener.id, topic: topic?.name ?? null, reason: reason || null, ...(adminsOnly ? { audience } : {}) })
      .returning();
    if (adminsOnly) (await adminTickets?.catch(() => null))?.add(channel.id);
  } catch (err) {
    logger.warn({ err, guildId: guild.id }, "ticket could not be created");
    // a channel without its ticket row would be a ticket nobody can close
    await channel?.delete("Ticket could not be saved").catch(() => undefined);
    return { ok: false, message: "I couldn't create your ticket. Staff may need to check my **Manage Channels** permission and the ticket category (it may be full or gone). Please try again later." };
  }
  const embed = knoxEmbed(cached.settings.embedColor)
    .setTitle(`${topic?.emoji ? `${topic.emoji} ` : ""}${topic?.name ?? "Ticket"} #${row?.id ?? ""}${adminsOnly ? " · admins only" : ""}`.trim())
    .setDescription(reason || "*(no details given)*")
    .setFooter({ text: `Opened by ${opener.tag}` })
    .setTimestamp();
  await channel
    .send({
      content: `${opener} opened a ticket.${staffRoleIds.length ? ` ${staffRoleIds.map((id) => `<@&${id}>`).join(" ")}` : ""}`,
      embeds: [embed, ...extra],
      components: [
        new ActionRowBuilder<ButtonBuilder>().addComponents(
          new ButtonBuilder().setCustomId(TICKET_CLAIM_ID).setLabel("Claim").setStyle(ButtonStyle.Secondary),
          new ButtonBuilder().setCustomId(TICKET_CLOSE_ID).setLabel("Close").setStyle(ButtonStyle.Danger),
        ),
      ],
      allowedMentions: { users: [opener.id], roles: staffRoleIds },
    })
    .catch((err) => logger.warn({ err, guildId: guild.id }, "ticket's first message could not be posted"));
  return { ok: true, channelId: channel.id, ticketId: row?.id ?? null };
}

/** the reason modal came back */
export async function createTicketFromModal(interaction: ModalSubmitInteraction, client: KnoxClient, topicIndex: number) {
  const guild = interaction.guild;
  if (!guild) return;
  const cached = await client.guildConfig.get(guild.id);
  if (!cached.settings.features.ticketCategoryId) {
    await interaction.reply({ content: "Tickets are not set up any more.", ephemeral: true });
    return;
  }
  const limitMsg = await ticketLimitBlock(client, guild.id, interaction.user.id);
  if (limitMsg) {
    await interaction.reply({ content: limitMsg, ephemeral: true });
    return;
  }
  const topic = topicIndex >= 0 ? (cached.settings.features.ticketTopics[topicIndex] ?? null) : null;
  let reason = "";
  try {
    reason = interaction.fields.getTextInputValue("reason").trim().slice(0, 500);
  } catch {
    reason = "";
  }
  await interaction.deferReply({ ephemeral: true });
  const opened = await openTicket(client, guild, interaction.user, { topic, reason });
  await interaction.editReply(opened.ok ? `Ticket created: <#${opened.channelId}>` : opened.message).catch((err) => logger.debug({ err, guildId: guild.id }, "a ticket's opener could not be answered"));
}
