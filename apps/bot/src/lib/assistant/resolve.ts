// Turning what the model (or a person) wrote into real channels, roles and members: an id, a mention, an exact
// name, or the closest name; things created earlier in the same plan are found by the name they were given.
// Actions that punish or can't be undone pass `exact`: then only an id, a mention or the exact name counts.
import { ChannelType, type CategoryChannel, type Guild, type GuildBasedChannel, type GuildMember, type Role } from "discord.js";
import { plainName } from "../server-brain.js";
import { SCAM_EVERYWHERE, describeAction, isHere, needsConfirmation, type Action } from "./actions.js";

export type Created = Map<string, string>;

const ID = /^\d{17,20}$/;

function idFrom(ref: string): string | null {
  const m = ref.match(/\d{17,20}/);
  return m ? m[0] : null;
}

function best<T extends { name: string }>(items: T[], ref: string, exact = false): T | null {
  const want = plainName(ref);
  if (!want) return null;
  const same = items.filter((i) => plainName(i.name) === want);
  // two things with the same name: only the id can say which one is meant
  if (exact) return same.length === 1 ? (same[0] ?? null) : null;
  if (same[0]) return same[0];
  const starts = items.filter((i) => plainName(i.name).startsWith(want));
  if (starts.length === 1) return starts[0] ?? null;
  // a name made only of emoji or symbols reads as "", which every word contains
  const contains = items.filter((i) => {
    const name = plainName(i.name);
    return name !== "" && (name.includes(want) || want.includes(name));
  });
  return contains.length === 1 ? (contains[0] ?? null) : null;
}

export function resolveChannel(guild: Guild, ref: string | undefined, created: Created, kinds?: ChannelType[], exact = false): GuildBasedChannel | null {
  if (!ref) return null;
  const id = ID.test(ref) ? ref : idFrom(ref) ?? created.get(plainName(ref)) ?? null;
  const pool = [...guild.channels.cache.values()].filter((c) => !c.isThread() && (!kinds || kinds.includes(c.type)));
  if (id) return pool.find((c) => c.id === id) ?? null;
  return best(pool, ref, exact);
}

export function resolveCategory(guild: Guild, ref: string | undefined, created: Created): CategoryChannel | null {
  const found = resolveChannel(guild, ref, created, [ChannelType.GuildCategory]);
  return found && found.type === ChannelType.GuildCategory ? (found as CategoryChannel) : null;
}

/** "@everyone" / "everyone" is the server's base role; other names resolve to real roles only */
export function resolveRole(guild: Guild, ref: string | undefined, created: Created, exact = false): Role | null {
  if (!ref) return null;
  const trimmed = ref.trim();
  if (/^@?everyone$/i.test(trimmed) || trimmed === guild.id) return guild.roles.everyone;
  const id = ID.test(trimmed) ? trimmed : idFrom(trimmed) ?? created.get(`role:${plainName(trimmed)}`) ?? null;
  const pool = [...guild.roles.cache.values()].filter((r) => r.id !== guild.id);
  if (id) return pool.find((r) => r.id === id) ?? null;
  return best(pool, trimmed, exact);
}

export async function resolveMember(guild: Guild, ref: string | undefined, exact = false): Promise<GuildMember | null> {
  if (!ref) return null;
  const id = ID.test(ref) ? ref : idFrom(ref);
  if (id) return guild.members.cache.get(id) ?? (await guild.members.fetch(id).catch(() => null));
  const raw = ref.replace(/^@/, "").trim();
  const want = plainName(raw);
  const pool = [...guild.members.cache.values()];
  const names = (m: GuildMember) => [m.user.username, m.displayName, m.user.globalName ?? ""];
  if (!want) {
    // "🔥🔥" has no letters to compare, and every member without a global name reads as "": only the very same name counts
    const said = raw.toLowerCase();
    const same = said ? pool.filter((m) => names(m).some((n) => n.trim().toLowerCase() === said)) : [];
    return same.length === 1 ? (same[0] ?? null) : null;
  }
  const byName = (m: GuildMember) => names(m).map(plainName).filter(Boolean);
  const same = pool.filter((m) => byName(m).includes(want));
  if (exact) {
    if (same.length) return same.length === 1 ? (same[0] ?? null) : null;
    // not in the cache yet: Discord's search, but still only someone with exactly that name
    const fetched = await guild.members.fetch({ query: raw, limit: 5 }).catch(() => null);
    const hits = fetched ? [...fetched.values()].filter((m) => byName(m).includes(want)) : [];
    return hits.length === 1 ? (hits[0] ?? null) : null;
  }
  if (same[0]) return same[0];
  const partial = pool.filter((m) => byName(m).some((n) => n.includes(want)));
  if (partial.length === 1) return partial[0] ?? null;
  const fetched = await guild.members.fetch({ query: raw, limit: 5 }).catch(() => null);
  return fetched && fetched.size === 1 ? (fetched.first() ?? null) : null;
}

/** how a found target reads on the confirm card: its real name and its id */
const memberLabel = (m: GuildMember) => `**${m.displayName}** (@${m.user.username}, id ${m.id})`;
const roleLabel = (r: Role) => `**${r.name}** (id ${r.id})`;
const channelLabel = (c: GuildBasedChannel) => `**#${c.name}** (id ${c.id})`;

/**
 * The confirm card names the real member, role and channel, and the stored plan keeps their ids, so Yes runs on
 * exactly what was shown. Names this same plan creates first are left for the run to find.
 */
export async function pinTargets(guild: Guild, actions: Action[]): Promise<{ actions: Action[]; lines: string[] }> {
  const made = new Set<string>();
  const pinned: Action[] = [];
  const lines: string[] = [];
  for (const a of actions) {
    const args = { ...a.args };
    const shown = { ...a.args };
    if (needsConfirmation([a])) {
      if (args.member) {
        const m = await resolveMember(guild, args.member, true);
        if (m) {
          args.member = m.id;
          shown.member = memberLabel(m);
        } else shown.member = `${args.member} (no exact match: this step will fail)`;
      }
      if (args.role && !made.has(`role:${plainName(args.role)}`)) {
        const r = resolveRole(guild, args.role, new Map(), true);
        if (r) {
          args.role = r.id;
          shown.role = roleLabel(r);
        } else shown.role = `${args.role} (no exact match: this step will fail)`;
      }
      const everywhere = a.type === "purge" && args.kind === "scam" && args.channel === SCAM_EVERYWHERE;
      if (args.channel && !isHere(args.channel) && !everywhere && !made.has(plainName(args.channel))) {
        // purge only works on text channels, so a voice channel with the same name doesn't make it ambiguous
        const kinds = a.type === "purge" ? [ChannelType.GuildText, ChannelType.GuildAnnouncement] : undefined;
        const c = resolveChannel(guild, args.channel, new Map(), kinds, true);
        if (c) {
          args.channel = c.id;
          shown.channel = channelLabel(c);
        } else shown.channel = `${args.channel} (no exact match: this step will fail)`;
      }
    }
    if ((a.type === "create_channel" || a.type === "create_category" || a.type === "clone_channel") && a.args.name) made.add(plainName(a.args.name));
    if ((a.type === "create_role" || a.type === "edit_role") && a.args.name) made.add(`role:${plainName(a.args.name)}`);
    pinned.push({ type: a.type, args });
    lines.push(describeAction({ type: a.type, args: shown }));
  }
  return { actions: pinned, lines };
}
