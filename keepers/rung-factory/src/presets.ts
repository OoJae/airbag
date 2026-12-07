/**
 * Launch setups from research/montecarlo/FINDINGS_v2.md ("Three launch setups" and
 * "Recommendation"), with the rung grids of research/montecarlo/airbag_mc/config2.py
 * `GRIDS` and the chosen configs of run_v2.py `SETUPS`:
 *
 *  - recoverable-first = ("hitboard", "s1000/250|x25/100|bcover=0.3/ladder=0.7"):
 *    weekend cover BTC + SOL down, one rung each at k 1.6 (≈ 4.5 % odds), $1,000 seed,
 *    claims ≤ $25; Hit Board: 8 year-end rungs, BTC + SOL, both directions, k 0.45 and
 *    0.9 (≈ 13–30 % odds), $250 seed; reserve $3,000 split cover ≤ 30 % / ladder ≤ 70 %;
 *    λ 0.30; no 5 × pool-value cap; every rung ≤ $5,000: pm-AMM depth bound (reported privately; see the seed cap).
 *  - balanced = ("hitboard_lean", "s1000/250|x25/250|bcover=0.3/ladder=0.7"): the same
 *    shape with ETH added and weekend k 1.2 / 1.8, Lean $8,000 reserve, $250 tier cap.
 *  - traction = ("plan_target", "as_written_no_poolcap"): the plan's Target grid with
 *    its own $1,000 seeds (weekend, weekly and ladder rungs on BTC/SOL/ETH), $25,000
 *    reserve, $500 tier cap, no reserve split.
 *
 * Windows (airbag_mc/config.py): "weekend" Fri 20:00 → Mon 00:00 UTC, "weekly"
 * Mon 00:00 → Mon 00:00, "ladder" launch → 2027-01-01 00:00 UTC. Barrier placement
 * (config.py): each rung sits k EWMA sigmas from spot, k = |ln B/S| / (σ̂ √τ).
 *
 * The on-chain parameters (λ = Tables.margin_bps, the class split = VaultParams.
 * class_cap_bps, the tier caps, max seed) are timelocked admin state; the factory
 * only checks them against the preset and warns on a mismatch.
 */
import type { AssetSymbol } from '@airbag/sdk';

export type WindowKind = 'weekend' | 'weekly' | 'year-end' | 'fixed' | 'rolling';
export type ProductClass = 'cover' | 'ladder';

export interface ProductSpec {
  id: string;
  class: ProductClass;
  window: WindowKind;
  asset: AssetSymbol;
  direction: 'down' | 'up';
  /** Distance in EWMA sigmas, one rung per k. */
  k: number[];
  seedUsd: number;
  /** Per-claim cap the app applies on this product (FINDINGS_v2 "x25/100"; the vault's tier cap still binds). */
  claimCapUsd: number;
  /** `fixed`: the end time (ISO). `year-end` defaults to the next 1 Jan 00:00 UTC. */
  endIso?: string;
  /** `fixed`: the rung-name tag before the end date (default `F`; e.g. `FOMC` names an event window `FOMC1209`). */
  tag?: string;
  /** `rolling`: rung length in seconds (≥ the policy's min_rung_duration_s, 1 h by default); for localnet demos. */
  durationS?: number;
  /** Create the rung up to this many seconds before its window opens (default 0). */
  leadS?: number;
}

export interface Preset {
  name: string;
  source: string;
  reserveUsd: number;
  tierCapUsd: number;
  /** cover / ladder share of the reserve, bps (10,000 / 10,000 = no split). */
  classCapBps: { cover: number; ladder: number };
  marginBps: number;
  maxSeedPerRungUsd: number;
  products: ProductSpec[];
}

const ladder = (asset: AssetSymbol, direction: 'down' | 'up', k: number[], seedUsd: number, claimCapUsd: number): ProductSpec => ({
  id: `hitboard-${asset.toLowerCase()}-${direction}`,
  class: 'ladder',
  window: 'year-end',
  asset,
  direction,
  k,
  seedUsd,
  claimCapUsd,
});
const weekend = (asset: AssetSymbol, k: number[], seedUsd: number, claimCapUsd: number): ProductSpec => ({
  id: `weekend-${asset.toLowerCase()}-down`,
  class: 'cover',
  window: 'weekend',
  asset,
  direction: 'down',
  k,
  seedUsd,
  claimCapUsd,
});
const weekly = (asset: AssetSymbol, k: number[], seedUsd: number, claimCapUsd: number): ProductSpec => ({
  id: `weekly-${asset.toLowerCase()}-down`,
  class: 'cover',
  window: 'weekly',
  asset,
  direction: 'down',
  k,
  seedUsd,
  claimCapUsd,
});

export const PRESETS: Record<string, Preset> = {
  'recoverable-first': {
    name: 'recoverable-first',
    source: 'research/montecarlo/FINDINGS_v2.md "Recommendation"; run_v2.py SETUPS.recoverable_first = (hitboard, s1000/250|x25/100|bcover=0.3/ladder=0.7)',
    reserveUsd: 3_000,
    tierCapUsd: 100,
    classCapBps: { cover: 3_000, ladder: 7_000 },
    marginBps: 3_000,
    maxSeedPerRungUsd: 5_000,
    products: [
      weekend('BTC', [1.6], 1_000, 25),
      weekend('SOL', [1.6], 1_000, 25),
      ladder('BTC', 'down', [0.45, 0.9], 250, 100),
      ladder('BTC', 'up', [0.45, 0.9], 250, 100),
      ladder('SOL', 'down', [0.45, 0.9], 250, 100),
      ladder('SOL', 'up', [0.45, 0.9], 250, 100),
    ],
  },
  balanced: {
    name: 'balanced',
    source: 'FINDINGS_v2.md "Balanced"; run_v2.py SETUPS.balanced = (hitboard_lean, s1000/250|x25/250|bcover=0.3/ladder=0.7)',
    reserveUsd: 8_000,
    tierCapUsd: 250,
    classCapBps: { cover: 3_000, ladder: 7_000 },
    marginBps: 3_000,
    maxSeedPerRungUsd: 5_000,
    products: [
      weekend('BTC', [1.2, 1.8], 1_000, 25),
      weekend('SOL', [1.2, 1.8], 1_000, 25),
      ladder('BTC', 'down', [0.45, 0.9], 250, 250),
      ladder('BTC', 'up', [0.45, 0.9], 250, 250),
      ladder('SOL', 'down', [0.45, 0.9], 250, 250),
      ladder('SOL', 'up', [0.45, 0.9], 250, 250),
      ladder('ETH', 'down', [0.45, 0.9], 250, 250),
      ladder('ETH', 'up', [0.45, 0.9], 250, 250),
    ],
  },
  traction: {
    name: 'traction',
    source: 'FINDINGS_v2.md "Traction"; run_v2.py SETUPS.traction = (plan_target, as_written_no_poolcap); airbag_mc/config2.py GRIDS.plan_target',
    reserveUsd: 25_000,
    tierCapUsd: 500,
    classCapBps: { cover: 10_000, ladder: 10_000 },
    marginBps: 3_000,
    maxSeedPerRungUsd: 5_000,
    products: [
      weekend('BTC', [1.0, 1.6, 2.2], 1_000, 500),
      weekend('SOL', [1.0, 1.6, 2.2], 1_000, 500),
      weekend('ETH', [1.6, 2.2], 1_000, 500),
      weekly('BTC', [1.0, 1.6, 2.2], 1_000, 500),
      weekly('SOL', [1.0, 1.6, 2.2], 1_000, 500),
      ladder('BTC', 'down', [0.8, 1.6], 1_000, 500),
      ladder('BTC', 'up', [0.8, 1.6], 1_000, 500),
      ladder('SOL', 'down', [0.8, 1.6], 1_000, 500),
      ladder('SOL', 'up', [0.8, 1.6], 1_000, 500),
      ladder('ETH', 'down', [0.8, 1.6], 1_000, 500),
      ladder('ETH', 'up', [0.8, 1.6], 1_000, 500),
    ],
  },
};

/** Peak seeds of a preset if every product's window is open at once (FINDINGS_v2: $4,000 / $7,000). */
export function peakSeedUsd(p: Preset): number {
  return p.products.reduce((s, x) => s + x.k.length * x.seedUsd, 0);
}
