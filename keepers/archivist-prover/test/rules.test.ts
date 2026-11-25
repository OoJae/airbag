// The pure rules the keeper mirrors from the programs: touch (is_through, rung
// window, arming, the per-rung rule-(a) budget, rule-(b) pairs) and the fixing
// (earliest valid print, challenges, settle/fallback readiness).
import { type Address, address } from '@solana/kit';
import { FEED_IDS, type rungs as rungsGen } from '@airbag/sdk';
import { describe, expect, it } from 'vitest';

import { bestForSlot, challengeFor, checkpointTime, fallbackReady, fixingPolicy, freshRecordAllowed, settleReady, validForSlot } from '../src/archivist/fixing.js';
import { type ClaimRef, type TouchTerms, cmpE8, isThrough, planProofs, touchesSingle, unplanned } from '../src/archivist/touch.js';
import type { Print } from '../src/kit/prints.js';
import { CK_EMPTY, CK_RECORDED } from '../src/kit/state.js';
import { POLICY_DEFAULT, USD } from './support/world.js';

const T = 1_795_134_600n;
const B = 6_200_000_000_000n; // 62,000.00000000
const terms = (o: Partial<TouchTerms> = {}): TouchTerms => ({
  direction: 0,
  barrierE8: B,
  endTs: T,
  deadline: T + 3_600n,
  armDelayS: 30n,
  maxConfBpsSingle: 25n,
  maxConfBpsPair: 200n,
  pairMinSepS: 1n,
  pairMaxSepS: 10n,
  maxFutureSkewS: 10n,
  confKNum: 0n,
  confKDen: 1n,
  sizeThreshold: 1_000n * USD,
  ...o,
});

let n = 0;
function print(publishTime: bigint, price: bigint, o: Partial<Print> = {}): Print {
  return {
    asset: 'BTC',
    feedId: FEED_IDS.BTC,
    price,
    conf: price / 10_000n, // 1 bp
    exponent: -8,
    publishTime,
    prevPublishTime: publishTime - 1n,
    emaPrice: price,
    emaConf: 0n,
    sources: ['ledger'],
    signed: { vaa: new Uint8Array([n++]), message: new Uint8Array(85), proof: [], parsed: {} as never },
    firstSeenMs: 0,
    ...o,
  };
}
const claim = (i: number, t0: bigint, cover = 100n * USD): ClaimRef => ({
  address: `Claim${String(i).padStart(39, '1')}` as Address,
  claim: { owner: address('So11111111111111111111111111111111111111112'), rung: address('So11111111111111111111111111111111111111112'), cover, t0, status: 0 },
});

describe('touch rules (pyth.rs is_through / rung_window; claim.rs single_rule_budget)', () => {
  it('compares exactly across exponents, equality counts, conf_k widens the touch', () => {
    expect(cmpE8(6_200_000_000_000n, -8, B)).toBe(0);
    expect(cmpE8(62_000_000_000n, -6, B)).toBe(0);
    expect(cmpE8(61_999_999_999n, -6, B)).toBe(-1);
    expect(isThrough(print(T, B), terms())).toBe(true);
    expect(isThrough(print(T, B + 1n), terms())).toBe(false);
    expect(isThrough({ price: B + 1_000n, conf: 1_000n, exponent: -8 }, terms({ confKNum: 1n, confKDen: 1n }))).toBe(false); // down: price + k·conf must be ≤ B
    expect(isThrough({ price: B - 1_000n, conf: 1_000n, exponent: -8 }, terms({ confKNum: 1n, confKDen: 1n }))).toBe(true);
    expect(isThrough({ price: B, conf: 0n, exponent: -8 }, terms({ direction: 1 }))).toBe(true);
    expect(isThrough({ price: B - 1n, conf: 0n, exponent: -8 }, terms({ direction: 1 }))).toBe(false);
  });

  it('respects the window: publish ≤ T, ≤ now + skew, now ≤ deadline; conf ≤ 25 bps for rule (a)', () => {
    const p = print(T - 5n, B - 1n);
    expect(touchesSingle(p, terms(), T)).toBe(true);
    expect(touchesSingle(print(T + 1n, B - 1n), terms(), T + 2n)).toBe(false);
    expect(touchesSingle(p, terms(), T + 3_601n)).toBe(false);
    expect(touchesSingle(print(T - 5n, B - 1n), terms(), T - 16n)).toBe(false); // 11 s in the future
    expect(touchesSingle(print(T - 5n, B - 1n, { conf: B / 300n }), terms(), T)).toBe(false); // 33 bps
  });

  it('pays armed claims oldest first within the rung budget; the rest go to a rule-(b) pair', () => {
    const tp = T - 600n;
    const claims = [claim(1, tp - 31n), claim(2, tp - 100n), claim(3, tp - 20n), claim(4, tp - 50n, 900n * USD)];
    // threshold $1,000 and $50 already paid by rule (a): claim 2 ($100) and claim 1 ($100) fit, claim 4 ($900) does not
    const single = print(tp, B - 10_000_000n);
    let plans = planProofs([single], claims, terms(), 50n * USD, T);
    expect(plans).toHaveLength(1);
    expect(plans[0]).toMatchObject({ rule: 0, cover: 200n * USD });
    expect(plans[0].claims.map((c) => c.address)).toEqual([claims[1].address, claims[0].address]);
    expect(unplanned(claims, plans).map((c) => c.address)).toEqual([claims[2].address, claims[3].address]);
    // a wide pair 4 s apart reaches claim 4 (armed) but still not claim 3 (armed 10 s after the pair)
    const wideA = print(tp + 2n, B - 1n, { conf: B / 100n });
    const wideB = print(tp + 6n, B - 2n, { conf: B / 100n });
    plans = planProofs([single, wideA, wideB], claims, terms(), 50n * USD, T);
    expect(plans.map((p) => [p.rule, p.claims.map((c) => c.address)])).toEqual([
      [0, [claims[1].address, claims[0].address]],
      [1, [claims[3].address]],
    ]);
    // a later single arms claim 3 (fits the budget now that claim 4 went elsewhere? no: 50+200+100 ≤ 1000 → yes)
    const later = print(tp + 20n, B - 5n);
    plans = planProofs([single, later], claims, terms(), 50n * USD, T);
    expect(plans.map((p) => [p.rule, p.claims.length])).toEqual([
      [0, 2],
      [0, 1],
    ]);
  });

  it('ignores prints it cannot put on-chain and claims that are not open', () => {
    const tp = T - 600n;
    const c = [claim(1, tp - 60n)];
    expect(planProofs([print(tp, B - 1n, { signed: undefined })], c, terms(), 0n, T)).toEqual([]);
    expect(planProofs([print(tp, B - 1n, { signed: undefined, onchain: { address: c[0].address, receiver: c[0].address, postedSlot: 1n, citable: true } })], c, terms(), 0n, T)).toHaveLength(1);
    expect(planProofs([print(tp, B - 1n)], [{ ...c[0], claim: { ...c[0].claim, status: 1 } }], terms(), 0n, T)).toEqual([]);
  });
});

describe('fixing rules (fixing.rs, pyth.rs check_checkpoint_at_or_after / supersedes / equivocates)', () => {
  const p = fixingPolicy(POLICY_DEFAULT);
  const rec = (o: Partial<rungsGen.CheckpointRecord>): rungsGen.CheckpointRecord => ({
    status: CK_RECORDED,
    publishTime: T + 4n,
    prevPublishTime: T + 3n,
    price: B,
    conf: 1n,
    exponent: -8,
    postedSlot: 1n,
    valueE18: 0n,
    source: address('So11111111111111111111111111111111111111112'),
    recordedAt: T + 20n,
    ...o,
  });

  it('takes the earliest valid print in [t_k, t_k + 10 s]', () => {
    const tk = checkpointTime(T, p, 2);
    expect(tk).toBe(T + 30n);
    const prints = [print(tk - 1n, B), print(tk + 3n, B, { conf: B / 50n }), print(tk + 4n, B, { prevPublishTime: tk + 4n }), print(tk + 6n, B), print(tk + 11n, B)];
    expect(bestForSlot(prints, tk, p.maxLagS, p.maxConfBps)?.publishTime).toBe(tk + 6n);
    expect(validForSlot(print(tk, B), tk, 10n, 100n)).toBe(true);
    expect(validForSlot(print(tk, -1n), tk, 10n, 100n)).toBe(false);
  });

  it('challenges a later record with an earlier print, voids on a same-second different message', () => {
    const r = rec({});
    expect(challengeFor(r, print(T + 2n, B), [])?.kind).toBe('replace');
    expect(challengeFor(r, print(T + 4n, B, { prevPublishTime: T + 3n, conf: 1n }), [])).toBeUndefined();
    expect(challengeFor(r, print(T + 4n, B + 1n, { prevPublishTime: T + 3n, conf: 1n }), [])?.kind).toBe('void');
    expect(challengeFor(r, undefined, [print(T + 4n, B, { prevPublishTime: T + 2n, conf: 1n })])?.kind).toBe('void');
    expect(challengeFor({ ...r, status: CK_EMPTY }, print(T, B), [])).toBeUndefined();
  });

  it('settles when all five are final; the fallback waits 72 h and for pending windows', () => {
    const f = { endTs: T, checkpoints: [0, 1, 2, 3, 4, 5].map((k) => (k < 5 ? rec({ recordedAt: T + BigInt(15 * k) + 2n }) : rec({ status: CK_EMPTY }))) } as unknown as rungsGen.Fixing;
    expect(settleReady(f, T + 662n, 0n, p)).toBe(true);
    expect(settleReady(f, T + 661n, 0n, p)).toBe(false);
    expect(settleReady(f, T + 662n, T + 300n, p)).toBe(false); // an outage ended later: windows restart
    const three = { ...f, checkpoints: f.checkpoints.map((c, k) => (k < 3 ? c : rec({ status: CK_EMPTY }))) } as rungsGen.Fixing;
    expect(settleReady(three, T + 10_000n, 0n, p)).toBe(false);
    expect(fallbackReady(three, T + 72n * 3600n - 1n, 0n, p)).toBe(false);
    expect(fallbackReady(three, T + 72n * 3600n, 0n, p)).toBe(true);
    const pending = { ...three, checkpoints: three.checkpoints.map((c, k) => (k === 0 ? rec({ recordedAt: T + 72n * 3600n - 5n }) : c)) } as rungsGen.Fixing;
    expect(fallbackReady(pending, T + 72n * 3600n, 0n, p)).toBe(false);
  });

  it('takes first records of regular slots only before T + 72 h, the fallback slot only after', () => {
    expect(freshRecordAllowed(0, T - 1n, T, p)).toBe(false);
    expect(freshRecordAllowed(0, T, T, p)).toBe(true);
    expect(freshRecordAllowed(4, T + 59n, T, p)).toBe(false);
    expect(freshRecordAllowed(1, T + 72n * 3600n, T, p)).toBe(false);
    expect(freshRecordAllowed(5, T + 72n * 3600n - 1n, T, p)).toBe(false);
    expect(freshRecordAllowed(5, T + 72n * 3600n, T, p)).toBe(true);
  });
});
