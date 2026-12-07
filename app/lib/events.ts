/**
 * Scheduled events (FOMC, CPI…) as the active pricing tables carry them (`TablesParams.events`, at most
 * 8; ts 0 = an empty slot). A claim whose window contains one pays the event add-on (the largest of the
 * asset's events in [now, end]: SDK `eventAddonBps`, rungs `logic::event_addon_bps`), and sales pause
 * within `PolicyParams.event_lock_s` of each (`eventLockActive`). Display only: the board's quotes
 * already include both, from the same on-chain tables.
 */
import { utc } from "./format";

/**
 * Names for the event times staged in the tables, from tables/events.json (the file `to_tables.py`
 * writes into `TablesParams.events`; tests/events.test.ts keeps the two in step). Any other time
 * reads "Scheduled event".
 */
export const EVENT_KINDS: Readonly<Record<number, string>> = {
  1796842800: "FOMC", // 2026-12-09T19:00:00Z, statement
  1796909400: "CPI", // 2026-12-10T13:30:00Z, November CPI
};

export interface TableEvent {
  ts: bigint | number | string;
  assetMask: number;
  addonBps: number;
}

export interface WindowEvent {
  ts: number;
  kind: string;
  addonBps: number;
}

/** The asset's events with `from ≤ ts ≤ to` (the add-on's own rule), earliest first. */
export function eventsInWindow(events: readonly TableEvent[], assetIndex: number, from: number, to: number): WindowEvent[] {
  return events
    .map((e) => ({ ts: Number(e.ts), assetMask: e.assetMask, addonBps: e.addonBps }))
    .filter((e) => e.ts !== 0 && assetIndex >= 0 && assetIndex < 8 && (e.assetMask & (1 << assetIndex)) !== 0 && e.ts >= from && e.ts <= to)
    .sort((a, b) => a.ts - b.ts)
    .map((e) => ({ ts: e.ts, kind: EVENT_KINDS[e.ts] ?? "Scheduled event", addonBps: e.addonBps }));
}

/** "5 min", "90 s". */
function lockText(s: number): string {
  return s % 60 === 0 ? `${s / 60} min` : `${s} s`;
}

/**
 * One factual line for a board whose window contains scheduled events, e.g. ("Game day") "FOMC Wed 9
 * Dec, 19:00 UTC inside this window" · "price includes a +0.33% event add-on (of cover)" · "sales pause
 * 5 min either side". `gameDay` when the window ends within 6 h of its last event (an event-window
 * board). Null when there is no event.
 */
export function eventNote(
  events: WindowEvent[],
  endsAt: number,
  lockS: number | null,
  now: number,
): { gameDay: boolean; title: string; detail: string[]; pausedNow: WindowEvent | null } | null {
  if (!events.length) return null;
  const last = events[events.length - 1]!;
  const gameDay = endsAt - last.ts <= 6 * 3600;
  const names = events.map((e) => `${e.kind} ${utc(e.ts)}`).join(" and ");
  const addon = Math.max(...events.map((e) => e.addonBps));
  const detail: string[] = [];
  if (addon > 0) detail.push(`price includes a +${(addon / 100).toFixed(2)}% event add-on (of cover)${events.length > 1 ? ", the largest of them" : ""}`);
  if (lockS !== null && lockS > 0) detail.push(`sales pause ${lockText(lockS)} either side${events.length > 1 ? " of each" : ""}`);
  const pausedNow = lockS !== null && lockS > 0 ? (events.find((e) => Math.abs(now - e.ts) <= lockS) ?? null) : null;
  return {
    gameDay,
    title: `${names} inside this window`,
    detail,
    pausedNow,
  };
}
