export const DEFAULT_PREFIX = "?";

/** discord snowflake → unix ms */
export function snowflakeTime(id: string): number {
  return Number((BigInt(id) >> 22n) + 1420070400000n);
}

export function normalizePrefix(raw: string): string | null {
  const prefix = raw.trim();
  if (prefix.length < 1 || prefix.length > 8) return null;
  if (/\s/.test(prefix)) return null;
  if (prefix === "/") return null;
  return prefix;
}

export function tokenize(rest: string): string[] {
  return rest.match(/<@!?\d+>|<@&\d+>|<#\d+>|"[^"]+"|[^\s]+/g) ?? [];
}

/** "zaru play gabru" and "ZARU, hey" — the name is enough, ? is optional */
export function zaruInvocation(content: string): { rest: string } | null {
  const match = content.trim().match(/^zaru\b[,:]?\s*([\s\S]*)$/i);
  if (!match) return null;
  return { rest: (match[1] ?? "").trim() };
}

export function matchPrefix(
  content: string,
  prefix: string,
  mentionIds: string[],
): { rest: string } | null {
  const trimmed = content.trimStart();
  const prefixes = [...new Set([prefix, "?"].filter(Boolean))].sort((a, b) => b.length - a.length);
  for (const mark of prefixes) {
    if (trimmed.startsWith(mark)) {
      return { rest: trimmed.slice(mark.length).trimStart() };
    }
  }
  for (const id of mentionIds) {
    const marks = [`<@${id}>`, `<@!${id}>`];
    for (const mark of marks) {
      if (trimmed.startsWith(mark)) {
        return { rest: trimmed.slice(mark.length).trimStart() };
      }
    }
  }
  return null;
}

type JsonOption = {
  name: string;
  type: number;
  required?: boolean;
  options?: JsonOption[];
  choices?: { name: string; value: string | number }[];
  min_value?: number;
  max_value?: number;
  min_length?: number;
  max_length?: number;
};

export type ParsedPrefixArgs = {
  subcommand: string | null;
  group: string | null;
  values: Map<string, string>;
  missing: string | null;
  /** a value the slash command would have refused (out of range, too long), said the way to tell the member */
  invalid?: string | null;
};

const STRING = 3;
const INTEGER = 4;
const BOOLEAN = 5;
const USER = 6;
const CHANNEL = 7;
const ROLE = 8;
const MENTIONABLE = 9;
const NUMBER = 10;
const ATTACHMENT = 11;
const SUB = 1;
const GROUP = 2;

function stripQuotes(token: string) {
  if (token.startsWith('"') && token.endsWith('"') && token.length >= 2) {
    return token.slice(1, -1);
  }
  return token;
}

function mentionId(token: string): string | null {
  const m = token.match(/^<@!?(\d+)>$|^<@&(\d+)>$|^<#(\d+)>$|^(\d{17,20})$/);
  if (!m) return null;
  return m[1] ?? m[2] ?? m[3] ?? m[4] ?? null;
}

/** a typed word matched to one of the option's fixed choices (by value or label, any case); null when it is none */
function pickChoice(opt: JsonOption, v: string): string | null {
  const low = v.toLowerCase();
  const hit = opt.choices!.find((c) => String(c.value).toLowerCase() === low || c.name.toLowerCase() === low);
  return hit ? String(hit.value) : null;
}

/** turn one raw token into the stored string for an option, or null when it doesn't fit the option's type */
function coerceOption(opt: JsonOption, rawValue: string): string | null {
  const v = stripQuotes(rawValue);
  if (opt.type === USER || opt.type === MENTIONABLE || opt.type === CHANNEL || opt.type === ROLE) {
    return mentionId(v);
  }
  if (opt.choices?.length) return pickChoice(opt, v);
  if (opt.type === INTEGER) return /^-?\d+$/.test(v) ? v : null;
  if (opt.type === NUMBER) {
    return /^-?\d+(\.\d+)?$/.test(v) ? v : null;
  }
  if (opt.type === BOOLEAN) {
    const low = v.toLowerCase();
    if (!["true", "false", "yes", "no", "on", "off", "1", "0"].includes(low)) return null;
    return ["true", "yes", "on", "1"].includes(low) ? "true" : "false";
  }
  return v;
}

export function parsePrefixArgs(
  options: JsonOption[] | undefined,
  tokens: string[],
): ParsedPrefixArgs {
  const values = new Map<string, string>();
  let i = 0;
  let list = options ?? [];
  let subcommand: string | null = null;
  let groupName: string | null = null;

  if (list.some((o) => o.type === GROUP) && tokens[i]) {
    const group = list.find((o) => o.type === GROUP && o.name === tokens[i]?.toLowerCase());
    if (group) {
      groupName = group.name;
      i += 1;
      list = group.options ?? [];
    }
  }
  if (list.some((o) => o.type === SUB) && tokens[i]) {
    const sub = list.find((o) => o.type === SUB && o.name === tokens[i]?.toLowerCase());
    if (sub) {
      subcommand = sub.name;
      i += 1;
      list = sub.options ?? [];
    }
  }
  // still at a level of subcommands: a word that is none of them is reported with the choices. With no word at all the
  // command decides (bare "?mix" shows the mix); getSubcommand() on the prefix path says the usage when it needs one.
  const choicesLeft = list.filter((o) => o.type === SUB || o.type === GROUP);
  if (choicesLeft.length) {
    const missing = tokens[i] ? choicesLeft.map((o) => o.name).join("|") : null;
    return { subcommand: null, group: groupName, values, missing, invalid: null };
  }

  // attachments come from the message itself, never typed tokens
  const leaf = list.filter((o) => o.type !== SUB && o.type !== GROUP && o.type !== ATTACHMENT);
  const byName = new Map(leaf.map((o) => [o.name.toLowerCase(), o] as const));

  // first pull out NAMED arguments: tokens like "name:value" or "name=value" where name is a real option. This lets
  // "eco config chat_money_min:5 chat_money_max:15" set just those, without typing every option that comes before them.
  const positional: string[] = [];
  const named = new Set<string>();
  for (const token of tokens.slice(i)) {
    const m = token.match(/^([a-zA-Z][a-zA-Z0-9_-]*)[:=]([\s\S]+)$/);
    const opt = m ? byName.get(m[1]!.toLowerCase()) : undefined;
    if (m && opt && !named.has(opt.name)) {
      const stored = coerceOption(opt, m[2]!);
      if (stored !== null) {
        values.set(opt.name, stored);
        named.add(opt.name);
        continue;
      }
    }
    positional.push(token);
  }

  // then fill the remaining options POSITIONALLY from the leftover tokens
  const posLeaf = leaf.filter((o) => !named.has(o.name));
  let p = 0;
  for (let n = 0; n < posLeaf.length; n += 1) {
    const opt = posLeaf[n]!;
    const remaining = positional.slice(p);
    if (!remaining.length) break;
    // a trailing string option swallows the rest of the line (?zaru long sentences broke on this); a fixed-choice one
    // is a single word
    if (opt.type === STRING && !opt.choices?.length && (n === posLeaf.length - 1 || posLeaf.slice(n + 1).every((o) => !o.required && o.type === STRING))) {
      values.set(opt.name, remaining.map(stripQuotes).join(" "));
      p = positional.length;
      continue;
    }
    const stored = coerceOption(opt, remaining[0]!);
    if (stored === null) {
      // this token doesn't fit; leave it for the next option (a required one with nothing valid is reported below)
      continue;
    }
    values.set(opt.name, stored);
    p += 1;
  }

  const missingOpt = leaf.find((o) => o.required && !values.has(o.name));
  return { subcommand, group: groupName, values, missing: missingOpt ? missingOpt.name : null, invalid: outOfBounds(leaf, values) };
}

/** Discord's largest safe integer option, used when a command sets no limit of its own */
const INT_LIMIT = Number.MAX_SAFE_INTEGER;

/** the first value the slash command's own limits (min/max value, min/max length) would have refused */
function outOfBounds(leaf: JsonOption[], values: Map<string, string>): string | null {
  for (const opt of leaf) {
    const raw = values.get(opt.name);
    if (raw === undefined) continue;
    if (opt.type === INTEGER || opt.type === NUMBER) {
      const n = Number(raw);
      const min = opt.min_value ?? (opt.type === INTEGER ? -INT_LIMIT : undefined);
      const max = opt.max_value ?? (opt.type === INTEGER ? INT_LIMIT : undefined);
      if (!Number.isFinite(n) || (min !== undefined && n < min) || (max !== undefined && n > max)) {
        if (opt.min_value !== undefined && opt.max_value !== undefined) return `**${opt.name}** must be from ${opt.min_value} to ${opt.max_value}.`;
        if (opt.min_value !== undefined && n < opt.min_value) return `**${opt.name}** must be at least ${opt.min_value}.`;
        if (opt.max_value !== undefined && n > opt.max_value) return `**${opt.name}** must be at most ${opt.max_value}.`;
        return `**${opt.name}** is too big a number.`;
      }
    }
    if (opt.type === STRING) {
      if (opt.min_length !== undefined && raw.length < opt.min_length) return `**${opt.name}** must be at least ${opt.min_length} characters.`;
      if (opt.max_length !== undefined && raw.length > opt.max_length) return `**${opt.name}** must be at most ${opt.max_length} characters.`;
    }
  }
  return null;
}

/** the option list for the subcommand (and group) the member picked */
export function leafOptions(options: JsonOption[] | undefined, parsed: Pick<ParsedPrefixArgs, "group" | "subcommand">): JsonOption[] {
  let list = options ?? [];
  if (parsed.group) list = list.find((o) => o.type === GROUP && o.name === parsed.group)?.options ?? [];
  if (parsed.subcommand) list = list.find((o) => o.type === SUB && o.name === parsed.subcommand)?.options ?? [];
  return list.filter((o) => o.type !== SUB && o.type !== GROUP);
}

/** ids typed for user options: a slash command gets these users resolved by Discord, a prefix command must fetch them */
export function userOptionIds(options: JsonOption[] | undefined, parsed: ParsedPrefixArgs): { name: string; id: string; mentionable: boolean }[] {
  return leafOptions(options, parsed)
    .filter((o) => (o.type === USER || o.type === MENTIONABLE) && parsed.values.has(o.name))
    .map((o) => ({ name: o.name, id: parsed.values.get(o.name)!, mentionable: o.type === MENTIONABLE }));
}

export function prefixUsage(prefix: string, name: string, options?: JsonOption[]): string {
  const bits = [`\`${prefix}${name}\``];
  const list = options ?? [];
  const subs = list.filter((o) => o.type === SUB);
  if (subs.length) {
    bits.push(`<${subs.map((s) => s.name).join("|")}>`);
    return bits.join(" ");
  }
  for (const opt of list) {
    bits.push(opt.required ? `<${opt.name}>` : `[${opt.name}]`);
  }
  return bits.join(" ");
}
