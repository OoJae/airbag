/**
 * Re-anchoring plans (pure).
 *
 * `reanchor` (programs/airbag_vault/src/instructions/liquidity.rs) is a fee-free
 * YES↔NO swap from the vault's own inventory (residuals and excess pulled by
 * `claim_residuals`: the synthetic mint), accepted when the pool's score
 * z = (no − yes)/L_eff lands inside the band no farther from the anchor than it
 * started, or is a same-side step that ends strictly closer
 * (airbag_guard::pricing::check_reanchor). The keeper:
 *  - acts when |z_pool − z_anchor| exceeds `innerBand`·max_dz (opportunistic) and
 *    always beyond `outerBand`·max_dz (sales are blocked there by the stale-pool guard);
 *  - aims `aimFrac` of the way to the anchor, never past it, so a second's anchor
 *    drift at execution cannot turn the step into a rejected crossing;
 *  - holds back `holdBack` of its inventory on ordinary drifts so a crashed rung can
 *    always be re-priced first (FINDINGS_v2 §1.4: if outsiders re-price a crashed
 *    pool first they take ≈ the whole seed), and spends all of it on a crash;
 *  - sizes with the bit-exact replica and checks the result with the program's rule.
 */
import { type AirbagEngine, type Fx, type SwapGuards, SwapDirection, fxFromNumber, fxToNumber } from '@airbag/sdk';

export interface ReanchorPolicy {
  innerBand: number;
  outerBand: number;
  aimFrac: number;
  holdBack: number;
  /** |Δz| in units of max_dz from which a rung counts as crashed. */
  crashBands: number;
  slippageBps: number;
  /**
   * Smallest z move worth a transaction, in units of max_dz. An inventory-limited
   * rung otherwise re-anchors every tick with ever smaller amounts (holdBack leaves a
   * quarter each time): seen on localnet as 1,611 → 402 → 101 → 25 → 6 → 2 base-unit
   * swaps at ~0.9M CU each, every minute (docs/QA-p1.md §6.4).
   */
  minStepFrac?: number;
  /**
   * Shortest gap, in seconds, between two `claim_residuals` on one rung that is short of
   * inventory. Residuals accrue with the pool's liquidity decay, so on a long-dated rung a
   * minute's worth rarely funds a step: claiming every tick spent a rung's whole transaction
   * budget on claims (devnet, 7 Dec 2026: 58 claims in 2 h on one year-end rung, one
   * re-anchor, sales blocked). After a claim the step is planned again on the new balances.
   */
  residualsEveryS?: number;
  /**
   * Event-aware re-anchoring around the scheduled prints in the tables (FOMC, CPI):
   * opportunistic steps (urgency 1) wait during the `eventHoldS` before the sales lock,
   * so the per-rung budget is intact when the print lands; during the `eventAfterS` after
   * the lock the rung's steps are budgeted as crashed (`crashMult`, no opportunistic
   * spacing), so the vault re-prices its own pools before an outsider does.
   */
  eventHoldS?: number;
  eventAfterS?: number;
}

export const DEFAULT_REANCHOR: ReanchorPolicy = { innerBand: 0.5, outerBand: 1.0, aimFrac: 0.9, holdBack: 0.25, crashBands: 3, slippageBps: 30, minStepFrac: 0.02, residualsEveryS: 600, eventHoldS: 900, eventAfterS: 900 };

/** airbag_guard::pricing::check_reanchor on I80F48 bits. */
export function reanchorAccepted(zBefore: Fx, zAfter: Fx, anchorZ: Fx, maxDz: Fx): boolean {
  const before = zBefore - anchorZ;
  const after = zAfter - anchorZ;
  const abs = (x: bigint) => (x < 0n ? -x : x);
  const inside = abs(after) <= maxDz && abs(after) <= abs(before);
  const sameSide = after === 0n || after > 0n === before > 0n;
  const partial = sameSide && abs(after) < abs(before);
  return inside || partial;
}

export interface ReanchorInput {
  engine: AirbagEngine;
  market: Uint8Array;
  guards?: SwapGuards;
  now: bigint;
  anchorZ: Fx;
  maxDzE4: number;
  inventory: { yes: bigint; no: bigint };
  policy: ReanchorPolicy;
}

export interface ReanchorPlan {
  /** 0 nothing to do, 1 opportunistic, 2 out of band (sales blocked), 3 crashed. */
  urgency: 0 | 1 | 2 | 3;
  dz: number;
  zBefore: Fx;
  direction?: typeof SwapDirection.YesToNo | typeof SwapDirection.NoToYes;
  amountIn: bigint;
  expectedOut: bigint;
  minOutput: bigint;
  zAfter?: Fx;
  /** Inventory the full move would need (for claim_residuals / dry powder). */
  shortfall: boolean;
  reason?: string;
}

export function planReanchor(i: ReanchorInput): ReanchorPlan {
  const maxDz = Number(i.maxDzE4) / 10_000;
  const zBefore = i.engine.poolState(i.market).poolZ;
  const dzBits = zBefore - i.anchorZ;
  const dz = fxToNumber(dzBits);
  const bands = Math.abs(dz) / maxDz;
  const urgency: ReanchorPlan['urgency'] = bands >= i.policy.crashBands ? 3 : bands > i.policy.outerBand ? 2 : bands > i.policy.innerBand ? 1 : 0;
  const none = { urgency, dz, zBefore, amountIn: 0n, expectedOut: 0n, minOutput: 0n, shortfall: false };
  if (urgency === 0) return none;
  // pool above the anchor (YES too dear): sell YES for NO; below: sell NO for YES
  const direction = dzBits > 0n ? SwapDirection.YesToNo : SwapDirection.NoToYes;
  const have = direction === SwapDirection.YesToNo ? i.inventory.yes : i.inventory.no;
  const usable = urgency === 3 ? have : (have * BigInt(Math.round((1 - i.policy.holdBack) * 10_000))) / 10_000n;
  if (usable === 0n) return { ...none, direction, shortfall: true, reason: 'no inventory on that side' };
  const zAim = zBefore + ((i.anchorZ - zBefore) * BigInt(Math.round(i.policy.aimFrac * 10_000))) / 10_000n;
  const target = i.engine.normal('cdfLut', zAim);
  const unlimited = i.engine.reanchorExact(i.market, i.now, target, i.guards);
  let r = i.engine.reanchorExact(i.market, i.now, target, i.guards, usable);
  const shortfall = unlimited.amountIn > usable;
  if (r.direction === undefined || r.amountIn === 0n) return { ...none, direction, shortfall, reason: 'already at the target' };
  if (r.direction !== direction) return { ...none, direction, shortfall, reason: 'replica disagrees on the direction' };
  // check with the program's acceptance rule; halve until it accepts (rounding at the band edge)
  const maxDzBits = fxFromNumber(maxDz);
  let amount = r.amountIn;
  for (let n = 0; n < 40 && amount > 0n; n++) {
    const s = i.engine.swap(i.market, i.now, direction, amount, 0n, i.guards);
    const zAfter = i.engine.poolState(s.market).poolZ;
    if (reanchorAccepted(zBefore, zAfter, i.anchorZ, maxDzBits)) {
      if (Math.abs(fxToNumber(zAfter - zBefore)) < (i.policy.minStepFrac ?? DEFAULT_REANCHOR.minStepFrac!) * maxDz) {
        return { ...none, direction, shortfall: true, reason: 'step below the dust floor (inventory-limited)' };
      }
      const out = s.swap.userReceives;
      return { urgency, dz, zBefore, direction, amountIn: amount, expectedOut: out, minOutput: (out * BigInt(10_000 - i.policy.slippageBps)) / 10_000n, zAfter, shortfall };
    }
    amount /= 2n;
    r = { ...r, amountIn: amount };
  }
  return { ...none, direction, shortfall, reason: 'no accepted step found' };
}
