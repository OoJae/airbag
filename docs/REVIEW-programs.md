# Adversarial review of the on-chain programs

Date: 2026-11-20. Scope: `programs/airbag_rungs`, `programs/airbag_vault`, `programs/airbag_claims`, `crates/airbag_guard`, `crates/pm_amm_cpi`. `crates/airbag_math` is out of scope (it has its own review, `crates/airbag_math/REVIEW.md`).

What was checked against:
- PLAN.md "Airbag spec", "Architecture", "Safety" and "Verification";
- champion.md §4.2, §4.4 and §4.5;
- the red-team findings;
- the P0 spike notes: `spikes/pm-amm/INTERFACE.md`, `spikes/oracles/NOTES.md` and `spikes/phoenix/NOTES.md`.

Earlier passes are logged in `docs/ARCHITECTURE.md` §11 as H1–H2, M1–M7, L1–L7 and N1–N5. This review adds **R1–R7**. They are fixed in code and covered by host tests. It also leaves **O1–O16** open, each with a recommendation.

> **Status update (2026-11-20, after the P1 correctness pass, the P1 verification `docs/REVIEW-p1.md` and the deployment-hardening pass).** §6 below gives the current status of every R and O item; §5's "not verifiable here" items have all been run on SBF in LiteSVM next to the mainnet-dumped dependency ELFs (`tests/litesvm`, 30/30 after the 2026-11-24 verification pass, `docs/REVIEW-p1.md` §9, which added one `create_rung` guard, P1-L7). The original text of §§1–5 is kept as the record of what was found.

How the review was done:
- Every handler and every account struct was read line by line, along with the guard modules they call.
- The checklist was:
  - oracle validation;
  - the crossing and median rules;
  - reserve accounting and caps;
  - escrow;
  - instruction arguments;
  - PDAs and signers;
  - CPI accounts;
  - timelocks and pauses;
  - durable nonces;
  - overflow;
  - rent and account closing;
  - events;
  - griefing.
- Each finding cites code by path. Interface facts cite the spike notes they come from.

Status after the fixes (Rust 1.96, anchor-lang 1.2.2, host only):
- `cargo check --workspace` and `cargo test --workspace` pass: 161 tests in 26 test binaries, 0 failures. With `--all-features`, 217 pass. Both counts include `airbag_math`, which another workstream owns and was not touched here.
- `cargo clippy --workspace --all-targets -- -D warnings` is clean, with and without `--all-features`.
- `anchor idl build` succeeds for all three programs (§4): 18 / 18 / 6 instructions, and 31 / 25 / 23 errors.
- Nothing was built for SBF or executed in a VM: `cargo-build-sbf`, Agave and Surfpool are not installed. The CPI-level behaviour of every fix is still unexecuted (§5).

---

## 1. Findings fixed in this pass

| id | severity | title | status |
|---|---|---|---|
| R1 | Medium | A redeployed Wormhole receiver was not caught per print, so forged `Full` prints could pay claims until someone flagged it | fixed |
| R2 | Medium | Applying any queued config ended an oracle outage, even when the redeployed program was not re-pinned | fixed |
| R3 | Medium | Anyone could `collect` before the final lock and burn the vault's re-anchoring stock, blocking sales on the rung | fixed |
| R4 | Low | The guardian could lift pauses, including the initial sales pause the admin is meant to lift | fixed |
| R5 | Low | After the 72 h fallback was due, a caller could choose the settlement value by choosing which empty checkpoints to record | fixed |
| R6 | Low (hardening) | No post-conditions on the reserve around pm-AMM CPIs that receive it with the VaultAuthority signing | fixed |
| R7 | Info | An automatic drawdown halt overwrote, rather than extended, the global halt | fixed |

### R1 (Medium): Wormhole receiver redeploys were not caught per print

**Problem**
- Each print was checked against the ProgramData of the receiver that owns it (`check_receiver_pin`). The Wormhole receiver behind that receiver was not checked.
- Each receiver's `["config"]` PDA names its own Wormhole receiver:
  - Core `rec5EKMG…` → `HDwcJ…`;
  - Pro-compatible `rec2HHDD…` → `HDw2E…`.
- The receiver accepts an `EncodedVaa` owned by that program as verified (Path B). Path A verifies signatures against a guardian-set account that the same program writes. Source: spikes/oracles/NOTES.md §1.1 and §1.3.
- A malicious or buggy Wormhole redeploy can therefore make an unchanged, still-pinned receiver post a forged print as `Full`.
- Pins 2 and 3 existed in `Config`, but only the manual `flag_dependency_change` read them. An attacker who controls the upgrade can bundle the redeploy, a forged post and `prove_touch` ahead of any flagger.
- All seven Pyth programs share one upgrade authority (NOTES.md §1.1). The receiver-only pin covered only half of that key's reach.

**Fix**
- New helpers in `programs/airbag_rungs/src/logic.rs`:
  - `print_pins` maps a print's owner to its (receiver pin, Wormhole pin);
  - `check_print_pins` checks both ProgramData accounts.
- Every instruction that reads a print now takes the Wormhole ProgramData as well:
  - `vol_sample`, `record_checkpoint` and `challenge_checkpoint` take `wormhole_program_data`;
  - `buy_claim` and `reanchor` take `wormhole_program_data`;
  - `prove_touch` takes `wormhole_program_data_a` and, for rule b, `wormhole_program_data_b`;
  - `trip_breaker` takes `wormhole_program_data_a` and `wormhole_program_data_b`.
- `check_receiver_pin` is gone, so no caller can use the half check.

**Test:** `print_pins_pair_each_receiver_with_its_wormhole_receiver`. It also re-asserts the pinned slots 441,901,675 and 417,825,233.

**Still open**
- A guardian-set rotation is a data change made by a governance VAA signed by the current routers, so it is not a redeploy and no pin sees it. That is the trust assumption on the 3-of-5 routers. Rule c (Chainlink) is the independent check for large claims.

### R2 (Medium): Applying any config ended an oracle outage

**Problem**
- `apply_config` reset `oracle_outage_since` whenever an outage was active, whatever the applied config pinned.
- Example: a config queued *before* a receiver redeploy (say, a guardian change) applies three days later. The outage ends, the proof-deadline extension stops growing, and `expire_batch` can run, while proofs through the redeployed stack still fail their per-print pin check.

**First fix, and why it was replaced**
- The first fix read the four ProgramData accounts from `remaining_accounts`.
- That let anyone front-run the honest applier with an empty account list: the call consumed a valid re-pin and left the outage on, so the team had to queue another re-pin and wait another 72 h, and the attacker could do it again.

**Final fix**
- `ApplyConfig` has four named accounts: `pyth_core_program_data`, `pyth_pro_program_data`, `wormhole_core_program_data` and `wormhole_pro_program_data`.
- Each must be the address the *applied* config pins (`RungsError::PinAccountMismatch`, appended so existing codes keep their numbers).
- The outage ends only if all four builds match (`logic::outage_repinned`). The result depends on chain state alone.
- Code: `programs/airbag_rungs/src/instructions/admin.rs` `handle_apply_config`.

**Test:** `an_outage_ends_only_on_a_matching_repin`. It covers a match, a still-moved Wormhole build, missing accounts, swapped accounts, and a wrong owner.

### R3 (Medium): `collect` could burn re-anchoring stock

**Problem**
- `collect` is permissionless. Before resolution it called `redeem_pair(min(YES, NO))` at any time.
- The deployed pm-AMM has no `mint_pair`. The vault's YES and NO, from residual claims and from escrowed YES of paid or expired claims, are its only re-anchoring stock (INTERFACE.md §13.3), and `redeem_pair` has no time or resolution check (INTERFACE.md §3).
- Anyone could therefore burn the matched pairs after every `claim_residuals`. That left the keeper only the unmatched side, so it could re-anchor in one direction only.
- The stale-pool guard then blocks sales on that rung. This griefs liveness and costs only transaction fees.

**Fix**
- `vault::logic::collect_path` returns:
  - `ClaimWinnings` after resolution;
  - `RedeemPairs` only once the inventory is `INV_LOCKED` (past `final_lock`);
  - otherwise nothing (`FinalLockNotReached`).
- This is the order docs/ARCHITECTURE.md §4.1 already described ("after the final lock"). `lifecycle.rs` already followed it.

**Test:** `collect_waits_for_the_final_lock_before_resolution`.

### R4 (Low): The guardian could lift pauses

**Problem**
- `set_pause` accepted the guardian or the admin in both directions.
- PLAN.md "Safety" and champion.md §4.5 say the guardian "can only pause". `initialize_config` leaves sales paused "until … the admin unpauses".

**Fix:** `logic::set_pause_allowed`. The guardian may pause; only the admin may lift a pause. The durable-nonce rule from M4 still applies to every call that lifts a pause.

**Test:** `only_the_admin_lifts_a_pause`.

### R5 (Low): Choosing the fallback value by choosing what to record

**Problem**
- Regular checkpoints could get their *first* record at any time after t_k, including after T + 72 h.
- Suppose some slots were never recorded on time but archived prints exist for them. Once the fallback was due, a caller could pick:
  - no new records, so the fallback print decides;
  - one new record, giving the lower median of three;
  - two new records, giving the lower median of four.
- That is a choice among several valid values. N1 (wait for pending windows) does not prevent it, because the caller creates the records.

**Fix**
- `airbag_guard::fixing::fresh_record_allowed`: a regular slot accepts its first record only before `T + fallback_after_s`.
- Challenges still use `record_allowed`, so a record made just before the deadline stays challengeable after it. Otherwise a late, non-earliest record would become unchallengeable.
- New `GuardError::CheckpointRecordingClosed`, with its Anchor code appended (7051).

**Test:** `record_windows`, extended.

**Remaining edge**
- With the `chainlink` feature, a *voided* slot can still be filled from Chainlink after the deadline. That brings back a small choice, but only after a proven equivocation, and the feature is off by default.

### R6 (Low, hardening): Reserve post-conditions around pm-AMM CPIs

**Problem**
- `seed_rung`, `reanchor` and `collect` pass the reserve ATA to the pm-AMM as `user_collateral`, with the VaultAuthority signing.
- The pm-AMM is unaudited and single-key upgradeable. The slot pin stops a redeploy, but nothing bounded what the pinned build does to the reserve.
- `collect` also used `saturating_sub`, which would have hidden a decrease.

**Fix:** `airbag_guard::caps::check_reserve_move` (new `GuardError::ReserveDelta`, code appended) checks:
- `seed_rung`: exactly `amount` leaves, then I1 is re-checked;
- `reanchor`: the reserve is unchanged, because YES↔NO swaps are fee-free (INTERFACE.md §5);
- `collect`: the reserve never decreases.

**Test:** `reserve_moves_around_pm_amm_cpis`.

### R7 (Info): A drawdown halt overwrote the global halt

**Problem:** `pay_claim` set `global_halted_until = now + window`. A longer halt already in place could be shortened.

**Fix:** it now takes the max, as `trip_breaker` already did. Code: `programs/airbag_vault/src/instructions/reserve.rs`.

---

## 2. Open findings (recommendations, as found; current status in §6)

| id | severity | finding | recommendation |
|---|---|---|---|
| O1 | Medium | The volatility sampler is permissionless, and the cranker chooses timing | grid-sample on the crossing print |
| O2 | Medium | Re-pins use the 72 h config timelock, not the 24 h dependency delay in PLAN, and one stack's redeploy stops every Pyth path | a pin-only queue with its own delay; per-stack outages |
| O3 | Medium | Timelocks can be set to 0, and nobody but the admin can cancel a queued change | a compile-time floor; a reviewed cancel path |
| O4 | Low | `proof_extension_s` is global and grows forever | snapshot it per rung |
| O5 | Low | `admin` cannot be rotated in either program | a timelocked admin change |
| O6 | Low | The captains pool has no outflow | add a timelocked distribution, or route its share to the treasury until P3 |
| O7 | Low | About 0.0132 SOL per rung of our own accounts is never closed | close instructions after the rung is fully done |
| O8 | Low | The fallback's lower median of an even count favours YES on Down rungs | use the midpoint of the two middle values |
| O9 | Low | Vault `apply_params` clears `pm_amm_halted` unconditionally | clear it only when the pm-AMM pin matches |
| O10 | Low | The 4σ breaker can be tripped by cherry-picking a print pair | anchor the pair to a grid |
| O11 | Low | `collect` needs both vault YES and NO ATAs, but `claim_winnings` closes them | create them idempotently inside `collect` |
| O12 | Low | `conf_k_num` and `conf_k_den` are unbounded | bound them in `validate_config` |
| O13 | Low | An unflagged redeploy of *both* receiver stacks lets claims expire while proofs are impossible | `expire_batch` requires one fully pinned stack |
| O14 | Info | Nothing pays for recording or challenging checkpoints | keeper SLO; optional bounty |
| O15 | Info | `create_rung` and `seed_rung` do not reject durable nonces | optional |
| O16 | Info | Market-id squatting forces only a retry; it is not VM-tested | VM test (§5) |

**O1: the sampler can be steered.**
- `vol_sample` accepts any fresh (≤ 30 s) Full print published ≥ 60 s after the previous sample, from anyone (`programs/airbag_rungs/src/instructions/oracle.rs`).
- A cranker who usually lands first can choose *when* to sample. Sampling only when the price has reverted, for example, biases σ̂ down.
- σ̂ sets the anchor D*, which drives three things:
  - the 1–35 % sales band;
  - the stale-pool z-band;
  - the target the keeper re-anchors to.
- A biased σ̂ therefore shifts where the vault's pool sits relative to fair value.
- Recommendations:
  - sample on a fixed grid: the only acceptable print for sample k is the crossing print of `last + k·interval`, as the checkpoints already do;
  - or make the keeper the sampler, with a permissionless fallback after a delay;
  - monitor σ̂ against an off-chain estimate either way.

**O2: dependency re-pins are slow, and outages are coarse.**
- PLAN.md "Safety" and champion.md §4.5 say new Pyth, Phoenix, Hawkeye or Chainlink builds are "re-allowlisted by the multisig after a 24h delay".
- The code re-pins through the general config queue, whose timelock is 72 h. Any Pyth-path redeploy, including Pyth's own routine upgrades (the 2026-08-26 migration redeployed a Wormhole receiver, NOTES.md §1.1), therefore stops all of the following for at least 72 h:
  - Pyth proofs (deadlines extend);
  - checkpoints;
  - settlement;
  - expiry;
  - sales;
  - re-anchoring;
  - sampling.
- Settlement during an outage is deliberately refused. A record made shortly before an unflagged redeploy lost part of its challenge window, and the redeploy time cannot be recovered on-chain, so evaluating finality "as of the flag" would be unsafe.
- Recommendations:
  1. a pin-only queue (`propose_repin` / `apply_repin`) with its own shorter delay (PLAN: 24 h);
  2. per-stack outages. Both stacks carry the same Pythnet messages (NOTES.md §1.1), so a print from a still-pinned stack stays valid, and only proofs needing the broken stack wait;
  3. store each record's slot, so a future version can judge finality against the redeploy slot.

**O3: timelock floor and veto.**
- `validate_config` and `validate_params` accept `timelock_s >= 0`. Locations: `programs/airbag_rungs/src/logic.rs` `validate_config`, `programs/airbag_vault/src/logic.rs` `validate_params`.
- A compromised admin can queue timelock = 0 (public for 72 h) and then make instant changes, for example pinning a malicious "receiver" program.
- Only the admin can cancel a queued config or tables change, and vault params have no cancel at all.
- Recommendations:
  - a compile-time floor on mainnet builds (PLAN: 72 h), relaxed under a `devnet` feature;
  - decide deliberately whether the guardian may cancel queued changes. A guardian veto would also be able to block re-pins indefinitely, which interacts with O2.

**O4: a global, ever-growing extension.**
- `Config.proof_extension_s` is added to *every* rung's deadline, including rungs created after the outage. That keeps reserve locked longer than needed: capital efficiency, not safety.
- Recommendation: store the extension value in `Rung` at creation and use `extension_now − extension_at_create`.

**O5: no admin rotation.**
- `Config.admin` and `Vault.admin` are set once at initialisation. A Squads migration needs a program upgrade.
- Recommendation: add `admin` to the timelocked params.

**O6: captains pool.**
- `sweep_fees` sends 15 % of creator fees to `["captains_pool"]`, and no instruction moves funds out. The funds are recoverable only by a program upgrade.
- Recommendation: a timelocked `distribute_captains`, or route the 15 % to the treasury until the P3 captains feature exists.

**O7: rent never reclaimed.**
- The following are never closed: `Rung`, `Fixing`, `RungEscrow` and its three ATAs, `RungInventory`, each `Tables` version, and the vault's YES/NO ATAs (which `claim_winnings` closes, with rent to the VaultAuthority).
- That is about 0.0132 SOL per rung on top of the pm-AMM's 0.0392 SOL (docs/ARCHITECTURE.md §3).
- Recommendation: close instructions once the rung is resolved, every claim is terminal and `collect` has run, with rent to the original payer or the team.

**O8: biased fallback median.**
- `fixing::lower_median` with 4 values takes the 2nd smallest, which tilts Down rungs toward YES and Up rungs toward NO.
- Recommendation: use the midpoint `(a + b)/2`, which is exact in i128 except for 1e-18 rounding, or require an odd count.
- This only matters after 72 h with a voided slot.

**O9: the vault's pm-AMM halt.**
- `apply_params` sets `pm_amm_halted = false` on any params change.
- Every pm-AMM CPI also checks the pin, so sales stay blocked either way. Only the defence-in-depth flag is lost.
- Recommendation: clear the flag only when the pm-AMM ProgramData matches the rungs config's `pm_amm_slot`.

**O10: breaker cherry-picking.**
- `trip_breaker` kinds 1 and 2 accept any two prints 240–360 s or ≥ 30 s apart, with only the later one fresh.
- Choosing the pair with the largest move makes the 4σ test fire more often than nominal. Each trip halts that asset's sales for 30 min. This is griefing only.
- Recommendation: anchor the earlier print to a grid, as in O1, or use the sampler's stored reference print.

**O11: collect after `claim_winnings`.**
- `claim_winnings` closes the vault's YES and NO ATAs (INTERFACE.md §3).
- Later payouts and expiries recreate YES with `init_if_needed`, but `Collect` requires both ATAs to exist. Someone must create the NO ATA first; anyone can do it permissionlessly with the ATA program.
- Separately, the prover who paid for `vault_yes` loses that rent to the VaultAuthority when it is closed.
- Recommendation: give `Collect` a payer and `init_if_needed`.

**O12: unbounded confidence parameters.**
- `conf_k_num` and `conf_k_den` are only checked for sign. Extreme values overflow i128 in `pyth::is_through`.
- The overflow aborts the transaction, so the result is never wrong. But an admin misconfiguration would then stop every proof.
- Recommendation: bound both, for example den ≤ 10⁶ and num ≤ 10·den.

**O13: an unflagged double-stack redeploy.**
- If both receiver stacks are redeployed and nobody calls `flag_dependency_change`, `expire_batch` can expire claims that could not be proven.
- With one stack still pinned, provers use that stack, so this needs both.
- Recommendation: `expire_batch` takes the four ProgramData accounts and requires at least one fully pinned stack (receiver + Wormhole). Keepers should flag within one slot of any redeploy.

**O14: unpaid cranks.**
- Recording and challenging checkpoints is unrewarded. Settlement liveness rests on our keeper and on the 72 h fallback.
- Recommendation: a keeper SLO, plus an optional bounty from the bounty pool for the record that finally stands.

**O15: durable nonces on keeper instructions.**
- `create_rung` and `seed_rung` (factory and keeper keys) accept durable-nonce transactions.
- A stale pre-signed creation is bounded: the end time must be in the future, the seed is ≤ `max_seed_per_rung` and comes from free reserve, and both keys are needed.
- Optional: reject durable nonces there too.

**O16: squatted market ids.**
- A front-runner who creates our random 48-bit market id first makes `create_rung` fail with `MarketIdInUse`. The whole transaction reverts and the keeper retries with a fresh id. The `Rung` PDA is keyed by (asset, direction, barrier, T), not by the market id, so nothing is burned.
- Pre-funding the market PDA with lamports does not block Anchor's `init`.
- Neither case has run in a VM yet (§5).

---

## 3. Checklist results

| area | result | where |
|---|---|---|
| Oracle validation: owner | allowlist `{rec5EKMG, rec2HHDD}`, plus the receiver pin and (R1) the Wormhole pin per print | `pyth::accept_print`, `logic::check_print_pins` |
| discriminator, layout | `PriceUpdateV2` discriminator; variant-dependent offsets (Full 133 B, Partial 134 B) | `pyth::parse` (tested on 12 mainnet accounts, NOTES.md §1.2) |
| verification level | `Full` only; `Partial{3}` (rec5EKMG atomic posts) rejected | `pyth::accept_print`, test `touch_single_rules` |
| feed id | per asset from `Config` (`asset_terms`, so disabling an asset never blocks payouts or settlement) | all print paths |
| conf | 0.25 % (rule a), 2 % each (rule b), 1 % checkpoints, 0.25 % buys; exact u128 | `pyth::conf_within` |
| window | `t0 + 30 s ≤ publish ≤ T`, `publish ≤ now + 30 s`, `now ≤ T + 1 h + extension` | `pyth::rung_window`, `TouchEvidence::covers` |
| replay | one print may pay every claim armed before it (intended); a claim pays once (status written before the transfer; a duplicate in the batch is skipped) | `prove.rs`, `logic::claim_payable` |
| Crossing rule | earliest valid print with `t_k ≤ publish ≤ t_k + 10 s` and `prev < publish`, earlier-print challenges for 10 min. The earliest such print is the crossing print (`prev < t_k ≤ publish`), so an honest challenger always converges to it | `pyth::check_checkpoint_at_or_after`, `supersedes` |
| Median | normal: median of 5 final; fallback: lower median of ≥ 3 final, waits for pending windows (N1) and freezes fresh records at the deadline (R5); O8 bias | `fixing::settle_normal/settle_fallback` |
| Equivocation | same publish time, different `(prev, price, conf, expo)`, both valid → void. Honest data cannot trigger it: a second aggregate in the same second has `prev == publish` and fails validity, and both receivers verify the same emitter under the same router set (NOTES.md §1.1) | `pyth::equivocates` |
| Reserve accounting (I1) | locks checked against the post-loading balance; `pay_claim` and `execute_withdrawal` re-check; seeds and withdrawals use free reserve only; R6 post-conditions | `caps::check_lock/check_free/check_reserve_covers` |
| Caps (I8) | tier, per rung `min(25 % reserve, 5 × pool value now)`, per asset-direction 60 % | `caps::check_lock`, randomized test |
| Escrow = 2X (I2) | books and token balance checked after every buy, payout, sale and expiry | `claim::EscrowBook`, `lifecycle.rs` |
| No outcome argument (I5) | unchanged by this review; the new accounts carry no data; arguments re-audited from the regenerated IDLs (§4) | `settle.rs` computes `Side` |
| PDA seeds and bumps | canonical bumps stored at init and reused; cross-program PDAs use `seeds::program`; `Account<T>` owner and discriminator checks for every cross-program read | all account structs |
| Signer checks | admin `has_one`; guardian (R4); factory and keeper by key; `claims_authority` PDA for lock/release/pay/bounty; owner for `sell_back` and `close_claim` | — |
| CPI programs | `Program<PmAmm>`, `Program<Token>`, Metaplex by address; Chainlink verifier and Hawkeye by id; return-data program id checked | `create_rung.rs`, `chainlink::cpi`, `phoenix::cpi` |
| CPI accounts | pm-AMM PDAs derived; market, mints and vault from `Rung`; `creator_usdc` = ATA(MarketAuthority, USDC) (L1); `dao_usdc` validated by the pm-AMM (owner `PROTOCOL_DAO`, INTERFACE.md §3); reserve, fee and bounty pools by stored address | — |
| Timelocks | config, tables and vault params queued and applied permissionlessly after the ETA; withdrawal destination fixed at request time; O3 | `caps::check_timelock` |
| Pauses | sales and re-anchoring pauses and breakers stop new business only; payouts, expiries, settlement and reserve never consult them. Outages (dependency redeploys) also freeze proofs, expiry and settlement, with deadline compensation (O2) | `buy.rs`, `reserve.rs` |
| Durable nonces | every admin instruction; `set_pause` only when lifting (M4); O15 | `onchain::reject_durable_nonce` |
| Integer overflow | checked arithmetic throughout the books; i128 for prices; `overflow-checks = true` in release; O12 | — |
| Rent and closing | `close_claim` refunds the owner; LpPosition refunded on full withdrawal; O7, O11 | — |
| Events | every state-changing instruction emits; `ConfigApplied` reports whether the outage cleared (R2) | `events.rs` ×3 |
| Griefing | squatted ids (O16); pre-created ATAs (H2, `init_if_needed`); `collect` (R3); `apply_config` front-run (R2); breaker cherry-picking (O10); pre-funded PDAs | — |

---

## 4. Interface changes made by this review

These are changes to the IDLs. Nothing is deployed, so no client or keeper breaks.

| instruction | change |
|---|---|
| `airbag_rungs::apply_config` | + `pyth_core_program_data`, `pyth_pro_program_data`, `wormhole_core_program_data`, `wormhole_pro_program_data` (the addresses the applied config pins) |
| `airbag_rungs::vol_sample`, `record_checkpoint`, `challenge_checkpoint` | + `wormhole_program_data` |
| `airbag_claims::buy_claim` | + `wormhole_program_data` (30 → 31 accounts) |
| `airbag_claims::prove_touch` | + `wormhole_program_data_a`, optional `wormhole_program_data_b` (29 → 31 accounts, plus 2 per claim) |
| `airbag_vault::reanchor` | + `wormhole_program_data` (23 → 24 accounts) |
| `airbag_vault::trip_breaker` | + optional `wormhole_program_data_a`, `wormhole_program_data_b` |
| errors | `RungsError::PinAccountMismatch` (6030); `GuardCode::CheckpointRecordingClosed` (7051) and `GuardCode::ReserveDelta` (7052), pinned by `guard_errors_map_to_offset_codes`. All appended, so existing codes keep their numbers |

Instruction counts are unchanged (18 / 18 / 6), and so is every instruction's data. The argument lists were re-read from the regenerated IDLs and still contain no price, odds, touch time or outcome (I5). Account sizes are unchanged: no state struct was touched.

---

## 5. Not verifiable here (needs Agave or Surfpool)

- **SBF build, stack and CU for the new accounts.** `buy_claim` and `prove_touch` each gain accounts. Re-check "Stack offset exceeded" warnings and CU (docs/ARCHITECTURE.md §9 items 1, 2 and 5).
- **The R1 path end to end.** Run a Pyth Full post through each receiver in LiteSVM with the dumped Wormhole ELFs. Then change the Wormhole ProgramData slot and confirm that `prove_touch` and `record_checkpoint` refuse.
- **R2 against real loader accounts.** Use the dumped ProgramData images in `spikes/oracles/fixtures/program_probe.json`.
- **R3 and R6 against the real pm-AMM.** Run `redeem_pair` before and after the final lock. Re-anchor and seed with the reserve delta asserted.
- **The VM-only adversarial cases** in docs/ARCHITECTURE.md §9 item 11:
  - a squatted market id;
  - a pre-created ATA;
  - a wrong reserve;
  - a durable-nonce admin transaction;
  - a modified pm-AMM ProgramData slot.

---

## 6. Current status of every finding (2026-11-20, after the deployment-hardening pass)

Evidence column: host test / SBF test in `tests/litesvm` (all on the build of `docs/SBF_BUILD.md` §3).

| id | status | evidence |
|---|---|---|
| R1 | fixed | host `print_pins_pair_each_receiver_with_its_wormhole_receiver` / SBF `adversarial.rs::forged_partial_and_misowned_prints_are_refused` (unflagged Wormhole redeploy → `ProgramUpgraded`) |
| R2 | fixed | host `an_outage_ends_only_on_a_matching_repin` / SBF `adversarial.rs::oracle_redeploys_repins_and_expiry_stack_rule` (outage ends only after the 24 h re-pin of the live build) |
| R3 | fixed | host `collect_waits_for_the_final_lock_before_resolution` / SBF `lifecycle.rs` (redeem after `final_lock`, `claim_winnings` after resolution) |
| R4 | fixed | host `only_the_admin_lifts_a_pause` / SBF `adversarial.rs::durable_nonce_admin_transactions_are_rejected` (guardian `set_pause(false)` → `NotGuardian`) |
| R5 | fixed | host `record_windows` |
| R6 | fixed | host `reserve_moves_around_pm_amm_cpis` / SBF: every seed, re-anchor and collect in the suites asserts the reserve delta |
| R7 | fixed | code (`max` with the existing halt) |
| O1 | fixed (P1 pass, in-order grid sampler); extended by P1-M1 (an unusable grid print is skipped, not frozen) | host `in_order_sampling_defeats_the_skip_attack`, `wide_prints_keep_the_sampler_running_and_unbiased` / SBF `adversarial.rs::sampler_and_breakers_cannot_be_steered`, `review_p1.rs::wide_conf_grid_print_is_a_missing_point` |
| O2 | part 1 fixed (24 h pin-only queue); parts 2–3 (per-stack outages, per-record slots) **open** | SBF `adversarial.rs::oracle_redeploys_repins_and_expiry_stack_rule` |
| O3 | floor and cancel fixed; the guardian **veto stays open** (governance decision) | host `timelock_and_repin_delay_floors`, `vault_timelock_floor` / SBF `adversarial.rs::durable_nonce_admin_transactions_are_rejected` |
| O4 | fixed | host `outage_extension_is_per_rung` |
| O5 | fixed | host `admin_is_a_timelocked_param` |
| O6 | **open** (product decision on the immutable 40/25/15/20 split) | — |
| O7 | **open**; the per-rung rent is now about 0.0144 SOL (the frozen terms added 145 B to `Rung`) | docs/ARCHITECTURE.md §3 |
| O8 | fixed | host `even_count_median_is_the_midpoint` / SBF `cu.rs::settlement_batches_fallback_and_challenges` (4-slot midpoint) |
| O9 | fixed; and the halt now also clears without any params queue (`clear_pm_amm_halt`, P1-L2) | SBF `adversarial.rs::pm_amm_program_data_slot_mismatch` |
| O10 | fixed | host `breaker_pair_is_fixed_on_the_grid` / SBF `adversarial.rs::sampler_and_breakers_cannot_be_steered` |
| O11 | fixed | SBF `lifecycle.rs` (second `collect` after `claim_winnings`) |
| O12 | fixed; tightened to k ≤ 1 (P1-L1) | host `confidence_parameters_are_bounded` |
| O13 | fixed | host `expiry_needs_one_fully_pinned_stack` / SBF `adversarial.rs::oracle_redeploys_repins_and_expiry_stack_rule` |
| O14 | **open** (operational) | — |
| O15 | **open** (optional): the staleness risk is smaller now that `seed_rung` requires a print ≤ 5 s old (P1-M2), so a stale pre-signed create+seed fails | — |
| O16 | fixed (tested) | SBF `adversarial.rs::squatted_market_id_and_create_without_seed` |

Findings of the later passes (`docs/REVIEW-p1.md`): P1-H1, P1-M1, P1-M2, P1-L1, P1-L2, P1-L3 (cap), P1-L4, P1-L6 and P1-L7 (verification pass, §9: a new rung on an existing fixing must share its frozen feeds) are **fixed**; P1-L5 is by design (disclose); the P1-L3 re-anchoring-stock griefing and P1-I1–I4 stay documented. Details and measurements: `docs/REVIEW-p1.md` §8.
