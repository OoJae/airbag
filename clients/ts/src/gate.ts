/**
 * The buy gate and ticket quote, off-chain, exactly as `buy_claim` computes it.
 *
 * Integer table logic is ported from programs/airbag_rungs/src/logic.rs
 * (`bucket_range`, `k_bucket`, `rung_class` with the 8 d window of V2.16, `table_entry`
 * with the dearer-entry rule of P1-L4 and docs/TABLES.md "Format v2" V2.5, `anchor_smile`
 * (V2.12), `buy_future_skew_s` (V2.13), `event_lock_active`, `event_addon_bps`) and
 * programs/airbag_claims/src/logic.rs (`check_sale_window`); fixed-point math (the
 * format-v2 k keys, the up-smile refusal of V2.15, D*, z-band, floored quote, the replica
 * swap, `buy_cost`) runs in the WASM engine. The SDK computes no k in floating point. The VM test (test/vm) buys with
 * `maxPremium` from here and asserts the program's premium is identical.
 */
import type { TablesParams, PolicyParams } from './generated/rungs/types/index.js';
import type { AirbagEngine, BuyQuote, SwapGuards } from './wasm/engine.js';

/** `airbag_guard::pricing::bucket_index`: first bound ≥ value, else the last bucket. */
export function bucketIndex(value: bigint, upperBounds: readonly bigint[]): number {
  const i = upperBounds.findIndex((b) => value <= b);
  return i >= 0 ? i : Math.max(upperBounds.length - 1, 0);
}

/** `logic::bucket_range`: the neighbouring bucket too when within `marginBps` of a boundary. */
export function bucketRange(value: bigint, upperBounds: readonly bigint[], marginBps: number): [number, number] {
  const i = bucketIndex(value, upperBounds);
  const margin = (b: bigint) => (b * BigInt(marginBps) + 9_999n) / 10_000n; // div_ceil
  const sat = (a: bigint, b: bigint) => (a > b ? a - b : 0n);
  const lo = i > 0 && sat(value, upperBounds[i - 1]) <= margin(upperBounds[i - 1]) ? i - 1 : i;
  const hi = i + 1 < upperBounds.length && sat(upperBounds[i], value) <= margin(upperBounds[i]) ? i + 1 : i;
  return [lo, hi];
}

/** `logic::k_bucket`: the first k bound ≥ the key, else the last bucket. */
export function kBucket(kE4: bigint, kBoundsE4: readonly number[]): number {
  const i = kBoundsE4.findIndex((b) => kE4 <= BigInt(b));
  return i >= 0 ? i : kBoundsE4.length - 1;
}

/** `state::CLASS_WINDOW_MAX_S`: a to-Monday rung's window (end − creation) is at most 8 d (V2.16). */
export const CLASS_WINDOW_MAX_S = 691_200n;
/** `state::BUY_MAX_FUTURE_SKEW_S`: buys, seeds and re-anchors accept a print at most 2 s ahead (V2.13). */
export const BUY_MAX_FUTURE_SKEW_S = 2n;
/** `state::MAX_BUY_STALENESS_S`: `validate_config` caps `buy_max_staleness_s` at 8 s (V2.13). */
export const MAX_BUY_STALENESS_S = 8n;

/**
 * `logic::rung_class` (docs/TABLES.md V2.3, V2.16): 1 (to-Monday) iff the rung ends Monday
 * 00:00 UTC and its window `endTs − createdAt` (the frozen `Rung.created_at`; the planned
 * creation time for a rung not created yet) is at most 8 d, else 0.
 */
export function rungClass(endTs: bigint, createdAt: bigint): 0 | 1 {
  const w = 604_800n;
  return ((endTs % w) + w) % w === 345_600n && endTs - createdAt <= CLASS_WINDOW_MAX_S ? 1 : 0;
}

/** `logic::buy_future_skew_s`: the config's future skew, capped at 2 s (V2.13). */
export function buyFutureSkewS(policy: Pick<PolicyParams, 'maxFutureSkewS'>): bigint {
  return policy.maxFutureSkewS < BUY_MAX_FUTURE_SKEW_S ? policy.maxFutureSkewS : BUY_MAX_FUTURE_SKEW_S;
}

/**
 * `logic::anchor_smile` (docs/TABLES.md V2.12): the pool anchor's smile, the anchor grid of
 * (asset, class, direction) interpolated bilinearly in (τ, kE4) between `hNodesS` ×
 * `kNodesE4`, flat beyond the end nodes, integer, rounded half up. `kE4` is the print's own
 * key (no bracket); a saturated key takes the last node. `null` out of range.
 */
export function anchorSmile(t: TablesParams, asset: number, cls: number, direction: number, tauS: bigint, kE4: bigint): number | null {
  const g = t.anchorSmileE4[asset]?.[cls]?.[direction];
  if (!g) return null;
  const axis = (x: bigint, pts: bigint[]): [number, bigint, bigint] => {
    const last = pts.length - 1;
    if (x <= pts[0]) return [0, 0n, 1n];
    if (x >= pts[last]) return [last, 0n, 1n];
    let j = 0;
    for (let i = 0; i <= last; i++) if (pts[i] <= x) j = i;
    return [j, x - pts[j], pts[j + 1] - pts[j]];
  };
  const [hj, hn, hd] = axis(tauS > 0n ? tauS : 0n, t.hNodesS.map((v) => BigInt(v)));
  const [kj, kn, kd] = axis(kE4, t.kNodesE4.map((v) => BigInt(v)));
  const h1 = Math.min(hj + 1, g.length - 1);
  const k1 = Math.min(kj + 1, g[0].length - 1);
  const v = (h: number, k: number) => BigInt(g[h][k]);
  const num = v(hj, kj) * (kd - kn) * (hd - hn) + v(hj, k1) * kn * (hd - hn) + v(h1, kj) * (kd - kn) * hn + v(h1, k1) * kn * hn;
  const den = kd * hd;
  return Number((num + den / 2n) / den);
}

/**
 * `logic::table_entry` (format v2): the largest m and the largest s over the horizon
 * buckets within `bucketMarginBps` of τ and the k buckets of [kLoE4, kHiE4].
 */
export function tableEntry(
  t: TablesParams,
  asset: number,
  cls: number,
  direction: number,
  tauS: bigint,
  kLoE4: bigint,
  kHiE4: bigint,
): { pathMultE4: number; smileE4: number } | null {
  if (asset >= t.pathMultE4.length || cls >= t.pathMultE4[asset].length || direction >= t.pathMultE4[asset][cls].length) return null;
  const [h0, h1] = bucketRange(tauS > 0n ? tauS : 0n, t.horizonBoundsS, t.bucketMarginBps);
  const [lo, hi] = kLoE4 <= kHiE4 ? [kLoE4, kHiE4] : [kHiE4, kLoE4];
  const [b0, b1] = [kBucket(lo, t.kBoundsE4), kBucket(hi, t.kBoundsE4)];
  let m = 0;
  let s = 0;
  for (let h = h0; h <= h1; h++) {
    for (let b = b0; b <= b1; b++) {
      m = Math.max(m, t.pathMultE4[asset][cls][direction][h][b]);
      s = Math.max(s, t.smileE4[asset][cls][direction][h][b]);
    }
  }
  return { pathMultE4: m, smileE4: s };
}

export interface GateEntry {
  /** Tables class from `endTs` and `createdAt` (0 other, 1 to-Monday). */
  cls: 0 | 1;
  /** k × 1e4 and the ±`kMarginLpBps` ends (u64; 2^64 − 1 when saturated). */
  kE4: bigint;
  kLoE4: bigint;
  kHiE4: bigint;
  /** The premium entry (the bracket's largest m and s): the loading, the sales band and the floor D*. */
  pathMultE4: number;
  smileE4: number;
  /** The pool anchor's smile at the print's own k (V2.12): the pool band, the seed price and re-anchors. */
  sAnchorE4: number;
  /** `buy_claim` and `seed_rung` refuse this up rung (`SmileNotMonotone`, V2.15); false for down rungs. */
  upRefused: boolean;
}

/** A rung as the gate reads it: `createdAt` is the frozen `Rung.created_at` (or the planned creation time). */
export interface GateRung {
  asset: number;
  direction: number;
  barrierE8: bigint;
  endTs: bigint;
  createdAt: bigint;
}

/**
 * The table entry `buy_claim`, `seed_rung` and `reanchor` use for a rung, a print, the
 * EWMA variance and the clock: the class, the k keys (WASM, the program's fixed point),
 * the dearer premium entry, the anchor smile and the up refusal. `null` when the table has
 * no entry (asset/direction out of range).
 */
export function gateEntry(
  engine: AirbagEngine,
  t: TablesParams,
  rung: GateRung,
  print: { price: bigint; exponent: number },
  varBits: bigint,
  now: bigint,
): GateEntry | null {
  const tau = rung.endTs - now;
  const k = engine.tableKeys(print.price, print.exponent, rung.barrierE8, varBits, tau, t.kMarginLpBps);
  const cls = rungClass(rung.endTs, rung.createdAt);
  const e = tableEntry(t, rung.asset, cls, rung.direction, tau, k.kLoE4, k.kHiE4);
  const sAnchorE4 = anchorSmile(t, rung.asset, cls, rung.direction, tau, k.kE4);
  if (!e || sAnchorE4 === null) return null;
  const upRefused = engine.upSmileRefused(
    rung.direction as 0 | 1,
    print.price,
    print.exponent,
    rung.barrierE8,
    varBits,
    tau,
    t.kMarginLpBps,
    e.smileE4,
  );
  return { cls, ...k, ...e, sAnchorE4, upRefused };
}

function applies(e: { assetMask: number }, asset: number): boolean {
  return asset < 8 && (e.assetMask & (1 << asset)) !== 0;
}

/** `logic::event_lock_active`: sales are locked within `lockS` of a scheduled event for the asset. */
export function eventLockActive(t: TablesParams, asset: number, now: bigint, lockS: bigint): boolean {
  return t.events.some((e) => e.ts !== 0n && applies(e, asset) && (now > e.ts ? now - e.ts : e.ts - now) <= lockS);
}

/** `logic::event_addon_bps`: the largest add-on of the asset's events inside [now, tEnd]. */
export function eventAddonBps(t: TablesParams, asset: number, now: bigint, tEnd: bigint): number {
  let best = 0;
  for (const e of t.events) if (e.ts !== 0n && applies(e, asset) && e.ts >= now && e.ts <= tEnd) best = Math.max(best, e.addonBps);
  return best;
}

export type SaleWindow = 'open' | 'too-late' | 'event-lock';

/** `claims::logic::check_sale_window`. */
export function saleWindow(now: bigint, tEnd: bigint, policy: Pick<PolicyParams, 'minTimeToExpiryS' | 'finalLockS'>, eventLocked: boolean): SaleWindow {
  const left = tEnd - now;
  if (left < policy.minTimeToExpiryS || left <= policy.finalLockS) return 'too-late';
  return eventLocked ? 'event-lock' : 'open';
}

/** `VolState::fresh`. */
export function volFresh(vol: { samples: bigint; lastPublishTime: bigint }, now: bigint, maxStalenessS: bigint): boolean {
  return vol.samples > 0n && now - vol.lastPublishTime <= maxStalenessS;
}

/**
 * The print price (1e-8 USD, exponent −8) at which the buy gate's anchor score
 * `Φ⁻¹(D*_anchor)` equals `zTarget`: e.g. the pool's own z (a keeper-anchored pool) or
 * `Φ⁻¹(seed price)` (an honest seed, which `seed_rung` band-checks, P1-M2).
 * Bisection over the spot with the program's keys, the anchor smile and D*, as
 * tests/litesvm/src/world.rs `spot_for_z` does. The anchor smile is continuous in k
 * (V2.12), so z moves with the spot without the format-v2 bucket steps; it is monotone
 * wherever the anchor smile varies slowly against the distance (the 1.25-per-node rule).
 */
export function spotForAnchorZ(
  engine: AirbagEngine,
  t: TablesParams,
  rung: GateRung,
  varBits: bigint,
  now: bigint,
  zTarget: bigint,
): bigint {
  const b = rung.barrierE8;
  let [lo, hi] = rung.direction === 0 ? [b + 1n, (b * 3n) / 2n] : [(b * 2n) / 3n, b - 1n];
  const tau = rung.endTs - now;
  for (let i = 0; i < 80 && hi - lo > 1n; i++) {
    const mid = lo + (hi - lo) / 2n;
    const e = gateEntry(engine, t, rung, { price: mid, exponent: -8 }, varBits, now);
    if (!e) throw new Error('no table entry');
    const z = engine.gateDstar(rung.direction as 0 | 1, mid, -8, b, varBits, e.sAnchorE4, tau).anchorZ;
    // Down: z falls as the spot rises; Up: z rises with the spot.
    if ((rung.direction === 0) === z > zTarget) lo = mid;
    else hi = mid;
  }
  return lo;
}

export interface TicketInput {
  engine: AirbagEngine;
  /** pm-AMM Market account data of the rung. */
  market: Uint8Array;
  /** YES/NO mint supplies and the market vault balance (swap guards); recommended. */
  guards?: SwapGuards;
  rung: GateRung;
  tables: TablesParams;
  policy: PolicyParams;
  vol: { varBits: bigint; samples: bigint; lastPublishTime: bigint };
  /** The Full print the buy will cite (price, exponent, publish time). */
  print: { price: bigint; exponent: number; publishTime: bigint };
  cover: bigint;
  /** The cluster clock the buy will execute at (next slot's unix timestamp). */
  now: bigint;
  maxIn?: bigint;
}

export interface Ticket extends BuyQuote {
  pathMultE4: number;
  smileE4: number;
  /** The anchor smile the pool band used (V2.12). */
  sAnchorE4: number;
  /** The gate refuses this up rung (`SmileNotMonotone`, V2.15). */
  upRefused: boolean;
  eventBps: number;
  /** Tables class of the rung (0 other, 1 to-Monday) and the format-v2 k keys of the print. */
  cls: 0 | 1;
  kE4: bigint;
  kLoE4: bigint;
  kHiE4: bigint;
  saleWindow: SaleWindow;
  volFresh: boolean;
  printFresh: boolean;
  /** Every off-chain-checkable gate passes (the chain still checks pins, pauses, caps). */
  sellable: boolean;
}

/**
 * Prices a buy at `now` exactly as `buy_claim` will: table entry at the rung's class,
 * the print's k keys and τ, gate D*, z-band, floored quote and the program's `buy_cost` of
 * the replica fill. Pass `maxPremium` and `quote.amountIn` to the buy builder.
 */
export function ticketQuote(i: TicketInput): Ticket {
  const { engine, tables: t, policy: p, rung: r } = i;
  const entry = gateEntry(engine, t, r, i.print, i.vol.varBits, i.now);
  if (!entry) throw new Error(`no table entry for asset ${r.asset} direction ${r.direction}`);
  const eventBps = eventAddonBps(t, r.asset, i.now, r.endTs);
  const q = engine.buyQuote({
    market: i.market,
    guards: i.guards,
    now: i.now,
    endTs: r.endTs,
    cover: i.cover,
    direction: r.direction as 0 | 1,
    barrierE8: r.barrierE8,
    price: i.print.price,
    exponent: i.print.exponent,
    varBits: i.vol.varBits,
    pathMultE4: entry.pathMultE4,
    smileE4: entry.smileE4,
    anchorSmileE4: entry.sAnchorE4,
    marginBps: t.marginBps,
    eventBps,
    gasUsdc: t.gasUsdc,
    maxDzE4: t.maxDzE4,
    minDstarBps: p.minDstarBps,
    maxDstarBps: p.maxDstarBps,
    maxIn: i.maxIn,
  });
  const window = saleWindow(i.now, r.endTs, p, eventLockActive(t, r.asset, i.now, p.eventLockS));
  const vf = volFresh(i.vol, i.now, p.volMaxStalenessS);
  const pf = i.now - i.print.publishTime <= p.buyMaxStalenessS && i.print.publishTime - i.now <= buyFutureSkewS(p);
  return {
    ...q,
    ...entry,
    eventBps,
    saleWindow: window,
    volFresh: vf,
    printFresh: pf,
    sellable: window === 'open' && vf && pf && !entry.upRefused && q.inSalesBand && q.inPoolBand,
  };
}
