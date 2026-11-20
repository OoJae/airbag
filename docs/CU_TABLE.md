# Compute units, transaction sizes and account counts (measured on SBF)

Status 2026-11-20 (UTC), **[pre-launch]**. These numbers close the P0 exit gate (P0_STATUS.md §1 rows 7a, 7e, and "Exit"). Every number here was **measured**: our three programs ran as SBF bytecode in LiteSVM, next to the mainnet-dumped bytecode of every dependency, in real transactions. The two exceptions are labelled "composed". Nothing was sent to any network.

**Short answer.**
- Every user and keeper flow fits in 1.4M CU.
- `buy_claim` costs **0.35–0.43M CU** when the pool has no pending accrual. It costs **0.83–0.90M** when it pays the pm-AMM accrual. That accrual is about 0.475M per market per clock second, whatever the gap. PLAN's figure was 0.70–0.73M.
- `buy_claim` + Flight order fits in one v0 transaction with an ALT. The worst case is ≈ 1.24M CU, about 57 keys (composed, §5).
- **Three things do not fit as planned (§6):**
  - `initialize_config` and `propose_config` are larger than the 1,232-byte packet limit, so neither can be sent as a top-level instruction;
  - `prove_touch` pays at most **12** claims per transaction (the 32 KB heap runs out), not PLAN's 20;
  - `buy_claim` and the largest `create_rung + seed_rung` are over the legacy size limit, so both need v0 + ALT.

## 0. Setup and how to reproduce

| item | value |
|---|---|
| VM | LiteSVM `=0.16.0` (agave 4.2.2 program runtime, litesvm's mainnet feature set), host Rust 1.96 |
| our programs | `target/deploy/airbag_{rungs,vault,claims}.so` from `anchor build --ignore-keys --tools-version v1.54 --arch v0`. sha256 `2ace202f…e9e9` / `50e0d93d…ad39` / `c8604b26…143b`, identical to docs/SBF_BUILD.md §3. Loaded at the placeholder ids, with the ProgramData upgrade authority set to the test deployer |
| feature build (§2.4 only) | `tests/litesvm/scripts/build_feature_sbf.sh`: claims with `chainlink phoenix` (sha256 `a4e176d9…c4b2`), rungs with `chainlink` (`4e521996…c547`). Platform-tools v1.54, SBPF v0, private target dir. **Not deployable** |
| pm-AMM, SPL Token (p-token), ATA, Metaplex | `spikes/pm-amm/{pm_amm.so, deps/*.so}`. The pm-AMM ProgramData slot is set to the pin, 457,158,853 |
| Pyth receivers, Wormhole receivers, Chainlink verifier and their config / guardian-set accounts | `spikes/oracles/replay/state/` (manifest: deploy slots, sha256). ProgramData slots are set to the pins: 327,047,637 / 417,825,260 / 441,901,675 / 417,825,233 / 306,675,177 |
| Hawkeye, Phoenix and the trader snapshot | `spikes/phoenix/harness/fixtures/` (sha256-checked at load). Hawkeye slot 466,314,629 |
| real signed data | BTC/USD archived payload (VAA with 3/5 guardian signatures + Merkle proof, 61,916.38 at 2026-11-20T00:00:00Z), re-posted through `rec2HHDD` `post_update_atomic`, which records it as **Full**. Chainlink report from mainnet tx `F7t8WvTL…` (BTC/USD 63,097.10) |
| injected prints | `PriceUpdateV2` images written with `set_account`, owned by `rec2HHDD`, for the sampler grid, the buy gates, the checkpoints and the second print of rule (b). They test our rules, not Pyth's signatures (`tests/litesvm/src/pyth.rs`) |
| run | `cd tests/litesvm && cargo test` (22 tests, about 1 s once built). Raw per-transaction data, including every CPI frame: `tests/litesvm/results/*.json` |

Caveats:
- LiteSVM charges CU with the same program runtime as a validator. It does **not** enforce the 1,232-byte packet limit, so sizes are computed from the signed transaction and checked here. It **does** enforce the 64-account lock limit (`TooManyAccountLocks`, observed).
- CU inside the pm-AMM depends on pool state. Ranges come from many states: 68 create+seed, 64 buys, 18 proofs.

## 1. Against the budgets

PLAN = `.private/research/PLAN.md` "CU budgets to confirm in P0". ARCH = `docs/ARCHITECTURE.md` §7.

| transaction | measured CU | PLAN / ARCH budget | size, keys | verdict |
|---|---|---|---|---|
| `create_rung` + `seed_rung` (one tx) | **0.665M** (seed 50 %) to **1.105M** (seed 1 %). 0.94–0.97M at 3–20 %. The pm-AMM `deposit_liquidity` alone is 0.46–0.89M | PLAN ~0.6M; ARCH 0.63–1.05M | 1,182 B legacy, 28 keys; **1,242 B** with a 64-byte name + priority fee | fits 1.4M (≥ 0.295M headroom). 1 % seeds go 55K above ARCH's upper estimate. The size needs v0+ALT or a name ≤ 54 B (§6.4) |
| `buy_claim`, no pending accrual | **0.346–0.43M** (0.36–0.37M with ATAs present; +≈30–60K when the buyer's YES/NO ATAs are created) | PLAN 0.70–0.73M; ARCH 0.30–0.95M | v0+ALT 503 B (8 static + 25 ALT); **legacy 1,242 B** (33 keys) | fits; needs v0+ALT |
| `buy_claim` paying a pending accrual (1 s, 7 s or 60 s gap: same cost) | **0.83–0.90M** (swap 0.63–0.66M) | PLAN 0.70–0.73M | as above | fits 1.4M; 0.1–0.17M above PLAN |
| `accrue` + `buy_claim` in one tx | 0.86–0.89M (accrue 0.46–0.49M + buy 0.39–0.41M) | ARCH "~0.3–0.4M after a same-slot accrue" | v0 546 B | the buy part matches ARCH; bundling only moves the accrual cost |
| Open + Airbag (Flight order + attached `buy_claim`) | **composed: 0.76M** (no accrual) to **1.24M** (pending accrual), §5 | PLAN ~1.0M | ≈ 57 keys with ALT (composed) | fits |
| Pyth Full post (`rec2HHDD` `post_update_atomic`, real payload) | **99,274** (Core `rec5EKMG`: 114,851, records Partial{3}) | PLAN 1–2 tx | 1,079 B legacy | 1 tx |
| Pyth post + `prove_touch` (rule a) in **one** v0 tx | 0.203M (1 claim), 0.328M (5 claims) | ARCH "needs v1 or v0+ALT" | **1,189 B / 1,205 B** v0 (fits the 1,232 B limit by 43 / 27 B) | fits, tight |
| `prove_touch`, rule (a) or (b) | **≈ 50K + 31.2K per paid claim** (the 50K includes the vault YES ATA, 13.5K, created on a rung's first proof). 1 claim 82K, 10 → 0.363M, **12 → 0.425M (max)** | PLAN "+20 payouts: 0.15–0.4M"; ARCH ~0.03M + ~20K/claim | 19 base keys + 2 per claim | **12 payouts max** (heap, §6.2), not 20 |
| `prove_touch`, rule (c), Chainlink (feature build) | 0.253M for 1 claim (verifier CPI 165,820) | PLAN +166K | 1,177 B v0 | fits |
| `settle_rungs` | 28.4K for 1 rung; **+13.5K per rung**; 25 rungs = 0.351M | PLAN "20+ rungs/tx"; ARCH ~15K/rung | 8 base keys + 2 per rung | **max 25 rungs** (heap). 26–28 fail out of memory; 29+ fail on account locks |
| `vol_sample` | Start/re-base 15.7K; in-order sample (EWMA update) **65–67K** | ARCH ~0.14M | 415 B | fits |
| `reanchor` (fee-free YES↔NO) | **0.298M** with no accrual; **0.773M** with a pending accrual | PLAN 0.65–0.68M; ARCH 0.27–0.85M | 994–1,006 B legacy, 26 keys | fits 1.4M; 0.09M above PLAN with accrual |
| `sell_back` | **0.627M** with a pending accrual; accrue + sell_back 0.631M (sell 0.152M) | PLAN 0.65–0.68M; ARCH 0.12–0.7M | 952 B legacy | fits |
| `final_lock` (`withdraw_liquidity`, all shares, before T) | **0.525–0.550M** (withdraw 0.458–0.490M with accrual; +15–18K ATA) | ARCH ≤ 0.5M | 779 B | fits 1.4M; ~50K above ARCH |
| `collect` | 57.8–65.2K (redeem_pair 17.5K; claim_winnings 18–22K) | ARCH < 50K | 812 B | fits; ~15K above ARCH |
| `expire_batch` | 48K (2 claims), 87K (10), 112K (20), 127K (26) | — | 21 base keys + 1 per claim | ~43 claims per tx (account locks) |
| `claim_residuals` | 0.574M (pending accrual) | — | 779 B | fits |

## 2. Per instruction (all 46 instructions)

"CU" is the instruction's own frame including its CPIs; "self" excludes the CPIs. Depth 1 is top-level and depth 2 is called by CPI. The range covers every successful execution in all suites.

### 2.1 airbag_rungs (21)

| instruction | CU | self | inner CPIs (CU) |
|---|---|---|---|
| `initialize_config` | 46.5–63.4K | 46.5–49.9K | ATA create of the creator-fee account 13.5K (absent when pre-created) |
| `propose_config` | 41.7K | 41.7K | — (tx is 1,588 B, §6.1) |
| `apply_config` | 21.4K | | — |
| `cancel_config` | 15.0K | | — |
| `set_pause` | 10.8–11.2K | | — |
| `propose_repin` | 14.8K | | — |
| `apply_repin` | 16.3K | | — |
| `cancel_repin` | 9.7K | | — |
| `flag_dependency_change` | 12.4K | | — |
| `init_vol` | 14.4–17.4K | | — |
| `update_tables` | 32.6K | | — (tx 1,037 B) |
| `activate_tables` | 28.6K | | — |
| `cancel_tables` | 24.7K | | — |
| `create_rung` | 156–210K | 48–71K | pm-AMM `initialize_market` 108–142K (Metaplex ×2 ≈ 35–41K each). CPI depth 4: rungs → pm-AMM → Metaplex → System |
| `vol_sample` | 15.7K (start) / 65–67K (sample) | same | — |
| `record_checkpoint` | 14.5K | | — |
| `challenge_checkpoint` | 14.2K (void) / 14.7K (replace) | | — |
| `record_chainlink_checkpoint` (feature) | 187.6K | 21.8K | Chainlink `verify` 165.8K |
| `settle_rungs` | 28.4K + 13.5K/rung | 19.5K + ~4.5K/rung | pm-AMM `resolve_market` 4.4–8.9K per rung (PDA-signed) |
| `fallback_settle` | 28.5K (4 slots, midpoint median + 1 rung) | 19.6K | `resolve_market` 8.9K |
| `forward_creator_fees` | 14.6K | | SPL transfer |

### 2.2 airbag_vault (19)

| instruction | CU | self | inner CPIs (CU) |
|---|---|---|---|
| `initialize_vault` | 51.3–68.3K | 50.6–54.1K | reserve ATA 13.5K (absent when pre-created) |
| `queue_params` / `cancel_params` / `apply_params` | 9.5K / 8.9K / 13.0–14.6K | | — |
| `team_deposit` | 13.4K | | SPL transfer |
| `request_withdrawal` / `cancel_withdrawal` / `execute_withdrawal` | 9.2K / 8.2K / 14.8K | | SPL transfer |
| `lock_reserve` (CPI from `buy_claim` only) | **37.6–38.4K** | same | — (reads the market, pool value, caps, I1) |
| `release_reserve` (CPI) | 15.4K | | — |
| `pay_claim` (CPI) | **24.0K** | 23.9K | SPL transfer |
| `pay_bounty` (CPI) | 15.8–17.6K | | SPL transfer |
| `seed_rung` | 495–932K | 34–44K | pm-AMM `deposit_liquidity` (first) 460–888K. Falls as the seed price rises: 1 % 880–888K, 3 % 753–760K, 10 % 729K, 35 % 630–635K, 50 % 460–463K |
| `reanchor` | 298K / 773K | 118K | pm-AMM swap YES↔NO 180K (no accrual) / 655K |
| `claim_residuals` | 574K | 52K | pm-AMM `claim_lp_residuals` 493K, ATA ×2 |
| `final_lock` | 525–550K | 45–53K | pm-AMM `withdraw_liquidity` 458–490K, ATA |
| `collect` | 57.8–65.2K | 40.3–43.4K | `redeem_pair` 17.5K or `claim_winnings` 18.0–21.8K |
| `trip_breaker` | kind 0: 15.7K, kind 1: 47.7K, kind 2: 16.4K | | — |
| `sweep_fees` | 25.0K | 24.7K | 4 SPL transfers |

### 2.3 airbag_claims (6)

| instruction | CU | self | inner CPIs (CU) |
|---|---|---|---|
| `init_rung_escrow` | 27.5K (all 3 ATAs pre-created) to 113K | 27.5–60.5K | ATA ×3, 13.5–21.0K each |
| `buy_claim` | 0.346–0.43M; 0.83–0.90M with accrual | **125–169K** (gates: Pyth parse, pins, LUT D*, Φ⁻¹, `pool_z`, floored premium) | pm-AMM swap 182–192K (no accrual) / 627–659K (accrual); `lock_reserve` 38K; 2 SPL transfers; ATA ×2 on a buyer's first buy |
| `prove_touch` | 50K (validation, nothing paid) + 31.2K per paid claim | 39–123K | `pay_claim` 24.0K each; one escrow→vault YES transfer; `pay_bounty` 15.8–17.6K; vault YES ATA 13.5K on the rung's first proof |
| `sell_back` | 0.152M (after accrue) / 0.627M | 46.7K | pm-AMM `YesToUsdc` 89K / 564K; `release_reserve` 15.4K |
| `expire_batch` | 48K + ~3K per claim | 33–98K | one SPL transfer, `release_reserve` 15.4K, vault YES ATA 13.5K once |
| `close_claim` | 4.2K | | — |

### 2.4 Feature-flagged paths (feature build, `tests/litesvm/tests/features.rs`)

| path | CU | detail |
|---|---|---|
| `buy_claim(attached = true)` with a Hawkeye CPI, against the snapshot's real BTC long (liquidation 55,251, mark 62,040; Down barrier 60,000) | **0.434M** (no accrual, ATAs created) | Hawkeye `view_liquidation_price` **27,601 by CPI**, the same as the spike's top-level figure. 41 keys (16 static + 25 ALT), 767 B. A non-authority buyer gets `TraderAccountMismatch`; a Hawkeye redeploy gets `ProgramUpgraded` |
| `prove_touch` rule (c) | 0.253M | verify 165,820 (spike: 165,818 top-level). A tampered report fails inside the verifier (6007) |
| `record_chainlink_checkpoint` | 0.188M | fills a slot voided by equivocation; then `settle_rungs` settles on 4 Pyth slots + 1 Chainlink slot (28.4K) |

`view_margin_for_asset` is not called by our code yet (`TODO(phoenix-cap)` in `crates/airbag_guard/src/phoenix.rs`). The spike measured it at 7,821 CU top-level (`spikes/phoenix/harness/results/hawkeye_views.json`).

## 3. The P0 wrapper-CPI question

P0_STATUS.md §1 row 7a/7e asked what calling the pm-AMM swap through our program costs. Research had claimed 611–625K.
- **Swap by CPI from `buy_claim`:** 182–192K with no accrual, against the spike's 188–192K for top-level swaps without accrual (INTERFACE.md §10). There is **no wrapper penalty** on the swap itself.
- **What we add:** `buy_claim`'s own logic is 125–169K (all gates and the premium), plus `lock_reserve` at 38K and two token transfers.
- **The rest is accrual:** 0.46–0.49M is paid by whichever instruction first touches the market in a new clock second.
- **Seeding:** `create_rung` adds 48–71K over `initialize_market`, and `seed_rung` adds 34–44K over `deposit_liquidity`.

## 4. Sizes and account limits

| transaction | legacy | v0 + ALT | keys | note |
|---|---|---|---|---|
| `initialize_config` | **1,753 B** | — | 12 | the data alone (`ConfigParams` Borsh = 1,237 B + 8) is over the packet limit (§6.1) |
| `propose_config` | **1,588 B** | — | 7 | same |
| `update_tables` | 1,037 B | | 7 | fits |
| `create_rung` + `seed_rung` | 1,182 B (16-byte name); **1,242 B** (64-byte name + `SetComputeUnitPrice`) | | 28 | 2 signers (factory, keeper) |
| `buy_claim` | **1,242 B** | 503 B (accrue-bundled: 546 B; attached: 767 B) | 33 (41 attached) | v0+ALT required |
| `prove_touch` | | 378 B + 4 B per claim | 19 + 2 per claim | the account-lock limit allows 22 claims; the heap allows 12 payouts |
| Pyth post + `prove_touch` | | 1,189–1,205 B | 30–38 | fits, 27–43 B to spare |
| `prove_touch` rule (c) | | 1,177 B | 30 | the compressed report is 610 B |
| `settle_rungs` | 448 B (1 rung), 514 B (2 rungs) | 518 B (25 rungs) | 8 + 2 per rung | 29 rungs → `TooManyAccountLocks` |
| `expire_batch` | 845 B (4 claims) | 1,148 B (26 claims) | 21 + 1 per claim | |
| everything else | 251–1,006 B | | ≤ 26 | |

## 5. `buy_claim` + Flight order in one transaction

Composed from measured parts. The Flight order cannot run in this LiteSVM next to our deployment; the Phoenix spike used Phoenix's own localnet fixture for it.

| part | CU | source |
|---|---|---|
| Flight `proxy_instruction(place_market_order)` + isolated transfer + sweep | 320,554 (Flight 283,701) | mainnet transaction, spikes/phoenix/NOTES.md §3.2 |
| attached `buy_claim`, no pending accrual (Hawkeye included, ATAs created) | 434,085 | this suite (`features_hawkeye.json`) |
| pending accrual (if the user is first in the second) | +475,000 ± 15,000 | this suite (`buy_claim` with and without accrual; `accrue` 0.46–0.49M) |
| `view_margin_for_asset` (exposure cap, not yet implemented) | +7,821 | spike, top-level |
| ComputeBudget instructions | ~300 | |
| **total** | **0.76M** (no accrual) – **1.24M** (accrual) | 0.16M of headroom in the worst case |

- **Accounts:** the attached `buy_claim` uses 41 unique keys. Flight + Phoenix use about 16, some of them shared (user, System, Token).
- **That gives about 50–57**, under the 64-lock limit. All non-signers go through an ALT.
- **Size:** not measured. The attached buy alone is 767 B in v0, and the Flight instruction adds its data plus about 16 one-byte ALT indexes. It is expected to fit 1,232 B, but this must be checked once Flight runs next to our programs.
- **What would break it:**
  - a Flight sweep across many more price levels than the mainnet sample;
  - adding a Pyth post (+99K and about 650 B, which no longer fits the size limit).

  Keep the Pyth post in its own transaction, or in a Jito bundle ahead of the order.

## 6. What does not fit (and what to do)

1. **`initialize_config` and `propose_config` cannot be sent as top-level instructions.**
   - The instruction data is 1,245 B (`ConfigParams` 1,237 B), more than a whole packet (1,232 B). Neither v0 nor an ALT helps, because they shrink keys, not data.
   - LiteSVM accepted the 1,753-byte and 1,588-byte transactions; a validator will not.
   - The only path today is a CPI, whose data limit is 10 KB: e.g. a Squads v4 vault transaction executing the instruction. That depends on Squads storing a message larger than one packet, through its transaction-buffer flow. **This has not been verified here.**
   - The same applies to `initialize_config` when signed by a hot deployer key.
   - Fix options, an owner decision:
     - (a) `initialize_config(admin, guardian, rung_factory)` using the compiled-in `default_config_params` (96 B of arguments);
     - (b) a chunked `propose_config_part(offset, bytes)` into `PendingConfig`, then `seal_config`;
     - (c) shrink `ConfigParams`. `receivers` duplicates `pins[0..2].program` (64 B), but that alone is not enough.

   Decide before the devnet deploy.
2. **`prove_touch` pays at most 12 claims per transaction.**
   - The 13th payout aborts with "memory allocation failed, out of memory". The cause is the 32 KB bump heap: each `pay_claim` CPI allocates about 2.5 KB of Vecs that are never freed.
   - It fails safely: the whole transaction reverts and nothing is paid. Skipped entries (already-paid claims, duplicates, unarmed claims) cost much less.
   - `settle_rungs` has the same kind of limit at 25 rungs. `expire_batch` (no CPI per claim) does not.
   - PLAN's "prove_touch + 20 payouts" does not fit.
   - Options:
     - provers cap batches at **≤ 12 payouts** (recommend 10 for margin);
     - or a custom heap (Anchor `custom-heap` + `ComputeBudget::RequestHeapFrame`). The default allocator grows downward from the top of its heap, so a 256 KB allocator would require the heap request on every claims transaction. That is a client-wide change.
   - Payout capacity: one transaction per 12 claims, about 0.43M CU each.
3. **`buy_claim` needs v0 + ALT.** The legacy transaction is 1,242 B with 33 keys (already noted in ARCHITECTURE §7). The client must always build v0, with the per-rung static accounts in an ALT (`tests/litesvm/src/flows.rs::rung_alt_addresses`).
4. **`create_rung` + `seed_rung` is at the legacy limit:**
   - 1,182 B with a 16-byte name;
   - 1,242 B with a 64-byte name plus a priority-fee instruction.

   The keeper should send it as v0 with an ALT, or keep names ≤ 54 B.
5. **Above PLAN's per-instruction budgets, but inside 1.4M:**
   - `buy_claim`, `sell_back` and `reanchor` when they pay the accrual (0.83–0.90M, 0.63M, 0.77M);
   - `final_lock` 0.55M against ≤ 0.5M;
   - `collect` 65K against < 50K;
   - `create_rung + seed_rung` at 1 % seeds, 1.105M against 1.05M.

   Nothing else fits beside a 1 %-seed create+seed (a buy needs ≥ 0.346M). Keep the first buy in its own transaction in the same second, as the lifecycle suite does.
6. **Accrual cost does not depend on the gap.** It is 0.46–0.49M after 1 s, 7 s or 60 s. Bundling `accrue` ahead of a buy does not reduce the total; it only moves the cost to another instruction or a keeper. A keeper that accrues every busy rung once per second keeps user buys at about 0.4M.
