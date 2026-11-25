/**
 * Breaker conditions (pure), mirroring `trip_breaker`
 * (programs/airbag_vault/src/instructions/breakers.rs). A breaker stops new sales
 * only; anyone may trip it with on-chain proof, so the factory checks the exact
 * condition first and never sends a trip the program would refuse.
 *  - kind 0: the pm-AMM ProgramData slot differs from the config pin;
 *    `clear_pm_amm_halt` once it matches again (P1-L2);
 *  - kind 1: |ln(S₂/S₁)| / (σ̂·√(Δt/yr)) > sigma_breaker_e2/100 (4σ) between the crossing
 *    prints of two sampler-grid points exactly `breaker_grid_lag` apart, the later
 *    grid point ≤ vol_max_age_s old (O10);
 *  - kind 2: two prints ≥ conf_breaker_span_s apart (≤ breaker_window_max_s), both
 *    conf > conf_breaker_bps with a positive price, the later one fresh;
 *  - kind 3: 24 h underwriting loss (paid − premiums) > drawdown_bps of the window's start NAV.
 */
import type { AirbagEngine, rungs as rungsGen, vault as vaultGen } from '@airbag/sdk';
import { fxToNumber } from '@airbag/sdk';

import type { Print, PrintBook } from '@airbag/archivist-prover/kit';

/** UpgradeableLoaderState::ProgramData: u32 tag 3, u64 slot (airbag_guard::program_data::parse_header). */
export function programDataSlot(data: Uint8Array): bigint | undefined {
  if (data.length < 12) return undefined;
  const v = new DataView(data.buffer, data.byteOffset, data.byteLength);
  if (v.getUint32(0, true) !== 3) return undefined;
  return v.getBigUint64(4, true);
}

export function pmAmmBreaker(liveSlot: bigint | undefined, pinSlot: bigint, halted: boolean): 'trip' | 'clear' | undefined {
  if (liveSlot === undefined) return undefined;
  if (liveSlot !== pinSlot && !halted) return 'trip';
  if (liveSlot === pinSlot && halted) return 'clear';
  return undefined;
}

/** `breaker_grid_lag`: the grid multiple nearest below the middle of the window (300 s by default). */
export function breakerGridLag(p: Pick<rungsGen.PolicyParams, 'volMinIntervalS' | 'breakerWindowMinS' | 'breakerWindowMaxS'>): bigint {
  if (p.volMinIntervalS <= 0n) return 0n;
  const mid = (p.breakerWindowMinS + p.breakerWindowMaxS) / 2n;
  return (mid / p.volMinIntervalS) * p.volMinIntervalS;
}

export function confWide(p: Pick<Print, 'price' | 'conf'>, maxBps: bigint): boolean {
  return p.price > 0n && p.conf * 10_000n > maxBps * p.price;
}

/** A kind-2 pair from the book: the latest fresh wide print and an earlier wide print ≥ span before it. */
export function confBreakerPair(book: PrintBook, asset: Print['asset'], now: bigint, p: rungsGen.PolicyParams): { earlier: Print; later: Print } | undefined {
  const recent = book.range(asset, now - p.breakerWindowMaxS - p.volMaxAgeS, now + p.maxFutureSkewS).filter((x) => confWide(x, p.confBreakerBps));
  for (let j = recent.length - 1; j >= 0; j--) {
    const later = recent[j];
    if (later.publishTime < now - p.volMaxAgeS) break;
    for (let i = 0; i < j; i++) {
      const a = recent[i];
      const dt = later.publishTime - a.publishTime;
      if (a.exponent === later.exponent && dt >= p.confBreakerSpanS && dt <= p.breakerWindowMaxS) return { earlier: a, later };
    }
  }
  return undefined;
}

/** A kind-1 pair: crossing prints of grid points g − lag and g (the latest crossed grid point ≤ vol_max_age_s old). */
export function sigmaBreakerPair(
  engine: AirbagEngine,
  book: PrintBook,
  asset: Print['asset'],
  now: bigint,
  p: rungsGen.PolicyParams,
  vol: Pick<rungsGen.VolState, 'varBits'>,
): { earlier: Print; later: Print; sigmas: number } | undefined {
  const lag = breakerGridLag(p);
  if (lag <= 0n || vol.varBits <= 0n) return undefined;
  const iv = p.volMinIntervalS;
  for (let g = (now / iv) * iv; g >= now - p.volMaxAgeS; g -= iv) {
    const later = book.crossing(asset, g);
    const earlier = book.crossing(asset, g - lag);
    if (!later || !earlier || later.publishTime - g > p.checkpointMaxLagS || earlier.publishTime - (g - lag) > p.checkpointMaxLagS) continue;
    if (later.exponent !== earlier.exponent) continue;
    const dt = later.publishTime - earlier.publishTime;
    if (dt < p.breakerWindowMinS || dt > p.breakerWindowMaxS) continue;
    const z = fxToNumber(engine.returnSigmas(earlier.price, later.price, dt, vol.varBits));
    if (z > Number(p.sigmaBreakerE2) / 100) return { earlier, later, sigmas: z };
  }
  return undefined;
}

/** `DrawdownWindow::breached` (airbag_guard::caps). */
export function drawdownBreached(v: vaultGen.Vault, now: bigint): boolean {
  if (v.ddStart === 0n) return false;
  const loss = v.ddPaid > v.ddPremiums ? v.ddPaid - v.ddPremiums : 0n;
  // the program checks only `breached` (the window rolls on pay/lock); do not re-trip during a halt
  return loss > (v.ddStartNav * v.params.drawdownBps) / 10_000n && v.globalHaltedUntil < now;
}
