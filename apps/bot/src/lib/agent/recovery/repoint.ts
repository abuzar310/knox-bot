// A channel or role that comes back has a new id: what ZARU does with the old one moves along (design-wave2.md §7.7).
// Which settings move is a list, not a guess: a key that isn't on it stays and is named. Never written, only named: who
// has which ZARU rank, /safety rules, the quarantine role, the anti-nuke's settings, the AI's own settings and the
// channels ZARU logs to. Those say who has power here or where it can be seen, so a person sets them again.
import type { GuildSettings } from "@knox/config";
import { applicationForms, auditLogs, bumpReminders, feedSubscriptions, giveaways, guildIncomeRoles, levelRewards, quarantineConfig, reactionPanels, scheduledPosts, shopItems, stickyMessages, stickyRoles, tempRoles } from "@knox/db";
import { and, eq, inArray } from "drizzle-orm";
import { quarantineRoleOf } from "../../role-guard.js";
import { roleGrantProblem } from "../../roles.js";
import { contextConfig } from "../gate.js";
import { saveSettings } from "../tools/content/shared.js";
import { joinAnd, plural } from "../tools/members/shared.js";
import type { ToolContext } from "../types.js";
import type { RoleShape } from "./shapes.js";

export type Pointing = "channel" | "role";

/** settings that move with a channel; "[]" stands for a place in a list */
const CHANNEL_KEYS: readonly string[] = [
  "moderation.ignoredChannelIds[]",
  "moderation.honeypotChannelId",
  "moderation.lockdownChannelIds[]",
  "moderation.automodRules[].ignoredChannelIds[]",
  "community.welcomeChannelId",
  "community.goodbyeChannelId",
  "community.invitesChannelId",
  "features.levelUpChannelId",
  "features.starboardChannelId",
  "features.ticketCategoryId",
  "features.countingChannelId",
  "features.voiceHubChannelId",
  "features.alwaysVoiceChannelId",
  "features.musicChannelId",
  "features.statsChannelId",
  "features.birthdayChannelId",
  "features.autoPublishChannelIds[]",
  "features.autoThreadChannelIds[]",
  "features.anniversaryChannelId",
  "features.digestChannelId",
  "features.eventReminderChannelId",
  "features.confessionChannelId",
  "features.noXpChannelIds[]",
  "features.rulesChannelId",
  "features.announcementsChannelId",
  "features.mediaOnlyChannelIds[]",
  "features.freeGamesChannelId",
  "features.scheduledPurges[].channelId",
  "features.selfRoleDraft.channelId",
];

/** settings that move with a role */
const ROLE_KEYS: readonly string[] = [
  "moderation.automodRules[].ignoredRoleIds[]",
  "features.bumpReminderRoleId",
  "features.modmailPingRoleId",
  "features.eventReminderRoleId",
  "features.xpMultiplierRoles[].roleId",
  "features.protectedRoleIds[]",
  "features.emojiRolePanels[].requiredRoleId",
];
/** ZARU hands the role out by itself there, so they move only when it is one that may be handed out */
const HANDS_OUT: Readonly<Record<string, string>> = {
  "community.autoRoleId": "the role given on join",
  "features.verifyRoleId": "the verified role",
  "features.delayedRoles[].roleId": "the roles given after a while",
  "features.pendingDelayedRoles[].roleId": "the roles given after a while",
  "features.emojiRolePanels[].pairs[].roleId": "a role panel",
  "features.selfRoleDraft.pairs[].roleId": "a role panel",
};

/** settings that never move: what it was, and who sets it again. Anything on none of these lists gets the last line */
const STAYS: Readonly<Record<string, string>> = {
  logChannelId: "It was the log channel. Set it again with `/setup logs` if you want that.",
  "features.logMessageChannelId": "It was the message log. Choose it again on the dashboard if you want that.",
  "features.logMemberChannelId": "It was the member log. Choose it again on the dashboard if you want that.",
  "features.logJoinChannelId": "It was the join log. Choose it again on the dashboard if you want that.",
  "features.logServerChannelId": "It was the server log. Choose it again on the dashboard if you want that.",
  "features.logVoiceChannelId": "It was the voice log. Choose it again on the dashboard if you want that.",
  "features.moneyLogChannelId": "It was the coin log. Set it again with `/safety money-log set` if you want that.",
  "features.ticketLogChannelId": "It was the ticket log. Choose it again on the dashboard if you want that.",
  "features.modmailChannelId": "It was the modmail channel. Set it again with `/modmail set` if you want that.",
  "features.aiChatChannelId": "It was the AI chat channel. Choose it again on the dashboard if you want that.",
  "features.emojiRolePanels[].channelId": "A role panel stood in it, and its message is gone. Post it again.",
};
const OTHER = "still names the old one. Choose it again on the dashboard.";

/** every place in the settings that holds one of these ids, as a path without the numbers */
export function pathsTo(settings: GuildSettings, ids: readonly string[]): string[] {
  const found = new Set<string>();
  const walk = (value: unknown, path: string): void => {
    if (typeof value === "string" && ids.includes(value)) found.add(path);
    else if (Array.isArray(value)) value.forEach((item) => walk(item, `${path}[]`));
    else if (value && typeof value === "object") for (const [key, item] of Object.entries(value)) walk(item, path ? `${path}.${key}` : key);
  };
  walk(settings, "");
  return [...found];
}

/** a copy with these ids swapped in the places that move; the same list never names one twice */
function swapped(settings: GuildSettings, from: readonly string[], to: string, moves: (path: string) => boolean): GuildSettings {
  const next = (value: unknown, path: string): unknown => {
    if (typeof value === "string") return from.includes(value) && moves(path) ? to : value;
    if (Array.isArray(value)) {
      const items = value.map((item) => next(item, `${path}[]`));
      return items.every((item) => typeof item === "string") ? [...new Set(items)] : items;
    }
    if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, next(item, path ? `${path}.${key}` : key)]));
    return value;
  };
  return next(settings, "") as GuildSettings;
}

type Way = {
  /** every id it had */
  from: readonly string[];
  to: string;
  /** an Undo: the new one goes, so everything that names it goes back, also what hands a role out */
  back?: boolean;
};

/** moves everything on the lists from the old ids to this one, and says what still names the old one. It never throws: the thing itself is back by now */
export async function repoint(ctx: ToolContext, kind: Pointing, { from, to, back = false }: Way): Promise<string[]> {
  const ids = from.filter((id) => id !== to);
  if (!ids.length) return [];
  const notes: string[] = [];
  const role = kind === "role" && !back ? ctx.guild.roles.cache.get(to) : undefined;
  const problem = kind === "role" && !back ? (role ? roleGrantProblem(role) : "it isn't there") : null;
  const guarded = async (what: string, run: () => Promise<unknown>): Promise<void> => {
    try {
      await run();
    } catch (err) {
      ctx.log.error({ err, what, kind, to }, "something ZARU uses still names the old id");
      notes.push(`I couldn't move ${what} to the new one.`);
    }
  };

  const moves = (path: string): boolean => (kind === "channel" ? CHANNEL_KEYS.includes(path) : ROLE_KEYS.includes(path) || (path in HANDS_OUT && !problem));
  await guarded("ZARU's settings", async () => {
    const live = (await ctx.client.guildConfig.get(ctx.guild.id)).settings;
    const paths = pathsTo(live, ids);
    if (paths.some(moves)) await saveSettings(ctx, (settings) => swapped(settings, ids, to, moves));
    if (back) return;
    const held = [...new Set(paths.filter((path) => kind === "role" && path in HANDS_OUT && !moves(path)).map((path) => HANDS_OUT[path]!))];
    if (held.length) notes.push(`It was ${joinAnd(held)}, and stays off there: ${problem}.`);
    notes.push(...paths.filter((path) => !moves(path) && !(kind === "role" && path in HANDS_OUT)).map((path) => STAYS[path] ?? `\`${path}\` ${OTHER}`));
  });
  await (kind === "channel" ? channelTables(ctx, ids, to, guarded) : roleTables(ctx, ids, to, problem, guarded, notes));
  if (!back) notes.push(...(await namedOnly(ctx, kind, ids)));
  return notes;
}

type Guarded = (what: string, run: () => Promise<unknown>) => Promise<void>;

async function channelTables(ctx: ToolContext, ids: string[], to: string, guarded: Guarded): Promise<void> {
  const { db } = ctx.client;
  const guildId = ctx.guild.id;
  await guarded("its feeds", async () => db.update(feedSubscriptions).set({ channelId: to }).where(and(eq(feedSubscriptions.guildId, guildId), inArray(feedSubscriptions.channelId, ids))));
  await guarded("its scheduled posts", async () => db.update(scheduledPosts).set({ channelId: to }).where(and(eq(scheduledPosts.guildId, guildId), inArray(scheduledPosts.channelId, ids))));
  await guarded("its sticky note", async () => {
    await db.update(stickyMessages).set({ channelId: to, lastMessageId: null }).where(and(eq(stickyMessages.guildId, guildId), inArray(stickyMessages.channelId, ids)));
    // the note is posted from memory
    for (const id of ids) {
      const note = ctx.client.stickies.get(id);
      if (note?.guildId !== guildId) continue;
      ctx.client.stickies.set(to, { ...note, lastMessageId: null });
      ctx.client.stickies.delete(id);
    }
  });
  await guarded("its bump reminder", async () => db.update(bumpReminders).set({ channelId: to }).where(and(eq(bumpReminders.guildId, guildId), inArray(bumpReminders.channelId, ids))));
  await guarded("its application forms", async () => db.update(applicationForms).set({ reviewChannelId: to }).where(and(eq(applicationForms.guildId, guildId), inArray(applicationForms.reviewChannelId, ids))));
  await guarded("the quarantine's channels", async () => {
    await db.update(quarantineConfig).set({ appealChannelId: to }).where(and(eq(quarantineConfig.guildId, guildId), inArray(quarantineConfig.appealChannelId, ids)));
    await db.update(quarantineConfig).set({ reviewChannelId: to }).where(and(eq(quarantineConfig.guildId, guildId), inArray(quarantineConfig.reviewChannelId, ids)));
  });
  // what a lock changed, so that /unlock still finds it
  await guarded("the record of its lock", async () => {
    const locks = await db.select().from(auditLogs).where(and(eq(auditLogs.guildId, guildId), eq(auditLogs.action, "channel-lock")));
    for (const row of locks) if (ids.includes(String(row.payload.channelId))) await db.update(auditLogs).set({ payload: { ...row.payload, channelId: to } }).where(eq(auditLogs.id, row.id));
  });
}

async function roleTables(ctx: ToolContext, ids: string[], to: string, problem: string | null, guarded: Guarded, notes: string[]): Promise<void> {
  const { db } = ctx.client;
  const guildId = ctx.guild.id;
  await guarded("its feeds", async () => db.update(feedSubscriptions).set({ pingRoleId: to }).where(and(eq(feedSubscriptions.guildId, guildId), inArray(feedSubscriptions.pingRoleId, ids))));
  await guarded("the ends of temporary roles", async () => db.update(tempRoles).set({ roleId: to }).where(and(eq(tempRoles.guildId, guildId), inArray(tempRoles.roleId, ids))));
  await guarded("its giveaways", async () => {
    await db.update(giveaways).set({ requiredRoleId: to }).where(and(eq(giveaways.guildId, guildId), eq(giveaways.ended, false), inArray(giveaways.requiredRoleId, ids)));
    await db.update(giveaways).set({ bonusRoleId: to }).where(and(eq(giveaways.guildId, guildId), eq(giveaways.ended, false), inArray(giveaways.bonusRoleId, ids)));
  });
  const kept: string[] = [];
  /** these hand the role out */
  const given = async (what: string, look: () => Promise<number>, run: () => Promise<unknown>): Promise<void> =>
    guarded(what, async () => {
      if (!problem) await run();
      else if (await look()) kept.push(what);
    });
  const mine = <T extends { guildId: string }>(rows: readonly T[], at: (row: T) => string | null): number => rows.filter((row) => row.guildId === guildId && ids.includes(at(row) ?? "")).length;
  await given("level rewards", async () => mine(await db.select().from(levelRewards).where(eq(levelRewards.guildId, guildId)), (row) => row.roleId), async () => db.update(levelRewards).set({ roleId: to }).where(and(eq(levelRewards.guildId, guildId), inArray(levelRewards.roleId, ids))));
  await given("the shop", async () => mine(await db.select().from(shopItems).where(eq(shopItems.guildId, guildId)), (row) => row.roleId), async () => db.update(shopItems).set({ roleId: to }).where(and(eq(shopItems.guildId, guildId), inArray(shopItems.roleId, ids))));
  await given("role incomes", async () => mine(await db.select().from(guildIncomeRoles).where(eq(guildIncomeRoles.guildId, guildId)), (row) => row.roleId), async () => db.update(guildIncomeRoles).set({ roleId: to }).where(and(eq(guildIncomeRoles.guildId, guildId), inArray(guildIncomeRoles.roleId, ids))));
  await given("application forms", async () => mine(await db.select().from(applicationForms).where(eq(applicationForms.guildId, guildId)), (row) => row.roleId), async () => db.update(applicationForms).set({ roleId: to }).where(and(eq(applicationForms.guildId, guildId), inArray(applicationForms.roleId, ids))));
  const away = async () => (await db.select().from(stickyRoles).where(eq(stickyRoles.guildId, guildId))).filter((row) => row.roleIds.some((id) => ids.includes(id)));
  await given("the roles people get back when they rejoin", async () => (await away()).length, async () => {
    const rows = await away();
    for (let i = 0; i < rows.length; i += 100) {
      await Promise.all(rows.slice(i, i + 100).map((row) => db.update(stickyRoles).set({ roleIds: [...new Set(row.roleIds.map((id) => (ids.includes(id) ? to : id)))] }).where(and(eq(stickyRoles.guildId, guildId), eq(stickyRoles.userId, row.userId)))));
    }
  });
  if (kept.length) notes.push(`It isn't back in ${joinAnd(kept)}: ${problem}.`);
}

/** what only a person sets again */
async function namedOnly(ctx: ToolContext, kind: Pointing, ids: readonly string[]): Promise<string[]> {
  const notes: string[] = [];
  const guildId = ctx.guild.id;
  if (kind === "role") {
    const config = contextConfig(ctx);
    const ranks = (config?.rows ?? []).filter((row) => ids.includes(row.roleId)).map((row) => `**${row.rank}**`);
    if (ranks.length) notes.push(`It was mapped to ZARU rank ${joinAnd(ranks)}. Set that again with \`/set-rank-role\`.`);
    const rules = (config?.overrides ?? []).filter((row) => row.allowType === "role" && ids.includes(row.allowId)).map((row) => `\`/${row.commandName}\``);
    if (rules.length) notes.push(`${plural(rules.length, "command rule")} still ${rules.length === 1 ? "names" : "name"} the old role: ${joinAnd(rules.slice(0, 5))}. Set ${rules.length === 1 ? "it" : "them"} again with \`/safety access\`.`);
    const quarantine = quarantineRoleOf(guildId);
    if (quarantine && ids.includes(quarantine)) notes.push("It was the quarantine role. Run `/quarantine setup` again.");
    const menus = await ctx.client.db.select().from(reactionPanels).where(eq(reactionPanels.guildId, guildId)).catch(() => []);
    const old = menus.filter((row) => row.mapping.some((one) => ids.includes(one.roleId))).length;
    if (old) notes.push(`${plural(old, "role menu")} still ${old === 1 ? "offers" : "offer"} the old role. Post ${old === 1 ? "it" : "them"} again.`);
  }
  // newer tables: a build of @knox/db without them must not stop anything here
  try {
    const { aiPolicies, kbSettings } = await import("@knox/db");
    const [policies, help] = [await ctx.client.db.select().from(aiPolicies).where(eq(aiPolicies.guildId, guildId)), await ctx.client.db.select().from(kbSettings).where(eq(kbSettings.guildId, guildId))];
    const names = (rows: readonly unknown[]): boolean => ids.some((id) => JSON.stringify(rows).includes(`"${id}"`));
    if (names(policies)) notes.push("ZARU's own AI settings still name the old one. Someone who may change them sets that again.");
    if (names(help)) notes.push(`The help desk's settings still name the old ${kind}. Set that again with \`/kb settings\`.`);
  } catch (err) {
    ctx.log.debug({ err }, "could not look for an old id in the AI's settings");
  }
  return notes;
}

/** a role's record knows ranks and rules whose rows are gone by now */
export function recordedPowers(ctx: ToolContext, shape: RoleShape): string[] {
  const config = contextConfig(ctx);
  // a rank has one role: when another one has it by now, there is nothing to set again
  const ranks = (shape.ranks ?? []).filter((rank) => !config?.rows.some((row) => row.rank === rank));
  const rules = (shape.commandRules ?? []).filter((rule) => !config?.overrides.some((row) => row.commandName === rule.command && row.allowId === shape.id));
  return [
    ...(ranks.length ? [`It was mapped to ZARU rank ${joinAnd(ranks.map((rank) => `**${rank}**`))}. Set that again with \`/set-rank-role\`.`] : []),
    ...(rules.length ? [`It had ${plural(rules.length, "command rule")}: ${joinAnd(rules.slice(0, 5).map((rule) => `\`/${rule.command}\``))}. Set ${rules.length === 1 ? "it" : "them"} again with \`/safety access\`.`] : []),
  ];
}
