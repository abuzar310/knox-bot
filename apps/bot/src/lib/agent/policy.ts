// Consequence decides, not the model (design.md §2.0 "Consequences and risk"). A write's prepare() says what the step
// does to the live server; this file turns that into the lowest risk the step may have. A tool can raise it, never
// lower it. It also names the channels ZARU logs to, which no AI tool may delete, purge, lock or re-permission.
import type { GuildSettings } from "@knox/config";
import type { RiskClass, StepEffect } from "./types.js";

/** every flag false, fanout 1 and no access lines, except what is given */
export function stepEffect(partial: Partial<StepEffect>): StepEffect {
  return {
    grants: false,
    lowers: false,
    raises: false,
    destroys: false,
    punishes: false,
    fanout: 1,
    restores: false,
    alarm: false,
    ...partial,
    access: [...(partial.access ?? [])],
  };
}

/**
 * The lowest risk an effect allows (the §2.0 table):
 * - grants, destroys or punishes → confirm;
 * - switching off or moving an alarm is a lowering → confirm;
 * - a lowering that restores nothing → confirm; a restored lowering of several targets → confirm;
 * - raises only, any number of targets → low;
 * - otherwise more than one target → confirm, one → low.
 */
export function riskForEffect(effect: StepEffect): RiskClass {
  if (effect.grants || effect.destroys || effect.punishes || effect.alarm) return "confirm";
  if (effect.lowers) return effect.restores && effect.fanout <= 1 ? "low" : "confirm";
  if (effect.raises) return "low";
  return effect.fanout > 1 ? "confirm" : "low";
}

/** the channels ZARU logs to here (the log channel, every log stream, the ticket log, modmail): no AI tool deletes, purges, locks or edits overwrites on them */
export function zaruLogChannelIds(settings: GuildSettings): ReadonlySet<string> {
  const f = settings.features;
  const ids = [
    settings.logChannelId,
    f.logMessageChannelId,
    f.logMemberChannelId,
    f.logJoinChannelId,
    f.logServerChannelId,
    f.logVoiceChannelId,
    f.moneyLogChannelId,
    f.ticketLogChannelId,
    f.modmailChannelId,
  ];
  return new Set(ids.filter((id): id is string => typeof id === "string" && id.length > 0));
}
