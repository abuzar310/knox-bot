// server_setting and block_words (design.md §2.6). Raising verification or the content filter, and adding blocked
// words, runs at once; every other server setting and every blocked word that goes needs the card.
import { GuildDefaultMessageNotifications, GuildExplicitContentFilter, GuildVerificationLevel, type Guild } from "discord.js";
import { z } from "zod";
import { HINGLISH_ABUSE, MAX_BLOCKED_WORDS, normalizeWords } from "../../../safety/blocked-words.js";
import { isSafePublicUrl } from "../../../safe-url.js";
import { assetFromTurn } from "../../assets.js";
import { ToolRefusal } from "../../errors.js";
import { checkPostText, commandFamily } from "../../gate.js";
import { stepEffect } from "../../policy.js";
import { lowerEnum, p, toolSchema } from "../../registry.js";
import { resolveChannel } from "../../resolve.js";
import { oneLine, quoted } from "../../sanitize.js";
import type { ActionType } from "../../../assistant/actions.js";
import type { AgentTool, JsonObject, Prepared, StepEffect, TargetRef, ToolContext, ToolOutcome } from "../../types.js";
import { TEXT_KINDS, driftSince, legacy, plural, readUndo, requireLatest, settingTarget, shortHash, shownLink } from "./shared.js";

// ───────────────────────────────────────────────────────────── server_setting

const SERVER_SETTINGS = ["name", "verification", "content_filter", "notifications", "system_channel", "rules_channel", "updates_channel", "icon"] as const;
type ServerSetting = (typeof SERVER_SETTINGS)[number];

/** Discord's limit on a server icon */
const MAX_ICON_BYTES = 10 * 1024 * 1024;
const ICON_TYPES = ["image/png", "image/jpeg", "image/gif"];

type ServerSettingInput = { setting: ServerSetting; value: string };
/** value: the level as a number, the channel's id, the name, or which picture; before: the same as it was (an icon's link) */
type ServerSettingPlan = { setting: ServerSetting; value: string; before: string | null };

const undoSchema = z.object({ setting: z.enum(SERVER_SETTINGS), before: z.string().max(2_000).nullable(), after: z.string().max(2_000).nullable() }).strict();

const LEVELS: Record<"verification" | "content_filter" | "notifications", Record<string, number>> = {
  verification: {
    none: GuildVerificationLevel.None,
    low: GuildVerificationLevel.Low,
    medium: GuildVerificationLevel.Medium,
    high: GuildVerificationLevel.High,
    highest: GuildVerificationLevel.VeryHigh,
  },
  content_filter: { off: GuildExplicitContentFilter.Disabled, no_role: GuildExplicitContentFilter.MembersWithoutRoles, all: GuildExplicitContentFilter.AllMembers },
  notifications: { all: GuildDefaultMessageNotifications.AllMessages, mentions: GuildDefaultMessageNotifications.OnlyMentions },
};
type LevelSetting = keyof typeof LEVELS;

const LABEL: Record<ServerSetting, string> = {
  name: "server name",
  verification: "verification level",
  content_filter: "explicit-content filter",
  notifications: "default notifications",
  system_channel: "system messages channel",
  rules_channel: "rules channel",
  updates_channel: "community updates channel",
  icon: "server icon",
};

const isLevel = (setting: ServerSetting): setting is LevelSetting => setting in LEVELS;
const levelName = (setting: LevelSetting, level: string | number | null) => Object.entries(LEVELS[setting]).find(([, n]) => String(n) === String(level))?.[0] ?? "unknown";

/** how it is set now; null for none (an icon by its hash) */
function current(guild: Guild, setting: ServerSetting): string | null {
  switch (setting) {
    case "name":
      return guild.name;
    case "verification":
      return String(guild.verificationLevel);
    case "content_filter":
      return String(guild.explicitContentFilter);
    case "notifications":
      return String(guild.defaultMessageNotifications);
    case "system_channel":
      return guild.systemChannelId ?? null;
    case "rules_channel":
      return guild.rulesChannelId ?? null;
    case "updates_channel":
      return guild.publicUpdatesChannelId ?? null;
    case "icon":
      return guild.icon;
  }
}

/** verification and the content filter are protections: up raises, down lowers; the rest change neither */
function effectFor(setting: ServerSetting, before: string | null, after: string | null, restores = false): StepEffect {
  if (setting !== "verification" && setting !== "content_filter") return stepEffect({ restores });
  return Number(after) > Number(before) ? stepEffect({ raises: true, restores }) : stepEffect({ lowers: true, restores });
}

function shown(setting: ServerSetting, value: string | null): string {
  if (value === null) return "none";
  if (isLevel(setting)) return levelName(setting, value);
  return setting.endsWith("_channel") ? `<#${value}>` : quoted(value);
}

/** the asker's own attached picture, or where on the web it comes from */
function iconSource(ctx: ToolContext, value: string): string {
  const own = ctx.attachments.some((a) => a.authorId === ctx.asker.userId && a.url === value);
  return own ? "your attached picture" : `the picture at ${shownLink(value)}`;
}

const serverTarget = (ctx: ToolContext, setting: ServerSetting) => settingTarget(ctx, `server:${setting}`, LABEL[setting]);

/** the new value, checked and in the form execute() uses */
async function readValue(ctx: ToolContext, setting: ServerSetting, raw: string): Promise<string> {
  const value = raw.trim();
  if (setting === "name") {
    if (value.length < 2 || value.length > 100) throw new ToolRefusal("invalid", "A server name has 2 to 100 characters.");
    return checkPostText(ctx, value);
  }
  if (isLevel(setting)) {
    const level = LEVELS[setting][value.toLowerCase().replace(/[\s-]+/g, "_")];
    if (level === undefined) throw new ToolRefusal("invalid", `The ${LABEL[setting]} is one of ${Object.keys(LEVELS[setting]).join(", ")}.`);
    return String(level);
  }
  if (setting === "icon") {
    const own = ctx.attachments.some((a) => a.authorId === ctx.asker.userId && a.url === value);
    if (!own && /^[a-z][a-z0-9+.-]*:/i.test(value)) {
      if (!/^https:\/\//i.test(value) || !(await isSafePublicUrl(value))) throw new ToolRefusal("invalid", "The icon has to be a public https:// link, or a picture attached to your message.");
      return value;
    }
    // the asker's own picture: this only finds and checks it, nothing is downloaded
    return String((await assetFromTurn(ctx, value, MAX_ICON_BYTES, ICON_TYPES)).attachment);
  }
  if (setting !== "system_channel" && !ctx.guild.features.includes("COMMUNITY")) throw new ToolRefusal("unsupported", `Only Community servers have a ${LABEL[setting]}.`);
  return (await resolveChannel(ctx, value, { kinds: TEXT_KINDS })).id;
}

const LEGACY: Record<Exclude<ServerSetting, "icon">, ActionType> = {
  name: "set_server_name",
  verification: "set_verification",
  content_filter: "set_content_filter",
  notifications: "set_notifications",
  system_channel: "set_server_channel",
  rules_channel: "set_server_channel",
  updates_channel: "set_server_channel",
};

async function apply(ctx: ToolContext, setting: ServerSetting, value: string | null): Promise<void> {
  const { guild, auditReason: reason } = ctx;
  if (setting === "icon") {
    await guild.setIcon(value === null ? null : (await assetFromTurn(ctx, value, MAX_ICON_BYTES, ICON_TYPES)).attachment, reason);
    return;
  }
  if (setting.endsWith("_channel")) {
    // an undo may put back "none", which the assistant's action can't say
    if (value !== null) await legacy(ctx, "set_server_channel", { name: setting.replace("_channel", ""), channel: `<#${value}>` });
    else if (setting === "system_channel") await guild.setSystemChannel(null, reason);
    else if (setting === "rules_channel") await guild.setRulesChannel(null, reason);
    else await guild.setPublicUpdatesChannel(null, reason);
    return;
  }
  await legacy(ctx, LEGACY[setting], { name: isLevel(setting) ? levelName(setting, value) : value! });
}

export const serverSetting: AgentTool<ServerSettingInput, ServerSettingPlan> = {
  name: "server_setting",
  group: "server",
  description:
    "Change one server-wide setting: name, verification, content_filter, notifications, system_channel, rules_channel, updates_channel, or icon (the asker's attached image or a link). Raising verification or the explicit-content filter runs at once; everything else, lowering them included, goes on the approval card.",
  inputSchema: toolSchema({
    setting: p.str("Which setting", SERVER_SETTINGS),
    value: p.str(
      "The new value. name: the name. verification: none, low, medium, high or highest. content_filter: off, no_role (members without a role) or all. notifications: all or mentions. The channels: a text channel's mention, id or name. icon: a public https link, or empty for the asker's attached image",
    ),
  }),
  input: z.object({ setting: lowerEnum(SERVER_SETTINGS), value: z.string().max(2_000) }).strict(),
  strict: true,
  modes: ["agent"],
  minRank: "admin",
  askerPerms: ["ManageGuild"],
  botPerms: ["ManageGuild"],
  risk: "low",
  commands: [],
  targetRule: "none",
  status: () => "Changing a server setting",
  async prepare(input, ctx) {
    const { setting } = input;
    const value = await readValue(ctx, setting, input.value);
    const now = current(ctx.guild, setting);
    if (setting !== "icon" && value === now) throw new ToolRefusal("invalid", `The ${LABEL[setting]} is already ${shown(setting, now)}.`);
    const before = setting === "icon" ? ctx.guild.iconURL({ size: 4096, extension: ctx.guild.icon?.startsWith("a_") ? "gif" : "png" }) : now;
    const effect = effectFor(setting, now, value);
    return {
      input: { setting, value, before },
      summary: setting === "icon" ? `change the server icon to ${iconSource(ctx, value)}` : `set the ${LABEL[setting]} to ${shown(setting, value)}${isLevel(setting) ? ` (now ${shown(setting, now)})` : ""}`,
      risk: effect.raises ? "low" : "confirm",
      targets: [serverTarget(ctx, setting)],
      ...(setting === "name" ? { text: value } : {}),
      effect,
    };
  },
  async execute({ input }, ctx) {
    await apply(ctx, input.setting, input.value);
    const after = input.setting === "icon" ? ctx.guild.icon : input.value;
    return {
      ok: true,
      summary: input.setting === "icon" ? "changed the server icon" : `the ${LABEL[input.setting]} is now ${shown(input.setting, input.value)}`,
      sensitive: false,
      undo: {
        tool: "server_setting",
        data: { setting: input.setting, before: input.before, after },
        summary: `put the ${LABEL[input.setting]} back`,
        fidelity: input.setting === "icon" ? "partial" : "full",
      },
    };
  },
  async prepareUndo(data, ctx): Promise<Prepared> {
    const { setting, before, after } = readUndo(undoSchema, data);
    const now = current(ctx.guild, setting);
    if (now !== after) throw driftSince(`the ${LABEL[setting]} is different now`);
    if (before !== null && setting.endsWith("_channel") && !ctx.guild.channels.cache.has(before)) throw new ToolRefusal("drift", "The channel it was before is gone.");
    await requireLatest(ctx, [serverTarget(ctx, setting).id]);
    const effect = effectFor(setting, now, before, true);
    return {
      input: { setting, value: before },
      summary: setting === "icon" ? "put the earlier server icon back" : `put the ${LABEL[setting]} back to ${shown(setting, before)}`,
      // taking a protection down again is worth a card, as it was the first time
      risk: effect.lowers ? "confirm" : "low",
      targets: [serverTarget(ctx, setting)],
      effect,
    };
  },
  async undo(prepared, ctx): Promise<ToolOutcome> {
    const { setting, value } = prepared.input as { setting: ServerSetting; value: string | null };
    await apply(ctx, setting, value);
    return { ok: true, summary: `put the ${LABEL[setting]} back${setting === "icon" ? "" : ` to ${shown(setting, value)}`}`, sensitive: false };
  },
};

// ───────────────────────────────────────────────────────────── block_words

const WORD_ACTIONS = ["add", "remove", "reset_default", "clear"] as const;
type WordAction = (typeof WORD_ACTIONS)[number];
type BlockWordsInput = { action: WordAction; words: string[] };
/** exactly the entries that come and go: a list is never replaced as a whole (design.md §2.6) */
type BlockWordsPlan = { action: WordAction; add: string[]; drop: string[] };

const wordList = z.array(z.string().max(60)).max(MAX_BLOCKED_WORDS);
const wordsUndo = z.object({ add: wordList, drop: wordList }).strict();

const MAX_SHOWN = 20;

const currentWords = (ctx: ToolContext) => normalizeWords(ctx.settings.moderation.blockedWords);
/** the entries a word to remove means: itself, or the same word saved with stars around it (*word*) */
const entriesFor = (now: readonly string[], word: string) => (now.includes(word) ? [word] : now.filter((entry) => entry.replace(/^\*+|\*+$/g, "") === word));
const wordsTarget = (ctx: ToolContext): TargetRef => settingTarget(ctx, "zaru:blocked_words", "blocked words");

/** the words behind spoilers, so the card doesn't show them to everyone */
function spoilers(words: readonly string[]): string {
  const list = words.slice(0, MAX_SHOWN).map((w) => `||${w.replace(/[|`\\<>@]/g, "") || "?"}||`);
  return `${list.join(" ")}${words.length > MAX_SHOWN ? ` and ${words.length - MAX_SHOWN} more` : ""}`;
}

function wordEffect(plan: { add: readonly string[]; drop: readonly string[] }, restores = false): StepEffect {
  return plan.drop.length ? stepEffect({ lowers: true, restores, fanout: plan.drop.length, gains: shortHash([...plan.drop].sort().join(",")) }) : stepEffect({ raises: true, restores });
}

/** adds and removes exactly these entries; the note is there when Discord refused its own rule */
async function changeWords(ctx: ToolContext, plan: { add: readonly string[]; drop: readonly string[] }): Promise<string> {
  let line = "";
  // the comma at the end keeps a list of one word a list: "all" and "default" have their own meaning in these actions
  if (plan.drop.length) ({ line } = await legacy(ctx, "unblock_words", { text: `${plan.drop.join(",")},` }));
  if (plan.add.length) ({ line } = await legacy(ctx, "block_words", { text: `${plan.add.join(",")},` }));
  const refused = /Discord refused the rule: ([\s\S]*)$/.exec(line);
  return refused ? `. The list is saved, but Discord refused its AutoMod rule (${oneLine(refused[1]!, 120)}), so chat doesn't follow the new list yet` : "";
}

function changeLine(plan: { add: readonly string[]; drop: readonly string[] }): string {
  return [plan.drop.length ? `remove ${plural(plan.drop.length, "blocked word")}` : "", plan.add.length ? `add ${plural(plan.add.length, "blocked word")}` : ""].filter(Boolean).join(" and ");
}

export const blockWords: AgentTool<BlockWordsInput, BlockWordsPlan> = {
  name: "block_words",
  group: "automod",
  description:
    "Manage the server's blocked-word list: a Discord AutoMod rule blocks the words in chat, and ZARU never says them. add or remove words, reset_default (the Hindi/Hinglish list) or clear. Removing, clearing, or a reset that drops words goes on the approval card, which lists every word that goes.",
  inputSchema: toolSchema({
    action: p.str("What to do with the list", WORD_ACTIONS),
    words: p.strs("add and remove: the words, each up to 60 characters; *word* also matches inside longer words. An empty list for reset_default and clear"),
  }),
  input: z.object({ action: lowerEnum(WORD_ACTIONS), words: z.array(z.string().max(60, "at most 60 characters each")).max(200, "at most 200 words at a time") }).strict(),
  modes: ["agent"],
  minRank: "admin",
  askerPerms: ["ManageGuild"],
  botPerms: ["ManageGuild"],
  risk: "low",
  commands: commandFamily("automod"),
  targetRule: "none",
  status: () => "Changing the blocked words",
  async prepare(input, ctx) {
    const now = currentWords(ctx);
    const typed = normalizeWords(input.words.flatMap((w) => w.split(/[,\n]+/)));
    const defaults = normalizeWords(HINGLISH_ABUSE);
    let add: string[] = [];
    let drop: string[] = [];
    if (input.action === "add" || input.action === "remove") {
      if (!typed.length) throw new ToolRefusal("invalid", "Say which words; each needs at least 2 letters.");
      if (input.action === "add") add = typed.filter((w) => !now.includes(w));
      else drop = [...new Set(typed.flatMap((w) => entriesFor(now, w)))];
      if (!add.length && !drop.length) throw new ToolRefusal("invalid", input.action === "add" ? "Those words are already blocked." : "None of those words is on the blocked list.");
    } else if (input.action === "clear") {
      drop = now;
      if (!drop.length) throw new ToolRefusal("invalid", "The blocked list is already empty.");
    } else {
      add = defaults.filter((w) => !now.includes(w));
      drop = now.filter((w) => !defaults.includes(w));
      if (!add.length && !drop.length) throw new ToolRefusal("invalid", "The blocked list is already the default one.");
    }
    if (now.length - drop.length + add.length > MAX_BLOCKED_WORDS) throw new ToolRefusal("limit", `The list holds at most ${MAX_BLOCKED_WORDS} words; it has ${now.length} now.`);
    const plan = { action: input.action, add, drop };
    const missing = input.action === "remove" ? typed.filter((w) => !entriesFor(now, w).length).length : 0;
    return {
      input: plan,
      summary: `${changeLine(plan)}${input.action === "clear" ? " (the whole list)" : input.action === "reset_default" ? " (back to the default list)" : ""}`,
      risk: drop.length ? "confirm" : "low",
      targets: [wordsTarget(ctx)],
      ...(drop.length ? { count: drop.length } : {}),
      warnings: [...(input.action === "add" ? [`ℹ️ New blocked words: ${spoilers(add)}.`] : []), ...(drop.length ? [`These words won't be blocked any more: ${spoilers(drop)}.`] : []), ...(missing ? [`${plural(missing, "word")} you named ${missing === 1 ? "isn't" : "aren't"} on the list.`] : [])],
      effect: wordEffect(plan),
    };
  },
  async execute({ input }, ctx) {
    const note = await changeWords(ctx, input);
    const done = [input.drop.length ? `removed ${plural(input.drop.length, "blocked word")}` : "", input.add.length ? `added ${plural(input.add.length, "blocked word")}` : ""].filter(Boolean).join(" and ");
    return {
      ok: true,
      summary: `${done}${note}`,
      sensitive: false,
      undo: { tool: "block_words", data: { add: input.drop, drop: input.add }, summary: "put the blocked list back", fidelity: "full" },
    };
  },
  /** entry by entry: a word someone added or removed since stays as they left it, so nothing here needs "changed since" */
  async prepareUndo(data, ctx): Promise<Prepared> {
    const back = readUndo(wordsUndo, data);
    const now = currentWords(ctx);
    const plan = { add: back.add.filter((w) => !now.includes(w)), drop: back.drop.filter((w) => now.includes(w)) };
    if (!plan.add.length && !plan.drop.length) throw driftSince("the blocked list already has none of that change");
    if (now.length - plan.drop.length + plan.add.length > MAX_BLOCKED_WORDS) throw new ToolRefusal("limit", `The list holds at most ${MAX_BLOCKED_WORDS} words; it has ${now.length} now.`);
    return {
      input: plan as JsonObject,
      summary: changeLine(plan),
      // someone changed the list since, maybe adding the same word again on purpose: the card names what goes
      risk: plan.drop.length && (await requireLatest(ctx, [wordsTarget(ctx).id]).then(() => false, () => true)) ? "confirm" : "low",
      targets: [wordsTarget(ctx)],
      ...(plan.drop.length ? { count: plan.drop.length, warnings: [`These words won't be blocked any more: ${spoilers(plan.drop)}.`] } : {}),
      effect: wordEffect(plan, true),
    };
  },
  async undo(prepared, ctx): Promise<ToolOutcome> {
    const note = await changeWords(ctx, prepared.input as { add: string[]; drop: string[] });
    return { ok: true, summary: `put the blocked list back${note}`, sensitive: false };
  },
  redact: (plan) => ({ action: plan.action, added: plan.add.length, dropped: plan.drop.length }),
};
