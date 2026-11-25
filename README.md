# Airbag

**Pay-on-touch claims for Phoenix perps traders, built on the PREDICT pm-AMM, on Solana.**

> **Status: pre-launch, phase P0 (gates and spikes).** Nothing is deployed and there are no program IDs yet.
> A touch claim is **not insurance**. You can lose the full premium. Airbag will not be available in the US, Canada, the UK, the EEA, Australia, South Korea or sanctioned regions, or to anyone under 18 ([geofence policy, draft](docs/compliance/geofence-policy.md)).

## The idea

The market never closes, and neither do liquidations. Options and prediction markets pay at expiry, after the wick that already liquidated you, and the touch markets that do exist (Kalshi's one-touch series, Polymarket's "what price will BTC hit" ladders) settle off-chain and after the fact. Airbag is a claim on a price level, such as "SOL touches $66 before Monday 00:00 UTC", that pays **the moment** any verified oracle print reaches the level. Anyone holding the signed print can trigger the payout, so there is no resolver key. The money reaches the owner's wallet within seconds, with an optional one-tap deposit into the owner's own Phoenix account. Every claim is fully collateralized by PREDICT pm-AMM digitals and a reserve that always covers open claims, so the most a buyer can lose is the premium.

## How it works

- **Pick a level.** *Cover* attaches a claim to your Phoenix perp, capped at your position size as verified on-chain through Hawkeye. The *Hit Board* lets anyone call a level. Both show market odds next to historical odds.
- **Buy.** Your wallet signs a pm-AMM swap, routed through our program, for 2X of the canonical market "ends at or below B at T". The program escrows those tokens and locks X of reserve. Under the reflection principle, touching B is about twice as likely as ending below it; prices also include a published multiplier calibrated on historical data.
- **Touch.** Anyone submits a fully verified Pyth print, or a Chainlink Data Streams report, at or through B inside the window. `prove_touch` then pays X from the reserve to the owner, seconds after the print.
- **Settle.** Each market settles at T from the median of five Pyth checkpoints between T and T + 60 s. No human input is involved, and Chainlink and 72-hour fallbacks exist if checkpoints are missing or disputed.
- **Stay safe.** The reserve always covers open claims. Caps and circuit breakers pause sales, never payouts. Upgrades go through a Squads multisig with a 72-hour timelock. Admin transactions that use durable nonces are rejected. A guard pauses pm-AMM calls if the pm-AMM program is upgraded. See [THREAT_MODEL.md](THREAT_MODEL.md).

## Repository layout

| Path | What | Status |
|---|---|---|
| `programs/airbag_rungs/` | Creates and resolves rungs: our PDA is the pm-AMM market authority, and settlement from verified prints is permissionless | planned (P1) |
| `programs/airbag_claims/` | `buy_claim`, `prove_touch`, `sell_back`, `expire_batch` | planned (P1) |
| `programs/airbag_vault/` | Reserve, pool seeding and re-anchoring, caps, breakers, fee sweep | planned (P1) |
| `crates/airbag_guard/` | Pyth and Chainlink validation, pm-AMM upgrade guard, durable-nonce rejection, fixed-point Φ/Φ⁻¹ | planned (P1) |
| `crates/pm_amm_cpi/`, `clients/ts/` | pm-AMM CPI bindings; TypeScript client (Codama, @solana/kit) | planned (P1) |
| `keepers/archivist-prover/`, `keepers/rung-factory/` | Open-source keepers that anyone can run | planned (P1) |
| `indexer/`, `app/`, `cli/` | Indexer and dashboard; Next.js app (Hit Board, Verify pages, geofence); `npx airbag prove` | planned (P1–P2) |
| `tests/` | LiteSVM/Mollusk unit tests, fuzzing, mainnet-fork end-to-end tests | planned (P1) |
| `spikes/` | P0 feasibility spikes: pm-AMM, oracles, Phoenix | in progress |
| `research/calibration/`, `research/montecarlo/` | Touch-rate calibration from historical data; vault Monte Carlo launch gate | in progress / planned |
| `idls/` | Third-party IDLs (pm-AMM) | in progress |
| [`docs/DEVNET.md`](docs/DEVNET.md), `scripts/devnet/` | The devnet runbook: costs, build, deploy by hand, pins, test collateral (dUSDC), bootstrap, keepers, indexer, app, faucet, teardown; `airbag devnet …` | ready, not deployed |
| `docs/compliance/` | Geofence policy, terms, risk disclosure, non-claims, legal-memo brief. **Drafts; require legal review.** | draft |
| Outreach drafts (private correspondence, not published) | Questions for the organizers, Spark/PREDICT, Ellipsis, Pyth and Chainlink. **Not sent.** | draft |
| [`JUDGES.md`](JUDGES.md) · [`THREAT_MODEL.md`](THREAT_MODEL.md) · [`BUILD_LOG.md`](BUILD_LOG.md) | 10-minute review path · threats and mitigations · dated work log | skeleton / skeleton / live |

## Status

- **Done [pre-launch]:**
  - research and design;
  - outreach drafts;
  - compliance drafts;
  - threat-model and judge-guide skeletons.
- **Now (P0):**
  - fork spikes against real mainnet bytecode: PDA-created markets with user-signed swaps by CPI, Full-verified Pyth posts, Hawkeye reads, a Flight order plus our instruction in one transaction, and compute-unit measurements;
  - the calibration notebook;
  - the Monte Carlo launch gate;
  - sending the outreach questions.
- **Next:**
  - P1: core programs, keepers, indexer and app, then a team-only mainnet canary and the Starter launch;
  - P2: the Phoenix layer.

Everything built before the official build window is marked **[pre-launch]** in [BUILD_LOG.md](BUILD_LOG.md).

## What we don't claim

Airbag is not insurance. Payouts take seconds, not "the same slot". The app shows Pyth-touch odds, not liquidation odds. We are not the first touch market or the first wick cover. The full list is in [docs/compliance/non-claims.md](docs/compliance/non-claims.md).

## License

`TODO`. The code will be open source; the license is to be chosen before launch.
