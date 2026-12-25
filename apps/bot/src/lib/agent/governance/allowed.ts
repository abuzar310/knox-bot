// The questions everything that calls Claude asks about a server's own settings, and what people are told when the
// answer is no. reach.ts puts them to this file through areas/control.ts, so it is loaded only with the AI's switch on.
import type { Guild, GuildBasedChannel } from "discord.js";
import { modeAllows, type AiServerMode, type AiUse } from "@knox/config";
import type { KnoxClient } from "../../../client.js";
import { loadGovernance, onList, policyFor, unknownLine } from "./policy-cache.js";

export const CHANNEL_CLOSED = "ZARU's AI stays out of this channel. Ask me somewhere else.";
const ALL_OFF = "This server keeps ZARU's AI off.";
const STAFF_ONLY = "This server keeps ZARU's AI for staff only.";
const NO_ACTIONS = "ZARU's actions are switched off in this server (`/ai mode`).";

/** why this mode doesn't allow that use; null when it does */
export function modeLine(mode: AiServerMode, use: AiUse): string | null {
  if (modeAllows(mode, use)) return null;
  return mode === "off" ? ALL_OFF : use === "staffActions" ? NO_ACTIONS : STAFF_ONLY;
}

/** why Claude isn't asked for this server, about this channel, for this; null when it may be */
export async function whyNot(guild: Guild, use: AiUse, channel: GuildBasedChannel | null): Promise<string | null> {
  const client = guild.client as KnoxClient;
  const governance = await loadGovernance(client, guild.id);
  if (!governance) return unknownLine(client, guild.id, use !== "memberAnswers");
  const policy = policyFor(guild, governance);
  if (channel && onList(policy.aiFreeChannelIds, guild, channel.id)) return CHANNEL_CLOSED;
  return modeLine(policy.mode, use);
}

export const mayAsk = async (guild: Guild, use: AiUse, channel: GuildBasedChannel | null): Promise<boolean> => (await whyNot(guild, use, channel)) === null;

/** an AI-free channel, for everyone; one of a server whose settings are unknown counts as one */
export async function isAiFree(channel: GuildBasedChannel): Promise<boolean> {
  const { guild } = channel;
  const governance = await loadGovernance(guild.client as KnoxClient, guild.id);
  return !governance || onList(policyFor(guild, governance).aiFreeChannelIds, guild, channel.id);
}
