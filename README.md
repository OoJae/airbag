# Airbag

**Pay-on-touch claims for Phoenix perps traders, built on the PREDICT pm-AMM, on Solana.**

> **Status (7 Dec 2026): hackathon entry, devnet only.** The programs, keepers, indexer, app and CLI are built and tested (LiteSVM and a local validator); the devnet deployment and its links are in [JUDGES.md](JUDGES.md). Mainnet is off for budget reasons. Program IDs: `airbag_rungs` `AirRsqwKxr5Ggo48HH5YukQAQLE6EvvSQk7SbqH6toN2`, `airbag_vault` `AirVE1A5tkzCBy4RqznqPXvVQW47um1w79mMRFXhqsB6`, `airbag_claims` `AirC5y2kifutGfwgeuz9i1G7unUDG1EvNZ4NLT3dbBxe`.
> A touch claim pays a fixed amount on a verified touch. It does not make good a loss, and you can lose the full premium. Airbag will not be available in the US, Canada, the UK, the EEA, Australia, South Korea or sanctioned regions, or to anyone under 18 ([geofence policy, draft](docs/compliance/geofence-policy.md)).

## The idea

The market never closes, and neither do liquidations. Options and prediction markets pay at expiry, after the wick that already liquidated you, and the touch markets that do exist (Kalshi's one-touch series, Polymarket's "what price will BTC hit" ladders) settle off-chain and after the fact. Airbag is a claim on a price level, such as "SOL touches $66 before Monday 00:00 UTC", that pays **the moment** any verified oracle print reaches the level. Anyone holding the signed print can trigger the payout, so there is no resolver key. The money reaches the owner's wallet within seconds, with an optional one-tap deposit into the owner's own Phoenix account. Every claim is fully collateralized by PREDICT pm-AMM digitals and a reserve that always covers open claims, so the most a buyer can lose is the premium.

## How it works

- **Pick a level.** *Cover* attaches a claim to your Phoenix perp, capped at your position size as verified on-chain through Hawkeye (mainnet design; compiled out on devnet, where Phoenix does not exist). The *Hit Board* lets anyone call a level. Both show market odds next to historical odds.
- **Buy.** Your wallet signs a pm-AMM swap, routed through our program, for 2X of the canonical market "ends at or below B at T". The program escrows those tokens and locks X of reserve. Under the reflection principle, touching B is about twice as likely as ending below it; prices also include a published multiplier calibrated on historical data.
- **Touch.** Anyone submits a fully verified Pyth print at or through B inside the window (a Chainlink Data Streams rule exists behind a feature flag and is compiled out of the current builds). `prove_touch` then pays X from the reserve to the owner, seconds after the print.
- **Settle.** Each market settles at T from the median of five Pyth checkpoints between T and T + 60 s. No human input is involved, and a 72-hour fallback exists if checkpoints are missing or disputed.
- **Risk controls.** The reserve always covers open claims. Caps and circuit breakers pause sales, never payouts. The mainnet design puts upgrades behind a Squads multisig with a 72-hour timelock; on devnet a single throwaway key controls upgrades. Admin transactions that use durable nonces are rejected. A guard pauses pm-AMM calls if the pm-AMM program is upgraded. See [THREAT_MODEL.md](THREAT_MODEL.md).

## Repository layout

| Path | What | Status |
|---|---|---|
| `programs/airbag_rungs/` | Creates and resolves rungs: our PDA is the pm-AMM market authority, and settlement from verified prints is permissionless | built, tested; devnet |
| `programs/airbag_claims/` | `buy_claim`, `prove_touch`, `sell_back`, `expire_batch` | built, tested; devnet |
| `programs/airbag_vault/` | Reserve, pool seeding and re-anchoring, caps, breakers, fee sweep | built, tested; devnet |
| `crates/airbag_guard/` | Pyth and Chainlink validation, pm-AMM upgrade guard, durable-nonce rejection, fixed-point Φ/Φ⁻¹ | built, tested (Chainlink and Phoenix paths feature-gated, off) |
| `crates/pm_amm_cpi/`, `clients/ts/` | pm-AMM CPI bindings; TypeScript client (Codama, @solana/kit) | built, tested |
| `keepers/archivist-prover/`, `keepers/rung-factory/` | Open-source keepers that anyone can run | built, tested |
| `indexer/`, `app/`, `cli/` | Indexer and dashboard; Next.js app (Hit Board, Verify pages, geofence); `npx airbag prove` | built, tested |
| `tests/` | Host tests, the LiteSVM suite on SBF builds, the cross-implementation check (`tests/xcheck`) | running (`scripts/qa.sh`); no randomized fuzzing or Surfpool fork run yet |
| `spikes/` | P0 feasibility spikes: pm-AMM, oracles, Phoenix | done |
| `research/calibration/`, `research/montecarlo/` | Touch-rate calibration from historical data; vault Monte Carlo launch gate | done |
| `idls/` | IDLs: the pm-AMM (third party) and our three programs | current |
| [`docs/DEVNET.md`](docs/DEVNET.md), `scripts/devnet/` | The devnet runbook: costs, build, deploy by hand, pins, test collateral (dUSDC), bootstrap, keepers, indexer, app, faucet, teardown; `airbag devnet …` | runbook; deployment in [JUDGES.md](JUDGES.md) |
| `docs/compliance/` | Geofence policy, terms, risk disclosure, non-claims, legal-memo brief. **Drafts; require legal review.** | draft |
| [`JUDGES.md`](JUDGES.md) · [`THREAT_MODEL.md`](THREAT_MODEL.md) · [`BUILD_LOG.md`](BUILD_LOG.md) | 10-minute review path · threats and mitigations · dated work log | current / v0.2.1 (24 Nov) / live |

## Status

- **Done before the build window [pre-launch], 19–25 Nov** (tag `pre-hackathon-2026-11-25`): research, spikes, calibration and Monte Carlo; the three programs, crates, SDK, keepers, indexer, app and CLI; format-v2 pricing tables; the LiteSVM suite; a local-validator demo; devnet and mainnet runbooks with local rehearsals.
- **Done in the window, 6–7 Dec:** pricing hardening V2.19, the Hermes-free mirror price source for devnet, cross-implementation checks, container packaging (BUILD_LOG.md).
- **Devnet deployment:** in the window, before submission; links and transactions in JUDGES.md.
- **Not planned for the hackathon:** mainnet (budget); the Phoenix layer (attached cover, Open + Airbag, Catch), which needs mainnet Phoenix and stays compiled out.

Everything built before the official build window is marked **[pre-launch]** in [BUILD_LOG.md](BUILD_LOG.md).

## What we don't claim

A claim pays a fixed amount on a verified touch; it does not make good a loss. Payouts take seconds. The app shows Pyth-touch odds, and Phoenix liquidates on its own mark. Touch markets (Kalshi, Polymarket) and wick cover for perps (Synthetix) already exist. The full list is in [docs/compliance/non-claims.md](docs/compliance/non-claims.md).

## License

MIT, see [LICENSE](LICENSE), except where a package declares otherwise (`app/verifier` and `spikes/oracles/{decoder,replay}` are Apache-2.0). Third-party bytecode and IDLs keep their own licenses ([JUDGES.md](JUDGES.md#third-party-code-and-licenses)).
