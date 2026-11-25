/**
 * Browser-side pricing math for display. The binding numbers come from the on-chain program
 * (`airbag_guard::pricing::buy_cost` = `airbag_math::claim_premium_floored`); this file is a
 * readable f64 twin so the UI can show quotes before the SDK is wired. Formulas follow
 * PLAN.md "Airbag spec", docs/ARCHITECTURE.md §4.2 and research/montecarlo/FINDINGS_v2.md §1.2, §1.6.
 */
import { POLICY } from "./constants";

export type Direction = "down" | "up";

/** Standard normal CDF, double-precision (Hart 1968 / West 2005). */
export function normCdf(x: number): number {
  const z = Math.abs(x);
  let c: number;
  if (z > 37) {
    c = 0;
  } else {
    const e = Math.exp((-z * z) / 2);
    if (z < 7.07106781186547) {
      let n = 3.52624965998911e-2 * z + 0.700383064443688;
      n = n * z + 6.37396220353165;
      n = n * z + 33.912866078383;
      n = n * z + 112.079291497871;
      n = n * z + 221.213596169931;
      n = n * z + 220.206867912376;
      let d = 8.83883476483184e-2 * z + 1.75566716318264;
      d = d * z + 16.064177579207;
      d = d * z + 86.7807322029461;
      d = d * z + 296.564248779674;
      d = d * z + 637.333633378831;
      d = d * z + 793.826512519948;
      d = d * z + 440.413735824752;
      c = (e * n) / d;
    } else {
      let b = z + 0.65;
      b = z + 4 / b;
      b = z + 3 / b;
      b = z + 2 / b;
      b = z + 1 / b;
      c = e / b / 2.506628274631;
    }
  }
  return x > 0 ? 1 - c : c;
}

export const SECONDS_PER_YEAR = 365 * 24 * 3600;

export interface BarrierInputs {
  spot: number;
  barrier: number;
  /** Annualised volatility (already scaled by any smile factor s). */
  sigma: number;
  /** Time left, in years. */
  tauYears: number;
  direction: Direction;
}

function totalVol(i: BarrierInputs): number {
  return Math.max(1e-9, i.sigma * Math.sqrt(Math.max(i.tauYears, 0)));
}

/**
 * D*: the price of the canonical rung, a digital that pays if the price CLOSES at or beyond the
 * barrier at T. Down: P(S_T ≤ B) = Φ(ln(B/S)/v + v/2). Up: P(S_T ≥ B) = Φ(ln(S/B)/v − v/2).
 * (Driftless GBM martingale; matches the anchor in ARCHITECTURE.md §4.1.)
 */
export function closeBeyondProb(i: BarrierInputs): number {
  if (i.direction === "down" && i.spot <= i.barrier) return 1;
  if (i.direction === "up" && i.spot >= i.barrier) return 1;
  const v = totalVol(i);
  return i.direction === "down"
    ? normCdf(Math.log(i.barrier / i.spot) / v + v / 2)
    : normCdf(Math.log(i.spot / i.barrier) / v - v / 2);
}

/**
 * Model touch probability before T (reflection principle, exact for the GBM martingale):
 * down barrier B: P_touch = 2·D_B − Put(B)/B = D_B + (S/B)·Φ(−d1);
 * up barrier H:   P_touch = 2·D_H + Call(H)/H = D_H + (S/H)·Φ(d1).
 */
export function touchProb(i: BarrierInputs): number {
  if (i.direction === "down" && i.spot <= i.barrier) return 1;
  if (i.direction === "up" && i.spot >= i.barrier) return 1;
  const v = totalVol(i);
  const d = closeBeyondProb(i);
  if (i.direction === "down") {
    const d1 = (Math.log(i.spot / i.barrier) + (v * v) / 2) / v;
    return Math.min(1, d + (i.spot / i.barrier) * normCdf(-d1));
  }
  const d1 = (Math.log(i.spot / i.barrier) + (v * v) / 2) / v;
  return Math.min(1, d + (i.spot / i.barrier) * normCdf(d1));
}

/** The replication identity in one line: one touch claim ≈ two close-beyond digitals. */
export function reflectionApprox(dStar: number): number {
  return Math.min(1, 2 * dStar);
}

/**
 * Seed needed (USD) so that a $10 cover fills within 10 % average impact, by pool odds.
 * research/montecarlo/FINDINGS_v2.md §1.2 table (X = $10 column); linear in X.
 */
const SEED_FOR_TEN: ReadonlyArray<readonly [number, number]> = [
  [0.02, 527],
  [0.05, 361],
  [0.1, 244],
  [0.2, 139],
  [0.35, 67],
];

export function seedNeededForTenUsd(odds: number): number {
  const pts = SEED_FOR_TEN;
  const first = pts[0]!;
  const last = pts[pts.length - 1]!;
  if (odds <= first[0]) return first[1] * Math.pow(first[0] / Math.max(odds, 1e-4), 0.4);
  if (odds >= last[0]) return last[1] * Math.max(0.3, (1 - odds) / (1 - last[0]));
  for (let k = 1; k < pts.length; k++) {
    const [x1, y1] = pts[k]!;
    const [x0, y0] = pts[k - 1]!;
    if (odds <= x1) {
      const t = (Math.log(odds) - Math.log(x0)) / (Math.log(x1) - Math.log(x0));
      return Math.exp(Math.log(y0) + t * (Math.log(y1) - Math.log(y0)));
    }
  }
  return last[1];
}

/** Largest cover that fills within the 10 % average-impact rule. */
export function maxFillUsd(seedUsd: number, poolOdds: number): number {
  return (10 * seedUsd) / seedNeededForTenUsd(poolOdds);
}

/** Average price impact of buying 2X YES, as a fraction of the pool price (linearised). */
export function avgImpact(coverUsd: number, seedUsd: number, poolOdds: number): number {
  const cap = maxFillUsd(seedUsd, poolOdds);
  return cap > 0 ? (POLICY.maxAvgImpact * coverUsd) / cap : Infinity;
}

export interface PremiumInputs {
  cover: number;
  /** Pool YES price before the buy. */
  poolPrice: number;
  /** Average impact fraction for this size. */
  impact: number;
  /** Oracle anchor D* (the floor in the loading; F7 fix). */
  dStar: number;
  /** Empirical path multiplier m ≥ 1 (on-chain floor, FINDINGS_v2 §1.6). */
  pathMultiplier: number;
  lambda?: number;
  eventAddOn?: number;
  gasUsd?: number;
}

export interface PremiumBreakdown {
  /** p̄: average fill price per escrowed YES. */
  avgPrice: number;
  /** 2X YES bought on the pm-AMM curve. */
  curveUsd: number;
  /** pm-AMM fee: 2 % of the USDC side (1 % PREDICT DAO, 1 % creator = Airbag). */
  feeUsd: number;
  /** Airbag loading: path multiplier m and published margin λ. */
  loadingUsd: number;
  eventUsd: number;
  gasUsd: number;
  totalUsd: number;
  /** Premium per $1 of cover. */
  ratePerDollar: number;
}

/** π = X·[2·max(p̄, D*)·m·(1+λ) + 2p̄·f′ + e] + g (ARCHITECTURE.md §4.2 step 4). */
export function claimPremium(i: PremiumInputs): PremiumBreakdown {
  const lambda = i.lambda ?? POLICY.lambda;
  const e = i.eventAddOn ?? 0;
  const g = i.gasUsd ?? POLICY.proverGasUsd;
  const m = Math.max(1, i.pathMultiplier);
  const pBar = Math.min(0.999, i.poolPrice * (1 + i.impact));
  const curveUsd = 2 * i.cover * pBar;
  const feeUsd = curveUsd * POLICY.feeOnCurve;
  const loadedUsd = 2 * i.cover * Math.max(pBar, i.dStar) * m * (1 + lambda);
  const loadingUsd = loadedUsd - curveUsd;
  const eventUsd = i.cover * e;
  const totalUsd = loadedUsd + feeUsd + eventUsd + g;
  return {
    avgPrice: pBar,
    curveUsd,
    feeUsd,
    loadingUsd,
    eventUsd,
    gasUsd: g,
    totalUsd,
    ratePerDollar: i.cover > 0 ? totalUsd / i.cover : 0,
  };
}

/**
 * Sell-back estimate: market proceeds of the escrowed 2X YES, less impact and the 2 % fee.
 * The loading is not refunded (terms-of-use.md §7.2).
 */
export function sellBackUsd(cover: number, poolPrice: number, impact: number): number {
  const out = 2 * cover * poolPrice * Math.max(0, 1 - impact);
  return Math.max(0, out * (1 - 0.02));
}

/**
 * Margin needed to move a single position's liquidation price from `liq` to `target`.
 * From C + q(P − P_entry) = mm·|q|·P (spikes/phoenix/NOTES.md §6). Long: ΔC = |q|(1 − mm)(liq − target).
 * Short: ΔC = |q|(1 + mm)(target − liq).
 */
export function marginToMoveLiq(args: {
  side: "long" | "short";
  sizeBase: number;
  liq: number;
  target: number;
  maintenance: number;
}): number {
  const q = Math.abs(args.sizeBase);
  return args.side === "long"
    ? Math.max(0, q * (1 - args.maintenance) * (args.liq - args.target))
    : Math.max(0, q * (1 + args.maintenance) * (args.target - args.liq));
}

/** Liquidation price after adding `deposit` USD of collateral to a single position. */
export function liqAfterDeposit(args: {
  side: "long" | "short";
  sizeBase: number;
  liq: number;
  deposit: number;
  maintenance: number;
}): number {
  const q = Math.abs(args.sizeBase);
  if (q === 0) return args.liq;
  return args.side === "long"
    ? Math.max(0, args.liq - args.deposit / (q * (1 - args.maintenance)))
    : args.liq + args.deposit / (q * (1 + args.maintenance));
}
