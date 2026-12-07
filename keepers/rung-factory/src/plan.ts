/**
 * The factory's pure planning: which rungs the schedule wants now, where their
 * barriers go, what they are seeded at, and whether a seed would pass the
 * program's oracle-anchor band (P1-M2). No I/O here; everything is tested.
 */
import { ASSET, type AirbagEngine, type AssetSymbol, entryInSalesBand, fxFromNumber, fxToNumber, gateEntry, type rungs as rungsGen } from '@airbag/sdk';

import type { Preset, ProductSpec } from './presets.js';

/** airbag_math::pricing::SECONDS_PER_YEAR (the EWMA variance is annualised with it). */
export const SECONDS_PER_YEAR = 31_536_000;
const DAY = 86_400n;

export interface Window {
  opensAt: bigint;
  endTs: bigint;
  /** A short tag for the rung name. */
  tag: string;
}

const pad = (n: number) => String(n).padStart(2, '0');
function mmdd(ts: bigint): string {
  const d = new Date(Number(ts) * 1000);
  return `${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}`;
}

/** The window of `p` that is open (or about to open within its lead) at `now`. */
export function windowAt(p: ProductSpec, now: bigint): Window | undefined {
  const lead = BigInt(p.leadS ?? 0);
  const t = now + lead;
  switch (p.window) {
    case 'weekend': {
      // Fri 20:00 UTC → Mon 00:00 UTC (airbag_mc/config.py "weekend"); 1970-01-01 was a Thursday
      const week = 7n * DAY;
      const friday20 = 1n * DAY + 20n * 3_600n; // offset from the Thursday epoch
      let open = ((t - friday20) / week) * week + friday20;
      if (open > t) open -= week;
      // the last weekend is over: the next one (opens later; `desiredSlots` waits for it)
      if (now >= open + 52n * 3_600n) open += week;
      const end = open + 52n * 3_600n;
      return { opensAt: open, endTs: end, tag: `WE${mmdd(end)}` };
    }
    case 'weekly': {
      const week = 7n * DAY;
      const monday = 4n * DAY; // 1970-01-05 was a Monday
      let open = ((t - monday) / week) * week + monday;
      if (open > t) open -= week;
      return { opensAt: open, endTs: open + week, tag: `WK${mmdd(open + week)}` };
    }
    case 'year-end': {
      const end = p.endIso ? BigInt(Date.parse(p.endIso) / 1000) : BigInt(Date.UTC(new Date(Number(now) * 1000).getUTCFullYear() + 1, 0, 1) / 1000);
      if (now >= end) return undefined;
      return { opensAt: 0n, endTs: end, tag: `YE${String(new Date(Number(end - 1n) * 1000).getUTCFullYear()).slice(2)}` };
    }
    case 'fixed': {
      if (!p.endIso) throw new Error(`product ${p.id}: window "fixed" needs endIso`);
      const end = BigInt(Date.parse(p.endIso) / 1000);
      if (now >= end) return undefined;
      return { opensAt: 0n, endTs: end, tag: `${p.tag ?? 'F'}${mmdd(end)}` };
    }
    case 'rolling': {
      const d = BigInt(p.durationS ?? 3_600);
      const open = (t / d) * d;
      const end = open + d;
      const e = new Date(Number(end) * 1000);
      return { opensAt: open, endTs: end, tag: `R${pad(e.getUTCHours())}${pad(e.getUTCMinutes())}` };
    }
  }
}

export interface Slot {
  /** Idempotency key: one rung per (product, window end, k). */
  key: string;
  product: ProductSpec;
  asset: AssetSymbol;
  assetId: number;
  direction: 0 | 1;
  productClass: 0 | 1;
  k: number;
  kIndex: number;
  window: Window;
  seedUsd: number;
}

/** Every rung the preset wants live at `now` that still has `minRemainingS` to run. */
export function desiredSlots(preset: Preset, now: bigint, minRemainingS: bigint, enabledAssets?: AssetSymbol[]): Slot[] {
  const out: Slot[] = [];
  for (const p of preset.products) {
    if (enabledAssets && !enabledAssets.includes(p.asset)) continue;
    const w = windowAt(p, now);
    if (!w || now < w.opensAt - BigInt(p.leadS ?? 0) || w.endTs - now < minRemainingS) continue;
    p.k.forEach((k, kIndex) =>
      out.push({
        key: `${p.id}:${w.endTs}:k${k}`,
        product: p,
        asset: p.asset,
        assetId: ASSET[p.asset],
        direction: p.direction === 'down' ? 0 : 1,
        productClass: p.class === 'cover' ? 0 : 1,
        k,
        kIndex,
        window: w,
        seedUsd: Math.min(p.seedUsd, preset.maxSeedPerRungUsd),
      }),
    );
  }
  return out;
}

/** σ̂ (annualised) from VolState.var_bits (I80F48 annualised variance). */
export function sigmaOf(varBits: bigint): number {
  return Math.sqrt(Math.max(fxToNumber(varBits), 0));
}

/**
 * B = S·exp(∓k·σ̂·√τ) (down: below spot, up: above), rounded to `roundE8` and kept
 * on its side of spot (airbag_mc/config.py: k = |ln B/S| / (σ̂ √τ)).
 */
export function placeBarrier(spotE8: bigint, sigma: number, tauS: bigint, k: number, direction: 0 | 1, roundE8: bigint): bigint {
  const z = k * sigma * Math.sqrt(Number(tauS) / SECONDS_PER_YEAR);
  const raw = Number(spotE8) * Math.exp(direction === 0 ? -z : z);
  let b = BigInt(Math.round(raw / Number(roundE8))) * roundE8;
  if (direction === 0 && b >= spotE8) b = ((spotE8 - 1n) / roundE8) * roundE8;
  if (direction === 1 && b <= spotE8) b = ((spotE8 + roundE8) / roundE8) * roundE8;
  if (b <= 0n) b = roundE8;
  return b;
}

/** Barrier rounding per asset (Hit Board levels people call: $250 BTC, $0.25 SOL, $5 ETH); 1e-8 USD. */
export const DEFAULT_ROUND_E8: Record<AssetSymbol, bigint> = { BTC: 25_000_000_000n, SOL: 25_000_000n, ETH: 500_000_000n };

export interface SeedPlan {
  ok: boolean;
  reason?: string;
  /** The premium's loading floor (`buy_claim`'s: the D* at the entry's s; V2.20 with the to-Monday entry ⌈max m·D* / M⌉). */
  dstar: bigint;
  dstarBps: bigint;
  /** The lowest and highest D* (I80F48 bits) over the entries `buy_claim` considers: the sales band must hold on both (S1). */
  dstarLo: bigint;
  dstarHi: bigint;
  /** `buy_claim`'s sales band (`check_sales_band`, unfloored) holds on every considered entry. */
  inSalesBand: boolean;
  /** The anchor D* (the anchor smile at the print's own k, docs/TABLES.md V2.12): the seed price and `seed_rung`'s band centre. */
  dstarAnchor: bigint;
  dstarAnchorBps: bigint;
  seedPriceBps: number;
  anchorZ: bigint;
  seedZ: bigint;
  /** The format-v2 key of the seed print (k × 1e4) and the rung's tables class (docs/TABLES.md V2.3–V2.4, V2.16). */
  kE4: bigint;
  cls: 0 | 1;
  /** The classes whose m and whose floor loading price the premium (the frozen class, or to-Monday in a Monday end's last 8.8 d: V2.19 S1, V2.20). */
  premiumMCls: 0 | 1;
  premiumFloorCls: 0 | 1;
  smileE4: number;
  sAnchorE4: number;
  /** `seed_rung` and `buy_claim` refuse this up rung (`SmileNotMonotone`, V2.15). */
  upRefused: boolean;
}

/**
 * The seed price and the off-chain twin of `seed_rung`'s anchor check (P1-M2, V2.12): the
 * anchor D* = Φ(ln(B/S)/v + v/2) with σ_eff = σ̂·s_anchor from the print `seed_rung` will
 * cite, s_anchor the anchor grid interpolated at the print's own k and τ (SDK `gateEntry`;
 * engine `tableKeys` and `gateDstar`, bit-exact with the program); the seed price = the
 * anchor D* in bps (100–9,900), and the seeded pool's score Φ⁻¹(seed) within `bandFrac` of
 * the table's `max_dz` of the anchor. A rung whose premium D* is outside the sales band
 * (policy min/max D*, 1–35 %) on any entry `buy_claim` considers (the frozen class and, in a
 * Monday end's last 8.8 d, the to-Monday one: docs/TABLES.md V2.19 S1), compared unfloored
 * exactly as `check_sales_band` (C6, SDK `entryInSalesBand`), would be unsellable and is
 * refused, as is an up rung in the refused smile regime (V2.15), which `seed_rung` refuses on
 * chain. `createdAt` defaults to `now` (create + seed in one transaction).
 */
export function seedPlan(
  engine: AirbagEngine,
  tables: rungsGen.TablesParams,
  policy: Pick<rungsGen.PolicyParams, 'minDstarBps' | 'maxDstarBps'>,
  r: { asset: number; direction: 0 | 1; barrierE8: bigint; endTs: bigint; createdAt?: bigint },
  print: { price: bigint; exponent: number },
  varBits: bigint,
  now: bigint,
  bandFrac = 0.5,
): SeedPlan {
  const tau = r.endTs - now;
  const e = gateEntry(engine, tables, { ...r, createdAt: r.createdAt ?? now }, print, varBits, now);
  if (!e)
    return { ok: false, reason: 'no table entry', dstar: 0n, dstarBps: 0n, dstarLo: 0n, dstarHi: 0n, inSalesBand: false, dstarAnchor: 0n, dstarAnchorBps: 0n, seedPriceBps: 0, anchorZ: 0n, seedZ: 0n, kE4: 0n, cls: 0, premiumMCls: 0, premiumFloorCls: 0, smileE4: 0, sAnchorE4: 0, upRefused: false };
  const ga = engine.gateDstar(r.direction, print.price, print.exponent, r.barrierE8, varBits, e.sAnchorE4, tau);
  const seedPriceBps = Math.min(9_900, Math.max(100, Math.round(fxToNumber(ga.dstar) * 10_000)));
  const seedZ = engine.normal('invCdf', fxFromNumber(seedPriceBps / 10_000));
  const dz = Math.abs(fxToNumber(seedZ - ga.anchorZ));
  const inSalesBand = entryInSalesBand(e, policy);
  const base = {
    dstar: e.dstar,
    dstarBps: e.dstarBps,
    dstarLo: e.dstarLo,
    dstarHi: e.dstarHi,
    inSalesBand,
    dstarAnchor: ga.dstar,
    dstarAnchorBps: ga.dstarBps,
    seedPriceBps,
    anchorZ: ga.anchorZ,
    seedZ,
    kE4: e.kE4,
    cls: e.cls,
    premiumMCls: e.premiumMCls,
    premiumFloorCls: e.premiumFloorCls,
    smileE4: e.smileE4,
    sAnchorE4: e.sAnchorE4,
    upRefused: e.upRefused,
  };
  if (e.upRefused) return { ...base, ok: false, reason: 'up rung in the refused smile regime (v̂·s² ≥ k, SmileNotMonotone)' };
  if (!inSalesBand) {
    const lo = fxBps(e.dstarLo);
    const hi = fxBps(e.dstarHi);
    return { ...base, ok: false, reason: `D* ${lo === hi ? `${e.dstarBps}` : `${lo}–${hi}`} bps outside the sales band ${policy.minDstarBps}–${policy.maxDstarBps}` };
  }
  if (dz > (tables.maxDzE4 / 10_000) * bandFrac) return { ...base, ok: false, reason: `seed score ${dz.toFixed(4)} from the anchor (band ${tables.maxDzE4 / 10_000})` };
  return { ...base, ok: true };
}

/** D* (I80F48 bits) in bps, floored: for display and the planning margin only (the chain compares unfloored, `entryInSalesBand`). */
export function fxBps(dstarFx: bigint): bigint {
  return (dstarFx * 10_000n) >> 48n;
}

/**
 * Places the barrier at k σ̂ and, when the rounded level prices outside the sales
 * band (policy D* 1–35 %, less `marginBps`) on any entry `buy_claim` considers (V2.19 S1),
 * steps it one rounding unit at a time (away from spot when D* is too high or the up rung is
 * in the refused smile regime, toward it when too low) until the rung is sellable at creation.
 * Returns undefined if no level within `maxSteps` works.
 */
export function placeSellable(
  engine: AirbagEngine,
  tables: rungsGen.TablesParams,
  policy: Pick<rungsGen.PolicyParams, 'minDstarBps' | 'maxDstarBps'>,
  r: { asset: number; direction: 0 | 1; endTs: bigint },
  print: { price: bigint; exponent: number },
  varBits: bigint,
  now: bigint,
  k: number,
  sigma: number,
  roundE8: bigint,
  bandFrac = 0.5,
  marginBps = 50n,
  maxSteps = 60,
): { barrierE8: bigint; plan: SeedPlan; steps: number } | undefined {
  const spotE8 = engine.distance(print.price, print.exponent, 1n).spotE8;
  let b = placeBarrier(spotE8, sigma, r.endTs - now, k, r.direction, roundE8);
  const lo = policy.minDstarBps + marginBps;
  const hi = policy.maxDstarBps - marginBps;
  for (let step = 0; step <= maxSteps; step++) {
    const plan = seedPlan(engine, tables, policy, { ...r, barrierE8: b }, print, varBits, now, bandFrac);
    const [loBps, hiBps] = [fxBps(plan.dstarLo), fxBps(plan.dstarHi)];
    const inBand = loBps >= lo && hiBps <= hi;
    if (plan.ok && inBand) return { barrierE8: b, plan, steps: step };
    if (!plan.dstarBps && !plan.ok) return undefined;
    const away = hiBps > hi || plan.upRefused;
    // down rung: away from spot = lower; up rung: away = higher
    const next = (r.direction === 0) === away ? b - roundE8 : b + roundE8;
    if (next <= 0n || (r.direction === 0 && next >= spotE8) || (r.direction === 1 && next <= spotE8)) return undefined;
    b = next;
  }
  return undefined;
}

/** "AIRBAG BTC<=58250 WE1130" (create_rung: 1–64 bytes). */
export function rungName(asset: AssetSymbol, direction: 0 | 1, barrierE8: bigint, tag: string): string {
  const whole = barrierE8 / 100_000_000n;
  const frac = barrierE8 % 100_000_000n;
  const price = frac === 0n ? whole.toString() : `${whole}.${frac.toString().padStart(8, '0').replace(/0+$/, '')}`;
  return `AIRBAG ${asset}${direction === 0 ? '<=' : '>='}${price} ${tag}`.slice(0, 64);
}

/**
 * Where `now` sits around the scheduled prints that apply to `asset`, for event-aware
 * re-anchoring: `lock` within ±`lockS` (sales are locked on chain; the keeper waits too),
 * `hold` in the `holdS` before the lock opens (opportunistic steps wait, so the per-rung
 * budget is intact when the print lands), `after` in the `afterS` after the lock closes
 * (re-price first: the pools are stale, and an outsider who re-prices one takes the move
 * from the vault's liquidity). A `hold` for one event outranks an `after` for another.
 */
export type EventPhase = 'hold' | 'lock' | 'after';
export function eventPhase(events: { ts: bigint; assetMask: number }[], asset: number, now: bigint, lockS: bigint, holdS: bigint, afterS: bigint): EventPhase | undefined {
  let out: EventPhase | undefined;
  for (const e of events) {
    if (e.ts === 0n || asset >= 8 || (e.assetMask & (1 << asset)) === 0) continue;
    const d = now - e.ts;
    if (d >= -lockS && d <= lockS) return 'lock';
    if (d < -lockS && d >= -lockS - holdS) out = 'hold';
    else if (d > lockS && d <= lockS + afterS) out ??= 'after';
  }
  return out;
}

/** Is `now` within `lockS` of an event that applies to `asset` (rungs logic::event_lock_active)? */
export function eventLocked(events: { ts: bigint; assetMask: number }[], asset: number, now: bigint, lockS: bigint): boolean {
  return events.some((e) => e.ts !== 0n && asset < 8 && (e.assetMask & (1 << asset)) !== 0 && (now > e.ts ? now - e.ts : e.ts - now) <= lockS);
}
