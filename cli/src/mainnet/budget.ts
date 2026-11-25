/**
 * `airbag mainnet budget`: the SOL and USDC a mainnet launch needs, recoverable and sunk
 * kept apart (docs/MAINNET.md "Budget"). No RPC: program rent comes from the local .so
 * sizes, everything else from measured per-item costs (docs/DEVNET.md §1, the devnet
 * rehearsal; docs/ARCHITECTURE.md §3) and the Recoverable-first plan
 * (research/montecarlo/FINDINGS_v2.md "Recommendation").
 */
import { deployBudget, type ProgramBuilds } from '../devnet/programs.js';

export const SOL = 1_000_000_000n;
export const USD = 1_000_000n;

/** PDAs: no instruction moves SOL out of MarketAuthority or VaultAuthority, so SOL sent there is sunk, spent or not. */
export const PDA_TARGETS: readonly string[] = ['marketAuthority', 'vaultAuthority'];

/**
 * What the mainnet bootstrap tops each role (or PDA) up to from the deployer. Sized for
 * the whole Recoverable-first period (canary 2026-11-30 → claims expired early January)
 * at the measured per-item costs; re-run the bootstrap's funding (or send by hand) to top up.
 */
export const MAINNET_SOL_TARGETS = {
  admin: 100_000_000n, // the admin vault pays the Stage (0.0166) and each Tables version (0.0165), VolState 0.0014 each, fees
  guardian: 20_000_000n, // pause-only
  factory: 1_500_000_000n, // ≈ 0.024 per rung (Rung, Fixing share, escrow, lookup table) + the sampler (2 assets × 1,440 posts + vol_sample a day ≈ 0.02 SOL/day) + re-anchor fees (budget cap 0.02 SOL/h)
  keeper: 300_000_000n, // ≈ 0.0023 per seed, re-anchor signatures
  prover: 500_000_000n, // price accounts (0.0018 each), posts, proofs, 5 checkpoints per fixing, settlement, expiries, claims tables
  marketAuthority: 600_000_000n, // 0.0392 per pm-AMM market, never returned: ≈ 15 markets; re-run the bootstrap to top up (below half → back to the target)
  vaultAuthority: 30_000_000n, // 0.0019 per open LpPosition (refunded to the PDA at withdrawal)
} as const;
export type MainnetFundTarget = keyof typeof MAINNET_SOL_TARGETS;

/** Measured per-item SOL (docs/DEVNET.md §1, docs/ARCHITECTURE.md §3). */
export const PER = {
  pmAmmMarket: 0.0392, // MarketAuthority → pm-AMM market, YES/NO mints, metadata: never returned
  rungAccounts: 0.0144, // Rung, RungInventory, RungEscrow + its 3 ATAs: no close instruction, never returned
  fixing: 0.00589, // one per (asset, end time), shared
  rungAlt: 0.009, // the factory's rung lookup table: returned by the close-out
  lpPosition: 0.0019, // refunded to the VaultAuthority PDA at withdrawal: stays there (sunk)
  deploySetUp: 0.07, // Config, Vault, pools, Stage ×2, creator-fee and role USDC accounts (measured 0.067 on the rehearsal)
  deployFees: 0.15, // ≈ 2,250 write transactions per program × 3 at 5,000 lamports + a priority fee, retries
  squads: 0.1, // two multisigs (admin, upgrade) and the guardian's: account rent + fees (check the Squads app)
};

export interface MainnetBudgetInput {
  /** Rungs over the whole period: 8 Hit Board + 2 cover per weekend + the canary's. */
  rungs?: number;
  /** Distinct fixings (asset × end time). */
  fixings?: number;
  /** Days the keepers run (2026-11-30 → claims expired early January). */
  keeperDays?: number;
}

export function mainnetBudget(builds: ProgramBuilds, i: MainnetBudgetInput = {}) {
  const rungs = i.rungs ?? 8 + 2 * 2 + 2 * 4; // Hit Board, cover on the 2 weekends before judging (Dec 4–7, Dec 11–14), canary (2 rounds × 4)
  const fixings = i.fixings ?? 2 + 2 * 2 + 2 * 2; // year-end BTC/SOL, 2 weekends × BTC/SOL, 2 canary rounds × BTC/SOL
  const days = i.keeperDays ?? 36;
  const sol = (l: bigint) => Number(l) / 1e9;
  const d = deployBudget(builds);
  const programRent = sol(d.totalLamports);
  const targets = Object.values(MAINNET_SOL_TARGETS).reduce((a, b) => a + b, 0n);
  const pdaTargets = Object.entries(MAINNET_SOL_TARGETS).filter(([k]) => PDA_TARGETS.includes(k)).reduce((a, [, v]) => a + v, 0n);
  const pdaUnspent = Math.max(0, sol(pdaTargets) - rungs * (PER.pmAmmMarket + PER.lpPosition));
  const sunkRent = rungs * (PER.pmAmmMarket + PER.rungAccounts + PER.lpPosition) + fixings * PER.fixing + PER.deploySetUp + pdaUnspent;
  const sunkFees = PER.deployFees + PER.squads + days * 0.03; // sampler ≈ 0.02/day + proofs, checkpoints, re-anchors ≈ 0.01/day at moderate priority fees
  const fund = programRent + sol(targets) + PER.deploySetUp + PER.deployFees + 1;
  // everything funded that is not sunk comes back (Squads rent is paid by the members, not the deployer)
  const recoverable = fund + PER.squads - sunkRent - sunkFees;
  const r2 = (x: number) => Math.round(x * 100) / 100;
  return {
    sol: {
      programRent: { sol: r2(programRent), recoverable: true, how: '`solana program close` at wind-down (permanent: the ids can never be redeployed)', programs: d.programs.map((p) => ({ name: p.name, so: p.so, bytes: p.bytes, rentSol: Math.round(sol(p.lamports) * 1e4) / 1e4 })) },
      roleFunding: { sol: sol(targets), targets: Object.fromEntries(Object.entries(MAINNET_SOL_TARGETS).map(([k, v]) => [k, sol(v)])), note: 'what the bootstrap tops up from the deployer. Hot roles: the unspent part comes back with `solana transfer`. The two PDAs: nothing ever moves SOL out of them, so their funding is sunk, spent or not (counted in sunkRent)' },
      deployerSetUpAndFees: { sol: r2(PER.deploySetUp + PER.deployFees), note: 'Config/Vault/pools/stage rent (sunk) + deploy fees (sunk)' },
      sunkRent: { sol: r2(sunkRent), note: `${rungs} rungs × (${PER.pmAmmMarket} pm-AMM market + ${PER.rungAccounts} rung accounts + ${PER.lpPosition} LpPosition) + ${fixings} fixings × ${PER.fixing} + deployment accounts ${PER.deploySetUp} + ${r2(pdaUnspent)} left on the PDAs: no instruction returns them` },
      sunkFees: { sol: r2(sunkFees), note: `deploy ${PER.deployFees} + Squads ${PER.squads} + ${days} keeper days × ≈ 0.03 (sampler, proofs, checkpoints, re-anchors; the re-anchor budget caps the worst case at 0.48/day)` },
      recoverable: { sol: r2(recoverable), note: `fundDeployer − sunk: program rent ${r2(programRent)} (\`solana program close\`), the rung lookup tables (≈ ${r2(rungs * PER.rungAlt)}, close-out), what the hot roles and the deployer have not spent (\`solana transfer\`)` },
      fundDeployer: { sol: r2(fund), note: 'program rent + role targets + set-up + deploy fees + 1 SOL margin (it also covers the MarketAuthority top-ups past 15 markets); Squads rent is paid by the members who create the multisigs' },
    },
    usdc: {
      reserve: { usd: 3_000, kind: 'at risk', note: 'pays claims; expected back with a profit (FINDINGS_v2: +$487/+$609 expected, 1-in-100 month −$471/−$782; −$1,544/−$1,889 if outsiders win every re-pricing race)' },
      seedsPeak: { usd: 4_000, kind: 'recoverable', note: 'weekend cover 2 × $1,000 + 8 Hit Board × $250; back at each final lock minus leakage (expected ≈ $99); exposed to the pm-AMM program and its single upgrade key' },
      canarySeeds: { usd: 200, kind: 'recoverable', note: '$50 × 4 rungs per canary round (peak), collected after each round settles' },
      margin: { usd: 800, kind: 'recoverable', note: 'free reserve: per-rung cap headroom, rounding; withdrawable after the 72 h vault timelock' },
      teamDeposit: { usd: 8_000, note: '$500 before the canary, $7,500 after its go/no-go (`airbag mainnet deposit`)' },
      sunk: {
        hermes: { usd: '≈ 500 per month, 2026-11-29 → early January (two billing months if monthly: ≈ $1,000)', required: true },
        rpc: { usd: 'owner to price', note: 'OrbitFlare free RPC covers 2026-12-01 → 12-08 only; a paid RPC for the deploy and canary (11-26 → 12-01) and 12-08 → early January' },
        promo: { usd: '≈ 150 (FINDINGS_v2), optional' },
        hosting: { usd: 'owner to price', note: 'app static hosting, indexer host, geofence service' },
        expectedSeedLeakage: { usd: 99, note: 'FINDINGS_v2 Recoverable-first (15 % LVR + 15 % impact + pm-AMM depth allowance)' },
      },
    },
    assumptions: { rungs, fixings, keeperDays: days },
  };
}
