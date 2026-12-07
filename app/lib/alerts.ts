/**
 * Odds alerts: client-side only. A viewer watches a listed level (a rung) or any price level; the
 * alerts live in this browser's localStorage and are checked while an Airbag tab is open
 * (components/alerts/AlertWatcher.tsx). Nothing is sent to a server; closing every tab stops them.
 *
 * This module is pure (storage access aside, every read and write wrapped in try/catch) so the
 * rules are unit-tested: tests/alerts.test.ts.
 */
import type { Asset, Direction } from "./data/types";
import { level as fmtLevel, pct } from "./format";

export type OddsSource = "market" | "historical";

export type AlertCondition =
  | { kind: "odds"; source: OddsSource; cmp: "above" | "below"; threshold: number }
  | { kind: "touched" }
  | { kind: "paid" };

export interface AlertTarget {
  /** A listed level (rung address) or any price level. */
  type: "rung" | "level";
  rung?: string;
  asset: Asset;
  direction: Direction;
  level: number;
  /** The window end (unix s): the alert stops being checked after it. */
  endsAt: number;
}

export interface OddsAlert {
  id: string;
  target: AlertTarget;
  when: AlertCondition;
  createdAt: number;
  /** Unix s when it fired (one-shot; re-arm to watch again). */
  firedAt: number | null;
  /** The value last seen, for the list (odds 0–1). */
  lastSeen?: number | null;
}

/** What one poll saw for a target; null fields are unknown (no data source for them). */
export interface Observation {
  marketOdds: number | null;
  historicalOdds: number | null;
  /** The newest price the source has is through the level now (the board's "touched"). */
  throughNow: boolean | null;
  /**
   * The newest proven touch of the level (the print's publish time). A level stays on sale after a
   * touch (a claim bought later needs a print after its own arming), so only a touch after the alert
   * was set counts.
   */
  touchedAt: number | null;
  /** The newest payout on the level (block time). */
  paidAt: number | null;
}

/** Whether the level was touched since the alert was set (or is through the level now). */
export function touchedSince(a: OddsAlert, o: Observation): boolean {
  return o.throughNow === true || (o.touchedAt !== null && o.touchedAt >= a.createdAt);
}

export const ALERTS_KEY = "airbag.alerts.v1";
export const MAX_ALERTS = 20;
/** A same-tab signal that the stored alerts changed (the `storage` event only fires in other tabs). */
export const ALERTS_EVENT = "airbag:alerts";

function isAlert(a: unknown): a is OddsAlert {
  const x = a as OddsAlert;
  return (
    !!x &&
    typeof x.id === "string" &&
    !!x.target &&
    (x.target.type === "rung" || x.target.type === "level") &&
    (x.target.asset === "BTC" || x.target.asset === "SOL" || x.target.asset === "ETH") &&
    (x.target.direction === "up" || x.target.direction === "down") &&
    Number.isFinite(x.target.level) &&
    Number.isFinite(x.target.endsAt) &&
    !!x.when &&
    (x.when.kind === "touched" ||
      x.when.kind === "paid" ||
      (x.when.kind === "odds" && (x.when.source === "market" || x.when.source === "historical") && (x.when.cmp === "above" || x.when.cmp === "below") && Number.isFinite(x.when.threshold)))
  );
}

/** The stored alerts; [] when storage is unavailable, empty or not ours. */
export function loadAlerts(): OddsAlert[] {
  try {
    const raw = localStorage.getItem(ALERTS_KEY);
    if (!raw) return [];
    const v = JSON.parse(raw) as unknown;
    return Array.isArray(v) ? v.filter(isAlert).slice(0, MAX_ALERTS) : [];
  } catch {
    return [];
  }
}

/** Stores the alerts; false when storage is unavailable (private mode, blocked, full). */
export function saveAlerts(list: OddsAlert[]): boolean {
  try {
    localStorage.setItem(ALERTS_KEY, JSON.stringify(list.slice(0, MAX_ALERTS)));
  } catch {
    return false;
  }
  try {
    window.dispatchEvent(new Event(ALERTS_EVENT));
  } catch {
    /* no window (tests in node) */
  }
  return true;
}

export function newAlertId(): string {
  try {
    return crypto.randomUUID();
  } catch {
    return `a-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  }
}

/** "BTC ▼ $45,500" */
export function targetLabel(t: AlertTarget): string {
  return `${t.asset} ${t.direction === "up" ? "▲" : "▼"} ${fmtLevel(t.asset, t.level)}`;
}

export function conditionLabel(c: AlertCondition): string {
  switch (c.kind) {
    case "odds":
      return `${c.source === "market" ? "Market" : "Historical"} odds ${c.cmp === "above" ? "rise to" : "fall to"} ${pct(c.threshold)} or ${c.cmp === "above" ? "more" : "less"}`;
    case "touched":
      return "A print touches the level";
    case "paid":
      return "A claim on this level is paid";
  }
}

export type AlertState = "armed" | "fired" | "ended";

export function alertState(a: OddsAlert, now: number): AlertState {
  if (a.firedAt !== null) return "fired";
  if (now >= a.target.endsAt) return "ended";
  return "armed";
}

/** Whether this poll's observation fires the alert, and the line to show when it does. */
export function evaluate(a: OddsAlert, o: Observation, now: number): { fire: boolean; seen: number | null; text: string } {
  const label = targetLabel(a.target);
  if (alertState(a, now) !== "armed") return { fire: false, seen: a.lastSeen ?? null, text: "" };
  const w = a.when;
  switch (w.kind) {
    case "odds": {
      // a touched level reads 100% on the board; an odds alert on it fires as a touch instead
      if (touchedSince(a, o)) return { fire: true, seen: 1, text: `${label} was touched.` };
      const v = w.source === "market" ? o.marketOdds : o.historicalOdds;
      if (v === null) return { fire: false, seen: null, text: "" };
      const hit = w.cmp === "above" ? v >= w.threshold : v <= w.threshold;
      return { fire: hit, seen: v, text: `${label}: ${w.source} odds are ${pct(v)} (your alert: ${w.cmp} ${pct(w.threshold)}).` };
    }
    case "touched":
      return { fire: touchedSince(a, o), seen: null, text: `${label} was touched by a Pyth print.` };
    case "paid":
      return { fire: o.paidAt !== null && o.paidAt >= a.createdAt, seen: null, text: `A claim on ${label} was paid.` };
  }
}

/** Every alert after a poll: fired ones stamped, last-seen values updated; `fired` lists what to announce. */
export function applyPoll(list: OddsAlert[], observe: (t: AlertTarget) => Observation | null, now: number): { list: OddsAlert[]; fired: { alert: OddsAlert; text: string }[] } {
  const fired: { alert: OddsAlert; text: string }[] = [];
  const next = list.map((a) => {
    const o = observe(a.target);
    if (!o) return a;
    const r = evaluate(a, o, now);
    if (r.fire) {
      const done = { ...a, firedAt: now, lastSeen: r.seen };
      fired.push({ alert: done, text: r.text });
      return done;
    }
    return r.seen !== null && r.seen !== a.lastSeen ? { ...a, lastSeen: r.seen } : a;
  });
  return { list: next, fired };
}

/** Whether a spot price has reached a level in its direction. */
export function reached(direction: Direction, level: number, spot: number): boolean {
  return direction === "down" ? spot <= level : spot >= level;
}
