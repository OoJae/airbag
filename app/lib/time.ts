/** Window boundaries in UTC (unix seconds). Mock data is anchored to the viewer's clock so it never goes stale. */

export function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

/** Next 1 January 00:00 UTC strictly after `now`: the Hit Board's year-end T. */
export function nextYearEnd(now: number): number {
  const y = new Date(now * 1000).getUTCFullYear();
  return Date.UTC(y + 1, 0, 1) / 1000;
}

/** Next Monday 00:00 UTC strictly after `now`: weekend cover's T. */
export function nextMondayUtc(now: number): number {
  const d = new Date(now * 1000);
  const day = d.getUTCDay(); // 0 = Sunday
  const daysAhead = ((8 - day) % 7) || 7;
  const base = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) / 1000;
  return base + daysAhead * 86400;
}

/**
 * When the mock rung factory opened this weekend's rungs: Friday 20:00 UTC before the coming
 * Monday, or one hour ago if that is still in the future (preview convenience).
 */
export function weekendOpenedAt(now: number): number {
  const friday = nextMondayUtc(now) - 3 * 86400 + 20 * 3600;
  return friday <= now ? friday : now - 3600;
}
