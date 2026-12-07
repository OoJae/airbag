/**
 * The tables activation ETA, off-chain, exactly as airbag_rungs computes it
 * (programs/airbag_rungs/src/logic.rs `tables_eta`, `tables_activation_eta`;
 * docs/TABLES.md V2.18, V2.19 S3/S4).
 *
 * - `update_tables` stores `activates_at = tablesEta(active, now, timelock)`: the first
 *   version (none active) waits `min(timelock_s, 1 h)` (its cancel window: immediate
 *   with the devnet timelock 0, 1 h on mainnet), every later version the full timelock.
 * - `activate_tables` checks `tablesActivationEta(active, activates_at, staged_at, timelock)`:
 *   the stored ETA while none is active, else at least `staged_at + timelock_s`. A version
 *   staged while none was active stores an ETA below the one checked once another version
 *   is active; that second value is the *effective* ETA every display should show (S4).
 */

/** `state::FIRST_TABLES_DELAY_S`: the first version's cancel window is at most 1 h (V2.19 S3). */
export const FIRST_TABLES_DELAY_S = 3_600n;

function timelockEta(now: bigint, delayS: bigint): bigint {
  if (delayS < 0n) throw new Error(`negative timelock ${delayS}`); // GuardError::MathOverflow on chain
  return now + delayS;
}

/** `logic::tables_eta`: the `activates_at` `update_tables` stores (V2.19 S3). */
export function tablesEta(activeVersion: number | bigint, now: bigint, timelockS: bigint): bigint {
  if (BigInt(activeVersion) === 0n) return timelockEta(now, timelockS < FIRST_TABLES_DELAY_S ? timelockS : FIRST_TABLES_DELAY_S);
  return timelockEta(now, timelockS);
}

/**
 * `logic::tables_activation_eta`: the ETA `activate_tables` checks for a staged version
 * given the *current* active version and timelock (V2.18, V2.19 S4).
 */
export function tablesActivationEta(activeVersion: number | bigint, activatesAt: bigint, stagedAt: bigint, timelockS: bigint): bigint {
  if (BigInt(activeVersion) === 0n) return activatesAt;
  const floor = timelockEta(stagedAt, timelockS);
  return activatesAt > floor ? activatesAt : floor;
}
