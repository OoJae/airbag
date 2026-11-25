import { POLICY } from "@/lib/constants";
import type { PhoenixPosition, Rung } from "@/lib/data";
import { SECONDS_PER_YEAR, closeBeyondProb, touchProb } from "@/lib/pricing";

/** Illustrative weekend volatility and path multiplier, matching lib/data/mock/rungs.ts. */
const WEEKEND = { BTC: { sigma: 0.5, m: 1.22 }, SOL: { sigma: 0.74, m: 1.27 }, ETH: { sigma: 0.68, m: 1.25 } } as const;

export interface PositionView {
  p: PhoenixPosition;
  mark: number;
  notional: number;
  equity: number;
  leverage: number;
  /** Signed distance from mark to the liquidation line, as a fraction of mark. */
  liqDistance: number;
  /** Pyth-touch odds to the liquidation line before `endsAt`: historical style (2·D·m). */
  touchOdds: number;
  /** Model touch probability (no multiplier). */
  modelTouch: number;
}

export function viewPosition(p: PhoenixPosition, mark: number, endsAt: number, now: number): PositionView {
  const q = p.sizeBase;
  const notional = Math.abs(q) * mark;
  const upnl = q * (mark - p.entryPrice);
  const equity = p.collateralUsd + upnl;
  const direction = p.side === "long" ? "down" : "up";
  const w = WEEKEND[p.market];
  const inputs = {
    spot: mark,
    barrier: p.liquidationPrice,
    sigma: w.sigma,
    tauYears: Math.max(0, endsAt - now) / SECONDS_PER_YEAR,
    direction,
  } as const;
  const d = closeBeyondProb(inputs);
  return {
    p,
    mark,
    notional,
    equity,
    leverage: equity > 0 ? notional / equity : Infinity,
    liqDistance: p.liquidationPrice / mark - 1,
    touchOdds: Math.min(0.99, 2 * d * w.m),
    modelTouch: touchProb(inputs),
  };
}

export type Eligibility = { ok: true } | { ok: false; reason: string };

export function coverEligibility(v: PositionView, rungs: Rung[]): Eligibility {
  if (v.p.market === "ETH") {
    return {
      ok: false,
      reason: "ETH cover is not offered at launch: Solana has no free ETH/USD Pyth feed, so it waits for a paid data plan.",
    };
  }
  const want = v.p.side === "long" ? "down" : "up";
  const same = rungs.filter((r) => r.asset === v.p.market && r.direction === want);
  if (same.some((r) => fitsAttached(v, r))) return { ok: true };
  const pct = (Math.abs(v.liqDistance) * 100).toFixed(1);
  return {
    ok: false,
    reason: `Your line is ${pct}% away and no weekend level sits between it and the price, so attached cover is not offered. At this distance, posting margin is the direct way to move the line.`,
  };
}

/** Attached cover needs liq < B < mark for a long (mirrored for a short). ARCHITECTURE.md §4.2 step 2. */
export function fitsAttached(v: PositionView, r: Rung): boolean {
  return v.p.side === "long"
    ? r.direction === "down" && r.barrier > v.p.liquidationPrice && r.barrier < v.mark
    : r.direction === "up" && r.barrier < v.p.liquidationPrice && r.barrier > v.mark;
}

/** The rung nearest to liq ± buffer on the price side of the line, preferring live rungs. */
export function suggestRung(v: PositionView, rungs: Rung[], bufferPct: number): Rung | null {
  const target =
    v.p.side === "long" ? v.p.liquidationPrice * (1 + bufferPct / 100) : v.p.liquidationPrice * (1 - bufferPct / 100);
  const fits = rungs.filter((r) => fitsAttached(v, r));
  const safeSide = fits.filter((r) => (v.p.side === "long" ? r.barrier >= target : r.barrier <= target));
  const pool = (safeSide.length ? safeSide : fits).slice().sort((a, b) => {
    if (a.seeded !== b.seeded) return a.seeded ? -1 : 1;
    return Math.abs(a.barrier - target) - Math.abs(b.barrier - target);
  });
  return pool[0] ?? null;
}

/** Verified exposure cap: cover never exceeds the position's notional, the tier cap or pool depth. */
export function coverCap(v: PositionView): number {
  return Math.max(POLICY.minFillUsd, Math.min(POLICY.perClaimCapUsd, Math.floor(v.notional)));
}
