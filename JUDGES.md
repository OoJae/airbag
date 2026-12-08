# Airbag: guide for judges

> Devnet only. Mainnet is off for budget reasons (see [Known gaps](#known-gaps)). Collateral on devnet is a test token (dUSDC), so no real money moves.
> Every number below cites its source file or git command. `{{…}}` marks a link or signature filled in at the devnet deploy.
> Changelog: [BUILD_LOG.md](BUILD_LOG.md). Most of this system was written before the build window; see [Built before vs during the hackathon](#built-before-vs-during-the-hackathon).

## What Airbag is

Airbag sells **touch claims** on BTC and SOL. A claim pays a fixed amount (for example $25) if any **Full-verified Pyth print** reaches its level (for example "BTC ≤ 62,000") before the rung ends.

- **Anyone can trigger the payout.** Whoever holds the signed print posts it and calls `prove_touch`. There is no resolver key, and no instruction takes an outcome argument.
- **Upstream.** Two pull requests to the PREDICT pm-AMM, opened 8 Dec: [`close_market`](https://github.com/sparkfun-labs/pm-amm/pull/18) (returns a settled market's Market and vault rent) and [Anchor events](https://github.com/sparkfun-labs/pm-amm/pull/19) for the binary-market lifecycle, each with its tests.
- **Built on the PREDICT pm-AMM.** A buy is the user's own wallet signing a pm-AMM swap, routed through `buy_claim`, for 2× the claim size of the market "ends at or below B at T". Those tokens are escrowed and the vault locks the claim size from a reserve that always covers open claims (invariant I1, [docs/ARCHITECTURE.md §5](docs/ARCHITECTURE.md)).
- **Settlement needs no human.** Each rung settles at T from the median of five Pyth checkpoints (T … T + 60 s). Our MarketAuthority PDA is the pm-AMM `market.authority` and resolves the market; `settle_rungs` is permissionless.
- **Two ways in.** The *Hit Board* lets anyone call a level. *Cover* attaches a claim to a Phoenix perp; Phoenix is mainnet-only, so that layer is **not live** (exercised in LiteSVM only, [below](#known-gaps)).
- **Odds and timing.** The app shows Pyth-touch odds. Payouts take seconds: 1.7–2.7 s from print publish time to confirmed payout on a local validator ([docs/QA-p1.md §2](docs/QA-p1.md)), 1.9 s in the latest run. On devnet the mirror's delay comes on top ([Known gaps](#known-gaps)).

## The 10-minute review path

| Minute | Do this | You should see |
|---|---|---|
| 0–1 | Read the section above. Optional: pitch video [youtu.be/wgQTi2yZldo](https://youtu.be/wgQTi2yZldo) (2 min, unlisted) | One instrument; why "anyone can prove" matters |
| 1–3 | Open [airbag-beta.vercel.app](https://airbag-beta.vercel.app): scroll the landing once (the deployment), then the Hit Board at `/board/`, `/saved/`, `/dashboard/`, `/verify/`, `/api-docs/` | Live devnet rungs priced from mirrored Pyth prints, one board per window, including the FOMC and CPI "game day" windows; the payouts so far, each with its proof; a "Devnet" banner (the geofence is advisory on devnet). To buy, connect any devnet wallet with a little devnet SOL and use "Get test dUSDC" in the wallet menu |
| 3–5 | Open the [transaction index](#transaction-index) on Solana Explorer (devnet) | A user-signed pm-AMM swap by CPI, a payout, a permissionless settlement, a PREDICT DAO fee receipt |
| 5–8 | Run the [replay](#run-it-yourself) (no validator, no network after a one-time setup), or read its recorded output | A real archived BTC print, posted by your key through the real Pyth receiver bytecode, pays a claim |
| 8–9 | Skim the [code hot spots](#code-hot-spots) | Proof validation, settlement, reserve invariant, the V2.19 pricing gate |
| 9–10 | Read [known gaps](#known-gaps) and [built before vs during](#built-before-vs-during-the-hackathon) | What is not done, and what was written in the window |

## Program IDs (devnet) and build hashes

| Program | Program ID | ELF deployed on devnet | Size | sha256 |
|---|---|---|---|---|
| `airbag_rungs` | `AirRsqwKxr5Ggo48HH5YukQAQLE6EvvSQk7SbqH6toN2` | SBPF v3, `devnet` feature (D1, D2) | 728,888 B | `c21e05c1a6d2ac4a1f68696d9ec046d7facb0236a2d18981f8fb90a6bbcae57f` |
| `airbag_vault` | `AirVE1A5tkzCBy4RqznqPXvVQW47um1w79mMRFXhqsB6` | SBPF v3, deploy features | 820,728 B | `192a592aa7ffecacbde7f0aa9b407e664150a7be783407dfce989908821d1e95` |
| `airbag_claims` | `AirC5y2kifutGfwgeuz9i1G7unUDG1EvNZ4NLT3dbBxe` | SBPF v3, deploy features | 622,352 B | `4c4f52f614fe8b0bc7ed9331e84d16737c363620fc3eb56d421f209bec025b2b` |

Source: [docs/SBF_BUILD.md §8](docs/SBF_BUILD.md) (V2.20 sources, built as SBPF v3 on 2026-12-07), declared in `Anchor.toml` and each `programs/*/src/lib.rs` `declare_id!`. Deployed on 2026-12-07 at slots 530,391,744 (rungs; upgraded at 530,439,641 for D2), 530,391,977 (vault) and 530,406,784 (claims); upgrade authority = the `deployer` role in [`app/public/deployments/devnet.json`](app/public/deployments/devnet.json).

- **Why SBPF v3.** Devnet activated SIMD-0500 ("Disable deployment of SBPF v0, v1 and v2 programs") before our deploy, and refused the v0 ELFs. The same sources build as v3 with `--arch v3` and no code change; the LiteSVM suite passes 39/39 on the v3 ELFs, with CU slightly lower ([docs/SBF_BUILD.md §8](docs/SBF_BUILD.md)). Mainnet still accepts v0, so the v0 deploy builds ([docs/SBF_BUILD.md §3](docs/SBF_BUILD.md): rungs `7cf52849…`, vault `c4c5ad41…`, claims `0a3a4ea8…`) remain the mainnet record; none of them is deployed anywhere.
- **Why rungs differs on devnet.** The `devnet` feature sets the config timelock and re-pin floors to 0 and adds D1, the sampler tolerance for mirrored prints, and D2, a 10-minute re-base stall for the sampler ([docs/DEVNET.md §8.2](docs/DEVNET.md)). The deploy-feature rungs is byte-identical with or without the D1 code (v0 `7cf52849…`).
- **Reproduce.** Toolchain: Agave CLI 4.1.2, `cargo-build-sbf` 4.1.0, platform-tools v1.54 ([docs/SBF_BUILD.md §1–2](docs/SBF_BUILD.md)). `scripts/devnet/build-v3.sh` builds the three devnet ELFs and prints their sha256 (`scripts/devnet/build.sh --skip-js` also builds the v0 set and flags any hash that differs from the record). `node cli/dist/main.js devnet status` (read-only) checks that the deployed programs equal the local v3 builds.
- **Re-checked 7 Dec 22:00 UTC:** `scripts/devnet/build-v3.sh` at the current `main` rebuilt all three, and each equals the program dumped from devnet (`solana program dump`, compared over the ELF's length): `c21e05c1…`, `192a592a…`, `4c4f52f6…`. The Phoenix work of that evening sits behind the `phoenix` feature and changes neither these nor the v0 records.
- **Caveat.** The hashes were reproduced byte for byte **on one machine**. A Docker verified build, so a third party can match them, is not done ([docs/SBF_BUILD.md §3](docs/SBF_BUILD.md), [docs/MAINNET.md §12](docs/MAINNET.md)).

External programs (same IDs on devnet and mainnet; devnet ELFs checked against the mainnet dumps by `airbag devnet pins`, [docs/DEVNET.md §4](docs/DEVNET.md)): PREDICT pm-AMM `GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y`; Pyth receivers `rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ` (Core) and `rec2HHDDnjLfj4kE7VyEtFA1HPGQLK33259532cRyHp` (Pro-compatible, the one we post through). Full table: [THREAT_MODEL.md §5](THREAT_MODEL.md).

## Transaction index

Devnet. Explorer: `https://explorer.solana.com/tx/<signature>?cluster=devnet`. Our role wallets are listed under `roles` in [`app/public/deployments/devnet.json`](app/public/deployments/devnet.json).

| # | What it shows | Signature |
|---|---|---|
| 1 | Rung creation: `create_rung` CPIs pm-AMM `initialize_market` with our MarketAuthority PDA as `market.authority`, seeded in the same transaction | [`4yLvyevV…`](https://explorer.solana.com/tx/4yLvyevVZxXA4HdrwQF4pk9oePPML6Df33HxSrjpVv7EYbkxMrxZDbuMZYHZoM19aPq5PBM1skKGdBdESfNHS5Lf?cluster=devnet): BTC ≤ 45,500 by 2026-12-31, $250 seed at 28.74 %, 7 Dec 09:40 UTC |
| 2 | A buy: the buyer's wallet signs the pm-AMM swap, made by CPI from `buy_claim`; the vault locks the claim size | [`38Pamwod…`](https://explorer.solana.com/tx/38PamwodjLfFCrM4EqVPspGhBj5XkPumg2SodnQCpjHrZ5hQ26nh6fsMSU8Si1gVrK9p9j22U63sppSQ32uW6VyG?cluster=devnet): $10 of cover on that rung, premium $9.16, 913,359 CU, 503 B v0 (a team test wallet, `2JpHVxj2…`) |
| 3 | A payout: a mirrored Pyth print posted Full through `rec2HHDD`, then `prove_touch` pays the owner (check the fee payer against the role list) | [`3a8aGsC5…`](https://explorer.solana.com/tx/3a8aGsC5thzajTxszdpmH1PqNFUrStenWYZJxMPfCXbY4idFuHqjk8k99esDwv7NtcAf2F8UxyLHgNuckPy4R3yg?cluster=devnet): BTC printed 47,249.12 (conf 3.8 bps) against the BTC ≤ 47,250 daily rung, 7 Dec 12:27 UTC; one post + `prove_touch` transaction, 200,623 CU, landed 8 s after the print's publish time; $10 to the claim's owner (the team test wallet `2JpHVxj2…`). The prover is our archivist (`54o6PpQY…`, role `prover`); `prove_touch` takes any fee payer |
| 3b | A second payout, on a different asset | [`3umhEmvA…`](https://explorer.solana.com/tx/3umhEmvAhVvroauwQ5riKipS2uefKLfHDKFtQhevV83mWT7s6hTASZgjrR6oP1wu1fdq33PjgQRUcHGZ1SbQLSjP?cluster=devnet): SOL printed 61.2386 (conf 3.6 bps) against the SOL ≤ 61.25 daily rung, 7 Dec 13:14 UTC; landed 18 s after the print's publish time, 204,539 CU; $10 to the same team test wallet. `verify`: 13/13 |
| 4 | Permissionless settlement: `settle_rungs` on the 5-checkpoint fixing; the MarketAuthority PDA signs `resolve_market` | [`44tvRAhN…`](https://explorer.solana.com/tx/44tvRAhNwBk6r8MerhF9kmwdotsiT9PEZmncmoszBtyPwZwW6ZAmRy3qYee7pNemD2egST5YrQgaUeot9aaNDqvw?cluster=devnet): the two BTC daily rungs (≤ 47,250 and ≥ 48,750) ending 8 Dec 00:00 UTC, settled at 00:12 UTC from the five checkpoints recorded at T … T + 60 s; one `settle_rungs`, two pm-AMM `ResolveMarket` CPIs signed by the MarketAuthority PDA, 34,950 CU. The fee payer is our archivist, but `settle_rungs` takes any payer and no outcome argument (the SOL daily rung settled the same way 10 s later, `fshqEvLt…`) |
| 5 | PREDICT DAO fee receipt: the pm-AMM's 1 % DAO cut of a user's buy, paid in dUSDC (test token) | The same buy, [`38Pamwod…`](https://explorer.solana.com/tx/38PamwodjLfFCrM4EqVPspGhBj5XkPumg2SodnQCpjHrZ5hQ26nh6fsMSU8Si1gVrK9p9j22U63sppSQ32uW6VyG?cluster=devnet): +0.061039 dUSDC to the DAO's fee account `5iYopKSz…` (owner `4qXyczAr…`), and +0.061040 creator fee to the MarketAuthority PDA's account |

| 6 | A buy through the web app by a fresh wallet: Chrome on the live site, the app's devnet faucet, then the Hit Board's buy flow (`scripts/e2e/devnet-buy.cjs`, a Wallet Standard test wallet that signs outside the page) | [`3fppkvS2…`](https://explorer.solana.com/tx/3fppkvS2UTZgvsMk6CUnJJaBLzdpjFdqZJhQaY5Ah5Luxi1jv4qN9wjZsZfDBxiAmLZLbEtjFtMDjXhb9HPJTnpt?cluster=devnet): $10 of cover on BTC ≥ 54,250 by year-end for $4.71, 7 Dec 21:03 UTC, 7 s from click to "Bought" (a team-made wallet `3sMVgZFt…`, funded with 0.03 devnet SOL) |
| 7 | A game-day event window: a rung ending 2 h after the FOMC statement; its premium carries the tables' event add-on and sales lock 5 min either side of 19:00 UTC on 9 Dec | [`57RWYhKm…`](https://explorer.solana.com/tx/57RWYhKm6TkqCwjcMAi2M5CNxWXDMsuEB9yCLQFS9TGEmGEWHomwg2E3rWBMvKPdKhxuP8yJUk8uLFGkHKAN6JGB?cluster=devnet): `AIRBAG BTC>=49750 FOMC1209`, 7 Dec 20:31 UTC (with BTC ≤ 45,750 and SOL ≤ 56.25 for FOMC; BTC ≤ 45,500 and SOL ≤ 55.5 for CPI on 10 Dec) |

Re-check a payout from chain data alone: `node cli/dist/main.js verify 3a8aGsC5thzajTxszdpmH1PqNFUrStenWYZJxMPfCXbY4idFuHqjk8k99esDwv7NtcAf2F8UxyLHgNuckPy4R3yg --rpc https://api.devnet.solana.com` (the `verify` command reads the devnet manifest when the RPC is devnet). Run on 7 Dec at 13:05 UTC, all 13 checks passed: 3 of 5 Pyth Pro router signatures recovered, the Merkle path to the signed root, the rung's frozen feed, the touch, conf under rule (a), the window, the claim's 30 s arming, and the payout to its owner.

Recorded local evidence (not devnet): the replay's signed print comes from mainnet transaction `t1LDvJFtWDV7g3RPscZH5BhXSabrdvuV6y4nUsshush3zFSfZ4LWLdisttbMqoLGQ838gz6VVqoE7eipXjBdXBK` (BTC 61,916.38 at 2026-11-20T00:00:00Z).

## Run it yourself

Nothing here sends a transaction to devnet or mainnet. Tested on macOS arm64 with Agave CLI 4.1.2 (`solana-test-validator`, `cargo-build-sbf` 4.1.0, platform-tools v1.54), Node 26 (≥ 22.13 works), pnpm 11 and host Rust 1.96 ([docs/DEMO.md §0](docs/DEMO.md)).

**One-time setup from a clean clone.** Build outputs and third-party bytecode are git-ignored, so:
1. `pnpm install`, then the SBF build of the three programs ([docs/DEMO.md §0](docs/DEMO.md), [docs/SBF_BUILD.md §2](docs/SBF_BUILD.md)) and `scripts/localnet/build.sh` (SDK + WASM, keepers, indexer, CLI, devnet-feature rungs; ~45 s).
2. The Pyth, Wormhole and Chainlink ELFs the VM loads (`spikes/oracles/replay/state/programs/*.so`) are re-dumped by `python3 -I spikes/oracles/tools/dump_for_replay.py` (read-only mainnet RPC; hashes in `spikes/oracles/replay/state/manifest.json`). The pm-AMM, SPL and Metaplex ELFs are committed in `spikes/pm-amm/`.
3. For the full QA only: the feature builds (`tests/litesvm/scripts/build_feature_sbf.sh`; without them the feature tests print SKIP) and the Phoenix fixtures. Those are a one-slot mainnet snapshot that is not committed; `spikes/phoenix/harness/scripts/dump_fixtures.py` (read-only) takes a **new** snapshot, so the recorded Phoenix figures cannot be reproduced byte for byte from a clean clone ([spikes/phoenix/harness/README.md](spikes/phoenix/harness/README.md)).

| What | Command | Needs | Time | Expected |
|---|---|---|---|---|
| **A. Replay a real wick** (VM, no validator, no network) | `scripts/demo/replay.sh` (wraps `node cli/dist/main.js prove --replay`); `--keypair <file>` proves as your key (public key only) | Rust; the initial run builds `clients/ts/vm-bridge` (~3 min, ~1.3 GB) | then < 1 s | `"ok": true`; claim status `Paid`; trader +$25.00; router signatures 3/3 of guardian set 1; WASM verifier ok; Merkle path ok |
| **B. Full local demo** (local validator) | `scripts/demo/run.sh --fresh`, then `scripts/localnet/down.sh` | Agave, Node, pnpm | ~13–14 min (latest: 795 s) | localnet up ~90 s; buys; a third key with no role proves the touch in one transaction; payout 1.9 s after the print; `airbag verify` passes; settled by the fixing 121 s after T; indexer shows 0 unexplained reserve |
| **C. Every suite** | `scripts/qa.sh` (`--quick` skips clippy and the app build) | as above | — | 20/20 steps PASS ([Tests](#tests)) |

Replay transactions, from the QA run of 2026-12-07 00:33 UTC (`scripts/.qa/20261207T003351Z/cli-replay.log`, git-ignored):

| Transaction | Size | CU |
|---|---|---|
| `create_rung + seed_rung` | 858 B | 1,040,320 |
| `buy_claim` ($25 cover) | 503 B | 933,896 |
| `post_update_atomic` (rec2HHDD, the archived signed print) | 1,081 B | 99,424 |
| `prove_touch` | 406 B | 108,420 |

The replay runs in a VM because a validator's clock is wall time: no archived print can prove a claim bought today ([docs/DEMO.md A](docs/DEMO.md)). In the local demo the prints come from a localnet oracle with a local guardian set, not from Pyth; `airbag verify` says so ([docs/DEMO.md "What is real here"](docs/DEMO.md)).

## Code hot spots

| File | What to look at |
|---|---|
| `programs/airbag_claims/src/instructions/prove.rs` | `handle_prove_touch(rule, chainlink_report)`: no outcome argument; window and arming checks; pays only the claim owner; one hand-built payout CPI reused per batch (20 claims per transaction) |
| `crates/airbag_guard/src/pyth.rs` | `PriceUpdateV2` checks (owner is one of the two Pyth receivers, discriminator, Full verification only, feed, conf, window); `is_through` |
| `crates/airbag_guard/src/fixing.rs`, `programs/airbag_rungs/src/instructions/settle.rs` | 5-checkpoint median, challenge, 72 h fallback; `resolve_market` signed by the MarketAuthority PDA |
| `programs/airbag_vault/src/instructions/reserve.rs`, `crates/airbag_guard/src/caps.rs` | `lock_reserve` / `pay_claim`, only callable by the claims PDA; I1 reserve ≥ Σ open cover |
| `programs/airbag_claims/src/instructions/buy.rs`, `crates/airbag_guard/src/pricing.rs` | The buy gate: print freshness, k keys, dearer table entry, sales and pool bands; `dearer_entry`, `premium_entry` and `check_sales_band_entry` (S1, made strict in V2.20: the dearer of two full premiums) |
| `programs/airbag_rungs/src/logic.rs` | V2.19: `premium_alt_class`, `buy_max_staleness_s`, `tables_eta`, `MIN_K_MARGIN_LP_BPS` = 27; D1: `vol_grid_hit` and `DEVNET_VOL_GRID_TOLERANCE_S` (10 on devnet, 0 in the deploy build) |
| `programs/airbag_vault/src/instructions/breakers.rs` | `trip_breaker`: anyone, with on-chain proof; stops new sales only |
| `crates/airbag_guard/src/program_data.rs`, `crates/airbag_guard/src/nonce.rs` | ProgramData pins on every dependency; durable-nonce rejection on admin instructions |
| `keepers/archivist-prover/src/kit/mirror.ts` | The devnet price source: finds each mainnet Pro push post, re-assembles the VAA, checks the Merkle path, emits each (feed, publish time) once |
| `tests/xcheck/` | On-chain Rust lookups vs the dist SDK vs the Python model, 128,444 cases |

Code-reading assistants: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) maps every account, PDA and flow; [docs/TABLES.md](docs/TABLES.md) is the normative pricing spec.

## Tests

Latest run: `scripts/qa.sh`, 2026-12-07 01:56 UTC, `scripts/.qa/20261207T015657Z/summary.txt`: **20/20 steps PASS** (the VM suites must run: `AIRBAG_REQUIRE_VM=1`). Nothing in it sends a transaction.

| Suite | Command | Result |
|---|---|---|
| Host, default features | `cargo test --workspace --offline` | 211 passed |
| Host, all features | `cargo test --workspace --all-features --offline` | 273 passed |
| Host, rungs `devnet` feature | `cargo test -p airbag_rungs --features devnet --offline` | 34 passed |
| Clippy, both feature modes | `cargo clippy --workspace --all-targets [--all-features] --offline -- -D warnings` | clean |
| VM: our SBF programs in LiteSVM 0.16.0 next to mainnet-dumped dependency ELFs | `cd tests/litesvm && cargo test --offline` (and `--features 'chainlink phoenix'`) | 46 passed, 0 failed in both modes on 8 Dec in the private source: 39 before the window's last day, plus 4 Phoenix tests, the fuzzer's 2 and the Squads test. 2 tests are ignored on purpose (pm-AMM repros, withheld). The public copy has 44, because the fuzzer is withheld (see Known gaps) |
| Fuzzer: randomized instruction sequences, invariants I1–I8 after every step | `cargo test --test fuzz` (default 64 × 250 steps, ~6 s) | long run so far: 42,000 sequences, 12.1M steps, 12.2M transactions, 0 invariant failures |
| Squads v4 2-of-3 multisig on the dumped mainnet Squads ELF | `python3 scripts/dump_squads.py && cargo test --test squads` | admin hand-over, staged config change (3 proposals) and vault change (1) applied after 72 h, pause and un-pause |
| P0 spikes (pm-AMM, oracle decoder, oracle replay, Phoenix) | `cargo test --offline` in each harness | 9 + 10 + 8 + 14 |
| Pricing-table generator | `python3 -I research/calibration/to_tables.py --check` + its unit tests | byte-identical; 24 tests OK |
| Differential test | `python3 -I research/calibration/diff_v2.py --n 100000` | 110,000 points, 0 mismatches |
| Cross-implementation check | `python3 -I tests/xcheck/xcheck.py --n 100000` | 128,444 cases; 0 Rust-vs-SDK and 0 Rust-vs-model mismatches (250 degenerate inputs refused by both sides) |
| JS | `pnpm -r test` | SDK 46, archivist-prover 77, indexer 61, app 109 (+1 skipped, the opt-in localnet warm-up), CLI 64, rung-factory 43. Re-run per package on 7 Dec evening after the new work: indexer 75, app 135 (+1 skipped), rung-factory 48 |
| Browser, live devnet | `NODE_PATH=app/node_modules AIRBAG_E2E_KEYPAIR=<devnet keypair> AIRBAG_E2E_FAUCET=1 node scripts/e2e/devnet-buy.cjs` (Chrome; the Hit Board is at `/board/` since 8 Dec) | a fresh wallet: faucet → Hit Board → buy confirmed, no console errors (transaction index row 6) |
| Build, typecheck, lint | `pnpm -r build`, `pnpm -r typecheck`, `pnpm --filter ./app lint` | pass |
| Replay | `node cli/dist/main.js prove --replay --json` | `ok: true` |

What the VM suite covers (lifecycle reconciled to the base unit, 11 adversarial cases, CU limits, admin, tables): [tests/README.md §4](tests/README.md). Invariants I1–I9 and where each is tested: [tests/README.md §2](tests/README.md). Also run on 2026-12-07 (all local): `airbag devnet rehearse` 16/16 (98 s after the V2.20 fix); `airbag mainnet rehearse` 19/19 in 27 s ([BUILD_LOG.md](BUILD_LOG.md), last entry).

## Measured compute units

Measured in LiteSVM on the SBF builds above, next to the mainnet-dumped dependency ELFs ([docs/CU_TABLE.md §1–2](docs/CU_TABLE.md)). Every user, keeper and admin flow fits 1.4M CU and one 1,232-byte packet.

| Transaction | Measured CU | Size |
|---|---|---|
| `create_rung` + `seed_rung` (one tx) | 0.751M (seed 50 %) – 1.205M (seed 1 %) | 857 B, v0 + ALT |
| `buy_claim` | 0.393M – 0.95M, depending on pool state | 503 B, v0 + ALT |
| Pyth Full post (`rec2HHDD` `post_update_atomic`, real payload) | 99,274 | 1,079 B |
| Pyth post + `prove_touch` in one transaction | 0.211M (1 claim), 0.331M (5 claims) | 1,189 / 1,205 B |
| `prove_touch` | ≈ 60K + 29.9K per paid claim; 20 claims (the account-lock limit) 0.659M | 378 B + 4 B per claim |
| `settle_rungs` | 28.4K + 13.5K per rung; at most 25 rungs per transaction | 448 B (1 rung) |
| `vol_sample` (in-order sample) | 74.0–75.0K | 415 B |
| `reanchor` | 0.329M – 0.804M | 994–1,006 B |
| `expire_batch` | 165K for 40 claims | 404 B, v0 + ALT |
| Attached `buy_claim` with a Hawkeye CPI (feature build, not deployed) | 0.480M (Hawkeye `view_liquidation_price` 27,601) | 767 B |
| `prove_touch` rule (c), Chainlink (feature build, not deployed) | 0.264M (verifier CPI 165,820) | 1,177 B |

On the local validator, a stranger's post + `prove_touch` measured 1,079 B / 197,630 CU (latest demo run).

## Economics evidence

| Evidence | Where | What it says |
|---|---|---|
| Touch-rate calibration | [research/calibration/REPORT.md](research/calibration/REPORT.md) | Binance 1-minute BTC, SOL, ETH, 2024-11-01 → 2026-11-18: how often a level is touched versus closed beyond; smile and path-multiplier tables |
| On-chain pricing tables | [docs/TABLES.md](docs/TABLES.md), [tables/launch-v2.md](tables/launch-v2.md), [tables/launch-v2.validation.md](tables/launch-v2.validation.md) | Launch rungs priced at a median 1.152× the empirical touch rate before the margin λ = 0.30 (p90 1.588); 0 points below a reliable rate; 19 golden vectors, WASM validation PASS |
| Format study | [research/calibration/FORMAT_STUDY.md](research/calibration/FORMAT_STUDY.md) | Why the k-keyed format v2 replaced v1 (over-pricing 1.59× → 1.12× median before λ) |
| Vault Monte Carlo (findings only) | [research/montecarlo/FINDINGS_v2.md](research/montecarlo/FINDINGS_v2.md), [VERIFY_v2.md](research/montecarlo/VERIFY_v2.md), [REPORT.md](research/montecarlo/REPORT.md) (v1, superseded) | For the Recoverable-first setup (the schedule devnet runs; figures are for the planned mainnet capital and period): expected vault result +$487 / +$609 (realistic / caps), ruin 0.00 %. The independent check confirms the core claims and corrects the "outsiders win every race" tail rows (1-in-100 month about −$2.5K / −$3.0K, not −$1.5K / −$1.9K). Sunk costs make the expected all-in result negative at this size |

The Monte Carlo model code is withheld from the public repo; the findings above are what we publish. The calibration is Binance spot, not Pyth, over one two-year, down-drifting sample ([docs/TABLES.md "Limits"](docs/TABLES.md)).

## Trust model

| Who | Can | Cannot |
|---|---|---|
| Anyone | post a Full-verified print and `prove_touch`; record checkpoints and `settle_rungs`; expire claims; activate tables or config after their ETA; `trip_breaker` when its on-chain condition holds; run the keepers | choose an outcome; pay anyone but the claim owner; skip a timelock |
| Our keepers (factory, keeper, prover keys) | create and seed rungs; re-anchor; final-lock and collect; prove and settle like anyone | withdraw the reserve; resolve outside the fixing |
| Admin (devnet: a single role key) | change config, tables and vault params through timelocks; lift a pause | act through durable-nonce transactions |
| Guardian (devnet: a single role key) | pause new sales and re-anchoring | lift a pause; stop payouts, expiry or settlement; move the reserve |
| Upgrade authority (devnet: the single `deployer` key) | upgrade all three programs at any time | — (the Squads multisig and 72 h timelock are the mainnet design, not deployed) |
| External | Pyth Pro routers (guardian set 1) sign every print; Pyth governance sets the receiver config; the pm-AMM's single upgrade key can change the pm-AMM (a ProgramData pin halts our pm-AMM calls if it does) | — ([THREAT_MODEL.md §3–5](THREAT_MODEL.md)) |

Devnet specifics: the config timelock and re-pin delay are 0 (devnet-feature rungs build); the vault keeps 72 h ([docs/DEVNET.md §15](docs/DEVNET.md)). If the dUSDC faucet is on, the indexer that serves it holds the admin key, which is also the dUSDC mint authority ([docs/DEVNET.md §10](docs/DEVNET.md)). The mirror only relays prints: each one is still verified against Pyth's router signatures by `rec2HHDD` on devnet.

## Known gaps

- **Devnet only.** Mainnet is off for budget reasons; this is a disclosed gap, not a plan. Collateral is dUSDC, a test token.
- **No real users yet.** Devnet activity uses test money.
- **No audit.** The pm-AMM we build on is also unaudited and has a single upgrade key (`2TBg1fasPKnBczbtJpvD6LmEUxNnCoigTDQHB3VnUpv7`, [THREAT_MODEL.md §5](THREAT_MODEL.md)).
- **Single-key control on devnet.** One deployer key can upgrade all three programs; the config timelock is 0. A Squads v4 2-of-3 multisig executes the admin flows end to end in LiteSVM, on the dumped mainnet Squads ELF (`tests/litesvm/tests/squads.rs`, measured sizes in [docs/CU_TABLE.md §7](docs/CU_TABLE.md)): it takes over the config and vault admin, stages a config change through three proposals and a vault change through one, applies both after 72 h, and pauses and unpauses. That has not been done on devnet.
- **No third-party verified build** (above).
- **Devnet prices come from the mirror.** Mainnet Pyth Pro push prints for BTC and SOL, re-posted Full on devnet ([docs/DEVNET.md §8.1](docs/DEVNET.md), [keepers/README.md](keepers/README.md)). Measured into a local validator (four 12-minute runs, 812 posts, none refused): postable p50 3.5–4.6 s after publish and p90 7.4–17.2 s per run; p50 3.4 s / p90 6.5 s in the minutes the link held. The ≤ 7 s p90 target was not met over whole runs. Buys often wait for the next print and retry once on a stale print, which needs a second wallet approval. No ETH (its push feed is too sparse). There is no Hermes key.
- **D1, the devnet-only sampler tolerance.** Mirrored prints never land on a 60 s grid point, so the devnet rungs build accepts any Full print in [t_k, t_k + 10 s] (our keeper takes the earliest). A permissionless cranker can choose which qualifying print to sample: two per grid point from the mirror, or up to ~11 for anyone holding 1-second signed prints. In simulation that can bias σ̂ by roughly ×0.91–×1.09 (mirror prints only) or ×0.83–×1.22 (1-second prints). This is devnet-only; the deploy build keeps the exact crossing rule ([docs/TABLES.md D1](docs/TABLES.md)).
- **The vault's σ breaker (`trip_breaker` kind 1) cannot trip from mirrored prints on devnet.** It needs exact grid crossings and the vault has no devnet feature. The conf breaker, `sales_paused` and the guardian pause work.
- **The Phoenix layer is not live.** Attached cover, Open + Airbag and Catch are compiled out on devnet (Phoenix is mainnet-only). All of it runs in LiteSVM against dumped mainnet bytecode, on Phoenix's own localnet exchange built from the mainnet ELFs (`spikes/phoenix/harness/tests/export_localnet.rs`):
  - **Open + Airbag in one transaction:** a user-signed Flight market order and an attached `buy_claim`, one v0 transaction with a lookup table, 650 B, 49 keys. It measured 604,214 CU, or 1,080,269 CU when the pool's accrual is pending (`tests/litesvm/results/phoenix_open_airbag.json`). Flight cost 104–111K CU on the fixture's two-level book against 283.7K in a mainnet sample, so the worst case near 1.26M CU is composed, not measured.
  - **Exposure cap:** attached cover is capped at the position's notional at the mark, read through Hawkeye `view_margin_for_asset`. It refuses $0.000001 over the cap, missing Hawkeye or trader accounts, and a redeployed Hawkeye.
  - **Native Catch:** inside `prove_touch`, the payout goes into the claim owner's own Phoenix account under the owner's deposit grant (1 << 12, which can only add money). 133,987 CU for one claim.
    - It falls back to the owner's wallet for no grant or a revoked, expired or wrong-bit grant, a redeployed Phoenix or Ember, or another trader's account.
    - It refuses swapped vault or catcher accounts.
  - **Not built:** Eject and a Phoenix-mark trigger, with the measured reasons in [docs/PHOENIX_P4.md](docs/PHOENIX_P4.md). Phoenix's only order-placing grant also lets the delegate grow and flip the position. Hawkeye's mark moves with a single oracle-key update and its age is never checked.
  - Phoenix has not confirmed that deposit grants to third-party programs are stable.
- **Chainlink rule (c) is compiled out** of the deploy build (Data Streams access unconfirmed). Proof rules (a) and (b) share one Pyth signer set.
- **The fuzzer's source is withheld from this public copy.** Randomized instruction-sequence fuzzing runs in LiteSVM over every user, keeper, admin and permissionless instruction, with invariants I1–I8 checked after every step. Long run so far: 42,000 sequences, 12.1M steps, 12.2M transactions, **0 invariant failures** in Airbag's programs ([tests/README.md §4](tests/README.md)). It also observed a behaviour of the pm-AMM itself. That has been reported privately to the pm-AMM maintainers, so the fuzzer's source and run totals are withheld until they have responded ([tests/litesvm/FUZZ_WITHHELD.md](tests/litesvm/FUZZ_WITHHELD.md)).
- **Not yet tested:** a Surfpool mainnet-fork run (LiteSVM with dumped ELFs is the stand-in) ([tests/README.md §4](tests/README.md)). The app's buy flow is tested in a real browser on the live devnet site (transaction index row 6), not against a local validator ([docs/DEMO.md](docs/DEMO.md)).
- **Pricing limits.** Median 1.15× the empirical touch rate before λ; Binance is not Pyth; the half-life (168 h vs 336 h) and emitting `k_e4` in `ClaimBought` are open ([docs/TABLES.md](docs/TABLES.md), [docs/DEVNET.md §15](docs/DEVNET.md)).
- **Compliance.** The geofence is advisory on devnet (a banner, never blocking; `app/lib/geofence.ts`); mainnet builds enforce it. The compliance documents are drafts that still require legal review ([docs/compliance/](docs/compliance/)).
- **About 0.0392 SOL of rent per pm-AMM market is never returned** ([docs/ARCHITECTURE.md §3](docs/ARCHITECTURE.md)).
- **Smaller items from the docs' gap lists:** the 1 h adverse-selection breaker is not an on-chain instruction ([keepers/README.md](keepers/README.md) "Findings and limits"); an oracle outage is tracked per program, so one receiver stack's redeploy also stops proofs through the other ([docs/ARCHITECTURE.md §4.7](docs/ARCHITECTURE.md)); `sell_back` is blocked while the pm-AMM upgrade guard is tripped.
- **Event-aware liquidity is a keeper policy only.** Around the FOMC and CPI prints the factory holds opportunistic re-anchors for 15 min before the sales lock, then re-prices first for 15 min after it ([keepers/README.md](keepers/README.md)). Pool liquidity itself is not changed around an event: pulling part of a seed and restoring it would need a vault instruction that does not exist. (The plan cited arXiv 2607.17428 for this; that paper sets liquidity over time for a target loss schedule and does not treat scheduled events.)
- **Traction tooling not built:** an X bot posting Radar cards (needs an X API account), payouts to fee-sharing captains (15 % of swept fees accrue in the vault's captains pool; no instruction pays them out yet), ETH rungs (the ETH push feed is too sparse to mirror). Alerts are client-side only and work while a tab is open.
- **Open design items:** [THREAT_MODEL.md §8](THREAT_MODEL.md).

## Non-claims (short form)

We do **not** claim:
- that a claim prevents liquidation or makes good a loss: it pays a fixed amount on a verified touch, and the premium can be lost;
- payouts faster than "seconds";
- that our odds predict Phoenix liquidations: we show Pyth-touch odds, and Phoenix liquidates on its own mark;
- a hedged vault: it is fully reserved and unhedged;
- independence between our two Pyth proof rules;
- novelty: touch markets (Kalshi, Polymarket), wick cover for perps (Synthetix, other-chain hackathon repos), in-program oracle verification (Jupiter Forecast) and PDA-resolved pm-AMM markets (grad_resolver) all exist;
- an audit, decentralized dependencies, proven demand, or an airtight geofence.

Full list: [docs/compliance/non-claims.md](docs/compliance/non-claims.md).

## Built before vs during the hackathon

The build window is 1–8 Dec 2026. Work stalled from 25 Nov to 6 Dec. **Most of the system predates the window.** The first two commits hold everything written 19–25 Nov, unchanged and with their original author dates: the 20 Nov baseline and the 25 Nov snapshot, tagged `pre-hackathon-2026-11-25`. Every commit after the tag (6–8 Dec) is in-window work: `git log --format='%ad %s' pre-hackathon-2026-11-25..HEAD`.

| Before the window (19–25 Nov) | During the window (6–8 Dec) |
|---|---|
| Research: two-year calibration, Monte Carlo v1/v2 and its verification, P0 spikes on dumped mainnet bytecode (pm-AMM, oracles, Phoenix) | **Pricing hardening V2.19** after two independent reviews: Monday-ending rungs priced off the dearer class (S1), k margin 25 → 27 bps (S2), 1 h cancel window for the initial tables version (S3), staleness cap at the gate (S5), `max_dstar_bps ≤ 5,000` (S6); all three programs rebuilt; tables and golden vectors regenerated ([docs/TABLES.md V2.19](docs/TABLES.md)). Then a third, independent review found S1 could still undercharge when the pool fill sat above both floors (−13 % in its repro); **V2.20** charges the dearer of the two entries' full premiums, proven on SBF and by a 200,000-case property test ([docs/TABLES.md V2.20](docs/TABLES.md)) |
| The three programs (48 instructions), the guard, math and WASM crates, pm-AMM CPI bindings | **D1**, the devnet-only sampler tolerance, so mirrored prints can feed σ̂ |
| TypeScript SDK, both keepers, indexer, web app, CLI (`prove --replay`, `verify`, localnet, devnet and mainnet runbooks) | **Hermes-free mirror**: `mirror.ts`, `mirror-relay.ts`, `airbag devnet pusher --source mirror`, `devnet mirror-measure` and four measured runs |
| Pricing tables format v2 and hardening V2.12–V2.18 | **Cross-implementation checks**: 60-digit reference (C3), `tests/xcheck` Rust vs SDK vs Python, 128,444 cases (C4), exact near-bound checks (C5); `diff_v2.py` 110,000 points |
| LiteSVM suite, local-validator demo, devnet and mainnet rehearsals | **Off-chain gate parity**: SDK, app and factory mirror the on-chain gate (C1, C2, C6, S4); app retries a buy once on a stale print; indexer SIGTERM and faucet-IP fixes; devnet geofence made advisory |
| Real program IDs and reproducible SBF builds | **Hosting and packaging**: one `Dockerfile` for app, indexer, keepers and pusher; `scripts/railway/`; [docs/DEPLOY_RAILWAY.md](docs/DEPLOY_RAILWAY.md) |
| | **QA re-run** (20/20 after V2.20; the VM suites can no longer be skipped silently), fresh local demo, both rehearsals, all on 7 Dec |
| | **Devnet schedule for judging**: the launch grid plus three daily rolling demo rungs, so touches and payouts happen during judging (`keepers/rung-factory/config/devnet-live.json`) |
| | **The live devnet deployment** (7 Dec, from slot 530,391,744: deploy, dUSDC, bootstrap, the hosted keepers and indexer, the app) |
| | **Running it during judging** (7 Dec): two payouts verified 13/13 from chain data; the factory's residual-claim throttle and dry powder for far rungs; game-day **event windows** for FOMC (9 Dec) and CPI (10 Dec) with event-aware re-anchoring |
| | **App and API** (7 Dec evening): the Saved by Airbag wall, one Hit Board per window with both rung classes, a public **touch-odds API** (`/v1/odds`, `/v1/odds/quote`) with a docs page, client-side odds alerts, a weekly metrics endpoint and post, and roll-into-the-next-window. A real-browser test on the live site found the devnet faucet failing every fresh wallet on the public RPC's 429s; it was fixed the same hour |
| | **Brand and landing** (8 Dec): the brand system (crash-target mark, Anybody display face with an inflating width axis, nylon / cabin / crash yellow; files in `app/public/brand/`), a landing at `/` whose scroll scene deploys a three.js airbag as the price touches the barrier, and the same stage on every app page (a camera-HUD header, a cabin title band with the barrier); the Hit Board moved to `/board/` |
| | **Upstream pm-AMM pull requests** (8 Dec): `close_market` (#18) and Anchor events (#19) |
| | **Phoenix layer in LiteSVM** (7 Dec evening): Open + Airbag measured in one transaction, the Hawkeye exposure cap, native Catch inside `prove_touch`, and measured reasons for not building Eject or a mark trigger ([docs/PHOENIX_P4.md](docs/PHOENIX_P4.md)) |

Size (the public repository, 8 Dec 16:28 UTC; `git diff --shortstat pre-hackathon-2026-11-25 HEAD`): the tag holds 1,016 tracked files; the 54 in-window commits up to then change 277 files (80 added, 195 modified, 2 deleted; +31,134 / −2,332 lines, including regenerated tables, fixtures and test results). Dated detail: [BUILD_LOG.md](BUILD_LOG.md), entries of 2026-12-06 to 2026-12-08.

## Third-party code and licenses

Our code is MIT ([LICENSE](LICENSE); Cargo workspace, root `package.json`, SDK, keepers, indexer, CLI, app), except `app/verifier` and `spikes/oracles/{decoder,replay}`, which declare Apache-2.0.

| Third-party | How it is used | License (as checked) |
|---|---|---|
| PREDICT pm-AMM (sparkfun-labs/pm-amm @ `d5b407b`) | mainnet ELF `spikes/pm-amm/pm_amm.so`, IDL `idls/pm_amm.json`, CPI bindings `crates/pm_amm_cpi`; math vendored into `crates/airbag_math` (bit-exact replica) | MIT, per `crates/airbag_math/README.md` "Provenance and licences" |
| SPL Token, Associated Token Account, Metaplex Token Metadata | mainnet ELFs in `spikes/pm-amm/deps/` (VM and localnet only) | not verified in this repo |
| Pyth and Wormhole receivers, Chainlink verifier; Phoenix, Hawkeye, Flight, Ember | mainnet ELFs and account snapshots, re-dumped by scripts and **not committed** (`spikes/oracles/replay/.gitignore`, `spikes/phoenix/harness/.gitignore`) | not redistributed |
| Archived Pyth payloads and account snapshots | `spikes/oracles/fixtures/`, `spikes/oracles/replay/state/accounts/` | public chain data |
| Rust crates | anchor-lang / anchor-spl 1.2.2 (Apache-2.0), fixed 1.28.0 (MIT/Apache-2.0), litesvm 0.16.0 (Apache-2.0, tests), k256 0.13 (Apache-2.0 OR MIT), pyth-solana-receiver-sdk 2.0.0 (Apache-2.0, optional spike cross-check), phoenix-rise-ix 0.10.2 (MIT, Phoenix spike) | from each crate's `Cargo.toml` |
| JS packages | @solana/kit 8.6.0, codama 1.11.0, @noble/hashes 2.4.0, next 16.4.6, react 19.3.1 (MIT); @solana-program/* and @wallet-standard/* (Apache-2.0) | from each package's `package.json` |
| Squads v4 | layout cited, not vendored, for proposal sizes (`tests/litesvm/src/squads.rs`, @ `887627b3`) | not verified |

## Sponsor tracks

**Best use of the pm-AMM by PREDICT.** Every Airbag rung is a standard pm-AMM market whose `market.authority` is our MarketAuthority PDA; every claim is a user-signed pm-AMM swap; settlement resolves the market from verified prints.

- **MarketAuthority PDA:** seeds `[b"authority"]` under `airbag_rungs` (`AirRsqwKxr5Ggo48HH5YukQAQLE6EvvSQk7SbqH6toN2`); `crates/airbag_guard/src/ids.rs` `MARKET_AUTHORITY`, `programs/airbag_rungs/src/state.rs`. Address: `7bA9BDRVrrw861PbQEtaaPT5FxBzzq33C9pSHHH4UBkN` (the owner of the creator-fee account in the buy above). Derive it offline with `solana find-program-derived-address AirRsqwKxr5Ggo48HH5YukQAQLE6EvvSQk7SbqH6toN2 string:authority`.
- **Filter our markets:** `getProgramAccounts` on `GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y` with `dataSize` 443 and `memcmp` at offset 8 (the Market's `authority`) = the PDA ([spikes/pm-amm/INTERFACE.md §2.3](spikes/pm-amm/INTERFACE.md)).
- **Counting trades:** the pm-AMM emits no swap events and our users' swaps are inner instructions of `buy_claim`, so count them from inner instructions or from our `ClaimBought` events. Our vault's re-anchoring swaps (fee-free YES↔NO) are team volume.
- **Traction:** devnet only, test money, no real users yet. The indexer classes every wallet as team (configured), protocol (our PDAs and escrows) or outside (`indexer/src/queries.ts`); the dashboard is at [airbag-beta.vercel.app/dashboard](https://airbag-beta.vercel.app/dashboard/).

## Contact

Contact: through the hackathon platform (judges have it on the submission) · [github.com/<owner>/airbag](https://github.com/<owner>/airbag)
