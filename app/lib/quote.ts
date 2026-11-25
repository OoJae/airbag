/**
 * Turns a rung, a spot price and a cover size into everything a level row or ticket shows.
 * Display-only twin of the program's pricing; the signed transaction carries `max_premium`, and
 * the program computes the binding premium from the executed swap (ARCHITECTURE.md §4.2).
 */
import { POLICY } from "./constants";
import {
  SECONDS_PER_YEAR,
  avgImpact,
  claimPremium,
  closeBeyondProb,
  maxFillUsd,
  reflectionApprox,
  sellBackUsd,
  touchProb,
} from "./pricing";
import type { LevelQuote, Rung, SaleState } from "./data/types";

export function quoteLevel(rung: Rung, spot: number, cover: number, now: number): LevelQuote {
  const secondsLeft = rung.endsAt - now;
  const tauYears = Math.max(secondsLeft, 0) / SECONDS_PER_YEAR;
  const inputs = { spot, barrier: rung.barrier, sigma: rung.sigma, tauYears, direction: rung.direction };
  const dStar = closeBeyondProb(inputs);
  const poolPrice = Math.min(0.9999, Math.max(0.0001, dStar * rung.poolSkew));
  const touched = rung.direction === "down" ? spot <= rung.barrier : spot >= rung.barrier;
  const capByDepth = maxFillUsd(rung.seedUsd, poolPrice);
  const maxFill = Math.min(POLICY.perClaimCapUsd, capByDepth);
  const impact = avgImpact(cover, rung.seedUsd, poolPrice);
  const premium = claimPremium({
    cover,
    poolPrice,
    impact,
    dStar,
    pathMultiplier: rung.pathMultiplier,
    eventAddOn: rung.eventAddOn,
  });

  let saleState: SaleState = "open";
  if (secondsLeft <= 0) saleState = "ended";
  else if (touched) saleState = "touched";
  else if (secondsLeft < Math.max(POLICY.salesGate.minSecondsLeft, POLICY.salesGate.finalLockSeconds))
    saleState = "final-lock";
  else if (dStar < POLICY.salesGate.minDStar) saleState = "gate-low";
  else if (dStar > POLICY.salesGate.maxDStar) saleState = "gate-high";
  else if (!rung.seeded) saleState = "not-seeded";

  return {
    rung,
    spot,
    distance: rung.barrier / spot - 1,
    dStar,
    poolPrice,
    marketOdds: touched ? 1 : reflectionApprox(poolPrice),
    historicalOdds: touched ? 1 : Math.min(0.99, 2 * dStar * Math.max(1, rung.pathMultiplier)),
    modelTouch: touchProb(inputs),
    cover,
    premium,
    maxFillUsd: maxFill,
    fillable: saleState === "open" && cover >= POLICY.minFillUsd && cover <= maxFill + 1e-9,
    sellBackUsd: sellBackUsd(cover, poolPrice, impact),
    saleState,
    secondsLeft,
  };
}

/** short = badge, brief = one row-width phrase, long = full explanation. */
export function saleStateText(q: LevelQuote): { short: string; brief: string; long: string } {
  switch (q.saleState) {
    case "open":
      return q.fillable
        ? { short: "Open", brief: "Selling now", long: "Selling now." }
        : {
            short: "Too deep",
            brief: `Max $${Math.floor(q.maxFillUsd)} at ≤10% impact`,
            long: `This pool can fill about $${Math.floor(q.maxFillUsd)} within the 10% price-impact rule.`,
          };
    case "gate-low":
      return {
        short: "Not sold",
        brief: "Odds under the 1% gate",
        long: "Odds below the 1% sales gate. Calibration is weakest out here, so it is not sold.",
      };
    case "gate-high":
      return {
        short: "Too close",
        brief: "Odds over the 35% gate",
        long: "Odds above the 35% sales gate. Sales resume if the price moves away.",
      };
    case "not-seeded":
      return { short: "Queued", brief: "Opens at the next tier", long: q.rung.queuedNote ?? "Not seeded at launch." };
    case "warming-up": {
      const w = q.rung.live?.warmup;
      const s = w ? Math.max(1, Math.ceil(w.slotsLeft * 0.4)) : null;
      return {
        short: "Warming up",
        brief: s ? `Opens in about ${s} s` : "Opens shortly",
        long: "This level was just listed. Its lookup table becomes usable once the network has rooted it, about 32 slots (≈ 13 s) after it was made; until then a buy would be dropped without an error even though its simulation passes. This clears by itself.",
      };
    }
    case "final-lock":
      return { short: "Locked", brief: "Sales closed", long: "Sales stop 10 minutes before the window ends." };
    case "touched":
      return {
        short: "Touched",
        brief: "Level reached",
        long: "A print has reached this level. Open claims pay once the proof lands.",
      };
    case "ended":
      return { short: "Ended", brief: "Window ended", long: "The window has ended." };
  }
}
