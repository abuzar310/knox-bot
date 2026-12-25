// The "here is what I understand about your server" post, with the buttons that act on it.
import { createHash } from "node:crypto";
import { ActionRowBuilder, ButtonBuilder, ButtonStyle, type Guild } from "discord.js";
import type { KnoxClient } from "../../../client.js";
import { knoxEmbed } from "../../../interactions/embed.js";
import { analyzeServer, channelsFor, type Analysis, PURPOSES, type Purpose, type TidyAction } from "../../../lib/server-brain.js";
import { scanGuild, type ServerSnapshot } from "../../../lib/server-scan.js";

export const SETUP_AUTO_ID = "knox:setup:auto";
export const TIDY_ID = "knox:setup:tidy";
const BRAIN_TTL_MS = 60 * 60_000;

export type Brain = { snapshot: ServerSnapshot; analysis: Analysis; at: number };

/** scans and analyses, remembering the result for an hour so the buttons can act on it */
export async function thinkAbout(client: KnoxClient, guild: Guild, force = false): Promise<Brain> {
  const cached = client.serverBrain.get(guild.id);
  if (cached && !force && Date.now() - cached.at < BRAIN_TTL_MS) return cached;
  const snapshot = await scanGuild(guild);
  const analysis = await analyzeServer(snapshot, guild);
  const brain: Brain = { snapshot, analysis, at: Date.now() };
  client.serverBrain.set(guild.id, brain);
  return brain;
}

/**
 * the tidy-up plans as they were posted, keyed by guild and a fingerprint carried in the button's id. The Tidy button
 * applies exactly the plan its report showed; a newer scan (or a restart) never swaps in a plan nobody has seen.
 */
const shownTidy = new Map<string, { plan: TidyAction[]; at: number }>();

export function tidyPlanKey(plan: readonly TidyAction[]): string {
  return createHash("sha256").update(JSON.stringify(plan)).digest("hex").slice(0, 16);
}

function rememberShownTidy(guildId: string, plan: TidyAction[]): string {
  const now = Date.now();
  for (const [key, shown] of shownTidy) if (now - shown.at >= BRAIN_TTL_MS) shownTidy.delete(key);
  const key = tidyPlanKey(plan);
  shownTidy.set(`${guildId}:${key}`, { plan, at: now });
  return key;
}

/** the plan the pressed Tidy button was posted with, taken so a second press can't apply it twice; null when expired */
export function takeShownTidy(guildId: string, customId: string): TidyAction[] | null {
  const key = customId.startsWith(`${TIDY_ID}:`) ? customId.slice(TIDY_ID.length + 1) : "";
  const shown = shownTidy.get(`${guildId}:${key}`);
  if (!key || !shown) return null;
  shownTidy.delete(`${guildId}:${key}`);
  return Date.now() - shown.at < BRAIN_TTL_MS ? shown.plan : null;
}

/** true for the Tidy button, including ones posted before the plan fingerprint was added */
export function isTidyButton(customId: string): boolean {
  return customId === TIDY_ID || customId.startsWith(`${TIDY_ID}:`);
}

const LABEL: Record<Purpose, string> = {
  welcome: "Welcome",
  rules: "Rules",
  announcements: "Announcements",
  general: "General chat",
  logs: "Logs",
  staff: "Staff",
  support: "Support",
  suggestions: "Suggestions",
  media: "Media",
  "bot-commands": "Bot commands",
  introductions: "Introductions",
  events: "Events",
  music: "Music",
  voice: "Voice",
  other: "Other",
};

export function reportMessage(guild: Guild, brain: Brain, color: string, extraLines: string[] = []) {
  const { snapshot, analysis } = brain;
  const groups: string[] = [];
  for (const purpose of PURPOSES) {
    const list = channelsFor(snapshot, analysis, purpose, ["text", "announcement", "forum", "voice", "stage"]);
    if (!list.length || purpose === "voice") continue;
    groups.push(`**${LABEL[purpose]}:** ${list.slice(0, 6).map((c) => `<#${c.id}>`).join(" ")}${list.length > 6 ? ` +${list.length - 6}` : ""}`);
  }
  const voice = snapshot.channels.filter((c) => c.kind === "voice" || c.kind === "stage").length;
  const staff = analysis.staffRoleIds.slice(0, 6).map((id) => `<@&${id}>`).join(" ");
  const embed = knoxEmbed(color)
    .setTitle(`What I understand about ${guild.name}`)
    .setDescription(
      [
        analysis.summary || `${snapshot.memberCount.toLocaleString()} members, ${snapshot.channels.length} channels in ${snapshot.categories.length} categories, ${snapshot.roles.length} roles.`,
        "",
        ...groups,
        voice ? `**Voice:** ${voice} channel${voice === 1 ? "" : "s"}` : "",
        staff ? `**Staff roles:** ${staff}` : "**Staff roles:** none found",
        snapshot.bots.length ? `**Other bots:** ${snapshot.bots.slice(0, 8).join(", ")}${snapshot.bots.length > 8 ? "…" : ""}` : "",
        snapshot.automodRules.length ? `**Discord AutoMod:** ${snapshot.automodRules.length} rule${snapshot.automodRules.length === 1 ? "" : "s"}` : "",
        ...extraLines,
      ]
        .filter((l) => l !== "")
        .join("\n")
        .slice(0, 4000),
    )
    .setFooter({ text: `${analysis.source === "ai" ? "Read with AI" : "Read with rules"} · ${snapshot.channels.length} channels · ${snapshot.roles.length} roles` });
  if (analysis.issues.length) embed.addFields({ name: "What I'd fix", value: analysis.issues.map((i) => `• ${i}`).join("\n").slice(0, 1024) });
  if (analysis.tidy.length) {
    const creates = analysis.tidy.filter((t) => t.action === "create_channel").map((t) => `create #${t.action === "create_channel" ? t.name : ""}`);
    const moves = analysis.tidy.filter((t) => t.action === "categorize").length;
    embed.addFields({ name: "Tidy-up plan", value: [...creates, moves ? `put ${moves} stray channel${moves === 1 ? "" : "s"} under categories` : ""].filter(Boolean).join(", ").slice(0, 1024) });
  }
  const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder().setCustomId(SETUP_AUTO_ID).setLabel("Set up everything").setStyle(ButtonStyle.Success).setEmoji("⚡"),
  );
  if (analysis.tidy.length) {
    const key = rememberShownTidy(guild.id, analysis.tidy);
    row.addComponents(new ButtonBuilder().setCustomId(`${TIDY_ID}:${key}`).setLabel("Tidy up channels").setStyle(ButtonStyle.Primary).setEmoji("🧹"));
  }
  return { embeds: [embed], components: [row] };
}
