/**
 * Interface facts the UI displays or checks. Every value cites where it was read.
 * Nothing here is invented: if a value is a placeholder, it says so.
 */

/** PREDICT pm-AMM program (PLAN.md "Confirmed by scouting"; crates/airbag_guard/src/ids.rs). */
export const PM_AMM_PROGRAM_ID = "GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y";
/** Single-key upgrade authority on 2026-11-19 (docs/compliance/terms-of-use.md §9.4). */
export const PM_AMM_UPGRADE_AUTHORITY = "2TBg1fasPKnBczbtJpvD6LmEUxNnCoigTDQHB3VnUpv7";

/**
 * The real Airbag program ids (crates/airbag_guard/src/ids.rs; docs/ARCHITECTURE.md §1).
 * They are not deployed to any public cluster yet: `placeholder` stays true until
 * they are (it gates ClaimTicket's "program id not deployed yet" note).
 */
export const AIRBAG_PROGRAM_IDS = {
  rungs: "AirRsqwKxr5Ggo48HH5YukQAQLE6EvvSQk7SbqH6toN2",
  vault: "AirVE1A5tkzCBy4RqznqPXvVQW47um1w79mMRFXhqsB6",
  claims: "AirC5y2kifutGfwgeuz9i1G7unUDG1EvNZ4NLT3dbBxe",
  placeholder: true,
} as const;

/**
 * Pyth receiver programs that own PriceUpdateV2 accounts Airbag accepts
 * (spikes/oracles/NOTES.md §1.1, §5a check 1; crates/airbag_guard/src/ids.rs).
 */
export const PYTH_RECEIVERS = {
  core: "rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ",
  proCompatible: "rec2HHDDnjLfj4kE7VyEtFA1HPGQLK33259532cRyHp",
} as const;
export const ACCEPTED_RECEIVERS: readonly string[] = [PYTH_RECEIVERS.core, PYTH_RECEIVERS.proCompatible];

/** Push-oracle programs do NOT own price accounts; accepting them as owner is a known mistake (NOTES.md §5a). */
export const PYTH_PUSH_ORACLES = {
  core: "pythWSnswVUd12oZpeFP8e9CVaEqJg25g1Vtc2biRsT",
  proCompatible: "pyt2F414BA6dPttK6RddPZUdHfapoBN24GL5wbrPCou",
} as const;

/** Pyth feed ids (`hermes_id`; spikes/oracles/NOTES.md §1.2). */
export const PYTH_FEED_IDS = {
  BTC: "e62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b43",
  ETH: "ff61491a931112ddf1bd8147cd1b641375f79f5825126d665480874634fd0ace",
  SOL: "ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d",
} as const;

/** Chainlink Data Streams verifier (rule c; crates/airbag_guard/src/ids.rs). */
export const CHAINLINK_VERIFIER = "Gt9S41PtjR58CbG9JhJ3J6vxesqrNAswbWYbLNTMZA3c";

/** Phoenix (Ellipsis). spikes/phoenix/NOTES.md §1, §4.3, §5.3. */
export const PHOENIX = {
  program: "EtrnLzgbS7nMMy5fbD42kXiUzGg8XQzJ972Xtk1cjWih",
  hawkeye: "RiSeVw3ZjNfsaXPRb4mgaqYaEEt41pNNJoDvVh7pgQj",
  flight: "F1ightu9cujFYo34k9CabifLrJT8qzfDVM2Q7BqhJn2W",
  /** User-granted permission bit that lets a delegate deposit (never withdraw). NOTES.md §5.3. */
  depositPermissionBit: 1 << 12,
  /** Maintenance margin as a fraction of notional (NOTES.md §6 table, 2026-11-20). */
  maintenance: { SOL: 0.02, BTC: 0.0125, ETH: 0.02 },
  maxLeverage: { SOL: 25, BTC: 40, ETH: 25 },
} as const;

/** Mid prices from the Phoenix market snapshot, 24h to 2026-11-20 00:11Z (spikes/phoenix/NOTES.md §7). */
export const SNAPSHOT_MARKS = { BTC: 62034, SOL: 73.19, ETH: 1759.4 } as const;

/**
 * Policy constants used by the UI. Sources: PLAN.md "Airbag spec", docs/ARCHITECTURE.md §4.2–4.6,
 * terms-of-use.md §3, research/montecarlo/FINDINGS_v2.md (launch setup "Recoverable-first").
 * The binding values are the on-chain config at purchase time.
 */
export const POLICY = {
  /** A claim's window starts 30 s after purchase. */
  armDelaySeconds: 30,
  /** Proofs accepted until T + 1 h (+ any outage extension). */
  proofGraceSeconds: 3600,
  /** Reject prints more than 30 s in the future of the proving transaction's clock. */
  maxFutureSkewSeconds: 30,
  /** Rule (a): conf ≤ 0.25 % of price. Rule (b): conf ≤ 2 % on each of two prints 1–10 s apart. */
  ruleA: { maxConfBps: 25 },
  ruleB: { maxConfBps: 200, minSepSeconds: 1, maxSepSeconds: 10 },
  /** Rule (a) pays a rung at most this much in total over its life; beyond it, (b) or (c). ARCHITECTURE §4.3. */
  singleRuleBudgetUsd: 1000,
  /** Sales only while 1 % ≤ D* ≤ 35 % and T − now ≥ 10 min (ARCHITECTURE §4.2). */
  salesGate: { minDStar: 0.01, maxDStar: 0.35, minSecondsLeft: 600, finalLockSeconds: 300 },
  /** Buy freshness: a Full print ≤ 8 s old (PolicyParams.buy_max_staleness_s, capped at MAX_BUY_STALENESS_S = 8) and ≤ 2 s ahead of the clock. */
  buyFreshnessSeconds: 8,
  /** Published underwriting margin (FINDINGS_v2 recommendation). */
  lambda: 0.3,
  /** pm-AMM fee per unit of curve input: f/(1−f) with f = 2 % (ARCHITECTURE §4.2, FINDINGS_v2 §1.6). */
  feeOnCurve: 1 / 49,
  /** Prover gas loading g. */
  proverGasUsd: 0.1,
  /** A fill is cut to the largest cover with average price impact ≤ 10 %, refused below $10 (FINDINGS_v2 §1.2). */
  maxAvgImpact: 0.1,
  minFillUsd: 10,
  /** Per-claim tier cap at Starter (PLAN.md "Vault: caps"). */
  perClaimCapUsd: 100,
  /** Recoverable-first reserve and its split (FINDINGS_v2 recommendation). */
  reserveUsd: 3000,
  reserveSplit: { cover: 0.3, ladder: 0.7 },
} as const;
