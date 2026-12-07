/**
 * The deployment parameters, ported field for field from the Rust defaults so the
 * bootstrap configures what the VM suite configures (the localnet with the overrides
 * below; devnet with its own pins, `PolicyParams::DEFAULT` unchanged and the calibrated
 * tables/launch-v2.json instead of `suiteTables()`, src/devnet and docs/TABLES.md):
 *
 * - ConfigParams: `airbag_rungs::logic::default_config_params` (pins from
 *   `airbag_guard::program_data::ProgramPin`, assets SOL/BTC/ETH with
 *   size threshold $1,000) and `PolicyParams::DEFAULT`
 *   (programs/airbag_rungs/src/state.rs);
 * - TablesParams (format v2): `tests/litesvm/src/world.rs::suite_tables` = `neutral_tables`
 *   with m = 1.25 in every cell and λ = 30 %;
 * - VaultParams: `VaultParams::recoverable_first` (programs/airbag_vault/src/state.rs)
 *   with `CapParams::RECOVERABLE_FIRST` (crates/airbag_guard/src/caps.rs).
 *
 * Localnet-only changes, all inside what `validate_config` accepts and all
 * listed in docs/DEMO.md:
 * - timelock_s = repin_delay_s = 0 (allowed only by the `devnet` feature build of
 *   airbag_rungs; mainnet builds refuse anything under 72 h / 24 h);
 * - the vault keeps its 72 h timelock: the vault is the deploy build and its
 *   `validate_params` uses airbag_rungs' floor as compiled without `devnet`;
 * - short demo windows: min_rung_duration_s 480 (8 min, pm-AMM minimum 330 s),
 *   min_time_to_expiry_s 240, final_lock_s 120, challenge_window_s 60.
 */
import type { Address } from '@solana/kit';
import { FEED_IDS, HAWKEYE_PROGRAM, HAWKEYE_PROGRAM_DATA, type ManifestPins, PIN_NAMES, hexToBytes } from '@airbag/sdk';

import { PINS } from './genesis.js';

/** Hawkeye's mainnet pin (crates/airbag_guard/src/ids.rs); checked only by attached buys (`phoenix` feature). */
export const HAWKEYE_PIN = { program: HAWKEYE_PROGRAM, programData: HAWKEYE_PROGRAM_DATA, slot: 466_314_629n } as const;

/**
 * The pins `initialize_config` writes, in `PIN_NAMES` order (programs/airbag_rungs/src/state.rs
 * PIN_*), plus `pm_amm_slot`. The localnet uses the mainnet slots (its genesis writes the
 * mainnet ProgramData headers); devnet reads its own (`airbag devnet pins`).
 */
export function localnetPins(): ManifestPins {
  const order = [PINS.recCore, PINS.recPro, PINS.whCore, PINS.whPro, PINS.chainlink, HAWKEYE_PIN];
  return {
    pmAmmSlot: PINS.pmAmm.slot,
    pins: order.map((p, i) => ({ name: PIN_NAMES[i], program: p.program as Address, programData: p.programData as Address, slot: p.slot })),
  };
}

export const HOUR = 3_600n;

const CL_STREAMS = {
  // crates/airbag_guard/src/ids.rs CL_STREAM_* (Chainlink Data Streams v3 ids; rule c, feature build only)
  SOL: '0003b778d3f6b2ac4991302b89cb313f99a42467d6c9c5f96f57c29c0d2bc24f',
  BTC: '00039d9e45394f473ab1f050a1b963e6b05351e52d71e507509ada0c95ed75b8',
  ETH: '000362205e10b3a147d02792eccee483dca6c7b44ecce7012cb8c6e0b68b3ae9',
};

export interface PolicyOverrides {
  minRungDurationS?: bigint;
  minTimeToExpiryS?: bigint;
  finalLockS?: bigint;
  challengeWindowS?: bigint;
}

export const LOCALNET_POLICY: Required<PolicyOverrides> = {
  minRungDurationS: 480n,
  minTimeToExpiryS: 240n,
  finalLockS: 120n,
  challengeWindowS: 60n,
};

/** `PolicyParams::DEFAULT` (programs/airbag_rungs/src/state.rs) with overrides. */
export function policyParams(o: PolicyOverrides = {}) {
  return {
    armDelayS: 30n,
    proofGraceS: 3_600n,
    maxConfBpsSingle: 25n,
    maxConfBpsPair: 200n,
    pairMinSepS: 1n,
    pairMaxSepS: 10n,
    maxFutureSkewS: 10n,
    confKNum: 0n,
    confKDen: 1n,
    checkpointOffsetsS: [0n, 15n, 30n, 45n, 60n],
    checkpointMaxLagS: 10n,
    checkpointMaxConfBps: 100n,
    challengeWindowS: o.challengeWindowS ?? 600n,
    fallbackAfterS: 72n * HOUR,
    minFallbackCheckpoints: 3,
    buyMaxStalenessS: 8n, // V2.13: the cap MAX_BUY_STALENESS_S (validate_config refuses more)
    buyMaxConfBps: 25n,
    minDstarBps: 100n,
    maxDstarBps: 3_500n,
    minTimeToExpiryS: o.minTimeToExpiryS ?? 600n,
    finalLockS: o.finalLockS ?? 300n,
    eventLockS: 300n,
    minRungDurationS: o.minRungDurationS ?? 3_600n,
    volMinIntervalS: 60n,
    volMaxAgeS: 30n,
    volMaxStalenessS: 1_800n,
    sigmaBreakerE2: 400n,
    breakerWindowMinS: 240n,
    breakerWindowMaxS: 360n,
    confBreakerBps: 25n,
    confBreakerSpanS: 30n,
    breakerCooldownS: 1_800n,
  };
}

/**
 * `default_config_params(admin, guardian, rung_factory)` with the given timelocks, policy
 * overrides and pins (default: the mainnet pins the localnet genesis reproduces).
 */
export function configParams(admin: Address, guardian: Address, rungFactory: Address, o: { timelockS?: bigint; repinDelayS?: bigint; policy?: PolicyOverrides; pins?: ManifestPins } = {}) {
  const pins = o.pins ?? localnetPins();
  if (pins.pins.length !== PIN_NAMES.length || pins.pins.some((p, i) => p.name !== PIN_NAMES[i])) throw new Error(`pins must list ${PIN_NAMES.join(', ')} in that order`);
  const asset = (feed: string, stream: string, phoenixAssetId: number, tick: bigint) => ({
    enabled: true,
    pythFeedId: hexToBytes(feed),
    chainlinkStreamId: hexToBytes(stream),
    sizeThreshold: 1_000_000_000n,
    phoenixAssetId,
    phoenixTickE8: tick,
  });
  return {
    admin,
    guardian,
    rungFactory,
    timelockS: o.timelockS ?? 72n * HOUR,
    repinDelayS: o.repinDelayS ?? 24n * HOUR,
    pmAmmSlot: pins.pmAmmSlot,
    receivers: [pins.pins[0].program, pins.pins[1].program],
    pins: pins.pins.map((p) => ({ program: p.program, programData: p.programData, slot: p.slot })),
    assets: [
      asset(FEED_IDS.SOL, CL_STREAMS.SOL, 0, 1_000_000n),
      asset(FEED_IDS.BTC, CL_STREAMS.BTC, 1, 100_000_000n),
      asset(FEED_IDS.ETH, CL_STREAMS.ETH, 2, 10_000_000n),
      { enabled: false, pythFeedId: new Uint8Array(32), chainlinkStreamId: new Uint8Array(32), sizeThreshold: 0n, phoenixAssetId: 0, phoenixTickE8: 0n },
    ],
    policy: policyParams(o.policy),
  };
}

const fill = <T>(n: number, f: () => T): T[] => Array.from({ length: n }, f);

/**
 * `suite_tables()` (tests/litesvm/src/world.rs), format v2: neutral smile, m = 1.25 in every
 * cell (both classes), λ = 30 %, g = $0.10, max Δz = 0.10, the launch k bounds, a 10 bps
 * k margin (docs/TABLES.md "Format v2").
 */
export function suiteTables() {
  // [asset 4][class 2][direction 2][horizon 4][k 8]
  const grid = (v: number) => fill(4, () => fill(2, () => fill(2, () => fill(4, () => fill(8, () => v)))));
  return {
    ewmaHalfLifeS: 6n * HOUR,
    horizonBoundsS: [3_600n, 86_400n, 7n * 86_400n, 400n * 86_400n],
    kBoundsE4: [5_000, 7_500, 10_000, 12_500, 15_000, 17_500, 20_000, 65_535],
    pathMultE4: grid(12_500),
    smileE4: grid(10_000),
    marginBps: 3_000,
    gasUsdc: 100_000n,
    maxDzE4: 1_000,
    events: fill(8, () => ({ ts: 0n, assetMask: 0, addonBps: 0 })),
    bucketMarginBps: 1_000,
    kMarginLpBps: 27,
    // the anchor grid (docs/TABLES.md V2.12): flat s = 1 at the launch k nodes and a node
    // inside each horizon bucket (logic.rs `neutral_tables`)
    kNodesE4: [3_600, 6_170, 8_690, 11_200, 13_710, 16_220, 18_730, 21_670],
    hNodesS: [1_800, 43_200, 4 * 86_400, 30 * 86_400],
    anchorSmileE4: grid(10_000),
  };
}

/** `VaultParams::recoverable_first(admin, keeper, guardian, treasury)` with a localnet timelock. */
export function vaultParams(admin: Address, keeper: Address, guardian: Address, treasury: Address, timelockS = 72n * HOUR) {
  return {
    admin,
    keeper,
    guardian,
    treasury,
    timelockS,
    tierCaps: [100_000_000n, 250_000_000n, 500_000_000n],
    tier: 0,
    rungCapBpsOfReserve: 2_500n,
    rungCapPoolMultiple: 0n,
    assetDirCapBps: 6_000n,
    maxSeedPerRung: 5_000_000_000n,
    drawdownBps: 1_000n,
    drawdownWindowS: 86_400n,
    classCapBps: [3_000n, 7_000n],
  };
}
