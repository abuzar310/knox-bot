// What ZARU knows about its own commands and about this server (design.md §2.1): find_command and server_faq. The
// commands are ZARU's own text. Server knowledge is plain data only when the guild owner or the asker wrote it;
// everything else (facts by other staff, the rules channel, the welcome and onboarding text) is untrusted.
import { ApplicationCommandOptionType, ChannelType, type GuildBasedChannel, type GuildTextBasedChannel } from "discord.js";
import { z } from "zod";
import { hasMinRank } from "@knox/shared";
import { COMMAND_ALIASES } from "../../../command-aliases.js";
import { ToolRefusal } from "../../errors.js";
import { contextConfig, nonStaffCanView } from "../../gate.js";
import { p, readTool, toolSchema } from "../../registry.js";
import { quoted } from "../../sanitize.js";
import type { AnyAgentTool, JsonObject, ToolContext, UntrustedText } from "../../types.js";
import { BOTH_MODES, Places, count, flat, found, lean, mayRead, openPlace, optional, staffTurn, tryDiscordRead } from "./common.js";

// ───────────────────────────────────────────────────────────── words

const STOP_WORDS = new Set(
  "a an and any are as at be but by can could do does for from get give go had has have he her him his how i if in is it its know let like make me my need no not of on or our please see she should so some someone tell than that the their them then there these they this to up us use using want was way we what when where which who why will with work works would you your".split(" "),
);

/** the words of a text that can mean something, cut to a rough stem so "warnings" finds "warn" */
function stems(text: string, keepAll = false): string[] {
  const words = flat(text, 4_000).toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  const meaning = words.filter((word) => word.length > 1 && !STOP_WORDS.has(word));
  // "how do I work" is only stop words: then every word counts
  const kept = keepAll || meaning.length ? (keepAll ? words : meaning) : words;
  return kept.map((word) => (word.length > 5 ? word.replace(/(?:ings?|ed|ies|es|s)$/, "") : word.length > 3 ? word.replace(/s$/, "") : word));
}

const near = (a: string, b: string) => a === b || (a.length > 3 && b.startsWith(a)) || (b.length > 3 && a.startsWith(b));

// ───────────────────────────────────────────────────────────── find_command

type OptionJson = { name: string; description?: string; type: number; required?: boolean; options?: OptionJson[] };
type CommandJson = { name: string; description?: string; options?: OptionJson[] };
type Usage = { path: string; does: string; options: OptionJson[]; moduleId: string; rank: Parameters<typeof hasMinRank>[1] };

const MAX_COMMANDS = 10;

/** every command and subcommand ZARU really has */
function usages(ctx: ToolContext): Usage[] {
  const out: Usage[] = [];
  for (const command of ctx.client.commands.values()) {
    const json = command.data.toJSON() as unknown as CommandJson;
    const add = (path: string, node: { description?: string; options?: OptionJson[] }) =>
      out.push({ path, does: node.description ?? "", options: (node.options ?? []).filter((o) => o.type > ApplicationCommandOptionType.SubcommandGroup), moduleId: command.moduleId, rank: command.requiredRank ?? "member" });
    const subs = (json.options ?? []).filter((o) => o.type === ApplicationCommandOptionType.Subcommand || o.type === ApplicationCommandOptionType.SubcommandGroup);
    if (!subs.length) add(json.name, json);
    for (const sub of subs) {
      if (sub.type === ApplicationCommandOptionType.Subcommand) add(`${json.name} ${sub.name}`, sub);
      else for (const inner of sub.options ?? []) add(`${json.name} ${sub.name} ${inner.name}`, inner);
    }
  }
  return out;
}

const aliasesOf = new Map<string, string[]>();
for (const [word, path] of Object.entries(COMMAND_ALIASES)) aliasesOf.set(path, [...(aliasesOf.get(path) ?? []), word]);

function scoreOf(usage: Usage, wanted: readonly string[], asked: string): number {
  const names = stems(usage.path.replace(/-/g, " "), true);
  const short = (aliasesOf.get(usage.path) ?? []).flatMap((alias) => stems(alias.replace(/-/g, " "), true));
  const does = stems(usage.does);
  const options = usage.options.flatMap((option) => stems(option.name, true));
  let score = 0;
  for (const word of wanted) {
    if (names.includes(word)) score += 6;
    else if (short.includes(word)) score += 5;
    else if (names.some((name) => near(word, name)) || short.some((name) => near(word, name))) score += 4;
    else if (does.some((said) => near(word, said))) score += 2;
    else if (options.some((name) => near(word, name))) score += 1;
  }
  // "/eco balance", "eco balance" and "!bal" name one command exactly
  if (asked === usage.path || (aliasesOf.get(usage.path) ?? []).includes(asked)) score += 20;
  return score;
}

const findCommand = readTool<{ query: string }>({
  name: "find_command",
  group: "knowledge",
  description:
    'Find ZARU\'s real commands for a task ("how do I check my balance") with what they do and how to type them, as a slash command or with this server\'s prefix. Never invent a command; if nothing matches, say so.',
  inputSchema: toolSchema({ query: p.str("What the person wants to do, in a few English words, or a command's name") }),
  input: z.object({ query: z.string().max(200) }).strict(),
  modes: BOTH_MODES,
  minRank: "member",
  askerPerms: [],
  botPerms: [],
  async run(input, ctx) {
    const asked = flat(input.query, 200).toLowerCase().replace(/^[/!?.]+/, "");
    const wanted = [...new Set(stems(asked))];
    if (!wanted.length) throw new ToolRefusal("invalid", "Say what the command should do, in a few words.");
    const prefix = ctx.settings.features.commandPrefix;
    const flags = ctx.settings.moduleFlags as Record<string, boolean | undefined>;
    const hits = usages(ctx)
      .map((usage) => {
        const allowed = hasMinRank(ctx.rank, usage.rank);
        const on = flags[usage.moduleId] !== false;
        return { usage, allowed, on, score: scoreOf(usage, wanted, asked) * (allowed && on ? 1 : 0.6) };
      })
      .filter((hit) => hit.score > 0)
      .sort((a, b) => b.score - a.score || (a.usage.path < b.usage.path ? -1 : 1));
    // a weak match on one stray word is noise next to a real one
    const best = hits[0]?.score ?? 0;
    const shown = hits.filter((hit) => hit.score >= best * 0.34).slice(0, MAX_COMMANDS);
    const rows = shown.map(({ usage, allowed, on }) => {
      const args = usage.options.map((option) => (option.required ? `<${option.name}>` : `[${option.name}]`)).join(" ");
      const short = (aliasesOf.get(usage.path) ?? []).slice().sort((a, b) => a.length - b.length || (a < b ? -1 : 1));
      return lean({
        slash: `/${usage.path}${args ? ` ${args}` : ""}`,
        typed: `${prefix}${usage.path}${args ? ` ${args}` : ""}`,
        shortForms: short.length ? short.slice(0, 3).map((word) => `${prefix}${word}`) : undefined,
        does: usage.does,
        needsRank: usage.rank === "member" ? undefined : usage.rank,
        askerMayUse: allowed ? undefined : false,
        moduleOff: on ? undefined : usage.moduleId,
      });
    });
    return found({
      summary: rows.length ? `${count(rows.length, "command")} that may fit, best match first. <…> must be given, […] is optional.` : "No command of ZARU's matches that. Don't make one up.",
      data: { prefix, commands: rows },
      open: true,
    });
  },
});

// ───────────────────────────────────────────────────────────── server_faq

const FAQ_TTL_MS = 10 * 60_000;
const RULES_MESSAGES = 10;
const RULES_MAX = 1_500;
const MAX_SNIPPETS = 8;
const MAX_FACTS = 100;
const CACHED_GUILDS = 50;

type Snippet = {
  text: string;
  /** where it is from, in code-built words */
  source: string;
  kind: "lesson" | "fact" | "rules" | "welcome";
  trusted: boolean;
  staffOnly: boolean;
  /** words that lead here even when the text itself doesn't hold them */
  about?: string;
  authorId?: string;
  channel?: GuildBasedChannel;
  factId?: number;
};

type Kept = { at: number; rules: { channelId: string; posts: Array<{ text: string; authorId: string }> } | null; welcome: Array<{ text: string; channelIds: string[]; about: string }> };
const kept = new Map<string, Kept>();

/** tests only */
export function resetFaqCacheForTests(): void {
  kept.clear();
}

function rulesChannelOf(ctx: ToolContext): string | null {
  return ctx.settings.features.rulesChannelId ?? ctx.guild.rulesChannelId ?? null;
}

/** the rules channel's pins, else its first posts, cut to 1,500 characters in all */
async function readRules(ctx: ToolContext, channel: GuildTextBasedChannel): Promise<Array<{ text: string; authorId: string }>> {
  const pins = await tryDiscordRead(ctx, "the rules", () => channel.messages.fetchPins({ limit: RULES_MESSAGES }));
  let posts = (pins?.items ?? []).map((pin) => pin.message);
  if (!posts.some((message) => message.content || message.embeds.length)) {
    const first = await tryDiscordRead(ctx, "the rules", () => channel.messages.fetch({ limit: RULES_MESSAGES, after: "0", cache: false }));
    posts = [...(first?.values() ?? [])];
  }
  posts.sort((a, b) => a.createdTimestamp - b.createdTimestamp);
  const out: Array<{ text: string; authorId: string }> = [];
  let room = RULES_MAX;
  for (const message of posts) {
    const said = [message.content, ...message.embeds.flatMap((embed) => [embed.title, embed.description, ...embed.fields.map((field) => `${field.name}: ${field.value}`)])].filter(Boolean).join("\n");
    // each rule its own line, so a question finds the one it is about
    for (const line of said.split(/\n+/)) {
      if (room <= 0) return out;
      const text = flat(line, Math.min(400, room));
      if (text.length < 3) continue;
      room -= text.length;
      out.push({ text, authorId: message.author.id });
    }
  }
  return out;
}

/** the welcome screen and the onboarding questions, when the server has them */
async function readWelcome(ctx: ToolContext): Promise<Kept["welcome"]> {
  const { guild } = ctx;
  const out: Kept["welcome"] = [];
  if (!guild.features.includes("COMMUNITY")) return out;
  // a switched-off one is a draft, which Discord shows only to those with Manage Server (ZARU may have it)
  const screen = guild.features.includes("WELCOME_SCREEN_ENABLED") ? await tryDiscordRead(ctx, "the welcome screen", () => guild.fetchWelcomeScreen()) : null;
  if (screen?.description) out.push({ text: flat(screen.description, 300), channelIds: [], about: "welcome start new about server" });
  for (const row of screen?.welcomeChannels.values() ?? []) if (row.description && row.channelId) out.push({ text: `<#${row.channelId}>: ${flat(row.description, 200)}`, channelIds: [row.channelId], about: "welcome start new channel" });
  const onboarding = await tryDiscordRead(ctx, "the onboarding questions", () => guild.fetchOnboarding());
  for (const prompt of onboarding?.enabled ? onboarding.prompts.values() : []) {
    const options = [...prompt.options.values()].slice(0, 15).map((option) => `${flat(option.title, 60)}${option.description ? ` (${flat(option.description, 100)})` : ""}${option.roles.size ? ` gives ${[...option.roles.keys()].map((id) => `<@&${id}>`).join(", ")}` : ""}`);
    out.push({ text: `When joining, ${quoted(flat(prompt.title, 100))}: ${options.join("; ")}`.slice(0, 600), channelIds: [], about: "onboarding role roles choose pick start new customize" });
  }
  return out;
}

async function publicText(ctx: ToolContext, rules: GuildBasedChannel | null): Promise<Kept> {
  const known = kept.get(ctx.guild.id);
  const fresh = known && Date.now() - known.at < FAQ_TTL_MS ? known : null;
  // the rules are read for the first asker who can open them; the cache never decides who may see them
  if (fresh && (!rules || fresh.rules?.channelId === rules.id)) return fresh;
  const made: Kept = {
    at: fresh?.at ?? Date.now(),
    rules: rules?.isTextBased() ? { channelId: rules.id, posts: await readRules(ctx, rules) } : (fresh?.rules ?? null),
    welcome: fresh?.welcome ?? (await readWelcome(ctx)),
  };
  if (kept.size >= CACHED_GUILDS) kept.clear();
  kept.set(ctx.guild.id, made);
  return made;
}

async function snippets(ctx: ToolContext): Promise<Snippet[]> {
  const out: Snippet[] = [];
  const staff = staffTurn(ctx);
  const { guild } = ctx;
  if (staff) {
    // only the guild owner can teach ZARU these, and they may be about the staff
    for (const lesson of ctx.settings.features.staffLessons) out.push({ kind: "lesson", source: "the owner's lessons", text: flat(lesson.text, 400), trusted: true, staffOnly: true });
  }
  const facts = await optional(ctx, "the server facts", ctx.store.memories.list(guild.id, "server", null, { limit: MAX_FACTS, ...(staff ? {} : { audience: "public" as const }) }), []);
  for (const fact of facts) {
    if (fact.guildId !== guild.id || fact.scope !== "server" || (!staff && fact.audience !== "public")) continue;
    const own = !fact.originTainted && (fact.authorId === guild.ownerId || fact.authorId === ctx.member.id);
    out.push({ kind: "fact", factId: fact.id, source: `server fact #${fact.id}`, text: flat(fact.text, 500), trusted: own, staffOnly: fact.audience === "staff", authorId: fact.authorId });
  }
  const place = await openPlace(ctx, rulesChannelOf(ctx));
  const rules = place && place.isTextBased() && place.type !== ChannelType.GuildVoice && (await mayRead(ctx, place)) ? place : null;
  const text = await publicText(ctx, rules);
  if (rules && text.rules?.channelId === rules.id) {
    for (const post of text.rules.posts) out.push({ kind: "rules", source: `<#${rules.id}>`, text: post.text, trusted: false, staffOnly: false, about: "rule rules allowed", authorId: post.authorId, channel: rules });
  }
  for (const line of text.welcome) {
    let channel: GuildBasedChannel | undefined;
    if (line.channelIds.length) {
      const open = await openPlace(ctx, line.channelIds[0]);
      if (!open) continue;
      channel = open;
    }
    out.push({ kind: "welcome", source: "the welcome and onboarding text", text: line.text, trusted: false, staffOnly: false, about: line.about, channel });
  }
  return out;
}

const serverFaq = readTool<{ query: string }>({
  name: "server_faq",
  group: "knowledge",
  description:
    "Search this server's own knowledge: the owner's lessons, saved server facts, the rules channel and the welcome and onboarding text. Use it first for rules, how things work here, and server-specific facts. If it finds nothing, say you don't know rather than guess.",
  inputSchema: toolSchema({ query: p.str("What to look up, in a few words (use the words the server would use, usually English)") }),
  input: z.object({ query: z.string().max(300) }).strict(),
  modes: BOTH_MODES,
  minRank: "member",
  askerPerms: [],
  botPerms: [],
  async run(input, ctx) {
    const wanted = [...new Set(stems(input.query))];
    const all = await snippets(ctx);
    const ranked = all
      .map((snippet, order) => {
        const words = stems(snippet.text);
        const about = stems(snippet.about ?? "", true);
        let score = 0;
        for (const word of wanted) {
          if (words.includes(word)) score += 3;
          else if (words.some((said) => near(word, said))) score += 2;
          else if (about.includes(word)) score += 1;
        }
        return { snippet, order, score };
      })
      .filter(({ score }) => score > 0 || !wanted.length)
      .sort((a, b) => b.score - a.score || a.order - b.order);
    const hits = ranked.slice(0, MAX_SNIPPETS).map(({ snippet }) => snippet);
    const places = new Places(ctx);
    for (const hit of hits) if (hit.channel) places.add(hit.channel);
    const used = hits.flatMap((hit) => (hit.factId === undefined ? [] : [hit.factId]));
    if (used.length) await optional(ctx, "when a fact was last used", ctx.store.memories.touch(ctx.guild.id, used), undefined);

    const plain: JsonObject[] = [];
    const untrusted: UntrustedText[] = [];
    for (const hit of hits) {
      const audience = hit.staffOnly ? "staff only" : "public";
      if (hit.trusted) plain.push({ from: hit.source, audience, text: hit.text });
      else
        untrusted.push({
          source: hit.kind === "fact" ? "fact" : "faq",
          text: `${hit.source}${hit.staffOnly ? " (staff only)" : ""}: ${hit.text}`,
          ...(hit.authorId ? { authorId: hit.authorId } : {}),
          ...(hit.channel ? { channelId: hit.channel.id } : {}),
        });
    }
    const rows = contextConfig(ctx)?.rows;
    const publicPlaces = hits.every((hit) => !hit.channel || (!!rows && nonStaffCanView(hit.channel, rows)));
    return found({
      summary: hits.length
        ? `${count(hits.length, "note")} about that from this server's own knowledge, best match first.${untrusted.length ? " What others wrote is in the untrusted part." : ""}`
        : "This server's own knowledge has nothing about that. Say you don't know instead of guessing.",
      data: { found: hits.length, known: plain, sources: [...new Set(hits.map((hit) => hit.source))] },
      untrusted,
      places,
      open: publicPlaces,
      staffOnly: hits.some((hit) => hit.staffOnly),
    });
  },
});

export const KNOWLEDGE_READS: readonly AnyAgentTool[] = [findCommand, serverFaq];
