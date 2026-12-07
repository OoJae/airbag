/**
 * Windows on the Hit Board: one board per (asset, window end), named by kind, and the "roll into the
 * next window" choice for a claim whose daily window has ended. Display logic only; buys still go
 * through the ticket and the wallet.
 */
import { ASSET_INDEX } from "./chain/units";
import type { ClaimRecord, Rung } from "./data/types";
import { eventsInWindow } from "./events";

export type WindowKind = "year-end" | "event" | "daily" | "weekend" | "other";

export const WINDOW_NAME: Record<WindowKind, string> = {
  "year-end": "Year-end",
  event: "Event window",
  daily: "Daily",
  weekend: "To Monday",
  other: "Window",
};

/**
 * What kind of window a board is, from its end and its rungs: year-end (1 Jan 00:00 UTC), an event
 * window (ends within 6 h after a scheduled print for the asset, from the deployment's tables), daily
 * (listed at most 36 h before its end), to Monday (ends Monday 00:00 UTC), else a plain window.
 */
export function windowKind(endsAt: number, rungs: Rung[]): WindowKind {
  const d = new Date(endsAt * 1000);
  const midnight = d.getUTCHours() === 0 && d.getUTCMinutes() === 0 && d.getUTCSeconds() === 0;
  if (midnight && d.getUTCMonth() === 0 && d.getUTCDate() === 1) return "year-end";
  const dep = rungs.find((r) => r.live)?.live?.deployment;
  const asset = rungs[0] ? ASSET_INDEX[rungs[0].asset] : -1;
  if (dep && eventsInWindow(dep.tables.params.events, asset, endsAt - 6 * 3600, endsAt).length) return "event";
  const created = Math.min(...rungs.map((r) => r.createdAt).filter((t) => Number.isFinite(t) && t > 0));
  if (Number.isFinite(created) && endsAt - created <= 36 * 3600) return "daily";
  if (midnight && d.getUTCDay() === 1) return "weekend";
  return "other";
}

/**
 * One board per window end (the factory lists daily and event-window rungs beside the year-end
 * ladder, in both classes), the nearest end first. Boards whose window has ended are left out unless
 * nothing else is listed.
 */
export function boardsOf(rungs: Rung[], now: number): { endsAt: number; kind: WindowKind; rungs: Rung[] }[] {
  const by = new Map<number, Rung[]>();
  for (const r of rungs) by.set(r.endsAt, [...(by.get(r.endsAt) ?? []), r]);
  const all = [...by.entries()].map(([endsAt, l]) => ({ endsAt, kind: windowKind(endsAt, l), rungs: l })).sort((a, b) => a.endsAt - b.endsAt);
  const open = all.filter((b) => b.endsAt > now);
  return open.length ? open : all.slice(-1);
}

/** Windows a claim can roll from: the rolling ones (a new window of the same kind follows). */
const ROLLING: ReadonlySet<WindowKind> = new Set<WindowKind>(["daily", "weekend"]);

/**
 * "Roll into the next window": for a claim whose rolling (daily or to-Monday) window has ended unpaid
 * (expired, or past its end and not paid), the level of the same asset and direction in the next open
 * window of the same kind, closest to the old level in percent. Null when there is none, or the
 * claim's window is not a rolling one. Only a suggestion: the viewer opens the ticket and signs.
 */
export function rollTarget(c: ClaimRecord, rungs: Rung[], now: number): Rung | null {
  const ended = c.status === "expired" || (c.status === "open" && now >= c.endsAt);
  if (!ended) return null;
  const sameEnd = rungs.filter((r) => r.endsAt === c.endsAt && r.asset === c.asset);
  const old = rungs.find((r) => r.id === c.rungId);
  const kind = windowKind(c.endsAt, sameEnd.length ? sameEnd : old ? [old] : []);
  if (!ROLLING.has(kind)) return null;
  const next = boardsOf(
    rungs.filter((r) => r.asset === c.asset && r.endsAt > now && (!r.live || r.live.rung.status === 1)),
    now,
  ).find((b) => b.endsAt > now && b.endsAt > c.endsAt && b.kind === kind);
  if (!next) return null;
  const same = next.rungs.filter((r) => r.direction === c.direction && r.seeded);
  if (!same.length) return null;
  const dist = (r: Rung) => Math.abs(r.barrier / c.barrier - 1);
  return same.reduce((best, r) => (dist(r) < dist(best) ? r : best));
}
