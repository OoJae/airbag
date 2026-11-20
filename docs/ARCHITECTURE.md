# Airbag on-chain architecture

Status on 2026-11-20:
- Three Anchor 1.x programs and two shared crates compile on the host. Both `cargo check --workspace` and `cargo test --workspace` pass, with the default features and with `--all-features`; clippy is clean in both modes. Counts and commands are in `tests/README.md`.
- The host suite includes a cross-program lifecycle model (`programs/airbag_claims/tests/lifecycle.rs`). It drives one rung through a full cycle using the programs' own pure functions and the bit-exact pm-AMM replica, and reconciles USDC to the base unit.
- **All three programs build for SBF** (Agave 4.1.2, platform-tools v1.54, SBPF v0, the same ELF version as the deployed pm-AMM) with no stack-frame diagnostics. Sizes, hashes and the reproduce commands are in `docs/SBF_BUILD.md`. Nothing has been executed in a VM yet: the LiteSVM suites are the next step (§9).
- Program ids are placeholders (§1). `anchor keys sync` was deliberately not run (§1).
- The adversarial review of 2026-11-20 is in `docs/REVIEW-programs.md`. It fixed R1–R7 and listed O1–O16. The P1 correctness pass (§11, "P" rows) then fixed F7, I6 and P6 from `crates/airbag_math/REVIEW.md`, P0_STATUS.md §4 risk 9, and O1–O5 and O8–O13. O6, O7 and O14–O16 stay open (§11, last table).

Sources:
- PLAN.md ("Architecture", "Airbag spec") and champion.md §4.2–4.5.
- The P0 spikes: `spikes/pm-amm/INTERFACE.md`, `spikes/oracles/NOTES.md`, `spikes/phoenix/NOTES.md` and `crates/airbag_math/README.md`.
- Every external id or layout used in code cites one of these where it is defined, mostly in `crates/airbag_guard/src/ids.rs`.

---

## 1. Workspace

```
Cargo.toml                 workspace: 3 programs + airbag_guard + pm_amm_cpi + airbag_math
Anchor.toml                anchor 1.2.0, program ids (placeholders), mainnet ELFs for a local validator
programs/airbag_rungs      rung factory + resolver
programs/airbag_vault      reserve, LP, breakers, fees, team capital
programs/airbag_claims     buy / prove / sell / expire / close
crates/airbag_guard        pure checks (Pyth, fixing, pins, nonce, caps, pricing gates) + Anchor adapters
crates/pm_amm_cpi          declare_program!(pm_amm) over idls/pm_amm.json + PDAs + limits
crates/airbag_math         fixed-point math and the bit-exact pm-AMM replica (member; owned by its own workstream)
```

- **Versions.**
  - `anchor-lang` and `anchor-spl` are pinned to `=1.2.2` (anchor-cli 1.2.0 is installed).
  - The host uses Rust 1.96. The workspace `rust-version` is 1.89, which is anchor-lang 1.2.2's own `rust-version` (read from its Cargo.toml).
  - anchor-spl uses the features `solana-v3`, `token`, `token_2022` and `associated_token`. `token_2022` is needed because `init` with `token::mint`/`token::authority` expands to `anchor_spl::token_interface`.
- **Excluded from the workspace:** `spikes`, `research`, `keepers`, `indexer`, `app`, `cli`, `clients`, `node_modules`, `target`. The spikes keep their own `[workspace]` tables and their `litesvm =0.16.0` pins.
- **Program ids are PLACEHOLDERS.** They are valid base58 strings with no known keypair: `AirbagRungs1111…`, `AirbagVau1t1111…` and `AirbagC1aims111…`.
  - These must change together: each `declare_id!`, `Anchor.toml`, `airbag_guard::ids` and `airbag_vault::constants::CLAIMS_PROGRAM_ID`. Unit tests in each program fail if they disagree.
  - To replace them: generate the deploy keypairs on the deployment machine, run `anchor keys sync`, then update `ids.rs`.
  - **Why `anchor keys sync` was not run with the local build keypairs.** `cargo-build-sbf` and `anchor build` created throwaway keypairs in `target/deploy/` (git-ignored, never funded). Syncing to them would (a) give the repository ids whose keypairs sit on one laptop, which is exactly what the placeholder design avoids (nobody can deploy to a placeholder id), and (b) update only `declare_id!` and `Anchor.toml`, not `ids.rs` or the vault's `CLAIMS_PROGRAM_ID`, so the id-consistency tests would fail. `anchor build` therefore runs with `--ignore-keys` (without it, anchor-cli 1.2.0 prints a "Program ID mismatch" notice and continues). LiteSVM loads a program at any address, so the placeholders work for the VM suites. See `docs/SBF_BUILD.md` §4.
- **pm-AMM bindings** come from `declare_program!(pm_amm)`. The IDL is new-format spec 0.1.0, matched to the deployed bytecode by the spike, and a test asserts its sha256. No hand-written CPI layouts are used.
- **IDLs for our programs.** `anchor idl build -p <program>` works on the host:

  | program | instructions | events | accounts | errors |
  |---|---|---|---|---|
  | rungs | 21 | 20 | 7 | 34 |
  | vault | 19 | 18 | 2 | 25 |
  | claims | 6 | 7 | 2 | 24 |

  Counts from the IDLs `anchor build` wrote to `target/idl/` after the P1 correctness pass (before it: 18/17/6/31, 18/17/2/25, 6/7/2/23). The "accounts" column counts the IDL's account types (rungs adds `PendingRepin`).

## 2. Programs and trust boundaries

```
                         ┌──────────────── pm-AMM GV1FMG… (pinned: deploy slot 457,158,853) ─────────────┐
                         │ initialize_market, resolve_market   deposit/withdraw/claim_lp_residuals,     swap (user-signed),
                         │ (signer: MarketAuthority PDA)       claim_winnings, redeem_pair, swap YES↔NO  swap YesToUsdc (escrow PDA)
                         │                                     (signer: VaultAuthority PDA)              │
 airbag_rungs ───────────┘                    airbag_vault ────┘                       airbag_claims ─────┘
   Config, PendingConfig, Rung, Fixing,        Vault, RungInventory                    RungEscrow, Claim
   VolState, Tables                            reserve ATA, fee/bounty/captains pools  escrow YES/NO/USDC ATAs
       ▲ read (Account<T>, owner = rungs)          ▲ CPI lock/release/pay/bounty (signer: ClaimsAuthority PDA,
       └───────── read by vault and claims ────────┘     checked with seeds::program = claims id)
```

- **rungs** is the only code that signs as `market.authority`. It resolves only from a fixing (§4.5).
- **vault.** Reserve USDC leaves through three instructions only:
  - `pay_claim`, to a claim owner;
  - `seed_rung`, into a rung's pool, from free reserve only;
  - `execute_withdrawal`, of free reserve, after the timelock.

  `sweep_fees` moves fee-pool funds and `pay_bounty` moves bounty-pool funds. `lock_reserve`, `release_reserve`, `pay_claim` and `pay_bounty` accept only the claims program's `["claims_authority"]` PDA as signer.
- **claims** never holds reserve. It holds the escrowed YES, plus swap proceeds for a moment during `sell_back`.
- **No write CPI into Phoenix.** Open + Airbag is a sibling Flight instruction built by the client. The Hawkeye read for attached cover is read-only and sits behind a feature flag.
- **Crate dependencies:** `airbag_vault → airbag_rungs (cpi)` and `airbag_claims → {airbag_rungs, airbag_vault} (cpi)`. The vault knows the claims id from a constant, which avoids a dependency cycle.
- **CPI depth.** The deepest path is `create_rung → pm-AMM → Metaplex → System`: 4 of the 5 allowed levels (INTERFACE.md §9). Every other path is at most 3: claims → vault → token, claims → pm-AMM → token, vault → pm-AMM → token.

## 3. Accounts and PDAs

Rent-exempt cost is (128 + size) × 6,960 lamports. The formula reproduces the spike's measured 2,039,280 lamports for a token account and 1,900,080 for an LpPosition. Sizes include the 8-byte discriminator, and host tests pin each of them (`documented_account_sizes` in all three programs).

| program | account | seeds | size (B) | rent (SOL) | holds |
|---|---|---|---|---|---|
| rungs | `Config` | `["config"]` | 1,347 | 0.01027 | admin (Squads; also in the timelocked params, O5), guardian, rung factory, timelock (≥ 72 h on mainnet builds, O3), re-pin delay (≥ 24 h, O2), pm-AMM slot pin, 2 receivers, 6 dependency pins, 4 assets, policy, pauses, outage clock (`oracle_outage_since`, `proof_extension_s`, `last_outage_end`) |
| rungs | `PendingConfig` | `["pending_config"]` | 1,254 | 0.00962 | queued config + ETA (kept out of `Config` so the hot account stays small on the SBF stack) |
| rungs | `PendingRepin` | `["pending_repin"]` | 258 | 0.00269 | queued pin-only re-allowlisting (O2): pin mask, new deploy slots, the ProgramData each was proposed for, ETA |
| rungs | MarketAuthority | `["authority"]` | 0 (System-owned) | — | SOL for pm-AMM rent (~0.0392 SOL per market, never returned); signs `initialize_market`/`resolve_market`; owns ATA(USDC), which receives the 1 % creator fee |
| rungs | `Rung` | `["rung", asset u8, dir u8, barrier_e8 i64 LE, end_ts i64 LE]` | 240 | 0.00256 | market address (not only the id), mints, pm vault, fixing, seed price, status, outcome, settlement value, the global outage extension at creation (O4) |
| rungs | `Fixing` | `["fixing", asset u8, end_ts i64 LE]` | 654 | 0.00544 | 5 checkpoints + 1 fallback slot (publish/prev time, price, conf, exponent, slot, value in 1e-18, source, recorded_at), settlement |
| rungs | `VolState` | `["vol", asset u8]` | 70 | 0.00138 | EWMA annualised variance (I80F48 bits), last sample and its grid point (P6/O1) |
| rungs | `Tables` | `["tables", version u16 LE]` | 712 | 0.00585 | path multiplier m and smile s per [asset][direction][horizon][distance], λ, g, max Δz, 8 event windows; status and activation time |
| vault | `Vault` | `["vault"]` | 910 | 0.00722 | params + pending params (timelocked; both carry the admin, O5), locks (total and per asset-direction), breakers, 24 h drawdown window, lifetime books, queued withdrawal |
| vault | VaultAuthority | `["vault_authority"]` | 0 (System-owned) | — | owns the reserve and the pools, is the LP of every rung, pays LpPosition rent (refunded on full withdrawal) |
| vault | reserve | ATA(VaultAuthority, USDC) | 165 | 0.00204 | backs open claims (I1) |
| vault | fee / bounty / captains pools | `["fee_pool"]`, `["bounty_pool"]`, `["captains_pool"]` | 165 each | 0.00204 each | USDC token accounts owned by VaultAuthority |
| vault | `RungInventory` | `["inventory", rung]` | 112 | 0.00167 | seed, cover locked on the rung, LP status (seeded/locked), USDC collected |
| claims | ClaimsAuthority | `["claims_authority"]` | 0 | — | the CPI signer the vault trusts |
| claims | `RungEscrow` | `["escrow", rung]` | 293 | 0.00293 | escrow books (I2), its YES/NO/USDC ATAs (`swap` and `claim_winnings` need all three), cumulative rule-(a) payouts (risk 9) |
| claims | `Claim` | `["claim", rung, owner, nonce u64 LE]` | 295 | 0.00294 (refundable via `close_claim`) | X, t0, fill, premium, loading, D*, m, mode, Phoenix binding, status, proof evidence |
| claims | cl_user | `["cl_user"]` | 0 | — | Chainlink `verify` signer (feature `chainlink`) |

- **Per rung**, Airbag's own accounts cost about 0.0133 SOL: `Rung`, `RungInventory`, `RungEscrow` and its 3 ATAs. The pm-AMM locks another 0.0392 SOL forever.
- **The fixing is shared** by every rung with the same (asset, T).
- **A first buy on a rung** costs the buyer about 0.0070 SOL of rent: the `Claim` plus the YES and NO ATAs. All of it is refundable.

pm-AMM PDAs used (INTERFACE.md §2.1):
- market `["market", id LE]`;
- YES and NO mints `["yes_mint"|"no_mint", market]`;
- collateral vault `["vault", market]`;
- LP position `["lp", market, owner]`;
- Metaplex metadata `["metadata", metaqbx, mint]`.

## 4. Instruction flows

### 4.1 Rung lifecycle

| when | instruction (program, signer) | what happens |
|---|---|---|
| T − days | `create_rung` (rungs, rung factory) **+ `seed_rung` (vault, keeper) in the same transaction** | see "Creating a rung" below |
| after creation | `init_rung_escrow` (claims, anyone) | escrow PDA + its YES/NO/USDC ATAs (`init_if_needed`, so a pre-created ATA cannot block it) |
| every 60 s grid point | `vol_sample` (rungs, anyone) | the one print that crosses the NEXT grid point g (`prev_publish_time < g ≤ publish_time`) → EWMA update (half-life from `Tables`). Every grid point is sampled in order and anyone may backfill a missed one, so the cranker chooses neither the print nor which returns count (P6/O1, §11). After a Pythnet gap, the crossing print moves the sampler to the latest grid point it spans. The first sample, and a re-base after a stall longer than the half-life, need a fresh crossing (≤ 10 s late, ≤ 30 s old) and update nothing; an exponent change also re-bases |
| while live | `buy_claim` (claims, buyer) | §4.2 |
| while live | `reanchor` (vault, keeper) | see "Re-anchoring" below |
| any time | `claim_residuals` (vault, keeper) | pulls released residuals and excess into inventory (re-anchoring stock) |
| T − 5 min | `final_lock` (vault, anyone) | before resolution: `withdraw_liquidity(all shares)`, which already pays all pending residuals and excess (INTERFACE.md §6.7), so no `claim_lp_residuals` follows (it would fail 6011). After resolution: `claim_lp_residuals`. Sales stop by time; `lock_reserve` refuses after it |
| T … T+60 s, then 10 min | `record_checkpoint` / `challenge_checkpoint` (rungs, anyone) | §4.5. A regular slot's first record is refused from T + 72 h on; challenges stay open (R5) |
| ≥ T + 60 s + 10 min | `settle_rungs` (rungs, anyone) | once all five checkpoints are past their challenge windows: median → `resolve_market` for every rung in the batch |
| ≥ T+72 h | `fallback_settle` (rungs, anyone) | §4.5 |
| after the final lock | `collect` (vault, anyone, pays ATA rent if needed) | `redeem_pair` before resolution, only once the inventory is past `final_lock` (R3: earlier, the YES and NO are re-anchoring stock); `claim_winnings` after resolution (which burns all vault YES and NO and closes both accounts; `collect` re-creates them with `init_if_needed`, O11). USDC goes to the reserve and must not decrease (R6); repeatable |
| ≥ T + 1 h + extension | `expire_batch` (claims, anyone) | §4.4 |

**Creating a rung (`create_rung` + `seed_rung`).**
1. `create_rung` checks:
   - the pm-AMM pin;
   - the arguments: a nonzero 48-bit random market id (`InvalidMarketId` otherwise), an enabled asset, a seed of 100–9,900 bps, a duration ≥ max(policy, 330 s), and a name of 1–64 bytes;
   - every pm-AMM PDA. A market account that already holds data fails with `MarketIdInUse`, and the keeper retries with a fresh id.
2. Through the instructions sysvar, it requires a later `seed_rung` for this rung in the same transaction.
3. It CPIs `initialize_market`, signed by MarketAuthority.
4. `seed_rung` then checks the market:
   - `market.start_ts == now` (the same clock second);
   - `total_lp_shares == 0`;
   - `authority == MarketAuthority`.
5. `seed_rung` CPIs `deposit_liquidity`, signed by VaultAuthority, from free reserve. Afterwards exactly `amount` must have left the reserve, and I1 is re-checked (R6).

A rung is never re-seeded.

**Re-anchoring (`reanchor`).**
1. A fresh Full print gives the anchor D* = Φ(ln(B/S)/v + v/2), with σ_eff = σ̂·s. D* is clamped to [10⁻⁴, 1 − 10⁻⁴], the pm-AMM's own price bounds, before Φ⁻¹, so a decided anchor (LUT D* exactly 0 or 1) no longer makes `reanchor` revert (I6).
2. A fee-free YES↔NO swap moves the pool.
3. The result is accepted if it lands inside the z-band no farther from the anchor than it started, or if it is a partial step on the same side of the anchor that ends strictly closer. Every other result is rejected (§10, item 11).
4. Re-anchoring refuses a stale sampler and runs only when not paused and outside an oracle outage.
5. The reserve is passed only because the pm-AMM requires a `user_collateral` account. Its balance must be unchanged after the fee-free swap (R6).

### 4.2 `buy_claim` (claims, buyer-signed)

Arguments: `cover, nonce, amount_in, max_premium, mode, attached`. There is no price, odds or outcome argument.
1. **Gates:**
   - sales not paused and no oracle outage; the pm-AMM pin; the rung is live; cover ≥ 1 USDC;
   - `creator_usdc` = ATA(MarketAuthority, USDC);
   - `T − now ≥ 10 min` and before the final lock; not within ±5 min of a table event for the asset;
   - a fresh Full Pyth print: ≤ 5 s old, conf ≤ 0.25 %. Its receiver and that receiver's Wormhole receiver must both match their pins (R1);
   - a fresh EWMA sampler;
   - D* inside [1 %, 35 %] (LUT Φ);
   - the stale-pool guard: the pool's own score `z = (y − x)/L_eff(last)` must be within `max_dz` of Φ⁻¹(D*). The band is in z-space because breaching it costs a constant ≈ V·Δz²/2 on every rung (airbag_math README, finding 1).
2. **Attached cover** (feature `phoenix`). This runs before the swap, because the swap overwrites return data.
   - Bind the trader account: owner Phoenix, discriminant, header authority = buyer, portfolio index 0.
   - Call Hawkeye `view_liquidation_price`.
   - Require a found long with liq < B < mark for a down barrier (mirrored for up barriers).
3. **CPI** `swap(UsdcToYes, amount_in, min_output = 2X)` signed by the buyer. The YES minted is measured from the buyer's balance delta, because the pm-AMM returns no data.
4. **Premium** from the executed swap (`airbag_guard::pricing::buy_cost`):
   - p̄ = ⌈swap_in / 2X⌉, the curve cost per escrowed YES, rounded up.
   - π = X·[2·max(p̄, D*)·m·(1+λ) + 2p̄·f′ + e] + g, with D* the gate's own anchor (I80F48, step 1) and f′ = f/(1−f) = 1/49, the exact pm-AMM fee on the curve amount (airbag_math finding 3). This is `airbag_math::claim_premium_floored`; the off-chain twin is `claim_quote_floored` with the same D*, and the two agree bit for bit (`buy_cost_matches_claim_quote`).
   - The floor is the F7 fix: a fee-free `YesToNo` before the buy and `NoToYes` after it, inside the z-band, used to lower p̄ and with it the loading by 10–42 %. With the floor the loading never falls below `(m(1+λ) − 1)·2X·D*` (`self_sandwich_cannot_shrink_the_floored_loading`).
   - Refused, never repaired: a fee rate below 1/49 (`FeeRateTooLow`) and π < amount_in (`PremiumTooLow`). π must also be ≤ `max_premium`.
5. **Moves (buyer-signed):** the loading (total − amount_in) goes to the reserve, and exactly 2X YES go to the escrow. Any YES above 2X stays with the buyer, who has paid the loading on it.
6. **CPI** `airbag_vault::lock_reserve(cover, loading)`, signed by the claims PDA. It checks the breakers, the tier cap, the per-rung cap min(25 % reserve, 5 × pool value), the per asset-direction cap of 60 % of reserve, and I1. A wrong `reserve` account makes this CPI, and with it the whole buy, fail.
7. **Books:** escrow `open` (I2, checked against the token balance), then the `Claim` account and a `ClaimBought` event.

### 4.3 `prove_touch` (claims, anyone)

Arguments: `rule` (0 single, 1 pair, 2 Chainlink) and `chainlink_report` (empty unless rule 2).
- **Print validation** (`airbag_guard::pyth`, ported from the oracle spike's tested guard), once per batch:
  - owner ∈ {rec5EKMG…, rec2HHDD…}. That receiver's ProgramData slot, and the slot of the Wormhole receiver it verifies with (Core → `HDwcJ…`, Pro-compatible → `HDw2E…`), must equal their pins (R1, `logic::check_print_pins`);
  - the `PriceUpdateV2` discriminator; Full only;
  - feed = the asset's feed;
  - publish time ≤ T and ≤ now + 30 s; now ≤ T + 1 h + extension, where the extension is the outage time accrued since the rung was created (`Rung::proof_extension`, O4);
  - conf ≤ 0.25 % for rule a, or ≤ 2 % for each of two prints 1–10 s apart for rule b;
  - price at or through B, by exact i128 comparison (equality counts).
- **Rule c** (feature `chainlink`):
  - CPI `verify`, signed by the `["cl_user"]` PDA;
  - then check the stream, the observation window, the price against B, and the spread cap.
  - Our code checks time itself, because the verifier ignores `expiresAt`.
  - A Pyth outage does not block rule c.
- **Per claim**, from remaining accounts given as `(claim, owner_usdc)` pairs. The decision is `logic::claim_payable`: the claim must be `Open` and armed at or before the earliest print used (`t0 + 30 s`). Rule a pays a rung at most the asset's size threshold ($1,000) **in total, over the rung's life** (`RungEscrow.single_rule_paid`, `claim::single_rule_budget`); claims beyond it wait for rule b or c (P0_STATUS.md §4 risk 9: per claim, the threshold never fired against $100–500 claim caps). Otherwise the claim is skipped, never an error. For a claim that pays:
  - require `owner_usdc.owner == claim.owner` (I7);
  - mark it Paid, with the evidence, before any transfer, so a duplicate later in the batch is skipped;
  - CPI `pay_claim(X)`.
- **After the batch:**
  - one transfer moves the paid claims' escrowed YES to the vault. The vault is both LP and underwriter, so its net P&L per claim is π − X·1{touch};
  - an optional prover bounty of g × paid claims comes from the bounty pool. It goes to the price account's write authority (the prover, for push-feed accounts), so copying someone else's posted proof earns nothing.
- **pm-AMM independence:** payouts never call the pm-AMM.

### 4.4 Exits

- **`sell_back`** (owner-signed).
  - The claim is marked Sold.
  - The escrow PDA swaps 2X YES → USDC (`min_usdc_out` comes from the owner) and forwards the proceeds to the owner, then `release_reserve` runs.
  - It is allowed while sales are paused, but not after the final lock (the pool has no liquidity then). The loading is not refunded.
- **`expire_batch`** (anyone).
  - It runs only after `T + grace + extension` (the rung's own share of the extension, O4), never during an oracle outage, and only while at least one Pyth stack (receiver + its Wormhole receiver) is on its pinned build (O13: four ProgramData accounts at the pinned addresses), so an unflagged redeploy of both stacks cannot expire claims that nobody could prove.
  - Claims are marked Expired, their escrowed YES go to the vault in one transfer, and one `release_reserve(Σ X, n)` follows.
  - There is no pm-AMM call.
- **`close_claim`** (owner). Terminal claims only; the rent goes back to the owner.

### 4.5 Settlement (rungs)

- **Checkpoint rule.**
  - Checkpoints k = 0..4 are at T + {0, 15, 30, 45, 60} s.
  - Each takes the earliest valid Full print with `t_k ≤ publish_time ≤ t_k + 10 s`, `prev < publish` and conf ≤ 1 % (NOTES.md §5b).
  - Where per-second data exists, this reduces to Pyth's crossing rule.
- **Challenges** (10 minutes per slot):
  - a strictly earlier valid print replaces the recorded one and restarts its window;
  - a valid print with the same publish time and different content voids the slot (equivocation). Both receivers verify the same Pythnet emitter under the same router set (NOTES.md §1.1), so an honest message is identical on either and cannot trigger this;
  - with the `chainlink` feature, `record_chainlink_checkpoint` fills a voided slot from a verified report observed in `[t_k, t_k + 10 s]`, and an earlier report replaces it during its window;
  - windows of records made before an oracle outage ended restart at the outage end, and nothing settles during an outage.
- **`settle_rungs`:**
  - All five slots must be final. Their median is taken, with prices compared in 1e-18 units so Pyth and Chainlink mix exactly.
  - The value is stored once in the `Fixing`.
  - For each `(rung, market)` pair, YES wins if value ≤ B (Down) or ≥ H (Up). The side is computed, then `resolve_market` is CPI'd, signed by MarketAuthority. Already-settled rungs are skipped.
  - A call with no pairs settles the fixing even while the pm-AMM pin is mismatched.
- **`fallback_settle`** (≥ T + 72 h):
  - It takes the median of ≥ 3 final slots: the middle value for 3 or 5, the midpoint of the two middle values for 4 (O8; `fixing::median`). Failing that, it uses slot 5: the earliest valid print at or after T + 60 s, recordable only after 72 h and challengeable the same way.
  - It waits for any recorded checkpoint still in its challenge window, so a caller cannot choose the median's inputs by re-opening one slot just before settling (§11, N1).
  - From T + 72 h, regular slots accept no *first* record (R5). The set of records is frozen when the fallback becomes due, so a caller cannot choose the value by choosing which empty slots to fill from archived prints. Challenges, which can only move a record to the earliest valid print, stay open.
  - Before O8, the lower median of 4 took the 2nd smallest value, which tilted Down rungs toward YES and Up rungs toward NO (`even_count_median_is_the_midpoint`).

### 4.6 Vault controls

- **Caps.** Tier caps are $100 / $250 / $500. The per-rung and per asset-direction caps are as in §4.2. All of them are timelocked in `VaultParams`. Seeds and team withdrawals use free reserve only.
- **Breakers** (`trip_breaker`, anyone, with on-chain proof). They stop new sales only.
  - (0) pm-AMM ProgramData slot ≠ pin: halts all sales. `apply_params` clears the halt only when the live pm-AMM build matches the rungs config's pin (O9; `pm_amm_program_data` is address-constrained so a caller cannot keep the halt on).
  - (1) |ln(S₂/S₁)| / (σ√(Δt/yr)) > 4, where S₁ and S₂ are the crossing prints of two sampler-grid points exactly `breaker_grid_lag` apart (300 s by default, inside the 240–360 s window) and the later grid point is ≤ 30 s old: halts the asset for the cooldown. The pair is a function of the later grid point, so it cannot be cherry-picked (O10).
  - (2) two prints ≥ 30 s apart, both with conf > 0.25 % (and a positive price): halts the asset for the cooldown.
  - (3) drawdown: payouts minus loadings over 24 h > 10 % of the reserve at the window start. `pay_claim` also trips it automatically.
- **Fees.**
  - The rungs' `forward_creator_fees` moves the MarketAuthority's USDC to the vault's `["fee_pool"]`, a fixed destination.
  - `sweep_fees` then splits it 40 % reserve, 25 % bounty pool, 15 % captains pool, 20 % treasury.
  - The split is a compile-time constant, and the parts always sum to the input (I6).
- **Team capital.**
  - `team_deposit` works any time.
  - `request_withdrawal(amount, destination)` sets ETA = now + timelock (≥ 72 h on mainnet builds, O3). Anyone can then call `execute_withdrawal`, which pays only if the amount is still free reserve, and re-checks I1 after the transfer.
  - The admin or guardian can cancel a queued withdrawal.

### 4.7 Admin, timelocks, pins

- **Initialisation.** `initialize_config` and `initialize_vault` must be signed by the program's upgrade authority (an Anchor `ProgramData` constraint), so nobody can front-run the init.
- **Durable-nonce rejection.** Every admin instruction rejects transactions whose instruction 0 is `AdvanceNonceAccount` (System tag 4). The check reads the instructions sysvar; its host test builds a real sysvar image. `set_pause` rejects a durable nonce only when it lifts a pause, so a pre-signed emergency pause still works.
- **Timelocks.** Config (`propose_config` → `apply_config`, or `cancel_config`), tables (`update_tables` → `activate_tables`, or `cancel_tables` before the ETA) and vault params (`queue_params` → `apply_params`, or `cancel_params`, O3) are all queued with ETA = now + timelock. Applying is permissionless after the ETA, so the admin cannot skip the delay.
  - **Compile-time floor (O3).** `timelock_s ≥ MIN_TIMELOCK_S` = 72 h in `validate_config` and `validate_params`. Only the `devnet` cargo feature (tests, devnet) lowers it to 0; mainnet builds (`docs/SBF_BUILD.md`) never enable it. Before, a compromised admin could queue `timelock_s = 0` and then make instant changes.
  - **Admin rotation (O5).** `admin` is part of `ConfigParams` and `VaultParams`, so it rotates only through the timelock (`initialize_config(params)` and `initialize_vault(params)` take it from the params).
  - **Pin-only queue (O2).** `propose_repin(mask, slots)` (admin, durable-nonce rejecting) → `apply_repin` (anyone, after `repin_delay_s`, ≥ 24 h on mainnet builds and ≤ the timelock) or `cancel_repin`. It can only move a pin to the live, strictly newer deploy slot of the same program and ProgramData (the ProgramData accounts are shown at proposal and must already carry the slot), so it re-allowlists a redeploy of a trusted dependency and nothing else; a new program needs the 72 h path. `apply_config` never rolls a pin back to an older slot of the same program (`merge_pins`), so a config queued before a re-pin cannot undo it.
- **Guardian.** `set_pause` stops new sales and re-anchoring only. The guardian may pause; only the admin may lift a pause (R4, `logic::set_pause_allowed`).
- **Pins.** Every pin must name a real upgradeable program: its ProgramData is the loader PDA of the program.
  - the pm-AMM, slot 457,158,853, checked before every pm-AMM CPI;
  - per print: the Pyth Core receiver (327,047,637) or the Pyth Pro-compatible receiver (417,825,260), plus the Wormhole receiver behind it (441,901,675 and 417,825,233; R1);
  - per use: the Chainlink verifier (306,675,177) and Hawkeye (466,314,629).
- **Outage handling.**
  - `flag_dependency_change(pin)` (anyone) starts an oracle outage when it shows that a pinned Pyth dependency (either receiver or either Wormhole receiver) was redeployed.
  - Pyth proofs, checkpoints, settlement, expiries, sales, sampling and re-anchoring then stop, and the proof window keeps growing until the multisig re-pins, through the 24 h pin-only queue (`apply_repin`) or the 72 h config.
  - `apply_config` and `apply_repin` take the ProgramData of pins 0–3 as four named accounts, which must be the addresses the resulting pins name. The outage ends only if all four live builds match (R2), so a config queued before the redeploy cannot end it, and nobody can consume a valid re-pin while leaving the outage on.
  - The outage duration is then added to the global `proof_extension_s`. Each rung uses only the part accrued after it was created (`Rung.extension_at_create`, O4).
  - Still open from O2: outages are per program, not per receiver stack, so one stack's redeploy also stops proofs through the other.
- **Chainlink and Hawkeye pins** are checked wherever those programs are used: rule c, the checkpoint replacement and attached buys. A redeploy of either disables only that path; it can never pause Pyth payouts.

## 5. Invariants in code

| invariant | where | host tests |
|---|---|---|
| I1 reserve ≥ Σ open X | `caps::check_lock` in `lock_reserve`; `check_reserve_covers` after `pay_claim`, `seed_rung` and `execute_withdrawal`; `check_free` for seeds and withdrawals; `check_reserve_move` around every pm-AMM CPI that receives the reserve (R6) | `caps::tests::*`, `randomized_vault_sequences_keep_i1_and_caps`, `reserve_moves_around_pm_amm_cpis`, `lifecycle.rs` |
| I2 escrow = 2X per open claim | `claim::EscrowBook` open/close + `check_balance` after every buy, payout, sale and expiry | `randomized_open_close_sequences_keep_i2`, `lifecycle.rs` |
| I3 one terminal state | `claims::logic::close_claim` (transition and books together, all-or-nothing); prove writes Paid before paying | `exactly_one_terminal_state`, `every_claim_reaches_exactly_one_terminal_state`, `lifecycle.rs` (every claim listed twice in each batch) |
| I4 payouts cite a valid in-window print | `pyth::check_touch_*`, `logic::claim_payable` (`TouchEvidence::covers`, the per-rung rule-(a) budget, risk 9), `logic::check_print_pins` (receiver + Wormhole pins, R1); evidence stored in `Claim` and `ClaimPaid` | `touch_single_rules`, `touch_pair_rules`, `batch_payout_eligibility`, `single_print_payouts_stop_at_the_rung_threshold`, `print_pins_pair_each_receiver_with_its_wormhole_receiver` |
| I5 no outcome argument | settle/fallback data = discriminator only; `resolve_market` side computed in `settle.rs`; IDL audit (§6) | `settlement_takes_no_outcome_argument`, `proofs_and_expiries_take_no_price_or_outcome` |
| I6 exact fee split | `caps::fee_split` (compile-time 40/25/15/20) | `fee_split_is_exact_and_immutable`, `lifecycle.rs` |
| I7 funds to the owner or with the owner's signature | payout destination owner check; `sell_back` and `close_claim` need the owner; withdrawals go to a destination fixed at request time | account constraints (VM tests in §9) |
| I8 caps | `caps::check_lock` | `rung_and_asset_direction_caps`, randomized vault test, `lifecycle.rs` |
| I9 settles within 72 h + ε | `fixing::settle_fallback` (≥ 3 checkpoints with the midpoint median for 4 (O8), else the fallback print; bounded waits for pending windows; record set frozen at the deadline, R5). An oracle outage pauses it; the 24 h re-pin queue shortens that (O2) | `fallback_rules`, `fallback_waits_for_a_reopened_checkpoint`, `even_count_median_is_the_midpoint`, `record_windows` |

`lifecycle.rs` also checks, after every step:
- exact USDC conservation across buyers, the reserve, the pm-AMM collateral vault, the DAO and creator accounts, the pools and the prover;
- YES/NO supply = tokens held.

At the end it checks that the vault reconciles: reserve = start − seed + loadings − payouts + collected + reserve share of fees.

## 6. Instruction-argument audit (from the generated IDLs)

- **rungs:**
  - `create_rung(args)`, `record_checkpoint(slot)`, `challenge_checkpoint(slot)`, `record_chainlink_checkpoint(slot, compressed_report)`, `vol_sample()`;
  - `settle_rungs()`, `fallback_settle()`, `forward_creator_fees()`, `flag_dependency_change(pin_index)`;
  - admin: `initialize_config(params)` (the admin is `params.admin`, O5), `propose_config(params)`, `apply_config()`, `cancel_config()`, `propose_repin(mask, slots[6])`, `apply_repin()`, `cancel_repin()`, `set_pause(sales, reanchor)`, `init_vol(asset, initial_sigma_bps)`, `update_tables(version, params)`, `activate_tables()`, `cancel_tables()`.
- **vault:**
  - `lock_reserve(cover, loading)`, `release_reserve(cover, claims)`, `pay_claim(cover)`, `pay_bounty(amount)` (claims PDA only);
  - `seed_rung(amount)`, `reanchor(direction ∈ {YesToNo, NoToYes}, amount_in, min_output)`, `claim_residuals()`, `final_lock()`, `collect()`, `trip_breaker(kind)`, `sweep_fees()`;
  - admin and timelock: `initialize_vault(params)`, `queue_params`, `cancel_params` (O3), `apply_params`, `team_deposit`, `request_withdrawal`, `cancel_withdrawal`, `execute_withdrawal`.
- **claims:** `init_rung_escrow()`, `buy_claim(cover, nonce, amount_in, max_premium, mode, attached)`, `prove_touch(rule, chainlink_report)`, `sell_back(min_usdc_out)`, `expire_batch()`, `close_claim()`.

No instruction accepts a price, odds, a time of touch, or an outcome. Those come only from signed prints, account bytes and the clock. `propose_repin` takes deploy slots, and each must equal the slot the shown ProgramData account already carries.

## 7. Compute budget expectations

"Measured" means the spike ran the deployed bytecode in LiteSVM. "est." means it still has to be measured on SBF (§9).

| transaction | components | expected | source |
|---|---|---|---|
| `create_rung` + `seed_rung` | initialize_market 122,785 + first deposit 464,730 (50 %) to 882,449 (1 %) measured, + our pins, introspection and 3 account inits (est. 40–80K) | 0.63–1.05M | INTERFACE.md §10 |
| `buy_claim` | swap 188–192K fresh / up to 701K with a pending accrual (measured) + our gates: LUT D* ~37K, Φ⁻¹ ~24K, premium ~8K (math proxy), `pool_z` and pool value (exact sqrt, unmeasured), Pyth parse (est. < 10K), 2 transfers, vault CPI, ATA creation if needed | 0.30–0.95M | INTERFACE.md §10, airbag_math README "CU notes" |
| `buy_claim` after a same-slot `accrue` (Jito bundle) | swap ~0.19M + ours | ~0.3–0.4M | INTERFACE.md §13.1.4 |
| Open + Airbag | Flight order ~0.32M (mainnet) + `buy_claim` + Hawkeye `view_liquidation_price` 27.6K | 0.65–1.3M | phoenix NOTES.md §3.4 |
| Pyth Full post | rec2HHDD `post_update_atomic` 99,274; encoded-VAA path ~118.2K | +0.1M | oracles NOTES.md §5e |
| `prove_touch` | validation (est. < 10K) + per claim: vault `pay_claim` CPI + transfer (est. 15–25K) + one YES transfer + optional bounty CPI; rule c adds `verify` 165,818 | ~0.03M + ~20K per claim | NOTES.md §5e (verify measured) |
| `settle_rungs` | `resolve_market` 4,417 (8,927 with a PDA signer) measured + Borsh rung r/w (est. 5K) per rung | ~15K per rung | INTERFACE.md §10 |
| `vol_sample` | EWMA ~79K + return-in-sigmas ~52K (proxy) + parse + grid crossing (integer) | ~0.14M | airbag_math README |
| `reanchor` | YES↔NO swap 188.5K (+ accrual ≤ 563K) + D* 37K + Φ⁻¹ 24K + 2 × `pool_z` | 0.27–0.85M | INTERFACE.md §10 |
| `final_lock` | `withdraw_liquidity` 471K with a pending accrual, 28K after `end_ts` | ≤ 0.5M | INTERFACE.md §10 |
| `collect` | `claim_winnings` 21.8K or `redeem_pair` 17.4K | < 50K | INTERFACE.md §10 |
| `sell_back` | YesToUsdc 98K (+ accrual) + vault release | 0.12–0.7M | INTERFACE.md §10 |

**Account counts:**
- `buy_claim` has 31 accounts and `prove_touch` 31 plus 2 per claim (after R1); both need v0 transactions with an address lookup table. The P1 pass added 4 to `expire_batch` (O13), 3 to `collect` (payer, ATA and System programs, O11) and 2 to `apply_params` (O9).
- A `prove_touch` batch is bounded by the transaction account limit and by CU. The batch size still has to be measured.
- A transaction with a Pyth post, `prove_touch` and payouts needs v1 (4 KB) or v0 with an ALT (NOTES.md §5a).

## 8. Unconfirmed interfaces (feature-flagged, default off)

| feature | code | confirmed | not confirmed (TODO tag) |
|---|---|---|---|
| `chainlink` (guard, rungs, claims) | `airbag_guard::chainlink`, `record_chainlink_checkpoint`, `prove_touch` rule 2 | verifier id, `verify` discriminator, account order, ReportDataV3 layout (decoded from mainnet tx F7t8WvTL… in a test); the verifier ignores `expiresAt` | `chainlink-q2` open access, `chainlink-q4` cadence, `chainlink-q5` digest rotation, `sbf` CPI and CU |
| `phoenix` (guard, claims) | `airbag_guard::phoenix`, `buy_claim(attached = true)` | Hawkeye discriminators, return layouts, magics, version; trader header binding (all tested on mainnet bytecode by the Phoenix spike) | `phoenix-cap` exposure cap (`view_margin_for_asset` offsets), `phoenix-q1` DEPOSIT_PERMISSION stability, `phoenix-catch` native Catch CPI (not implemented; `mode = CatchDeposit` is rejected), `sbf` Hawkeye CPI CU |
| Flight | not in on-chain code | n/a: Open + Airbag is a sibling instruction built by the client (`proxy_instruction`, NOTES.md §3.1) | — |

Without the feature, these paths return `FeatureDisabled`, so the IDL is the same either way. `grep -rn "TODO(" programs crates/airbag_guard` lists every tag.

## 9. Tasks that need the Agave toolchain or Surfpool

1. **SBF build: DONE (2026-11-20).** `anchor build` and `cargo-build-sbf` build all three programs with platform-tools v1.54 (rustc 1.89.0), so anchor-lang 1.2.2 (MSRV 1.89) and `fixed` 1.28 compile for SBF, and so does `airbag_math` (every program links it). Sizes, sha256 and commands: `docs/SBF_BUILD.md`. Still to do: a verified (`anchor build -v`, Docker) build.
2. **SBF stack check: DONE.** No "overflows the maximum allowed frame space" diagnostic for any program (a negative control with an 8 KB local triggers it), and a disassembly scan of the unstripped ELFs finds no stack access beyond 4,096 bytes in any function, including `create_rung`, `buy_claim`, `prove_touch` and `reanchor` (`docs/SBF_BUILD.md` §3). The boxed accounts and the split `Config` were enough; no zero-copy was needed.
3. **Program ids.**
   - Create real deploy keypairs, run `anchor keys sync`, and update `airbag_guard::ids`.
   - Make Squads v4 the upgrade authority.
   - Publish the IDLs.
4. **LiteSVM CPI suites** (`tests/README.md` §4), against the mainnet ELFs the spikes dumped:
   - the full rung lifecycle;
   - buys with and without a pending accrual;
   - both proof rules, with archived real prints re-posted as Full;
   - sell-back, expiry, settlement with real checkpoint prints, collect;
   - the adversarial table.

   The host `lifecycle.rs` model is the oracle these suites should agree with, balance for balance.
5. **CU measurement and CI assertions** for every instruction in §7 (`TODO(sbf)` tags in `create_rung.rs`, `buy.rs`, `prove.rs`, `settle.rs`, `chainlink.rs`, `phoenix.rs`). This includes:
   - the still-open P0 gate: the wrapper-CPI overhead of the pm-AMM swap (research said 611–625K via a wrapper; unverified);
   - the CU of `prove_touch` validation and of each payout, and the maximum batch size;
   - `pool_z` (fixed's exact sqrt) and `sf64` on SBF.
6. **Randomized instruction-sequence fuzzing** in LiteSVM, checking I1–I9 after every step (the host model already does this on pure state).
7. **Surfpool mainnet-fork end to end** (PLAN.md "Verification" 1–6):
   1. create + seed;
   2. buy, and Open + Airbag;
   3. replay a recorded wick print;
   4. a stranger runs `prove_touch`;
   5. 5-checkpoint settle, then `final_lock` and `collect`;
   6. reconcile vault P&L to the base unit.
8. **Chainlink rule c and checkpoint replacement** against the dumped verifier (`spikes/oracles/replay`).
9. **Hawkeye CPI from our program**, and **Phoenix native Catch**: DEPOSIT_PERMISSION, Ember + `deposit_funds`. Native Catch is not written yet.
10. **Re-run the Phoenix harness** on every Hawkeye or Phoenix redeploy (about every 9 days), and re-pin Hawkeye.
11. **Adversarial VM cases that the host tests cannot reach** (add the P1 ones: the self-sandwich around `buy_claim` (F7), a skip or out-of-order `vol_sample` (P6/O1), an off-grid breaker pair (O10), `propose_repin` for a future or older slot (O2), and `expire_batch` with both stacks redeployed (O13)):
    - a squatted market id (pre-created market PDA);
    - a pre-created escrow/reserve/fee ATA (the `init_if_needed` path);
    - a wrong `reserve` account in `buy_claim`;
    - a durable-nonce `propose_config`;
    - a modified pm-AMM ProgramData slot (every CPI refuses, and `trip_breaker(0)` halts sales).

## 10. Deviations from PLAN.md, and why

1. **Buy freshness is 5 s, not 2 s.** The spike measured 2–4 s from publish to on-chain (NOTES.md §1.3), so at 2 s most buys would fail. It is a timelocked parameter.
2. **The premium is π = X·[2·max(p̄, D*)·m·(1+λ) + 2p̄·f + e] + g with p̄ = ⌈swap_in / 2X⌉ and f = 1/49.**
   - p̄ per escrowed token means overbuying cannot dodge the loading (H1).
   - The loading is floored at the gate's D*, so a fee-free self-sandwich cannot shrink it (F7).
   - The pm-AMM takes 2 % of the gross input, which is 2.04 % = 1/49 of the curve amount (airbag_math finding 3).
   - A premium below the swap input refuses the buy.
3. **The stale-pool band is in z-space** (`max_dz` in `Tables`). A price-space band costs very different amounts to breach on different rungs (airbag_math finding 1).
4. **The table buckets are by distance |B/S − 1| in bps, not by z, plus a direction axis.** Distance keeps on-chain lookups to integer math, and up barriers get their own m (M3).
5. **The "Pyth staleness > 5 s" breaker is dropped.** The absence of data cannot be proven on-chain, so every buy requires its own fresh print instead. "Conf > 0.25 % for 30 s" is proven by two wide prints at least 30 s apart.
6. **The drawdown breaker uses underwriting loss** (payouts − loadings) against the reserve at the window start, instead of a full NAV mark. Seeding and collection move USDC but are not losses.
7. **Escrowed YES go to the vault at expiry as well as at payout.** Every claim's 2X YES leave the escrow at its terminal state, so `collect` can redeem them.
8. **Added instructions:**
   - `close_claim` (rent refund) and `claim_residuals` (re-anchoring stock);
   - `flag_dependency_change`, with the outage clock;
   - `forward_creator_fees`: the creator fee lands in a MarketAuthority-owned ATA by pm-AMM rule;
   - `cancel_tables` (M5) and `PendingConfig`.
9. **`create_rung` enforces the same-transaction seed** by instruction introspection; `seed_rung` also checks the same clock second (INTERFACE.md §13.2.2).
10. **Chainlink and Phoenix sit behind feature flags** (§8). Catch v1 (session-signed deposit) is client-side; native Catch is a TODO.
11. **Re-anchoring also accepts partial same-side steps** that end strictly closer to the anchor. PLAN.md says "the program rejects any result outside the band". Read literally, a keeper with limited YES/NO inventory could then never repair a pool that a large move pushed far out of band, and sales on that rung would stay blocked by the stale-pool guard. Each accepted step can only shrink |z − z_anchor|, and overshooting outside the band is still rejected (N2).
12. **`final_lock` calls `withdraw_liquidity` alone before resolution.** The spec says withdraw + `claim_lp_residuals`, but withdraw already pays all pending residuals and excess (INTERFACE.md §6.7), so a following residual claim fails with 6011. After resolution it calls `claim_lp_residuals`.
13. **The volatility sampler is a fixed 60 s grid sampled in order** (P6/O1). PLAN says "an EWMA volatility sampler that anyone can crank"; it still is, but each crank must be the print that crosses the next grid point. The keeper therefore needs every grid point's exact-second print (Hermes), and sales pause (30 min staleness) while the sampler is behind.
14. **The rule-(a) size threshold is per rung, not per claim** (P0_STATUS.md §4 risk 9), and **the 4σ breaker uses grid prints exactly 300 s apart** (O10).
15. **Dependency re-pins have their own 24 h queue** (O2), as PLAN "Dependency changes" asks; before, they went through the 72 h config timelock.

## 11. Hardening log

Code comments cite these ids ("review finding M2", "(L7)", "H1", "R1", "O4", "F7"). H, M and L come from an internal review of the first scaffold on 2026-11-20. N comes from the pass that followed it. R comes from the adversarial review in `docs/REVIEW-programs.md`, which also lists the findings O1–O16; the P1 correctness pass below fixed most of them. Each was fixed in code; the last column names the host test, where one exists.

| id | problem | fix | where | host test |
|---|---|---|---|---|
| H1 | Pricing the premium on `swap_in / tokens_out` let a buyer overbuy (keeping the surplus YES) until π ≤ amount_in, so no loading was paid | p̄ = ⌈swap_in / 2X⌉, identical to `claim_quote` | `airbag_guard::pricing::{p_bar_escrowed, buy_cost}` | `overbuying_does_not_dodge_the_loading`, `buy_cost_matches_claim_quote` |
| H2 | Anchor `init` uses the ATA program's non-idempotent `Create`. Anyone could pre-create an ATA of a public PDA (escrow YES/NO/USDC, the vault reserve, the MarketAuthority fee ATA) and block the instruction forever | `init_if_needed`; Anchor re-checks mint, authority and the ATA address | claims `escrow.rs`, rungs and vault `admin.rs` | VM case (§9 item 11) |
| M1 | Disabling an asset also blocked proofs, checkpoints and settlement of rungs that already existed | `Config::asset_terms` ignores `enabled`; only new business uses `Config::asset` | rungs `state.rs`, `oracle.rs`; claims `prove.rs` | — |
| M2 | Checkpoint challenge windows kept running during an oracle outage, while challenges were refused | `last_outage_end`; windows restart at the outage end; settling is refused during an outage | rungs `state.rs` (`views_after_outage`), `oracle.rs`, `settle.rs` | `checkpoints_recorded_before_an_outage_get_a_fresh_window` |
| M3 | Up barriers were priced with the down path multiplier, but at an up touch the mirror rung is worth Φ(−v/2) < ½ | `Tables` gained a direction axis | rungs `state.rs` (`NDIR`) | `table_and_event_lookups` |
| M4 | A pre-signed durable-nonce "unpause" could be replayed during an incident | `set_pause` rejects durable nonces when it lifts a pause | rungs `admin.rs`, `logic::pause_loosens` | `only_lifting_a_pause_needs_a_fresh_transaction` |
| M5 | A staged table version could not be withdrawn before its ETA | `cancel_tables` | rungs `admin.rs` | — |
| M6 | A stalled sampler priced sales on an old σ̂ | `vol_max_staleness_s`; buys and re-anchors require `VolState::fresh` | rungs `state.rs`, claims `buy.rs`, vault `liquidity.rs` | `stale_or_unsampled_vol_blocks_pricing` |
| M7 | A Chainlink checkpoint replacement was first-come and unchallengeable | the earliest-observation rule, with a challenge window, as for Pyth | rungs `oracle.rs` | feature `chainlink` (VM) |
| L1 | The creator fee could be paid into a non-sweepable account owned by MarketAuthority | `creator_usdc` must equal ATA(MarketAuthority, USDC) | claims `logic::creator_fee_account`, `buy.rs`, `sell.rs` | `creator_fee_account_is_the_market_authority_usdc_ata` |
| L2 | A pin could point at another program's ProgramData, whose slot never changes | `pin_well_formed` (ProgramData = loader PDA of the program); receivers must match the receiver pins | rungs `logic.rs` | `defaults_are_valid_and_cite_the_spikes` |
| L3 | A feed exponent change froze the EWMA forever | re-base the reference print instead of refusing the sample | rungs `oracle.rs` | — |
| L4 | A pm-AMM pin mismatch also blocked the fixing value | a fixing-only `settle_rungs` (no pairs) needs no pin | rungs `settle.rs` | — |
| L5 | A Pyth outage also blocked Chainlink rule c | the outage gates rules a and b only | claims `prove.rs` | — |
| L6 | The conf breaker could trip on a non-positive price | `conf_wide` requires `ConfTooWide` specifically | vault `logic.rs` | `conf_breaker_needs_a_positive_wide_print` |
| L7 | Sales, sampling and re-anchoring ran on a suspect oracle during an outage | outage checks | claims `buy.rs`, rungs `oracle.rs`, vault `liquidity.rs` | — |
| N1 | After 72 h, a caller could re-open one checkpoint (by replacing it with an earlier print) and fallback-settle on the other four in the same transaction, choosing which values enter the median | `settle_fallback` waits for every pending window. The wait is bounded: one record per slot, and each replacement needs a strictly earlier print within 10 s of t_k | `airbag_guard::fixing` | `fallback_waits_for_a_reopened_checkpoint` |
| N2 | `reanchor` rejected any step that ended outside the band, so limited inventory could leave a pool, and its sales, stuck out of band | partial same-side, strictly closer steps are accepted; crossing outside the band is still rejected | `airbag_guard::pricing::check_reanchor` | `bands_and_reanchor_direction` |
| N3 | An invalid market id (0 or ≥ 2⁴⁸) reported `MarketIdInUse` | `RungsError::InvalidMarketId`, appended so the other codes keep their numbers | rungs `logic.rs`, `errors.rs` | `create_args_validation` |
| N4 | The per-claim payout rule was inline in the handler | `claims::logic::claim_payable`, shared by the handler and the tests | claims `logic.rs`, `prove.rs` | `batch_payout_eligibility` |
| N5 | No test exercised the three programs' books together | the cross-program lifecycle model on the pm-AMM replica | `programs/airbag_claims/tests/lifecycle.rs` | `rung_lifecycle_keeps_every_invariant_and_reconciles` |
| R1 | Prints were pinned to their receiver only. A redeployed Wormhole receiver could get forged prints posted as `Full` by an unchanged receiver until someone flagged it | `check_print_pins`: receiver + its Wormhole receiver, on every print path (one or two new ProgramData accounts per instruction) | rungs `logic.rs`, `oracle.rs`; claims `buy.rs`, `prove.rs`; vault `liquidity.rs`, `breakers.rs` | `print_pins_pair_each_receiver_with_its_wormhole_receiver` |
| R2 | Applying any queued config ended an oracle outage, even one that re-pinned nothing, so expiries resumed while proofs still failed | `apply_config` takes the four Pyth-path ProgramData accounts by name (addresses = the applied pins), and the outage ends only on a full match | rungs `admin.rs`, `logic::outage_repinned` | `an_outage_ends_only_on_a_matching_repin` |
| R3 | Anyone could `collect` (redeem pairs) before the final lock, burning the vault's re-anchoring stock and blocking sales via the stale-pool guard | pre-resolution `redeem_pair` only once the inventory is `INV_LOCKED` | vault `logic::collect_path`, `liquidity.rs` | `collect_waits_for_the_final_lock_before_resolution` |
| R4 | The guardian could lift pauses | the guardian pauses; only the admin lifts a pause | rungs `logic::set_pause_allowed`, `admin.rs` | `only_the_admin_lifts_a_pause` |
| R5 | After T + 72 h a caller could choose the fallback value by choosing which empty checkpoints to record | regular slots take no first record once the fallback is due; challenges stay open | `airbag_guard::fixing::fresh_record_allowed`, rungs `oracle.rs` | `record_windows` |
| R6 | Nothing bounded what a pm-AMM CPI did to the reserve it was handed | `check_reserve_move`: seed takes exactly `amount`, re-anchor leaves it unchanged, collect never lowers it | `airbag_guard::caps`, vault `liquidity.rs` | `reserve_moves_around_pm_amm_cpis` |
| R7 | An automatic drawdown halt could shorten a longer global halt | `max` with the existing halt | vault `reserve.rs` | — |

**P1 correctness pass (2026-11-20).** Items from `crates/airbag_math/REVIEW.md` (F7, I6, P6), P0_STATUS.md §4 (risk 9) and `docs/REVIEW-programs.md` (O-ids). Each has a regression test; the new error codes are appended (guard 7053–7055, rungs 6031–6033, claims 6023), so every earlier code keeps its number.

| id | problem | fix | where | host test |
|---|---|---|---|---|
| F7 | The loading was priced on p̄, the buyer's own fill. A fee-free `YesToNo` → `buy_claim` → `NoToYes` inside the z-band cut the reserve's take by 10–42 % | `buy_cost(cover, amount_in, tokens_out, dstar, params)` prices with `claim_premium_floored` at the gate's I80F48 D*; f = 1/49 exactly (`FeeRateTooLow` below it); π < amount_in refuses the buy (`PremiumTooLow`) instead of charging at cost | `airbag_guard::pricing::buy_cost`, claims `buy.rs` (`Gate.dstar`) | `self_sandwich_cannot_shrink_the_floored_loading`, `fee_rate_and_premium_floor_are_enforced`, `buy_cost_matches_claim_quote` (floors above and below the fill), `lifecycle.rs` (anchor jitter ±10 %) |
| I6 | A decided anchor (LUT D* exactly 0 or 1) made Φ⁻¹ fail, so `reanchor` reverted on such rungs | clamp to [10⁻⁴, 1 − 10⁻⁴], the pm-AMM's own price bounds, before Φ⁻¹ | `airbag_guard::pricing::anchor_z` | `decided_anchors_are_clamped_before_the_inverse_cdf` |
| P6/O1 | `vol_sample` took any fresh print ≥ 60 s after the last one; picking among them drove σ̂ to ≈ 0.72σ | a fixed grid of `vol_min_interval_s`; each sample is the one print that crosses the NEXT grid point (`prev < g ≤ publish`; after a feed gap it moves the sampler to the latest grid point it spans), every grid point in order, backfill allowed. A first version that let the cranker skip to the latest grid point was rejected: skipping merges two returns, and with 5–30 s of look-ahead it still gave 0.88σ–0.74σ (host simulation, see `vol_step` docs). Re-base without an update only after a stall longer than the EWMA half-life | `airbag_guard::pyth::{grid_crossing, check_print, next_grid_point}`, rungs `logic::vol_step`, `oracle.rs`, `VolState.last_grid_ts` | `grid_crossing_binds_one_print_per_grid_point`, `grid_samples_must_be_fresh_crossings`, `sampler_grid_and_breaker_lag`, `in_order_sampling_defeats_the_skip_attack` (σ̂/σ: skip attack 0.76 if allowed, 1.00 under `vol_step`) |
| O10 | The 4σ breaker took any two prints 240–360 s apart | both prints are grid crossings exactly `breaker_grid_lag` (300 s) apart, the later one fresh | vault `breakers.rs`, `logic::breaker_pair_on_grid`, rungs `logic::breaker_grid_lag` | `breaker_pair_is_fixed_on_the_grid`, `sampler_grid_and_breaker_lag` |
| O2 | Re-pins went through the 72 h config timelock, not PLAN's 24 h | `propose_repin` / `apply_repin` / `cancel_repin` with `repin_delay_s` (≥ 24 h, ≤ timelock); only the live, newer slot of an already pinned program; `apply_config` never rolls a pin back (`merge_pins`) | rungs `admin.rs`, `logic::{check_repin, apply_repin, merge_pins}`, `PendingRepin` | `repins_move_only_to_the_live_newer_build`, `timelock_and_repin_delay_floors` |
| O3 | `timelock_s` could be set to 0; vault params had no cancel | compile-time floor `MIN_TIMELOCK_S` = 72 h (feature `devnet` → 0) in both programs; `cancel_params` | rungs `state.rs`, `logic::validate_config`; vault `logic::validate_params`, `admin.rs` | `timelock_and_repin_delay_floors`, `vault_timelock_floor` |
| O4 | `proof_extension_s` was global, so new rungs inherited old outages | `Rung.extension_at_create`; deadlines use the part accrued since creation | rungs `create_rung.rs`, `Rung::proof_extension`; claims `prove.rs`, `expire.rs` | `outage_extension_is_per_rung` |
| O5 | The admin could not be rotated | `admin` in `ConfigParams` and `VaultParams`, applied with them | rungs and vault `state.rs`, `admin.rs` | `admin_is_a_timelocked_param`, `params_validation_and_sigma_threshold` |
| O8 | The fallback's lower median of 4 tilted Down rungs toward YES | midpoint of the two middle values (`fixing::median`) | `airbag_guard::fixing` | `even_count_median_is_the_midpoint`, `fallback_waits_for_a_reopened_checkpoint` |
| O9 | `apply_params` cleared `pm_amm_halted` on any change | cleared only when the live pm-AMM build matches the rungs pin (address-constrained ProgramData) | vault `admin.rs` | VM case |
| O11 | `collect` needed both vault ATAs, which `claim_winnings` closes | `payer` + `init_if_needed` on `vault_yes` / `vault_no` | vault `liquidity.rs` | VM case |
| O12 | `conf_k_num` / `conf_k_den` were unbounded | den ≤ 10⁶, num ≤ 10·den | rungs `logic::validate_config` | `confidence_parameters_are_bounded` |
| O13 | An unflagged redeploy of both receiver stacks let claims expire while proofs were impossible | `expire_batch` takes the four Pyth-path ProgramData accounts (pinned addresses) and needs one fully pinned stack | claims `expire.rs`, `logic::one_stack_pinned` | `expiry_needs_one_fully_pinned_stack` |
| risk 9 | The $1,000 size threshold was per claim and never fired against $100–500 caps | rule (a) pays a rung at most the threshold in total (`RungEscrow.single_rule_paid`); the rest needs rule (b) or (c) | `airbag_guard::claim::single_rule_budget`, claims `logic::claim_payable`, `prove.rs` | `single_print_payouts_are_budgeted_per_rung`, `single_print_payouts_stop_at_the_rung_threshold`, `lifecycle.rs` (pair proofs after the budget) |

**Still open after the P1 pass** (documented, not changed):

| id | why it stays open |
|---|---|
| O2 (parts 2–3) | Per-stack outages and storing each record's slot change the outage model and the settlement-finality rule; worth a design note first |
| O3 (veto) | Whether the guardian may cancel queued changes is a governance decision (a veto could also block re-pins forever) |
| O6 | Routing the captains share elsewhere changes the immutable 40/25/15/20 split (I6); needs a product decision |
| O7 | Close instructions span all three programs and the claim lifecycle; budget ≈ 0.0133 SOL per rung until then |
| O14 | Keeper SLO and an optional checkpoint bounty: operational |
| O15 | Optional durable-nonce rejection in `create_rung` / `seed_rung`; the stale-creation risk is bounded (REVIEW O15) |
| O16 | Needs the LiteSVM suite (a pre-created market PDA) |

## 12. Sources for interface facts (summary)

- **pm-AMM.** Ids, PDAs, account layouts, discriminators, fees, limits and CU come from `spikes/pm-amm/INTERFACE.md` §1–13 (RPC reads at slots 471,514,870–471,535,250; source sparkfun-labs/pm-amm@d5b407b). `pm_amm_cpi` tests re-assert the IDL hash, the discriminators, the ProgramData PDA and the DAO ATA.
- **Pyth.** Receivers, ProgramData slots, the `PriceUpdateV2` layout, feed ids, quorum facts and the crossing rule come from `spikes/oracles/NOTES.md` §1–5 and `fixtures/program_probe.json` (pyth-crosschain@de5612d4).
- **Chainlink:** NOTES.md §4 and `fixtures/chainlink_verify_example.json`.
- **Phoenix/Hawkeye:** `spikes/phoenix/NOTES.md` §1–9 (rise-public@f67e8b45, RPC at slot 471,514,730).
- **Loader and System layouts:** `solana-loader-v3-interface` (`UpgradeableLoaderState`, the 45-byte ProgramData header) and `solana-system-interface` (`AdvanceNonceAccount` = tag 4), read from the crate sources.
- **Anchor 1.2.2 behaviour**, read from `anchor-lang-1.2.2` and `anchor-attribute-program-1.2.2` in the cargo registry:
  - `Context<'info, T>` has a single lifetime, and `CpiContext::new(program_id, accounts)` takes a program id;
  - `declare_program!` finds `idls/` by walking up from `CARGO_MANIFEST_DIR`;
  - `#[error_code(offset)]` is supported;
  - `rust-version = "1.89"`.
