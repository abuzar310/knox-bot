// What the knowledge base tells staff by itself, once a day: which saved answers are about to end, and after a week of
// watching a help channel, what ZARU would have answered there (knowledge.md §5.8, design-wave2.md §7.4). Nothing
// changes until an admin presses something; an answer without a press simply ends.
import { ActionRowBuilder, ButtonBuilder, ButtonStyle, MessageFlags, type ButtonInteraction, type Guild, type GuildTextBasedChannel } from "discord.js";
import type { KnoxClient } from "../../../client.js";
import { logger } from "../../../logger.js";
import { agentEnabledFor, guildAiPolicy } from "../flags.js";
import { discordCode } from "../resolve.js";
import { label } from "../sanitize.js";
import { isOthersText } from "../tools/read/kb.js";
import { NO_PINGS } from "../ui/cards.js";
import { helpChannelOf } from "./desk.js";
import { ADMINS_ONLY, GONE, KB_PREFIX, mayManage, runKnowledge } from "./run.js";
import { kbRuntime } from "./runtime.js";
import { titleOf } from "./search.js";
import { placeGone, setHelpChannel, staffChannelOf } from "./setup.js";
import type { KbEntry } from "./types.js";

const DAY = 86_400_000;
const END_HOURS = 48;
const MESSAGES_MAX = 10;
const WATCH_DAYS = 7;
/** channels ZARU has to ask Discord about, for each server and day */
const LOOKUPS_MAX = 50;

const button = (id: string, text: string, style = ButtonStyle.Secondary): ButtonBuilder => new ButtonBuilder().setCustomId(`${KB_PREFIX}${id}`).setLabel(text).setStyle(style);
const row = (...buttons: ButtonBuilder[]): ActionRowBuilder<ButtonBuilder>[] => [new ActionRowBuilder<ButtonBuilder>().addComponents(...buttons)];

async function staffChannelIn(client: KnoxClient, guild: Guild): Promise<GuildTextBasedChannel | null> {
  const config = await client.guildConfig.get(guild.id);
  // stand-in settings would say that nobody is staff
  if (config.degraded || !config.settings.moduleFlags.community || !guildAiPolicy(guild).agent) return null;
  return staffChannelOf(guild, await kbRuntime()!.store.settings.get(guild.id), config.settings, config.permissionRows);
}

/** one server's trouble never stops the others */
async function eachGuild(client: KnoxClient, ids: Iterable<string>, what: string, run: (guild: Guild) => Promise<void>): Promise<void> {
  for (const id of ids) {
    const guild = client.guilds.cache.get(id);
    if (guild) await run(guild).catch((err: unknown) => logger.warn({ err, guildId: id }, what));
  }
}

// ───────────────────────────────────────────────────────────── entries that end

export async function tellEnds(client: KnoxClient): Promise<void> {
  const store = kbRuntime()?.store;
  if (!store) return;
  const byGuild = new Map<string, KbEntry[]>();
  for (const entry of await store.ending(END_HOURS)) byGuild.set(entry.guildId, [...(byGuild.get(entry.guildId) ?? []), entry]);
  await eachGuild(client, byGuild.keys(), "staff could not be told which saved answers end: it is tried again tomorrow", async (guild) => {
    const channel = await staffChannelIn(client, guild);
    if (!channel) return;
    const entries = byGuild.get(guild.id)!;
    for (const entry of entries.slice(0, MESSAGES_MAX)) {
      await channel.send({
        content: `Answer #${entry.id} "${label(titleOf(entry), 100)}" ends <t:${Math.floor(entry.validUntil!.getTime() / 1000)}:R>.`,
        components: row(button(`keep:${entry.id}:30`, "Keep 30 days"), button(`keep:${entry.id}:0`, "Keep for good"), button(`end:${entry.id}`, "Let it end")),
        allowedMentions: NO_PINGS,
      });
      await store.reminded(guild.id, entry.id);
    }
    const more = entries.slice(MESSAGES_MAX);
    if (!more.length) return;
    await channel.send({ content: `${more.length} more end soon too: \`/kb list\` shows them.`, allowedMentions: NO_PINGS });
    for (const entry of more) await store.reminded(guild.id, entry.id);
  });
}

/** the buttons go, and what was decided stands there */
const settle = (press: ButtonInteraction<"cached">, what: string): Promise<unknown> =>
  press.message.edit({ content: `${press.message.content}\n-# ${what}, by <@${press.user.id}>`, components: [], allowedMentions: NO_PINGS }).catch((err: unknown) => logger.debug({ err }, "an answered question to staff could not be updated"));

/** [Keep 30 days] [Keep for good]: an ordinary change by whoever pressed, with Undo */
export async function pressKeep(press: ButtonInteraction<"cached">, client: KnoxClient, id: number, days: number): Promise<void> {
  if (!mayManage(client, press.member)) return void (await press.reply({ content: ADMINS_ONLY, flags: MessageFlags.Ephemeral }));
  await press.deferReply({ flags: MessageFlags.Ephemeral });
  const entry = await kbRuntime()?.store.get(press.guildId, id);
  if (!entry) return void (await press.editReply(GONE));
  const source = entry.sourceChannelId && entry.sourceMessageId ? { channelId: entry.sourceChannelId, messageId: entry.sourceMessageId } : null;
  const until = days ? new Date(Math.max(Date.now(), entry.validUntil?.getTime() ?? 0) + days * DAY).toISOString() : "none";
  await runKnowledge(press, {
    client,
    input: { action: "edit", id, until },
    origin: isOthersText({ ...entry, source }, press.user.id) ? { authorId: null, tainted: true, source: null } : null,
    then: async () => void (await settle(press, days ? `Kept ${days} more days` : "Kept for good")),
  });
}

export async function pressEnd(press: ButtonInteraction<"cached">, client: KnoxClient): Promise<void> {
  if (!mayManage(client, press.member)) return void (await press.reply({ content: ADMINS_ONLY, flags: MessageFlags.Ephemeral }));
  await press.deferUpdate();
  await settle(press, "It ends");
}

// ───────────────────────────────────────────────────────────── after a week of watching

/** a thread that is archived isn't in the cache; null: Discord doesn't have it any more; undefined: nobody can say */
async function channelFor(guild: Guild, id: string) {
  return guild.channels.cache.get(id) ?? guild.channels.fetch(id).catch((err: unknown) => (discordCode(err) === 10003 ? null : undefined));
}

export async function askToStart(client: KnoxClient): Promise<void> {
  const store = kbRuntime()?.store;
  if (!store || !agentEnabledFor("answer")) return;
  await eachGuild(client, await store.settings.guildIds(), "staff could not be asked about a help channel: it is tried again tomorrow", async (guild) => {
    const kb = await store.settings.get(guild.id);
    const due = kb.helpChannels.filter((one) => one.mode === "watch" && !one.askedAt && Date.now() - Date.parse(one.since) >= WATCH_DAYS * DAY);
    const channel = due.length ? await staffChannelIn(client, guild) : null;
    if (!channel) return;
    const would = (await store.questions.since(guild.id, WATCH_DAYS)).filter((one) => !one.posted && (one.outcome === "answered" || one.outcome === "quoted"));
    const askedIn = new Map<string, string | null>();
    for (const { channelId } of would) {
      if (askedIn.has(channelId) || askedIn.size >= LOOKUPS_MAX) continue;
      const place = await channelFor(guild, channelId);
      askedIn.set(channelId, place ? (helpChannelOf(kb, place)?.id ?? null) : null);
    }
    for (const { id } of due) {
      const n = would.filter((one) => askedIn.get(one.channelId) === id).length;
      const said = n ? `I would have answered ${n} question${n === 1 ? "" : "s"} in <#${id}> last week.` : `I watched <#${id}> for a week, and no saved answer fitted a question there yet.`;
      await channel.send({ content: said, components: row(button("show", "Show me"), button(`start:${id}`, "Start answering", ButtonStyle.Primary), button(`watch:${id}`, "Keep watching")), allowedMentions: NO_PINGS });
      // read again: an admin may have changed something meanwhile
      const now = await store.settings.get(guild.id);
      await store.settings.save(guild.id, { ...now, helpChannels: now.helpChannels.map((one) => (one.id === id ? { ...one, askedAt: new Date().toISOString() } : one)) }, "0");
    }
  });
}

/** [Start answering] and [Keep watching]: the same checks as /kb channel */
export async function pressStart(press: ButtonInteraction<"cached">, client: KnoxClient, channelId: string, start: boolean): Promise<void> {
  if (!mayManage(client, press.member)) return void (await press.reply({ content: ADMINS_ONLY, flags: MessageFlags.Ephemeral }));
  await press.deferReply({ flags: MessageFlags.Ephemeral });
  const say = (content: string) => press.editReply({ content, allowedMentions: NO_PINGS });
  const channel = press.guild.channels.cache.get(channelId);
  const kb = await kbRuntime()?.store.settings.get(press.guildId);
  // switched off meanwhile: an old button doesn't bring it back
  if (!channel || !kb?.helpChannels.some((one) => one.id === channelId)) return void (await say("That isn't a help channel any more."));
  if (!start) {
    await settle(press, "Still watching");
    return void (await say(`I keep watching <#${channelId}>. Start it any time with \`/kb channel\`.`));
  }
  const { ok, line } = await setHelpChannel(client, press.member, channel, "answer");
  if (ok) await settle(press, "Started");
  await say(line);
}

// ───────────────────────────────────────────────────────────── what was deleted while ZARU was away

/** questions and help channels whose channel is gone */
export async function sweepPlaces(client: KnoxClient): Promise<void> {
  const store = kbRuntime()?.store;
  if (!store) return;
  await eachGuild(client, [...client.guilds.cache.keys()], "questions from deleted channels could not be looked up", async (guild) => {
    const known = [...(await store.questions.channelIds(guild.id)), ...(await store.settings.get(guild.id)).helpChannels.map((one) => one.id)];
    const unsure = [...new Set(known)].filter((id) => !guild.channels.cache.has(id));
    for (const id of unsure.slice(0, LOOKUPS_MAX)) if ((await channelFor(guild, id)) === null) await placeGone(guild.id, id);
  });
}
