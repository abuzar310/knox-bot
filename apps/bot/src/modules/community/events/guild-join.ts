// When ZARU arrives (and once for servers it was already in), it reads the whole server and posts what it
// understands, with one button to set everything up and one to tidy the channels.
import { ChannelType, Events, PermissionFlagsBits, type Guild, type TextChannel } from "discord.js";
import { settingsPatchTouches } from "@knox/config";
import type { KnoxBoundEvent } from "../../../types.js";
import type { KnoxClient } from "../../../client.js";
import { persistGuildSettings } from "../../../config/save-settings.js";
import { logger } from "../../../logger.js";
import { reportMessage, thinkAbout, type Brain } from "../lib/server-report.js";

export { SETUP_AUTO_ID } from "../lib/server-report.js";

/** the system channel, else the top-most text channel everyone can read (hidden staff channels only as a last resort) */
function somewhereToTalk(guild: Guild): TextChannel | null {
  const me = guild.members.me;
  if (!me) return null;
  const ok = (c: TextChannel) => c.permissionsFor(me).has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.EmbedLinks]);
  const system = guild.systemChannel;
  if (system && ok(system)) return system;
  const candidates = guild.channels.cache.filter((c): c is TextChannel => c.type === ChannelType.GuildText && ok(c));
  const isPublic = (c: TextChannel) => c.permissionsFor(guild.roles.everyone).has(PermissionFlagsBits.ViewChannel);
  return (candidates.sort((a, b) => Number(isPublic(b)) - Number(isPublic(a)) || a.rawPosition - b.rawPosition).first() as TextChannel | undefined) ?? null;
}

/**
 * the report as anyone in the channel may read it: channels @everyone can't see are left out of the lists, and
 * an AI summary or issue line that names one (or a category holding only hidden channels) is dropped. The
 * buttons still act on the full report remembered by thinkAbout.
 */
export function publicReport(brain: Brain): Brain {
  const { snapshot, analysis } = brain;
  const hidden = snapshot.channels.filter((c) => !c.everyoneCanView);
  if (!hidden.length) return brain;
  const hiddenIds = new Set(hidden.map((c) => c.id));
  const visibleParents = new Set(snapshot.channels.filter((c) => c.everyoneCanView).map((c) => c.parentId));
  const hiddenCategories = snapshot.categories.filter(
    (cat) => !visibleParents.has(cat.id) && hidden.some((c) => c.parentId === cat.id),
  );
  // very short names ("a", "ok") would match nearly any sentence
  const names = [...hidden.map((c) => c.name), ...hiddenCategories.map((c) => c.name)]
    .map((n) => n.toLowerCase().trim())
    .filter((n) => n.length >= 3);
  const ids = [...hiddenIds, ...hiddenCategories.map((c) => c.id)];
  const namesHidden = (text: string) => {
    const t = text.toLowerCase();
    return ids.some((id) => t.includes(id)) || names.some((n) => t.includes(n));
  };
  return {
    ...brain,
    analysis: {
      ...analysis,
      summary: namesHidden(analysis.summary) ? "" : analysis.summary,
      purposes: Object.fromEntries(Object.entries(analysis.purposes).filter(([id]) => !hiddenIds.has(id))),
      issues: analysis.issues.filter((line) => !namesHidden(line)),
    },
  };
}

/** reads the server and posts the report; remembers that it did, so it happens once per server */
export async function introduce(client: KnoxClient, guild: Guild) {
  const channel = somewhereToTalk(guild);
  if (!channel) return false;
  const cached = await client.guildConfig.get(guild.id);
  // the report and its buttons belong to the community module: a server that switched it off gets nothing
  if (cached.degraded || !cached.settings.moduleFlags.community) return false;
  // the stored "already posted" mark can't be read, so it couldn't be saved either: posting would repeat every boot
  if (settingsPatchTouches({ features: { brainReportAt: "" } }, cached.badKeys ?? []).length) return false;
  const brain = await thinkAbout(client, guild, true);
  await channel.send({
    content: "Thanks for having me. I read the whole server; here is what I understand. One press sets everything up, the other tidies the channels. `/setup scan` repeats this any time.",
    ...reportMessage(guild, publicReport(brain), cached.settings.embedColor),
  });
  await persistGuildSettings(client, guild.id, { ...cached.settings, features: { ...cached.settings.features, brainReportAt: new Date().toISOString() } });
  return true;
}

export const guildJoinPromptEvent: KnoxBoundEvent = {
  name: Events.GuildCreate,
  async execute(...args: unknown[]) {
    const guild = args[0] as Guild;
    const client = guild.client as KnoxClient;
    // the member and channel caches fill a moment after the join event
    await new Promise((resolve) => setTimeout(resolve, 3_000));
    await introduce(client, guild).catch((err) => logger.warn({ err, guildId: guild.id }, "introduction failed"));
  },
};

/** servers ZARU was already in before this existed get their report once, a minute after boot */
export const introduceExistingEvent: KnoxBoundEvent = {
  name: Events.ClientReady,
  once: true,
  async execute(...args: unknown[]) {
    const client = args[0] as KnoxClient;
    setTimeout(() => {
      void (async () => {
        for (const guild of client.guilds.cache.values()) {
          const cached = await client.guildConfig.get(guild.id);
          if (cached.degraded || !cached.settings.moduleFlags.community || cached.settings.features.brainReportAt) continue;
          await introduce(client, guild).catch((err) => logger.warn({ err, guildId: guild.id }, "introduction failed"));
        }
      })();
    }, 60_000).unref();
  },
};
