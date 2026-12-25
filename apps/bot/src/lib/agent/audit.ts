// Every Discord write ZARU's AI makes carries a reason that starts with the agent tag, so Discord's audit log, the
// mod log and anti-nuke can see whose authority ran it (design.md §1.9 "Audit", §4.3). Also the mod-log embed for a
// batch of AI steps and the owner alert after an alarm change.
import { EmbedBuilder, type Guild } from "discord.js";
import type { GuildSettings } from "@knox/config";
import { postLog } from "../log-target.js";
import { logger } from "../../logger.js";
import { cleanText, cut } from "./sanitize.js";
import type { VelocityKind } from "./types.js";

/** Discord's own limit on an audit-log reason */
export const AUDIT_REASON_MAX = 512;
/** the tag never takes more than this, so a step's own reason always fits after it */
export const AGENT_TAG_MAX = 80;
/** how much of a step's own reason follows the tag */
export const STEP_REASON_MAX = 200;
export const AGENT_TAG_PREFIX = "ZARU AI · ";

const ID = /^\d{17,20}$/;

/** "ZARU AI · <askerId>[ · ok <approverId>][ · p:<plan>] · t:<turn>" (≤ 80 chars); always the start of a Discord reason */
export function agentTag(input: { askerId: string; approverId?: string | null; planId?: string | null; turnId: string }): string {
  const asker = ID.test(input.askerId) ? input.askerId : "0";
  let tag = `${AGENT_TAG_PREFIX}${asker}`;
  if (input.approverId && input.approverId !== input.askerId && ID.test(input.approverId)) tag += ` · ok ${input.approverId}`;
  const plan = input.planId?.replace(/[^a-z0-9]/gi, "").slice(0, 16);
  if (plan) tag += ` · p:${plan}`;
  const turn = input.turnId.replace(/[^a-z0-9]/gi, "");
  // the turn id is the least needed part: it is shortened, then left out, before anything else
  const room = AGENT_TAG_MAX - tag.length - " · t:".length;
  if (turn && room >= 4) tag += ` · t:${turn.slice(0, room)}`;
  return tag.slice(0, AGENT_TAG_MAX);
}

/** a step's own reason as it follows the tag: cleaned, on one line, and without the "·" that separates the tag's parts */
export function reasonText(reason: string | null | undefined): string {
  return cleanText(reason ?? "", Infinity).replace(/·/g, "-").replace(/\s+/g, " ").trim();
}

/** tag + " · " + the reason, cleaned and cut to 200 characters; ≤ 512 in all */
export function auditReason(tag: string, reason?: string | null): string {
  const head = tag.slice(0, AGENT_TAG_MAX);
  const own = reasonText(reason);
  if (!own) return head;
  return cut(`${head} · ${cut(own, STEP_REASON_MAX)}`, AUDIT_REASON_MAX);
}

const TAG_AT_START = /^ZARU AI · (\d{17,20})(?=$| )/;

/** the asker id when a Discord audit reason starts with agentTag(); anti-nuke counts and punishes that person */
export function requesterFromAuditReason(reason: string | null): string | null {
  if (!reason) return null;
  return TAG_AT_START.exec(reason)?.[1] ?? null;
}

// The agent's Discord writes under way. A tag is only text, so an audit-log entry counts as the agent's only when it
// matches a write the agent is really making.
type AgentWrite = { tag: string; ids: Set<string>; endedAt: number | null; about: AgentWriteInfo };
/** startedAt: when the step was counted against the agent's own limits; freshOnly: the kinds it does only to accounts that count as fresh there; ownUnused: as in Prepared */
export type AgentWriteInfo = { startedAt?: number; freshOnly?: ReadonlySet<VelocityKind>; ownUnused?: boolean };
const agentWrites = new Set<AgentWrite>();
/** Discord reports a write a moment after it ran */
const WRITE_ECHO_MS = 30_000;

function dropOldWrites(now: number): void {
  for (const write of agentWrites) if (write.endedAt !== null && now - write.endedAt > WRITE_ECHO_MS) agentWrites.delete(write);
}

/** a step starts writing to Discord with this tag, on these targets; call the returned function when it ends, with the ids it created */
export function beginAgentWrite(tag: string, targetIds: Iterable<string>, about: AgentWriteInfo = {}): (createdIds?: Iterable<string>) => void {
  dropOldWrites(Date.now());
  const write: AgentWrite = { tag, ids: new Set(targetIds), endedAt: null, about };
  agentWrites.add(write);
  return (createdIds = []) => {
    for (const id of createdIds) write.ids.add(id);
    write.endedAt = Date.now();
  };
}

/**
 * Whose authority made this audit-log entry of ZARU's: the tag's first id, when an agent write with that tag is under
 * way (or ended under 30 seconds ago) and acts on the entry's target. Null for every other entry. `creates`: the entry
 * reports something new, whose id nobody knows before Discord answers, so the write itself is enough.
 */
export function requesterOfAgentWrite(entry: AuditEntry, now = Date.now()): string | null {
  return agentWriteOf(entry, now)?.requesterId ?? null;
}

type AuditEntry = { reason: string | null; targetId?: string | null; creates?: boolean };

/** requesterOfAgentWrite with what the step said about itself when it began */
export function agentWriteOf(entry: AuditEntry, now = Date.now()): (AgentWriteInfo & { requesterId: string }) | null {
  const { reason, targetId } = entry;
  if (!reason || !requesterFromAuditReason(reason)) return null;
  dropOldWrites(now);
  for (const write of agentWrites) {
    if (reason !== write.tag && !reason.startsWith(`${write.tag} · `)) continue;
    if (targetId && !entry.creates && !write.ids.has(targetId)) continue;
    const requesterId = requesterFromAuditReason(write.tag);
    return requesterId ? { ...write.about, requesterId } : null;
  }
  return null;
}

/** the agent tag a reason starts with (everything before the step's own " · reason"), or null */
export function tagOfAuditReason(reason: string | null): string | null {
  if (!reason || !TAG_AT_START.test(reason)) return null;
  // the tag is built from ids and short base36 ids only, so its parts are easy to tell from a free-text reason
  const parts = reason.split(" · ");
  const kept: string[] = [parts[0]!, parts[1]!];
  for (const part of parts.slice(2)) {
    if (!/^(ok \d{17,20}|p:[a-z0-9]{1,16}|t:[a-z0-9]{1,40})$/i.test(part)) break;
    kept.push(part);
    // the turn is the tag's last part
    if (/^t:/i.test(part)) break;
  }
  return kept.join(" · ");
}

/** one embed in the mod-log stream for a batch of AI steps: a turn's immediate writes, a plan run, an undo */
export async function postAuditLog(
  guild: Guild,
  settings: GuildSettings,
  input: { title: string; askerId: string; approverId?: string | null; planId?: string | null; turnId: string; lines: string[] },
): Promise<void> {
  const body = input.lines.length ? input.lines.join("\n") : "(nothing ran)";
  const footer = [
    `asked by ${input.askerId}`,
    input.approverId && input.approverId !== input.askerId ? `approved by ${input.approverId}` : null,
    input.planId ? `plan ${input.planId}` : null,
    `turn ${input.turnId}`,
  ]
    .filter(Boolean)
    .join(" · ");
  const embed = new EmbedBuilder()
    .setColor(0x5865f2)
    .setTitle(cut(`ZARU AI · ${input.title}`, 256))
    .setDescription(cut(`<@${input.askerId}> asked ZARU:\n${body}`, 4000))
    .setFooter({ text: cut(footer, 2048) })
    .setTimestamp(new Date());
  await postLog(guild, settings, "mod", { embeds: [embed] }).catch((err: unknown) => logger.debug({ err, guildId: guild.id }, "AI audit log post failed"));
}

/** an alarm change ran (a log, log channel, modmail, protection or the moderation or community module switched off or moved): DM the guild owner and post to the mod log, naming who asked and the action id */
export async function alertOwner(guild: Guild, settings: GuildSettings, input: { title: string; askerId: string; lines: string[]; actionId: number | null }): Promise<void> {
  const action = input.actionId === null ? "" : ` (action #${input.actionId})`;
  // the title is code-built: what was switched off or moved ("anti-phishing off", "the mod log moved to <#1>")
  const head = `ZARU switched off or moved an alarm for <@${input.askerId}>${action}: ${input.title}.`;
  const text = cut([head, ...input.lines].join("\n"), 1900);
  const embed = new EmbedBuilder().setColor(0xff3b30).setTitle("⚠️ ZARU AI changed an alarm").setDescription(text).setTimestamp(new Date());
  await postLog(guild, settings, "mod", { embeds: [embed] }).catch((err: unknown) => logger.debug({ err, guildId: guild.id }, "alarm mod-log post failed"));
  // the owner asked for it themselves: no DM about their own change
  if (input.askerId === guild.ownerId) return;
  const owner = await guild.fetchOwner().catch(() => null);
  await owner
    ?.send({ content: cut(`⚠️ **${guild.name}:** ${text}`, 1900), allowedMentions: { parse: [] } })
    .catch((err: unknown) => logger.debug({ err, guildId: guild.id }, "alarm owner DM failed"));
}
