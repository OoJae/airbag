/**
 * Calibration: predicted vs realized touch rates.
 *
 * - **Predicted** (the "historical odds" a ticket shows, PLAN "Price"): 2·D*·m, from
 *   the D* (bps) and path multiplier m (×1e4) the program stored at purchase
 *   (`ClaimBought.dstar_bps`, `path_mult_e4`); research/calibration/REPORT.md §0 defines
 *   m = touch ÷ (2 × close-beyond), so 2·D*·m is the calibrated touch probability.
 * - **Market odds**: 2·p̄, the reflection price of the pool fill the buyer got.
 * - **Realized**: the rung was touched by a proven print the claim was armed for
 *   (`TouchProven.publish_time` ∈ [t0 + arm delay, T]), whatever happened to the claim
 *   afterwards (a claim sold before a later touch still counts as touched). Not touched
 *   once the claim expired, or once T + grace has passed with no such proof. Pending
 *   otherwise. Arm delay and grace come from the rung's frozen terms when the account
 *   poller has read it (defaults 30 s and 1 h, the launch policy).
 */
import { fxToNumber } from '@airbag/sdk';

import type { Store } from './db.js';

export interface CalibrationClaim {
  claim: string;
  rung: string;
  asset: number | null;
  direction: number | null;
  class: number | null;
  tauS: number | null;
  predicted: number;
  marketOdds: number | null;
  realized: 0 | 1 | null;
  cover: number;
  premium: number;
  payout: number;
  walletClass: string;
}

export interface Bucket {
  lo: number;
  hi: number;
  n: number;
  resolved: number;
  touched: number;
  meanPredicted: number | null;
  meanMarketOdds: number | null;
  realizedRate: number | null;
  ci95: [number, number] | null;
  cover: number;
  premium: number;
  payout: number;
  lossRatio: number | null;
}

export const DEFAULT_EDGES = [0, 0.05, 0.1, 0.2, 0.35, 0.5, 0.7, 1.000001];
export const HORIZONS: [string, number, number][] = [
  ['<4h', 0, 4 * 3600],
  ['4-24h', 4 * 3600, 86_400],
  ['1-3d', 86_400, 3 * 86_400],
  ['3-14d', 3 * 86_400, 14 * 86_400],
  ['>14d', 14 * 86_400, Number.MAX_SAFE_INTEGER],
];

/** Wilson score interval (95 %). */
export function wilson(k: number, n: number, z = 1.959964): [number, number] | null {
  if (n === 0) return null;
  const p = k / n;
  const d = 1 + (z * z) / n;
  const c = (p + (z * z) / (2 * n)) / d;
  const h = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / d;
  return [Math.max(0, c - h), Math.min(1, c + h)];
}

function terms(store: Store, rung: string): { armDelayS: number; graceS: number } {
  const r = store.get<{ decoded: string | null }>("SELECT decoded FROM accounts_latest WHERE address = ? AND kind = 'rung'", rung);
  try {
    const t = r?.decoded ? (JSON.parse(r.decoded) as { terms?: { armDelayS?: string; proofGraceS?: string } }).terms : undefined;
    return { armDelayS: t?.armDelayS ? Number(t.armDelayS) : 30, graceS: t?.proofGraceS ? Number(t.proofGraceS) : 3600 };
  } catch {
    return { armDelayS: 30, graceS: 3600 };
  }
}

export function calibrationClaims(store: Store, nowTs: number): CalibrationClaim[] {
  const rows = store.all<{
    claim: string;
    rung: string;
    t0: number;
    cover: number;
    premium: number;
    dstar_bps: number;
    path_mult_e4: number;
    p_bar_bits: string | null;
    status: string;
    wallet_class: string;
    asset: number | null;
    direction: number | null;
    class: number | null;
    end_ts: number | null;
  }>(
    `SELECT c.claim, c.rung, c.t0, c.cover, c.premium, c.dstar_bps, c.path_mult_e4, c.p_bar_bits, c.status, c.wallet_class,
            r.asset, r.direction, r.class, r.end_ts
       FROM claims_v c LEFT JOIN rungs r ON r.rung = c.rung
      WHERE c.buy_sig IS NOT NULL`,
  );
  const termCache = new Map<string, { armDelayS: number; graceS: number }>();
  return rows.map((c) => {
    const t = termCache.get(c.rung) ?? terms(store, c.rung);
    termCache.set(c.rung, t);
    const touch = store.get<{ ts: number | null }>(
      'SELECT MIN(publish_time) AS ts FROM proofs WHERE rung = ? AND publish_time >= ? AND (? IS NULL OR publish_time <= ?)',
      c.rung,
      c.t0 + t.armDelayS,
      c.end_ts,
      c.end_ts,
    )?.ts;
    let realized: 0 | 1 | null = null;
    if (c.status === 'paid' || (touch !== null && touch !== undefined)) realized = 1;
    else if (c.status === 'expired' || (c.end_ts !== null && nowTs > c.end_ts + t.graceS)) realized = 0;
    const predicted = Math.min(1, (2 * c.dstar_bps * c.path_mult_e4) / 1e8);
    let marketOdds: number | null = null;
    if (c.p_bar_bits) {
      try {
        marketOdds = Math.min(1, 2 * fxToNumber(BigInt(c.p_bar_bits)));
      } catch {
        marketOdds = null;
      }
    }
    return {
      claim: c.claim,
      rung: c.rung,
      asset: c.asset,
      direction: c.direction,
      class: c.class,
      tauS: c.end_ts === null ? null : c.end_ts - c.t0,
      predicted,
      marketOdds,
      realized,
      cover: c.cover,
      premium: c.premium,
      payout: c.status === 'paid' ? c.cover : 0,
      walletClass: c.wallet_class,
    };
  });
}

export function buckets(list: CalibrationClaim[], edges = DEFAULT_EDGES): Bucket[] {
  const out: Bucket[] = [];
  for (let i = 0; i + 1 < edges.length; i++) {
    const lo = edges[i];
    const hi = edges[i + 1];
    const inB = list.filter((c) => c.predicted >= lo && c.predicted < hi);
    const res = inB.filter((c) => c.realized !== null);
    const touched = res.filter((c) => c.realized === 1).length;
    const mo = inB.filter((c) => c.marketOdds !== null);
    const premium = inB.reduce((a, c) => a + c.premium, 0);
    const payout = inB.reduce((a, c) => a + c.payout, 0);
    out.push({
      lo,
      hi: Math.min(hi, 1),
      n: inB.length,
      resolved: res.length,
      touched,
      meanPredicted: res.length ? res.reduce((a, c) => a + c.predicted, 0) / res.length : null,
      meanMarketOdds: mo.length ? mo.reduce((a, c) => a + (c.marketOdds as number), 0) / mo.length : null,
      realizedRate: res.length ? touched / res.length : null,
      ci95: wilson(touched, res.length),
      cover: inB.reduce((a, c) => a + c.cover, 0),
      premium,
      payout,
      lossRatio: premium ? payout / premium : null,
    });
  }
  return out;
}

export function calibrationReport(store: Store, nowTs: number, edges = DEFAULT_EDGES) {
  const list = calibrationClaims(store, nowTs);
  const resolved = list.filter((c) => c.realized !== null);
  const brier = resolved.length ? resolved.reduce((a, c) => a + (c.predicted - (c.realized as number)) ** 2, 0) / resolved.length : null;
  const premium = list.reduce((a, c) => a + c.premium, 0);
  const payout = list.reduce((a, c) => a + c.payout, 0);
  const groups = new Map<string, CalibrationClaim[]>();
  for (const c of list) {
    const h = HORIZONS.find(([, lo, hi]) => c.tauS !== null && c.tauS >= lo && c.tauS < hi)?.[0] ?? 'unknown';
    const key = `${c.asset ?? '?'}|${c.direction ?? '?'}|${c.class ?? '?'}|${h}`;
    groups.set(key, [...(groups.get(key) ?? []), c]);
  }
  return {
    definition: {
      predicted: '2·D*·m at purchase (ClaimBought.dstar_bps × path_mult_e4), capped at 1',
      marketOdds: '2·p̄ (reflection price of the pool fill)',
      realized: 'rung touched by a proven print in [t0 + arm delay, T]; 0 once expired or past T + grace without one',
    },
    claims: list.length,
    resolved: resolved.length,
    touched: resolved.filter((c) => c.realized === 1).length,
    meanPredicted: resolved.length ? resolved.reduce((a, c) => a + c.predicted, 0) / resolved.length : null,
    realizedRate: resolved.length ? resolved.filter((c) => c.realized === 1).length / resolved.length : null,
    brier,
    premium,
    payout,
    lossRatio: premium ? payout / premium : null,
    buckets: buckets(list, edges),
    groups: [...groups.entries()].map(([key, l]) => {
      const [asset, direction, cls, horizon] = key.split('|');
      const r = l.filter((c) => c.realized !== null);
      const k = r.filter((c) => c.realized === 1).length;
      return {
        asset: asset === '?' ? null : Number(asset),
        direction: direction === '?' ? null : Number(direction),
        class: cls === '?' ? null : Number(cls),
        horizon,
        n: l.length,
        resolved: r.length,
        touched: k,
        meanPredicted: r.length ? r.reduce((a, c) => a + c.predicted, 0) / r.length : null,
        realizedRate: r.length ? k / r.length : null,
        ci95: wilson(k, r.length),
      };
    }),
  };
}
