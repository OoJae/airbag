# Airbag tests

There are two layers, and both run today.

1. **Host tests (running).** These cover pure logic, guards, accounting, interface facts and a cross-program lifecycle model, with `cargo test` on the host. No Solana toolchain is needed.
2. **VM tests (running, `tests/litesvm/`, §4).**
   - Our three SBF programs (`target/deploy`, docs/SBF_BUILD.md) run in LiteSVM 0.16.0 next to the mainnet-dumped pm-AMM, SPL, Metaplex, Pyth, Wormhole, Chainlink, Hawkeye and Phoenix bytecode, in real transactions with CPIs.
   - 42 tests in the private source (40 in this copy): the fuzzer (2, `tests/fuzz.rs`, withheld from this copy, see `tests/litesvm/FUZZ_WITHHELD.md`), the Squads v4 execution (1, `tests/squads.rs`), the lifecycle reconciled to the base unit, 11 adversarial cases, CU and size limits (with the crashed-rung re-anchor the SDK's `CU.reanchor` is sized on), the feature-flagged paths, admin, 3 cases from the P1 adversarial verification (`tests/review_p1.rs`, docs/REVIEW-p1.md), 5 deployment-hardening cases (`tests/hardening.rs`: staged config sizes and Squads v4 proposals, frozen claim terms, a fixing's frozen feeds (P1-L7, verification pass), outside liquidity, capital model v2) and 7 format-v2 table cases (`tests/tables_v2.rs`: every `validate_tables` bound, those of the hardening revision included, accepted at the bound and refused past it through `update_tables`, the 6-chunk stage, the immediate first tables activation and the timelocked later ones, the class flip at Monday 00:00 ± 1 s and the 8 d window, the k-boundary dearer entry, the up-smile refusal in `seed_rung` and `buy_claim` with `reanchor` still running, and the anchor smile apart from the premium smile).
   - Randomized instruction-sequence fuzzing (`tests/fuzz.rs`, §4 "Fuzzing"): seeded random sequences of every user, keeper, admin and permissionless instruction over the same SBF programs, with every invariant checked after every step, shrinking on failure; the default run is 64 sequences of 250 steps (16,537 transactions and 17,342 invariant checks, about 6 s on 10 cores, under a minute on one). Its source and run totals are withheld from this copy until the pm-AMM maintainers have responded to a private report (`tests/litesvm/FUZZ_WITHHELD.md`).
   - A Squads v4 2-of-3 multisig executes the admin flows end to end on the dumped mainnet Squads ELF (`tests/squads.rs`, §4 "Squads v4"): the hand-over of the rungs config admin and the vault admin to its vault, a staged config change through three proposals and a vault params change through one, both applied after 72 h, a guardian pause and the multisig's un-pause.
   - CU, sizes and limits are in `docs/CU_TABLE.md`.
   - Surfpool is not installed. LiteSVM with the dumped ELFs is the documented stand-in for the fork run.

## 1. Host tests: run them

```bash
cargo test --workspace                                   # default features
cargo test --workspace --all-features                    # + idl-build, cpi, chainlink, phoenix, airbag_math/opcount
cargo test -p airbag_claims --test lifecycle -- --nocapture   # the cross-program model, with its per-seed summary
cargo test -p airbag_guard --features chainlink,phoenix  # the feature-gated (unconfirmed) interfaces
cargo test -p airbag_rungs --features devnet             # the timelock floors relaxed (tests both branches of O2/O3)
cargo check -p airbag_guard --no-default-features --tests  # pure mode: no Anchor (keepers, indexer, WASM)
cargo clippy --all-targets -p airbag_guard -p pm_amm_cpi -p airbag_rungs -p airbag_vault -p airbag_claims  # clean, also with --all-features
anchor idl build -p airbag_rungs -o <out>.json           # host-only IDL generation (works for all three)
anchor build --ignore-keys --tools-version v1.54 --arch v0   # SBF .so + IDLs (docs/SBF_BUILD.md)
```

Results on 2026-11-24, after the deployment-hardening pass and its verification pass (Rust 1.96, anchor-lang 1.2.2). All pass, and `cargo clippy --workspace --all-targets -- -D warnings` is clean in both feature modes.

**Re-run 2026-12-07 for the phase-3b review fixes** (docs/TABLES.md V2.20; `scripts/qa.sh`, `scripts/.qa/20261207T015657Z`, **20/20 steps PASS**, the new `vm-bridge` step included): `cargo test --workspace` **211 passed** (the V2.20 `dearer_entry` property test, 200,000 cases on the charged totals; the golden tests now 19 cases), `--all-features` **273**, `-p airbag_rungs --features devnet` **34**, clippy clean in both modes, VM suite **39/39** in both modes (new `tables_v2.rs::s1_premium_is_the_dearer_of_both_entries`: a Monday-00:00 OTHER rung bought 8.5 d before its end, claim == replica quote, premium ≥ the pre-S1 and the V2.19 S1 premiums), `tables-gen`, `tables-diff` (110,000 points, 0 mismatches; the floor bits checked exactly), `xcheck` (128,444 cases, 0 mismatches); JS: SDK 46, archivist 77, indexer 61, app 109 + 1 skipped (the opt-in localnet warm-up), CLI 64, rung-factory 43. `scripts/qa.sh` now rebuilds the VM bridge every run and sets `AIRBAG_REQUIRE_VM=1`, so the SDK, app, keeper and CLI VM suites fail instead of skipping without it.

**Re-run 2026-12-07 for the phase-3b hardening** (docs/TABLES.md V2.19; `scripts/qa.sh`, `scripts/.qa/20261207T003351Z`, 19/19 steps PASS): `cargo test --workspace` **208 passed** (S1 `premium_alt_class` / `premium_entry`, the staleness cap, the 1 h first-tables ETA, the band cap, D1 in both builds; the golden tests now 17 cases), `--all-features` **270 passed**, `-p airbag_rungs --features devnet` **34 passed**, clippy clean in both modes, VM suite **38/38** in both modes (`tables_v2.rs`: the 27 bps floor, the first version's 1 h window), `tables-gen` (24 tests), `tables-diff` (110,000 points incl. 10,000 S1, 0 skipped, 0 mismatches) and the new **`xcheck`** (`tests/xcheck`: on-chain Rust vs the dist SDK vs the Python model, 128,444 cases, 0 mismatches); JS: SDK 46, archivist 76, indexer 61, app 109 + 1 skipped, CLI 64, rung-factory 43. The SDK VM tests need `clients/ts/vm-bridge` rebuilt (`cargo build --offline` there) after a programs change: a stale bridge boots with the old compile-time tables floor.

**Re-run 2026-11-25 for the tables hardening** (docs/TABLES.md V2.12–V2.18; `scripts/qa.sh`, `scripts/.qa/20261125T161838Z`): `cargo test --workspace` **204 passed** (+3: the up-refusal property test, the anchor interpolation and the first-activation ETA unit tests; the golden, bounds, class and staging tests were extended), `--all-features` **266 passed**, `-p airbag_rungs --features devnet` **31 passed**, clippy clean in both modes, VM suite **38/38** in both modes (+3 in `tables_v2.rs`: `first_tables_activate_at_once`, `up_smile_regime_is_refused`, `anchor_and_premium_smiles_differ`; the bounds, staging and class tests extended), `tables-gen` (24 tests) and the new `tables-diff` (100,000 points, 0 mismatches); JS: SDK 41, archivist 53, indexer 54, app 95 + 1 skipped, CLI 58, rung-factory 37.

**Re-run 2026-11-25 for the format-v2 pricing tables** (docs/TABLES.md "Format v2"; `scripts/qa.sh`, `scripts/.qa/20261125T124502Z`): `cargo test --workspace` **201 passed** (+6: the `DigitalParts` bit-identity and k-key property tests, the guard's golden-vector test, the rungs' bounds, class and golden-lookup tests), `--all-features` **263 passed**, `-p airbag_rungs --features devnet` **29 passed**, clippy clean in both modes, VM suite **35/35** in both modes (+5: `tables_v2.rs` ×4, `cu.rs::reanchor_on_a_crashed_rung`); JS: SDK 41 (+2), archivist 53, indexer 54, app 95 + 1 skipped, CLI 33, rung-factory 35.

**Re-run 2026-11-25 with the real program ids** (docs/SBF_BUILD.md §3–4; `scripts/qa.sh`): `cargo test --workspace` **195 passed**, `--all-features` **257 passed**, `-p airbag_rungs --features devnet` **26 passed**, clippy clean in both modes, VM suite **30/30** in both modes. No test was added or removed (the counts below are from 2026-11-24; tests added between then and the QA pass of docs/QA-p1.md account for 190 → 195 and 252 → 257). One test was renamed: `ids::tests::placeholder_program_ids_are_distinct` → `program_ids_are_distinct`. CU moved with the PDA bumps (docs/CU_TABLE.md header); transaction sizes and outcomes did not.

- `cargo test --workspace`: **190 passed**, 0 failed, 26 test binaries (189 after the hardening pass, 179 after the P1 correctness pass, 161 before it).
- `cargo test --workspace --all-features`: **252 passed**, 0 failed (251, 239, 217).
- `cargo test -p airbag_rungs --features devnet`: **26 passed**.
- New host test of the verification pass: rungs `a_new_rung_joins_a_fixing_only_on_its_frozen_feeds` (P1-L7).
- New host tests of the hardening pass: guard `pool_cap_off_and_class_shares`, `own_pool_value_is_the_vault_share`, `uncapped_prints_for_the_sampler`; rungs `claim_terms_and_clock_skew_are_bounded`, `unusable_grid_prints_are_skipped_not_frozen`, `wide_prints_keep_the_sampler_running_and_unbiased`, `staged_writes_are_chunked_and_hash_bound` (also pins `decode_config_into` to the derived decoder); vault `recoverable_first_is_the_v2_launch_setup` (the randomized I1/caps test now runs both param sets and checks the class books); claims `pay_cpi_matches_the_vault_accounts`, `stack_events_match_anchor_events`; `table_and_event_lookups` gained the bucket-margin cases (P1-L4).

| crate | default | all features | what the tests prove |
|---|---|---|---|
| `airbag_guard` | 56 | 61 | see "airbag_guard tests" below |
| `pm_amm_cpi` | 5 | 5 | see "pm_amm_cpi tests" below |
| `airbag_rungs` | 26 | 50* | see "airbag_rungs tests" below |
| `airbag_vault` | 13 | 35* | see "airbag_vault tests" below |
| `airbag_claims` | 13 + 1 | 23* + 1 | see "airbag_claims tests" below |
| `airbag_math` | 76 | 76 | owned by the math workstream (bit-exact pm-AMM replica, accuracy, Monte Carlo); unchanged by the P1 pass |

\* With `idl-build` on, Anchor adds its own IDL-generation tests to each program.

**airbag_guard tests**
- Pyth parsing and every touch and checkpoint rule.
- Fallback settlement waits for re-opened checkpoints (N1).
- The ProgramData pin.
- Durable-nonce rejection, through a real instructions-sysvar image.
- Caps, I1, the fee split, timelocks, market ids and the drawdown window.
- The claim state machine (I3) and the escrow books (I2, a 10,000-step randomized sequence).
- Pricing gates on the champion's numbers, including partial re-anchoring steps (N2).
- Chainlink v3 decoding of a real mainnet report, and the Hawkeye parsers.
- P1 correctness pass:
  - **F7** `self_sandwich_cannot_shrink_the_floored_loading`: on the bit-exact replica, a fee-free `YesToNo` before the buy (0.1–0.2 z) shrinks the unfloored loading, while `buy_cost` floored at D* never goes below `(m(1+λ) − 1)·2X·D*` and exceeds the honest buy's loading; `fee_rate_and_premium_floor_are_enforced` (f = 1/49 exactly, p̄ = ⌈swap_in / 2X⌉, `FeeRateTooLow`); `buy_cost_matches_claim_quote` now also with floors above and below the fill.
  - **I6** `decided_anchors_are_clamped_before_the_inverse_cdf`.
  - **P6/O1, O10** `grid_crossing_binds_one_print_per_grid_point`, `grid_samples_must_be_fresh_crossings`.
  - **O8** `even_count_median_is_the_midpoint` (and `fallback_waits_for_a_reopened_checkpoint` now expects the midpoint of 4).
  - **Risk 9** `single_print_payouts_are_budgeted_per_rung`; **O4** `outage_extension_is_per_rung`.
  - Error codes 7053–7055 appended (`guard_errors_map_to_offset_codes`).

**pm_amm_cpi tests**
- The IDL file hash equals INTERFACE.md's `c1b26cbf…`.
- The 9 discriminators Airbag calls equal INTERFACE.md Appendix A and `sha256("global:<name>")`.
- The Borsh layout of the `swap`, `resolve_market` and `withdraw_liquidity` args.
- ProgramData PDA = `4wBVEijk…` and DAO ATA = `HdLPMNJ9…`, both re-derived (the spike read both from mainnet).

**airbag_rungs tests**
- Create-rung argument validation (`InvalidMarketId`, N3).
- Only Pyth dependencies can start an oracle outage.
- The default config cites the spike pins (457,158,853 etc.) and the PLAN constants; pins are well formed.
- Table and event lookups by direction.
- Receiver pins resolve by owner.
- Settlement from fixing views, with outage windows.
- **I5:** the instruction data of `settle_rungs` and `fallback_settle` is the discriminator alone.
- Account sizes are pinned.
- P1 correctness pass:
  - **P6/O1** `in_order_sampling_defeats_the_skip_attack`: 4 days of 1 s GBM; a cranker that skips a grid point whenever the next 30 s move against the last return gets σ̂/σ = 0.76 if skipping were allowed, while `vol_step` refuses all ~2,800 skips and the EWMA equals the honest one (1.00). `sampler_grid_and_breaker_lag` covers the in-order rule, backfill, a feed gap (one late print spanning three grid points), the stall re-base and the config bounds.
  - **O2** `repins_move_only_to_the_live_newer_build` (mask, account order, loader owner, live slot, monotonic slots, stale apply, `merge_pins`).
  - **O3** `timelock_and_repin_delay_floors` (72 h / 24 h floors without `devnet`, 0 with it).
  - **O5** `admin_is_a_timelocked_param`; **O12** `confidence_parameters_are_bounded`.
- Verification pass: **P1-L7** `a_new_rung_joins_a_fixing_only_on_its_frozen_feeds` (a new fixing takes the current feeds; an existing one must match the asset's current Pyth feed and Chainlink stream; the error is appended as 6038).

**airbag_vault tests**
- The lock/release round trip.
- **I1 + caps (I8)** over 50 × 2,000 randomized buys, payouts, expiries, seeds, deposits and withdrawals.
- The drawdown breaker and the conf breaker.
- First-deposit preconditions: the same clock second, and never a re-seed.
- The generated `seed_rung` discriminator equals the constant `create_rung` introspects for.
- Account sizes are pinned.
- P1 correctness pass: **O3** `vault_timelock_floor`; **O10** `breaker_pair_is_fixed_on_the_grid`; **O5** in `params_validation_and_sigma_threshold`. O9 (`apply_params` keeps the pm-AMM halt unless the pin matches) and O11 (`collect` re-creates the vault ATAs) are account-level changes for the VM suite.

**airbag_claims tests**
- **I3:** every claim reaches exactly one terminal state, and a failed transition changes nothing.
- **I4:** per-claim payout eligibility (N4).
- The sale window and the bounty recipient rule.
- The creator-fee ATA.
- `prove_touch` and `expire_batch` take no price or outcome.
- Account sizes are pinned.
- P1 correctness pass: **risk 9** `single_print_payouts_stop_at_the_rung_threshold` (ten $100 claims, one print: rule a pays $1,000 in total, rule b the rest); **O13** `expiry_needs_one_fully_pinned_stack`.
- The `+ 1` in the table is `tests/lifecycle.rs`, described below.

### The cross-program lifecycle model (`programs/airbag_claims/tests/lifecycle.rs`)

It runs one rung through a whole cycle six times (six seeds, ~30–60 buys each, random seed prices of 3–20 %). It uses the same pure functions the handlers call, on the bit-exact pm-AMM replica:
1. `seed_rung` (same second as init).
2. `buy_claim`: the exact floored quote (`claim_quote_floored`) at a gate D* within ±10 % of the pool price, the swap with `min_output = 2X`, `buy_cost` with the same D* floor (it must equal the quote to the base unit), then `lock_reserve` caps and I1. A failed lock reverts the buy. Across the six seeds, 157 buys were priced on the floor (D* above the fill).
3. `sell_back`.
4. `prove_touch` batches, with every claim listed twice: rule (a) first, which stops at the rung's $1,000 rule-(a) budget (risk 9), then rule (b) for the rest (4 of the 6 seeds needed it); `pay_claim`; the drawdown breaker; the prover bounty.
5. `final_lock` (`withdraw_liquidity`), then a pre-resolution `redeem_pair`.
6. The 5-checkpoint fixing, then `resolve_market`.
7. `expire_batch`, then `collect` (`claim_winnings`).
8. `forward_creator_fees` + `sweep_fees`, then buyers redeem their winning dust.

After every step it asserts:
- I1, I2 and I3;
- the vault lock books equal the open claims (total, per rung, per asset-direction);
- YES/NO supplies equal the tokens held;
- **USDC is conserved to the base unit** across buyers, the reserve, the pm-AMM collateral vault, the DAO and creator accounts, the three pools and the prover.

At the end it asserts:
- every claim is terminal;
- all books are empty;
- `reserve = start − seed + loadings − payouts + collected + reserve share of fees`;
- the pm-AMM vault still covers every outstanding winning token.

Touches arrive at random times, not from a price path, so the printed P&L is an accounting stress figure, not an economic estimate.

**Real fixtures** are read from the spikes at test time. If a fixture is missing, the test prints a skip notice and does not fail.
- `spikes/oracles/fixtures/sol_usd.core.snap1.b64`: a mainnet Pyth Core push account, parsed through `AccountInfo`.
- `spikes/oracles/fixtures/chainlink_verify_example.json`: mainnet tx `F7t8WvTL…`. All nine `ReportDataV3` fields are decoded and compared.
- `idls/pm_amm.json`: the hash check.

**Generated IDLs.** `anchor idl build` (and `anchor build`) succeeds for all three programs, with 22 + 20 + 6 instructions, 21 + 19 + 7 events and 38 + 27 + 25 errors (`target/idl/`, copied to `idls/airbag_{rungs,vault,claims}.json`). The argument audit in `docs/ARCHITECTURE.md` §6 was made from them.

## 2. Invariants: where each one is enforced and tested

| invariant (champion.md §4.5) | enforced in | host test | VM test (`tests/litesvm`) |
|---|---|---|---|
| I1 reserve ≥ Σ open X | `airbag_guard::caps::check_lock`, `check_reserve_covers` (after every payout and withdrawal), `check_free` (seeds and withdrawals) | `caps::tests::*`, `randomized_vault_sequences_keep_i1_and_caps`, `lifecycle` | `World::check_books` after every lifecycle step (vault `locked_total` == Σ open cover ≤ reserve balance); tier cap and free-reserve refusals in `adversarial.rs`, `cu.rs`; `fuzz.rs`: after every step of every sequence, and team withdrawals refused past the free reserve |
| I2 escrow = 2X per open claim | `airbag_guard::claim::EscrowBook`; balance checked after every buy, payout, sale and expiry | `randomized_open_close_sequences_keep_i2`, `lifecycle` | `check_books`: escrow token balance == `RungEscrow.escrowed_yes` == 2 × open cover, after each instruction; `fuzz.rs`: after every step, plus every claim account's `escrowed == 2X` |
| I3 one terminal state | `claim::transition` via `airbag_claims::logic::close_claim` | `every_claim_reaches_exactly_one_terminal_state`, `exactly_one_terminal_state`, `lifecycle` (duplicates in every batch) | `lifecycle.rs`: duplicates in the rule-(a) batch, a replayed proof pays 0, expiry skips paid and sold claims; every claim terminal at the end; `fuzz.rs`: statuses, escrow counters and closed accounts after every step, every claim terminal after each wind-down |
| I4 every payout cites a valid in-window print | `pyth::check_touch_single/pair` + `logic::claim_payable` (with the per-rung rule-(a) budget, risk 9); evidence stored in `Claim` and `ClaimPaid` | `touch_single_rules`, `touch_pair_rules`, `batch_payout_eligibility`, `single_print_payouts_stop_at_the_rung_threshold` | the real archived BTC print re-posted Full via `rec2HHDD` pays rule (a) up to $1,000 per rung; rule (b) pays the rest; `adversarial.rs::forged_partial_and_misowned_prints_are_refused`, `proof_windows`; `fuzz.rs`: every Paid claim's `proof_source` re-checked by a host predicate against the rung's frozen terms |
| I5 no outcome argument | `resolve_market`'s side is computed in `settle.rs`; instruction data audited | `settlement_takes_no_outcome_argument`, `proofs_and_expiries_take_no_price_or_outcome` | `settle_rungs` resolves 2–25 rungs from the 5-checkpoint median (`lifecycle.rs`, `cu.rs`); pm-AMM market state == replica after resolution; `fuzz.rs`: instruction data audited, every resolved winner equals the host's median outcome |
| I6 fee split exact | `caps::fee_split` (compile-time 40/25/15/20) | `fee_split_is_exact_and_immutable`, `lifecycle` | `forward_creator_fees` + `sweep_fees` token deltas == `fee_split` to the base unit; `fuzz.rs`: every buy, sell and outside swap, and every `sweep_fees` |
| I7 funds only to the owner or with the owner's signature | owner check on the payout destination; `sell_back` needs the owner; `close_claim` refunds the owner | (account constraints) | `wrong_accounts_in_buy_and_prove`: non-owner destination (`DestinationNotOwner`), non-owner `sell_back`, wrong reserve; `admin.rs`: `pay_claim`/`release_reserve` signed by a non-claims key (2006); `fuzz.rs`: the USDC ledger to the base unit after every step; non-owner destinations, sell-backs and closes refused |
| I8 caps | `caps::check_lock` | `rung_and_asset_direction_caps`, randomized vault test, `lifecycle` | `CoverAboveTierCap` on SBF; per-rung lock == `RungInventory.locked_cover` after every step; `fuzz.rs`: the host's `check_lock` on every buy attempt and `ReserveLocked` on every lock, under random vault params |
| I9 settle within 72 h + ε | `fixing::settle_fallback` (midpoint median for an even count, O8) | `fallback_rules`, `fallback_waits_for_a_reopened_checkpoint`, `even_count_median_is_the_midpoint` | `cu.rs::settlement_batches_fallback_and_challenges`: a voided slot blocks `settle_rungs`; `fallback_settle` at T + 72 h on 4 slots (midpoint) |

## 3. Adversarial cases (PLAN.md "Verification")

All run on SBF in `tests/litesvm/tests/adversarial.rs` unless another file is named. Errors are asserted by number **and** name (several enums share numbers).

| case | host coverage | SBF test (outcome) |
|---|---|---|
| forged price account (wrong owner, push-oracle owner) | `touch_single_rules` | `forged_partial_and_misowned_prints_are_refused`: System- or push-oracle-owned → `ReceiverNotPinned`; bad discriminator → `BadAccountData`; the other receiver's ProgramData → `ProgramDataWrongAddress` |
| `Partial{3}` update (rec5EKMG atomic) | `touch_single_rules` | the **real** archived BTC payload posted via `rec5EKMG.post_update_atomic` records Partial{3}; `prove_touch` → `NotFullyVerified` |
| wrong feed | `touch_single_rules`, `fresh_print_bounds` | SOL print on a BTC rung: buy and prove → `WrongFeed` |
| out-of-window print (before t0 + 30, after T, proof after T + 1 h, future) | `touch_single_rules`, `batch_payout_eligibility` | `proof_windows`: before arming → skipped (0 paid); after T → `AfterWindow`; after T + 1 h → `ProofWindowClosed`; +31 s → `FuturePrint`; conf 26 bps → `ConfTooWide`; 1 unit above B → `NotThroughBarrier`; exactly at B pays |
| replay, or a duplicate claim in a batch | I3 tests, `lifecycle` | `lifecycle.rs`: duplicates in the batch and a resent proof pay nothing twice (balances unchanged) |
| equivocating checkpoint | `checkpoint_rules_supersede_and_equivocation`, `challenge_decisions` | `cu.rs`: an earlier valid print replaces; the same publish time with different content voids the slot; `features.rs`: a real Chainlink report fills the voided slot |
| re-opening a checkpoint to steer the fallback median | `fallback_waits_for_a_reopened_checkpoint` | — (host) |
| squatted market id | `create_args_validation` (48-bit ids) | `squatted_market_id_and_create_without_seed`: a squatter's own `initialize_market` → `MarketIdInUse`; a fresh id succeeds; a lamports-only pre-funded market PDA does not block creation |
| pre-created ATA of a public PDA | (`init_if_needed` in code) | `pre_created_atas_cannot_block_initialisation`: reserve, creator-fee, escrow YES/NO/USDC, vault YES/NO and buyer ATAs pre-created by an attacker; every init, buy and `final_lock` still succeeds |
| stale-pool buy | `bands_and_reanchor_direction` (z-band) | `buy_gates_refuse_stale_or_out_of_band_prices`: → `PoolOutOfBand` (also `StalePrint`, `DStarOutOfBand`, `ConfTooWide`, `VolStale`, `TooLate`) |
| self-sandwich around `buy_claim` (F7) | `self_sandwich_cannot_shrink_the_floored_loading`, `lifecycle` | `self_sandwich_is_priced_on_the_floor_or_refused`: in-band, the loading == `claim_quote_floored` at the gate's D* (13.45 USDC, against 10.60 unfloored and 11.88 honest); a large sandwich → `PoolOutOfBand` |
| selective or skipping volatility crank (P6/O1) | `in_order_sampling_defeats_the_skip_attack`, `sampler_grid_and_breaker_lag`, `grid_crossing_binds_one_print_per_grid_point` | `sampler_and_breakers_cannot_be_steered`: skip, non-crossing and repeat → `SampleOutOfOrder`; a 62 s old backfill accepted |
| cherry-picked 4σ breaker pair (O10) | `breaker_pair_is_fixed_on_the_grid` | 240 s pair → `BreakerConditionNotMet`; off-grid → `NotGridCrossing`; the 300 s grid pair (−2.1 %) trips, then buys → `SalesHalted` |
| fast re-pin of a different program (O2) | `repins_move_only_to_the_live_newer_build` | `oracle_redeploys_repins_and_expiry_stack_rule`: future and older slots → `RepinInvalid`; another ProgramData → `PinAccountMismatch`; apply before 24 h → `TimelockNotElapsed`; after 24 h the outage ends |
| zero timelock (O3) | `timelock_and_repin_delay_floors`, `vault_timelock_floor` | `durable_nonce_admin_transactions_are_rejected`: `propose_config` with 0 s or 72 h − 1 s, and vault `queue_params` with 0 s → `InvalidParams`; `admin.rs`: `initialize_config` with 1 h → `InvalidParams` |
| both receiver stacks redeployed, unflagged (O13) | `expiry_needs_one_fully_pinned_stack` | → `NoPinnedOracleStack`; with one stack pinned again, expiry succeeds |
| many claims paid on one single print (risk 9) | `single_print_payouts_stop_at_the_rung_threshold`, `lifecycle` | `lifecycle.rs`: 13 claims ($1,250) on one rung, one sold, then one real print. Rule (a) stops at $950 (10 claims; the next $100 would exceed $1,000), and rule (b) pays the remaining 2 |
| durable-nonce admin tx | `durable_nonce_transactions_are_rejected`, `only_lifting_a_pause_needs_a_fresh_transaction` | `propose_config`, `stage_write`, `init_vol`, `queue_params` and an un-pause behind `AdvanceNonceAccount` → `DurableNonceRejected`; a pre-signed guardian **pause** is accepted |
| config larger than a packet (P1-H1) | `staged_writes_are_chunked_and_hash_bound` | `hardening.rs::admin_instructions_fit_a_packet_and_a_squads_proposal`: 29 admin/deployer/guardian instructions ≤ 1,011 B direct and ≤ 1,213 B as a Squads v4 proposal with a priority fee; staged propose → apply; wrong hash → `StageHashMismatch`; guardian writer → `StageNotAuthorized`; out-of-range chunk → `StageInvalid`. `admin.rs`: a non-upgrade-authority cannot stage or consume the pre-init stage |
| wide-conf grid print (P1-M1) | `unusable_grid_prints_are_skipped_not_frozen`, `wide_prints_keep_the_sampler_running_and_unbiased` | `review_p1.rs::wide_conf_grid_print_is_a_missing_point`: skipped (stall 0 s, was 21,660 s), merged 120 s return, buy right after; 31 wide points → raise-only catch-up |
| mis-seeded rung (P1-M2) | — | `review_p1.rs::seed_price_must_match_the_oracle_anchor`: 35 % seed vs fair 4.72 % → `SeedOutOfBand`; 2 × D* refused; 1.1 × D* accepted; stale sampler → `VolStale` |
| admin changes open claims' terms (P1-L1) | `claim_terms_and_clock_skew_are_bounded` | `hardening.rs::frozen_terms_survive_a_config_change`: 300 s arm delay / $500 budget / 2 h grace applied; six claims still pay on the frozen terms; frozen grace for expiry; new rungs get the new terms |
| a feed change splits a new rung across two feeds (P1-L7) | `a_new_rung_joins_a_fixing_only_on_its_frozen_feeds` | `hardening.rs::a_rung_joins_a_fixing_only_on_its_frozen_feeds`: after BTC moves to a new feed, a second rung on the existing fixing → `FixingFeedMismatch` (6038, 39.4K CU, nothing created); a rung at T + 1 d is created and seeded on the new feed |
| halt clearing griefed (P1-L2) | — | `adversarial.rs::pm_amm_program_data_slot_mismatch`: `clear_pm_amm_halt` refused while stale, clears at once when pinned, `NotHalted` after |
| outside liquidity lifts the cap (P1-L3) | `own_pool_value_is_the_vault_share` | `hardening.rs::outside_liquidity_does_not_lift_the_rung_cap`: pool doubled, cap unchanged; follow-up deposit → pm-AMM 6015 for that second (info) |
| capital model v2 | `pool_cap_off_and_class_shares`, `recoverable_first_is_the_v2_launch_setup` | `hardening.rs::recoverable_first_parameters`: $5,000.000001 seed → `SeedTooLarge`; no 5 × V cap; class books; cover share lowered → `ClassCapExceeded`, ladder unaffected |
| payout batch heap | `pay_cpi_matches_the_vault_accounts`, `stack_events_match_anchor_events` | `cu.rs::prove_touch_batch_limits`: batches of 1–20 pay in full (0.659M CU at 20); 21 → `TooManyAccountLocks`; 33 pairs → `BatchTooLarge` |
| pm-AMM upgraded | `detects_upgrades_and_forgeries` | `pm_amm_program_data_slot_mismatch`: buy, sell_back, create+seed → `ProgramUpgraded`; `prove_touch` still pays; `trip_breaker(0)` halts; `apply_params` keeps the halt while the pin is stale (O9) and clears it once the pin matches |
| create without a same-transaction seed | `companion_instruction_must_follow` | `create_rung` alone → `MissingCompanionInstruction`; create+seed in one transaction, then a buy in the same second (`lifecycle.rs`) |
| front-run initialisation | (Anchor `ProgramData` constraint) | `admin.rs`: `initialize_config`/`initialize_vault` by a non-upgrade-authority → `InvalidParams` |
| wrong `reserve` in `buy_claim` | (vault address constraint) | → 2012 `ConstraintAddress` inside `lock_reserve`; every balance unchanged |
| Hawkeye: wrong wallet, redeploy (feature `phoenix`) | `airbag_guard::phoenix` tests | `features.rs`: a non-authority buyer → `TraderAccountMismatch`; a Hawkeye redeploy → `ProgramUpgraded` |

## 4. VM suites (`tests/litesvm/`)

```bash
cd tests/litesvm
cargo test                                  # 40 tests in this copy (the fuzzer is withheld), ~10 s after the first build (~2 min); the fuzzer is most of it
cargo test --test lifecycle -- --nocapture  # per-transaction CU / size / CPI tree
scripts/build_feature_sbf.sh                # once, for tests/features.rs (otherwise those tests print SKIP)
cargo test --test fuzz -- --nocapture       # the fuzzer's default run, with its summary
AIRBAG_FUZZ_CASES=20000 AIRBAG_FUZZ_SEED=0x1234 AIRBAG_FUZZ_OUT=fuzz_long cargo test --test fuzz fuzz_sequences -- --nocapture
python3 scripts/dump_squads.py              # once, for tests/squads.rs (read-only mainnet RPC; otherwise it prints SKIP)
cargo test --test squads -- --nocapture     # Squads v4 proposals executed, with the size / CU table
```

**Layout.** A Cargo package with its own `[workspace]` and its own `Cargo.lock`, like the spikes. It pins `litesvm = "=0.16.0"` because LiteSVM 0.17 and later need rustc ≥ 1.97.1. The root `Cargo.lock` and the recorded SBF build are untouched. The program crates are linked on the host only for their generated `accounts::*` / `instruction::*` builders, state types and pure logic; execution always uses the SBF ELFs.

```
tests/litesvm/
  src/env.rs        loaders copied from the spikes; pinned ProgramData slots; clock; legacy/v0+ALT sends; CU tree per tx
  src/airbag.rs     PDAs and instruction builders (generated Anchor client types); raw pm-AMM swap/accrue/claim_winnings
  src/pyth.rs       real archived payloads re-posted via rec2HHDD/rec5EKMG; injected PriceUpdateV2 images
  src/world.rs      boot (config, vault, tables, samplers, team deposit), the buy-gate replica, the Live fixture
  src/flows.rs      buy / sell / prove / final_lock / collect / fees / expire: tx + host ledger + asserts
  src/squads.rs     Squads v4 `vault_transaction_create` wire sizes (layout cited from Squads-Protocol/v4 @ 887627b3)
  tests/lifecycle.rs  P0_STATUS §6 step 5 items 1–5, reconciled to the base unit
  tests/adversarial.rs  §3 above (11 tests)
  tests/cu.rs       batch limits, seed-price sweep, buy/sell/reanchor variants, settlement batches, post+prove
  tests/features.rs Chainlink rule (c) + checkpoint, Hawkeye-attached buy (feature build)
  tests/admin.rs    cancel paths, withdrawals, front-run init, claims-PDA-only vault entry points
  tests/review_p1.rs  docs/REVIEW-p1.md: cross-rung claims in prove/expire batches, a non-owner sell_back of the real claim;
                    P1-M1 (a wide-conf grid print is skipped) and P1-M2 (the seed is band-checked), both flipped to the fixes
  tests/hardening.rs  P1-H1 sizes + Squads proposals, P1-L1 frozen terms, P1-L7 fixing feeds, P1-L3 outside liquidity, capital model v2
  tests/fuzz.rs     randomized instruction sequences, invariants after every step, shrinking (§ "Fuzzing" below)
  tests/squads.rs   a Squads v4 2-of-3 multisig executing admin proposals on the mainnet Squads ELF (§ "Squads v4" below)
  scripts/dump_squads.py  read-only dump of the Squads v4 ELF + ProgramConfig into squads/ (git-ignored; squads/manifest.json committed)
  tests/tables_v2.rs  format-v2 tables: validate_tables bounds on chain (V2.6, V2.12–V2.16), the 6-chunk stage, the first tables activation at once (V2.18), the class flip at Monday 00:00 ± 1 s and the 8 d window, the k-boundary dearer entry, the up-smile refusal (V2.15), the anchor vs the premium smile (V2.12)
  results/*.json    every transaction: CU per frame (top-level and inner), size, keys
```

**What the lifecycle reconciles.** Each flow sends the real transaction and applies the same step to a host ledger built from the functions `programs/airbag_claims/tests/lifecycle.rs` uses: the bit-exact pm-AMM replica, `claim_quote_floored`, `buy_cost`, `claim_payable` and `fee_split`. After every step it asserts:
- every tracked USDC account equals the ledger, and the USDC supply is unchanged;
- the decoded pm-AMM market account equals the replica's state field for field;
- each claim's amount_in, tokens_out, loading and premium equal the quote; events are decoded;
- I1, I2 and I3.

At the end:
- reserve = start − seed + loadings − payouts + collected + reserve share of fees;
- the vault's lifetime books equal the ledger;
- every claim is terminal;
- the pm-AMM still covers every outstanding winning token.

**Fuzzing (`tests/fuzz.rs`).** From a seed, each case boots a fresh deployment with `World::boot_custom` (random Starter or recoverable-first vault params, tier $100/$250/$500, a $3K–$100K team deposit) and runs a random list of steps, then a deterministic wind-down (record every checkpoint or the fallback print, settle every fixing, expire every open claim, final-lock and collect every rung, let the other holders redeem, sweep fees). The steps:
- `create_rung + seed_rung` (honest or mis-seeded, seeds over the free reserve or over `max_seed_per_rung` by one unit), `buy_claim` (five buyers; random sizes, 1 USDC, 1 USDC − 1, the tier cap and one unit more, the rung cap's remaining room and one unit more, the I1 room; bundled `accrue` or not), bad buys (stale, future, Partial, wide, wrong-feed and System-owned prints, `max_premium` one unit short, a wrong reserve, the Catch deposit mode, attached cover, an unknown mode), `sell_back` (owner, and someone else's claim);
- prints through, at or not through the barrier, wide, Partial, wrong-feed, Core-receiver and forged, published just before and at the end of the arming delay, at T, after T and in the future, plus the real archived BTC payload posted through rec2HHDD; `prove_touch` rule (a) and (b) on batches of up to 12 claims with duplicates, another rung's claim, a non-owner destination and a wrong bounty recipient;
- checkpoints (and refused late, wide, wrong-feed and early records), challenges (an earlier print replaces, an equivocation voids, later or identical prints and closed windows are refused), `settle_rungs` / `fallback_settle` on all or some rungs (and another fixing's rung), `expire_batch`, `close_claim` (owner or not), `final_lock`, `collect`, `claim_residuals`, `reanchor` toward or away from the anchor (the rule predicted exactly: inside the band no farther, or strictly closer on its side), outside pm-AMM swaps, `forward_creator_fees` + `sweep_fees`;
- admin and guardian `set_pause`, breakers (pm-AMM upgraded, conf-wide pair, drawdown), a pm-AMM redeploy and back (`clear_pm_amm_halt`), timelocked changes applied after a 72 h warp (a config with other claim terms: arm delay 30–300 s, grace 1 h–1 d, conf caps, rule-(a) budgets $500–$2,000; vault params: tier, rung / asset-direction / class caps, pool multiple), team withdrawals (a share of the free reserve or one unit more, executed after 72 h only if still free, I1; cancelled by the guardian or the admin), oracle outages (a Pyth receiver or its Wormhole receiver is redeployed and anyone flags it; the admin re-pins after 24 h: no sale, seed, sample, proof, checkpoint, challenge, settlement or expiry during the outage, every proof deadline extended by its length for rungs created before it (O4), checkpoint windows restarted at its end (M2)), clock warps with or without the keeper's sampler catch-up, spot moves. Rung tenors run from 90 min to 4 days, so open claims live across a config change: every rung must freeze the terms of the config active at its creation (P1-L1), and proofs, expiries and the I4 check use those.

A host model predicts every step. The case fails when the VM accepts a transaction the model refuses, when it refuses an exit the model says must pass (proofs, expiries, sell-backs, final locks, collects, checkpoints, settlement, closes, fees, pauses), or when an invariant breaks. Refused buys, creations and re-anchors the model expected to pass only count as "soft" mismatches. Invariants after every step, all read from account state (the list and the exact checks are in the file header):
- value conservation: the USDC supply never changes, the tracked accounts hold all of it, and each equals the host ledger to the base unit, so nothing is created and nothing moves to an account the model did not predict;
- I1 reserve ≥ `locked_total` == Σ open cover, `open_claims`; I2 escrow books == 2 × open cover == the escrow YES balance, every claim's `escrowed == 2X`; I3 statuses, escrow counters, closed accounts gone, every claim terminal at the end;
- I4: every Paid claim cites a print the case posted that an independent host predicate accepts for it under the rung's frozen terms (receiver, Full, feed, barrier, conf cap, `[t0 + arm delay, T]`, paid by T + grace); each proof pays exactly the predicted claims to their owners and refuses invalid evidence outright; the rung's rule-(a) total equals its rule-(a) payouts and stays within its frozen budget;
- I5: settle / expire / prove / checkpoint instructions carry no outcome (data length audited) and every resolved market's winner is the host's median outcome; I6: every swap's `swap_in + dao_cut + creator_cut == amount_in` and the fee accounts move by exactly the replica's cuts, `sweep_fees` splits exactly; I8: each lock is checked against the host's `check_lock` (cap refusals name the same cap) and `ReserveLocked` (tier, rung cap recomputed with the own pool value, asset-direction, class); `locked_by_asset_dir` / `locked_by_class` / per-rung locks equal the model's sums;
- the vault's lifetime books (and `team_withdrawals`) equal the ledger and the reserve identity holds (reserve₀ − seeded + loadings − paid + collected + reserve share of fees − withdrawals); every buy, sell, swap, final lock and re-anchor leaves the market account equal to the bit-exact replica; no buy passes while sales are paused, the asset or the vault is halted, or the pm-AMM is off its pin.

On a failure the case is shrunk by delta debugging over its steps (a step names its targets by selectors, so any sub-list still runs), and the seed, the error and the minimal step list are printed and written to `results/fuzz_failure_<seed>.json` (gitignored); `AIRBAG_FUZZ_REPLAY=<file> AIRBAG_FUZZ_VERBOSE=1` replays it. Knobs: `AIRBAG_FUZZ_SEED`, `AIRBAG_FUZZ_CASES` (64), `AIRBAG_FUZZ_STEPS` (250), `AIRBAG_FUZZ_THREADS`, `AIRBAG_FUZZ_OUT` (summary file stem). Each run writes its totals to `results/<stem>.json` (`results/fuzz.json` for the default run).

A third-party behaviour the fuzzer observed in the pm-AMM has been reported privately to the pm-AMM maintainers. Details are withheld until they have responded; no Airbag program was changed because of it.

**Squads v4 (`tests/squads.rs`).** The program id was checked on mainnet before the dump (`scripts/dump_squads.py`, read-only `getAccountInfo`): `SQDS4ep65T869zMMBKyuUq6aD6EgTu8psMjkvj52pCf` is executable and owned by the upgradeable loader, its ProgramData is the loader PDA of the id (deployed at slot 302,582,236, no upgrade authority, so immutable), its `security.txt` reads "Squads Multisig Program" (source github.com/squads-protocol/v4, auditors OtterSec and Neodyme), and the ProgramConfig PDA `["multisig", "program_config"]` exists with the Anchor `ProgramConfig` discriminator (creation fee 0). The ELF (980,176 B, sha256 `ae958737…0b11`) and the ProgramConfig are git-ignored; the test checks both against `squads/manifest.json` and prints SKIP without them. Instruction layouts follow Squads-Protocol/v4 `main` (`multisig_create_v2`, `vault_transaction_create`, `proposal_create`, `proposal_approve`, `vault_transaction_execute`); the inner message is `src/squads.rs::Squads::transaction_message`, the builder docs/CU_TABLE.md §7 was computed with. The flow:
1. `multisig_create_v2`: three members with Initiate / Vote / Execute, threshold 2, a 1 h Squads time lock (every execution right after its approval is refused, `TimeLockNotReleased`, and passes an hour later).
2. The boot admin key proposes a config whose admin is the multisig's vault 0 PDA, and queues vault params with the same admin; after 72 h anyone applies both. The old key's `set_pause` is then refused (`NotGuardian`).
3. Through the multisig, a config change that rotates the guardian: `stage_write` chunk 0 (620 B), chunk 1 (617 B) and `propose_config`, each a `vault_transaction_create`, `proposal_create`, two `proposal_approve` and `vault_transaction_execute` (the admin instruction runs by CPI, signed by the vault PDA). Execution with one approval is refused (`InvalidProposalStatus`), and so is a non-member's approval (`NotAMember`). In the same window a vault `queue_params` proposal (the $250 tier, the new guardian). `apply_config` before 72 h → `TimelockNotElapsed`; after 72 h anyone applies both.
4. The new guardian pauses sales and re-anchoring with one key and no proposal; its attempt to lift the pause is refused (`NotGuardian`); the multisig lifts it with a proposal (`set_pause(false, false)` signed by the vault).

Measured (`results/squads_exec.json`; "+fee" adds SetComputeUnitLimit + SetComputeUnitPrice):

| proposal | `vault_transaction_create` B (computed §7 / sent) | +fee B (computed / sent) | create CU | `vault_transaction_execute` CU | execute B |
|---|---|---|---|---|---|
| `stage_write` config chunk 0 (620 B) | 1,161 / 1,161 | 1,213 / 1,213 | 28,525 | 43,828 | 548 |
| `stage_write` config chunk 1 (617 B) | 1,158 / 1,158 | 1,210 / 1,210 | 30,025 | 43,904 | 548 |
| `propose_config` | 566 / 566 | 618 / 618 | 27,153 | 63,138 | 548 |
| vault `queue_params` | 660 / 660 | 712 / 712 | 27,550 | 31,935 | 449 |
| `set_pause(false, false)` | 437 / 437 | 489 / 489 | 24,612 | 33,440 | 449 |

`multisig_create_v2` 16,710 CU (559 B, two signatures), `proposal_create` 13.3–17.8K CU (327 B), `proposal_approve` 8.7K (first) and 9.6K (the approving vote) CU (285 B). The sizes computed in §7 are exactly the sizes the real program accepts; the largest proposal (a 620 B chunk with a priority fee) is 1,213 B, 19 B under the packet limit.

**Inputs.**
- Dependency ELFs and accounts are the spikes' dumps:
  - pm-AMM `spikes/pm-amm/pm_amm.so` (sha256 `cd12a8a7…a457`), with `deps/*.so`;
  - `spikes/oracles/replay/state/`;
  - `spikes/phoenix/harness/fixtures/`, sha256-checked at load.
- Our programs come from `target/deploy` (`anchor build --ignore-keys --tools-version v1.54 --arch v0`), loaded at the real program ids (docs/SBF_BUILD.md §4).
- ProgramData headers are rewritten to the pinned deploy slots. Our programs get the test deployer as upgrade authority.

**Packet-size guard.** LiteSVM does not enforce the 1,232-byte packet limit, so `Env` checks every transaction it sends (`env::check_packet_size`). A transaction over the limit fails the test unless its label is in `env::KNOWN_OVERSIZE` with a reason: today only the two deliberate legacy-size measurements (`buy_claim` and `create_rung + seed_rung` as legacy). The config path is staged (P1-H1 fixed), so every boot sends 2 config chunks + `initialize_config` + 4 tables chunks (format v2, 2,208 B) + `update_tables`, all under the limit. Before this guard, the smoke test's `buy_claim` was a 1,242-byte legacy transaction that no validator would accept (REVIEW-p1 V3); it is now v0 + ALT, and `create_rung + seed_rung` is v0 with the deployment ALT (`world::deployment_alt_addresses`).

**Boot params.** `World::boot` initialises the vault with PLAN's Starter params (5 × V, $25K max seed, one reserve book) so the $20K rungs exercise depth; `World::boot_custom` takes any `VaultParams` (the hardening suite uses the v2 launch default `VaultParams::recoverable_first`). `World::create_and_seed` injects a fresh print at the spot whose oracle anchor equals the seed price (the honest keeper), as `seed_rung` now requires (P1-M2).

**Not yet covered.**
- The Surfpool fork run.
- A Flight order executed in the same LiteSVM transaction as `buy_claim`; `docs/CU_TABLE.md` §5 composes it from measured parts instead.
