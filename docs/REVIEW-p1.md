# P1 adversarial verification: programs after the fixes, and the CPI suite

Date: 2026-11-20 (UTC), **[pre-launch]**. Scope:
- `programs/airbag_{rungs,vault,claims}` and `crates/airbag_guard` after the P1 correctness pass (`docs/ARCHITECTURE.md` §11);
- the SBF build (`docs/SBF_BUILD.md`);
- the LiteSVM CPI suite (`tests/litesvm`, `docs/CU_TABLE.md`).

The earlier reviews are `docs/REVIEW-programs.md` (R1–R7, O1–O16) and `crates/airbag_math/REVIEW.md` (F1–F7, P1–P6). Finding ids here start with `P1-` (program findings) or `V` (test-suite findings).

Nothing was sent to any network. Nothing was committed. No program source was changed: every finding below that needs a program change is **open**, with a repro and a proposed fix. The reason: a change would invalidate the hashes recorded in `docs/SBF_BUILD.md` §3 and `docs/CU_TABLE.md` §0, and those files have other owners. The test suite was changed (V1–V3).

## Verdict

- **No unprivileged path to money was found.** Every attempt below failed on SBF bytecode or was refused by a check I read in the code:
  - getting paid without an in-window Full print;
  - a double payment;
  - draining the reserve or an escrow;
  - front-running initialisation.
- **One High finding blocks deployment.** `initialize_config` and `propose_config` cannot be sent to any cluster (P1-H1). The CPI agent found it; I confirmed it.
- **Two new Medium findings:**
  - one wide-confidence Pyth print stalls the volatility sampler for 6 h (P1-M1);
  - the seed price of a new rung is never checked against the oracle, which contradicts THREAT_MODEL.md T18 (P1-M2).
- **Every number in the agents' summaries reproduced** (§1): test counts, byte-identical SBF hashes, and the CU and size tables.
- **The VM suite had blind spots, now fixed:**
  - it passed on transactions no validator accepts, because LiteSVM ignores the 1,232-byte packet limit (V3);
  - two adversarial steps were vacuous (V1);
  - five refusals were asserted without an error code (V2).

## Findings, by severity

| id | severity | title | status |
|---|---|---|---|
| P1-H1 | **High** (deploy blocker) | `initialize_config` / `propose_config` carry 1,245 B of instruction data, more than one packet | open: owner decision before devnet |
| P1-M1 | **Medium** | One wide-conf grid print stalls the in-order sampler for ≥ 6 h; the stall's returns are dropped from σ̂ | open; VM characterisation test |
| P1-M2 | **Medium** | `create_rung` + `seed_rung` accept any seed price; nothing ties it to the oracle anchor | open; VM characterisation test |
| P1-L1 | Low | Claim terms are read live from a config whose bounds are sign checks only | open |
| P1-L2 | Low | Clearing the pm-AMM halt needs a second 72 h vault queue, which anyone can consume early | open (ops workaround) |
| P1-L3 | Low | Outside liquidity lifts the per-rung cap and can outgrow the keeper's re-anchoring stock | open |
| P1-L4 | Low | Table buckets are step functions; the buyer picks the print and the second | open (calibration) |
| P1-L5 | Low | In the deploy build, a one-print wick pays at most $1,000 per rung, first come first served | by design; disclose |
| P1-L6 | Low | Arm delay (30 s) equals the accepted clock skew (30 s) | open |
| P1-I1–I4 | Info | see §3 | — |
| V1 | test | Vacuous cross-rung step; the non-owner `sell_back` step hit a non-existent account | **fixed** (`tests/litesvm/tests/review_p1.rs`) |
| V2 | test | Five refusals asserted with a bare `expect_err()` | **fixed** (exact codes) |
| V3 | test | LiteSVM ignores the packet limit; the smoke buy was a 1,242 B legacy tx | **fixed** (`env::check_packet_size`) |
| V4 | test | Error paths with no VM case | open (list in §4) |

---

## 1. What was re-run (not taken from the summaries)

| claim | command | result |
|---|---|---|
| host suite 179 / 26 binaries | `cargo test --workspace` | **179 passed, 26 binaries** |
| 239 with all features | `cargo test --workspace --all-features` | **239 passed** |
| `devnet` floors | `cargo test -p airbag_rungs --features devnet` | **21 passed** |
| clippy clean | `cargo clippy --workspace --all-targets [--all-features] -- -D warnings` | clean in both modes |
| reproducible SBF build | rustup-free `cargo-build-sbf --no-rustup-override` (SBF_BUILD §2) with a **new, empty** `CARGO_TARGET_DIR` in a scratch dir | byte-identical to `target/deploy`: rungs `2ace202f…e9e9`, vault `50e0d93d…ad39`, claims `c8604b26…143b`; ELF flags `0x0` |
| feature builds | same, `--features "chainlink phoenix"` / `chainlink` | byte-identical to `tests/litesvm/sbf-features`: `a4e176d9…c4b2`, `4e521996…c547` |
| stack | build logs; `llvm-objdump -d` of the unstripped ELFs | no "overflows the maximum allowed frame space" diagnostic; the deepest `r10`-relative access is `[r10 − 0x1000]`, the outgoing-argument block at the frame bottom (SBF_BUILD §6); nothing beyond the 4 KB frame |
| VM suite 22/22 | `cd tests/litesvm && cargo test` | 22/22 before my changes; **25/25 after** (3 new). A re-run rewrote all 21 `results/*.json` byte for byte (the suite is deterministic) |
| F7 floored buys: 157 | `cargo test -p airbag_claims --test lifecycle -- --nocapture` | floored 25 + 34 + 49 + 16 + 20 + 13 = **157**; a pair proof in 4 of 6 seeds |
| CU_TABLE §2 (all 46 instructions) | per-frame aggregation of `tests/litesvm/results/*.json` | every range matches. Examples: `BuyClaim` 345,841–900,781 (self 125,466–169,294); `PayClaim` 23,990–24,012; `VolSample` 15,720–67,246; `SettleRungs` 28,432–351,153; create+seed transactions 665,037–1,104,886; deploy-build buys with no accrual 345,841–426,552 (the 434,085 is the attached buy of the feature build) |
| CU_TABLE §4/§6 limits | same files | `initialize_config` 1,753 B; `propose_config` 1,588 B; legacy `buy_claim` 1,242 B; post + prove 1,189 / 1,205 B; prove with 12 payouts ok (425,019 CU), 13 fails at 423,213, 22 is refused before execution (67 keys); settle 25 ok, 26–28 fail, 29 refused (66 keys) |

I did not re-run `anchor build`. It rewrites `target/deploy` and, by SBF_BUILD §2, touches rustup toolchain links. SBF_BUILD §3 records that the rustup-free build I ran gives the same bytes.

---

## 2. Findings

### P1-H1 (High, open): the config instructions cannot be sent

- **What.** `ConfigParams` serialises to 1,237 B, so the data of `initialize_config` and `propose_config` is 1,245 B. That is more than a whole packet (1,232 B). v0 transactions and lookup tables shrink keys, not data. CU_TABLE §6.1 has the derivation.
- **Evidence.** `tests/litesvm/results/admin_misc.json`: `initialize_config` 1,753 B, `propose_config` 1,588 B. LiteSVM accepts both because it does not enforce the packet limit.
- **Consequence.** Every VM test boots through a transaction no validator would accept. The program cannot be initialised on devnet or mainnet. Squads cannot work around it either: `initialize_config` needs the program's upgrade authority as the signer, and right after `solana program deploy` that is a hot key sending a top-level transaction. A Squads transaction-buffer path for `propose_config` is still **unverified**.
- **Fix (owner decision; needed before the devnet deploy).** Option (a) alone is not enough. With mainnet pins compiled in, a devnet deployment would still need `propose_config` to re-pin. `propose_repin` cannot do it: it only moves a pin to a strictly newer slot of the same ProgramData (`logic::check_repin`), and `pm_amm_slot` is config-only. Recommended, in one change:
  - `stage_config(offset: u16, bytes: Vec<u8>)`: writes into a staging PDA. Before init it is signed by the upgrade authority, after init by the admin. Each chunk is at most ~900 B.
  - `initialize_config_from_stage` and `propose_config_from_stage`: Borsh-decode, `validate_config`, then proceed exactly as today. The ETA starts at the proposal.
  - `cancel_config` also clears the stage.
  - The VM guard (V3) will then fail on any boot that still sends the old instruction; drop it from `KNOWN_OVERSIZE`.

### P1-M1 (Medium, open): one wide-conf grid print stalls the sampler for six hours

- **What.** `vol_sample` (`programs/airbag_rungs/src/instructions/oracle.rs:63`) validates every print with `check_print(…, checkpoint_max_conf_bps)`, which is 100 bps by default. The in-order rule (`logic::vol_step`) accepts only the print that crosses the next grid point, and Pythnet has exactly one such print.
  - If that print's conf is above 1 % (or its price is ≤ 0), the grid point can never be sampled.
  - No later print crosses it, so every later print fails with `SampleOutOfOrder`.
  - The only way out is the re-base, which needs `now − next > ewma_half_life_s` (6 h) and updates nothing.
- **Effects.**
  - (1) Sales stop 30 min after the last sample (`VolStale`) and stay stopped for about 5.5 h.
  - (2) The re-base drops every return of the stalled window. Wide conf comes with volatile markets, so σ̂ comes out biased low exactly after a crash, while realised volatility is high.
  - (3) The keeper cannot fix it by backfilling: the only valid print for that grid point is the refused one.
- **Repro (SBF).** `tests/litesvm/tests/review_p1.rs::wide_conf_grid_print_stalls_the_sampler_until_rebase`:
  - the 150 bps crossing print of grid `g + 60` → `ConfTooWide` (7011);
  - prints crossing `g + 120 … g + 1,740` → `SampleOutOfOrder` (6033);
  - a buy at +30 min → `VolStale` (6022);
  - a fresh crossing at 21,542 s → `SampleOutOfOrder`; at 21,662 s → re-base, `var_bits` unchanged.
  - Measured stall: **21,660 s**.
- **Likelihood.** Low for BTC, ETH and SOL, where Pyth conf above 1 % is rare. But it is correlated with the events that matter, and nobody needs to cause it.
- **Fix options.** The choice is a design decision; both keep the property that the cranker has no choice of print.
  - (a) For an in-order `Sample`, accept the crossing print whatever its conf; keep the cap only for `Start` and `Rebase`. A wide or outlying print can only raise σ̂, which is conservative.
  - (b) If the crossing print fails the conf cap, advance `last_grid_ts` without touching the reference print or the variance. The next return then spans both intervals. This is deterministic because the conf is part of the unique print.

  Treat `NonPositivePrice` the same way. Either option needs a guard helper that parses a print without the conf cap. Re-run the SBF build and the VM suite afterwards; the characterisation test flips.

### P1-M2 (Medium, open): the seed price is never checked against the oracle

- **What.**
  - `create_rung` checks only that `seed_price_bps` lies within the pm-AMM's 1–99 % (`logic::validate_create`, `programs/airbag_rungs/src/logic.rs:35`).
  - `seed_rung` checks free reserve, same-second and first deposit (`programs/airbag_vault/src/instructions/liquidity.rs:84-104`).
  - Neither reads a print or the vol state. The re-anchor, by contrast, is band-checked against the oracle anchor.
  - THREAT_MODEL.md T18 says "a rogue keeper can move prices only inside the band". That is not true at seed time.
- **Repro (SBF).** `review_p1.rs::seed_price_is_not_checked_against_the_oracle_anchor`:
  - a BTC Down rung whose fair D* (oracle anchor) is 4.72 % is created and seeded at 35 % with $20K: accepted;
  - our `buy_claim` is refused (`PoolOutOfBand`, 7042), so the stale-pool guard protects our buyers;
  - an outsider's direct pm-AMM `UsdcToNo` of $1,000 receives 1,488.22 NO, worth $1,418 at the fair 95.3 %;
  - that is **+$418 of expected value per $1,000**, taken from the vault as the pool's only LP.
- **Bound.** The loss is limited to the pool's curve value: ≈ 60 % of the deposit at a 35 % seed (`spikes/pm-amm/INTERFACE.md` §13.4.5), so up to about $15K per mis-seeded rung at `max_seed_per_rung` = $25K. It repeats per rung. A keeper bug is enough (a stale σ, wrong units); no compromise is needed.
- **Fix.** In `seed_rung` (or `create_rung`), require:
  - the same fresh Full print, pins, `VolState::fresh` and table lookup as the buy gate;
  - `check_pool_band(Φ⁻¹(seed_price), anchor_z(D*), max_dz)`.

  Expected cost: about 0.1M CU, judging by the buy gate's self CU of 125–169K (CU_TABLE §2.3). The 1 %-seed create+seed (1.105M) would then reach about 1.2–1.25M, still under 1.4M; measure it. Update T18 either way.

### P1-L1 (Low, open): claim terms are live config with sign-only bounds

- Proofs and expiries read the live config: `prove.rs:115`, `prove.rs:191` (`asset_terms`), and `policy` for the arm delay, grace, conf caps and `conf_k`.
- `validate_config` (`programs/airbag_rungs/src/logic.rs:176-178`) only requires `arm_delay_s >= 0`, `proof_grace_s >= 0` and `max_conf_bps_single > 0`. `size_threshold` and `pyth_feed_id` are unbounded.
- So after the 72 h public timelock, an admin (the multisig, or someone who compromised it) can make every open claim unpayable and let it expire. Examples: `arm_delay_s = 10^9`; `proof_grace_s = 0`; `size_threshold = 0` with rule (c) compiled out. The reserve is then freed for a timelocked withdrawal.
- Holders can only exit through `sell_back`, at the pool price, and lose the loading.
- **Fix:**
  - bound the terms: arm delay ≤ 120 s, grace ≥ 3,600 s, single conf ≥ 25 bps, `conf_k` ≤ 1, `size_threshold` ≥ the largest tier cap;
  - make an enabled asset's feed id immutable;
  - or snapshot the terms per rung at creation, as `extension_at_create` already does.

### P1-L2 (Low, open): pm-AMM halt clearing is griefable

- `apply_params` (`programs/airbag_vault/src/instructions/admin.rs:138`) is permissionless. It clears `pm_amm_halted` only if the pm-AMM pin matches at that moment (O9).
- If the vault params and the rungs-config re-pin are queued together (same ETA), anyone can call `apply_params` first, while the pin is still stale. That consumes the queue and keeps the halt for another 72 h. The VM test `pm_amm_program_data_slot_mismatch` needed two 72 h cycles for this reason.
- **Fix:** a permissionless `clear_pm_amm_halt` that clears the flag iff `check_pm_amm_pin` passes. The pin itself is already timelocked in the rungs config.
- **Workaround:** queue the vault params at least 1 s after the config, and apply the config first.

### P1-L3 (Low, open): outside liquidity

- `deposit_liquidity` is open to anyone (INTERFACE.md §0 item 4, §13.3.5). `lock_reserve` caps a rung at 5 × `pool_value_now(market)` (`reserve.rs:47`), which counts every LP. So a third party's deposit raises the per-rung cap up to the 25 %-of-reserve bound.
- It also makes the pool deeper than the vault's YES/NO stock can move. A griefer can then push the pool out of band with a fee-free swap, and sales on the rung stay halted (`PoolOutOfBand`); the griefer pays for this as an LP.
- **Fix:** compute the cap on the vault's own LP share (`LpPosition.shares / total_lp_shares`), and alert on foreign LP positions.

### P1-L4 (Low, open): bucket-boundary shopping

- The buy gate picks the path multiplier and the smile from the bucket of `tau = end_ts − now` and of the distance of the buyer's chosen print (`buy.rs:231`).
- The buyer chooses both the print (any Full print ≤ 5 s old, from either receiver) and the second. Near a bucket boundary they can land in the cheaper bucket.
- **Fix:** interpolate between buckets, or take the larger entry within a margin of the boundary.

### P1-L5 (Low, by design): rule (a) is first come, first served

- Risk 9 caps single-print payouts at $1,000 per rung over the rung's life (`claim::single_rule_budget`).
- Rule (c) is compiled out of the deploy build: `chainlink` is not a default feature of `programs/airbag_claims/Cargo.toml`.
- So on a one-print wick, where no second print is through the barrier for rule (b), the first $1,000 of claims that some prover chooses are paid, and the rest are never paid.
- Disclose this in the terms and JUDGES.md. Consider paying in `t0` order, or pro rata within one proof.

### P1-L6 (Low, open): arm-delay margin

- `t0` is the chain `Clock`. A print counts from `t0 + 30 s`, and prints up to `max_future_skew_s = 30 s` ahead of the chain clock are accepted (`PolicyParams::DEFAULT`).
- If the chain clock lags Pyth by Δ, the real buy-after-touch protection is 30 − Δ seconds. The code itself accepts Δ up to 30 s.
- **Fix:** keep `max_future_skew_s` well below `arm_delay_s` (for example 10 s), and have the keeper pause sales when the Clock-vs-Pyth drift exceeds a few seconds.

## 3. Info

- **P1-I1.** The conf-wide breaker (kind 2) still accepts any two qualifying prints 30–360 s apart, so a caller can cherry-pick a pair. It only halts sales. Documented as unchanged.
- **P1-I2.** `flag_dependency_change` cannot flag a ProgramData that was closed, as by a loader-v4 migration: `parse_header` fails with `ProgramDataBadLayout`.
  - Proofs through that stack fail.
  - O13 still blocks expiry when no stack is fully pinned, so no claim expires wrongly.
  - But no outage extension accrues.
  - Treat a non-loader-owned account at the pinned address as a change.
- **P1-I3.** The VM suite moves the sampler forward with synthetic "Pythnet gap" prints (`World::vol_catch_up`). It never measures the production backfill: one Pyth post (99K CU) plus one `vol_sample` (66K) per missed minute.
- **P1-I4.** `prove_touch` and `expire_batch` abort the whole batch on:
  - an account that is not a claim (`Account::try_from`);
  - a claim of another rung;
  - a closed owner USDC account (prove).

  A claim owner can front-run to fail a batch that contains their claim. The prover just retries without it; keepers should pre-filter. The batch is atomic, so this is safe.

## 4. Test-suite findings

- **V1 (fixed).** In `adversarial.rs::wrong_accounts_in_buy_and_prove`, "a claim of another rung in the batch" built a second world and did nothing with it (`let other = Live::new(…); let _ = other;`). `ClaimRungMismatch` had no VM case at all. The "sell_back signed by a non-owner" step derived the claim PDA from the thief's key, so it only showed that a non-existent account fails (3012). The new `review_p1.rs::cross_rung_claims_and_foreign_signers_are_refused` covers it on SBF:
  - two rungs in one deployment;
  - B's claim proven through A → 6008 `ClaimRungMismatch`;
  - a mixed batch → 6008, nothing moved, books intact;
  - a non-owner `sell_back` of the **real** claim account → 2006 `ConstraintSeeds`;
  - B's own proof pays;
  - A's expiry batch containing B's claim → 6008.
- **V2 (fixed).** Exact codes instead of `expect_err()`:
  - re-seed → System `Custom(0)` (already in use);
  - the old non-owner step → 3012;
  - re-anchor away from the anchor → `ReanchorNotToward`;
  - settle with a voided slot → `CheckpointsIncomplete`;
  - tampered Chainlink report → 6007, failing inside the verifier frame.
- **V3 (fixed).** LiteSVM does not enforce the 1,232 B packet limit, and the suite relied on that:
  - every boot sends a 1,753 B `initialize_config` (P1-H1);
  - `tests/smoke.rs` bought with a 1,242 B legacy transaction.

  `Env::record` now calls `check_packet_size`. Any transaction over the limit fails the test unless its label is in `env::KNOWN_OVERSIZE` with a reason: the two config instructions (P1-H1) and the two deliberate legacy-size measurements. The smoke buy is now v0 + ALT.
- **V4 (open).** Error paths with no VM case (host-tested where noted): `BountyRecipientMismatch`; `PairSamePrint` / `PairTooClose` / `PairTooFar` (guard host tests); `ExpiryNotDue`; `RepinStale` and `merge_pins` on SBF (host tests); `NotFullyVerified` on rule (b); `apply_config` ending an outage (R2) on SBF.
- **Not vacuous (checked):**
  - the lifecycle reconciles every tracked USDC account, the replica market state, I1–I3 and the vault books after each step;
  - the sandwich test asserts the floored loading equals the quote and the `(m(1+λ) − 1)·2X·D*` bound;
  - the host regressions (`in_order_sampling_defeats_the_skip_attack`, `self_sandwich_cannot_shrink_the_floored_loading`) assert numeric thresholds, not just success;
  - the expected payouts in `flows::prove` come from the same `claim_payable` the program uses. The VM step therefore checks the wiring, not the rule; the rule has its own host tests.

## 5. Attack checklist (attacker and judge questions)

| question | answer | evidence |
|---|---|---|
| Paid without a valid in-window Full print? | No. A print must be: from an allowlisted receiver and pinned with its Wormhole receiver (R1); Full; the right feed; `t0 + 30 ≤ publish ≤ T`; submitted by `T + 1 h + the rung's extension`; not in the future; at or through the barrier; conf ≤ 25 bps (a) or two distinct prints 1–10 s apart (b). Partial{3} through `rec5EKMG` is refused | `pyth::{accept_print, touch_print, check_touch_pair}`; `adv_prints.json` |
| Double-pay? | No. Claim state is written before the CPI, so a duplicate in a batch sees `Paid`; `Open → terminal` happens exactly once; Paid/Sold/Expired are absorbing | `logic::close_claim`, `claim::transition`; lifecycle "replaying the proof paid nothing" |
| Drain the reserve or an escrow? | No. `pay_claim`, `release_reserve` and `lock_reserve` accept only the claims PDA (`seeds::program`). The destination owner equals the claim owner (I7). Escrow outflows are exactly 2X per closed claim. Seeds and withdrawals take free reserve only; a re-anchor cannot move the reserve (R6). Cross-rung claims are refused (V1) | `reserve.rs`, `prove.rs`, `caps::check_lock`; `review_p1_cross_rung.json` |
| Block payouts, expiries or settlement? | Only with a real dependency redeploy (outage, by design, extends deadlines), by the batch-atomicity griefing of P1-I4 (cheap to route around), or through settlement-challenge chains (bounded: one earlier print per step, within 10 s of t_k). Pauses and breakers stop sales only | `admin.rs::flag_dependency_change`, `fixing.rs` |
| Pause, breaker or dependency-guard abuse? | Pauses: the guardian can stop sales only; only the admin resumes. Breakers 0 and 1 need a real redeploy or grid crossings 300 s apart; breaker 2 can be cherry-picked (P1-I1); halt clearing is griefable (P1-L2) | `adv_sampler_breakers.json`, `adv_pm_amm_pin.json` |
| Cheap cover by moving the pool or the sampler? | The sandwich is floored at D* (F7) or refused out of band. Sampler skipping and non-crossing prints are refused. Residual issues: P1-M1 (data-driven σ̂ bias), P1-L4 (buckets), P1-L6 (clock skew) | `adv_sandwich.json`; `review_p1.rs` |
| Front-run initialisation? | No. `initialize_config` / `initialize_vault` need the upgrade authority; pre-created ATAs and lamport-only PDAs block nothing; a squatted market id only forces a retry | `adv_atas.json`, `adv_creation.json`, `admin_init.json` |
| Rounding? | Every rounding favours the vault or is exact: p̄ rounded up, π rounded up, the pm-AMM fee floored, pool value (cap) floored, the even-count median midpoint exact for Pyth values (multiples of 1e10). Fee split remainder → reserve | `pricing::p_bar_escrowed`, `premium_inner` (`to_u64_ceil`), `fixing::median`, `caps::fee_split` |
| Keeper or factory misbehaviour? | Re-anchors are band-checked; **seeding is not** (P1-M2) | `review_p1_seed_anchor.json` |
| Admin misbehaviour (after the 72 h timelock)? | Claim terms can be changed under open claims (P1-L1); the guardian veto is still open (O3) | `logic::validate_config` |

## 6. Files changed by this review

- `tests/litesvm/tests/review_p1.rs` (new): V1, P1-M1 and P1-M2 on SBF; writes `results/review_p1_{cross_rung,conf_stall,seed_anchor}.json`.
- `tests/litesvm/src/env.rs`: `PACKET_DATA_SIZE`, `KNOWN_OVERSIZE`, `check_packet_size` (V3).
- `tests/litesvm/tests/smoke.rs`: the buy is now v0 + ALT (V3).
- `tests/litesvm/tests/{adversarial,cu,features}.rs`: exact error codes (V2); the vacuous step is removed and points to `review_p1.rs` (V1).
- `tests/README.md`: 25 VM tests, the packet guard, the new file.
- `docs/REVIEW-p1.md` (this file).

**Docs owned elsewhere that are now stale:**
- `docs/CU_TABLE.md` §0 says "22 tests";
- `docs/P0_STATUS.md` (exit gate, toolchains);
- `docs/REVIEW-programs.md` (O-items fixed in P1);
- THREAT_MODEL.md T18 (P1-M2).

## 7. Recommended PLAN.md changes

- **Before devnet:** fix P1-H1 with a staged (chunked) config write, used by both `initialize_config` and `propose_config`. Until then the protocol cannot be initialised on any cluster.
- **Vault → seeding:** a rung's seed price must lie within the z-band of the oracle anchor at creation (fresh Full print + fresh σ̂), as for re-anchors. Add the CU (≈ +0.1M) to the create+seed budget. Correct THREAT_MODEL T18.
- **Vault → EWMA sampler:** in-order sampling must not stall on a print it may not use. Either accept the crossing print whatever its conf (cap only for start and re-base), or advance the grid without an update when that print fails the cap.
- **Safety → config:** bound the claim terms in `validate_config` (arm delay, grace, conf caps, `conf_k`, size threshold ≥ tier cap; feed ids immutable once enabled), or snapshot them per rung.
- **Safety → breakers:** a permissionless `clear_pm_amm_halt` (pin match) instead of tying the clear to `apply_params`.
- **Trigger:** state in the user terms that, in the deploy build (no rule c), a one-print wick pays at most the $1,000 rule-(a) budget per rung, in proof order.
- **Oracle policy:** `max_future_skew_s` ≤ 10 s, below `arm_delay_s`; the keeper pauses sales on Clock-vs-Pyth drift.
- **Caps:** the per-rung pool-value cap should count only the vault's own LP share.
- **Verification:** keep the VM packet-size guard in CI. Add VM cases for V4.
