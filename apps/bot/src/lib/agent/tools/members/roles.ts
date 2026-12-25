// Role tools (design.md §2.4): create, edit one thing, permissions, delete (after a snapshot).
import { PermissionFlagsBits, PermissionsBitField, type Role } from "discord.js";
import { z } from "zod";
import { quarantineRoleOf } from "../../../role-guard.js";
import { accessDiff, hiddenChannels, refreshRoleCounts } from "../../access-diff.js";
import { auditReason } from "../../audit.js";
import { ToolRefusal } from "../../errors.js";
import { checkPostText, grantsDanger, requireHoldsPerms, requireRoleInReach } from "../../gate.js";
import { bitsOf, permissionKeysOf } from "../../perm-words.js";
import { stepEffect } from "../../policy.js";
import { bringBackPlan } from "../../recovery/shapes.js";
import { lowerEnum, p, toolSchema } from "../../registry.js";
import { resolveRole, targetOf } from "../../resolve.js";
import { quoted } from "../../sanitize.js";
import { driftFields, fieldUndo, requireNoNewerAction, type FieldUndoData } from "../../undo-kit.js";
import type { AgentTool, JsonObject, JsonValue, PermissionKey, TargetRef, ToolContext } from "../../types.js";
import { permissionList, permissionWords, requireNoOverlap } from "./access.js";
import { HOLDERS_MAX, roleSnapshot, settingsKeysFor } from "./snapshots.js";
import { MODES, ROLE_REF, charge, isProtectedRole, isServerOwner, legacy, mappedRank, plural, refuseOpeningQuarantine, roleStillHere, rowsOf, staffLike, staffLikeWarning, undoData, undoneRow, untilSeen } from "./shared.js";

const NAME_MAX = 100;
const ROLES_MAX = 250;
/** from here on, letting everyone ping a role is close to letting them ping @everyone */
const MANY_HOLDERS = 50;
const HEX = /^#?([0-9a-f]{6})$/i;

function roleName(ctx: ToolContext, raw: string): string {
  const name = raw.replace(/\s+/g, " ").trim();
  if (!name) throw new ToolRefusal("invalid", "What should the role be called?");
  if (name.length > NAME_MAX) throw new ToolRefusal("invalid", `Role names are ${NAME_MAX} characters at most.`);
  if (/^@?(everyone|here)$/i.test(name)) throw new ToolRefusal("invalid", "Discord keeps that name for itself.");
  return checkPostText(ctx, name);
}

/** "#5865F2" or "5865f2" → "#5865f2"; "" when none was given */
function hexColor(raw: string): string {
  const value = raw.trim();
  if (!value || /^(none|default)$/i.test(value)) return "";
  const hex = HEX.exec(value)?.[1];
  if (!hex) throw new ToolRefusal("invalid", "Give the colour as a hex code like #5865f2.");
  return `#${hex.toLowerCase()}`;
}

/** how many members have the role: Discord's own count, or the cached members when it can't be read */
async function holderCount(ctx: ToolContext, role: Role): Promise<number> {
  const counts = await ctx.guild.roles.fetchMemberCounts().catch(() => null);
  return counts?.get(role.id) ?? role.members.size;
}

// ───────────────────────────────────────────────────────────── create_role

const createInput = z.object({ name: z.string(), color: z.string(), hoist: z.boolean(), mentionable: z.boolean() }).strict();
const createdRole = z.object({ role: z.string(), name: z.string(), color: z.number(), hoist: z.boolean(), mentionable: z.boolean(), permissions: z.string() }).strict();

const createRole: AgentTool<z.infer<typeof createInput>, { name: string; color: string; hoist: boolean; mentionable: boolean }> = {
  name: "create_role",
  group: "roles",
  description: "Create a role with a name, colour and display options. Use set_role_permissions afterwards to give it permissions.",
  inputSchema: toolSchema({
    name: p.str("The role's name, exactly as the asker gave it, up to 100 characters"),
    color: p.str('A hex colour like "#5865f2"; empty string for no colour'),
    hoist: p.bool("Show its members separately in the member list"),
    mentionable: p.bool("Let everyone mention it"),
  }),
  input: createInput,
  modes: MODES,
  minRank: "admin",
  askerPerms: ["ManageRoles"],
  botPerms: ["ManageRoles"],
  risk: "low",
  commands: [],
  targetRule: "none",
  async prepare(input, ctx) {
    const name = roleName(ctx, input.name);
    const color = hexColor(input.color);
    if (ctx.guild.roles.cache.size >= ROLES_MAX) throw new ToolRefusal("limit", `This server already has ${ROLES_MAX} roles, Discord's limit.`);
    const rank = staffLike(ctx, name);
    const twin = ctx.guild.roles.cache.find((role) => role.name.toLowerCase() === name.toLowerCase());
    const warnings = [...(rank ? [staffLikeWarning(rank)] : []), ...(twin ? [`There is already a role with that name: <@&${twin.id}>.`] : [])];
    const looks = [...(color ? [color] : []), ...(input.hoist ? ["shown separately"] : []), ...(input.mentionable ? ["mentionable"] : [])];
    return {
      input: { name, color, hoist: input.hoist, mentionable: input.mentionable },
      summary: `create a role called ${quoted(name)}${looks.length ? ` (${looks.join(", ")})` : ""}`,
      risk: rank ? "confirm" : "low",
      targets: [],
      creates: [{ kind: "role", name }],
      ...(warnings.length ? { warnings } : {}),
      effect: stepEffect({}),
      velocity: [charge("role")],
    };
  },
  async execute({ input }, ctx) {
    const { line, createdId } = await legacy(ctx, { type: "create_role", args: { name: input.name, ...(input.color ? { color: input.color } : {}), hoist: input.hoist, mentionable: input.mentionable } });
    const role = createdId ? ctx.guild.roles.cache.get(createdId) : undefined;
    if (!role) return { ok: true, summary: `created the role ${quoted(input.name)}`, cardLine: line };
    return {
      ok: true,
      summary: `created <@&${role.id}>`,
      data: { role: role.id },
      created: [{ kind: "role", name: input.name, id: role.id }],
      cardLine: line,
      undo: {
        tool: "create_role",
        // the permissions Discord gave it are read back: a new role starts with @everyone's
        data: { role: role.id, name: role.name, color: role.colors.primaryColor, hoist: role.hoist, mentionable: role.mentionable, permissions: role.permissions.bitfield.toString() },
        summary: `delete <@&${role.id}> again if nobody has it`,
        fidelity: "full",
      },
    };
  },
  async prepareUndo(data, ctx) {
    const plan = undoData(createdRole, data);
    const row = await undoneRow(ctx);
    const role = roleStillHere(ctx, plan.role);
    requireRoleInReach(ctx, role);
    const same = role.name === plan.name && role.colors.primaryColor === plan.color && role.hoist === plan.hoist && role.mentionable === plan.mentionable && role.permissions.bitfield.toString() === plan.permissions;
    if (!same) throw new ToolRefusal("drift", `Changed since: <@&${role.id}> isn't the way ZARU made it any more.`);
    // members ZARU hasn't loaded may have it, so only Discord's own count will do
    const counts = await ctx.guild.roles.fetchMemberCounts().catch(() => null);
    if (!counts) throw new ToolRefusal("unsupported", `I couldn't check who has <@&${role.id}>, so I left it alone.`);
    const held = counts.get(role.id) ?? role.members.size;
    if (held) throw new ToolRefusal("drift", `I left <@&${role.id}> alone: ${plural(held, "member")} ${held === 1 ? "has" : "have"} it now.`);
    const named = ctx.guild.channels.cache.some((channel) => !channel.isThread() && channel.permissionOverwrites.cache.has(role.id));
    if (named || mappedRank(ctx, role.id) || settingsKeysFor(ctx.settings, role.id).length) throw new ToolRefusal("drift", `I left <@&${role.id}> alone: channels or ZARU's settings use it now.`);
    await requireNoNewerAction(ctx, row, [role.id]);
    const hidden = hiddenChannels(ctx.guild);
    return {
      input: data,
      summary: `delete <@&${role.id}>, which ZARU just made and nobody has`,
      risk: hidden ? "confirm" : "low",
      ...(hidden ? { warnings: [`ZARU can't see ${plural(hidden, "channel")} here; if one of them uses this role, that is lost.`] } : {}),
      targets: [targetOf(role)],
      effect: stepEffect({ restores: true }),
      ownUnused: true,
    };
  },
  async undo(prepared, ctx) {
    const plan = undoData(createdRole, prepared.input);
    await roleStillHere(ctx, plan.role).delete(auditReason(ctx.auditReason, "undo: it was just created and unused"));
    return { ok: true, summary: "deleted the role ZARU had made" };
  },
};

// ───────────────────────────────────────────────────────────── edit_role

const SETTINGS = ["name", "color", "hoist", "mentionable", "move_above", "move_below"] as const;
type Setting = (typeof SETTINGS)[number];
/** what is recorded and put back: both moves are a position */
type Field = "name" | "colors" | "hoist" | "mentionable" | "position";
const FIELD: Record<Setting, Field> = { name: "name", color: "colors", hoist: "hoist", mentionable: "mentionable", move_above: "position", move_below: "position" };
const WORDS: Record<Field, string> = { name: "name", colors: "colour", hoist: "separate display", mentionable: "mention setting", position: "position" };

const editInput = z.object({ role: z.string(), setting: lowerEnum(SETTINGS), value: z.string() }).strict();
type RoleEdit = { role: string; setting: Setting; value: string | boolean; before: JsonValue; after: JsonValue };

const colorsJson = (primary: number, secondary: number | null = null, tertiary: number | null = null): JsonObject => ({ primary, secondary, tertiary });

function readField(role: Role, field: Field): JsonValue {
  if (field === "colors") return colorsJson(role.colors.primaryColor, role.colors.secondaryColor ?? null, role.colors.tertiaryColor ?? null);
  return role[field];
}

/** where the role ends up, with today's executor's rule: never at or above ZARU's or (except the owner) the asker's top role */
function moveTo(ctx: ToolContext, role: Role, other: Role, below: boolean): number {
  if (role.id === other.id) throw new ToolRefusal("invalid", "That's the same role twice.");
  const movingUp = role.position < other.position;
  // the sorted list loses the moved role before it is put back, so the index shifts by one when moving up
  const index = Math.max(1, movingUp ? (below ? other.position - 1 : other.position) : below ? other.position : other.position + 1);
  if (index >= ctx.me.roles.highest.position) throw new ToolRefusal("hierarchy", `That would put <@&${role.id}> at or above ZARU's top role.`);
  if (!isServerOwner(ctx) && index >= ctx.member.roles.highest.position) throw new ToolRefusal("hierarchy", `That would put <@&${role.id}> at or above your own top role.`);
  return index;
}

const yes = (raw: string, what: string): boolean => {
  if (/^(true|yes|on)$/i.test(raw.trim())) return true;
  if (/^(false|no|off)$/i.test(raw.trim())) return false;
  throw new ToolRefusal("invalid", `Say true or false for ${what}.`);
};

const editUndo = z.object({
  target: z.object({ kind: z.literal("role"), id: z.string(), label: z.string() }),
  before: z.record(z.enum(["name", "colors", "hoist", "mentionable", "position"]), z.any()),
  after: z.record(z.enum(["name", "colors", "hoist", "mentionable", "position"]), z.any()),
});

/** moving a staff or protected role, or giving a role a staff name where names decide, is for a person to approve */
function editWarnings(ctx: ToolContext, role: Role, field: Field, value: JsonValue): string[] {
  if (field === "position") {
    const rank = mappedRank(ctx, role.id);
    return [
      ...(rank ? [`<@&${role.id}> is mapped to ZARU rank ${rank}; moving it changes whom its members can act on.`] : []),
      ...(isProtectedRole(ctx, role.id) ? [`<@&${role.id}> is a protected role.`] : []),
    ];
  }
  const rank = field === "name" ? staffLike(ctx, String(value)) : null;
  return rank ? [staffLikeWarning(rank)] : [];
}

const editRole: AgentTool<z.infer<typeof editInput>, RoleEdit> = {
  name: "edit_role",
  group: "roles",
  description: "Change one thing about a role: name, color (#hex), hoist, mentionable, or move it directly above or below another role.",
  inputSchema: toolSchema({
    role: p.str(ROLE_REF),
    setting: p.str("What to change", SETTINGS),
    value: p.str('The new value as text: the name; a hex colour like "#5865f2" or "none"; true or false for hoist and mentionable; for move_above and move_below the other role (a mention, an id or the exact name)'),
  }),
  input: editInput,
  modes: MODES,
  minRank: "admin",
  askerPerms: ["ManageRoles"],
  botPerms: ["ManageRoles"],
  risk: "low",
  commands: [],
  targetRule: "none",
  async prepare(input, ctx) {
    const role = resolveRole(ctx, input.role);
    requireRoleInReach(ctx, role);
    const { setting } = input;
    const field = FIELD[setting];
    const targets: TargetRef[] = [targetOf(role)];
    let value: string | boolean;
    let after: JsonValue;
    let what: string;
    switch (setting) {
      case "name":
        after = value = roleName(ctx, input.value);
        what = `rename <@&${role.id}> to ${quoted(value)}`;
        break;
      case "color":
        // no colour is black to Discord
        value = hexColor(input.value) || "#000000";
        after = colorsJson(Number.parseInt(value.slice(1), 16));
        what = value === "#000000" ? `remove the colour of <@&${role.id}>` : `set the colour of <@&${role.id}> to ${value}`;
        break;
      case "hoist":
        after = value = yes(input.value, "showing it separately");
        what = value ? `show <@&${role.id}> separately in the member list` : `stop showing <@&${role.id}> separately in the member list`;
        break;
      case "mentionable":
        after = value = yes(input.value, "letting everyone mention it");
        what = value ? `let everyone mention <@&${role.id}>` : `stop everyone from mentioning <@&${role.id}>`;
        break;
      default: {
        const other = resolveRole(ctx, input.value);
        const below = setting === "move_below";
        after = moveTo(ctx, role, other, below);
        value = other.id;
        targets.push(targetOf(other));
        what = `move <@&${role.id}> directly ${below ? "below" : "above"} <@&${other.id}>`;
      }
    }
    const before = readField(role, field);
    if (JSON.stringify(before) === JSON.stringify(after)) throw new ToolRefusal("invalid", `Nothing to change: the ${WORDS[field]} of <@&${role.id}> is already that.`);
    const warnings = editWarnings(ctx, role, field, after);
    if (setting === "mentionable" && value === true) {
      const held = await holderCount(ctx, role);
      if (held >= MANY_HOLDERS) warnings.push(`Everyone will be able to ping its ${held} members at once.`);
    }
    return {
      input: { role: role.id, setting, value, before, after },
      summary: what,
      risk: warnings.length ? "confirm" : "low",
      targets,
      ...(warnings.length ? { warnings } : {}),
      effect: stepEffect({}),
    };
  },
  async execute({ input, targets, summary }, ctx) {
    const { role, setting, value, before, after } = input;
    const field = FIELD[setting];
    const { line } =
      field === "position"
        ? await legacy(ctx, { type: "move_role", args: { role, other: String(value), kind: setting === "move_below" ? "below" : "above" } })
        : await legacy(ctx, { type: "edit_role", args: { role, [setting]: value } });
    return {
      ok: true,
      summary: `done: ${summary}`,
      cardLine: line,
      undo: fieldUndo("edit_role", targets[0]!, { [field]: before }, { [field]: field === "position" ? (ctx.guild.roles.cache.get(role)?.position ?? after) : after }, `put the ${WORDS[field]} of <@&${role}> back`),
    };
  },
  async prepareUndo(data, ctx) {
    const plan = undoData(editUndo, data) as FieldUndoData;
    const field = Object.keys(plan.before)[0] as Field;
    const row = await undoneRow(ctx);
    const role = roleStillHere(ctx, plan.target.id);
    requireRoleInReach(ctx, role);
    if (driftFields({ [field]: readField(role, field) }, plan).skipped.length) throw new ToolRefusal("drift", `Changed since: the ${WORDS[field]} of <@&${role.id}> isn't what ZARU set.`);
    if (field === "position") {
      const back = Number(plan.before.position);
      if (back >= ctx.me.roles.highest.position || (!isServerOwner(ctx) && back >= ctx.member.roles.highest.position)) throw new ToolRefusal("hierarchy", `<@&${role.id}> would go back to a place at or above your top role or ZARU's.`);
    }
    await requireNoNewerAction(ctx, row, [role.id]);
    return { input: data, summary: `put the ${WORDS[field]} of <@&${role.id}> back`, risk: "low", targets: [targetOf(role)], effect: stepEffect({ restores: true }) };
  },
  async undo(prepared, ctx) {
    const plan = undoData(editUndo, prepared.input) as FieldUndoData;
    const role = roleStillHere(ctx, plan.target.id);
    const field = Object.keys(plan.before)[0] as Field;
    const reason = auditReason(ctx.auditReason, "undo");
    const back = plan.before[field];
    if (field === "position") await role.setPosition(Number(back), { reason });
    else if (field === "colors") {
      const { primary, secondary, tertiary } = back as { primary: number; secondary: number | null; tertiary: number | null };
      await role.edit({ colors: { primaryColor: primary, ...(secondary === null ? {} : { secondaryColor: secondary }), ...(tertiary === null ? {} : { tertiaryColor: tertiary }) }, reason });
    } else await role.edit({ [field]: back, reason });
    return { ok: true, summary: `put the ${WORDS[field]} of <@&${role.id}> back` };
  },
};

// ───────────────────────────────────────────────────────────── set_role_permissions

const permsInput = z.object({ role: z.string(), add: z.array(z.string()).max(60), remove: z.array(z.string()).max(60) }).strict();
const permsUndo = z.object({ role: z.string(), before: z.string(), after: z.string() }).strict();

const bitsNamed = (bits: string): PermissionsBitField => new PermissionsBitField(BigInt(bits));
const roleRef = (ctx: ToolContext, id: string): string => (id === ctx.guild.id ? "@everyone" : `<@&${id}>`);

async function permissionsDiff(ctx: ToolContext, role: Role, permissions: bigint) {
  await refreshRoleCounts(ctx.guild);
  return accessDiff(ctx.guild, { kind: "role_permissions", roleId: role.id, permissions: permissions.toString() }, rowsOf(ctx));
}

/** ZARU can only give what it has, and must keep what it needs to put this back */
function requireZaruCan(ctx: ToolContext, role: Role, added: readonly PermissionKey[], next: bigint): void {
  const missing = added.filter((key) => !ctx.me.permissions.has(PermissionFlagsBits[key]));
  if (missing.length) throw new ToolRefusal("bot_permission", `ZARU doesn't have ${permissionList(missing)} itself, so Discord won't let it give that.`);
  if (role.id !== ctx.guild.id && !ctx.me.roles.cache.has(role.id)) return;
  const rest = ctx.me.roles.cache.filter((r) => r.id !== role.id).reduce((sum, r) => sum | r.permissions.bitfield, 0n);
  if (!new PermissionsBitField(rest | next).has("ManageRoles")) throw new ToolRefusal("bot_permission", "ZARU gets **Manage Roles** from this role, so it couldn't put the change back.");
  if (role.id === ctx.guild.id) return;
  const lost = powersFrom(ctx, role, next);
  if (lost.length) throw new ToolRefusal("bot_permission", `ZARU gets ${permissionList(lost)} from this role, so it couldn't put the change back.`);
}

/** the powers ZARU has only through this role and wouldn't have once the role has these permissions */
function powersFrom(ctx: ToolContext, role: Role, next: bigint): PermissionKey[] {
  if (!ctx.me.roles.cache.has(role.id)) return [];
  const rest = ctx.me.roles.cache.filter((r) => r.id !== role.id).reduce((sum, r) => sum | r.permissions.bitfield, 0n);
  const after = new PermissionsBitField(rest | next);
  return grantsDanger(role.permissions.bitfield).filter((key) => !after.has(key));
}

const setRolePermissions: AgentTool<z.infer<typeof permsInput>, { role: string; before: string; after: string }> = {
  name: "set_role_permissions",
  group: "roles",
  description:
    "Add or remove permissions on a role (permission words). Adding any permission, or taking permissions from a role several members hold, goes on the approval card with who gains or loses what and how many members hold the role; taking permissions from @everyone runs at once. To make a role with powers for someone, give them the role first (member_role), then add the permissions.",
  inputSchema: toolSchema({ role: p.str(`${ROLE_REF}, or "everyone"`), add: p.strs("Permission words to add; an empty list for none"), remove: p.strs("Permission words to remove; an empty list for none") }),
  input: permsInput,
  strict: true,
  modes: MODES,
  minRank: "admin",
  askerPerms: ["ManageRoles"],
  botPerms: ["ManageRoles"],
  risk: "low",
  commands: [],
  targetRule: "none",
  async prepare(input, ctx) {
    const role = resolveRole(ctx, input.role, { allowEveryone: true });
    requireRoleInReach(ctx, role, { allowEveryone: true });
    const wanted = permissionWords(input.add);
    const unwanted = permissionWords(input.remove);
    if (!wanted.length && !unwanted.length) throw new ToolRefusal("invalid", "Say which permissions to add or remove.");
    requireNoOverlap(wanted, unwanted);
    const before = role.permissions.bitfield;
    const after = (before | bitsOf(wanted)) & ~bitsOf(unwanted);
    if (after === before) throw new ToolRefusal("invalid", `Nothing to change: ${roleRef(ctx, role.id)} already has it that way.`);
    const added = permissionKeysOf(after & ~before);
    const removed = permissionKeysOf(before & ~after);
    if (added.length) refuseOpeningQuarantine(ctx, role.id);
    requireHoldsPerms(ctx, added);
    requireZaruCan(ctx, role, added, after);
    const diff = await permissionsDiff(ctx, role, after);
    const everyone = role.id === ctx.guild.id;
    // several holders is a steady yes or no: the card is for the role, not for the number of people in it today
    const losing = everyone || !removed.length ? 0 : Math.max(diff.membersLosing, role.members.size);
    const several = losing > 1;
    // taking a power from the people in a role is what taking the role from them is
    const strips = losing > 0 && grantsDanger(removed).length > 0;
    if (strips && !isServerOwner(ctx) && isProtectedRole(ctx, role.id)) throw new ToolRefusal("protected", `<@&${role.id}> is a protected role, so only the server owner can take powers from it.`);
    const rank = strips ? mappedRank(ctx, role.id) : null;
    const parts = [...(added.length ? [`add ${permissionList(added)}`] : []), ...(removed.length ? [`remove ${permissionList(removed)}`] : [])];
    return {
      input: { role: role.id, before: before.toString(), after: after.toString() },
      summary: `permissions of ${roleRef(ctx, role.id)}: ${parts.join("; ")}`,
      risk: added.length ? "confirm" : "low",
      targets: everyone ? [] : [targetOf(role)],
      ...(rank ? { warnings: [`<@&${role.id}> is mapped to ZARU rank ${rank}; its members lose these powers in Discord.`] } : {}),
      effect: stepEffect({
        punishes: strips,
        grants: diff.grants || grantsDanger(added).length > 0,
        lowers: diff.lowers || added.length > 0,
        raises: everyone && !added.length,
        fanout: several ? 2 : 1,
        access: diff.lines,
        gains: diff.gains,
      }),
      velocity: [...(grantsDanger(added).length ? [charge("grant")] : []), ...(strips ? [charge("punish")] : [])],
    };
  },
  async execute({ input, summary }, ctx) {
    const role = roleStillHere(ctx, input.role);
    await role.setPermissions(BigInt(input.after), auditReason(ctx.auditReason));
    await untilSeen(() => role.permissions.bitfield.toString() === input.after);
    return {
      ok: true,
      summary: `changed ${summary}`,
      undo: { tool: "set_role_permissions", data: { role: input.role, before: input.before, after: input.after }, summary: `put the permissions of ${roleRef(ctx, input.role)} back`, fidelity: "full" },
    };
  },
  async prepareUndo(data, ctx) {
    const plan = undoData(permsUndo, data);
    const row = await undoneRow(ctx);
    const role = roleStillHere(ctx, plan.role);
    requireRoleInReach(ctx, role, { allowEveryone: true });
    if (role.permissions.bitfield.toString() !== plan.after) throw new ToolRefusal("drift", `Changed since: the permissions of ${roleRef(ctx, role.id)} aren't what ZARU set.`);
    const back = bitsNamed(plan.before).bitfield;
    const returning = permissionKeysOf(back & ~role.permissions.bitfield);
    const danger = grantsDanger(returning);
    if (danger.length) requireHoldsPerms(ctx, danger);
    requireZaruCan(ctx, role, returning, back);
    // @everyone is never a target, so a newer change to it shows as drift above
    if (role.id !== ctx.guild.id) await requireNoNewerAction(ctx, row, [role.id]);
    const diff = await permissionsDiff(ctx, role, back);
    return {
      input: data,
      summary: `put the permissions of ${roleRef(ctx, role.id)} back as they were`,
      risk: "low",
      targets: role.id === ctx.guild.id ? [] : [targetOf(role)],
      effect: stepEffect({ restores: true, lowers: returning.length > 0, raises: role.id === ctx.guild.id && !returning.length, grants: danger.length > 0, access: diff.lines, gains: diff.gains }),
      ...(danger.length ? { velocity: [charge("grant")] } : {}),
    };
  },
  async undo(prepared, ctx) {
    const plan = undoData(permsUndo, prepared.input);
    const role = roleStillHere(ctx, plan.role);
    await role.setPermissions(BigInt(plan.before), auditReason(ctx.auditReason, "undo"));
    await untilSeen(() => role.permissions.bitfield.toString() === plan.before);
    return { ok: true, summary: `put the permissions of ${roleRef(ctx, plan.role)} back` };
  },
};

// ───────────────────────────────────────────────────────────── delete_role

const deleteInput = z.object({ role: z.string() }).strict();

const deleteRole: AgentTool<z.infer<typeof deleteInput>, { role: string }> = {
  name: "delete_role",
  group: "roles",
  description: "Delete a role. Goes on the approval card. Staff roles (mapped to ZARU ranks) and protected roles can only be deleted by the server owner. Undo brings it back with a new id.",
  inputSchema: toolSchema({ role: p.str(ROLE_REF) }),
  input: deleteInput,
  strict: true,
  modes: MODES,
  minRank: "admin",
  askerPerms: ["ManageRoles"],
  botPerms: ["ManageRoles"],
  risk: "confirm",
  commands: [],
  targetRule: "none",
  async prepare(input, ctx) {
    const role = resolveRole(ctx, input.role);
    requireRoleInReach(ctx, role);
    if (quarantineRoleOf(ctx.guild.id) === role.id) throw new ToolRefusal("protected", "That's the Quarantined role; quarantine stops working without it.");
    const rank = mappedRank(ctx, role.id);
    if (!isServerOwner(ctx)) {
      if (rank) throw new ToolRefusal("protected", `<@&${role.id}> is mapped to ZARU rank **${rank}**, so only the server owner can delete it.`);
      if (isProtectedRole(ctx, role.id)) throw new ToolRefusal("protected", `<@&${role.id}> is a protected role, so only the server owner can delete it.`);
    }
    const used = settingsKeysFor(ctx.settings, role.id);
    const holders = await holderCount(ctx, role);
    const zaruLoses = powersFrom(ctx, role, 0n);
    const warnings = [
      ...(zaruLoses.length ? [`ZARU itself gets ${permissionList(zaruLoses)} from it and loses that.`] : []),
      ...(rank ? [`It is mapped to ZARU rank ${rank}; its members lose that rank.`] : []),
      ...(used.length ? [`ZARU uses it for ${used.slice(0, 5).join(", ")}${used.length > 5 ? ` and ${used.length - 5} more settings` : ""}.`] : []),
      ...(holders > HOLDERS_MAX ? [`ℹ️ Undo gives it back to the first ${HOLDERS_MAX.toLocaleString("en-US")} people only.`] : []),
      "ℹ️ If you undo this, it comes back with a new id.",
    ];
    return {
      input: { role: role.id },
      summary: `delete the role <@&${role.id}>`,
      risk: "confirm",
      targets: [targetOf(role)],
      warnings,
      effect: stepEffect({ destroys: true, access: [`held by about ${plural(holders, "member")}`] }),
      velocity: [charge("role"), charge("role_delete")],
    };
  },
  async execute({ input }, ctx) {
    const snapshot = await roleSnapshot(ctx, roleStillHere(ctx, input.role));
    const { line } = await legacy(ctx, { type: "delete_role", args: { role: input.role } });
    return { ok: true, summary: `deleted the role (id ${input.role})`, cardLine: line, snapshot, undo: bringBackPlan("role", input.role) };
  },
};

export const ROLE_TOOLS = [createRole, editRole, setRolePermissions, deleteRole];
