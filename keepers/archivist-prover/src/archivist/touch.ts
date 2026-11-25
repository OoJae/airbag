/**
 * Touch detection and proof planning (pure; mirrors the program exactly).
 *
 * Program rules (crates/airbag_guard/src/pyth.rs `check_touch_single`,
 * `check_touch_pair`, `is_through`, `rung_window`; claim.rs `single_rule_budget`;
 * programs/airbag_claims/src/logic.rs `claim_payable`):
 * - a Full print of the rung's frozen feed with publish_time ≤ T and ≤ now + skew,
 *   submitted while now ≤ T + grace + extension;
 * - at or through the barrier: Down `price + k·conf ≤ B`, Up `price − k·conf ≥ H`
 *   (k = conf_k_num/conf_k_den of the rung's terms; equality counts);
 * - rule (a): one print, conf ≤ max_conf_bps_single (25 bps);
 *   rule (b): two distinct prints both through, each conf ≤ max_conf_bps_pair (2 %),
 *   publish times pair_min_sep..pair_max_sep (1–10 s) apart;
 * - a claim pays only if Open and armed (t0 + arm_delay ≤ the earliest print used);
 * - rule (a) pays a rung at most `size_threshold` in total over its life
 *   (`RungEscrow.single_rule_paid`); the rest waits for rule (b) or (c).
 * The batch is skipped-not-failed for ineligible claims, so planning only decides
 * which claims to list and which rule to use.
 */
import type { Address } from '@solana/kit';
import type { claims as claimsGen, rungs as rungsGen } from '@airbag/sdk';

import type { Print } from '../kit/prints.js';
import { CLAIM_OPEN, proofDeadline } from '../kit/state.js';

export interface TouchTerms {
  direction: number;
  barrierE8: bigint;
  endTs: bigint;
  deadline: bigint;
  armDelayS: bigint;
  maxConfBpsSingle: bigint;
  maxConfBpsPair: bigint;
  pairMinSepS: bigint;
  pairMaxSepS: bigint;
  maxFutureSkewS: bigint;
  confKNum: bigint;
  confKDen: bigint;
  sizeThreshold: bigint;
}

export function termsOf(r: rungsGen.Rung, config: rungsGen.Config): TouchTerms {
  const t = r.terms;
  return {
    direction: r.direction,
    barrierE8: r.barrierE8,
    endTs: r.endTs,
    deadline: proofDeadline(r, config),
    armDelayS: t.armDelayS,
    maxConfBpsSingle: t.maxConfBpsSingle,
    maxConfBpsPair: t.maxConfBpsPair,
    pairMinSepS: t.pairMinSepS,
    pairMaxSepS: t.pairMaxSepS,
    maxFutureSkewS: t.maxFutureSkewS,
    confKNum: t.confKNum,
    confKDen: t.confKDen,
    sizeThreshold: t.sizeThreshold,
  };
}

const pow10 = (e: number) => 10n ** BigInt(e);

/** `value·10^exponent` vs `barrier_e8·10^-8`, both pre-multiplied by the same `den` (pyth.rs `cmp_e8`). */
export function cmpE8(valueTimesDen: bigint, exponent: number, barrierTimesDen: bigint): -1 | 0 | 1 {
  const shift = exponent + 8;
  const [l, r] = shift >= 0 ? [valueTimesDen * pow10(shift), barrierTimesDen] : [valueTimesDen, barrierTimesDen * pow10(-shift)];
  return l < r ? -1 : l > r ? 1 : 0;
}

/** At or through the barrier (pyth.rs `is_through`). */
export function isThrough(p: Pick<Print, 'price' | 'conf' | 'exponent'>, t: Pick<TouchTerms, 'direction' | 'barrierE8' | 'confKNum' | 'confKDen'>): boolean {
  const den = t.confKDen > 0n ? t.confKDen : 1n;
  const adj = t.confKNum * p.conf;
  const base = p.price * den;
  const b = t.barrierE8 * den;
  return t.direction === 0 ? cmpE8(base + adj, p.exponent, b) <= 0 : cmpE8(base - adj, p.exponent, b) >= 0;
}

export function confOk(p: Pick<Print, 'price' | 'conf'>, maxBps: bigint): boolean {
  return p.price > 0n && p.conf * 10_000n <= maxBps * p.price;
}

/** The rung-level window (pyth.rs `rung_window`) at the time the proof will execute. */
export function inRungWindow(p: Pick<Print, 'publishTime'>, t: TouchTerms, now: bigint): boolean {
  return p.publishTime <= t.endTs && now <= t.deadline && p.publishTime <= now + t.maxFutureSkewS;
}

export function touchesSingle(p: Print, t: TouchTerms, now: bigint): boolean {
  return inRungWindow(p, t, now) && confOk(p, t.maxConfBpsSingle) && isThrough(p, t);
}

export function touchesPairLeg(p: Print, t: TouchTerms, now: bigint): boolean {
  return inRungWindow(p, t, now) && confOk(p, t.maxConfBpsPair) && isThrough(p, t);
}

export interface ClaimRef {
  address: Address;
  claim: Pick<claimsGen.Claim, 'owner' | 'rung' | 'cover' | 't0' | 'status'>;
}

export interface ProofPlan {
  rule: 0 | 1;
  /** Rule (a): the print; rule (b): the earlier print. */
  a: Print;
  b?: Print;
  /** Claims to list, in the order the program will pay them. */
  claims: ClaimRef[];
  cover: bigint;
}

/** Oldest claims first (they were armed first), ties by address. */
export function byAge(a: ClaimRef, b: ClaimRef): number {
  if (a.claim.t0 !== b.claim.t0) return a.claim.t0 < b.claim.t0 ? -1 : 1;
  return a.address < b.address ? -1 : 1;
}

/**
 * Plans the proofs for one rung from the prints the keeper holds.
 *
 * Rule (a) with the EARLIEST touching print (it arms the most claims) for as many
 * claims as the rung's remaining rule-(a) budget allows; rule (b) with the earliest
 * valid pair for the claims beyond it (or for claims only a wide pair can reach).
 * Prints must be usable on-chain: a signed payload to post, or a citable account.
 */
export function planProofs(
  prints: Print[],
  claims: ClaimRef[],
  t: TouchTerms,
  singleRulePaid: bigint,
  now: bigint,
  usable: (p: Print) => boolean = (p) => Boolean(p.signed || p.onchain?.citable),
): ProofPlan[] {
  const open = claims.filter((c) => c.claim.status === CLAIM_OPEN).sort(byAge);
  if (!open.length) return [];
  const sorted = [...prints].filter(usable).sort((x, y) => (x.publishTime < y.publishTime ? -1 : x.publishTime > y.publishTime ? 1 : 0));
  const plans: ProofPlan[] = [];
  const armed = (c: ClaimRef, earliest: bigint) => c.claim.t0 + t.armDelayS <= earliest;
  const done = new Set<string>();

  // rule (a): walk singles from the earliest; each pays the claims armed by then within the budget
  let budget = singleRulePaid;
  for (const p of sorted) {
    if (!touchesSingle(p, t, now)) continue;
    const pay: ClaimRef[] = [];
    let cover = 0n;
    for (const c of open) {
      if (done.has(c.address) || !armed(c, p.publishTime)) continue;
      if (budget + c.claim.cover > t.sizeThreshold) continue;
      budget += c.claim.cover;
      cover += c.claim.cover;
      pay.push(c);
      done.add(c.address);
    }
    if (pay.length) plans.push({ rule: 0, a: p, claims: pay, cover });
  }

  // rule (b): the rest (over the budget, or touched only by wider prints)
  const rest = open.filter((c) => !done.has(c.address));
  if (rest.length) {
    const legs = sorted.filter((p) => touchesPairLeg(p, t, now));
    for (let i = 0; i < legs.length; i++) {
      for (let j = i + 1; j < legs.length; j++) {
        const sep = legs[j].publishTime - legs[i].publishTime;
        if (sep < t.pairMinSepS || sep === 0n) continue;
        if (sep > t.pairMaxSepS) break;
        const pay = rest.filter((c) => !done.has(c.address) && armed(c, legs[i].publishTime));
        if (!pay.length) continue;
        for (const c of pay) done.add(c.address);
        plans.push({ rule: 1, a: legs[i], b: legs[j], claims: pay, cover: pay.reduce((s, c) => s + c.claim.cover, 0n) });
        break;
      }
    }
  }
  return plans;
}

/** Claims of the rung still unpaid after the plans (they need a later print, rule (b) or (c)). */
export function unplanned(claims: ClaimRef[], plans: ProofPlan[]): ClaimRef[] {
  const planned = new Set(plans.flatMap((p) => p.claims.map((c) => c.address)));
  return claims.filter((c) => c.claim.status === CLAIM_OPEN && !planned.has(c.address));
}
