// The factory's pure planning: presets (FINDINGS_v2), windows, barrier placement,
// seed pricing against the oracle anchor (WASM engine = the program's gate),
// re-anchoring on a real replica pool, and the breaker conditions.
import { FEED_IDS, type AirbagEngine, SwapDirection, encodeMarketState, fxFromNumber, fxToNumber, loadAirbagEngine, marketAfterInitialize } from '@airbag/sdk';
import { beforeAll, describe, expect, it } from 'vitest';

import { PrintBook } from '@airbag/archivist-prover/kit';
import { POLICY_DEFAULT, blank } from '../../archivist-prover/test/support/world.js';
import { breakerGridLag, confBreakerPair, drawdownBreached, pmAmmBreaker, programDataSlot, sigmaBreakerPair } from '../src/breakers.js';
import { factoryOptions } from '../src/config.js';
import { DEFAULT_ROUND_E8, SECONDS_PER_YEAR, desiredSlots, eventLocked, eventPhase, placeBarrier, placeSellable, rungName, seedPlan, windowAt } from '../src/plan.js';
import { PRESETS, type ProductSpec, peakSeedUsd } from '../src/presets.js';
import { DEFAULT_REANCHOR, planReanchor, reanchorAccepted } from '../src/reanchor.js';
import { rungs as rungsGen, vault as vaultGen } from '@airbag/sdk';

const ts = (iso: string) => BigInt(Date.parse(iso) / 1000);

let engine: AirbagEngine;
beforeAll(async () => {
  engine = await loadAirbagEngine();
});

function neutralTables(): rungsGen.TablesParams {
  const t = blank(rungsGen.getTablesDecoder(), rungsGen.getTablesSize(), rungsGen.TABLES_DISCRIMINATOR).params;
  return {
    ...t,
    ewmaHalfLifeS: 21_600n,
    horizonBoundsS: [3_600n, 86_400n, 604_800n, 34_560_000n],
    kBoundsE4: [5_000, 7_500, 10_000, 12_500, 15_000, 17_500, 20_000, 65_535],
    pathMultE4: t.pathMultE4.map((a) => a.map((c) => c.map((d) => d.map((h) => h.map(() => 10_000))))),
    smileE4: t.smileE4.map((a) => a.map((c) => c.map((d) => d.map((h) => h.map(() => 10_000))))),
    marginBps: 3_000,
    gasUsdc: 100_000n,
    maxDzE4: 1_000,
    bucketMarginBps: 1_000,
    kMarginLpBps: 25,
    kNodesE4: [3_600, 6_170, 8_690, 11_200, 13_710, 16_220, 18_730, 21_670],
    hNodesS: [1_800, 43_200, 345_600, 2_592_000],
    anchorSmileE4: t.anchorSmileE4.map((a) => a.map((c) => c.map((d) => d.map((h) => h.map(() => 10_000))))),
  };
}

describe('presets (research/montecarlo/FINDINGS_v2.md)', () => {
  it('Recoverable-first: 2 weekend cover rungs at k 1.6 ($1K) + 8 year-end Hit Board rungs at k 0.45/0.9 ($250), $4K peak seeds', () => {
    const p = PRESETS['recoverable-first'];
    expect(peakSeedUsd(p)).toBe(4_000);
    expect([p.reserveUsd, p.tierCapUsd, p.classCapBps, p.marginBps, p.maxSeedPerRungUsd]).toEqual([3_000, 100, { cover: 3_000, ladder: 7_000 }, 3_000, 5_000]);
    const weekend = p.products.filter((x) => x.window === 'weekend');
    expect(weekend.map((x) => [x.asset, x.direction, x.k, x.seedUsd, x.claimCapUsd])).toEqual([
      ['BTC', 'down', [1.6], 1_000, 25],
      ['SOL', 'down', [1.6], 1_000, 25],
    ]);
    const ladder = p.products.filter((x) => x.class === 'ladder');
    expect(ladder.flatMap((x) => x.k.map(() => `${x.asset}-${x.direction}`))).toHaveLength(8);
    expect(ladder.every((x) => x.window === 'year-end' && x.seedUsd === 250 && x.k.join() === '0.45,0.9')).toBe(true);
  });

  it('Balanced adds ETH ($7K peak, $8K reserve); Traction is the plan Target grid with $1K seeds and no split', () => {
    expect(peakSeedUsd(PRESETS.balanced)).toBe(7_000);
    expect(PRESETS.balanced.reserveUsd).toBe(8_000);
    expect(PRESETS.balanced.products.some((x) => x.asset === 'ETH')).toBe(true);
    expect([PRESETS.traction.reserveUsd, PRESETS.traction.tierCapUsd, PRESETS.traction.classCapBps]).toEqual([25_000, 500, { cover: 10_000, ladder: 10_000 }]);
    expect(PRESETS.traction.products.every((x) => x.seedUsd === 1_000)).toBe(true);
  });

  it('schedule files override seeds and refuse seeds above the $5K per-rung cap', () => {
    const o = factoryOptions({ preset: 'recoverable-first', seedUsd: { 'weekend-btc-down': 500 }, roundUsd: { BTC: 100 }, events: [{ iso: '2026-12-10T19:00:00Z', assets: ['BTC'], label: 'FOMC' }] });
    expect(o.preset.products.find((x) => x.id === 'weekend-btc-down')?.seedUsd).toBe(500);
    expect(o.roundE8.BTC).toBe(10_000_000_000n);
    expect(o.events[0].ts).toBe(ts('2026-12-10T19:00:00Z'));
    expect(() => factoryOptions({ seedUsd: { 'weekend-sol-down': 6_000 } })).toThrow(/per-rung cap/);
    expect(() => factoryOptions({ preset: 'nope' })).toThrow(/unknown preset/);
  });
});

describe('windows and slots', () => {
  it('weekend = Fri 20:00 → Mon 00:00 UTC; weekly = Mon → Mon; year-end = next 1 Jan', () => {
    const sat = ts('2026-11-28T12:00:00Z');
    expect(new Date(Number(sat) * 1000).getUTCDay()).toBe(6);
    const we = windowAt(PRESETS['recoverable-first'].products[0], sat)!;
    expect([we.opensAt, we.endTs, we.tag]).toEqual([ts('2026-11-27T20:00:00Z'), ts('2026-11-30T00:00:00Z'), 'WE1130']);
    // Friday 19:59:59: the last weekend is over, the next one is upcoming (not yet wanted)
    expect(windowAt(PRESETS['recoverable-first'].products[0], ts('2026-11-27T19:59:59Z'))!.opensAt).toBe(ts('2026-11-27T20:00:00Z'));
    expect(desiredSlots(PRESETS['recoverable-first'], ts('2026-11-27T19:59:59Z'), 3_600n).filter((x) => x.productClass === 0)).toHaveLength(0);
    const wk = windowAt({ ...PRESETS.traction.products[3] }, sat)!;
    expect([wk.opensAt, wk.endTs]).toEqual([ts('2026-11-23T00:00:00Z'), ts('2026-11-30T00:00:00Z')]);
    const ye = windowAt(PRESETS['recoverable-first'].products[2], sat)!;
    expect([ye.endTs, ye.tag]).toEqual([ts('2027-01-01T00:00:00Z'), 'YE26']);
    const roll = windowAt({ id: 'r', class: 'ladder', window: 'rolling', asset: 'BTC', direction: 'down', k: [1], seedUsd: 50, claimCapUsd: 10, durationS: 7_200 }, sat + 100n)!;
    expect(roll.endTs % 7_200n).toBe(0n);
  });

  it('wants 10 rungs on a Saturday and only the 8 ladder rungs midweek (Recoverable-first)', () => {
    const p = PRESETS['recoverable-first'];
    const sat = desiredSlots(p, ts('2026-11-28T12:00:00Z'), 3_600n);
    expect(sat).toHaveLength(10);
    expect(new Set(sat.map((x) => x.key)).size).toBe(10);
    expect(sat.filter((x) => x.productClass === 0).map((x) => x.asset)).toEqual(['BTC', 'SOL']);
    expect(desiredSlots(p, ts('2026-12-01T12:00:00Z'), 3_600n)).toHaveLength(8);
    // less than the minimum left: no new weekend rung on Sunday 23:30
    expect(desiredSlots(p, ts('2026-11-29T23:30:00Z'), 3_600n).filter((x) => x.productClass === 0)).toHaveLength(0);
    expect(desiredSlots(p, ts('2026-11-28T12:00:00Z'), 3_600n, ['BTC'])).toHaveLength(5);
  });
});

describe('barrier placement and the seed price', () => {
  it('places B = S·exp(∓kσ√τ), rounded, on the right side of spot', () => {
    const S = 6_000_000_000_000n; // 60,000
    const tau = 52n * 3_600n;
    const b = placeBarrier(S, 0.5, tau, 1.6, 0, DEFAULT_ROUND_E8.BTC);
    const exact = 60_000 * Math.exp(-1.6 * 0.5 * Math.sqrt(Number(tau) / SECONDS_PER_YEAR));
    expect(Math.abs(Number(b) / 1e8 - exact)).toBeLessThanOrEqual(125);
    expect(b % DEFAULT_ROUND_E8.BTC).toBe(0n);
    expect(placeBarrier(S, 0.5, tau, 0.45, 1, DEFAULT_ROUND_E8.BTC)).toBeGreaterThan(S);
    expect(placeBarrier(S, 0.0001, 60n, 0.1, 0, DEFAULT_ROUND_E8.BTC)).toBeLessThan(S); // never at or past spot
    expect(rungName('BTC', 0, 5_825_000_000_000n, 'WE1130')).toBe('AIRBAG BTC<=58250 WE1130');
    expect(rungName('SOL', 1, 8_825_000_000n, 'YE26')).toBe('AIRBAG SOL>=88.25 YE26');
  });

  it('prices the seed at the gate D* and checks it against the anchor band; refuses unsellable rungs', () => {
    const now = ts('2026-11-28T12:00:00Z');
    const S = 6_000_000_000_000n;
    const varBits = engine.varBitsFromSigmaBps(5_000n); // σ̂ 50 %
    const tables = neutralTables();
    const endTs = ts('2027-01-01T00:00:00Z');
    // at σ̂ 50 % the k 0.45 down rung prices at D* 35.2 % (just above the 35 % sales band): it is refused as placed …
    const edge = placeBarrier(S, 0.5, endTs - now, 0.45, 0, DEFAULT_ROUND_E8.BTC);
    expect(seedPlan(engine, tables, POLICY_DEFAULT, { asset: 1, direction: 0, barrierE8: edge, endTs }, { price: S, exponent: -8 }, varBits, now)).toMatchObject({ ok: false, dstarBps: 3_520n });
    // … and placeSellable steps it one $250 level at a time until D* ≤ 34.5 %
    const moved = placeSellable(engine, tables, POLICY_DEFAULT, { asset: 1, direction: 0, endTs }, { price: S, exponent: -8 }, varBits, now, 0.45, 0.5, DEFAULT_ROUND_E8.BTC)!;
    expect(moved.barrierE8).toBeLessThan(edge);
    expect(moved.plan.dstarBps).toBeLessThanOrEqual(3_450n);
    for (const [k, dir] of [
      [0.45, 0],
      [0.9, 0],
      [0.45, 1],
      [0.9, 1],
    ] as const) {
      const placed = placeSellable(engine, tables, POLICY_DEFAULT, { asset: 1, direction: dir, endTs }, { price: S, exponent: -8 }, varBits, now, k, 0.5, DEFAULT_ROUND_E8.BTC)!;
      const sp = placed.plan;
      expect(sp.ok, `k ${k} dir ${dir}: ${sp.reason}`).toBe(true);
      expect(dir === 0 ? placed.barrierE8 < S : placed.barrierE8 > S).toBe(true);
      expect(sp.dstarBps).toBeGreaterThanOrEqual(100n);
      expect(sp.dstarBps).toBeLessThanOrEqual(3_500n);
      expect(Math.abs(sp.seedPriceBps - Number(sp.dstarBps))).toBeLessThanOrEqual(1);
      expect(Math.abs(fxToNumber(sp.seedZ - sp.anchorZ))).toBeLessThan(0.01);
    }
    const far = placeBarrier(S, 0.5, endTs - now, 4, 0, DEFAULT_ROUND_E8.BTC);
    expect(seedPlan(engine, tables, POLICY_DEFAULT, { asset: 1, direction: 0, barrierE8: far, endTs }, { price: S, exponent: -8 }, varBits, now)).toMatchObject({ ok: false });
  });

  it('seeds at the anchor D* (anchor smile) and band-checks the premium D* (the entry s; docs/TABLES.md V2.12)', () => {
    const now = ts('2026-11-28T12:00:00Z');
    const S = 6_000_000_000_000n;
    const varBits = engine.varBitsFromSigmaBps(5_000n);
    const endTs = ts('2027-01-01T00:00:00Z');
    const tables = neutralTables();
    // BTC other down: the premium smile 1.2 (bracket max), the anchor smile 1.1
    tables.smileE4[1][0][0] = tables.smileE4[1][0][0].map((h) => h.map(() => 12_000));
    tables.anchorSmileE4[1][0][0] = tables.anchorSmileE4[1][0][0].map((h) => h.map(() => 11_000));
    const b = placeBarrier(S, 0.5, endTs - now, 0.9, 0, DEFAULT_ROUND_E8.BTC);
    const sp = seedPlan(engine, tables, POLICY_DEFAULT, { asset: 1, direction: 0, barrierE8: b, endTs }, { price: S, exponent: -8 }, varBits, now);
    expect([sp.ok, sp.smileE4, sp.sAnchorE4, sp.upRefused]).toEqual([true, 12_000, 11_000, false]);
    const prem = engine.gateDstar(0, S, -8, b, varBits, 12_000, endTs - now);
    const anch = engine.gateDstar(0, S, -8, b, varBits, 11_000, endTs - now);
    expect([sp.dstar, sp.dstarAnchor, sp.anchorZ]).toEqual([prem.dstar, anch.dstar, anch.anchorZ]);
    expect(sp.dstarAnchorBps).toBeLessThan(sp.dstarBps); // a down rung below 50 %: a larger smile prices higher
    expect(Math.abs(sp.seedPriceBps - Number(sp.dstarAnchorBps))).toBeLessThanOrEqual(1);
  });

  it('band-checks D* unfloored, exactly as check_sales_band (docs/TABLES.md V2.19 C6)', () => {
    const now = ts('2026-11-28T12:00:00Z');
    const S = 6_000_000_000_000n;
    const varBits = engine.varBitsFromSigmaBps(5_000n);
    const endTs = ts('2027-01-01T00:00:00Z');
    const tau = endTs - now;
    const tables = neutralTables();
    // the barrier (1e-8 USD steps) whose D* is the smallest above 35 %: floored to 3,500 bps, refused on chain
    const max = POLICY_DEFAULT.maxDstarBps;
    const above = (b: bigint) => engine.gateDstar(0, S, -8, b, varBits, 10_000, tau).dstar * 10_000n > max << 48n;
    let [lo, hi] = [S / 2n, S - 1n]; // down: D* rises with the barrier
    for (let i = 0; i < 90 && hi - lo > 1n; i++) {
      const mid = (lo + hi) / 2n;
      if (above(mid)) hi = mid;
      else lo = mid;
    }
    const g = engine.gateDstar(0, S, -8, hi, varBits, 10_000, tau);
    expect(g.dstarBps).toBe(max); // floored: looks in band
    const sp = seedPlan(engine, tables, POLICY_DEFAULT, { asset: 1, direction: 0, barrierE8: hi, endTs }, { price: S, exponent: -8 }, varBits, now);
    expect(sp).toMatchObject({ ok: false, inSalesBand: false, dstarBps: max });
    expect(sp.reason).toMatch(/outside the sales band/);
    // one step closer to the band edge: in band
    expect(seedPlan(engine, tables, POLICY_DEFAULT, { asset: 1, direction: 0, barrierE8: lo, endTs }, { price: S, exponent: -8 }, varBits, now).inSalesBand).toBe(true);
  });

  it('a Monday end in its last 8.8 d, frozen OTHER: priced at the dearer of both classes, band on both (V2.19 S1)', () => {
    const endTs = ts('2026-12-14T00:00:00Z'); // a Monday
    const now = endTs - 7n * 86_400n; // inside W' = 8.8 d (bucket margin 10 %)
    const createdAt = endTs - 30n * 86_400n; // frozen class OTHER (window > 8 d)
    const S = 6_000_000_000_000n;
    const varBits = engine.varBitsFromSigmaBps(5_000n);
    const tables = neutralTables();
    tables.smileE4[1][1][0] = tables.smileE4[1][1][0].map((h) => h.map(() => 20_000)); // BTC to-Monday down: s 2.0
    const tau = endTs - now;
    // a barrier whose OTHER D* (s 1.0) is ≈ 30 %, so its to-Monday D* (s 2.0) is above 35 %
    let b = S - 25_000_000_000n;
    while (engine.gateDstar(0, S, -8, b, varBits, 10_000, tau).dstarBps > 3_000n) b -= 25_000_000_000n;
    const other = engine.gateDstar(0, S, -8, b, varBits, 10_000, tau);
    const toMonday = engine.gateDstar(0, S, -8, b, varBits, 20_000, tau);
    expect(toMonday.dstarBps).toBeGreaterThan(3_500n);
    const sp = seedPlan(engine, tables, POLICY_DEFAULT, { asset: 1, direction: 0, barrierE8: b, endTs, createdAt }, { price: S, exponent: -8 }, varBits, now);
    // the same m in both classes: M is the frozen m, the floor the to-Monday entry's (V2.20)
    expect(sp).toMatchObject({ ok: false, inSalesBand: false, cls: 0, premiumMCls: 0, premiumFloorCls: 1, smileE4: 20_000 });
    expect([sp.dstar, sp.dstarLo, sp.dstarHi]).toEqual([toMonday.dstar, other.dstar, toMonday.dstar]);
    // the anchor keeps the frozen class (OTHER's anchor smile, 1.0)
    expect(sp.dstarAnchor).toBe(other.dstar);
    // created inside 8 d the rung is to-Monday itself: one entry, the same premium D*
    const own = seedPlan(engine, tables, POLICY_DEFAULT, { asset: 1, direction: 0, barrierE8: b, endTs, createdAt: now }, { price: S, exponent: -8 }, varBits, now);
    expect(own).toMatchObject({ cls: 1, premiumMCls: 1, premiumFloorCls: 1 });
    expect([own.dstarLo, own.dstarHi]).toEqual([toMonday.dstar, toMonday.dstar]);
  });

  it('refuses an up rung in the smile regime seed_rung refuses (v̂·s² ≥ k, V2.15) and places it farther out', () => {
    const now = ts('2026-03-01T00:00:00Z');
    const S = 6_000_000_000_000n;
    const varBits = engine.varBitsFromSigmaBps(5_000n);
    const endTs = now + 300n * 86_400n; // v̂ = 0.5·√(300/365) ≈ 0.45
    const tables = neutralTables();
    const near = placeBarrier(S, 0.5, endTs - now, 0.3, 1, DEFAULT_ROUND_E8.BTC);
    const sp = seedPlan(engine, tables, POLICY_DEFAULT, { asset: 1, direction: 1, barrierE8: near, endTs }, { price: S, exponent: -8 }, varBits, now);
    expect(sp).toMatchObject({ ok: false, upRefused: true });
    expect(sp.dstarBps).toBeLessThanOrEqual(3_500n); // in the sales band, refused for the smile regime alone
    // a down rung at the same distance is not refused
    const down = placeBarrier(S, 0.5, endTs - now, 0.3, 0, DEFAULT_ROUND_E8.BTC);
    expect(seedPlan(engine, tables, POLICY_DEFAULT, { asset: 1, direction: 0, barrierE8: down, endTs }, { price: S, exponent: -8 }, varBits, now).upRefused).toBe(false);
    const placed = placeSellable(engine, tables, POLICY_DEFAULT, { asset: 1, direction: 1, endTs }, { price: S, exponent: -8 }, varBits, now, 0.3, 0.5, DEFAULT_ROUND_E8.BTC)!;
    expect(placed.plan).toMatchObject({ ok: true, upRefused: false });
    expect(placed.barrierE8).toBeGreaterThan(near);
  });

  it('fixed windows: an event window is named by its tag and closes at its end', () => {
    const fomc: ProductSpec = { id: 'fomc-btc-down', class: 'cover', window: 'fixed', endIso: '2026-12-09T21:00:00Z', tag: 'FOMC', asset: 'BTC', direction: 'down', k: [1], seedUsd: 250, claimCapUsd: 25 };
    const now = BigInt(Date.parse('2026-12-07T21:00:00Z') / 1000);
    expect(windowAt(fomc, now)).toEqual({ opensAt: 0n, endTs: BigInt(Date.parse('2026-12-09T21:00:00Z') / 1000), tag: 'FOMC1209' });
    expect(windowAt({ ...fomc, tag: undefined }, now)?.tag).toBe('F1209');
    expect(windowAt(fomc, BigInt(Date.parse('2026-12-09T21:00:00Z') / 1000))).toBeUndefined();
    expect(rungName('BTC', 0, 8_825_000_000_000n, 'FOMC1209')).toBe('AIRBAG BTC<=88250 FOMC1209');
  });

  it('event phases: hold before the lock, lock within ±event_lock_s, after once it closes; per asset', () => {
    const ev = [{ ts: 10_000n, assetMask: 0b10 }];
    const ph = (now: bigint, asset = 1) => eventPhase(ev, asset, now, 300n, 900n, 900n);
    expect(ph(10_000n - 1_201n)).toBeUndefined();
    expect(ph(10_000n - 1_200n)).toBe('hold');
    expect(ph(10_000n - 301n)).toBe('hold');
    expect(ph(10_000n - 300n)).toBe('lock');
    expect(ph(10_000n + 300n)).toBe('lock');
    expect(ph(10_000n + 301n)).toBe('after');
    expect(ph(10_000n + 1_200n)).toBe('after');
    expect(ph(10_000n + 1_201n)).toBeUndefined();
    expect(ph(10_000n, 0)).toBeUndefined(); // SOL is not in the mask
    expect(eventPhase([{ ts: 0n, assetMask: 0xff }], 1, 0n, 300n, 900n, 900n)).toBeUndefined(); // an empty slot
    // a hold for the next print outranks the after of the last one
    expect(eventPhase([{ ts: 10_000n, assetMask: 0b10 }, { ts: 11_500n, assetMask: 0b10 }], 1, 10_400n, 300n, 900n, 900n)).toBe('hold');
  });

  it('applies event locks within ±event_lock_s', () => {
    const e = [{ ts: 1_000n, assetMask: 0b10 }];
    expect(eventLocked(e, 1, 1_300n, 300n)).toBe(true);
    expect(eventLocked(e, 1, 1_301n, 300n)).toBe(false);
    expect(eventLocked(e, 0, 1_000n, 300n)).toBe(false);
  });
});

describe('re-anchoring on a replica pool', () => {
  const start = 1_800_000_000n;
  const end = start + 30n * 86_400n;
  function pool(priceBps: number, seed = 1_000_000_000n) {
    const m = encodeMarketState(marketAfterInitialize(42n, start, end, priceBps));
    return engine.deposit(m, null, start, seed);
  }

  it('moves a pool below the anchor up with NO inventory, toward but not past the anchor, accepted by the program rule', () => {
    const d = pool(1_000); // P = 10 %
    const now = start + 60n;
    const anchorZ = engine.normal('invCdf', fxFromNumber(0.15));
    const plan = planReanchor({ engine, market: d.market, now, anchorZ, maxDzE4: 1_000, inventory: { yes: 0n, no: d.excessNo }, policy: DEFAULT_REANCHOR });
    expect(plan.urgency).toBeGreaterThanOrEqual(2);
    expect(plan.direction).toBe(SwapDirection.NoToYes);
    expect(plan.amountIn).toBeGreaterThan(0n);
    expect(plan.minOutput).toBeLessThanOrEqual(plan.expectedOut);
    const before = Math.abs(fxToNumber(plan.zBefore - anchorZ));
    const after = Math.abs(fxToNumber(plan.zAfter! - anchorZ));
    expect(after).toBeLessThan(before);
    expect(fxToNumber(plan.zAfter!)).toBeLessThanOrEqual(fxToNumber(anchorZ)); // same side
    expect(reanchorAccepted(plan.zBefore, plan.zAfter!, anchorZ, fxFromNumber(0.1))).toBe(true);
  });

  it('holds back dry powder on ordinary drifts and spends it all on a crash; nothing to do inside the inner band', () => {
    const d = pool(1_000);
    const now = start + 60n;
    const inv = { yes: 0n, no: 2_000_000n };
    const mild = planReanchor({ engine, market: d.market, now, anchorZ: engine.normal('invCdf', fxFromNumber(0.115)), maxDzE4: 1_000, inventory: inv, policy: DEFAULT_REANCHOR });
    expect(mild.urgency).toBe(1);
    expect(mild.amountIn).toBeLessThanOrEqual((2_000_000n * 7_500n) / 10_000n);
    const crash = planReanchor({ engine, market: d.market, now, anchorZ: engine.normal('invCdf', fxFromNumber(0.6)), maxDzE4: 1_000, inventory: inv, policy: DEFAULT_REANCHOR });
    expect(crash.urgency).toBe(3);
    expect(crash.shortfall).toBe(true);
    expect(crash.amountIn).toBeLessThanOrEqual(2_000_000n);
    expect(crash.amountIn).toBeGreaterThan((2_000_000n * 7_500n) / 10_000n);
    // dust: an inventory-limited step that would barely move z is not worth a transaction
    const dust = planReanchor({ engine, market: d.market, now, anchorZ: engine.normal('invCdf', fxFromNumber(0.6)), maxDzE4: 1_000, inventory: { yes: 0n, no: 1_611n }, policy: DEFAULT_REANCHOR });
    expect([dust.amountIn, dust.shortfall, dust.reason]).toEqual([0n, true, 'step below the dust floor (inventory-limited)']);
    const quiet = planReanchor({ engine, market: d.market, now, anchorZ: engine.poolState(d.market).poolZ + fxFromNumber(0.01), maxDzE4: 1_000, inventory: inv, policy: DEFAULT_REANCHOR });
    expect(quiet.urgency).toBe(0);
  });

  it('mirrors check_reanchor: inside the band and no farther, or a same-side strictly closer step', () => {
    const f = fxFromNumber;
    expect(reanchorAccepted(f(0.3), f(0.05), 0n, f(0.1))).toBe(true);
    expect(reanchorAccepted(f(0.3), f(-0.05), 0n, f(0.1))).toBe(true); // inside the band on the other side
    expect(reanchorAccepted(f(0.3), f(-0.2), 0n, f(0.1))).toBe(false); // crossed out of the band
    expect(reanchorAccepted(f(0.5), f(0.3), 0n, f(0.1))).toBe(true); // partial, same side
    expect(reanchorAccepted(f(0.05), f(0.08), 0n, f(0.1))).toBe(false); // farther
  });
});

describe('breaker conditions', () => {
  it('pm-AMM pin: trip on a mismatch, clear when it matches again', () => {
    const pd = new Uint8Array(45);
    new DataView(pd.buffer).setUint32(0, 3, true);
    new DataView(pd.buffer).setBigUint64(4, 457_158_853n, true);
    expect(programDataSlot(pd)).toBe(457_158_853n);
    expect(pmAmmBreaker(457_158_853n, 457_158_853n, false)).toBeUndefined();
    expect(pmAmmBreaker(470_000_000n, 457_158_853n, false)).toBe('trip');
    expect(pmAmmBreaker(470_000_000n, 457_158_853n, true)).toBeUndefined();
    expect(pmAmmBreaker(457_158_853n, 457_158_853n, true)).toBe('clear');
    expect(breakerGridLag(POLICY_DEFAULT)).toBe(300n);
  });

  it('finds a wide-conf pair ≥ 30 s apart (later fresh) and a 4σ move between grid crossings 300 s apart', () => {
    const now = 10_000n * 60n + 5n;
    const book = new PrintBook();
    const add = (t: bigint, price: bigint, confBps: bigint) => book.add({ asset: 'BTC', feedId: FEED_IDS.BTC, price, conf: (price * confBps) / 10_000n, exponent: -8, publishTime: t, prevPublishTime: t - 1n, emaPrice: price, emaConf: 0n, source: 'ledger' });
    add(now - 40n, 6_000_000_000_000n, 30n);
    add(now - 3n, 6_000_000_000_000n, 40n);
    const pair = confBreakerPair(book, 'BTC', now, POLICY_DEFAULT);
    expect(pair && [pair.earlier.publishTime, pair.later.publishTime]).toEqual([now - 40n, now - 3n]);
    const quiet = new PrintBook();
    expect(confBreakerPair(quiet, 'BTC', now, POLICY_DEFAULT)).toBeUndefined();
    // σ̂ 50 %/yr: a 5-minute 4σ move is ≈ 0.5·√(300/31,536,000)·4 ≈ 0.62 %; drop 2 %
    const g = (now / 60n) * 60n;
    add(g - 300n, 6_000_000_000_000n, 1n);
    add(g, 5_880_000_000_000n, 1n);
    const move = sigmaBreakerPair(engine, book, 'BTC', now, POLICY_DEFAULT, { varBits: engine.varBitsFromSigmaBps(5_000n) });
    expect(move?.sigmas).toBeGreaterThan(4);
    expect(sigmaBreakerPair(engine, book, 'BTC', now, POLICY_DEFAULT, { varBits: engine.varBitsFromSigmaBps(50_000n) })).toBeUndefined();
  });

  it('drawdown: payouts − loadings above 10 % of the window start NAV, unless already halted', () => {
    const v = blank(vaultGen.getVaultDecoder(), vaultGen.getVaultSize(), vaultGen.VAULT_DISCRIMINATOR);
    Object.assign(v, { ddStart: 100n, ddStartNav: 3_000_000_000n, ddPaid: 400_000_000n, ddPremiums: 99_000_000n, globalHaltedUntil: 0n });
    v.params = { ...v.params, drawdownBps: 1_000n, drawdownWindowS: 86_400n };
    expect(drawdownBreached(v, 200n)).toBe(true);
    expect(drawdownBreached({ ...v, ddPremiums: 100_000_000n }, 200n)).toBe(false); // exactly 10 %: not above
    expect(drawdownBreached({ ...v, globalHaltedUntil: 1_000n }, 200n)).toBe(false);
  });
});

describe('shipped schedule files', () => {
  it('every config/*.json parses; recoverable-first.json is the FINDINGS_v2 preset unchanged', async () => {
    const { readdirSync } = await import('node:fs');
    const { readSchedule } = await import('../src/config.js');
    const dir = new URL('../config/', import.meta.url).pathname;
    const files = readdirSync(dir).filter((f) => f.endsWith('.json') && !f.startsWith('factory.'));
    expect(files.sort()).toEqual(['balanced.json', 'devnet-live.json', 'localnet-demo.json', 'mainnet-canary.json', 'recoverable-first.json', 'traction.json']);
    for (const f of files) expect(() => factoryOptions(readSchedule(dir + f)), f).not.toThrow();
    const rf = factoryOptions(readSchedule(dir + 'recoverable-first.json'));
    expect(rf.preset.products).toEqual(PRESETS['recoverable-first'].products);
    expect(rf.dryPowder).toEqual({ enabled: false, usd: 2_400, perRungUsd: 1_200 });
    const demo = factoryOptions(readSchedule(dir + 'localnet-demo.json'));
    expect(demo.preset.products.every((p) => p.window === 'rolling' && (p.durationS ?? 0) >= 3_600)).toBe(true);
    // the mainnet canary (docs/MAINNET.md "Canary"): $50 seeds, both directions on BTC and SOL, rungs of
    // 2 h created only while >= 1 h 5 min remain (create_rung needs >= min_rung_duration_s = 1 h)
    const canary = factoryOptions(readSchedule(dir + 'mainnet-canary.json'));
    expect(canary.preset.products.map((p) => `${p.asset}-${p.direction}`).sort()).toEqual(['BTC-down', 'BTC-up', 'SOL-down', 'SOL-up']);
    expect(canary.preset.products.every((p) => p.window === 'rolling' && p.durationS === 7_200 && p.seedUsd === 50 && p.claimCapUsd <= 10)).toBe(true);
    expect(canary.minRemainingS).toBeGreaterThan(3_600n);
    expect(canary.dryPowder.enabled).toBe(false);
    // two rungs per asset share one fixing per window: BTC and SOL ends are aligned
    const now = 1_796_000_000n; // 2026-11-30, a Monday
    const slots = desiredSlots(canary.preset, now - (now % 7_200n) + 60n, canary.minRemainingS);
    expect(slots).toHaveLength(4);
    expect(new Set(slots.map((s) => s.window.endTs)).size).toBe(1);
  });
});
