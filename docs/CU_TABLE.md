# Compute units, transaction sizes and account counts (measured on SBF)

Status 2026-11-20 (UTC), **[pre-launch]**, after the **deployment-hardening pass** (`docs/REVIEW-p1.md` §8); re-measured 2026-11-24 on the verification-pass build (`docs/REVIEW-p1.md` §9: `create_rung` +17–41 CU for the fixing-feed check, failed paths ±2–3 CU, every other number unchanged); **re-measured 2026-11-25 with the real program ids** (docs/SBF_BUILD.md §3): every PDA and every ATA of a PDA moved, so bump searches changed CU by up to ±18K per instruction (mostly ATA creation, `stage_write`, `init_vol`, `create_rung`/`seed_rung`); transaction sizes, outcomes and error codes are unchanged; **re-measured 2026-11-25 for the format-v2 pricing tables** (docs/TABLES.md "Format v2", V2.7; docs/SBF_BUILD.md §3): every instruction that reads `Tables` decodes 2,236 B instead of 714 B (+7.2K), and `buy_claim`, `seed_rung` and `reanchor` compute the k keys (+13K more), so they cost **+19.6–21.4K** each; `update_tables` +65.7K, `activate_tables` / `cancel_tables` +42.4K; nothing else changed and no transaction grew (the 785 transactions of the earlier suites matched one for one); **re-measured 2026-11-25 for the tables hardening** (docs/TABLES.md V2.12–V2.18; docs/SBF_BUILD.md §3): `buy_claim` +22K (the anchor D\*, the interpolation, the up refusal, the 3,292 B `Tables` decode), `seed_rung` and `reanchor` +5–6K, `update_tables` +52K, `activate_tables` / `cancel_tables` +28.5K, the attached buy +23K; tables staging is 6 chunks; no other transaction grew (1,547 transactions in the 38 tests). These numbers close the P0 exit gate (`docs/P0_STATUS.md` §1 rows 7a, 7e, and "Exit"). Every number here was **measured**: our three programs ran as SBF bytecode in LiteSVM, next to the mainnet-dumped bytecode of every dependency, in real transactions. The exceptions are labelled "composed" (§5) or "computed" (the Squads v4 wrapper sizes, §7). Nothing was sent to any network.

**Phase 3b (2026-12-06, docs/TABLES.md V2.19), re-measured on its SBF build:** the VM suite's 38 tests, instruction by instruction against the tables-hardening build: own CU of `buy_claim` +0.4–0.6K (0.170–0.218M own), `seed_rung` +0.35K, `reanchor` +0.15–0.22K; `update_tables`, `activate_tables`, `cancel_tables`, `create_rung`, `vol_sample`, `stage_write` unchanged (±3 CU). Those cases never take the S1 path (no Monday-ending OTHER rung in its last 8 d); there, `buy_claim` prices one more D\* from the shared parts and one more `table_entry` (an estimate of +15–25K, not measured on the VM), still well inside `CU.buy` 600K. Every flow keeps its budget.

**S1 path measured (2026-12-07, docs/TABLES.md V2.20, the deploy build `0a3a4ea8…` claims):** `tables_v2.rs::s1_premium_is_the_dearer_of_both_entries` buys a Monday-00:00 rung of class OTHER at τ = 8.499 d (the to-Monday entry considered, V2.19 S1, priced as V2.20's M and floor) and a control rung ending Monday 01:00 at the same τ (no S1), same seed, cover $100, no pending accrual. `buy_claim` own CU **202,232** against **179,828** (**+22.4K**: the second `table_entry`, the second LUT D\*, the up refusal at the larger s and `dearer_entry`); transaction **468,084** against **445,210** (+22.9K). Two later buys on the S1 rung (cover $100 and $60, a print 0.09 z below the pool) cost 211,714 / 210,124 own, 476,577 / 475,008 per transaction. The S1 buy stays inside `CU.buy` 600K, and +22K on `buy_claim`'s 0.84–0.95M with a pending accrual stays inside the 1.4M limit. The review's measurement on the V2.19 build was +19.5–24.2K. Off the S1 path nothing moved: across the other 38 tests (`scripts/.qa/20261207T015657Z`, against the phase-3b results) the 120 `buy_claim` calls cost +2–3 CU each, every other instruction is identical, and no transaction grew.

**Short answer.**
- Every user, keeper and admin flow fits in 1.4M CU **and** in one 1,232-byte packet.
- `buy_claim` costs **0.39–0.48M CU** when the pool has no pending accrual and **0.84–0.95M** when it pays the pm-AMM accrual (about 0.475M per market per clock second, whatever the gap). PLAN's figure was 0.70–0.73M.
- `buy_claim` + Flight order fits in one v0 transaction with an ALT, **measured** in LiteSVM on Phoenix's localnet exchange (mainnet Phoenix/Flight/Hawkeye ELFs, feature build, 2026-12-07): **0.604M CU** without a pending pm-AMM accrual and **1.080M** with one; 650 B, 49 keys (§5). Flight cost 104–111K there against the fixture's thin book; with the 283.7K of the mainnet sample instead, the worst case is about 1.26M.
- **What did not fit before, and now does (§6):**
  - `initialize_config` / `propose_config` carried 1,245 B of data; the config and the tables are now **staged in ≤ 620 B chunks**. The largest admin transaction is 1,011 B, and every admin instruction also fits a **Squads v4 proposal** (≤ 1,213 B with a priority fee, §7);
  - `prove_touch` ran out of its 32 KB heap at the 13th payout; a payout now allocates nothing, so a batch pays **20 claims** (the 64-account lock limit) in 0.659M CU;
  - `create_rung + seed_rung` now also checks the seed against the oracle anchor (+65–80K CU, +20K for the format-v2 lookup, +6K for the anchor smile): **0.75–1.21M CU**, sent as v0 + ALT (857 B).

## 0. Setup and how to reproduce

| item | value |
|---|---|
| VM | LiteSVM `=0.16.0` (agave 4.2.2 program runtime, litesvm's mainnet feature set), host Rust 1.96 |
| our programs | `target/deploy/airbag_{rungs,vault,claims}.so` built as in docs/SBF_BUILD.md §2. sha256 `7cf52849…1c45` / `c4c5ad41…bd64` / `0a3a4ea8…6895` (docs/TABLES.md V2.20, 2026-12-07; phase 3b V2.19's were `7cf52849…` / `b01cbbbb…` / `cf04d58a…`, the tables hardening's `4db4a2bb…` / `e1191826…` / `14367fbc…`), identical to docs/SBF_BUILD.md §3. Loaded at the real program ids, with the ProgramData upgrade authority set to the test deployer |
| feature build (§2.4, §5 only) | `tests/litesvm/scripts/build_feature_sbf.sh`: claims with `chainlink phoenix` (sha256 `ab934d9a…d5fd`, 2026-12-07: the exposure cap and native Catch), rungs with `chainlink` (`ff9c61df…b450`). Platform-tools v1.54, SBPF v0, private target dir. **Not deployable** |
| Phoenix localnet exchange (§2.4, §5) | Phoenix's own LiteSVM fixture (`phoenix-rise-litesvm-test` 0.10.2) on the dumped mainnet Phoenix, Ember, Hawkeye and Flight ELFs, built and exported by `spikes/phoenix/harness/tests/export_localnet.rs` (git-ignored `fixtures/localnet/state.json`) and loaded next to our programs by `tests/litesvm/src/phoenix.rs`. It cannot be linked into this crate (`airbag_math` pins `fixed` 1.28.0, `phoenix-rise-math` pins 1.29.0). BTC at 100,000, isolated 0.05 / 0.03 BTC longs opened through Flight; BTC is Phoenix asset 0 there (1 on mainnet), set in the suite's config |
| pm-AMM, SPL Token (p-token), ATA, Metaplex | `spikes/pm-amm/{pm_amm.so, deps/*.so}`. The pm-AMM ProgramData slot is set to the pin, 457,158,853 |
| Pyth receivers, Wormhole receivers, Chainlink verifier and their config / guardian-set accounts | `spikes/oracles/replay/state/` (manifest: deploy slots, sha256). ProgramData slots are set to the pins: 327,047,637 / 417,825,260 / 441,901,675 / 417,825,233 / 306,675,177 |
| Hawkeye, Phoenix and the trader snapshot | `spikes/phoenix/harness/fixtures/` (sha256-checked at load). Hawkeye slot 466,314,629 |
| real signed data | BTC/USD archived payload (VAA with 3/5 guardian signatures + Merkle proof, 61,916.38 at 2026-11-20T00:00:00Z), re-posted through `rec2HHDD` `post_update_atomic`, which records it as **Full**. Chainlink report from mainnet tx `F7t8WvTL…` (BTC/USD 63,097.10) |
| injected prints | `PriceUpdateV2` images written with `set_account`, owned by `rec2HHDD`, for the sampler grid, the buy gates, the checkpoints and the second print of rule (b). They test our rules, not Pyth's signatures (`tests/litesvm/src/pyth.rs`) |
| run | `cd tests/litesvm && cargo test` (**38 tests**, about 1.5 s once built; the format-v2 suite is `tests/tables_v2.rs`). Raw per-transaction data, including every CPI frame: `tests/litesvm/results/*.json`; the admin size table: `results/hardening_sizes.json` |

Caveats:
- LiteSVM charges CU with the same program runtime as a validator. It does **not** enforce the 1,232-byte packet limit, so `env::check_packet_size` checks every transaction the suites send against it; only the two deliberate legacy-size measurements of §4 are exempt. It **does** enforce the 64-account lock limit (`TooManyAccountLocks`, observed).
- CU inside the pm-AMM depends on pool state. Ranges come from many states: 80 create+seed, 94 buys, 25 proofs.

## 1. Against the budgets

PLAN = `.private/research/PLAN.md` "CU budgets to confirm in P0". ARCH = `docs/ARCHITECTURE.md` §7.

| transaction | measured CU | PLAN / ARCH budget | size, keys | verdict |
|---|---|---|---|---|
| `create_rung` + `seed_rung` (one tx) | **0.751M** (seed 50 %) to **1.205M** (seed 1 %); 1.02–1.11M at 3–20 %. `seed_rung` checks the seeded pool against the oracle anchor (P1-M2) at the anchor smile, and refuses the up-smile regime (V2.12, V2.15): its own CU is 125–147K (119–141K before the hardening; 99–120K with format v1; 34–44K before P1-M2). The pm-AMM `deposit_liquidity` alone is 0.46–0.88M | PLAN ~0.6M; ARCH 0.63–1.05M | **857 B v0** (16 static + 17 ALT keys, the deployment ALT); legacy 1,408 B with a 64-byte name + priority fee | fits 1.4M (≥ 0.195M headroom); **must be v0 + ALT** (§6.4) |
| `buy_claim`, no pending accrual | **0.393–0.480M** (+≈30–60K when the buyer's YES/NO ATAs are created; before the hardening 0.371–0.458M; format v1: 0.350–0.437M) | PLAN 0.70–0.73M; ARCH 0.30–0.95M | v0+ALT 503 B (8 static + 25 ALT); **legacy 1,242 B** (33 keys) | fits; needs v0+ALT |
| `buy_claim` paying a pending accrual (1 s, 7 s or 60 s gap: same cost) | **0.84–0.95M** (swap 0.63–0.66M) | PLAN 0.70–0.73M | as above | fits 1.4M; 0.11–0.22M above PLAN |
| `accrue` + `buy_claim` in one tx | 0.90–0.94M (accrue 0.47–0.49M + buy 0.41–0.46M) | ARCH "~0.3–0.4M after a same-slot accrue" | v0 546 B | the buy part matches ARCH; bundling only moves the accrual cost |
| Open + Airbag (Flight order + attached `buy_claim`, one v0 tx) | **measured: 0.604M** (no accrual) / **1.080M** (pending accrual) on the localnet exchange; ≈ 1.26M with the mainnet sample's Flight cost, §5 | PLAN ~1.0M | **650 B v0**, 49 keys (9 static + 40 ALT) | fits |
| Pyth Full post (`rec2HHDD` `post_update_atomic`, real payload) | **99,274** (Core `rec5EKMG`: 114,851, records Partial{3}) | PLAN 1–2 tx | 1,079 B legacy | 1 tx |
| Pyth post + `prove_touch` (rule a) in **one** v0 tx | 0.211M (1 claim), 0.331M (5 claims) | ARCH "needs v1 or v0+ALT" | **1,189 B / 1,205 B** v0 (fits the 1,232 B limit by 43 / 27 B) | fits, tight |
| `prove_touch`, rule (a) or (b) | **≈ 60K + 29.9K per paid claim** (the 60K includes the vault YES ATA, 13.5–18.0K, created on a rung's first proof, and the format-v2 `Tables` decode, 7.2K). 1 claim 90K, 10 → 0.359M, **20 → 0.659M (max)** | PLAN "+20 payouts: 0.15–0.4M"; ARCH ~0.03M + ~20K/claim | 23 base keys + 2 per claim | **20 payouts max** (the 64-lock limit; the heap no longer binds, §6.2) — PLAN's 20 |
| `prove_touch`, rule (c), Chainlink (feature build) | 0.264M for 1 claim (verifier CPI 165,820) | PLAN +166K | 1,177 B v0 | fits |
| `settle_rungs` | 28.4K for 1 rung; **+13.5K per rung**; 25 rungs = 0.351M | PLAN "20+ rungs/tx"; ARCH ~15K/rung | 8 base keys + 2 per rung | **max 25 rungs** (heap). 26–28 fail out of memory; 29+ fail on account locks |
| `vol_sample` | Start/re-base 23.1–23.3K; in-order sample (EWMA update) **74.0–75.0K**; a skipped grid point (P1-M1) 23.3–23.7K (each +7.2K: the format-v2 `Tables` decode) | ARCH ~0.14M | 415 B | fits (SDK limit 90K) |
| `reanchor` (fee-free YES↔NO) | **0.329–0.341M** with no accrual; **0.739–0.804M** with a pending accrual; a **crashed rung** (the spot 1 % through the barrier, the largest legal partial step of the vault's inventory, 30 s–1 h of pending accrual, 4 h and 65 min rungs): **0.739–0.788M** (`cu.rs::reanchor_on_a_crashed_rung`). With a Pyth post in the same transaction (+99–115K): up to 0.913M measured here. On the localnet a crashed 12-minute rung (demo policy) used all of a 0.916M remainder under the old 0.9M limit, and 116 format-v2 post + `reanchor` transactions of the localnet demo runs used 0.41–**1.009M** (median 0.89M; docs/QA-p1.md §9). So the SDK's `CU.reanchor` is now **1.1M**: post + reanchor asks 1.21M, 20 % over the largest measured, under 1.4M | PLAN 0.65–0.68M; ARCH 0.27–0.85M | 994–1,006 B legacy, 26 keys | fits 1.4M; 0.11M above PLAN with accrual |
| `sell_back` | **0.628M** with a pending accrual; accrue + sell_back 0.631M (sell 0.153M) | PLAN 0.65–0.68M; ARCH 0.12–0.7M | 952 B legacy | fits |
| `final_lock` (`withdraw_liquidity`, all shares, before T) | **0.517–0.540M** (withdraw 0.458–0.490M with accrual; +13.5–15K ATA) | ARCH ≤ 0.5M | 779 B | fits 1.4M; ~40K above ARCH |
| `collect` | 57.2–61.6K (redeem_pair 17.5K; claim_winnings 18–22K) | ARCH < 50K | 812 B | fits; ~12K above ARCH |
| `expire_batch` | 51K (2 claims), 89K (10), 115K (20), 130K (26), **165K (40)** | — | 21 base keys + 1 per claim | **43 claims per tx** (account locks; 40 measured, 404 B v0) |
| `claim_residuals` | 0.581M (pending accrual) | — | 779 B | fits |
| admin: `stage_write` (≤ 620 B chunk), `initialize_config`, `propose_config`, `update_tables` (from the stage) | 15.0–18.6K per chunk (tables: 6 chunks of the 3,264 B `TablesParams`); 47.4–64.6K; 39.8K; 152.7–157.2K (format v2 with the hardening: every bound incl. both grids' smoothness, the nodes and the m step, 3,292 B account) | — | **≤ 1,011 B** legacy; Squads v4 proposal ≤ 1,213 B with a priority fee (§7) | fits (was 1,753 / 1,588 B, §6.1) |

## 2. Per instruction (all 48 instructions)

"CU" is the instruction's own frame including its CPIs; "self" excludes the CPIs. Depth 1 is top-level and depth 2 is called by CPI. The range covers every successful execution in all suites.

### 2.1 airbag_rungs (22)

| instruction | CU | self | inner CPIs (CU) |
|---|---|---|---|
| `stage_write` (new, P1-H1) | 15.0–18.6K (first chunk creates the stage, 3,310 B) | same | System create on the first write |
| `initialize_config` (from the stage) | 47.4–64.4K | 47.4–50.9K | ATA create of the creator-fee account 13.5K (absent when pre-created) |
| `propose_config` (from the stage) | 39.8K | 39.8K | — (tx 415 B, §4) |
| `apply_config` | 21.8K | | — |
| `cancel_config` | 15.3K | | — |
| `set_pause` | 10.9–11.4K | | — |
| `propose_repin` | 15.0K | | — |
| `apply_repin` | 16.4K | | — |
| `cancel_repin` | 9.9K | | — |
| `flag_dependency_change` | 12.5K | | — |
| `init_vol` | 14.6–25.1K | | — |
| `update_tables` (from the stage) | 152.7–157.2K (before the hardening 100.8–105.3K; format v1: 36.6K) | | — (tx 417 B) |
| `activate_tables` | 99.7K (before the hardening 71.2K; format v1: 28.8K) | | — |
| `cancel_tables` | 95.8K (before the hardening 67.3K; format v1: 24.9K) | | — |
| `create_rung` | 163–210K | 50–73K (+ freezing the rung's terms, P1-L1; + the fixing-feed check, 17–41 CU). A create refused with `FixingFeedMismatch` fails before the pm-AMM CPI: 39.4K for the whole create + seed transaction | pm-AMM `initialize_market` 108–142K (Metaplex ×2 ≈ 35–41K each). CPI depth 4: rungs → pm-AMM → Metaplex → System |
| `vol_sample` | 23.1–23.3K (start) / 74.0–75.0K (sample, catch-up) / 23.3–23.7K (skip, P1-M1) | same | — |
| `record_checkpoint` | 14.8K | | — |
| `challenge_checkpoint` | 14.5K (void) / 14.9K (replace) | | — |
| `record_chainlink_checkpoint` (feature) | 186.4K | 20.6K | Chainlink `verify` 165.8K |
| `settle_rungs` | 29.6K + 13.7K/rung (25 rungs 0.372M) | 20.6K + ~5K/rung | pm-AMM `resolve_market` 4.4–8.9K per rung (PDA-signed) |
| `fallback_settle` | 29.8K (4 slots, midpoint median + 1 rung) | 20.7K | `resolve_market` 8.9K |
| `forward_creator_fees` | 16.3K | | SPL transfer |

### 2.2 airbag_vault (20)

| instruction | CU | self | inner CPIs (CU) |
|---|---|---|---|
| `initialize_vault` | 51.7–71.7K | 51.0–56.0K | reserve ATA 15.0K (absent when pre-created) |
| `queue_params` / `cancel_params` / `apply_params` | 9.9K / 9.3K / 13.5–15.1K | | — |
| `clear_pm_amm_halt` (new, P1-L2) | 13.3K | | — |
| `team_deposit` | 13.8K | | SPL transfer |
| `request_withdrawal` / `cancel_withdrawal` / `execute_withdrawal` | 9.6K / 8.6K / 15.1K | | SPL transfer |
| `lock_reserve` (CPI from `buy_claim` only) | **18.4K** (pool-value cap off, v2) / **38–41K** (cap on: pool value × the vault's LP share, P1-L3) | same | — (reads the market only when the cap is on) |
| `release_reserve` (CPI) | 16.1K | | — |
| `pay_claim` (CPI) | **24.7K** | 24.6K | SPL transfer |
| `pay_bounty` (CPI) | 16.2–18.0K | | SPL transfer |
| `seed_rung` | 587–1,022K | **125–147K** (anchor check: print, pins, format-v2 k keys, the bracket entry for the up refusal, the anchor smile, LUT D*, Φ⁻¹, pool z; P1-M2, V2.12, V2.15) | pm-AMM `deposit_liquidity` (first) 461–882K. Falls as the seed price rises |
| `reanchor` | 329–341K / 739–804K | 130–149K | pm-AMM swap YES↔NO 180K (no accrual) / 608–655K |
| `claim_residuals` | 581K | 56K | pm-AMM `claim_lp_residuals` 493K, ATA ×2 |
| `final_lock` | 517–540K | 36–44K | pm-AMM `withdraw_liquidity` 458–490K, ATA |
| `collect` | 57.2–61.6K | 39.7–42.7K | `redeem_pair` 17.5K or `claim_winnings` 18.0–21.8K |
| `trip_breaker` | kind 0: 16.3K, kind 1: 48.3K, kind 2: 16.5K | | — |
| `sweep_fees` | 25.4K | 25.1K | 4 SPL transfers |

### 2.3 airbag_claims (6)

| instruction | CU | self | inner CPIs (CU) |
|---|---|---|---|
| `init_rung_escrow` | 32.5K (all 3 ATAs pre-created) to 127K | 32.5–69.9K | ATA ×3, 13.5–19.5K each |
| `buy_claim` | 0.393–0.480M; 0.84–0.95M with accrual | **169–217K** (gates: Pyth parse, pins, format-v2 k keys and dearer-entry lookup, the up refusal, the premium and the anchor LUT D*, the anchor interpolation, Φ⁻¹, `pool_z`, floored premium) | pm-AMM swap 182–192K (no accrual) / 627–659K (accrual); `lock_reserve` 18–41K; 2 SPL transfers; ATA ×2 on a buyer's first buy |
| `prove_touch` | 59K (validation, nothing paid) + **29.9K per paid claim** | 52–151K | `pay_claim` 24.7K each (hand-built CPI, no heap); one escrow→vault YES transfer; `pay_bounty` 16–18K; vault YES ATA 13.5–18.0K on the rung's first proof |
| `sell_back` | 0.153M (after accrue) / 0.628M | 47.1K | pm-AMM `YesToUsdc` 89K / 564K; `release_reserve` 16.1K |
| `expire_batch` | 51K + ~2.9K per claim (40 claims 165K) | 35–136K | one SPL transfer, `release_reserve` 16.1K, vault YES ATA 13.5–15.0K once |
| `close_claim` | 4.2K | | — |

### 2.4 Feature-flagged paths (feature build, `tests/litesvm/tests/features.rs`)

| path | CU | detail |
|---|---|---|
| `buy_claim(attached = true)` with two Hawkeye CPIs, against the snapshot's real BTC long (liquidation 55,251, mark 62,040; Down barrier 60,000) | **0.498M** (no accrual, ATAs created; 0.480M before the exposure cap, 0.457M before the tables hardening) | Hawkeye `view_liquidation_price` **27,601** and `view_margin_for_asset` **7,821 by CPI**, the same as the spike's top-level figures. 41 keys (16 static + 25 ALT), 767 B. A non-authority buyer gets `TraderAccountMismatch`; a Hawkeye redeploy gets `ProgramUpgraded` (`features_hawkeye.json`) |
| exposure cap (`check_exposure`): cover ≤ the position's notional at the mark, $471.504 on the snapshot (76 lots × 62,040) | at the cap **0.502M**, sold; $471.504001 refused before the swap with `CoverAboveTierCap { cover: 471504001, cap: 471504000 }` (0.250M) | Hawkeye accounts missing or the trader account missing: `MissingAccount`; another ProgramData in Hawkeye's place: refused; Hawkeye redeployed: `ProgramUpgraded` (`features_hawkeye_cap.json`, vault at tier 2 so the $500 tier cap does not bind) |
| Open + Airbag on the localnet exchange (§5) | 0.604M / 1.080M | an attached buy on the flat isolated account before the order: refused (`HawkeyeBadReturn`, status no position) (`phoenix_open_airbag.json`) |
| `prove_touch` + native Catch (rule a), localnet exchange | **1 claim 133,987**; 2 claims 190,682 (≈ +57K per Catch payout) | per payout: `pay_claim` into the catcher's USDC, Ember wrap **10,227**, Phoenix `deposit_funds` **11,064–11,102** (spike: 11,050), the route checks; once per batch, Phoenix's vault PDA derived to pin it; 380–388 B v0, 43–47 keys. A claim that falls back to the wallet with the Catch block present: 108.1–108.6K; no Catch block: 95.1K. A block naming another account as the catcher's token account, Ember's vault or Phoenix's vault: `RemainingAccountsMalformed` (`phoenix_catch.json`) |
| `prove_touch` rule (c) | 0.270M (269,650; 264,448 before the Catch hooks were in this feature build) | verify 165,820 (spike: 165,818 top-level). A tampered report fails inside the verifier (6007) |
| `record_chainlink_checkpoint` | 0.186M | fills a slot voided by equivocation; then `settle_rungs` settles on 4 Pyth slots + 1 Chainlink slot (28.4K) |

In this feature build every `prove_touch` also runs the Catch hooks (the scan for a Catch block, the per-claim route check): +5.2K CU on the rule (c) proof above, which has no Catch block. The deploy build has none of this code.

## 3. The P0 wrapper-CPI question

P0_STATUS.md §1 row 7a/7e asked what calling the pm-AMM swap through our program costs. Research had claimed 611–625K.
- **Swap by CPI from `buy_claim`:** 182–192K with no accrual, against the spike's 188–192K for top-level swaps without accrual (INTERFACE.md §10). There is **no wrapper penalty** on the swap itself.
- **What we add:** `buy_claim`'s own logic is 169–217K (all gates and the premium; 147–194K before the tables hardening, 128–173K with format v1), plus `lock_reserve` at 18–41K and two token transfers.
- **The rest is accrual:** 0.46–0.49M is paid by whichever instruction first touches the market in a new clock second.
- **Seeding:** `create_rung` adds 50–73K over `initialize_market`, and `seed_rung` adds 125–147K over `deposit_liquidity` (119–141K before the tables hardening; 99–120K with format v1; 34–44K before the oracle-anchor check of P1-M2).

## 4. Sizes and account limits

| transaction | legacy | v0 + ALT | keys | note |
|---|---|---|---|---|
| `stage_write` (620 B chunk, the largest) | **1,011 B** | | 6 + ComputeBudget | 2 chunks per config (1,237 B), 6 per tables (3,264 B, format v2 with the hardening; the last 555 B); Squads proposal ≤ 1,213 B (§7) |
| `initialize_config` / `propose_config` / `update_tables` (from the stage) | 580 / 415 / 417 B | | 11 / 6 / 6 | the old one-shot instructions were 1,753 / 1,588 / 1,037 B (§6.1) |
| `initialize_vault` (Recoverable-first params) | 840 B | | 13 | |
| `propose_repin` (all 6 pins) | 597 B | | 11 | |
| `create_rung` + `seed_rung` | 1,408 B (64-byte name + priority fee; measurement only) | **857 B** (16 static + 17 ALT) | 33 | 2 signers (factory, keeper); program ids stay static keys |
| `buy_claim` | **1,242 B** (measurement only) | 503 B (accrue-bundled: 546 B; attached: 767 B) | 33 (41 attached) | v0+ALT required |
| `prove_touch` | | 378 B + 4 B per claim | 23 + 2 per claim | the lock limit allows **20** claims with distinct owners; `MAX_PROVE_BATCH` = 32 pairs (duplicates count) |
| Pyth post + `prove_touch` | | 1,189–1,205 B | 30–38 | fits, 27–43 B to spare |
| `prove_touch` rule (c) | | 1,177 B | 30 | the compressed report is 610 B |
| `settle_rungs` | 448 B (1 rung), 514 B (2 rungs) | 518 B (25 rungs) | 8 + 2 per rung | 29 rungs → `TooManyAccountLocks` |
| `expire_batch` | 845 B (4 claims) | 404 B (40 claims, with a claims ALT) | 21 + 1 per claim | 43 claims max |
| everything else | 251–1,006 B | | ≤ 26 | |

## 5. `buy_claim` + Flight order in one transaction

**Measured** (2026-12-07), no longer composed: `tests/litesvm/tests/phoenix_fixture.rs::open_and_airbag_in_one_transaction`, results in `results/phoenix_open_airbag.json`. The user (fixture `taker0`, sigverify on, keys from the fixture's public seeds) signs one v0 transaction: SetComputeUnitLimit, a Flight `proxy_instruction(place_market_order)` that buys 0.05 BTC on its isolated subaccount (built with the Rise SDK in the harness, 10 bps builder fee), then `buy_claim(attached)` on that subaccount, whose Hawkeye CPIs read the position the order just opened (liquidation 95,846, mark 100,000; Down barrier 97,000).

| part | no pending accrual | pending accrual (one second later, `taker1`, 0.03 BTC) |
|---|---|---|
| Flight `proxy_instruction(place_market_order)` (Phoenix order 40.9–47.4K, builder fee transfer 24.3K inside) | 111,153 | 106,311 |
| attached `buy_claim` | 492,911 | 973,808 |
| of which Hawkeye `view_liquidation_price` + `view_margin_for_asset` | 28,207 + 7,360 | 28,168 + 7,284 |
| of which the pm-AMM swap | 192,195 | 668,713 |
| **transaction** | **604,214** | **1,080,269** |

- **Size and accounts:** 650 B, 49 keys (9 static + 40 through one ALT holding the rung's accounts and every non-signer Phoenix/Flight/Hawkeye key). Well inside 1,232 B and the 64-lock limit.
- **The Flight cost is the fixture's.** Its BTC book has two ask levels; the order sweeps both. The mainnet sample of NOTES.md §3.1 spent 283,701 CU in Flight (with an isolated transfer and the sweep around it). Substituting that figure gives about **1.26M** in the worst case, 0.14M under the limit. Not measured on a mainnet-sized book.
- **Clock:** Phoenix's oracle update costs about 0.7 CU per second since the previous update, and refuses orders on a mark older than its staleness bound; the exporter builds the exchange at the suite's clock and the suite replays the fixture's oracle and spline templates before trading (`src/phoenix.rs`).
- **What would break it:** a Flight sweep across many more levels; adding a Pyth post (+99K and about 650 B, which no longer fits the size limit). Keep the Pyth post in its own transaction, or in a Jito bundle ahead of the order.

## 6. What did not fit, and what was done

1. **`initialize_config` and `propose_config` could not be sent as top-level instructions — FIXED (P1-H1).**
   - The instruction data was 1,245 B (`ConfigParams` 1,237 B), more than a whole packet (1,232 B); v0 and ALTs shrink keys, not data, and Squads v4 @ `887627b3` has no transaction-buffer path, so a proposal carrying it could not be created either.
   - Now `stage_write(kind, offset, data)` takes ≤ 620 B chunks into the `["stage", kind]` PDA and `initialize_config(params_hash)` / `propose_config(params_hash)` / `update_tables(version, params_hash)` consume the stage by its sha256. Two chunks + one finalize per config change; the same for tables.
   - Every admin instruction now fits one packet (largest 1,011 B) and one Squads proposal (§7). The VM boot path is staged, so the packet guard checks it on every run.
2. **`prove_touch` paid at most 12 claims per transaction — FIXED.**
   - The cause was the 32 KB bump heap: the generated Anchor CPI and `emit!` allocated about 2.5 KB per payout, never freed, and the 13th payout aborted with "memory allocation failed".
   - The payout CPI is now built once per batch and re-used (destination and amount rewritten in place, account infos passed as a stack array), and `ClaimPaid` is logged from a stack buffer with the identical `Program data:` bytes. A paid claim allocates nothing.
   - Measured: every batch the 64-account lock limit admits pays in full: **20 claims, 0.659M CU**; 21 claims → `TooManyAccountLocks` before execution. `MAX_PROVE_BATCH = 32` pairs bounds CU if the lock limit is ever raised (33 → `BatchTooLarge`).
   - A larger heap frame (`RequestHeapFrame` + Anchor `custom-heap`) was not needed: it would have put a heap request on every claims transaction (the default allocator grows downward from the top of its region).
   - `settle_rungs` still has a heap limit at 25 rungs (one Anchor CPI per rung); 25 rungs per transaction is enough for a fixing.
3. **`buy_claim` needs v0 + ALT.** The legacy transaction is 1,242 B with 33 keys. The client must always build v0, with the per-rung static accounts in an ALT (`tests/litesvm/src/flows.rs::rung_alt_addresses`).
4. **`create_rung` + `seed_rung` needs v0 + ALT.** `seed_rung` now reads a print and four more accounts (P1-M2): the legacy transaction is 1,408 B with a 64-byte name. With the deployment ALT (`world::deployment_alt_addresses`: config, vault, reserve, tables, samplers, pins, pm-AMM, Metaplex, sysvars) it is 857 B.
5. **Above PLAN's per-instruction budgets, but inside 1.4M:**
   - `buy_claim`, `sell_back` and `reanchor` when they pay the accrual (0.84–0.95M, 0.63M, 0.80M);
   - `final_lock` 0.54M against ≤ 0.5M;
   - `collect` 62K against < 50K;
   - `create_rung + seed_rung` at 1 % seeds, 1.205M against 1.05M (0.195M headroom).

   Nothing else fits beside a 1 %-seed create+seed (a buy needs ≥ 0.393M). Keep the first buy in its own transaction in the same second, as the lifecycle suite does.
6. **Accrual cost does not depend on the gap.** It is 0.46–0.49M after 1 s, 7 s or 60 s. Bundling `accrue` ahead of a buy does not reduce the total; it only moves the cost to another instruction or a keeper. A keeper that accrues every busy rung once per second keeps user buys at about 0.44M.
7. **A follow-up `deposit_liquidity` blocks USDC-in swaps for the rest of that second** (pm-AMM 6015; the bit-exact replica agrees; trading resumes one second later, `hardening.rs::outside_liquidity_does_not_lift_the_rung_cap`). Our vault never makes a follow-up deposit; an outside LP can delay buys by one second per deposit. Buyers retry.

## 7. Squads v4 proposal sizes (computed)

The admin is a Squads v4 vault. A proposal is created by a member with `vault_transaction_create`, whose instruction data carries the whole inner message, so that transaction must fit one packet. Sizes are computed from the Squads v4 layout @ `887627b3` (`programs/squads_multisig_program/src/instructions/vault_transaction_create.rs`, `utils/small_vec.rs`, `state/seeds.rs`; builder in `tests/litesvm/src/squads.rs`), with the member as creator, rent payer and fee payer, and with SetComputeUnitLimit + SetComputeUnitPrice ("+fee"). Full table: `tests/litesvm/results/hardening_sizes.json`.

**Executed (2026-12-07).** `tests/litesvm/tests/squads.rs` runs the dumped mainnet Squads v4 ELF (`scripts/dump_squads.py`, deploy slot 302,582,236, immutable): a 2-of-3 multisig whose vault is the rungs Config admin creates, approves and executes `stage_write` chunk 0 (620 B), chunk 1 (617 B), `propose_config`, the vault's `queue_params` and `set_pause`. The `vault_transaction_create` transactions the real program accepts are exactly the sizes computed here (1,161 / 1,213 B for a 620 B chunk, 566 / 618 B for `propose_config`, 660 / 712 B for `queue_params`, 437 / 489 B for `set_pause`). Measured CU: `vault_transaction_create` 24.6–30.0K, `proposal_create` 13.3–17.8K, `proposal_approve` 8.7–9.6K, `vault_transaction_execute` 31.9K (`queue_params`), 33.4K (`set_pause`), 43.8–43.9K (a chunk), 63.1K (`propose_config`), each execute 449–548 B; `multisig_create_v2` 16.7K (tests/README.md §4 "Squads v4", `results/squads_exec.json`).

| inner instruction (signed by the vault) | data B | accounts | direct legacy | Squads | Squads +fee |
|---|---|---|---|---|---|
| `stage_write` config chunk 0 (620 B) | 635 | 6 | 1,011 | 1,161 | **1,213** |
| `stage_write` config chunk 1 (617 B) | 632 | 6 | 1,008 | 1,158 | 1,210 |
| `stage_write` tables chunks 0–4 (620 B) | 635 | 6 | 1,011 | 1,161 | 1,213 |
| `stage_write` tables chunk 5 (164 B) | 179 | 6 | 555 | 705 | 757 |
| `initialize_config` (upgrade authority = the vault) | 40 | 11 | 580 | 731 | 783 |
| `propose_config` | 40 | 6 | 415 | 566 | 618 |
| `update_tables` | 42 | 6 | 417 | 568 | 620 |
| `propose_repin` (6 pins) | 57 | 11 | 597 | 748 | 800 |
| `initialize_vault` | 233 | 13 | 840 | 990 | 1,042 |
| `queue_params` | 233 | 3 | 510 | 660 | 712 |
| `cancel_*`, `set_pause`, `init_vol`, `team_deposit`, `request_withdrawal`, `cancel_withdrawal` | 8–48 | 2–6 | 251–391 | 402–542 | 454–594 |

The `STAGE_CHUNK_MAX` of 620 B is the largest chunk that leaves ≥ 16 B of margin under this wrapping; the program refuses larger chunks, so any chunk it accepts can be proposed. A config change through Squads is three proposals: two chunks and `propose_config` (then `apply_config` by anyone after 72 h).
