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

/**
 * `logic::premium_alt_class` (docs/TABLES.md V2.19 S1): a rung ending Monday 00:00 UTC whose frozen
 * class is OTHER also prices its premium from the to-Monday entry while τ ≤ 8 d + the horizon
 * margin (`bucketMarginBps` of 8 d, ceil). `null` otherwise (and always for a to-Monday rung).
 */
export function premiumAltClass(cls: number, endTs: bigint, tauS: bigint, bucketMarginBps: number): 1 | null {
  const w = 604_800n;
  if (cls !== 0 || ((endTs % w) + w) % w !== 345_600n) return null;
  const lim = CLASS_WINDOW_MAX_S + (CLASS_WINDOW_MAX_S * BigInt(bucketMarginBps) + 9_999n) / 10_000n;
  return tauS <= lim ? 1 : null;
}

const FX_ONE = 1n << 48n;

/**
 * `pricing::check_sales_band`, exactly: `D*·1e4` (unfloored, I80F48 bits) within
 * [`minBps`, `maxBps`]. A D* that floors to `maxDstarBps` bps can still be above the band.
 */
export function inSalesBandFx(dstarFx: bigint, minBps: bigint, maxBps: bigint): boolean {
  const scaled = dstarFx * 10_000n;
  return scaled >= minBps * FX_ONE && scaled <= maxBps * FX_ONE;
}

/** `pricing::check_sales_band_entry` (V2.19 S1): the band on every entry the premium considered. */
export function entryInSalesBand(e: Pick<GateEntry, 'dstarLo' | 'dstarHi'>, policy: { minDstarBps: bigint; maxDstarBps: bigint }): boolean {
  return inSalesBandFx(e.dstarLo, policy.minDstarBps, policy.maxDstarBps) && inSalesBandFx(e.dstarHi, policy.minDstarBps, policy.maxDstarBps);
}

/** `logic::buy_future_skew_s`: the config's future skew, capped at 2 s (V2.13). */
export function buyFutureSkewS(policy: Pick<PolicyParams, 'maxFutureSkewS'>): bigint {
  return policy.maxFutureSkewS < BUY_MAX_FUTURE_SKEW_S ? policy.maxFutureSkewS : BUY_MAX_FUTURE_SKEW_S;
}

/** `logic::buy_max_staleness_s`: the config's staleness, capped at 8 s at the gate too (V2.19 S5). */
export function buyMaxStalenessS(policy: Pick<PolicyParams, 'buyMaxStalenessS'>): bigint {
  return policy.buyMaxStalenessS < MAX_BUY_STALENESS_S ? policy.buyMaxStalenessS : MAX_BUY_STALENESS_S;
}

/**
 * `pyth::check_fresh_print` as the buy gate calls it: `publishTime` within
 * [now − staleness (≤ 8 s), now + 2 s] (`StalePrint` / `FuturePrint`) and
 * `conf·1e4 ≤ buyMaxConfBps·price` (`ConfTooWide`; a non-positive price fails).
 */
export function buyPrintChecks(
  print: { price: bigint; conf: bigint; publishTime: bigint },
  now: bigint,
  policy: Pick<PolicyParams, 'buyMaxStalenessS' | 'maxFutureSkewS' | 'buyMaxConfBps'>,
): { timeOk: boolean; confOk: boolean } {
  const timeOk = now - print.publishTime <= buyMaxStalenessS(policy) && print.publishTime - now <= buyFutureSkewS(policy);
  const confOk = print.price > 0n && print.conf * 10_000n <= policy.buyMaxConfBps * print.price;
  return { timeOk, confOk };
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
  /** Tables class from `endTs` and `createdAt` (0 other, 1 to-Monday): the frozen class; the anchor's. */
  cls: 0 | 1;
  /**
   * docs/TABLES.md V2.20 (amends V2.19 S1): the class whose m is the premium's M and the class whose
   * floor loading m·D* is the premium's F (both `cls` without the to-Monday alternative; a tie keeps
   * `cls`). They differ when one entry has the larger m and the other the larger floor.
   */
  premiumMCls: 0 | 1;
  premiumFloorCls: 0 | 1;
  /** k × 1e4 and the ±`kMarginLpBps` ends (u64; 2^64 − 1 when saturated). */
  kE4: bigint;
  kLoE4: bigint;
  kHiE4: bigint;
  /** The premium's path multiplier: the bracket's largest m (V2.5); V2.20: M, the larger m of the two entries. */
  pathMultE4: number;
  /** The smile of the entry with the larger floor loading (σ_eff for display); the loading floor is `dstar`. */
  smileE4: number;
  /**
   * The premium's loading floor (I80F48 bits) and its floored bps: the D* at the entry's s; V2.20 with
   * the to-Monday alternative ⌈max(m_f·D*_f, m_a·D*_a) / M⌉, so `M·max(p̄, dstar)` is the dearer of the
   * two entries' loadings at any fill.
   */
  dstar: bigint;
  dstarBps: bigint;
  /** The frozen class's own entry and its D*. */
  frozen: { pathMultE4: number; smileE4: number; dstar: bigint };
  /**
   * The smallest and largest D* (I80F48 bits) of the entries considered (one entry: both are
   * `dstar`): `buy_claim` requires the sales band on each (`entryInSalesBand`).
   */
  dstarLo: bigint;
  dstarHi: bigint;
  /** The to-Monday entry V2.19 S1 also considered, with its D*; null when the rule does not apply. */
  alt: { pathMultE4: number; smileE4: number; dstar: bigint } | null;
  /** The pool anchor's smile at the print's own k (V2.12): the pool band, the seed price and re-anchors. */
  sAnchorE4: number;
  /** `buy_claim` and `seed_rung` refuse this up rung (`SmileNotMonotone`, V2.15, at the larger s of the entries); false for down rungs. */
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
 * the premium entry (V2.5; for a Monday-ending OTHER rung in its last 8 d the dearer of the
 * frozen and the to-Monday entries, V2.19 S1 / V2.20, by the program's own `premium_entry` in
 * the WASM: M and the loading floor), the D* of each entry, the anchor
 * smile (frozen class) and the up refusal. `null` when the table has no entry.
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
  const altCls = premiumAltClass(cls, rung.endTs, tau, t.bucketMarginBps);
  const a = altCls === null ? null : tableEntry(t, rung.asset, altCls, rung.direction, tau, k.kLoE4, k.kHiE4);
  if (altCls !== null && !a) return null;
  const p = engine.premiumEntry(rung.direction as 0 | 1, print.price, print.exponent, rung.barrierE8, varBits, tau, t.kMarginLpBps, e, a);
  const ds = p.dstarAlt === null ? [p.dstarFrozen] : [p.dstarFrozen, p.dstarAlt];
  return {
    cls,
    premiumMCls: p.altM ? 1 : cls,
    premiumFloorCls: p.altFloor ? 1 : cls,
    ...k,
    pathMultE4: p.pathMultE4,
    smileE4: p.smileE4,
    dstar: p.dstar,
    dstarBps: p.dstarBps,
    frozen: { ...e, dstar: p.dstarFrozen },
    dstarLo: ds.reduce((x, y) => (y < x ? y : x)),
    dstarHi: ds.reduce((x, y) => (y > x ? y : x)),
    alt: a && p.dstarAlt !== null ? { ...a, dstar: p.dstarAlt } : null,
    sAnchorE4,
    upRefused: p.refused,
  };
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
  /** The Full print the buy will cite (price, exponent, publish time, conf in the price's exponent). */
  print: { price: bigint; exponent: number; publishTime: bigint; conf: bigint };
  cover: bigint;
  /** The cluster clock the buy will execute at (next slot's unix timestamp). */
  now: bigint;
  maxIn?: bigint;
}

export interface Ticket extends BuyQuote, GateEntry {
  /** The premium's loading floor (the buy quote's, = the gate entry's `dstar`). */
  dstar: bigint;
  dstarBps: bigint;
  eventBps: number;
  saleWindow: SaleWindow;
  volFresh: boolean;
  /** The print's publish time is inside the buy window (≤ 8 s back, ≤ 2 s ahead: `StalePrint` / `FuturePrint`). */
  printTimeOk: boolean;
  /** The print's conf is within `buyMaxConfBps` of its price (`ConfTooWide`). */
  printConfOk: boolean;
  /** `printTimeOk && printConfOk`: the chain's `check_fresh_print` accepts the print. */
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
    dstar: entry.dstar,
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
  const pc = buyPrintChecks(i.print, i.now, p);
  const pf = pc.timeOk && pc.confOk;
  // V2.19 S1: the band on every entry considered (the quote's own band is the premium entry's)
  const band = entryInSalesBand(entry, p) && q.inSalesBand;
  return {
    ...q,
    ...entry,
    inSalesBand: band,
    eventBps,
    saleWindow: window,
    volFresh: vf,
    printTimeOk: pc.timeOk,
    printConfOk: pc.confOk,
    printFresh: pf,
    sellable: window === 'open' && vf && pf && !entry.upRefused && band && q.inPoolBand,
  };
}
