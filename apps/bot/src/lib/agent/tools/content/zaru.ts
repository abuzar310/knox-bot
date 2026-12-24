// ZARU's own settings (design.md §2.6): which channels and roles its features use, its switches and its texts.
// Moving or switching off something that watches the server (a log, modmail, a protection, the moderation or community
// module) is an alarm: it needs the card, core refuses it once the turn read other people's text, and the server owner
// is told.
import type { GuildBasedChannel, Role } from "discord.js";
import { z } from "zod";
import type { GuildSettings } from "@knox/config";
import type { ModuleId } from "@knox/shared";
import { SETTINGS, TEXT_SETTINGS, TOGGLES, applySetting, applyText, applyToggle, toggleState } from "../../../assistant/settings-map.js";
import { quarantineRoleOf } from "../../../role-guard.js";
import { isSafePublicUrl } from "../../../safe-url.js";
import { ToolRefusal } from "../../errors.js";
import { canPingRole, checkPostText, contextConfig, nonStaffCanView, requireChannelPerms, requireGrantable } from "../../gate.js";
import { logChannelReached, stepEffect } from "../../policy.js";
import { lowerEnum, p, toolSchema } from "../../registry.js";
import { resolveChannel, resolveRole, type ChannelKind } from "../../resolve.js";
import type { AgentTool, JsonObject, PermissionKey, Prepared, StepEffect, ToolContext, ToolOutcome } from "../../types.js";
import { P, TEXT_KINDS, driftSince, legacy, moduleOffWarning, readUndo, requireLatest, saveSettings, settingTarget, shortHash, warned } from "./shared.js";

const OFF = /^(?:off|none|disable|disabled)$/i;

type Bag = Record<string, unknown>;
type Field = { section: string; key: string };

function fieldValue(settings: GuildSettings, def: Field): string | null {
  const bag = settings as unknown as Bag;
  const value = def.section === "top" ? bag[def.key] : (bag[def.section] as Bag)[def.key];
  return typeof value === "string" && value ? value : null;
}

/** the module whose features use a setting; null for one ZARU uses whatever is switched on. Every other one belongs to the community module */
const MODULE_OF: Readonly<Record<string, ModuleId | null>> = {
  music_channel: "music",
  always_voice_channel: "music",
  level_up_channel: "levels",
  log_channel: null,
  rules_channel: null,
  announcements_channel: null,
  stats_channel: null,
  birthday_channel: null,
  free_games_channel: null,
};

/** a setting that is saved while its module is off does nothing yet; switching one off needs no such note */
function idleWarning(ctx: ToolContext, name: string, value: string | null): string[] {
  const module = name in MODULE_OF ? MODULE_OF[name] : "community";
  return value === null || !module ? [] : moduleOffWarning(ctx, module);
}

const zaruTarget = (ctx: ToolContext, key: string, name: string) => settingTarget(ctx, `zaru:${key}`, name);

// ───────────────────────────────────────────────────────────── zaru_channel_setting

const names = <T extends string>(list: string[]) => list as unknown as readonly [T, ...T[]];
export const CHANNEL_SETTINGS = names(Object.keys(SETTINGS).filter((key) => SETTINGS[key]!.kind !== "role"));
export const ROLE_SETTINGS = ["auto_role", "verify_role", "modmail_ping_role", "event_reminder_role", "bump_reminder_role"] as const;

/** where staff see what happens on the server: moving one or switching it off is an alarm */
export const LOG_SETTINGS: ReadonlySet<string> = new Set([
  "log_channel",
  "log_message_channel",
  "log_member_channel",
  "log_join_channel",
  "log_server_channel",
  "log_voice_channel",
  "ticket_log_channel",
  "modmail_channel",
]);

/** the log settings that use the one log channel while they are empty (lib/log-target.ts, and the ticket transcripts) */
const USES_LOG_CHANNEL: ReadonlySet<string> = new Set([...LOG_SETTINGS].filter((name) => name !== "log_channel" && name !== "modmail_channel"));

const KINDS_FOR: Record<"text" | "voice" | "category" | "any", readonly ChannelKind[]> = {
  text: TEXT_KINDS,
  voice: ["voice", "stage"],
  category: ["category"],
  any: ["voice", "stage"],
};
const BOT_NEEDS: Record<"text" | "voice" | "category" | "any", readonly PermissionKey[]> = {
  text: ["SendMessages", "EmbedLinks"],
  voice: ["Connect"],
  category: ["ManageChannels"],
  any: ["ManageChannels"],
};

type ChannelSettingInput = { name: string; value: string };
/** toggled: the switch this also turned on, when it was off */
type ChannelSettingPlan = { name: string; value: string | null; before: string | null; toggled: boolean };

/** pinged: the role ZARU pinged in the channel it was before; the same role there again gives nothing new */
const channelUndo = z.object({ name: z.enum(CHANNEL_SETTINGS), before: z.string().nullable(), after: z.string().nullable(), toggled: z.boolean(), pinged: z.string().nullable() }).strict();

/** the features that ping a role in their channel, by the setting that names the role; bump reminders go wherever /bump was used */
const PINGS_THERE: Readonly<Record<string, RoleSettingName>> = { modmail_channel: "modmail_ping_role", event_reminder_channel: "event_reminder_role" };

/** the role this setting's feature pings in its channel now; null for none, or one that is gone */
function pingedRole(ctx: ToolContext, name: string): Role | null {
  const setting = PINGS_THERE[name];
  const roleId = setting ? fieldValue(ctx.settings, SETTINGS[setting]!) : null;
  return (roleId && ctx.guild.roles.cache.get(roleId)) || null;
}

/** a feature that pings a role goes only where the asker could ping that role by hand, as when the role itself is set */
function requirePingThere(ctx: ToolContext, name: string, channel: GuildBasedChannel): void {
  const role = pingedRole(ctx, name);
  if (!role || canPingRole(ctx, role, channel)) return;
  throw new ToolRefusal("asker_permission", `ZARU would ping <@&${role.id}> in <#${channel.id}>, and you can't ping that role there yourself. Switch ZARU's ${SETTINGS[PINGS_THERE[name]!]!.label} off first, or let someone who can ping it there do this.`);
}

/** the switch a channel setting turns on with it ("send welcomes in #hello" also turns welcomes on) */
function switchOf(settings: GuildSettings, name: string): boolean | null {
  const also = SETTINGS[name]!.alsoEnable;
  return also ? Boolean(((settings as unknown as Bag)[also[0]] as Bag)[also[1]]) : null;
}

/** the switch a channel setting turns on, by its own name ("message logs") */
function switchLabel(name: string): string {
  const also = SETTINGS[name]!.alsoEnable;
  return Object.values(TOGGLES).find((t) => also && "key" in t && t.section === also[0] && t.key === also[1])?.label ?? "it";
}

/** where it posts now: an empty log setting that is switched on posts in the log channel */
function channelInUse(settings: GuildSettings, name: string, value: string | null): string | null {
  if (value !== null || !USES_LOG_CHANNEL.has(name) || switchOf(settings, name) === false) return value;
  return settings.logChannelId || null;
}

/** before: the channel in use (channelInUse), so moving a log out of the shared log channel counts as moving it */
function channelEffect(name: string, before: string | null, after: string | null, restores = false): StepEffect {
  if (!LOG_SETTINGS.has(name)) return stepEffect({ restores });
  if (before === null || before === after) return stepEffect({ raises: true, restores });
  return stepEffect({ lowers: true, alarm: true, restores, gains: shortHash(`${before}>${after}`) });
}

/** who would read what ZARU sends there, for the settings where that matters */
function exposure(ctx: ToolContext, name: string, channelId: string | null): string[] {
  const channel = channelId ? ctx.guild.channels.cache.get(channelId) : undefined;
  if (!channel) return [];
  if (name === "counting_channel") return ["ZARU deletes every message people write in that channel that isn't the next number."];
  if (name === "stats_channel") return ["ZARU renames that channel to the member count and keeps it that way; Undo doesn't bring its name back."];
  if (name === "ai_chat_channel") return ["ZARU's AI will answer everyone who writes in that channel."];
  if (!LOG_SETTINGS.has(name) || !nonStaffCanView(channel, contextConfig(ctx)?.rows ?? [])) return [];
  const what = name === "modmail_channel" ? "members' private modmail" : name === "ticket_log_channel" ? "ticket transcripts" : "staff logs";
  return [`That sends ${what} where members who aren't staff can read them.`];
}

const channelText = (name: string, value: string | null) => (value === null ? `turn ZARU's ${SETTINGS[name]!.label} off` : `set ZARU's ${SETTINGS[name]!.label} to <#${value}>`);

/** /counting starts the game again; this only moves it, and every number but the next one is deleted there */
function countGoesOn(settings: GuildSettings, name: string, value: string | null): string {
  const { countingCurrent } = settings.features;
  return name === "counting_channel" && value !== null && countingCurrent > 0 ? `; the count goes on at ${countingCurrent + 1} (/counting starts again at 1)` : "";
}

const undoText = (name: string, before: string | null, toggled: boolean) => `${channelText(name, before)}${toggled ? ` and switch ${switchLabel(name)} off again` : ""}`;

export const zaruChannelSetting: AgentTool<ChannelSettingInput, ChannelSettingPlan> = {
  name: "zaru_channel_setting",
  group: "zaru",
  description:
    "Point one of ZARU's features at a channel or category (welcome, goodbye, logs, level-ups, starboard, tickets, counting, voice hub, music, AI chat channel, modmail, digest, events, confessions, rules, announcements, free games, birthdays and more), or switch it off with value off. Setting a log, ticket-log or modmail channel where there was none runs at once; moving one (also out of the shared log channel) or switching it off goes on the approval card, is refused right after ZARU read other people's messages, and tells the server owner. Sending logs, modmail or ticket logs where non-staff members can read them, and choosing the AI chat channel, also go on the card.",
  inputSchema: toolSchema({
    name: p.str("Which feature's channel", CHANNEL_SETTINGS),
    value: p.str("The channel (for ticket_category a category): a mention, id or name, or here for this channel. off switches it off"),
  }),
  input: z.object({ name: lowerEnum(CHANNEL_SETTINGS), value: z.string().trim().min(1, "give a channel, or off").max(200) }).strict(),
  modes: ["agent"],
  minRank: "admin",
  askerPerms: ["ManageGuild"],
  botPerms: [],
  risk: "low",
  commands: [],
  targetRule: "none",
  status: () => "Changing one of ZARU's settings",
  async prepare(input, ctx) {
    const def = SETTINGS[input.name]!;
    const kind = def.kind as keyof typeof KINDS_FOR;
    const before = fieldValue(ctx.settings, def);
    let value: string | null = null;
    if (!OFF.test(input.value)) {
      const channel = await resolveChannel(ctx, input.value, { kinds: KINDS_FOR[kind] });
      await requireChannelPerms(ctx, channel, BOT_NEEDS[kind], "bot");
      requirePingThere(ctx, input.name, channel);
      if (input.name === "counting_channel" && logChannelReached(channel, ctx.settings)) throw new ToolRefusal("protected", `ZARU logs to <#${channel.id}>, and it would delete what staff write there.`);
      value = channel.id;
    }
    const turnsOn = value !== null && switchOf(ctx.settings, input.name) === false;
    if (value === before && !turnsOn) throw new ToolRefusal("invalid", value === null ? `ZARU's ${def.label} is already off.` : `ZARU's ${def.label} is already <#${value}>.`);
    const inUse = channelInUse(ctx.settings, input.name, before);
    const effect = channelEffect(input.name, inUse, value);
    const exposed = exposure(ctx, input.name, value);
    return {
      input: { name: input.name, value, before, toggled: turnsOn },
      summary: `${channelText(input.name, value)}${inUse && inUse !== value ? ` (now <#${inUse}>)` : ""}${countGoesOn(ctx.settings, input.name, value)}`,
      // a module that is off is worth saying, not worth a card
      risk: effect.alarm || exposed.length ? "confirm" : "low",
      targets: [zaruTarget(ctx, input.name, def.label)],
      warnings: [...exposed, ...idleWarning(ctx, input.name, value)],
      effect,
    };
  },
  async execute({ input }, ctx) {
    await legacy(ctx, "configure", { name: input.name, ...(input.value === null ? { enabled: false } : { channel: `<#${input.value}>` }) });
    const { settings } = await ctx.client.guildConfig.get(ctx.guild.id);
    const line = input.value === null ? `ZARU's ${SETTINGS[input.name]!.label} is off` : `ZARU's ${SETTINGS[input.name]!.label} is now <#${input.value}>`;
    return {
      ok: true,
      summary: warned(`${line}${countGoesOn(settings, input.name, input.value)}`, idleWarning(ctx, input.name, input.value)),
      sensitive: false,
      undo: {
        tool: "zaru_channel_setting",
        data: { name: input.name, before: input.before, after: input.value, toggled: input.toggled, pinged: pingedRole(ctx, input.name)?.id ?? null },
        summary: undoText(input.name, input.before, input.toggled),
        fidelity: input.name === "stats_channel" ? "partial" : "full",
      },
    };
  },
  async prepareUndo(data, ctx): Promise<Prepared> {
    const { name, before, after, toggled, pinged } = readUndo(channelUndo, data);
    const def = SETTINGS[name]!;
    if (fieldValue(ctx.settings, def) !== after) throw driftSince(`ZARU's ${def.label} is set to something else now`);
    const earlier = before === null ? null : ctx.guild.channels.cache.get(before);
    if (earlier === undefined) throw new ToolRefusal("drift", "The channel it was before is gone.");
    if (earlier && pingedRole(ctx, name)?.id !== pinged) requirePingThere(ctx, name, earlier);
    await requireLatest(ctx, [zaruTarget(ctx, name, "").id]);
    // switching a log off again is an alarm, also when its channel stays the same
    const offAgain = toggled && LOG_SETTINGS.has(name);
    const effect = offAgain ? stepEffect({ lowers: true, alarm: true, restores: true }) : channelEffect(name, channelInUse(ctx.settings, name, after), before, true);
    const warnings = exposure(ctx, name, before);
    return {
      input: { name, value: before, toggled } as JsonObject,
      summary: undoText(name, before, toggled),
      risk: effect.alarm || warnings.length ? "confirm" : "low",
      targets: [zaruTarget(ctx, name, def.label)],
      warnings,
      effect,
    };
  },
  async undo(prepared, ctx): Promise<ToolOutcome> {
    const { name, value, toggled } = prepared.input as { name: string; value: string | null; toggled: boolean };
    await saveSettings(ctx, (live) => {
      const next = applySetting(live, name, value)!;
      const also = SETTINGS[name]!.alsoEnable;
      // the switch goes back with it, but only the one this step had turned on
      if (also) ((next as unknown as Bag)[also[0]] as Bag)[also[1]] = toggled ? false : switchOf(live, name);
      return next;
    });
    const line = value === null ? `ZARU's ${SETTINGS[name]!.label} is off again` : `ZARU's ${SETTINGS[name]!.label} is <#${value}> again`;
    return { ok: true, summary: toggled ? `${line}, and ${switchLabel(name)} switched off again` : line, sensitive: false };
  },
};

// ───────────────────────────────────────────────────────────── zaru_role_setting

type RoleSettingName = (typeof ROLE_SETTINGS)[number];
type RoleSettingInput = { name: RoleSettingName; value: string };
type RoleSettingPlan = { name: RoleSettingName; value: string | null; before: string | null };

const roleUndo = z.object({ name: z.enum(ROLE_SETTINGS), before: z.string().nullable(), after: z.string().nullable() }).strict();

/** the same rule as canPingRole, for a role pinged in a channel nobody knows yet: only the server-wide permission counts */
function canPingAnywhere(ctx: ToolContext, role: Role): boolean {
  return (role.mentionable && role.id !== ctx.guild.id) || ctx.member.id === ctx.guild.ownerId || ctx.member.permissions.has(P.MentionEveryone);
}

/** a role ZARU hands out by itself must be harmless; one it pings must be one the asker could ping there */
function requireRoleFor(ctx: ToolContext, name: RoleSettingName, roleId: string): void {
  const role = ctx.guild.roles.cache.get(roleId);
  if (!role) throw new ToolRefusal("drift", "The role it was before is gone.");
  if (name === "auto_role" || name === "verify_role") {
    if (role.id === quarantineRoleOf(ctx.guild.id)) throw new ToolRefusal("protected", `<@&${role.id}> is the quarantine role, so ZARU won't hand it out automatically.`);
    requireGrantable(ctx, role, "automatic");
    return;
  }
  const setting = Object.keys(PINGS_THERE).find((key) => PINGS_THERE[key] === name);
  const channelId = setting ? fieldValue(ctx.settings, SETTINGS[setting]!) : null;
  const channel = channelId ? ctx.guild.channels.cache.get(channelId) : undefined;
  if (channel ? canPingRole(ctx, role, channel) : canPingAnywhere(ctx, role)) return;
  const where = channel ? `in <#${channel.id}>` : "in every channel of this server";
  throw new ToolRefusal("asker_permission", `You can't ping <@&${role.id}> ${where} yourself, so ZARU can't be told to.`);
}

/** the channels everyone who gets this role by itself could then see, and @everyone can't */
function opened(ctx: ToolContext, name: RoleSettingName, roleId: string | null): string[] {
  const role = roleId && (name === "auto_role" || name === "verify_role") ? ctx.guild.roles.cache.get(roleId) : undefined;
  if (!role) return [];
  const ids = [...ctx.guild.channels.cache.values()].filter((c) => !c.isThread() && c.permissionsFor(role)?.has(P.ViewChannel) && !c.permissionsFor(ctx.guild.id)?.has(P.ViewChannel)).map((c) => `<#${c.id}>`);
  if (!ids.length) return [];
  const who = name === "auto_role" ? "Everyone who joins" : "Everyone who presses Verify";
  return [`${who} will see ${ids.slice(0, 10).join(", ")}${ids.length > 10 ? ` and ${ids.length - 10} more` : ""}, which @everyone can't.`];
}

const roleText = (name: RoleSettingName, value: string | null) => (value === null ? `turn ZARU's ${SETTINGS[name]!.label} off` : `set ZARU's ${SETTINGS[name]!.label} to <@&${value}>`);

export const zaruRoleSetting: AgentTool<RoleSettingInput, RoleSettingPlan> = {
  name: "zaru_role_setting",
  group: "zaru",
  description:
    "Choose the role ZARU gives on join (auto_role) or after verification (verify_role), or the roles it pings for modmail, event reminders and bump reminders, or switch one off with value off.",
  inputSchema: toolSchema({
    name: p.str("Which role setting", ROLE_SETTINGS),
    value: p.str("The role: a mention, id or exact name. off switches it off"),
  }),
  input: z.object({ name: lowerEnum(ROLE_SETTINGS), value: z.string().trim().min(1, "give a role, or off").max(200) }).strict(),
  modes: ["agent"],
  minRank: "admin",
  askerPerms: ["ManageGuild", "ManageRoles"],
  botPerms: [],
  risk: "low",
  commands: [],
  targetRule: "none",
  status: () => "Changing one of ZARU's settings",
  async prepare(input, ctx) {
    const def = SETTINGS[input.name]!;
    const before = fieldValue(ctx.settings, def);
    const value = OFF.test(input.value) ? null : resolveRole(ctx, input.value).id;
    if (value === before) throw new ToolRefusal("invalid", value === null ? `ZARU's ${def.label} is already off.` : `ZARU's ${def.label} is already <@&${value}>.`);
    if (value !== null) requireRoleFor(ctx, input.name, value);
    const warnings = opened(ctx, input.name, value);
    return {
      input: { name: input.name, value, before },
      summary: `${roleText(input.name, value)}${before ? ` (now <@&${before}>)` : ""}`,
      // a module that is off is worth saying, not worth a card
      risk: warnings.length ? "confirm" : "low",
      targets: [zaruTarget(ctx, input.name, def.label)],
      warnings: [...warnings, ...idleWarning(ctx, input.name, value)],
      effect: stepEffect(warnings.length ? { gains: shortHash(warnings.join()) } : {}),
    };
  },
  async execute({ input }, ctx) {
    await legacy(ctx, "configure", { name: input.name, ...(input.value === null ? { enabled: false } : { role: `<@&${input.value}>` }) });
    return {
      ok: true,
      summary: warned(input.value === null ? `ZARU's ${SETTINGS[input.name]!.label} is off` : `ZARU's ${SETTINGS[input.name]!.label} is now <@&${input.value}>`, idleWarning(ctx, input.name, input.value)),
      sensitive: false,
      undo: { tool: "zaru_role_setting", data: { name: input.name, before: input.before, after: input.value }, summary: roleText(input.name, input.before), fidelity: "full" },
    };
  },
  async prepareUndo(data, ctx): Promise<Prepared> {
    const { name, before, after } = readUndo(roleUndo, data);
    const def = SETTINGS[name]!;
    if (fieldValue(ctx.settings, def) !== after) throw driftSince(`ZARU's ${def.label} is set to something else now`);
    if (before !== null) requireRoleFor(ctx, name, before);
    await requireLatest(ctx, [zaruTarget(ctx, name, "").id]);
    return { input: { name, value: before } as JsonObject, summary: roleText(name, before), risk: "low", targets: [zaruTarget(ctx, name, def.label)], effect: stepEffect({ restores: true }) };
  },
  async undo(prepared, ctx): Promise<ToolOutcome> {
    const { name, value } = prepared.input as { name: RoleSettingName; value: string | null };
    await saveSettings(ctx, (live) => applySetting(live, name, value)!);
    return { ok: true, summary: value === null ? `ZARU's ${SETTINGS[name]!.label} is off again` : `ZARU's ${SETTINGS[name]!.label} is <@&${value}> again`, sensitive: false };
  },
};

// ───────────────────────────────────────────────────────────── zaru_switch

export const SWITCHES = names(Object.keys(TOGGLES).filter((key) => !key.startsWith("module_")));

/** switching one of these off leaves the server less protected or less watched */
export const ALARM_SWITCHES: ReadonlySet<string> = new Set([
  "anti_phishing",
  "anti_invite",
  "anti_spam",
  "ai_moderation",
  "auto_decancer",
  "join_gate_avatar",
  "log_messages",
  "log_members",
  "log_voice",
  "log_server",
  "moderation",
  "community",
]);
/** without these nobody could switch anything back on */
const ALWAYS_ON: ReadonlySet<string> = new Set(["core", "admin"]);

type SwitchInput = { name: string; on: boolean };

const switchUndo = z.object({ name: z.enum(SWITCHES), on: z.boolean() }).strict();

function switchEffect(name: string, on: boolean, restores = false): StepEffect {
  if (on) return stepEffect({ raises: true, restores });
  return ALARM_SWITCHES.has(name) ? stepEffect({ lowers: true, alarm: true, restores }) : stepEffect({ restores });
}

const MODERATION_OFF = "Anti-nuke, and cases for moderation done by hand, stop with it.";

function switchStep(ctx: ToolContext, name: string, on: boolean, restores: boolean): Omit<Prepared<SwitchInput>, "input"> {
  if (!on && ALWAYS_ON.has(name)) throw new ToolRefusal("protected", `The ${TOGGLES[name]!.label} can't be switched off: ZARU itself runs on it.`);
  const effect = switchEffect(name, on, restores);
  const bans = on && name === "join_gate_avatar" && ctx.settings.moderation.joinGateAction === "ban";
  const warnings = [...(name === "moderation" && !on ? [MODERATION_OFF] : []), ...(bans ? ["The join gate is set to ban, so ZARU will ban everyone who joins without an avatar."] : [])];
  return { summary: `turn ${TOGGLES[name]!.label} ${on ? "on" : "off"}`, risk: effect.alarm || bans ? "confirm" : "low", targets: [zaruTarget(ctx, `switch:${name}`, TOGGLES[name]!.label)], effect, ...(warnings.length ? { warnings } : {}) };
}

export const zaruSwitch: AgentTool<SwitchInput, SwitchInput> = {
  name: "zaru_switch",
  group: "zaru",
  description:
    "Turn one of ZARU's switches or modules on or off: anti-phishing, anti-invite, anti-spam, AI moderation, auto-decancer, join-gate avatar, welcome, goodbye, invite tracking, levels, economy, starboard, logs and the modules. Turning something on runs at once. Turning a protection, a log, or the moderation or community module off goes on the approval card, is refused right after ZARU read other people's messages, and tells the server owner. A switch has no end time: it stays until someone changes it back. The core and admin modules can't be switched off here, and anti-nuke isn't one of these switches: it stays on /antiraid and the dashboard, but it stops with the moderation module.",
  inputSchema: toolSchema({
    name: p.str("Which switch, or a module by its name (moderation, community, gaming, music, alerts)", SWITCHES),
    on: p.bool("true to turn it on, false to turn it off"),
  }),
  input: z.object({ name: lowerEnum(SWITCHES), on: z.boolean() }).strict(),
  modes: ["agent"],
  minRank: "admin",
  askerPerms: ["ManageGuild"],
  botPerms: [],
  risk: "low",
  commands: [],
  targetRule: "none",
  status: () => "Changing one of ZARU's switches",
  async prepare(input, ctx) {
    const step = switchStep(ctx, input.name, input.on, false);
    if (toggleState(ctx.settings, input.name) === input.on) throw new ToolRefusal("invalid", `That is already ${input.on ? "on" : "off"}: ${TOGGLES[input.name]!.label}.`);
    return { ...step, input };
  },
  async execute({ input }, ctx) {
    const { line } = await legacy(ctx, "set_feature", { name: input.name, enabled: input.on });
    return {
      ok: true,
      summary: `turned ${TOGGLES[input.name]!.label} ${input.on ? "on" : "off"}${/no AI key/.test(line) ? ", but my host has no AI key yet, so it can't run" : ""}`,
      sensitive: false,
      undo: { tool: "zaru_switch", data: { name: input.name, on: !input.on }, summary: `turn ${TOGGLES[input.name]!.label} back ${input.on ? "off" : "on"}`, fidelity: "full" },
    };
  },
  async prepareUndo(data, ctx): Promise<Prepared> {
    const plan = readUndo(switchUndo, data);
    if (toggleState(ctx.settings, plan.name) === plan.on) throw driftSince(`that is already ${plan.on ? "on" : "off"} again`);
    const step = switchStep(ctx, plan.name, plan.on, true);
    await requireLatest(ctx, step.targets.map((t) => t.id));
    return { ...step, input: plan as JsonObject };
  },
  async undo(prepared, ctx): Promise<ToolOutcome> {
    const { name, on } = prepared.input as SwitchInput;
    await saveSettings(ctx, (live) => applyToggle(live, name, on)!);
    return { ok: true, summary: `turned ${TOGGLES[name]!.label} back ${on ? "on" : "off"}`, sensitive: false };
  },
};

// ───────────────────────────────────────────────────────────── zaru_text

const TEXTS = ["welcome_message", "goodbye_message", "welcome_dm", "welcome_background", "welcome_heading", "embed_color"] as const;
type TextName = (typeof TEXTS)[number];
type TextInput = { name: TextName; text: string };
/** text: what was asked for ("reset" included), as the setting's own code reads it; value: what it becomes */
type TextPlan = { name: TextName; text: string; value: string | null; before: string | null };

const textUndo = z.object({ name: z.enum(TEXTS), before: z.string().max(2_000).nullable(), after: z.string().max(2_000).nullable() }).strict();

const BACKGROUND_WARNING = "ZARU downloads that picture for every member who joins.";

async function requireBackground(url: string): Promise<void> {
  if (!/^https:\/\//i.test(url) || !(await isSafePublicUrl(url))) throw new ToolRefusal("invalid", "The background has to be a public https:// link to a picture.");
}

export const zaruText: AgentTool<TextInput, TextPlan> = {
  name: "zaru_text",
  group: "zaru",
  description:
    'Set one of ZARU\'s texts: welcome_message, goodbye_message, welcome_dm, welcome_background, welcome_heading or embed_color ("reset" restores the default). Welcome texts may use {user} {username} {server} {membercount} {inviter} {invites}. A new welcome background goes on the approval card, because ZARU downloads it for every join.',
  inputSchema: toolSchema({
    name: p.str("Which text", TEXTS),
    text: p.str("The exact new text (a public https picture link for welcome_background, a hex code like #ff5500 for embed_color), or reset for the default. off switches welcome_dm or welcome_background off"),
  }),
  input: z.object({ name: lowerEnum(TEXTS), text: z.string().trim().min(1, "give the text, or reset").max(1_800, "at most 1800 characters") }).strict(),
  modes: ["agent"],
  minRank: "admin",
  askerPerms: ["ManageGuild"],
  botPerms: [],
  risk: "low",
  commands: [],
  targetRule: "none",
  status: () => "Changing one of ZARU's texts",
  async prepare(input, ctx) {
    const def = TEXT_SETTINGS[input.name]!;
    const next = applyText(ctx.settings, input.name, input.text);
    if (next === null || typeof next === "string") throw new ToolRefusal("invalid", `${next ?? "I don't know that text"}.`);
    const before = fieldValue(ctx.settings, def);
    const value = fieldValue(next, def);
    if (value === before) throw new ToolRefusal("invalid", `ZARU's ${def.label} is already that.`);
    if (value !== null) checkPostText(ctx, value);
    const background = input.name === "welcome_background" && value !== null;
    if (background) await requireBackground(value);
    return {
      input: { name: input.name, text: input.text, value, before },
      summary: value === null ? `turn ZARU's ${def.label} off` : `change ZARU's ${def.label}`,
      risk: background ? "confirm" : "low",
      targets: [zaruTarget(ctx, `text:${input.name}`, def.label)],
      ...(value === null ? {} : { text: value }),
      warnings: background ? [BACKGROUND_WARNING] : [],
      effect: stepEffect({}),
    };
  },
  async execute({ input }, ctx) {
    await legacy(ctx, "set_text", { name: input.name, text: input.text });
    const def = TEXT_SETTINGS[input.name]!;
    return {
      ok: true,
      summary: input.value === null ? `ZARU's ${def.label} is off` : `changed ZARU's ${def.label}`,
      sensitive: false,
      undo: { tool: "zaru_text", data: { name: input.name, before: input.before, after: input.value }, summary: `put the earlier ${def.label} back`, fidelity: "full" },
    };
  },
  async prepareUndo(data, ctx): Promise<Prepared> {
    const { name, before, after } = readUndo(textUndo, data);
    const def = TEXT_SETTINGS[name]!;
    if (fieldValue(ctx.settings, def) !== after) throw driftSince(`ZARU's ${def.label} is different now`);
    const target = zaruTarget(ctx, `text:${name}`, def.label);
    await requireLatest(ctx, [target.id]);
    const background = name === "welcome_background" && before !== null;
    if (background) await requireBackground(before);
    return {
      input: { name, value: before } as JsonObject,
      summary: before === null ? `turn ZARU's ${def.label} off again` : `put the earlier ${def.label} back`,
      risk: background ? "confirm" : "low",
      targets: [target],
      ...(before === null ? {} : { text: before }),
      warnings: background ? [BACKGROUND_WARNING] : [],
      effect: stepEffect({ restores: true }),
    };
  },
  async undo(prepared, ctx): Promise<ToolOutcome> {
    const { name, value } = prepared.input as { name: TextName; value: string | null };
    const def = TEXT_SETTINGS[name]!;
    await saveSettings(ctx, (live) => {
      const next = structuredClone(live) as unknown as Bag;
      if (def.section === "top") next[def.key] = value;
      else (next[def.section] as Bag)[def.key] = value;
      return next as unknown as GuildSettings;
    });
    return { ok: true, summary: `put ZARU's ${def.label} back`, sensitive: false };
  },
  redact: (plan) => ({ name: plan.name, text: plan.text }),
};
