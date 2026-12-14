const UNIT_MS: Record<string, number> = {
  s: 1000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
  w: 7 * 86_400_000,
};

/** Discord's longest timeout, and the default ceiling for a typed length */
export const MAX_TIMEOUT_MS = 28 * UNIT_MS.d;
/** the longest temporary ban or temporary role */
export const MAX_YEAR_MS = 365 * UNIT_MS.d;

/**
 * Parse durations like `10m`, `1h`, `2d`, `2w`. Longer than `maxMs` is cut to it: 28 days (the Discord timeout cap)
 * unless the caller allows more, as a temporary ban or role does.
 */
export function parseDuration(input: string, maxMs: number = MAX_TIMEOUT_MS): number | null {
  const match = /^(\d+)([smhdw])$/i.exec(input.trim());
  if (!match) return null;
  const amount = Number(match[1]);
  const unit = match[2].toLowerCase();
  const ms = amount * UNIT_MS[unit];
  if (!Number.isFinite(ms) || ms <= 0) return null;
  return Math.min(ms, maxMs);
}

export function formatDuration(ms: number): string {
  const d = Math.floor(ms / UNIT_MS.d);
  const h = Math.floor((ms % UNIT_MS.d) / UNIT_MS.h);
  const m = Math.floor((ms % UNIT_MS.h) / UNIT_MS.m);
  const parts: string[] = [];
  if (d) parts.push(`${d}d`);
  if (h) parts.push(`${h}h`);
  if (m) parts.push(`${m}m`);
  if (!parts.length) parts.push(`${Math.max(1, Math.floor(ms / 1000))}s`);
  return parts.join(" ");
}
