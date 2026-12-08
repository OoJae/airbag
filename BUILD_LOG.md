# Build log

A dated record of what was built, and when, for the hackathon's original-work disclosure.
Pre-launch work (before the official build window opens) is marked **[pre-launch]**.

## 2026-11-19 [pre-launch]
- Research, ideation, judging and red-team process selected **Airbag**: pay-on-touch claims for Phoenix perps traders, collateralized by PREDICT pm-AMM digitals.
- Repository initialized. P0 (gates and spikes) started.

## 2026-11-20 [pre-launch]
P0 gates and spikes. Full status: [docs/P0_STATUS.md](docs/P0_STATUS.md). No commits, no transactions, no outreach sent.
- **pm-AMM spike** (`spikes/pm-amm/`):
  - Dumped the deployed mainnet ELF (deploy slot 457,158,853, sha256 `cd12a8a7…a457`) and ran it in LiteSVM 0.16.0.
  - The host math replica is bit-exact on 109 golden vectors.
  - Documented every instruction, account layout, fee and CU cost in `INTERFACE.md`; saved the IDL to `idls/pm_amm.json`.
  - Found:
    - initialize and first deposit must share a transaction;
    - pools are shallow at low odds;
    - a fee-free synthetic `mint_pair` exists;
    - accrual dominates compute.
- **Oracle spike** (`spikes/oracles/`):
  - A Full-verified Pyth post fits in one transaction (`rec2HHDD` atomic, 99K CU); `rec5EKMG` atomic records only Partial{3}.
  - Chainlink verify costs 166K CU.
  - Built a PriceUpdateV2 decoder, an offline verifier and reference `prove_touch` checks; replayed on mainnet bytecode.
- **Phoenix spike** (`spikes/phoenix/`):
  - Ran Hawkeye views on mainnet bytecode against a real trader snapshot.
  - Composed a Flight order with another instruction in one transaction.
  - Verified escrow and a user-granted `DEPOSIT_PERMISSION` (native Catch without an Ellipsis grant).
- **Calibration** (`research/calibration/`): two years of Binance 1-minute data for BTC, SOL and ETH. Produces touch vs close-beyond tables, smile (s) and loading (m) by k, an out-of-sample backtest, and event and weekend effects.
- **Monte Carlo launch gate** (`research/montecarlo/`):
  - Plan as written fails for Starter and Target at 15% leakage; passes with half seeds at λ ≥ 0.15–0.30.
  - The seed result is pending a re-run: the model treats pool value as equal to the seed.
- **Code, host-only:**
  - `crates/airbag_math` (76 tests), `crates/airbag_guard`, `crates/pm_amm_cpi`, and `programs/airbag_{rungs,vault,claims}`.
  - `cargo test --workspace`: 161 passed (217 with `--all-features`). IDLs build with `anchor idl build`.
  - Two adversarial reviews: `crates/airbag_math/REVIEW.md` and `docs/REVIEW-programs.md`, with R1–R7 fixed.
  - Not yet built for SBF: the Agave CLI is not installed.
- **Docs:**
  - outreach drafts (private correspondence, not published) and compliance drafts (`docs/compliance/`);
  - `docs/ARCHITECTURE.md`;
  - skeletons of `JUDGES.md`, `THREAT_MODEL.md` and `README.md`.

## 2026-11-25 [pre-launch]
Real program ids. No program logic changed. Nothing was deployed, no transaction was sent to any public cluster, nothing was committed.
- **Ids:** `airbag_rungs` `AirRsqwKxr5Ggo48HH5YukQAQLE6EvvSQk7SbqH6toN2`, `airbag_vault` `AirVE1A5tkzCBy4RqznqPXvVQW47um1w79mMRFXhqsB6`, `airbag_claims` `AirC5y2kifutGfwgeuz9i1G7unUDG1EvNZ4NLT3dbBxe`, replacing the placeholders. Keypairs are in `keys/programs/` (git-ignored).
- **Updated together:** every `declare_id!`, `Anchor.toml` (new `[programs.devnet]`), `airbag_guard::ids`, `CLAIMS_PROGRAM_ID`; the IDLs (`anchor idl build`); the Codama client (`pnpm --filter @airbag/sdk generate`; only ids and PDA seed bytes changed); the SDK, app and CLI constants; the localnet manifests (now `deployed`). The recorded VM fixtures were re-recorded by their own scripts.
- **SBF rebuilt** (rustup-free, platform-tools v1.54, SBPF v0), reproduced byte for byte in a clean target directory; the stack scan is unchanged. New hashes: docs/SBF_BUILD.md §3.
- **`scripts/qa.sh`: all pass**, same counts as before: host 195 / 257 / 26, clippy clean, VM 30/30 in both modes, spikes 38/38, JS 240.
- **CU re-measured** (docs/CU_TABLE.md): new PDA and ATA bumps moved instruction CU by up to ±18K (mostly ATA creation, `stage_write`, `init_vol`, create + seed). Transaction sizes and outcomes are unchanged.
- **Fresh localnet demo** (`scripts/demo/run.sh --fresh`, real ids): pass. Localnet up 84.5 s; carol (a stranger) proved bob's touch and bob got +$25.00 2.3 s after the print's publish time (block latency 1 s); `airbag verify` passed; the rung settled by the 5-checkpoint fixing at T + 123 s; the indexer reconciled the reserve with 0 unexplained; 846 s in all. Localnet stopped afterwards.

## 2026-11-25 [pre-launch] (devnet, prepared)
A devnet deployment is now a few commands from a funded deployer (docs/DEVNET.md). **Nothing was sent to devnet or any other public cluster.** The deployer holds 0 SOL; the deploy and the bootstrap are left to the lead. The only network access was read-only RPC against the public devnet endpoint. No program logic changed, and nothing was committed.
- **Collateral in the deployment context.** `AirbagContext.usdcMint` (`@airbag/sdk`) comes from the deployment manifest; the default is mainnet USDC, and `USDC_MINT` stays the mainnet constant. The keepers, the indexer, the CLI and the app take the mint from the context or the manifest. The only remaining `USDC_MINT` uses are:
  - defaults;
  - the localnet and VM deployments, whose collateral is USDC at its mainnet address;
  - two guards: the Phoenix/Ember deposit (mainnet USDC only) and the faucet (never mints USDC).
- **One manifest per cluster for every reader.** `@airbag/sdk` `parseDeploymentManifest` reads `app/public/deployments/devnet.json`, which carries:
  - program ids;
  - `usdcMint` = the team's test token dUSDC (`462PL8K7…`);
  - the devnet pins;
  - print accounts;
  - roles' public keys.

  The keepers and the indexer read it through `AIRBAG_DEPLOYMENT`, the CLI through `airbag devnet`, and the app through `NEXT_PUBLIC_CLUSTER=devnet`. A contradicting `AIRBAG_USDC_MINT` / `AIRBAG_PROGRAM_IDS` / cluster is refused.
- **`airbag devnet keys|pins|fund|mint|bootstrap|faucet|status|budget|pusher|env|rehearse`** (cli/src/devnet):
  - `--dry-run` everywhere; mainnet and testnet genesis always refused;
  - keys never printed. Role keys were created in `keys/devnet/` (git-ignored); the deployer existed already.
- **Devnet pins** (read-only, `devnet pins --write`): pm-AMM 511,269,300, rec5EKMG 491,006,444, rec2HHDD 460,336,311, HDwcJ 487,852,630, HDw2E 460,336,290, Chainlink 521,546,378, Hawkeye absent (mainnet pin kept).
  - The pm-AMM ELF on devnet is the mainnet ELF (`cd12a8a7…a457`) plus zero padding, and so are both Pyth receivers and both Wormhole receivers.
  - Guardian set 1 and the bridge configs are byte-identical; the receiver configs differ only in the governance key.
  - The Chainlink verifier's devnet ELF differs. That is accepted: rule (c) is compiled out.
- **Budget**, from the .so sizes: program rent 15.640 SOL (rungs 5.279, vault 5.936, claims 4.426), operations 1.94 SOL (fund targets sized from the rehearsal's measurements), set-up ~0.07 SOL. Fund the deployer with ~18 SOL. Steady cost: ≈ 0.29 SOL/day for the pusher and ≈ 0.07 SOL per new rung.
- **Keepers** refuse to start on devnet or mainnet without `HERMES_API_KEY` (exit 4).
- **Pusher.** `airbag devnet pusher` keeps the app's print accounts fresh from Hermes.
- **Faucet.** The indexer serves `POST /v1/devnet/faucet` on devnet only (rate-limited per wallet and IP; admin key = dUSDC mint authority). The app's wallet menu shows "Get test dUSDC" on devnet.
- **Tables:** `suiteTables()`. The repository has no generator from research/calibration/out to on-chain `TablesParams`.
- **scripts/devnet/:** `build.sh`, `deploy.md` (the exact `solana --url devnet program deploy …` commands, by hand), `run.sh`, `.env.devnet.example`.
- **Rehearsal** (`airbag devnet rehearse`, a local validator whose dependency ProgramData headers carry the devnet slots, no USDC): passed in every run, 84–107 s. It covers:
  - pins; mint and bootstrap (each dry run, run, idempotent re-run); faucet;
  - the rung-factory creating the 8 year-end Hit Board rungs under `PolicyParams::DEFAULT`;
  - a tester's $10 buy paid in dUSDC (503 B, 926K CU);
  - the archivist; the indexer's faucet (200, then 429); the keepers' Hermes refusal (exit 4).
- **Read-only against devnet:** `devnet pins` ok, `devnet status`, `devnet mint --dry-run` (3 txs) and `devnet bootstrap --dry-run` (1 fund + 15 bootstrap txs, warnings: not deployed yet).
- **QA after the change:**
  - `scripts/qa.sh`: all pass. Host 195 / 257 / 26, clippy clean, VM 30/30 in both modes, spikes 38/38. No Rust changed.
  - JS 272: SDK 39, archivist-prover 45, rung-factory 27, indexer 48, CLI 28, app 85.
  - app lint and `prove --replay` pass.
- **Fresh localnet demo** (`scripts/demo/run.sh --fresh`): pass in 801 s.
  - The localnet bootstrap is unchanged: the same 12 transactions with the same sizes and CU, collateral USDC at its mainnet address.
  - carol proved bob's touch: +$25.00, 2 s after the print's publish time.
  - `airbag verify` passed; the rung settled by the fixing at T + 124 s; the indexer showed 0 unexplained reserve.
  - Localnet stopped afterwards.

## 2026-11-25 [pre-launch] (calibrated pricing tables)
The on-chain pricing tables now come from the calibration (docs/TABLES.md). `airbag devnet bootstrap` stages them by default; the localnet keeps the suite's tables unless `--tables calibrated`. **Nothing was sent to any public cluster**; no program logic changed; nothing was committed.
- **What the table is:** `TablesParams.path_mult_e4` / `smile_e4` = `fill(4, 2, 4, 4)` = asset (SOL 0, BTC 1, ETH 2, 3 unused) × direction × horizon bucket × **distance** bucket, one EWMA half-life, m ≥ 1, the dearer neighbour within 10 % of a boundary. There is no class axis and no k axis, and the event σ multiplier becomes a flat add-on.
- **Refit** (`research/calibration/onchain_fit.py` → `out/onchain_fit.json`): the calibration's own s / m estimators, on the same Binance caches, at the on-chain keys and one σ̂ (168 h half-life). It covers three window families (to-Monday, weekday, all) and stores sufficient statistics on an s grid. It reproduces `k_tables.json`'s "all" 24 h / 52 h rows to 5e-6, and `--check` re-runs it byte for byte.
- **Generator** (`research/calibration/to_tables.py`, constants in `tablespec.py`). Per cell, m covers every reliable sub-bin and bin point, plus the thin-cell loading (1.40/1.30, the calibration's rule) and the GBM floor for up barriers (REVIEW P3); s minimises the over-charge. Empty cells take the dearer neighbour × 1.25 (2 cells). FOMC/CPI add-ons are 33 / 34 bps (dates unverified). Provenance includes source hashes, cache hashes and the `update_tables` params hash.
- **Outputs:**
  - `tables/launch-v1.json`, the canonical launch table: params hash `7741f92b…`, half-life 168 h, horizons 24 h / 60 h / 8 d / 400 d, distances 3 / 7 / 14 / 100 %, λ 0.30;
  - `tables/launch-v1-universal.json`, valid for any rung: for the ladder endgame from 2026-12-29 06:00 UTC, or a guardian pause then;
  - `tables/launch-v1.md`.
- **Layout sweep:** 9 candidates (half-life 48–336 h, horizon and distance bounds). Price ÷ empirical touch on the weekend-cover creation states was 1.90 at 48 h and 1.52 at 168 h; on the ladders, 1.59 and 1.40.
- **Validation** (`airbag tables validate`, WASM quote engine, `tables/launch-v1.validation.md`): PASS.
  - Both tables pass `validate_tables` (686 B Borsh). Engine vs generator model: max |ΔD*| 3.6e-8.
  - Every Recoverable-first rung, at creation at σ̂ p10/p50/p90 and over its sellable life (486 points), is at or above every reliable empirical touch rate. The worst is +33 % after λ, on the ladder endgame under the universal table.
  - Every cell's historical pairs are priced ≥ 1.077× their touch rate (+40 % after λ). Sweep: 1,883 sellable points, 0 flagged.
  - 23 deep (k ≥ 1.75) launch bins are below **thin** point estimates. These are reported, not failed.
  - Typical over-pricing is 1.5–1.7× before λ, the cost of one (m, s) per distance cell.
- **CLI** (`cli/src/tables/`): `airbag tables validate|show`, `airbag devnet tables` (stage, `update_tables(active + 1)`, `activate_tables`), `--tables calibrated|universal|suite|FILE` on both bootstraps, and a `validate_tables` port.
- **Tests:** generator 20 (determinism, shape, bounds, thresholds, provenance, presets match; also a `tables-gen` suite in `scripts/qa.sh`); CLI +5 (33).
- **Rehearsal** (`airbag devnet rehearse`): passed in 112 s.
  - v1 = launch-v1, accepted by `update_tables`.
  - `devnet tables` rolled v2 (2 `stage_write`, `update_tables`, `activate_tables`).
  - The 8 year-end rungs were created against it, and a tester's $10 BTC Hit Board buy landed at $9.54.
  - Everything was stopped afterwards.
- **QA after the change** (`scripts/qa.sh`): all pass.
  - Host 195 / 257 / 26, clippy clean, VM 30/30 in both modes, spikes 38/38. No Rust changed.
  - The new `tables-gen` suite (`to_tables.py --check` and 20 tests) passes.
  - JS 277: SDK 39, archivist-prover 45, rung-factory 27, indexer 48, CLI 33, app 85.
  - App lint and `prove --replay` pass.

## 2026-11-25 [pre-launch] (P1 off-chain close-out: table close-out, re-anchor budget, warming up, Kora, active tables)
The remaining off-chain items of docs/QA-p1.md §8 (3 and 4) and the indexer's tables roll. **Nothing was sent to devnet or mainnet**; no program, crate, `tables/` or `cli/src/tables/` file and no generated client changed; nothing was committed.
- **Keepers: lookup-table close-out** (`keepers/archivist-prover/src/kit/closeout.ts`, kit migration `kit-002`).
  - Each keeper deactivates its own tables once their rung is finished: settled, past its proof deadline (never during an outage), no open claim left, and for the factory final-locked and collected.
  - It waits 10 min idle, and never while one of its own transactions in flight uses the table (the sender now records each transaction's tables and fee).
  - The table leaves both keepers' lookups first (`AltManager.retire`, `refreshKnown` each tick). It is closed only once its deactivation slot has left SlotHashes (D + 513 without skipped slots), and the rent goes back to the owning wallet.
  - State is re-derived from the chain on each pass (getProgramAccounts by authority plus the store's tables), so it is idempotent and restart-safe.
- **Keepers: re-anchor budget** (`keepers/rung-factory/src/budget.ts`, migration `factory-002`).
  - Per rung and rolling hour: 30 transactions, 30M CU, 0.001 SOL; 0.005 SOL for all rungs; 2 × the per-rung caps for crashed rungs.
  - Opportunistic steps at most every 20 s; exponential back-off after lost re-pricing races.
  - Metrics `airbag_factory_reanchor_*` and the alarm `airbag_alarm{kind="reanchor_budget"}`. The defaults are in every shipped schedule and `scripts/localnet/grid.json`.
- **Keepers: two fixes found on the localnet.**
  - The prover paid for a copy of the factory's rung table when a buy came less than 5 min after its last table scan. It now re-scans every 10 s while a rung with claims has no known table, and makes its own only 15 s before the claims arm.
  - After a tables roll, no rung table holds the new Tables account, so the app and `airbag buy` refuse every rung. The factory now extends its live rung tables once per version.
- **App.**
  - "Warming up": a level whose table's `last_extended_slot + 1` is above the finalized slot is not offered and the buy refuses to sign. The hub re-reads the finalized slot until the state clears by itself, and now re-discovers rungs on each reload (before, a new rung stayed invisible until a page reload).
  - Kora: sponsored sends already shared the direct path's rebroadcast loop. But both lost the blockhash lifetime when they decoded the signed bytes, so neither detected expiry. Fixed (last valid block height, or `isBlockhashValid` for a blockhash Kora put in).
  - The hub follows `Config.active_tables_version`, and the dashboard shows the active / staged version.
- **Indexer:** follows `Config.active_tables_version` (plus `active + 1` and every staged version) instead of a fixed Tables v1; adds `/v1/tables`, a `tables` summary in `/v1/status` and `/v1/dashboard`, and `airbag_tables_*` gauges.
- **Tests:** archivist-prover 53 (+8: close-out 6, fresh-rung tables 2), rung-factory 35 (+8: budget 7, tables roll 1), indexer 54 (+6), app 95 (+10, plus 1 opt-in localnet test).
- **SDK:** `CU.collect` 90K → 150K. The collect after an expiry must re-create the vault's NO ATA (`init_if_needed`, O11); it used 94,422 CU on the localnet and had failed at the 90K limit every 20 s. Found by the close-out, which kept the rung's table while that collect was pending.
- **Local validator** (one fresh `airbag localnet up`, keepers with close-out idle 60 s; docs/QA-p1.md §8.1):
  - **Close-out.** 4 tables deactivated after their rungs finished (the prover's claims table and its rung-table copy 60 s after the expiry; the factory's two rung tables after the post-expiry collect). All 4 were closed at the first pass after the slot-hashes cool-down (D + 514 for the factory's BTC table), returning 0.0285 SOL (`3uobbjhV…`, `3uvCCKS3…`, `53uxAkdw…`, `4roKQthk…`).
  - **Warming up** seen through the app's hub: 17.3 s / 33 slots for a new rung, and 17.3 s / 32 slots after a tables roll. The confirmed slot passed the extension after 0.4–0.8 s, so preflight would already have passed.
  - **Roll** (`update_tables(2)` + `activate_tables`): the factory extended 11 live rung tables, and the indexer showed v2 active and v1 superseded.
  - **Budget.** A 9-minute rung capped at 30 transactions; the budget alarm fired; 157 `tx` / 65 `interval` / 1 `backoff` holds in 6 min.
  - **Open finding:** a crashed-rung post + re-anchor used the whole 0.9M `CU.reanchor` (not changed: owner's call).
  - The localnet was stopped afterwards.
- **Rehearsal** (`airbag devnet rehearse`, local devnet-shaped validator) with the new keepers and SDK: passed in 147 s; everything stopped afterwards.
- **QA after the change** (`scripts/qa.sh`, `scripts/.qa/20261125T103815Z/`, and again after the `CU.collect` change in `scripts/.qa/20261125T114832Z/`): all pass. Host 195 / 257 / 26, clippy clean, VM 30/30 in both modes, spikes 38/38, `tables-gen`, build, typecheck, app lint, `prove --replay`. JS 309 (+1 skipped, the opt-in localnet test): SDK 39, archivist-prover 53, rung-factory 35, indexer 54, CLI 33, app 95.

## 2026-11-25 [pre-launch] (format-v2 pricing tables, implemented)
The pricing tables are re-keyed by k (σ̂-sigmas to the barrier) with a class axis (to-Monday or other, from the rung's `end_ts`), end to end: programs, WASM engine, SDK, keepers, indexer, app and CLI (docs/TABLES.md "Format v2", V2.1–V2.11). Format v1 is retired with no legacy decode path. **Nothing was sent to devnet or mainnet** (local validators only); nothing was committed.
- **Math and guard.** `airbag_math::pricing::DigitalParts` computes `ln(S/B)` and `√(τ/yr)` once; the k keys (`TableKeys`: k, and the ends with the print moved ±10 bps of log-price) and D\* come from the same parts, and D\* stays bit-identical to `digital_below_lut` / `digital_above_lut` (property test). `airbag_guard::pricing::table_keys` / `dstar_parts`.
- **Programs.** `TablesParams` 2,208 B (`[asset 4][class 2][dir 2][horizon 4][k 8]`, `k_bounds_e4`, `k_margin_lp_bps`), the grids boxed on the heap (the plain arrays overflowed the 4 KB SBF frame by 448 B and 2.8 KB); `Tables` 2,236 B, `Stage` 2,254 B (tables staged in 4 chunks). `validate_tables` has the ten V2.6 bounds, including the k (≤ 1.25×) and horizon (≤ 2×) smile smoothness. `rung_class`, `k_bucket`, `table_entry(…, class, …, k_lo, k_hi)`. The buy gate and the vault's `oracle_anchor_z` (`seed_rung`, `reanchor`) share the lookup.
- **Clients.** WASM op `table_keys`; IDLs and the Codama client regenerated; SDK `rungClass`, `kBucket`, `tableEntry`, `gateEntry`, `engine.tableKeys` (the SDK computes no k in floating point), `Ticket` carries `cls` and the k keys. Rung-factory `seedPlan` / `placeSellable` / re-anchoring, the archivist's test support, the indexer's fixture recorder and the app's VM tooling use `gateEntry`. `CU.reanchor` 0.9M → **1.1M** (docs/CU_TABLE.md §1).
- **CLI.** `tables/launch-v2.json` is the default for `airbag devnet bootstrap` and `--tables calibrated`; `suiteTables()` has the v2 shape; `airbag tables validate` checks `validate_tables`, the params hash, the golden vectors and prices the validation's points through the engine against the generator's float model; a v1 file is refused.
- **Retired.** `tables/launch-v1*` removed from `tables/`. They were never committed, so they are kept byte-identical (gzipped) in `research/calibration/archive/launch-v1/` for the format study's baseline A only.
- **Tests.** Rust: the `DigitalParts` bit-identity and k-key property tests, the golden vectors in `airbag_guard` (keys, σ_eff, D\*, anchor z) and `airbag_rungs` (class, ranges, entry, params hash), every V2.6 bound, the class flip; VM: `tests/litesvm/tests/tables_v2.rs` (every bound through `update_tables`, the 4-chunk stage, the class flip at Monday 00:00 ± 1 s, the k-boundary dearer entry) and `cu.rs::reanchor_on_a_crashed_rung`; WASM vectors (the 12 golden cases + 5 edges); SDK golden test; CLI tables tests rewritten for v2; indexer fixtures and the SDK VM buy fixture re-recorded. **Golden vectors 12/12 bit-exact in Rust, the WASM module, the SDK and the CLI validation.**
- **Builds** (docs/SBF_BUILD.md §3, §6): rungs 764,472 B `0a18eaca…7530`, vault 856,208 B `b5bd7750…7048`, claims 640,752 B `bd7fad01…3a27`; devnet-feature rungs `58746657…0e75`; no stack diagnostic (the deepest new frame 2,824 B); a clean rebuild in a fresh target directory reproduced the three hashes. Program rent 15.75 SOL (+0.11).
- **CU** (docs/CU_TABLE.md): `buy_claim`, `seed_rung`, `reanchor` +19.6–21.4K (k keys ≈ 13K, the larger `Tables` decode 7.2K); `vol_sample` and `prove_touch` +7.2K; `update_tables` 36.6K → 102K; `activate_tables` / `cancel_tables` +42.4K. No transaction grew. A crashed-rung re-anchor measured 0.783M in the VM; 116 localnet post + re-anchors 0.41–1.009M.
- **WASM validation on the real build** (`tables/launch-v2.validation.md`): PASS. Engine = generator to 1.4·10⁻⁵ on every summary figure (launch median 1.122, p90 1.521; sweep 1.125 / 1.575; 0 below a reliable rate), max |ΔD\*| 2.4·10⁻⁸ over 1,866 points, 0 entry differences.
- **QA** (`scripts/qa.sh`, `scripts/.qa/20261125T124502Z`): all pass. Host 201 / 263 / 29, clippy clean, VM 35/35 in both modes, spikes, `tables-gen`, build, typecheck, JS (SDK 41, archivist 53, indexer 54, app 95 + 1 skipped, CLI 33, rung-factory 35), app lint, `prove --replay`.
- **Local validator** (docs/QA-p1.md §9): a fresh `scripts/demo/run.sh` passed in 808 s (bob paid $25 by carol 1.8 s after the print, verified, settled NO by the fixing, collected, indexed). Two earlier runs failed, not on format v2: the re-anchor budget throttled the 9-minute demo rung (the demo's schedule now lifts it for its run), then BTC moved the demo rung's D\* under 1 %. A tables roll (the suite's v2 table → the calibrated `launch-v2` as version 2): the factory extended 10 rung tables within 10 s, the app saw a table warm up for 15.3 s, the indexer showed v2 active and v1 superseded, and a $10 Hit Board buy landed at the v2 price.
- **Rehearsal** (`airbag devnet rehearse`): passed in 83 s; bootstrap on `launch-v2` (4 table chunks), `devnet tables` rolled it as version 2, 8 rungs, a tester's $10 buy at 5.65 dUSDC.
- **Open:** `k_e4` is not emitted in `ClaimBought` (docs/TABLES.md V2.11); a roll that changes the smile moves every rung's anchor at once (two ladder levels stayed outside the band without vault inventory or dry powder); the 336 h half-life question stays open.
- Everything was stopped afterwards.

## 2026-11-25 [pre-launch] (tables hardening V2.12–V2.18, implemented)
A cold review raised three spec-level concerns about format v2; docs/TABLES.md V2.12–V2.18 decided them, and this pass implements them in the programs, the guard and math crates, the WASM engine, the SDK, the keepers, the app, the CLI and the generator. Nothing was sent to devnet or mainnet.
- **Pool anchor (concern 1):** a separate anchor grid (`anchor_smile_e4`, k and horizon nodes) interpolated bilinearly in (τ, k) at the print's own k for `seed_rung`, `reanchor` and the buy's pool band; the premium keeps the bracket's dearer entry. Anchor jumps above `max_dz` at k boundaries 68/294 → 0 and at horizon boundaries 126/240 → 0; leakage proxy per rung life 0.42/0.61/1.34/0.85 → 0.062/0.067/0.100/0.060 × pool value; cell bias median 2.3 % → 0.01 %.
- **Print window and margin (concern 2):** `buy_max_staleness_s ≤ 8` (`validate_config`; default 8, was 5, which would have refused ~96 % of mainnet buys), buys/seeds/re-anchors accept ≤ 2 s of future skew; `k_margin_lp_bps` 25 (floor 25, a compile-time constant); m steps ≤ 1.5× along k (12 cells raised, max × 1.41). Launch median 1.122 → 1.147 (p90 1.521 → 1.561), sweep 1.125 → 1.159; 0 below a reliable rate.
- **Up rungs (concern 3):** `buy_claim` and `seed_rung` refuse an up rung at v̂·s_max² ≥ k_lo (F = 2), `SmileNotMonotone` (claims 6025, vault 6027); `reanchor` still runs; the factory steps such a barrier away. 0 validation rows trip it.
- **Nits:** class = to-Monday only for a window ≤ 8 d (`Rung.created_at`); the k sentinel 65,535; the σ̂ grid note; the 100,000-point differential test in `scripts/qa.sh` (`tables-diff`, 0 mismatches).
- **First tables activation at once** (`activates_at = now` while no version is active), with an activation-time guard so a version staged before that cannot later skip the timelock. The mainnet rehearsal activates v1 at once and refuses v2 before `staged_at + 72 h`; docs/MAINNET.md's timeline is variant B.
- **Layout:** `TablesParams` 3,264 B, `Tables` 3,292 B, `Stage` 3,310 B, 6 staging chunks; `tables/launch-v2.json` params hash `18498b7a…36f1`; 15 golden vectors, bit-exact in Rust, the WASM module, the SDK and the CLI validation (PASS).
- **Builds** (docs/SBF_BUILD.md §3): rungs 772,944 B `4db4a2bb…978d`, vault 868,024 B `e1191826…987f`, claims 652,816 B `14367fbc…8124`; devnet-feature rungs `0827e446…822e`; no stack diagnostic; a clean rebuild reproduced the hashes. Program rent 15.97 SOL.
- **CU** (docs/CU_TABLE.md): `buy_claim` +22K (0.393–0.480M; 0.84–0.95M with accrual), `seed_rung` / `reanchor` +5–6K, `update_tables` +52K, `activate_tables` / `cancel_tables` +28.5K; no transaction grew.
- **QA** (`scripts/qa.sh`, `scripts/.qa/20261125T161838Z`): all pass. Host 204 / 266 / 31, clippy clean, VM 38/38 in both modes, spikes, `tables-gen`, `tables-diff`, build, typecheck, JS (SDK 41, archivist 53, indexer 54, app 95 + 1 skipped, CLI 58, rung-factory 37), app lint, `prove --replay`.
- **Local validator** (docs/QA-p1.md §10): `scripts/demo/run.sh --fresh` passed twice (821 s, 769 s): buys at the hardened price, bob paid 2.1 s after the print, verified, settled by the fixing, collected, indexed.
- **Rehearsals:** `airbag mainnet rehearse` 21/21; `airbag devnet rehearse` 16/16.
- Everything was stopped afterwards.
- **Canary:** the 2 h rungs stay sellable; the 25 bps margin prices them at a median 1.19× their own bucket at creation (docs/MAINNET.md §7).

## 2026-12-06 19:34 UTC (Railway packaging for the devnet deployment)
Packaging only: no Railway project, service or variable was created, nothing was deployed, and nothing was sent to devnet or mainnet. docs/DEPLOY_RAILWAY.md has the details.
- **Files (new only):** `Dockerfile` (one multi-stage image for app, indexer, archivist, factory and pusher; `AIRBAG_SERVICE` picks the service), `.dockerignore`, `scripts/railway/` (`start.sh`, `keys.mjs`, `serve-static.mjs`, `provision.sh`, five `<service>.env.example`), `docs/DEPLOY_RAILWAY.md`.
- **Keys:** each role key is passed as a variable `AIRBAG_KEY_<ROLE>`, holding the JSON of `keys/devnet/<role>.json`. `keys.mjs` checks it against the manifest's roles, writes a 0600 file in the container and prints public keys only. The variables are unset before the service starts.
- **Local test (clean export of pre-hackathon-2026-11-25):**
  - The image is 448 MB (452 MB with the app export) and needs no Rust: the committed WASM is used.
  - The indexer served `/health` and `/v1/tables` against devnet, read-only.
  - The static app served the live devnet build.
  - The keepers exited 4 and the pusher exited 1 without `HERMES_API_KEY`, as expected.
- **Found:**
  - The indexer does not stop on SIGTERM while it drains its queue.
  - The faucet takes the client IP from the first `X-Forwarded-For` entry.
  - The CLI needs `programs/` and `Cargo.toml` to load.
  - In a live build without `NEXT_PUBLIC_GEO_URL`, `?geo=` passes the geofence.
  - Config as Code is closed to new Railway services.
  - The workspace has already used its $5 of included usage this billing period (on other projects).

## 2026-12-06 20:32 UTC (the Hermes-free "mirror" price source for devnet)
In-window. The owner has no Pyth Hermes key, so devnet gets its prints from mainnet's own posts. Mainnet was only read (public RPC). The measured posts went only to a throwaway local validator. Nothing was sent to devnet or mainnet, and nothing was committed. docs/DEVNET.md §8.1 has the runbook.
- **Mirror** (`keepers/archivist-prover/src/kit/mirror.ts`).
  - It watches mainnet's Pro push accounts for BTC and SOL (`pyt2F414…`, Full, every 5 s at publish times ≡ 4 mod 5): `getMultipleAccounts` every second, or `accountSubscribe` with `MAINNET_WS_URL`.
  - On each new publish time it finds the posting transaction (`getSignaturesForAddress` at the account's `posted_slot` → `getTransaction`) and takes the message and Merkle proof.
  - It re-assembles the round's VAA. The Pro poster writes it into a fresh `EncodedVaa` account: byte 0 at creation, the rest with the SOL post; the BTC post only cites it, so the SDK's `extractPrints` found nothing there.
  - It checks the Merkle path to the VAA root with its own keccak-256 (checked against @noble/hashes), then emits each (feed, publish time) once to every listener.
  - Requests go through one token bucket (3/s, burst 5), with back-off on 429 (1 → 10 s), a 5 s timeout and one hedge after 1.5 s.
- **Fan-out.**
  - (a) `airbag devnet pusher --source mirror` (or `AIRBAG_PRINT_SOURCE=mirror`) posts each print Full through rec2HHDD into the manifest's print accounts as soon as it is postable: one post in flight per asset, latest wins, never older over newer. It serves the prints on 127.0.0.1:8789 (`kit/mirror-relay.ts`: SSE + JSON).
  - (b, c) The keepers (`AIRBAG_PRINT_SOURCE=mirror`, `AIRBAG_MIRROR_URL` for the relay, else mainnet directly) book every print as source `mirror` for proofs, fixings, seeds, re-anchors and the archive. The factory sends seeds and re-anchors on prints ≤ 5 s old (was 3 s).
- **Start without Hermes.** On devnet with `AIRBAG_PRINT_SOURCE=mirror`, `run`/`once` no longer need `HERMES_API_KEY`. The refusal message now names the option. Mainnet is unchanged: it still needs the key, and the mirror is refused at config load. With both the mirror and a key, Hermes serves only `at(t)` (the exact seconds), about 2 requests a minute.
- **App.** A buy refused with StalePrint (7008) or FuturePrint (7007) is retried once with a fresh blockhash and a fresh print wait. This needs a second wallet approval; the ticket says why. If the retry is refused too, the app says so plainly (`withPrintRetry`, `lib/chain/trade.ts`).
- **Not solved: the volatility sampler.** `vol_sample` needs the print published exactly at each 60 s grid point (prev = publish − 1). The push feeds publish at ≡ 4 (mod 5), so no mirrored print crosses one. Public Hermes and Benchmarks answered 401 without a key (checked 6 Dec). Mainnet's Pyth receivers carry ~87 posts/min in all (rec2HHDD 65, rec5EKM 22), too few to find an exact-second BTC and SOL print every minute. A mirror-only devnet therefore cannot start σ̂, so it seeds and sells nothing. The fixes are a Hermes key used only for `at(t)`, or a devnet-only `vol_sample` relaxation in the programs (not made: another owner).
- **Measured** (`airbag devnet mirror-measure`). Four 12-minute runs on the lead's network, reading the public mainnet RPC and posting into a local validator with the mainnet rec2HHDD/HDw2E bytecode and guardian set 1. 812 posts, none refused; 190/190 read-backs Full.
  - **Postable** (mainnet publish time → signed payload checked) p50 3.5–3.9 s. p90 7.4 s in the best whole run, 8.5–9.6 s in two others, and 17.2 s in a run during a link outage (3/10 plain `getSlot` calls timed out).
  - In the 15 minutes in which ≥ 22 of 24 prints arrived: p50 3.4 s, **p90 6.5 s**, max 15.6 s; age at landing p50 4.1 s, p90 7.3 s.
  - The floor is mainnet's pusher: the account is visible at p50 2.6 s and p90 4–6 s after publish. The rest is this link's timeouts.
  - **Age when posted** = postable + ms.
  - **Requests:** 66–95/min polling, 82/min on a websocket that reconnected 10 times; 6 × HTTP 429 in 49 min. The p90 ≤ 7 s target is therefore not met over whole runs from this network. docs/DEVNET.md §8.1 has the table.
- **Tests.** keepers `mirror.test.ts` 23 (on one real mainnet round recorded as fixtures); CLI `mirror.test.ts` 6; app `print-retry.test.ts` 4. Other results: archivist-prover unit 75/75, rung-factory unit 40/40, CLI 64/64, app 109 (+1 skipped); the VM suites were not re-run.

## 2026-12-06 17:15 UTC → 2026-12-07 UTC (phase 3b hardening, docs/TABLES.md V2.19) [in-window]
In-window work, separate from the pre-hackathon work of 19–25 Nov. Two independent reviews of V2.12–V2.18; every item verified against the code and decided by the coordinator. Nothing was sent to devnet or mainnet; nothing was committed. Spec: docs/TABLES.md V2.19 (design delta written first, 17:25 UTC).
- **Programs** (all three rebuilt; IDLs unchanged):
  - S1: a Monday-00:00 rung of frozen class OTHER, in its last 8 d + the 10 % horizon margin (8.8 d), prices its premium from the dearer (m·D\*, exact integers) of its OTHER and to-Monday entries; the up refusal uses the larger s; the sales band must hold on both D\*s; the anchor keeps the frozen class (`logic::premium_alt_class`, `premium_entries`, `airbag_guard::pricing::premium_entry`, `check_sales_band_entry`; `buy_claim`, `oracle_anchor_z`). **Deviation:** not applied to frozen to-Monday rungs (weekend/weekly cover), which would have raised their price ≈ 16–25 % for no risk reason (V2.19 S1).
  - S2: `MIN_K_MARGIN_LP_BPS` 25 → 27 (the buy window is 11 s of whole-second publish times; P(range > 27 bps) = 0.51 % at σ 1.5).
  - S3: `tables_eta` for the first version = now + min(timelock, `FIRST_TABLES_DELAY_S` = 1 h) (devnet, timelock 0: immediate).
  - S5: `logic::buy_max_staleness_s` caps the staleness at 8 s at the gate (`buy_claim`, `oracle_anchor_z`). S6: `validate_config` requires `max_dstar_bps ≤ MAX_DSTAR_BPS` = 5,000. C7: stale "5 s" comments.
  - D1 (devnet feature only): `vol_sample` takes a print with t_k ≤ publish ≤ t_k + 10 as grid point t_k's sample (mirrored Pro push prints never cross a grid point). The deploy build is byte-identical with and without it. The rung-factory picks such a print on devnet (`vol.gridToleranceS` 10, earliest print in [t_k, t_k + 10] when none crosses). The vault's σ breaker is not covered (no devnet feature in the vault).
- **Tables:** `tables/launch-v2.{json,md}` regenerated (generator 2.2.0, k margin 27, Borsh sha256 `8495e231…`): launch median 1.152 (was 1.147), p90 1.588 (1.561); sweep 1.162 / 1.684; 0 below a reliable rate. Golden vectors 15 → 17 (two S1 cases) with an independent 60-digit Decimal reference for σ_eff, D\* and z in `golden_v2.py` (C3; worst D\* error 1.5·10⁻¹²). WASM validation PASS, 17/17.
- **WASM + SDK:** op `premium_entry`; `gateEntry` (premiumCls, dstar, dstarLo/Hi, alt), `premiumAltClass`, `inSalesBandFx`, `entryInSalesBand`, `buyPrintChecks` (C2: conf and the time window), `buyMaxStalenessS`, `tables.ts` (S4 effective ETA). Both WASM modules now built with `--remap-path-prefix` (no local paths).
- **Off-chain** (helper): C1 (factory never shifts a Monday-00:00 end on 6038; re-plans other shifts; `adopt()` accepts them), C2 (app preflight refuses a stale/future/wide print; conf passed everywhere), C6 (exact band compare in the factory and the app), S4 (indexer `effectiveActivatesAt`, app, CLI), S3 (bootstraps, `mainnet rehearse` checks the 1 h window, `--wait-eta`).
- **Tests:** `diff_v2.py` 110,000 points incl. 10,000 S1, 0 skipped (C5: near-bound keys verified exactly), 0 mismatches; new `tests/xcheck` (C4: on-chain Rust vs dist SDK vs Python, 128,444 cases, 0 mismatches) in `scripts/qa.sh`.
- **Builds** (docs/SBF_BUILD.md §3): rungs `7cf52849…`, vault `b01cbbbb…`, claims `cf04d58a…`, devnet-feature rungs `96f627ad…`; a clean rebuild into empty target directories reproduces all four.
- **QA (2026-12-07 00:33 UTC):** `scripts/.qa/20261207T003351Z`, 19/19 steps PASS (host 208 / 270 / 34, clippy clean, VM 38/38 both modes, tables-gen, tables-diff, xcheck, JS SDK 46, archivist 76, indexer 61, app 109 + 1 skipped, CLI 64, rung-factory 43, typecheck, lint, replay). Localnet demo `--fresh` 00:38 UTC: PASS in 795 s (buy, payout 1.9 s after the print, 5-checkpoint settlement 121 s after T, collect, indexer). `airbag devnet rehearse` 00:52 UTC: 16/16 in 117 s. `airbag mainnet rehearse` 00:54 UTC: 19/19 in 27 s (the 1 h first-tables window checked; activation pending without `--wait-eta`). All local; every validator and keeper stopped.

## 2026-12-07 UTC (phase-3b review fixes, docs/TABLES.md V2.20) [in-window]
In-window. An independent review of V2.19 (S1–S7, C1–C7, D1) found F1–F5; each was reproduced and fixed. Nothing was sent to devnet or mainnet; nothing was committed. Spec: docs/TABLES.md V2.20.
- **F1 (pricing, claims program).** V2.19 S1 picked one entry (the larger floor m·D\*) for a Monday-ending OTHER rung in its last 8.8 d; at a fill above both D\*s the entry with the larger floor could have the smaller m, and the premium fell below the frozen-only one (the reviewer's SBF state: 23.92 against 27.50 USDC, −13.0 %). Now `M = max(m_f, m_a)` and the floor `⌈max(D*_f·m_f, D*_a·m_a) / M⌉`, exact in the premium's own fixed point and rounded up: the dearer of the two entries' premiums at every fill (`airbag_guard::pricing::dearer_entry`). Property test on the charged totals, 200,000 cases (49,423 mixed): never below the pre-S1, the V2.19 S1 or the to-Monday premium, at most one base unit above the dearer. Mirrored in the WASM (`premium_entry`, `buy_quote` takes the floor), the SDK (`gateEntry`, `ticketQuote`: app quote, CLI buy, factory `seedPlan`), `c8.py`, `golden_v2.py` (19 vectors, 2 new mixed cases), `diff_v2.py` (exact floor check), `tests/xcheck`.
  - Reviewer's repro on SBF (100 cover, print 0.09 z below the pool): pre-S1 27.501, V2.19 23.923, **V2.20 27.501**; 60 cover 16.892 / 14.734 / **16.892**; at the pool's anchor 26.783 / 26.959 / **26.959**.
  - S1 reference rows (477 points, 129 mixed): at the floor V2.20 = V2.19 (×touch median 1.46, p90 2.24, 0 below reliable); at the anchor fill V2.19 was below pre-S1 at 4 points (min ×0.97), V2.20 at 0; at 0.10 z above the anchor 19 points (min ×0.84) → 0.
- **F3 (VM).** `World::gate` now prices `premium_entries` + `premium_entry` like `buy_claim`; new SBF test `tables_v2.rs::s1_premium_is_the_dearer_of_both_entries` (claim == replica quote; ≥ pre-S1 and V2.19). S1 CU: `buy_claim` own 202,232 vs 179,828 on a control rung (+22.4K), tx 468,084 vs 445,210 (docs/CU_TABLE.md).
- **F4 (QA).** `scripts/qa.sh` builds `clients/ts/vm-bridge` (`--offline`) every run and exports `AIRBAG_REQUIRE_VM=1`: every VM suite (SDK, app, archivist, factory, CLI replay) fails instead of skipping without the bridge.
- **F5 (keepers).** The mirror relay client drops a print whose signed feed id is not `FEED_IDS[asset]`; unit test in `mirror.test.ts`.
- **F2 (docs only).** D1 lets a cranker choose among every Full print in [t_k, t_k + 10] (~11 per grid point with 1 s signed prints), not the mirror's two; σ̂ bias ×0.83–×1.22 (×0.91–×1.09 with mirror prints only), devnet only. docs/TABLES.md D1 and docs/DEVNET.md §8.2 corrected; the 10 s tolerance is kept.
- **Builds** (docs/SBF_BUILD.md §3): rungs `7cf52849…` (unchanged), vault `c4c5ad41…` (868,904 B, same size; no vault source changed: it links the edited `airbag_guard::pricing`), claims `0a3a4ea8…` (658,672 B, +1,128), devnet-feature rungs `96f627ad…` (unchanged); a clean rebuild into empty target directories reproduces all four (194 s); IDLs byte-identical; `Cargo.lock` unchanged. Devnet rent 16.0219 SOL (+0.0079). WASM `555a4470…` (291,150 B).
- **QA (2026-12-07 01:56 UTC):** `scripts/.qa/20261207T015657Z`, **20/20 steps PASS** (host 211 / 273 / 34, clippy clean, VM 39/39 both modes, tables-gen, tables-diff 110,000 points 0 mismatches, xcheck 128,444 cases 0 mismatches, vm-bridge, JS SDK 46, archivist 77, indexer 61, app 109 + 1 skipped, CLI 64, rung-factory 43, typecheck, lint, replay). The first run (`20261207T015204Z`) failed two steps, both fixed before the re-run: `tables-gen` (the `c8.py` sha in the tables' provenance; the params are byte-identical, Borsh `8495e231…`) and `pnpm-test` (the CLI golden count 17 → 19, `tables validate --write` refreshed the report; and a pre-existing failure from the commit "Devnet schedule for the judging period": the rung-factory test's list of shipped schedules lacked `devnet-live.json`). Off the S1 path the VM CU moved by +2–3 CU per `buy_claim` only.
- **`airbag devnet rehearse` (02:00 UTC, local validator only):** 16/16 in 98 s; the on-chain bytes match `96f627ad…` / `c4c5ad41…` / `0a3a4ea8…`; the validator was stopped.

## 2026-12-07 07:38–09:30 UTC (devnet deployment) [in-window]
In-window. The first live deployment: the three programs on devnet, bootstrapped, and the backend started.
- **Devnet takes SBPF v3 only.** The deploy of the v0 rungs build wrote its buffer, then failed in `DeployWithMaxDataLen` ("invalid account data for instruction"): devnet activated SIMD-0500 ("Disable deployment of SBPF v0, v1 and v2 programs", epoch 1224); mainnet has not. The same V2.20 sources build with `--arch v3` and no code change (`scripts/devnet/build-v3.sh`): rungs (devnet feature) `039335cf…` 728,832 B, vault `192a592a…` 820,728 B, claims `4c4f52f6…` 622,352 B, ELF flags `0x3`, reproduced by a second build. The LiteSVM suite passes **39/39** on the v3 set (`AIRBAG_SBF_DIR`, `tests/litesvm/src/env.rs`; CU slightly lower), and `airbag devnet rehearse` passes **16/16** on a local validator with the v3 ELFs. The v0 builds remain the mainnet record (docs/SBF_BUILD.md §8).
- **Rent.** Devnet now charges 2,575 lamports per byte (mainnet 5,080), not the 6,960 the docs assumed: the three programs lock ≈ 5.6 SOL, not 16. The failed v0 buffer was closed and its 1.99 SOL returned.
- **Deployed** (upgrade authority = the throwaway devnet deployer): rungs at slot 530,391,744, vault 530,391,977, claims 530,406,784; `airbag devnet status`: all three equal the local v3 builds, rungs is not the deploy-feature build. Two deploys lost buffer writes to the public RPC and were resumed into the same buffer (`--buffer`).
- **dUSDC** (`airbag devnet mint`): mint `462PL8K7…` with metadata, the pm-AMM DAO fee account for it, role token accounts, $10,000 to the admin.
- **Bootstrap** (`airbag devnet bootstrap`, three runs: the public RPC answered 429 twice and each re-run skipped what was done): roles funded, staged config → `initialize_config` (timelock 0), `initialize_vault` (Recoverable-first), tables v1 = `launch-v2` staged and activated, `init_vol` BTC / SOL, `team_deposit` $8,000, sales open. Manifest status `deployed`.
- **Public-RPC budgets.** On the VPS the four services shared one IP and the public devnet RPC refused it within seconds: per IP and 10 s it allows 10 getProgramAccounts / getSignaturesForAddress / getSignatureStatuses / getTransaction and 50 getMultipleAccounts / getAccountInfo (its `x-ratelimit-*` headers), and the keepers asked for ~45 getProgramAccounts per 10 s. Added, all opt-in: per-method budgets with a pause-and-retry on 429 (`kit/rpcbudget.ts`, `AIRBAG_RPC_LIMITS`), a getProgramAccounts cache re-read by getMultipleAccounts (`AIRBAG_GPA_REFRESH_MS`), a slower confirmation poll, no getTransaction after a successful send, a cached intake clock and `AIRBAG_TICK_MS`; 5 new tests. The app now makes one lookup-table scan per reload instead of one per rung, and keeps the tables it found.
- **Prices on devnet:** the pusher posts the mirrored mainnet Pyth Pro prints Full through rec2HHDD; read back at 08:57 UTC, both print accounts were Full and 7 s old.

## 2026-12-07 09:30–11:10 UTC (running the deployment on the public RPC) [in-window]
In-window. What it took to keep the hosted keepers live on the public devnet RPC, and the first rungs and buys.
- **Grid live:** all 11 rungs of the devnet schedule were created and seeded (8 year-end Hit Board levels, 3 daily rungs ending 2026-12-08 00:00 UTC). First rung `4yLvyevV…` at 09:40 UTC. A team test wallet bought $10 claims on the year-end BTC ≤ 45,500 rung (premium $9.16; the same transaction paid the PREDICT DAO 0.061039 dUSDC) and on the SOL and BTC-down daily rungs.
- **Per-IP budgets, measured:** the public RPC refuses the whole IP for ~10 s when any per-method limit is exceeded, and its `x-ratelimit-*` headers turned out to be approximate. Final hosted load (`AIRBAG_RPC_STATS=1`): pusher ~30, archivist ~40–50, factory ~75–80 requests a minute, with no 429 in most minutes. A duplicated `AIRBAG_TICK_MS` in the archivist's env file had kept it at a 5 s tick; it was the largest single load.
- **Keeper fixes** (each with a test unless noted):
  - A lookup table recorded but missing on chain is retired from its store key (`alts.ts`).
  - The factory re-creates a live rung's missing table on a later tick (tried once before).
  - Tables are derived from a rooted block 16–48 slots back (`RpcChain.altSlot`): a load-balanced RPC can simulate on a node that has not seen the tip ("N is not a recent slot").
  - Devnet keepers may cite the deployment's own print accounts (`AIRBAG_CITE_PRINT_ACCOUNTS`), and the factory prefers the newest citable print, up to 8 − 2 = 6 s old, so seeds and re-anchors skip the post-and-confirm round trip.
  - The pusher fires and forgets (`AIRBAG_PUSHER_NO_CONFIRM`), freeing the scarcest budget (getSignatureStatuses).
  - The indexer can drop the pm-AMM program from its polled addresses; the app makes one lookup-table scan per reload.
- **D2 (devnet build only):** restarts emptied the keepers' in-memory print book, the sampler could not sample the missed minute, and the program allowed a re-base only after the EWMA half-life (168 h), while sales stop once σ̂ is 30 min old. The `devnet`-feature rungs now re-base after at most 10 min (`logic::vol_rebase_stall_s`); the deploy build stays byte-identical (`7cf52849…`). Devnet rungs upgraded to `c21e05c1…` (728,888 B) at slot 530,439,641; rungs tests 35/35 in both builds; `airbag devnet rehearse` 16/16. At 11:06 UTC the factory re-based BTC and SOL and regular samples resumed.

## 2026-12-07 11:10–14:20 UTC (first payout; public repository; re-pricing far rungs) [in-window]
In-window.
- **First devnet payout.** At 12:27:19 UTC a mirrored Pyth Pro print put BTC at 47,249.12 (conf 3.8 bps), through the 47,250 barrier of the BTC-down daily rung. The archivist posted it Full and called `prove_touch` in one transaction (`3a8aGsC5…`, slot 530,462,042, 200,623 CU), 8 s after the print's publish time; the team test wallet's $10 claim was paid to its owner. `airbag verify` on that signature against the public devnet RPC: 13/13 checks pass (3 of 5 router signatures, the Merkle path, the rung's frozen feed, the touch, conf rule (a), the window, the claim's 30 s arming, the payout to the owner). JUDGES.md transaction index row 3.
- **Public repository** created from the scrubbed copy, with the tag `pre-hackathon-2026-11-25`.
- **Factory: residual claims no longer use up the re-anchor budget.** Two year-end BTC up rungs (51,000 and 54,250) drifted out of band as BTC fell, with no YES inventory left for the re-anchor. Every tick the factory pulled the minute's LP residuals (58 `claim_residuals` in 2 h on one rung), never enough for a step above the dust floor, and those claims filled the rung's 30-transactions-an-hour budget, so the re-anchor itself was held back and sales stayed blocked. Claims now wait `reanchor.residualsEveryS` (default 600 s) per rung, and after a confirmed claim the step is planned again on the new balances and the current market. New unit test (with the gap at 0 it sees 4 claims instead of 1); rung-factory 44/44 including the VM test that pulls residuals and re-anchors on the SBF programs, archivist-prover 85/85. Only the factory container was restarted.
  Measured over the next 32 min: at most 4 claims per short rung (one per 10 min), against ~15 per rung before; but the four year-end up rungs still got no step.
- **Factory: dry powder for out-of-band rungs (devnet).** Those four up rungs (BTC 51,000 / 54,250, SOL 68.5 / 75.5) had no YES inventory at all, so no residuals could fund a re-anchor and their sales stayed blocked. Dry powder (keeper dUSDC buying the cheap side through a plain pm-AMM swap, bounded, redeemed after resolution) ran only for crashed rungs; `dryPowder.minUrgency: 2` also runs it for an out-of-band rung when no inventory step was possible. The default stays 3 (crashed only); the hosted devnet schedule turns it on with test dUSDC ($600 a rung, $2,400 in all; $2,400 minted to the factory wallet). New unit test; rung-factory 45/45. Live from 14:00 UTC: one buy on each up rung ($24–57) and two on the crashed BTC daily-up rung ($198, $23), about $372 in all, none repeated. A read-only quote of every rung at 14:15 UTC: 7 of 11 sellable, including all four up rungs; the other four sit above the 35 % D* ceiling of the sales band after BTC and SOL fell (by design), one of them the rung touched at 12:27.
- **Operations:** the role wallets were topped up from the devnet deployer for the judging period (pusher +2.5, factory +2, keeper +0.5, prover +0.3 SOL; the deployer keeps ≈ 6.9).

## 2026-12-07 20:10–22:00 UTC (P3/P4 build-out: event windows, browser end to end, app and API, Phoenix layer in LiteSVM) [in-window]
In-window. The owner asked for the rest of the plan (P3 traction loop, P4 stretch). Work ran in parallel tracks, each in its own git worktree, merged onto `main` as linear commits.
- **Game-day event windows (live).** A `fixed` product can carry a name tag. The hosted schedule adds BTC and SOL rungs ending 2 h after the FOMC statement (9 Dec 19:00 UTC) and the CPI print (10 Dec 13:30 UTC), k 1.0, $250 seeds, $25 claims: `FOMC1209` BTC ≤ 45,750, BTC ≥ 49,750, SOL ≤ 56.25; `CPI1210` BTC ≤ 45,500, SOL ≤ 55.5, all created 20:31–20:40 UTC (one creation was refused for a stale print and retried). The active tables already carried both prints, so their premiums include the event add-on (33–34 bps of cover) and sales lock 5 min either side.
- **Event-aware re-anchoring.** Around each scheduled print the factory holds opportunistic re-anchors for `reanchor.eventHoldS` (900 s) before the lock, skips the lock, then for `eventAfterS` (900 s) re-prices those rungs first on the crash allowance. New unit tests (rung-factory 48/48). The plan cited arXiv 2607.17428 for an event-aware liquidity schedule. That paper (uniform-loss AMMs) sets liquidity over time for a target loss schedule and does not treat scheduled events. Pulling and restoring part of a seed around an event would need a vault instruction we have not built, so this is a keeper policy only.
- **Browser end to end on the live site, and the faucet bug it found.** `scripts/e2e/devnet-buy.cjs` drives Chrome through the Hit Board with a Wallet Standard test wallet that signs in Node. The team test wallet bought $10 of cover for $4.47 in 3 s. A fresh wallet then got "faucet transaction failed: Solana error #8100002" (HTTP 429 → 502). The indexer faucet polled `getSignatureStatuses` every 0.5 s through the per-IP limit it shares with the keepers. Now calls retry with back-off on 429 and 5xx, polls run every 2 s and treat a 429 as not yet known, and a sent grant not yet seen confirmed returns its signature unconfirmed. New tests (indexer 66/66, then 75/75 with the API work below). After the redeploy the fresh wallet got 250 dUSDC and bought $10 of cover for $4.71, 7 s from click to "Bought", with no console errors (JUDGES.md transaction index row 6).
- **App and API.** Each item has unit tests; app 135 passed and indexer 75 passed.
  - The Saved by Airbag wall (`/saved/`): every payout with its print, latency, prover, verify and explorer links, and a share card.
  - The Hit Board shows one board per window. It had listed the daily and FOMC rungs under a "by 1 January" header, and cover-class rungs were not reachable at all on devnet. It now shows both classes, with event lines read from the on-chain tables.
  - The public touch-odds API, `GET /v1/odds` and `/v1/odds/quote`. It reads stored state only, through the SDK gate on the WASM engine, checked against the SDK ticket. The docs page is `/api-docs/`.
  - Client-side odds alerts.
  - `GET /v1/metrics/weekly` and a markdown post script.
  - Roll an expired daily claim into the next window.
  - The uncaught RPC-429 rejection after a buy is fixed.
- **Phoenix layer in LiteSVM** (feature `phoenix`, not in the deploy or devnet builds):
  - **Open + Airbag in one transaction**, measured on Phoenix's localnet exchange built from the mainnet ELFs: 604,214 CU, or 1,080,269 CU when the pool's accrual is pending.
  - **The Hawkeye exposure cap.**
  - **Native Catch inside `prove_touch`**, using the owner's deposit grant: 133,987 CU for one claim. It falls back to the owner's wallet whenever the grant or the programs are not as pinned.
  - LiteSVM 43/43 in both modes; the Phoenix spike 14/14.
  - [docs/PHOENIX_P4.md](docs/PHOENIX_P4.md) records why Eject and a Phoenix-mark trigger are not built: the order grant also lets the delegate grow and flip the position, and one oracle-key update moved Hawkeye's mark from 100,000 to 50,000 with no staleness check.
  - **Deployed programs re-checked:** `scripts/devnet/build-v3.sh` at the merged `main` equals all three deployed devnet programs byte for byte (`c21e05c1…`, `192a592a…`, `4c4f52f6…`).
- **A second payout, verified.** `3umhEmvA…`: SOL printed 61.2386 under the 61.25 daily line at 13:14:23 UTC and the claim was paid 18 s later. `verify` passes 13/13 (JUDGES.md row 3b).

## 2026-12-07 22:00 UTC → 2026-12-08 16:27 UTC (settlement, fuzzer, Squads, submission) [in-window]
In-window.
- **Permissionless settlement on devnet.** The three daily rungs ending 8 Dec 00:00 UTC settled at 00:12 UTC with no human input. The archivist recorded the five checkpoints from T to T + 60 s. One `settle_rungs` (`44tvRAhN…`, 34,950 CU) resolved both BTC rungs through two pm-AMM `ResolveMarket` CPIs signed by the MarketAuthority PDA, and the SOL rung settled 10 s later (JUDGES.md transaction index row 4).
- **Randomized instruction-sequence fuzzer** (`tests/litesvm`). From a seed, each case boots a fresh deployment with random vault parameters and runs random steps over every user, keeper, admin and permissionless instruction: prints, proofs, checkpoints and challenges, settlement, expiries, re-anchors, breakers, timelocked changes, team withdrawals, oracle outages and clock warps. It checks invariants I1–I8 after every step against a host ledger to the base unit, shrinks failures by delta debugging, then winds every rung down. The default run is 64 × 250 steps (about 6 s). The long run so far is 42,000 sequences, 12.1M steps, 12.2M transactions, with **0 invariant failures** in Airbag's programs. It also observed a behaviour of the pm-AMM itself, which has been reported privately to the pm-AMM maintainers. The fuzzer's source and run totals are withheld from the public copy until they have responded (`tests/litesvm/FUZZ_WITHHELD.md`); no Airbag program changed.
- **Squads v4 end to end** (`tests/squads.rs`, on the dumped mainnet Squads ELF, which is immutable, checked read-only). A 2-of-3 multisig with a 1 h time lock takes over the rungs config admin and the vault admin. It stages a config change through three proposals and a vault params change through one, both applied after 72 h, and runs a guardian pause and the multisig's un-pause. Measured sizes are in docs/CU_TABLE.md §7.
- **The merged suite:** LiteSVM 46 passed, 0 failed in both feature modes (2 ignored on purpose), after copying the rebuilt Phoenix feature ELFs into the main checkout. The stale pre-cap feature ELF had failed the exposure-cap test.
- **Site:** the risk page had shown a template placeholder; it now says unaudited. The license and issue tracker are filled in on the compliance pages, and the dashboard shows small fee totals in cents.

## 2026-12-08 16:30–18:05 UTC (brand system, the landing, upstream pull requests) [in-window]
In-window.
- **Brand system.** The brand is drawn from the subject: airbag nylon, the yellow and black targets crash labs paint where they film an impact, and the dashed barrier the price touches.
  - Tokens are nylon `#F1EFE8`, cabin `#0B0C0E` and crash yellow `#FFC21A` as the one accent. Crash yellow is a fill and never text on nylon. The existing token names were kept, so every page restyled at once.
  - The display face is Anybody, a variable font with a width axis, alongside the existing Schibsted Grotesk and JetBrains Mono.
  - The new mark is a crash-test quadrant target crossed by the barrier.
  - `/brand/` documents the system, with WCAG contrast computed on the page. `public/brand/` holds the mark files, the tokens and the social card. `scripts/brand/render.cjs` renders the PNGs with Chrome.
  - Dependencies, pinned: `@fontsource-variable/anybody` 5.3.0, `three` 0.187.0, `gsap` 3.15.1, `lenis` 1.3.28; dev: `opentype.js` 2.0.0, `playwright-core` 1.65.1, `@types/three`.
- **Landing at `/`; the Hit Board moved to `/board/`.** Route groups keep the app chrome off the landing. The page is one crash test filmed at high speed, under a camera HUD.
  - **The pinned scroll scene:** a BTC path runs to the $47,250 barrier and a three.js airbag deploys from a pleated pack to a stitched cushion. It is one mesh, with shape and normals computed in the vertex shader. In step, the wordmark's width axis widens from 62 % to 125 % and inverts where the bag passes behind it. The nylon then fills the frame.
  - **The HUD clock** replays the real first payout: touch, then paid 8 s later.
  - **Then the four real phases of a claim, with live data:** levels from the odds API, the touching print, the proof, and both payouts. They are followed by what backs a claim and the game-day windows.
  - **Reduced motion** shows the deployed state still, with no pin and no scrub.
  - **Checked in Chrome** at 1440 × 900 and 375 × 812: no horizontal scroll, and a visible two-tone focus ring.
- **App-wide motion.**
  - Page headers use the display face.
  - Every button "deploys" on press: it compresses, springs back and a yellow ring expands.
  - Success notes inflate once.
  - Navigation sweeps a dashed barrier across the top.
  - App checks: typecheck, lint and 135 tests passed; the static export includes `/`, `/board/` and `/brand/`.
- **Deployed and re-tested live.** The browser test (now on `/board/`) bought $10 of cover for $5.65 in 4 s with no console errors.
- **Upstream pm-AMM pull requests**, opened from a fork under the owner's account. Each has its unit and end-to-end tests (`anchor test`: 96 passing on each branch).
  - [#18 `close_market`](https://github.com/sparkfun-labs/pm-amm/pull/18): returns a settled market's Market and vault rent, about 0.006 SOL of the 0.039 SOL locked. The mints and the Metaplex metadata cannot be closed.
  - [#19 Anchor events](https://github.com/sparkfun-labs/pm-amm/pull/19): the binary-market lifecycle, +290–480 CU per instruction.
- **Fixes to earlier entries.**
  - The previous entry's heading and the JUDGES.md "Size" line had times later than the real commit times (16:27 and 16:28 UTC); both are corrected.
  - The first weekly post was rendered at 16:32 UTC with a period end of 17:00; it is re-rendered with its end at render time (17:58 UTC).
- **Follow-up (18:05–18:25 UTC), at the owner's request.**
  - The `/brand/` page and its links were removed; the brand files stay in `app/public/brand/`.
  - The landing footer's status line was dropped. Devnet status is still shown in the HUD, the devnet banner and the app footer.
  - The other app pages take the landing's art direction through shared components:
    - the header, price strip and devnet banner form one cabin-dark camera HUD, with a crash-yellow underline on the active page;
    - every `PageHeader` is a full-bleed cabin stage with crash-target corners, a yellow HUD eyebrow, and the dashed barrier with its touch point;
    - each title inflates its width once on arrival (off for reduced motion).
