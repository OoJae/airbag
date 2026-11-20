# Airbag: guide for judges

> **Status: skeleton, pre-launch (P0).** Nothing is deployed yet. Every `TODO` gets filled before submission, and a `TODO` left in the submitted version means the item does not exist. Don't assume it does.
> Last updated: 2026-11-19. Changelog: [`BUILD_LOG.md`](BUILD_LOG.md). Work done before the official build window is marked **[pre-launch]**.

## What Airbag is (30 seconds)

Airbag sells **touch claims**. A touch claim pays a fixed amount the moment any verified oracle print reaches a price level inside a window, for example "SOL touches $66 before Monday 00:00 UTC".
- **Anyone** holding the signed print can trigger the payout. There is no resolver key.
- Every claim is **fully collateralized** by PREDICT pm-AMM digitals, plus a reserve that is always ≥ open cover.
- There are two ways in. **Cover** attaches a claim to a Phoenix perp position. The **Hit Board** lets anyone call a level.

**The one thing we claim:** permissionless, signature-verified touch proofs on Solana, paid to the claim owner and deliverable into an order-book perp account, collateralized by pm-AMM digitals. Everything else is in [non-claims](docs/compliance/non-claims.md).

## The 10-minute review path

| Minute | Do this | You should see |
|---|---|---|
| 0–1 | Read "What Airbag is" above and the [README](README.md) | One instrument, two ways to buy it |
| 1–3 | Watch the pitch video `TODO: <PITCH_VIDEO_URL>` (3:00). The technical video is optional: `TODO: <TECH_VIDEO_URL>` (5:00). | Wick → a stranger's proof → payout → the Phoenix liquidation price moves, with an on-screen latency timer |
| 3–5 | Open the three key transactions in the [transaction index](#transaction-index) | (1) a payout proven by a wallet that is not ours; (2) a permissionless `settle_rungs`; (3) a PREDICT DAO fee receipt |
| 5–8 | Run the [fork replay](#fork-replay) | A recorded wick replayed on a mainnet fork: a third wallet proves, the claim pays, the rung settles, and vault P&L reconciles to the cent |
| 8–9 | Skim the [code hot spots](#code-hot-spots) | Proof validation, settlement, reserve invariant |
| 9–10 | Read [known gaps](#known-gaps) and [non-claims](docs/compliance/non-claims.md) | What we don't claim, and what's unfinished |

**If you are in a geofenced jurisdiction** (US, CA, UK, EEA, AU, KR, or sanctioned): please **do not buy**. Everything above can be checked without buying, through the fork replay, the explorer links and the dashboard. See [docs/compliance/geofence-policy.md](docs/compliance/geofence-policy.md).

## Program IDs

| Program | Cluster | Program ID | Upgrade authority | Verified-build hash | Source commit |
|---|---|---|---|---|---|
| `airbag_rungs` | mainnet | `TODO` | `TODO` (Squads vault, 72 h timelock) | `TODO` | `TODO` |
| `airbag_claims` | mainnet | `TODO` | `TODO` | `TODO` | `TODO` |
| `airbag_vault` | mainnet | `TODO` | `TODO` | `TODO` | `TODO` |

**External programs we depend on.** Read from mainnet on 2026-11-19; full table and sources in [THREAT_MODEL.md §5](THREAT_MODEL.md#5-external-dependency-snapshot).

| Dependency | Program ID |
|---|---|
| PREDICT pm-AMM | `GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y` |
| Phoenix Eternal / Hawkeye / Flight | `EtrnLzgbS7nMMy5fbD42kXiUzGg8XQzJ972Xtk1cjWih` / `RiSeVw3ZjNfsaXPRb4mgaqYaEEt41pNNJoDvVh7pgQj` / `F1ightu9cujFYo34k9CabifLrJT8qzfDVM2Q7BqhJn2W` |
| Pyth receivers (Core / Core Compatible) | `rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ` / `rec2HHDDnjLfj4kE7VyEtFA1HPGQLK33259532cRyHp` |
| Chainlink Data Streams verifier | `Gt9S41PtjR58CbG9JhJ3J6vxesqrNAswbWYbLNTMZA3c` |

## Verified builds

- Tool: `TODO`. Planned: Ellipsis Labs' `solana-verifiable-build`, https://github.com/Ellipsis-Labs/solana-verifiable-build.
- Command to reproduce each hash: `TODO`
- Expected output: `TODO`

## Transaction index

All links point to mainnet unless marked `fork`.

| # | What it proves | Signature | Slot | Explorer | Wallet type |
|---|---|---|---|---|---|
| 1 | Our PDA creates a rung (pm-AMM `initialize_market` with `market.authority` = our PDA) | `TODO` | `TODO` | `TODO` | team |
| 2 | A user buys a claim. Their wallet signs the pm-AMM swap, made by CPI. | `TODO` | | | outside |
| 3 | **A payout proven by a wallet that is not ours** (`prove_touch`) | `TODO` | | | outside prover |
| 4 | **Permissionless rung settlement** (`settle_rungs`, 5-checkpoint median) | `TODO` | | | anyone |
| 5 | **PREDICT DAO fee receipt** from a user's claim purchase | `TODO` | | | — |
| 6 | One-tap Open + Airbag: a Flight market order and `buy_claim` in one transaction | `TODO` | | | outside |
| 7 | Catch v1: the payout deposited into the user's **own** Phoenix account | `TODO` | | | outside |
| 8 | A circuit breaker tripped by a non-team wallet; new sales paused, payouts still working | `TODO` | | | anyone |

## Fork replay

- **What it does:**
  1. Starts a local fork of mainnet with the real pm-AMM, Phoenix (Flight/Hawkeye) and Pyth receiver bytecode.
  2. Creates and seeds a rung, then buys a claim.
  3. Replays a **recorded** Pyth update from a real wick.
  4. Has a third wallet run `prove_touch`.
  5. Settles with the 5-checkpoint fixing, then runs `claim_winnings` and `withdraw_liquidity`.
  6. Reconciles vault P&L to the cent.
- **Requirements:** `TODO` (Node and pnpm versions; fork tooling).
- **Command:** `TODO: npx airbag prove --replay <WICK_ID>`
- **Expected output:** `TODO` (paste a real run, with timings).
- **Time to run:** `TODO`

## Live dashboard

`TODO: <DASHBOARD_URL>`. Every number on it should reconcile with on-chain accounts:
- reserve coverage (must be ≥ 100%);
- outside, team and promo-funded wallets, with the team wallet list published at `TODO`;
- pm-AMM volume and DAO fees, cross-checked against the DAO account's inflows;
- payout count and latency histogram;
- calibration (predicted versus realized touch rates);
- Phoenix notional routed through our builder code;
- vault P&L attribution.

## Code hot spots

| File | What to look for |
|---|---|
| `TODO: crates/airbag_guard/src/…` | Pyth `PriceUpdateV2` checks (owner, discriminator, `Full`, feed, conf, window); Chainlink verify CPI; durable-nonce rejection; pm-AMM ProgramData guard |
| `TODO: programs/airbag_claims/src/instructions/prove_touch.rs` | No outcome argument; the window check; one terminal state per claim |
| `TODO: programs/airbag_rungs/src/instructions/settle_rungs.rs` | Crossing rule, median, challenge window, 72 h fallback |
| `TODO: programs/airbag_vault/src/state.rs` | Reserve ≥ open cover; caps; breakers; the pause guardian's limited powers |

## Tests

| Suite | Command | Result |
|---|---|---|
| Unit plus property tests (fixed-point Φ/Φ⁻¹ against f64, reflection identity) | `TODO` | `TODO` |
| Per-instruction LiteSVM/Mollusk tests with compute-unit assertions | `TODO` | `TODO` |
| Randomized invariant fuzzing (I1–I9, see [THREAT_MODEL.md §7](THREAT_MODEL.md#7-invariants-fuzzed-planmd-verification)) | `TODO` | `TODO` |
| Adversarial suite: forged or partially verified updates, wrong feed, out-of-window prints, replays, equivocation, squatted market IDs, stale-pool buys, durable-nonce admin transactions | `TODO` | `TODO` |
| Mainnet-fork end to end | `TODO` | `TODO` |

**Compute-unit budgets.** PLAN.md targets, to be replaced with measurements:

| Transaction | Target | Measured |
|---|---|---|
| `buy_claim` | ~0.70–0.73M | `TODO` |
| Open + Airbag | ~1.0M | `TODO` |
| `prove_touch` + 20 payouts | ~0.15–0.4M (+166K with Chainlink) | `TODO` |
| `settle_rungs` | 20+ rungs per transaction | `TODO` |
| `create_rung` | ~0.6M | `TODO` |
| re-anchor or `sell_back` | ~0.65–0.68M | `TODO` |

## Economics evidence

- Calibration notebook and data: `TODO: research/calibration/…`. Shows predicted versus realized touch rates per bucket, and the m and s tables.
- Monte Carlo launch gate: `TODO: research/montecarlo/…`. Thresholds: ruin < 1% at caps, LP loss to arbitrage < 15%, expected vault P&L ≥ 0.
- Why the vault doesn't hedge: `TODO` (link to the hedging Monte Carlo).

## Trust model in one table

| Who | Can | Cannot |
|---|---|---|
| Anyone | prove touches, settle rungs, trip breakers when conditions hold, expire claims, run keepers | choose outcomes; pay anyone but the claim owner |
| Squads multisig (3-of-5, 72 h timelock) | upgrade programs; change config and tables after the timelock | skip the timelock; act through durable-nonce transactions |
| Pause guardian (2-of-3) | pause new sales and re-anchoring | pause payouts, expiries or settlement; move the reserve |
| Our keepers | run the schedule; band-checked re-anchors | withdraw funds; resolve outside the rules |
| External | Pyth/Chainlink signers produce prints; the pm-AMM upgrade key can change the pm-AMM; Phoenix's operators can freeze accounts and redeploy | — (see [THREAT_MODEL.md](THREAT_MODEL.md)) |

## Known gaps

As of 2026-11-19; update at submission.
- **Nothing deployed.** P0 spikes are in progress (`spikes/`).
- **No audit.** The pm-AMM we build on is also unaudited and has a single upgrade key.
- **The proof rules share one oracle signer set.** Chainlink access is still unconfirmed (outreach pending).
- **Catch v1 is not atomic.** It is a user-authorized deposit after the payout. Native Catch depends on a Phoenix permission we have not received.
- **The Phoenix-mark trigger is a stretch goal (P4).**
- **The legal memo is pending, and the geofence is not yet enforced.**
- **About 0.039 SOL of rent per rung is locked permanently.** The pm-AMM has no `close_market`.
- **Open design items** are listed in [THREAT_MODEL.md §8](THREAT_MODEL.md#8-open-design-items-found-while-writing-this).

## Non-claims (short form)

We do **not** claim:
- insurance, protection or guarantees;
- "same slot" payouts (they take seconds);
- liquidation odds (we show Pyth-touch odds);
- a hedged vault;
- independence between our two Pyth proof rules;
- to be first to touch markets (Kalshi, Polymarket), to wick cover (Synthetix, other-chain repos), to in-program oracle verification (Jupiter Forecast), or to PDA-resolved pm-AMM markets (grad_resolver).

The full list is in [docs/compliance/non-claims.md](docs/compliance/non-claims.md).

## What was built, and when

- **Repository tag at hackathon launch:** `TODO: <LAUNCH_TAG>`
- **Changelog:** [`BUILD_LOG.md`](BUILD_LOG.md). Pre-launch work is marked **[pre-launch]**.

## Third-party code and licenses

`TODO`: list everything vendored or generated (pm-AMM IDL and bindings, Rise SDK, `pyth-solana-receiver-sdk`, the Chainlink verifier client, Squads), with licenses.

## Sponsor tracks

- **PREDICT pm-AMM bounty.** To count traction, filter pm-AMM markets by `market.authority = TODO <MarketAuthority PDA>`. The dashboard separates outside, team and promo wallets.
- **OrbitFlare (free RPC).** Credit here if used: `TODO`.

## Contact

`<CONTACT>` · `<REPO_URL>`
