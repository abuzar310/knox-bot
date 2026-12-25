// What a message says besides its typed text: the words in its embeds and in Discord's newer message parts (Components
// V2), which most webhooks and bots post instead of typing. Kept as Discord sends it, for whoever cuts and cleans it.
import { ComponentType, type APIEmbed } from "discord.js";

const MAX_FIELDS = 10;
const MAX_LABELS = 12;
/** a message holds at most 40 parts; this only stops a broken one */
const MAX_DEPTH = 5;

/** an embed as one line: who it speaks for, its title, text, fields and footer */
export function embedWords(embed: Pick<APIEmbed, "author" | "title" | "description" | "fields" | "footer">): string {
  const fields = (embed.fields ?? []).slice(0, MAX_FIELDS).map((field) => `${field.name}: ${field.value}`);
  return [embed.author?.name, embed.title, embed.description, ...fields, embed.footer?.text]
    .map((part) => part?.trim())
    .filter(Boolean)
    .join(" - ");
}

/** the parts of a message as Discord sends them; a discord.js component gives them with toJSON() */
type RawPart = { type?: number; content?: string; label?: string | null; placeholder?: string | null; options?: Array<{ label?: string }>; components?: RawPart[]; accessory?: RawPart };

const rawPart = (part: unknown): RawPart => (typeof (part as { toJSON?: unknown } | null)?.toJSON === "function" ? (part as { toJSON(): RawPart }).toJSON() : (part as RawPart));

/** the text blocks of a message built from components, and what its buttons and menus say */
export function componentWords(components: readonly unknown[] | null | undefined): { text: string; labels: string[] } {
  const texts: string[] = [];
  const labels: string[] = [];
  const read = (part: RawPart, depth: number): void => {
    if (!part || typeof part !== "object" || depth > MAX_DEPTH) return;
    if (part.type === ComponentType.TextDisplay && part.content?.trim()) texts.push(part.content.trim());
    if (part.type !== ComponentType.TextDisplay) for (const label of [part.label, part.placeholder, ...(part.options ?? []).map((option) => option.label)]) if (label?.trim()) labels.push(label.trim());
    for (const inner of part.components ?? []) read(inner, depth + 1);
    if (part.accessory) read(part.accessory, depth + 1);
  };
  for (const part of components ?? []) read(rawPart(part), 0);
  return { text: texts.join(" "), labels: labels.slice(0, MAX_LABELS) };
}
