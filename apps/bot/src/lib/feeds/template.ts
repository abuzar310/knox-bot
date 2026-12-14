import type { FeedKind } from "@knox/db";

export type AlertVars = {
  role: string;
  author: string;
  title: string;
  url: string;
  game: string;
  viewers: string;
  server: string;
};

export const DEFAULT_TEMPLATES: Record<FeedKind, string> = {
  youtube: "{role} **{author}** uploaded **{title}**\n{url}",
  rss: "{role} **{author}**: **{title}**\n{url}",
  twitch: "{role} **{author}** is live on Twitch: **{title}** · {game}\n{url}",
  kick: "{role} **{author}** is live on Kick: **{title}** · {game}\n{url}",
  bluesky: "{role} **{author}** on Bluesky: {title}\n{url}",
};

export const PLACEHOLDERS = "{role} {author} {title} {url} {game} {viewers} {server}";

function fill(source: string, vars: AlertVars): string {
  return source
    .replace(/\{(role|author|title|url|game|viewers|server)\}/g, (_match, key: keyof AlertVars) => vars[key] ?? "")
    .replace(/^\s+/, "")
    .slice(0, 1900);
}

/** fills a feed's message (or the kind's default) and keeps it inside Discord's content limit */
export function renderAlert(template: string | null | undefined, kind: FeedKind, vars: AlertVars): string {
  const custom = template?.trim();
  const text = fill(custom || DEFAULT_TEMPLATES[kind], vars);
  // a custom message can come out empty (just "{role}" on a feed without a ping), and Discord refuses an empty
  // message, so every alert would fail; the kind's default is used instead
  return custom && !text.trim() ? fill(DEFAULT_TEMPLATES[kind], vars) : text;
}
