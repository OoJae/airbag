/**
 * The localnet oracle's price path: one print per second per asset, a pure
 * function of (seed, second) plus scheduled events, so that a restarted oracle
 * re-serves exactly the messages it already signed (two different signed
 * messages for one (feed, second) would be an equivocation the fixing voids:
 * airbag_guard::pyth::equivocates).
 *
 * - anchor: the asset's price when the oracle was first started (read once from
 *   the mainnet Pro-compatible push accounts when reachable, else a fixed
 *   default), persisted in the state file;
 * - path: a geometric random walk at an annualised σ (BTC 45 %, SOL 70 %, ETH
 *   55 %), with deterministic N(0,1) steps from sha256(seed, asset, second);
 * - events ("wicks"): a multiplicative factor over [start, end], accepted only
 *   for seconds that have not been served yet;
 * - conf = 6.9 bps of price (the archived real BTC print's conf/price), ema = price;
 * - prev_publish_time = publish_time − 1 and one message per second, as Pyth
 *   Core under the routers (spikes/oracles/NOTES.md §0.7).
 */
import { createHash } from 'node:crypto';
import { type AssetSymbol, FEED_IDS } from '@airbag/sdk';

import type { FeedMessage } from './vaa.js';

export const EXPONENT = -8;
export const SIGMA_ANNUAL: Record<AssetSymbol, number> = { BTC: 0.45, SOL: 0.7, ETH: 0.55 };
/** Defaults when mainnet is unreachable: the Phoenix snapshot marks (spikes/phoenix/NOTES.md §7) and ETH ≈ 2,900. */
export const DEFAULT_ANCHORS: Record<AssetSymbol, number> = { BTC: 62_034, SOL: 73.19, ETH: 2_900 };
export const CONF_BPS = 6.9;
const YEAR_S = 365.25 * 86_400;

export interface PriceEvent {
  id: string;
  asset: AssetSymbol;
  /** First and last affected publish second (inclusive). */
  start: number;
  end: number;
  /** Price multiplier over the window (0.99 = a 1 % dip). */
  factor: number;
  label?: string;
  createdAt: number;
}

export interface PathState {
  seed: string;
  /** First second with a print. */
  baseTs: number;
  anchors: Partial<Record<AssetSymbol, number>>;
  anchorSource: string;
  events: PriceEvent[];
}

function normal(seed: string, asset: string, t: number): number {
  const h = createHash('sha256').update(`${seed}/${asset}/${t}`).digest();
  const u1 = (h.readUInt32BE(0) + 1) / 4_294_967_297;
  const u2 = h.readUInt32BE(4) / 4_294_967_296;
  return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
}

export class PricePath {
  /** Cumulative log-return from baseTs, per asset (index = t − baseTs). */
  private readonly cum = new Map<AssetSymbol, number[]>();

  constructor(readonly state: PathState) {}

  private logReturn(asset: AssetSymbol, t: number): number {
    let c = this.cum.get(asset);
    if (!c) this.cum.set(asset, (c = [0]));
    const i = t - this.state.baseTs;
    const s = SIGMA_ANNUAL[asset] / Math.sqrt(YEAR_S);
    while (c.length <= i) {
      const k = c.length;
      c.push(c[k - 1] + s * normal(this.state.seed, asset, this.state.baseTs + k) - (s * s) / 2);
    }
    return c[i];
  }

  factor(asset: AssetSymbol, t: number): number {
    let f = 1;
    for (const e of this.state.events) if (e.asset === asset && t >= e.start && t <= e.end) f *= e.factor;
    return f;
  }

  /** Price in USD (float) at second t, or undefined before the path starts. */
  priceUsd(asset: AssetSymbol, t: number): number | undefined {
    if (t < this.state.baseTs) return undefined;
    const a = this.state.anchors[asset];
    if (a === undefined) return undefined;
    return a * Math.exp(this.logReturn(asset, t)) * this.factor(asset, t);
  }

  message(asset: AssetSymbol, t: number): FeedMessage | undefined {
    const p = this.priceUsd(asset, t);
    if (p === undefined) return undefined;
    const price = BigInt(Math.round(p * 1e8));
    const conf = (price * BigInt(Math.round(CONF_BPS * 100))) / 1_000_000n;
    return { feedId: FEED_IDS[asset], price, conf, exponent: EXPONENT, publishTime: BigInt(t), prevPublishTime: BigInt(t - 1), emaPrice: price, emaConf: conf };
  }
}
