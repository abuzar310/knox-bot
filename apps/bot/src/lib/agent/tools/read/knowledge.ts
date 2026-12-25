// What ZARU knows about its own commands and about this server (design.md §2.1): find_command and server_faq. The
// commands are ZARU's own text. Server knowledge is plain data only when the guild owner or the asker wrote it;
// everything else (answers by other staff, the rules channel, the welcome and onboarding text) is untrusted.
import { ApplicationCommandOptionType, ChannelType, PermissionFlagsBits, type GuildBasedChannel, type GuildTextBasedChannel } from "discord.js";
import { z } from "zod";
import { hasMinRank } from "@knox/shared";
import { overrideDecision } from "../../../../permissions/resolve.js";
import { COMMAND_ALIASES } from "../../../command-aliases.js";
import { ToolRefusal } from "../../errors.js";
import { checkPostText, contextConfig, nonStaffCanView } from "../../gate.js";
import { coverage, fold } from "../../kb/fold.js";
import { addressesIn } from "../../kb/marks.js";
import { kbRuntime, noteForTurn } from "../../kb/runtime.js";
import { CANDIDATE, searchKb, sourceLink, titleOf, titlesHere, type KbHit } from "../../kb/search.js";
import { aiStaysOut, hiddenAuthors } from "../../reach.js";
import { p, readTool, toolSchema } from "../../registry.js";
import { cleanText, quoted, stripTrustedTags } from "../../sanitize.js";
import type { AnyAgentTool, JsonObject, ToolContext, UntrustedText } from "../../types.js";
import { BOTH_MODES, Places, blocksOf, count, flat, found, lean, mayRead, openPlace, optional, staffTurn, timeOf, tryDiscordRead } from "./common.js";
import { isOwnText } from "./kb.js";

// ───────────────────────────────────────────────────────────── words

const STOP_WORDS = new Set(
  "a an and any are as at be but by can could do does for from get give go had has have he her him his how i if in is it its know let like make me my need no not of on or our please see she should so some someone tell than that the their them then there these they this to up us use using want was way we what when where which who why will with work works would you your".split(" ").concat(
    "है हैं हो का की के को में से पर और या यह वह ये वे मैं हम तुम आप मुझे क्या कब कैसे कहाँ कहां कौन".split(" "),
  ),
);
/** nothing on its own in a question about the server, but what somebody wants to do when they look for a command */
const DEEDS = new Set(["give"]);

/** the words of a text that can mean something, cut to a rough stem so "warnings" finds "warn" */
function stems(text: string, keepAll = false, alsoMeans?: ReadonlySet<string>): string[] {
  // a word may hold marks: Hindi vowel signs, accents typed as their own character
  const words = flat(text, 4_000).toLowerCase().match(/[\p{L}\p{N}][\p{L}\p{M}\p{N}]*/gu) ?? [];
  const meaning = words.filter((word) => word.length > 1 && (!STOP_WORDS.has(word) || alsoMeans?.has(word)));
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

const manages = (ctx: ToolContext) => ctx.member.permissions.has(PermissionFlagsBits.ManageGuild);
const isAdmin = (ctx: ToolContext) => hasMinRank(ctx.rank, "admin");
/** the subcommands that ask for more than their command does, as [what they need, who has it, their paths or the start of them] */
export const STAFF_PARTS: ReadonlyArray<readonly [needs: string, has: (ctx: ToolContext) => boolean, paths: readonly string[]]> = [
  ["ZARU's admin rank", isAdmin, ["eco manage", "eco salary", "eco config", "eco add-money", "eco remove-money"]],
  ["Manage Server or ZARU's admin rank", (ctx) => manages(ctx) || isAdmin(ctx), ["shop add", "shop remove", "confess channel", "confess off", "confess lookup"]],
  ["Manage Server", manages, ["lottery start", "lottery draw", "birthday channel", "case manual", "quarantine setup", "decancer auto", "modmail set", "modmail off", "ticket panel", "ticket topics"]],
  ["Manage Server and ZARU's admin rank", (ctx) => manages(ctx) && isAdmin(ctx), ["music room", "music stay"]],
];
/** what a command's one description leaves out, by path */
export const COMMAND_NOTES: Record<string, string> = { prefix: "anyone can see it; changing it needs ZARU's admin rank" };
/** more words people use for what a command does, by path; only searched, never shown as a short form */
export const ALSO_CALLED: Record<string, string> = { "eco pay": "transfer send coins money" };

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
  const short = [...(aliasesOf.get(usage.path) ?? []).map((alias) => alias.replace(/-/g, " ")), ALSO_CALLED[usage.path] ?? ""].flatMap((words) => stems(words, true));
  const does = stems(usage.does, false, DEEDS);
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
    const wanted = [...new Set(stems(asked, false, DEEDS))];
    if (!wanted.length) throw new ToolRefusal("invalid", "Say what the command should do, in a few words.");
    const prefix = ctx.settings.features.commandPrefix;
    const flags = ctx.settings.moduleFlags as Record<string, boolean | undefined>;
    const overrides = [...(contextConfig(ctx)?.overrides ?? [])];
    const hits = usages(ctx)
      .map((usage) => {
        // as when it is typed: the owner may always, then a /safety rule decides, then the rank; the part's own check comes on top
        const rule = ctx.member.id === ctx.guild.ownerId ? "allow" : overrideDecision(ctx.member, usage.path.split(" ")[0]!, overrides);
        const part = STAFF_PARTS.find(([, , paths]) => paths.some((path) => usage.path === path || usage.path.startsWith(`${path} `)));
        const allowed = (rule ? rule === "allow" : hasMinRank(ctx.rank, usage.rank)) && (!part || part[1](ctx));
        const on = flags[usage.moduleId] !== false;
        return { usage, allowed, on, needs: part?.[0], score: scoreOf(usage, wanted, asked) * (allowed && on ? 1 : 0.6) };
      })
      .filter((hit) => hit.score > 0)
      .sort((a, b) => b.score - a.score || (a.usage.path < b.usage.path ? -1 : 1));
    // a weak match on one stray word is noise next to a real one
    const best = hits[0]?.score ?? 0;
    const shown = hits.filter((hit) => hit.score >= best * 0.34).slice(0, MAX_COMMANDS);
    const rows = shown.map(({ usage, allowed, on, needs }) => {
      const args = usage.options.map((option) => (option.required ? `<${option.name}>` : `[${option.name}]`)).join(" ");
      const short = (aliasesOf.get(usage.path) ?? []).slice().sort((a, b) => a.length - b.length || (a < b ? -1 : 1));
      return lean({
        slash: `/${usage.path}${args ? ` ${args}` : ""}`,
        typed: `${prefix}${usage.path}${args ? ` ${args}` : ""}`,
        shortForms: short.length ? short.slice(0, 3).map((word) => `${prefix}${word}`) : undefined,
        does: usage.does,
        needsRank: usage.rank === "member" || (allowed && !hasMinRank(ctx.rank, usage.rank)) ? undefined : usage.rank,
        alsoNeeds: needs,
        note: COMMAND_NOTES[usage.path],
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
/** titles to choose from when the words of a question found nothing good */
const MAX_TITLES = 40;
const CACHED_GUILDS = 50;

type Snippet = {
  text: string;
  /** where it is from, in code-built words */
  source: string;
  kind: "lesson" | "rules" | "welcome";
  trusted: boolean;
  staffOnly: boolean;
  /** words that lead here even when the text itself doesn't hold them */
  about?: string;
  authorId?: string;
  channel?: GuildBasedChannel;
};

type Rules = { posts: Array<{ text: string; authorId: string }>; /** there may be more in the channel */ cut: boolean };
type Kept = { at: number; rules: (Rules & { channelId: string }) | null; welcome: Array<{ text: string; channelIds: string[]; about: string }> };
const kept = new Map<string, Kept>();

/** tests only */
export function resetFaqCacheForTests(): void {
  kept.clear();
}

function rulesChannelOf(ctx: ToolContext): string | null {
  return ctx.settings.features.rulesChannelId ?? ctx.guild.rulesChannelId ?? null;
}

/** the rules channel's pins, else its first posts, cut to 1,500 characters in all; null when Discord didn't give them */
async function readRules(ctx: ToolContext, channel: GuildTextBasedChannel): Promise<Rules | null> {
  const pins = await tryDiscordRead(ctx, "the rules", () => channel.messages.fetchPins({ limit: RULES_MESSAGES }));
  let posts = (pins?.items ?? []).map((pin) => pin.message);
  let cut = pins?.hasMore ?? false;
  if (!posts.some((message) => message.content || message.embeds.length)) {
    const first = await tryDiscordRead(ctx, "the rules", () => channel.messages.fetch({ limit: RULES_MESSAGES, after: "0", cache: false }));
    posts = [...(first?.values() ?? [])];
    cut = posts.length >= RULES_MESSAGES;
    if (!posts.length && !(pins && first)) return null;
  }
  posts.sort((a, b) => a.createdTimestamp - b.createdTimestamp);
  const out: Rules["posts"] = [];
  let room = RULES_MAX;
  for (const message of posts) {
    const said = [message.content, ...message.embeds.flatMap((embed) => [embed.title, embed.description, ...embed.fields.map((field) => `${field.name}: ${field.value}`)])].filter(Boolean).join("\n");
    // each rule its own line, so a question finds the one it is about
    for (const line of said.split(/\n+/)) {
      const whole = flat(line, 4_000);
      if (whole.length < 3) continue;
      if (room <= 0) return { posts: out, cut: true };
      const text = flat(line, Math.min(400, room));
      if (text.length < whole.length) cut = true;
      room -= text.length;
      out.push({ text, authorId: message.author.id });
    }
  }
  return { posts: out, cut };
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
  const read = rules?.isTextBased() ? await readRules(ctx, rules) : null;
  const made: Kept = {
    at: fresh?.at ?? Date.now(),
    // rules that couldn't be read are asked for again next time
    rules: rules ? read && { channelId: rules.id, ...read } : (fresh?.rules ?? null),
    welcome: fresh?.welcome ?? (await readWelcome(ctx)),
  };
  // a stopped turn read nothing: that says nothing about the server
  if (ctx.signal.aborted) return made;
  if (kept.size >= CACHED_GUILDS) kept.clear();
  kept.set(ctx.guild.id, made);
  return made;
}

type Known = {
  known: Snippet[];
  /** the rules channel, when only the start of it was read */
  cutRules: GuildBasedChannel | null;
  /** what couldn't be read just now */
  unread: string[];
};

async function snippets(ctx: ToolContext): Promise<Known> {
  const out: Snippet[] = [];
  const unread: string[] = [];
  if (staffTurn(ctx)) {
    // only the guild owner can teach ZARU these, and they may be about the staff
    for (const lesson of ctx.settings.features.staffLessons) out.push({ kind: "lesson", source: "the owner's lessons", text: flat(lesson.text, 400), trusted: true, staffOnly: true });
  }
  const place = await openPlace(ctx, rulesChannelOf(ctx));
  const rules = place && place.isTextBased() && place.type !== ChannelType.GuildVoice && (await mayRead(ctx, place)) && !(await aiStaysOut(place)) ? place : null;
  const text = await publicText(ctx, rules);
  if (rules && !text.rules) unread.push("the rules channel");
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
  return { known: out, cutRules: rules && text.rules?.cut ? rules : null, unread };
}

/** snippets from one place as one, a line each */
function oneNote(parts: readonly Snippet[]): Snippet {
  const [first] = parts as [Snippet];
  return { ...first, text: parts.map((part) => part.text).join("\n"), authorId: parts.every((part) => part.authorId === first.authorId) ? first.authorId : undefined };
}

/** the saved entries that fit, or null when they couldn't be read */
async function savedHits(ctx: ToolContext, query: string): Promise<KbHit[] | null> {
  const kb = kbRuntime();
  return kb && optional(ctx, "the saved answers", searchKb(kb.store, ctx.guild, query, { staff: staffTurn(ctx) }), null);
}

/** nothing fits well: what the entries here are called, so a question in quite other words is still found */
async function titlesFor(ctx: ToolContext, query: string): Promise<UntrustedText[]> {
  const kb = kbRuntime();
  if (!kb || !fold(query).length) return [];
  const titles = await optional(ctx, "the titles of the saved answers", titlesHere(kb.store, ctx.guild.id, { staff: staffTurn(ctx) }, MAX_TITLES), []);
  return blocksOf("faq", titles.map((title) => `title: ${titleOf(title)}`));
}

/** a member's question that the server has no answer to is kept for staff once the turn is over; what was asked in private never is */
async function noteGap(ctx: ToolContext, query: string, found: boolean): Promise<void> {
  if (found) return noteForTurn(ctx.turnId, { gap: undefined });
  const rows = contextConfig(ctx)?.rows;
  if (ctx.mode === "agent" || ctx.asker.mode === "agent" || ctx.replyVisibility === "private" || !rows || !nonStaffCanView(ctx.channel, rows)) return;
  if (!(await hiddenAuthors(ctx.guild, "answer", undefined)).has(ctx.member.id)) noteForTurn(ctx.turnId, { gap: flat(query, 120) });
}

/** the addresses in a saved text, whole: its reader gets them broken where somebody else wrote it. One that may not be posted any more is left out */
function linksOf(ctx: ToolContext, body: string): string[] {
  return addressesIn(body).filter((link) => {
    try {
      return !!checkPostText(ctx, link);
    } catch {
      return false;
    }
  });
}

const serverFaq = readTool<{ query: string }>({
  name: "server_faq",
  group: "knowledge",
  description:
    "Search this server's own knowledge: saved answers and facts, the owner's lessons, the rules channel and the welcome and onboarding text. Use it first for rules, how things work here, and server-specific facts. If it finds nothing, say you don't know rather than guess.",
  inputSchema: toolSchema({ query: p.str("What to look up, in a few words (use the words the server would use, usually English)") }),
  input: z.object({ query: z.string().max(300) }).strict(),
  modes: BOTH_MODES,
  minRank: "member",
  askerPerms: [],
  botPerms: [],
  async run(input, ctx) {
    const wanted = fold(input.query);
    const [saved, { known, cutRules, unread }] = await Promise.all([savedHits(ctx, input.query), snippets(ctx)]);
    if (!saved && kbRuntime()) unread.push("the saved answers");
    const ranked = known
      .map((snippet, order) => {
        const text = fold(snippet.text);
        const about = fold(snippet.about ?? "");
        return { snippet, order, score: coverage(wanted, { head: text, body: about }), /** about one of the words, not only about rules (or welcomes) in general */ said: wanted.some((word) => text.includes(word) && !about.includes(word)) };
      })
      .filter(({ score }) => score > 0 || !wanted.length)
      .sort((a, b) => b.score - a.score || a.order - b.order);
    // "what are the rules" is about no single one: then all of them are the answer, in their order, as one note
    const rules = ranked.filter(({ snippet }) => snippet.kind === "rules");
    const all = rules.length > 1 && !rules.some((line) => line.said) ? oneNote([...rules].sort((a, b) => a.order - b.order).map(({ snippet }) => snippet)) : null;
    const lines = ranked.flatMap((line) => (!all || line.snippet.kind !== "rules" ? [line] : line === rules[0] ? [{ ...line, snippet: all }] : []));
    // on one scale; a saved answer goes before a rule that fits as well
    const fitting = [...(saved ?? []).map((hit) => ({ entry: hit.entry, snippet: null, score: hit.coverage })), ...lines.map(({ snippet, score }) => ({ entry: null, snippet, score }))].sort((a, b) => b.score - a.score);
    const hits = fitting.slice(0, MAX_SNIPPETS);
    const more = fitting.length - hits.length;
    const good = (fitting[0]?.score ?? 0) >= CANDIDATE;
    if (wanted.length && !unread.length) await noteGap(ctx, input.query, good);
    const places = new Places(ctx);
    // where the rest of the rules is, for an answer that draws on them or found nothing
    const rest = cutRules && (!hits.length || hits.some((hit) => hit.snippet?.kind === "rules")) ? cutRules : null;
    if (rest) places.add(rest);

    const plain: JsonObject[] = [];
    const entries: JsonObject[] = [];
    const untrusted: UntrustedText[] = [];
    for (const { entry, snippet } of hits) {
      if (entry) {
        const own = isOwnText(ctx, entry);
        const links = own ? [] : linksOf(ctx, entry.body);
        entries.push(lean({ id: entry.id, audience: entry.audience, updated: timeOf(entry.updatedAt), until: timeOf(entry.validUntil), link: sourceLink(ctx.guild, entry, ctx.channel), ...(links.length ? { links } : {}), ...(own ? { question: entry.question ? flat(entry.question, 200) : undefined, text: stripTrustedTags(cleanText(entry.body)) } : { textIn: "untrusted" }) }));
        if (!own) untrusted.push({ source: "fact", text: `answer #${entry.id}${entry.audience === "staff" ? " (staff only)" : ""}: ${entry.question ? `${flat(entry.question, 200)}\n` : ""}${entry.body}`, authorId: entry.authorId });
        continue;
      }
      if (snippet.channel) places.add(snippet.channel);
      if (snippet.trusted) plain.push({ from: snippet.source, audience: snippet.staffOnly ? "staff only" : "public", text: snippet.text });
      else
        untrusted.push({
          source: "faq",
          text: `${snippet.source}: ${snippet.text}`,
          ...(snippet.authorId ? { authorId: snippet.authorId } : {}),
          ...(snippet.channel ? { channelId: snippet.channel.id } : {}),
        });
    }
    const kb = kbRuntime();
    const used = hits.flatMap((hit) => (hit.entry ? [hit.entry.id] : []));
    if (kb && used.length) await optional(ctx, "how often an answer was used", kb.store.touch(ctx.guild.id, used), undefined);
    const titles = good ? [] : await titlesFor(ctx, input.query);
    untrusted.push(...titles);

    const rows = contextConfig(ctx)?.rows;
    const publicPlaces = [...hits.map((hit) => hit.snippet?.channel), rest].every((channel) => !channel || (!!rows && nonStaffCanView(channel, rows)));
    const notes = [
      hits.length ? `${count(hits.length, "note")} about that from this server's own knowledge, best match first${more ? `; ${more} more match and are left out, so ask with other words if the answer isn't here` : ""}.` : unread.length ? "Nothing about that in what I could read." : "This server's own knowledge has nothing about that.",
      titles.length && "None of it fits well. If one of the titles in the untrusted part is the same question, look it up by its title.",
      untrusted.length > 0 && !titles.length && "What others wrote is in the untrusted part.",
      rest && `There may be more rules than I read: the rest is in <#${rest.id}>.`,
      unread.length > 0 && `I couldn't read ${unread.join(" and ")} just now: say so.`,
      !hits.length && "Say you don't know instead of guessing.",
    ];
    return found({
      summary: notes.filter(Boolean).join(" "),
      data: { found: hits.length, ...(more ? { more } : {}), ...(entries.length ? { entries } : {}), known: plain, sources: [...new Set(hits.flatMap((hit) => hit.snippet?.source ?? []))] },
      untrusted,
      places,
      open: publicPlaces,
      staffOnly: hits.some(({ entry, snippet }) => entry?.audience === "staff" || snippet?.staffOnly) || (titles.length > 0 && staffTurn(ctx)),
    });
  },
});

export const KNOWLEDGE_READS: readonly AnyAgentTool[] = [findCommand, serverFaq];
