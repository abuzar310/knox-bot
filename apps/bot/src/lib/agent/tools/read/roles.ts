// Role lookups (design.md §2.1): list_roles and role_info. A role's name is written by staff, so it may be a label;
// its powers and its holders are staff fields.
import { PermissionFlagsBits, type Role } from "discord.js";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { applicationForms, guildIncomeRoles, levelRewards, reactionPanels, shopItems } from "@knox/db";
import { fetchAllMembers } from "../../batch.js";
import { contextConfig, grantsDanger } from "../../gate.js";
import { permissionKeysOf, permissionWord } from "../../perm-words.js";
import { p, readTool, toolSchema } from "../../registry.js";
import { resolveRole } from "../../resolve.js";
import type { AnyAgentTool, JsonObject, ToolContext } from "../../types.js";
import { BOTH_MODES, Places, blocksOf, count, discordRead, flat, found, lean, nameLabel, ofGuild, optional, peopleBlock, placeFinder, staffTurn, timeOf } from "./common.js";

const P = PermissionFlagsBits;
const MAX_ROLES = 100;
const MAX_HOLDERS = 25;

// ───────────────────────────────────────────────────────────── how many members hold each role

const COUNTS_TTL_MS = 60_000;
const COUNTS_GUILDS = 50;
const countsCache = new Map<string, { at: number; counts: ReadonlyMap<string, number> }>();

/** Discord's own counts (one call, kept a minute); without them, what the member cache holds */
async function memberCounts(ctx: ToolContext): Promise<{ of(role: Role): number; exact: boolean }> {
  const everyone = (role: Role) => role.id === ctx.guild.id;
  const cached = countsCache.get(ctx.guild.id);
  let counts = cached && Date.now() - cached.at < COUNTS_TTL_MS ? cached.counts : null;
  if (!counts) {
    try {
      counts = new Map(await discordRead(ctx, "the role counts", () => ctx.guild.roles.fetchMemberCounts()));
      if (countsCache.size >= COUNTS_GUILDS) countsCache.clear();
      countsCache.set(ctx.guild.id, { at: Date.now(), counts });
    } catch (err) {
      ctx.log.debug({ err }, "role member counts unavailable");
    }
  }
  const known = counts;
  if (known) return { of: (role) => (everyone(role) ? ctx.guild.memberCount : (known.get(role.id) ?? 0)), exact: true };
  return { of: (role) => (everyone(role) ? ctx.guild.memberCount : role.members.size), exact: ctx.guild.members.cache.size >= ctx.guild.memberCount };
}

/** tests only */
export function resetRoleCountsForTests(): void {
  countsCache.clear();
}

function hex(role: Role): string | undefined {
  const color = role.colors?.primaryColor ?? 0;
  return color ? `#${color.toString(16).padStart(6, "0").toUpperCase()}` : undefined;
}

function managedBy(role: Role): string | undefined {
  if (!role.managed) return undefined;
  if (role.tags?.premiumSubscriberRole) return "server boosts";
  return role.tags?.botId ? "a bot" : "an integration";
}

// ───────────────────────────────────────────────────────────── list_roles

const listRoles = readTool<{ query: string }>({
  name: "list_roles",
  group: "lookup",
  description:
    "List roles from highest to lowest with id, colour, member count and flags (shown separately, mentionable, managed by a bot or integration). Staff also see each role's key permissions. Use role_info for one role in depth.",
  inputSchema: toolSchema({ query: p.str('"" = all; else part of a role\'s name') }),
  input: z.object({ query: z.string().max(100) }).strict(),
  modes: BOTH_MODES,
  minRank: "member",
  askerPerms: [],
  botPerms: [],
  async run(input, ctx) {
    const want = flat(input.query, 100).replace(/^@/, "").toLowerCase();
    const all = [...ctx.guild.roles.cache.values()]
      .filter((role) => role.id !== ctx.guild.id && (!want || flat(role.name, 100).toLowerCase().includes(want)))
      .sort((a, b) => b.position - a.position || (a.id < b.id ? -1 : 1));
    const shown = all.slice(0, MAX_ROLES);
    const counts = await memberCounts(ctx);
    const staff = staffTurn(ctx);
    const rows = shown.map((role) => {
      const powers = staff ? grantsDanger(role.permissions.bitfield).map(permissionWord) : [];
      return lean({
        id: role.id,
        name: nameLabel(role.name),
        colour: hex(role),
        members: counts.of(role),
        shownSeparately: role.hoist || undefined,
        mentionable: role.mentionable || undefined,
        managedBy: managedBy(role),
        keyPermissions: powers.length ? (powers.includes(permissionWord("Administrator")) ? [permissionWord("Administrator")] : powers) : undefined,
      });
    });
    const more = all.length - shown.length;
    // without powers in it, the list is what members get too
    const withPowers = rows.some((row) => row.keyPermissions !== undefined);
    return found({
      summary: all.length
        ? `${count(all.length, "role")}${want ? " with that in the name" : ""}, highest first${more > 0 ? `; the first ${shown.length} are listed` : ""}.`
        : "No role has that in its name.",
      data: { roles: rows, more, ...(counts.exact ? {} : { countsMayBeLow: true }) },
      open: !withPowers,
      staffOnly: withPowers,
    });
  },
});

// ───────────────────────────────────────────────────────────── role_info

/** how members get this role, from ZARU's own tables and settings; panels only in channels the asker can open */
async function waysToGet(ctx: ToolContext, role: Role, places: Places): Promise<{ ways: JsonObject; untrusted: string[] }> {
  const db = ctx.client.db;
  const guildId = ctx.guild.id;
  const [rewards, panels, items, salaries, forms] = await Promise.all([
    optional(ctx, "level rewards", db.select().from(levelRewards).where(eq(levelRewards.guildId, guildId)), []),
    optional(ctx, "role panels", db.select().from(reactionPanels).where(eq(reactionPanels.guildId, guildId)), []),
    optional(ctx, "shop items", db.select().from(shopItems).where(eq(shopItems.guildId, guildId)), []),
    optional(ctx, "role salaries", db.select().from(guildIncomeRoles).where(eq(guildIncomeRoles.guildId, guildId)), []),
    optional(ctx, "application forms", db.select().from(applicationForms).where(and(eq(applicationForms.guildId, guildId), eq(applicationForms.open, true))), []),
  ]);
  const untrusted: string[] = [];
  const find = placeFinder(ctx);
  const panelRows: JsonObject[] = [];
  const addPanel = async (channelId: string, extra: JsonObject) => {
    const channel = await find(channelId);
    if (!channel) return;
    places.add(channel);
    panelRows.push({ channelId: channel.id, ...extra });
  };
  for (const panel of ofGuild(ctx, panels)) {
    const entry = (panel.mapping ?? []).find((m) => m?.roleId === role.id);
    if (!entry) continue;
    await addPanel(panel.channelId, { kind: "buttons", messageId: panel.messageId });
    if (entry.label && panelRows.some((row) => row.messageId === panel.messageId)) untrusted.push(`button label in <#${panel.channelId}>: ${flat(entry.label, 80)}`);
  }
  for (const panel of ctx.settings.features.emojiRolePanels ?? []) {
    if ((panel.pairs ?? []).some((pair) => pair.roleId === role.id)) await addPanel(panel.channelId, { kind: "emoji reaction", messageId: panel.messageId, mode: panel.mode });
  }
  const shop = ofGuild(ctx, items).filter((item) => item.roleId === role.id);
  for (const item of shop) untrusted.push(`shop item #${item.id}: ${flat(item.name, 80)}${item.description ? ` - ${flat(item.description, 150)}` : ""}`);
  const applied = ofGuild(ctx, forms).filter((form) => form.open && form.roleId === role.id);
  for (const form of applied) untrusted.push(`application form: ${flat(form.name, 80)} (used with /apply)`);
  const { community, features } = ctx.settings;
  const delayed = (features.delayedRoles ?? []).find((entry) => entry.roleId === role.id);
  return {
    untrusted,
    ways: lean({
      atLevels: ofGuild(ctx, rewards).filter((row) => row.roleId === role.id).map((row) => row.level).sort((a, b) => a - b),
      panels: panelRows,
      shopItems: shop.map((item) => lean({ id: item.id, price: item.price, stock: item.stock })),
      applications: applied.length || undefined,
      salary: ofGuild(ctx, salaries).find((row) => row.roleId === role.id)?.amount,
      onJoining: community.autoRoleId === role.id || undefined,
      afterVerifying: features.verifyRoleId === role.id || undefined,
      minutesAfterJoining: delayed?.delayMinutes,
      byBoosting: role.tags?.premiumSubscriberRole ? true : undefined,
    }),
  };
}

const roleInfo = readTool<{ role: string }>({
  name: "role_info",
  group: "lookup",
  description:
    "Everything about one role: what it is for and how members get it (level rewards, self-role menus and reaction panels, shop items, application forms), any role salary, plus, for staff, its permissions, who can manage it and up to 25 holders.",
  inputSchema: toolSchema({ role: p.str("A role: <@&id>, an id, its name, or everyone") }),
  input: z.object({ role: z.string().max(200) }).strict(),
  modes: BOTH_MODES,
  minRank: "member",
  askerPerms: [],
  botPerms: [],
  async run(input, ctx) {
    const role = resolveRole(ctx, input.role, { exact: false, allowEveryone: true });
    const isEveryone = role.id === ctx.guild.id;
    const mention = isEveryone ? "@everyone" : `<@&${role.id}>`;
    const places = new Places(ctx);
    const [counts, how] = await Promise.all([memberCounts(ctx), waysToGet(ctx, role, places)]);
    const ways = Object.fromEntries(Object.entries(how.ways).filter(([, value]) => !Array.isArray(value) || value.length > 0));
    const data = lean({
      id: role.id,
      name: isEveryone ? "@everyone" : nameLabel(role.name),
      colour: hex(role),
      members: counts.of(role),
      membersMayBeLow: counts.exact ? undefined : true,
      created: timeOf(role.createdTimestamp),
      shownSeparately: role.hoist || undefined,
      mentionable: role.mentionable || undefined,
      managedBy: managedBy(role),
      howToGet: ways,
    });
    const manager = managedBy(role);
    // a salary is what the role pays, not a way to get it
    const known = isEveryone
      ? "everyone has it"
      : Object.keys(ways).some((way) => way !== "salary")
        ? "ZARU knows how members get it (howToGet)"
        : manager
          ? `it is managed by ${manager}, so nobody can hand it out`
          : "ZARU has no automatic way to get it: staff know how members get it";
    const staff = staffTurn(ctx);
    let holders: ReturnType<typeof peopleBlock> = [];
    if (staff) {
      data.permissions = permissionKeysOf(role.permissions.bitfield).map(permissionWord);
      data.zaruRank = contextConfig(ctx)?.rows.find((row) => row.roleId === role.id)?.rank ?? null;
      data.protected = ctx.settings.features.protectedRoleIds.includes(role.id);
      if (!isEveryone) {
        data.managedByRoles = [...ctx.guild.roles.cache.values()]
          .filter((other) => other.position > role.position && other.permissions.any([P.ManageRoles, P.Administrator]))
          .sort((a, b) => b.position - a.position)
          .slice(0, 15)
          .map((other) => `<@&${other.id}>`);
        data.askerCanManage = !role.managed && (ctx.member.id === ctx.guild.ownerId || (ctx.member.permissions.has(P.ManageRoles) && ctx.member.roles.highest.comparePositionTo(role) > 0));
        data.zaruCanManage = !role.managed && ctx.me.permissions.has(P.ManageRoles) && ctx.me.roles.highest.comparePositionTo(role) > 0;
        // role.members is the cache: ask for everyone once when it is known to be short
        if (role.members.size < Math.min(MAX_HOLDERS, counts.of(role))) await optional(ctx, "the member list", discordRead(ctx, "the member list", () => fetchAllMembers(ctx.guild)), null);
        const list = [...role.members.values()].slice(0, MAX_HOLDERS);
        data.holders = list.map((member) => `<@${member.id}>`);
        data.moreHolders = Math.max(0, counts.of(role) - list.length);
        holders = peopleBlock(ctx, list);
      }
    }
    return found({
      summary: `${mention} is held by ${count(counts.of(role), "member")}; ${known}.`,
      data,
      untrusted: [...blocksOf("other", how.untrusted), ...holders],
      places,
      open: !staff,
      staffOnly: staff,
    });
  },
});

export const ROLE_READS: readonly AnyAgentTool[] = [listRoles, roleInfo];
