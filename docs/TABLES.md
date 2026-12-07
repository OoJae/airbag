# Pricing tables: from the calibration to `TablesParams`

Status 2026-12-06, **[pre-launch]**. **Format v2** (k-keyed, with a class axis; [below](#format-v2-adopted-and-implemented-2026-11-25)) is implemented end to end, **with the hardening revisions V2.12–V2.18 and V2.19** (a continuous pool-anchor smile, a capped buy print window and a 27 bps k margin (V2.19 S2), an m-step rule, the up-rung refusal, the class window, the k sentinel, a 1 h first tables activation (V2.19 S3), the to-Monday premium for Monday-ending rungs in their last 8 d (V2.19 S1)). `airbag devnet bootstrap` stages **`tables/launch-v2.json`** (its `params` object is the on-chain `TablesParams`, under the field names the SDK encoder takes). The localnet keeps the VM suite's flat tables (m = 1.25, s = 1 in every cell, same v2 shape) unless `airbag localnet up --tables calibrated` is passed, so the demo's timings and the VM fixtures do not depend on the calibration.

| File | What |
|---|---|
| `tables/launch-v2.json` | the launch table: `params`, provenance, every cell's fit, fallbacks, events, the validation reference and the generator's float-model validation |
| `tables/launch-v2.md` | human-readable grids (m / s per class, direction, horizon and k), scalars, events, provenance |
| `tables/launch-v2.golden.json` | the golden vectors (V2.8) |
| `tables/launch-v2.validation.{md,json}` | the WASM validation report (`airbag tables validate --write`) |
| `tables/events.json` | the scheduled prints in the launch period |
| `tables/sources/mc_v2_tables_full.json` | snapshot of the Monte Carlo v2 pricing tables (the git-ignored MC cache), used as a reference |
| `research/calibration/onchain_fit.py` → `out/onchain_fit.json` | step 1: the calibration's estimators re-run at the on-chain keys (needs the Binance caches) |
| `research/calibration/to_tables.py`, `c8.py`, `tablespec.py` | step 2: the deterministic generator, its shared core and its constants |
| `research/calibration/golden_v2.py` | the golden vectors |
| `research/calibration/anchor_v2.py`, `hardening_v2.py` → `out/hardening_v2.json` | the anchor grid's interpolation and fit; the hardening's before/after numbers (V2.12–V2.15) |
| `research/calibration/diff_v2.py` (+ `diff_v2_engine.mjs`) | the 100,000-point differential test (V2.17; `scripts/qa.sh` `tables-diff`) |
| `cli/src/tables/` | loader, `validate_tables` port, WASM validation, `airbag tables`, `airbag devnet tables` |
| `research/calibration/archive/launch-v1/` | the retired format-v1 tables, for the format study's baseline only |

## Format v2 (adopted and implemented 2026-11-25)

**Decision.** Re-key the table by k and add a class axis: format "C8" of research/calibration/FORMAT_STUDY.md. The canonical table is **`tables/launch-v2.json`**:
- its `params` is the v2 `TablesParams` under the field names Codama will generate;
- `tables/launch-v2.md` is the readable version;
- `tables/launch-v2.golden.json` holds the golden vectors.

Format v1 (distance-keyed, `launch-v1*`) is retired. The programs, the WASM engine, the SDK, the keepers, the indexer, the app and the CLI read only v2, and there is no legacy decode path (`airbag tables` refuses a v1 file). The v1 files are kept only as the format study's baseline A, in `research/calibration/archive/launch-v1/` (research/calibration/FORMAT_STUDY.md, "Reproduce").

**Why.** On the validation's points, v2 prices the launch rungs at a median 1.12× the empirical touch rate before λ (p90 1.52), against v1's 1.59× (p90 2.32). After λ that is 1.46× fair against 2.07×. There are 0 shortfalls against reliable references, and the ladder-endgame pause or table roll goes away. λ stays 0.30 for launch, because the Monte Carlo capital gate was sized on it. The hardening revision's k margin (27 bps since V2.19 S2) and m-step rule raise the launch median to **1.152** (p90 1.588; V2.14, V2.19), still 0 below a reliable rate.

**This section is normative.** It is implemented in `airbag_math` (`DigitalParts`, `TableKeys`, `up_smile_refused`), `airbag_guard` (`pricing::table_keys`, `up_smile_refused`, `dstar_parts`), `airbag_rungs` (state, `validate_tables`, `rung_class`, `k_bucket`, `table_entry`, `anchor_smile`, `buy_future_skew_s`, `tables_eta`, `tables_activation_eta`), the claims buy gates, the vault anchor (`oracle_anchor_z`: `seed_rung`, `reanchor`), the WASM engine (`table_keys`, `up_smile_refused` and `buy_quote` ops), the SDK `gate.ts` (`rungClass`, `kBucket`, `tableEntry`, `anchorSmile`, `buyFutureSkewS`, `gateEntry`), the rung-factory (`seedPlan`, `placeSellable`, re-anchoring), the app's quote and the CLI. Reviewers check against it. Where the implementation had to differ from the first text, the text below says what the code does, and V2.11 lists each change.

### V2.1 Borsh layout
`programs/airbag_rungs/src/state.rs`:

```rust
pub const MAX_ASSETS: usize = 4;   // 0 SOL, 1 BTC, 2 ETH, 3 unused
pub const NCLASS: usize = 2;       // 0 other, 1 to-Monday
pub const NDIR: usize = 2;         // 0 down, 1 up
pub const NH: usize = 4;           // horizon buckets
pub const NK: usize = 8;           // k buckets
pub const MAX_EVENTS: usize = 8;
pub const CLASS_OTHER: u8 = 0;
pub const CLASS_TO_MONDAY: u8 = 1;

pub struct TablesParams {                                              // offset   size
    pub ewma_half_life_s: i64,                                         //      0      8
    pub horizon_bounds_s: [u64; NH],                                   //      8     32
    pub k_bounds_e4: [u16; NK],                                        //     40     16
    pub path_mult_e4: Box<[[[[[u16; NK]; NH]; NDIR]; NCLASS]; MAX_ASSETS]>, // 56  1,024  (boxed: V2.11)
    pub smile_e4: Box<[[[[[u16; NK]; NH]; NDIR]; NCLASS]; MAX_ASSETS]>,     // 1,080  1,024
    pub margin_bps: u16,                                               //  2,104      2
    pub gas_usdc: u64,                                                 //  2,106      8
    pub max_dz_e4: u16,                                                //  2,114      2
    pub events: [EventWindow; MAX_EVENTS],                             //  2,116     88  (EventWindow { ts: i64, asset_mask: u8, addon_bps: u16 }, unchanged)
    pub bucket_margin_bps: u16,                                        //  2,204      2  (horizon axis, unchanged rule)
    pub k_margin_lp_bps: u16,                                          //  2,206      2  (k axis, new)
    pub k_nodes_e4: [u16; NK],                                         //  2,208     16  (V2.12)
    pub h_nodes_s: [u32; NH],                                          //  2,224     16  (V2.12)
    pub anchor_smile_e4: Box<[[[[[u16; NK]; NH]; NDIR]; NCLASS]; MAX_ASSETS]>, // 2,240  1,024  (V2.12)
}                                                                      //         3,264
```

| Item | Value |
|---|---|
| `TablesParams::INIT_SPACE` | 3,264 (first v2 text: 2,208; v1: 686) |
| `Tables` account `8 + 2 + 1 + 8 + 8 + 3,264 + 1` | 3,292 B (first v2 text: 2,236; v1: 714), rent ≈ 0.0238 SOL per version |
| `STAGE_CAPACITY` = max(ConfigParams 1,237, 3,264) | 3,264 (`Stage::SPACE` = 3,302) |
| tables staging | 6 `stage_write` chunks of ≤ 620 B (each fits one Squads vault transaction) |
| `update_tables` params hash of `launch-v2` | sha256 of these 3,264 bytes = `8495e231…` since V2.19 (`18498b7a…` at 25 bps; full hash in `tables/launch-v2.md`) |

- **Field names** (Codama camelCase, `params` in `launch-v2.json`): `ewmaHalfLifeS`, `horizonBoundsS`, `kBoundsE4`, `pathMultE4`, `smileE4`, `marginBps`, `gasUsdc`, `maxDzE4`, `events`, `bucketMarginBps`, `kMarginLpBps`, `kNodesE4`, `hNodesS`, `anchorSmileE4`.
- **The size assert.** `8 + Tables::INIT_SPACE < 4,000` (was `< 800`, then `< 2,400`). `Tables` is always `Box<Account<…>>` (heap), and its three grids are boxed too (V2.11). `Config` stays under 1,400 B. `logic::account_sizes::documented_account_sizes` pins 3,292 / 3,264 / 3,310 (`Tables`, `TablesParams`, `8 + Stage::SPACE`).

### V2.2 Grid index order
`path_mult_e4[asset][class][direction][horizon][k]`, the same for `smile_e4`. In Borsh, row-major:

> flat index = (((asset·2 + class)·2 + direction)·4 + horizon)·8 + k.

For example, `[0][0][0][0][1]` is the u16 at offset 58, and `[1][0][0][0][0]` the one at offset 56 + 256. `anchor_smile_e4` uses the same order from offset 2,240. The unused asset 3 is validated like the others. The generator fills it with the element-wise maximum of assets 0–2, so enabling it without new tables is never cheap.

### V2.3 Class rule
`class = CLASS_TO_MONDAY` iff `rung.end_ts.rem_euclid(604_800) == 345_600` **and `end_ts − rung.created_at ≤ 691_200`** (the window rule of V2.16), else `CLASS_OTHER`.
- 1970-01-01 was a Thursday, so Monday 00:00 UTC is day 4 of every 7-day epoch week (4 × 86,400 = 345,600). Checked: 2026-11-30, 2026-12-28 and 2027-01-04 00:00 UTC are class 1; one second either side, and the year-end Friday 2027-01-01, are class 0.
- The class is derived from the rung's frozen `end_ts` and `created_at` at every lookup. No field stores it, format v2 adds nothing to the `Rung` layout, and nobody chooses it. (`Rung.class` is the unrelated product class, cover or ladder, that sets the vault's per-class reserve share.)
- Weekend and weekly cover (which end Monday 00:00) are class 1. The year-end ladders, and anything else, are class 0. So a ladder's last days are always priced from weekday windows: no endgame roll.

### V2.4 k in fixed point
**Inputs, as today:**
- S = `price_to_fixed(price, exponent)` and B = `barrier_to_fixed(barrier_e8)` (I80F48);
- var = `I80F48::from_bits(VolState.var_bits)`;
- τ = `end_ts − now` (i64 s, > 0 inside the sales window).

**Steps:**
1. `lnr = log_ratio_96(S, B)`: the I32F96 log-moneyness `digital_below_96` / `digital_above_96` already compute (`moneyness_96`: one `ln` of the exactly formed ratio when both prices are below 2³¹, else `ln S − ln B`). Compute it **once**; the digital reuses it.
2. `σ̂ = sqrt(var)` (I80F48): the value `vol::sigma_eff(var, ·)` multiplies by s.
   - `t = widen_int(τ) / widen_int(31_536_000)` (I32F96, truncating);
   - `rt = t.sqrt()` (computed once; the digital's `total_vol_96` uses the same `rt`);
   - `v̂ = widen(σ̂) · rt` (I32F96).
3. `δ = widen_int(k_margin_lp_bps) / widen_int(10_000)` (I32F96).
4. Three keys, each an I32F96 division truncated toward zero (the operands are ≥ 0, so floor), converted to u64:
   - `k_e4 = ⌊|lnr| · 10_000 / v̂⌋`
   - `k_lo_e4 = ⌊max(|lnr| − δ, 0) · 10_000 / v̂⌋`
   - `k_hi_e4 = ⌊(|lnr| + δ) · 10_000 / v̂⌋`

   A quotient that does not fit I32F96 (≥ 2³¹, i.e. k above about 214,748), or v̂ = 0, saturates to `u64::MAX`. Any key above 65,535 is in the last bucket anyway, so the lookup is the same as with an exact u64.
5. **D\* is unchanged.** σ_eff = `vol::sigma_eff(var, s_e4)` (√var·s, I80F48), `v = total_vol_96(σ_eff, τ)`, then D\* = the LUT Φ of ∓d₂ from `lnr` and `v`, exactly as today. It is bit-identical to today's `digital_below_lut` / `digital_above_lut`: the golden vectors carry today's D\* bits.

**Units.** k is "σ̂-sigmas to the barrier". `k_e4` is k × 10⁴ as u64. `k_bounds_e4` are k × 10⁴ as u16; the last bound, 65,535, is a sentinel, since values above the last bound fall in the last bucket anyway. `k_e4` itself is not needed by the lookup. It is **not** emitted on-chain: the `ClaimBought` layout is unchanged (V2.11). The SDK's ticket carries it (`Ticket.kE4`, with `kLoE4`, `kHiE4` and `cls`).

**Order of the gate.** `buy_claim`, `seed_rung` and `reanchor` check `VolState` freshness before the lookup (σ̂ is now an input of the key), then: `price_to_fixed`, `barrier_to_fixed`, `table_keys` (step 1–4, one `ln`, one `√`; it also returns σ̂), `rung_class(end_ts, created_at)`. Then `buy_claim`: `table_entry`, the up refusal (V2.15), `sigma_eff(var, s_max)`, `dstar_parts` (the premium D\*, sales band), `anchor_smile` and a second `dstar_parts` (the anchor D\*, pool band), all on the same `lnr` and `rt`. `seed_rung`: `table_entry` and the up refusal, then the anchor D\*. `reanchor`: the anchor D\* only.

**Reuse.** The program, the WASM op and the SDK (through the WASM) compute the keys this way, and only this way: `airbag_guard::pricing::table_keys` → `airbag_math::pricing::DigitalParts::table_keys`, exposed as the WASM op `table_keys` and `AirbagEngine.tableKeys`. The TS SDK computes no k in floating point. `DigitalParts::below_lut` / `above_lut` are bit-identical to `digital_below_lut` / `digital_above_lut` (property test over random I80F48 inputs, `crates/airbag_math/tests/props.rs`).

**Precision.** The golden vectors are computed in exact arithmetic and placed ≥ 10⁻⁶ from every integer boundary of k × 10⁴ (the worst is 4·10⁻⁶). Fixed-point error is < 10⁻⁹, so `floor` is unambiguous.

### V2.5 Lookup, margins and the dearer entry
```text
(h0, h1) = bucket_range(τ, horizon_bounds_s, bucket_margin_bps)                // unchanged: neighbour within 10 % of a boundary (div_ceil)
(b0, b1) = (bucket_index(k_lo_e4, k_bounds_e4), bucket_index(k_hi_e4, k_bounds_e4))   // bucket_index: first i with x <= bounds[i], else NK − 1
m = max path_mult_e4[asset][class][dir][h][b]  over h ∈ [h0, h1], b ∈ [b0, b1]
s = max smile_e4[asset][class][dir][h][b]      over the same cells             // m and s maximised independently, as today
```
- **The k axis's margin is ±`k_margin_lp_bps` of log-price** (27 bps since V2.19 S2; 25 bps in V2.13; the first text had 10 bps), not a fraction of the bound. It covers every bucket the key can reach when the buyer picks the print in the capped window (publish times in whole seconds 8 s back to 2 s ahead: 11 s, V2.19 S2) up to a stress σ of 1.5 at **any** horizon.
- **Why not reuse v1's relative rule.** A relative rule (10 % of the boundary) is ±0.2 in k at k = 2, which costs 0.08 of median and 0.5 of p90 (FORMAT_STUDY.md B8 vs B8r). At τ = 1 h it is also too narrow: 10 bps moves k by 0.22 there.
- **The horizon axis keeps its rule.** The buyer's choice of second moves τ by ≤ 5 s.
- **One function.** The same `table_entry(t, asset, class, direction, τ, k_lo_e4, k_hi_e4)` serves `buy_claim`'s premium and the up refusal of `buy_claim` and `seed_rung`; the pool anchor (`buy_claim`'s pool band, `oracle_anchor_z` for `seed_rung` and `reanchor`) uses `anchor_smile` (V2.12). Its port `tableEntry` serves the SDK's `gateEntry` (keys + class + entry), which `ticketQuote`, `spotForAnchorZ`, the factory's `seedPlan` / `placeSellable` / re-anchoring and the CLI validation call. `table_entry` takes the two keys in either order.

### V2.6 `validate_tables` (v2): every bound and why

| # | Bound | Why |
|---|---|---|
| 1 | `ewma_half_life_s > 0` | the sampler divides by it (unchanged) |
| 2 | `horizon_bounds_s`: 4 strictly increasing values, the first > 0 | well-defined buckets (unchanged) |
| 3 | `k_bounds_e4`: 8 strictly increasing values, the first > 0, the last = 65,535 (V2.16) | well-defined buckets; the last bound is the sentinel |
| 4 | every `path_mult_e4` ≥ 10,000 (all assets, both classes) | m ≥ 1: `airbag_math` premium validation; m < 1 gained nothing (FORMAT_STUDY.md E) |
| 5 | every `smile_e4` ≥ 1 | s > 0, so σ_eff > 0 |
| 6 | **k smoothness:** for every (asset, class, dir, h) and b < 7: `10_000·max(s_b, s_b+1) ≤ 12_500·min(s_b, s_b+1)` | when a rung's k crosses a bucket boundary, the gate and the pool anchor step together (`reanchor` and `seed_rung` use the same lookup), and the dearer entry combines neighbours; ≤ 25 % per step keeps both bounded. The generator enforces it by construction, raising the smaller s and re-deriving that cell's m: one cell in `launch-v2`, ETH to-Monday down 24–60 h k ≤ 0.5, 0.485 → 0.509 |
| 7 | **horizon smoothness:** for every (asset, class, dir, k) and h < 3: `10_000·max ≤ 20_000·min` | the to-Monday class legitimately needs up to 1.78× between Sunday (≤ 24 h) and the weekend body; the bound catches an order-of-magnitude error, not that structure |
| 8 | `max_dz_e4 > 0` | stale-pool band (unchanged) |
| 9 | `bucket_margin_bps ≤ 5_000` | `MAX_BUCKET_MARGIN_BPS` (unchanged) |
| 10 | `27 ≤ k_margin_lp_bps ≤ 1_000` (V2.19 S2; 25 in V2.13; the first text had 5) | lower: the eligible prints' range over the capped 11 s buy window at σ 1.5/yr exceeds 27 bps 0.51 % of the time, else a buyer can pick the print that lands in the cheaper k bucket; upper: 10 % of log-price, beyond which the dearer entry spans much of the table |

Rules 11–13 and 16 (the anchor grid, its nodes, the m step) are in the V2.12–V2.18 table below. `margin_bps`, `gas_usdc` and `events` are unchanged. Comparisons are in integers (u32 is enough), so there is no rounding.

### V2.7 CU and size budget (measured)
The table is the first v2 build's measurement against format v1; the revision's deltas follow it. Measured 2026-11-25 on the SBF build (LiteSVM, the VM suite's 785 transactions matched one for one against the format-v1 build; docs/CU_TABLE.md). Own CU of the instruction:

| Instruction | v1 | v2 | Δ | Why |
|---|---|---|---|---|
| `buy_claim`, no pending accrual | 0.350–0.437M | 0.371–0.458M | **+20.3–21.4K** | k keys (one multiply, three I32F96 divisions, the bucket loops) ≈ 13K; the 2,236 B `Tables` decode ≈ +7.2K (two boxed grids) |
| `buy_claim`, paying the accrual | 0.80–0.90M | 0.821–0.926M | +20.3–21.4K | the same |
| `seed_rung` (own) | 99–124K | 119–141K | +19.6–20.9K | the same lookup in `oracle_anchor_z` |
| `create_rung` + `seed_rung` (transaction) | 0.725–1.178M | 0.745–1.198M | +20K | 0.202M under 1.4M at a 1 % seed |
| `reanchor` | 0.303M / 0.777M | 0.324M / 0.798M | +20.8K | the same lookup; a crashed rung's largest legal step 0.783M (docs/CU_TABLE.md §1) |
| `vol_sample` | 15.9–67.8K | 23.2–74.9K | +7.2K | `Tables` decode only (it reads `ewma_half_life_s`) |
| `prove_touch` | | | +7.2K | `Tables` decode only |
| `update_tables` | 36.6K | 100.8–105.3K | +65.7K | 2,208 B decode, the ten bounds (smoothness: 448 + 384 comparisons), the 2,236 B account write |
| `activate_tables`, `cancel_tables` | 28.8K, 24.9K | 71.2K, 67.3K | +42.4K | read and write the 2,236 B account |
| `stage_write` (tables chunk) | | 15.5–18.0K, 739–1,011 B | | 4 chunks instead of 2 |
| `create_rung` | | | 0 | it does not read the tables |

- **Against the estimate.** The spec estimated +8–12K for `buy_claim`. The k keys alone cost about 13K (the I32F96 divisions are dearer than the proxy's 2.2K), and the larger `Tables` costs about 7.2K to decode. Without sharing `lnr` and `rt` it would be about 25K more again (one more `ln`, one more `√`).
- **Budgets** (SDK `CU`): every flow still fits its limit. `CU.reanchor` is now 1.1M (was 0.9M; docs/CU_TABLE.md §1), so a post + `reanchor` asks 1.21M; the largest measured on the localnet was 1.009M.
- **Sizes:** no transaction grew. `update_tables` is 417 B; each tables `stage_write` ≤ 1,011 B and fits one Squads `vault_transaction_create` (`tests/litesvm/tests/hardening.rs`); tables staging is 4 Squads proposals on mainnet instead of 2.
- **Stack** (SBPF v0, 4 KB frames): no diagnostic; the deepest new frame is the boxed grids' Borsh decode, 2,824 B (docs/SBF_BUILD.md §6).
- **The hardening revision (V2.12–V2.18), measured on its SBF build** (docs/CU_TABLE.md): `buy_claim` 0.393–0.480M without accrual, 0.844–0.949M with it (+22K: the second D\*, the anchor interpolation, the refusal check, the 3,292 B decode); `seed_rung` own 125–147K (+6K); `reanchor` 0.329–0.341M / 0.739–0.804M (+5K); `update_tables` 152.7–157.2K (+52K: the 3,264 B decode, rules 11–16, the larger write); `activate_tables` 99.7K and `cancel_tables` 95.8K (+28.5K). Every flow keeps its SDK `CU` budget; tables staging is 6 chunks.
- **New invariants and attack surface:**
  - σ̂ now moves the bucket as well as D\*. σ̂ is the in-order, print-bound EWMA: one 60 s sample weighs 1 − 2^(−60/604,800) ≈ 6.9·10⁻⁵, so nobody but the market moves a rung across k buckets.
  - Print and second choice are covered by the log-price margin.
  - The anchor step at a k boundary is bounded by rule 6.
  - The class is fixed by `end_ts`.

### V2.8 Golden vectors
`tables/launch-v2.golden.json` (`research/calibration/golden_v2.py`, `--check` to verify) holds 17 cases (the first 12 of the first text, recomputed with the revision, 3 for V2.12–V2.16 and 2 for V2.19 S1), recomputed at the 27 bps margin. `--check` (and every write) also re-derives σ_eff, every D\* and the anchor z independently in 60-digit Decimal and asserts the documented bounds (σ_eff ≤ 4 ulp, LUT D\* ≤ 2·10⁻¹¹ while |d| < 6, z ≤ 10⁻¹²; V2.19 C3): worst σ_eff 1.96 ulp, D\* 1.5·10⁻¹², z 5.9·10⁻¹³.
- **Inputs:** asset, direction, price, exponent, `barrier_e8`, `var_bits`, now, `end_ts`, `created_at`.
- **Expected:**
  - class (with the 8 d window), τ;
  - `k_e4`, `k_lo_e4`, `k_hi_e4` (27 bps margin);
  - the horizon and k ranges, and the premium entry (m, s) from `launch-v2`;
  - `sigma_eff_bits`, `dstar_bits`, `dstar_bps` (the premium D\* at s);
  - `s_anchor_e4`, `sigma_anchor_bits`, `dstar_anchor_bits`, `dstar_anchor_bps`, `anchor_z_bits` (the anchor smile at `k_e4` and τ, its D\* and z);
  - `up_smile_refused`, and `sellable` (every considered D\* in the 1–35 % band and not refused);
  - V2.19 S1: `premium_alt_class`, `alt_m_e4`, `alt_s_e4`, `dstar_alt_bits`, and the premium's `premium_class`, `premium_m_e4`, `premium_s_e4`, `premium_dstar_bits`/`_bps`.

The Rust unit tests (`airbag_rungs` lookup and `airbag_guard` k), the WASM op tests and the SDK gate tests must reproduce every field. **They do, 17/17 bit for bit, in each:**
- Rust: `airbag_guard` `pricing::tests::golden_v2_keys_and_dstar` (k keys, σ_eff, D\* through `dstar_parts` and equal to `dstar`, D\* bps, the anchor σ, D\* and z, the up refusal) and `airbag_rungs` `logic::tests::golden_v2_lookup` (class with `created_at`, horizon and k ranges, entry, `anchor_smile`; the `launch-v2` Borsh hashes to the provenance's `8495e231…`).
- WASM: the 17 cases' `table_keys`, `up_smile_refused`, `premium_entry` (V2.19) and anchor `gate_dstar` vectors (with 5 + 3 edge vectors) in `clients/ts/test/fixtures/wasm_vectors.json`, checked natively against the golden fields (`crates/airbag_wasm/tests/vectors.rs`) and through the compiled module (`clients/ts/test/wasm.vectors.test.ts`).
- SDK: `clients/ts/test/sdk.test.ts` "format-v2 golden vectors" (`gateEntry` + `gateDstar` + `sigmaEff`, every field).
- CLI: `airbag tables validate` re-checks them through the engine (17/17).

| Case | class | k_e4 [lo, hi] (27 bps) | h range | k range | m / s (frozen class) | s_anchor | D\* premium / anchor | up refused |
|---|---|---|---|---|---|---|---|---|
| BTC weekend cover at open (to-Monday, 52 h, k 1.6) | 1 | 15,851 [15,016, 16,685] | 1 | 5 | 2.2688 / 0.7830 | 0.7825 | 2.21 % / 2.20 % | no |
| SOL weekend cover at open (to-Monday, 52 h, k 1.6) | 1 | 16,060 [15,586, 16,534] | 1 | 5 | 1.4208 / 0.8619 | 0.8639 | 3.29 % / 3.32 % | no |
| the same BTC rung ending 1 s after Monday 00:00 (class other) | 0 | 15,851 [15,016, 16,685] | 1 | 5 | 1.1488 / 1.0442 | 1.0267 | 6.66 % / 6.33 % | no |
| BTC year-end ladder down at launch (820 h, k 0.45) | 0 | 4,448 [4,237, 4,658] | 3 | 0 | 1.1451 / 0.7464 | 0.7480 | 29.18 % / 29.23 % | no |
| BTC year-end ladder up at launch (820 h, k 0.9) | 0 | 8,973 [8,763, 9,183] | 3 | 2 | 1.0737 / 0.9042 | 0.9606 | 14.67 % / 15.96 % | no |
| SOL ladder down, k just above 1.0 (the margin spans two k buckets) | 0 | 10,005 [9,856, 10,153] | 3 | **2–3** | 1.0524 / 0.9953 | 1.0132 | 18.01 % / 18.52 % | no |
| ETH up, 58 h left (two horizon buckets) | 0 | 12,000 [11,489, 12,510] | **1–2** | **3–4** | 1.3721 / 1.0955 | 1.0266 | 13.04 % / 11.58 % | no |
| BTC to-Monday down, 2 h left (the margin spans four k buckets) | 1 | 11,999 [7,745, 16,254] | 0 | **2–5** | 2.2641 / 0.9042 | 0.8305 | 9.27 % / 7.46 % | no |
| SOL ladder endgame down near the money (30 h, k 0.55) | 0 | 5,508 [4,884, 6,131] | 1 | **0–1** | 1.0511 / 0.9953 | 0.9345 | 29.74 % / 28.46 % | no |
| ETH down, 10 days, k 2.6 (the last k bucket) | 0 | 26,000 [25,749, 26,251] | 3 | 7 | 1.3318 / 1.2651 | 1.2145 | 2.34 % / 1.89 % | no |
| BTC weekly up (to-Monday, 100 h, k 1.4) | 1 | 13,999 [13,398, 14,601] | 2 | 4 | 1.2260 / 0.8619 | 0.8758 | 5.01 % / 5.28 % | no |
| BTC down 1 h, 20 % away (k above the sentinel, D\* = 0) | 0 | 497,264 [491,247, 503,280] | 0 | 7 | 1.6478 / 1.1494 | 1.1539 | 0.00 % / 0.00 % | no |
| year-end 2028 BTC ladder down ending Monday 2029-01-01 00:00, a 40-day window (class other) | 0 | 8,922 [8,728, 9,116] | 3 | 2 | 1.1707 / 0.8619 | 0.8860 | 16.47 % / 17.22 % | no |
| SOL up, 300 days, k 0.5 (the regime where a larger s lowers D\*) | 0 | 5,000 [4,966, 5,033] | 3 | **0–1** | 1.1061 / 0.9042 | 0.9132 | 17.81 % / 17.86 % | **yes** |
| BTC down 30 h, k 1.25 between the anchor nodes in both axes | 0 | 12,499 [11,401, 13,598] | 1 | **3–4** | 1.1160 / 0.9953 | 0.9719 | 10.68 % / 10.12 % | no |
| **S1:** BTC up ending Monday 00:00, created 30 d before, 20 h left, k 1.85 (class other; to-Monday dearer) | 0 | 18,500 [17,154, 19,845] | 0 | **5–6** | 1.1178 / 1.0442 (to-Monday 2.0102 / 1.0442, **chosen**) | 1.0742 | 3.73 % / 4.15 % | no |
| **S1:** SOL down ending Monday 00:00, created 30 d before, 8.5 d left (inside the 8.8 d margin), k 0.9 | 0 | 9,000 [8,761, 9,239] | **2–3** | 2 | 1.1433 / 0.9487 (to-Monday 1.2500 / 0.9487, **chosen**) | 0.9144 | 18.53 % / 17.54 % | no |

### V2.9 `launch-v2` validation (float model)
These are the validation's points, priced with the v2 lookup (the 27 bps k margin of V2.19 S2 and the m-step rule of V2.14 included): ratio = 2·D\*·m ÷ the bin's empirical touch rate, over reliable references. The first text's table (10 bps, no m-step rule) is in brackets.

| Set | median | p25 | p75 | p90 | worst after λ | below reliable | below thin (after λ) |
|---|---|---|---|---|---|---|---|
| launch rungs | 1.152 (1.122) | 1.069 (1.046) | 1.339 (1.280) | 1.588 (1.521) | +30.3 % | 0 | 22 (1) |
| sweep | 1.162 (1.125) | 1.055 (1.038) | 1.370 (1.327) | 1.684 (1.575) | +30.3 % | 0 | 43 (10) |

**Per product, median (min):**
- weekend BTC 1.28 (1.00) and SOL 1.17 (1.01);
- ladders 1.13–1.26 (≥ 1.02);
- ladder endgame 1.08–1.16 (≥ 1.00).

(25 bps, V2.13: launch 1.147 / 1.060 / 1.328 / 1.561, sweep 1.159 / 1.052 / 1.354 / 1.653.)

The generator refuses any table with a point below a reliable rate.

**Limits that remain:**
- BTC's weekend creation bin is thin. Both formats price it from the BTC+SOL+ETH pooled rate: 9.0 % against BTC's own 4.9 %.
- Thin cells carry the 1.40/1.30 loading.
- The WASM validation on the real build agrees with this float model (below).

**WASM validation on the real build** (`airbag tables validate --write`, `tables/launch-v2.validation.{md,json}`): PASS. `validate_tables` accepts the table (3,264 B, sha256 = the provenance's), the golden vectors match 17/17, and the engine (the program's k keys, lookup, gate D\*, up refusal and floored premium) reproduces the generator's summary:

| Set | source | median | p25 | p75 | p90 | worst after λ | below reliable | below thin (after λ) |
|---|---|---|---|---|---|---|---|---|
| launch | WASM engine | 1.152 | 1.069 | 1.339 | 1.588 | +30.3 % | 0 | 22 (1) |
| launch | generator (float) | 1.152 | 1.069 | 1.339 | 1.588 | +30.3 % | 0 | 22 (1) |
| sweep | WASM engine | 1.162 | 1.055 | 1.370 | 1.684 | +30.3 % | 0 | 43 (10) |
| sweep | generator (float) | 1.162 | 1.055 | 1.370 | 1.684 | +30.3 % | 0 | 43 (10) |

Over 1,866 priced points: max |ΔD\*| between the engine and the float model at the same entry 2.4·10⁻⁸; the fixed-point keys never pick another entry than the float ones (0 differences); max |Δratio| 2.6·10⁻⁶; largest summary difference 9·10⁻⁶ (27 bps table, 2026-12-06). No launch point is below a reliable rate; 0 sweep points are flagged; no validation point is up-refused.

### V2.10 Regenerate
```bash
python3 -I research/calibration/onchain_fit.py     # ~90 s; format-v2 sufficient statistics (needs research/calibration/data)
python3 -I research/calibration/to_tables.py       # tables/launch-v2.json + .md (--check: byte-for-byte)
python3 -I research/calibration/golden_v2.py       # tables/launch-v2.golden.json (needs node and clients/ts/dist)
python3 -I -m unittest discover -s research/calibration/tests -p 'test_to_tables.py'
node cli/dist/main.js tables validate --write          # WASM validation (exit 1 on a failure)
python3 -I research/calibration/diff_v2.py             # V2.17: 100,000-point differential test (exit 1 on a mismatch)
python3 -I research/calibration/hardening_v2.py        # V2.12–V2.15 before/after numbers → out/hardening_v2.json (minutes)
```

**Where the code lives:**
- `research/calibration/c8.py` is the shared core: the cell fitter and the validation harness.
- `format_study.py` (which measured the formats) and `to_tables.py` (which generates `launch-v2`) both use it.
- `tablespec.py` holds every constant above.

### V2.11 Implementation notes and deviations from the first text
1. **The grids are boxed in Rust.** `path_mult_e4`, `smile_e4` and (V2.12) `anchor_smile_e4` are `Box<[[[[[u16; 8]; 4]; 2]; 2]; 4]>`, `TablesParams` is `Clone` (not `Copy`), and its `Space` (2,208 then; 3,264 now) is written by hand because `InitSpace` cannot see through `Box`. Borsh and the IDL treat `Box<T>` as `T`, so the bytes, the account layout, the IDL and the generated clients are those of the plain arrays. Why: with plain arrays the first SBF build reported `Tables::try_deserialize_unchecked` 448 B over its 4 KB frame and `handle_update_tables` 2.8 KB over (two copies of the 2.2 KB struct in one frame). Boxed, the deepest frame is the grid decode at 2,824 B.
2. **Saturation** (V2.4 step 4): the first text said "≥ 2⁶⁴". The quotient is an I32F96, so it saturates at ≥ 2³¹; both land in the last bucket.
3. **`k_e4` is not emitted in `ClaimBought`.** Adding it would change the event layout for every decoder (indexer, app, SDK fixtures) for analytics only. The keys are recomputable from the transaction's print, `VolState` and the clock. Open decision.
4. **Gate order.** `VolStale` is now checked before the table lookup in `buy_claim`, `seed_rung` and `reanchor` (σ̂ feeds the key). The lookup's own error (`AssetNotEnabled`, an asset or direction out of range) cannot occur for a created rung, so no reachable error changed.
5. **`table_entry` is order-insensitive** in its two keys (min/max), like the SDK port.
6. **No migration.** `Stage` grew (now 3,310 B) and `init_if_needed` does not realloc, and the `Tables` layout changed (now 3,292 B). A deployment made with a format-v1 build, or with the first v2 build, must be redeployed fresh. None exists on any public cluster.
7. **The revision (V2.12–V2.18) as implemented**, where the text below needed precision:
   - **Up refusal, exact form:** `v̂·s·s·10_000 ≥ k_lo_e4` in I32F96, with `s = s_max_e4 / 10_000` (the division truncates) and v̂ = σ̂·rt of the key computation; a `k_lo_e4 ≥ 2³¹` (saturated or huge) never refuses; an overflow of the product refuses (it can only mean v̂·s² far above any k). `DigitalParts::up_smile_refused`; property test: it matches its f64 definition, and where it does not refuse, an up digital's D\* at s_max is at least its D\* at s_max/2, ¾·s_max and 0.9·s_max (`crates/airbag_math/tests/props.rs`).
   - **Gate order:** the refusal (`SmileNotMonotone`, claims 6025, vault 6027) comes after the entry and before the sales band, so a refused rung reports the refusal whatever its D\*.
   - **Activation:** besides `activates_at = now` for the first version (`logic::tables_eta`), `activate_tables` checks `max(activates_at, staged_at + timelock_s)` once any version is active (`logic::tables_activation_eta`), so a version staged while none was active (with an immediate ETA) cannot later replace the active one without the timelock (V2.18).
   - **WASM ABI:** `buy_quote` takes `anchor_smile_e4` after `smile_e4` (its `anchor_z` and pool band now use it); a new op `up_smile_refused`.
   - **SDK:** `rungClass(endTs, createdAt)` and `GateRung.createdAt` are required (a decoded `Rung` carries it; a planned rung passes its creation time, and the factory's `seedPlan` defaults it to `now`). `GateEntry` adds `sAnchorE4` and `upRefused`; `Ticket.sellable` is false when `upRefused`; the app shows such a level as "Too close".


### V2.12–V2.18 Hardening (adopted and implemented 2026-11-25)
A cold review of the implementation found no bugs, but raised three spec-level concerns and some nits, all decided. V2.12–V2.18 below specify the result, and the code, `tables/launch-v2*` and the sections above implement it (V2.1, V2.3, V2.5, V2.6 and V2.8–V2.10 were updated in place; V2.11 item 7 lists the implementation details).

- **Numbers:** `research/calibration/hardening_v2.py` → `out/hardening_v2.json` (the "before" column re-generates the first v2 table with `to_tables.build_table(revision="2.0")`).
- **Table and golden vectors:** `to_tables.py` (generator 2.2.0 since V2.19; 2.1.0 had 25 bps) writes `tables/launch-v2.{json,md}` with the anchor grid, the nodes, the 27 bps margin and the m-step rule; `golden_v2.py` writes the 17 cases.
- **Differential test:** `research/calibration/diff_v2.py` (V2.17), in `scripts/qa.sh` as `tables-diff`.

### V2.12 The pool anchor: a continuous smile (concern 1)
**The problem.** Today one smile serves two purposes.
- **The premium** wants the bracket's dearer smile (conservative for the reserve).
- **The pool anchor** (`seed_rung`, `reanchor`, the buy's stale-pool band) wants an unbiased, continuous smile.

The bracket max inflates the anchor and makes it jump wherever a neighbouring bucket enters or leaves the bracket. Measured on `launch-v2` (float model, σ̂ p50, at each horizon's node τ):

| | today (bracket max) | proposed (interpolated) |
|---|---|---|
| anchor z jump at a k boundary | 68 of 294 reachable boundaries above `max_dz` 0.10 (max 0.34, p90 0.16) | none: continuous |
| anchor z jump at a horizon boundary (a known time) | 126 of 240 above 0.10 (max 0.67, p90 0.34) | none: continuous |
| z change for a 10 bps spot move at the old jump points | up to 0.31; up to 40× the fixed-smile sensitivity (p90 4.8×) | up to 0.098; ≤ 1.47× (p90 1.02×) |
| in-band D\* inflation (BTC weekend, 2 h left) | the bracket spans ≥ 2 buckets at 90 % of spot positions; up to +33 % (p90 +26 %) | 0 (the anchor uses the point's own k and τ) |
| in-band D\* inflation (SOL weekend, 1 h left) | spans ≥ 2 buckets at 74 %; up to +48 % (p90 +31 %) | 0 |
| per-cell anchor bias, Σ D(σ̂·s) ÷ closes − 1 | median 2.3 %, p90 6.3 %, max 82 % (the step table at the point s) | median 0.01 %, p90 0.8 %, max 50 % (thin edge cells: BTC to-Monday k > 1.75) |
| leakage proxy Σ Δz²/2 of pool value from smile changes while sellable (Monte Carlo, 60 s steps, 300 s for ladders) | mean per rung life, × pool value: BTC weekend 0.42, SOL weekend 0.61, BTC ladder 1.34, SOL ladder up 0.85 | 0.062, 0.067, 0.100, 0.060 (6.8–14× lower) |
| smile steps of more than `max_dz` per rung life | 39, 39, 67, 51 | 0.13, 0.14, 0.01, 0 |

The leakage proxy is the breach cost V·Δz²/2 (airbag_math finding 1). It is what an arbitrageur who trades the pool to a jumped anchor before the keeper takes from the LP. It is an upper bound (it ignores the pm-AMM fee); the before/after ratio is the point.

**The rule.**
- **Premium (unchanged).** `table_entry` keeps the dearer entry (m, s_max) over the horizon margin and the k bracket. **D\*_premium** = D\*(s_max) gives the premium floor and the 1–35 % sales band.
- **Anchor (new).** s_anchor is interpolated bilinearly in (τ, k) from a **separate anchor grid** at the print's own key `k_e4` (no bracket) and τ = `end_ts − now`. Then **D\*_anchor** = D\*(s_anchor) (the same digital, same `lnr` and `rt`), and **z_anchor** = Φ⁻¹(D\*_anchor) for the stale-pool band in `buy_claim`, the seed check in `seed_rung`, and `reanchor`.
- `buy_claim` therefore prices one more D\*; `seed_rung` and `reanchor` replace the bracket smile with the anchor.

**Layout** (appended to `TablesParams` after `k_margin_lp_bps`; the existing offsets are unchanged):

```rust
    pub k_nodes_e4: [u16; NK],                                              // 2,208   16
    pub h_nodes_s: [u32; NH],                                               // 2,224   16
    pub anchor_smile_e4: Box<[[[[[u16; NK]; NH]; NDIR]; NCLASS]; MAX_ASSETS]>, // 2,240 1,024
}                                                                           //       3,264
```

| Item | Value |
|---|---|
| `TablesParams::INIT_SPACE` | 3,264 |
| `Tables` account | 3,292 B (rent ≈ 0.0238 SOL per version) |
| `STAGE_CAPACITY` | 3,264 (`Stage::SPACE` 3,302; `8 + Stage::SPACE` 3,310) |
| staging | 6 chunks |
| size assert | `8 + Tables::INIT_SPACE < 4,000` |

**The node points** (global; `launch` values) are the sellable-mass centres of each bucket: the pairs priced in the 1–35 % band at s = 1 in the refit (`out/onchain_fit.json`).
- **k nodes:** `k_nodes_e4` = 3,600 / 6,170 / 8,690 / 11,200 / 13,710 / 16,220 / 18,730 / 21,670. The centres agree across assets, directions, families and horizons to ±0.006 in k, so one global set loses nothing.
- **τ nodes:** `h_nodes_s` = 30,600 / 154,800 / 388,800 / 1,533,600 s (8.5 h, 43 h, 108 h, 426 h).
- **Beyond the ends:** the smile is flat beyond the first and last node on each axis.

**Interpolation**, exactly, in integers (u128):
```text
axis(x, P):  x ≤ P[0] → (0, 0, 1);  x ≥ P[last] → (last, 0, 1);  else j = max{i : P[i] ≤ x} → (j, x − P[j], P[j+1] − P[j])
(hj, hn, hd) = axis(τ, h_nodes_s);   (kj, kn, kd) = axis(k_e4, k_nodes_e4)      // k_e4 = u64::MAX → last
A = anchor_smile_e4[asset][class][dir];  h1 = min(hj+1, 3);  k1 = min(kj+1, 7)
s_anchor_e4 = ( A[hj][kj]·(kd−kn)·(hd−hn) + A[hj][k1]·kn·(hd−hn) + A[h1][kj]·(kd−kn)·hn + A[h1][k1]·kn·hn + kd·hd/2 ) / (kd·hd)
```
Linear in τ (not √τ): it needs no extra square root, and the fit absorbs the shape.

**The generator** fits the anchor grid separately from the premium grid. Per (asset, class, direction) row, it runs a least-squares fit of the 32 log node values so that every fitted cell's Σ_sub-bins D(σ̂·s_anchor(τ_sb, k_sb)) equals its closes, lightly regularised toward the point s. Then:
- validate_tables rules 6–7 (smoothness) are applied to the anchor grid by raising the smaller node;
- to-Monday's > 8 d row is set equal to its 60 h–8 d row (unreachable, V2.16);
- asset 3 is the element-wise maximum.

**Why a separate grid.** Using one grid for both (the premium's cell s = the anchor node, m re-fitted there) was measured and rejected:
- launch median 1.187 (vs 1.122) and p90 1.74;
- 1 point below a reliable rate.

Node values differ from the cells' point s by −6 % to +6 % (p10–p90), and m(s) is not monotone, so the premium moves. The separate grid leaves the premium exactly as V2.13–V2.14 make it.

**Cost (measured on the SBF build, docs/CU_TABLE.md).**
- **`buy_claim`:** +22K (one more digital from the shared parts, the interpolation, the refusal check and the larger `Tables` decode): 0.393–0.480M without accrual. `CU.buy` 600K, `buyPayingAccrual` 1.1M and `buyWithFlight` 1.4M still hold.
- **`seed_rung` / `reanchor`:** +5–6K (the interpolation replaces the bracket lookup; `seed_rung` keeps the bracket for the refusal).
- **`update_tables`:** +52K (rules 6–7 on the second grid, rules 12–16, the 3,264 B decode and write); `activate_tables` / `cancel_tables` +28.5K.

### V2.13 The buy print window and the k margin (concern 2a–b)
**The window.** Buys accept a print with `now − buy_max_staleness_s ≤ publish_time ≤ now + max_future_skew_s`: 15 s by default, and the staleness had no upper bound. The bracket's 10 bps was sized for 5 s. (**V2.19 S2:** publish times are whole seconds and both ends are inclusive, so a window "of W s" here spans W + 1 s of prints: the capped window below is 11 s, and the margin is 27 bps.) The probability that the eligible prints (one every 0.4 s) span more than δ of log-price:

| window | σ 0.74 | σ 1.5 | σ 3.0 |
|---|---|---|---|
| 15 s, δ 10 bps (today) | 13.6 % | 84 % | 99.97 % |
| 10 s, δ 10 bps | 3.7 % | 60 % | 99.2 % |
| 10 s, δ 20 bps | 0 | 4.1 % | 60 % |
| **10 s, δ 25 bps (proposed)** | **0** | **0.62 %** | **35 %** |
| 10 s, δ 30 bps | 0 | 0.07 % | 19 % |

**Decision (a): cap the window at 8 s back, 2 s ahead (11 s of prints, V2.19 S2).**
- `validate_config` requires `buy_max_staleness_s ≤ MAX_BUY_STALENESS_S = 8`.
- The buy gate, `seed_rung` and `reanchor` use `min(max_future_skew_s, BUY_MAX_FUTURE_SKEW_S = 2)` as their future skew. Touch proofs, samplers and breakers keep `max_future_skew_s`, still bounded by `arm_delay_s`.
- **What the future skew is for:** a print's `publish_time` is Pythnet wall-clock time, and the program compares it with the chain `Clock`, which can lag. Mainnet reads found Clock = wall clock (keepers/README.md "Live, read-only"), and a print lands 1–4 s after its publish time. So 2 s of skew only matters if the chain clock lags. (**Corrected by V2.19 S7:** with a lag L > 2 s buys do not pause; they continue on prints at least L − 2 s stale, and stop only once L − 2 > 8. The window's width is unchanged.)
- **The staleness:** the tightest that stays live. Model: a print lands 2–4 s after publish, at 1 Hz, so the newest one is 0–1 s older again; the buy lands 2–4 s after signing. The share of buys that land fresh:

  | limit | 5 s | 6 s | 7 s | **8 s** | 9 s |
  |---|---|---|---|---|---|
  | fresh | 4 % | 29 % | 71 % | **96 %** | 100 % |

  So **today's default of 5 s would refuse almost every mainnet buy.** The default becomes 8 s (the cap). A stale refusal costs nothing, and the app waits for the next print.

**Decision (b): the margin is log-price, sized for the capped window at a stress σ.**
- `k_margin_lp_bps` = **25** in the launch table.
- Rule 10's floor becomes **25** (`MIN_K_MARGIN_LP_BPS`), a compile-time constant derived from the compile-time caps: W_max = 8 + 2 = 10 s at σ_stress 1.5, which gives P(range > δ) = 0.6 %. **V2.19 S2:** W_max is 11 s (inclusive whole seconds), so the floor and the launch margin are **27** (P = 0.51 %). Because the config cannot exceed the caps, the floor never has to read the config at `update_tables` time.
- **Why not a k-unit margin c·√(W/τ).** It is σ-independent only while σ_inst ≈ σ̂. σ̂ is a 168 h EWMA, so in a vol spike σ_inst/σ̂ reaches 2–4×, exactly when the margin matters. The fixed log-price margin does not depend on σ̂.
- At σ 3 the margin is exceeded 35 % of the time. V2.14 bounds what a buyer gains then.

### V2.14 m steps along k (concern 2c)
- **New rule 16:** for every (asset, class, dir, h) and b < 7, `10_000·max(m_b, m_b+1) ≤ 15_000·min(m_b, m_b+1)`.
- **The generator** raises the smaller m (prices only go up).
- **Today:** the largest step in `launch-v2` is 2.11× (ETH to-Monday up, 24–60 h, k 1.75–2.0 vs > 2.0). 1.5 raises 12 cells (the largest raise × 1.41).
- **Why 1.5:** a buyer who escapes the margin (σ 3, V2.13) saves at most a third of the path loading. 1.25 raises more cells and costs +0.008 of launch median for little gain; 2.0 barely binds (one pair at 2.11×).

**Overprice cost of V2.13–V2.14** (the validation's points, before λ; the anchor grid does not change the premium):

| table | launch median / p25 / p90 | sweep median / p90 | below reliable | worst after λ |
|---|---|---|---|---|
| `launch-v2` today | 1.122 / 1.046 / 1.521 | 1.125 / 1.575 | 0 / 0 | +30.2 % |
| margin 25 bps only | 1.143 / 1.057 / 1.561 | 1.157 / 1.645 | 0 / 0 | +30.3 % |
| m-step 1.5 only | 1.123 / 1.048 / 1.521 | 1.127 / 1.580 | 0 / 0 | +30.2 % |
| **proposed (both)** | **1.148 / 1.060 / 1.561** | **1.159 / 1.653** | **0 / 0** | **+30.3 %** |
| margin 25 + m-step 1.25 | 1.156 / 1.069 / 1.565 | 1.166 / 1.675 | 0 / 0 | +30.3 % |

The margin costs most at short horizons. A weekend rung with 2 h left now brackets k ± 0.39 (four buckets) instead of ± 0.16.

### V2.15 Up rungs where a larger smile lowers D\* (concern 3)
**The regime.** For an up barrier, d₂ = −k − v·s/2 with v = v̂, so ∂D\*/∂s < 0 when v̂·s² > 2k. In that regime the bracket's s_max lowers the premium floor instead of raising it. Down barriers are monotone in s.

**The rule (fail closed).**
- `buy_claim` and `seed_rung` refuse an **up** rung when `v̂·s_max²·F ≥ 2·k_lo` with **F = 2**, i.e. `v̂·s_max² ≥ k_lo`.
  - v̂ = σ̂·rt from the key computation; s_max = the bracket's smile; k_lo the low key.
  - In I32F96, exactly as implemented: `s = widen_int(s_max_e4)/widen_int(10_000)`; refuse iff `v̂·s·s·widen_int(10_000) ≥ widen_int(k_lo_e4)` (comparing with the integer key avoids a second division); `k_lo_e4 ≥ 2³¹` refuses nothing; an overflowing product refuses.
  - New error `SmileNotMonotone`, in claims (6025) and in vault (6027).
- `reanchor` keeps working: the anchor is not a floor, and a live rung that drifts into the regime still needs its pool re-priced; its buys are refused.
- The rung-factory never places such a rung: `placeSellable` / `seedPlan` reject it through the SDK (`gateEntry` exposes the flag).

**F = 2** keeps D\* increasing in s up to s_max·√2.

**Measured:**
- No sellable up row of the validation trips it, even at F = 3: 0 of 212 launch rows and 0 of 619 sweep rows. The worst is v̂·s²/(2·k_lo) = 0.22 (SOL, 772 h, k 0.36).
- It refuses long-dated, near-the-money up rungs. Example (golden case): SOL up, 300 days, k 0.5, D\* 17.8 %.
- **On the VM** (`tests/litesvm/tests/tables_v2.rs` `up_smile_regime_is_refused`): BTC up, 300 days, k 0.3, σ̂ 50 %, s = 1 (D\* ≈ 30 %, in band): `seed_rung` refuses (the create rolls back with it), and `buy_claim` refuses a print in the regime on a rung seeded at k 0.8; the same rung sells at its seed-side print and re-anchors toward an anchor inside the regime.

### V2.16 Nits
- **Class (supersedes V2.3).** `class = CLASS_TO_MONDAY` iff `end_ts.rem_euclid(604_800) == 345_600` **and** `end_ts − rung.created_at ≤ 691_200` (8 d). `Rung.created_at` is frozen at `create_rung` (no new field).
  - Without the window rule, the year-end 2028 ladders (2029-01-01 is a Monday) would price from to-Monday fallback cells.
  - To-Monday's > 8 d horizon bucket becomes reachable only through the 10 % horizon margin (τ 7.2–8 d).
  - `rungClass(endTs, createdAt)` in the SDK and the WASM vectors follow.
- **Sentinel (rule 3).** `k_bounds_e4[7] == 65_535`.
- **σ̂ sampling.** The chain samples σ̂ on a 60 s grid (`vol_sample`); the calibration's σ̂ used 5-minute returns. On the Binance caches σ(1 min)/σ(5 min) = 1.006–1.015, so the chain's k runs about 1 % lower than the calibration's for the same distance: a few bps of the 27 bps margin, inside the fitted cells' width.

### V2.17 Differential test
`research/calibration/diff_v2.py` draws ≥ 100,000 random points: asset, class, direction, τ (10 min to 400 d, ≤ 8 d for to-Monday), S, B (k 0–3.2) and σ̂ (0.15–1.6).
- **Engine side:** the SDK + WASM path (`tableKeys`, `rungClass`, `tableEntry`, `gateDstar`).
- **Model side:** an independent float model (c8's lookup, driftless-GBM D\*).
- **Required:** the same class, horizon and k ranges, keys and (m, s), and |ΔD\*| ≤ 2·10⁻⁷. (V2.19 C5: nothing is excluded any more; a key whose float value lies within 0.01 (×10⁴) of an integer is recomputed exactly in 60-digit Decimal from the program's I80F48 inputs.)
- **Also required (implemented):** the class with its window (creation times drawn up to 10 d before `now`, so Monday ends fall on both sides of 8 d), the anchor smile at `k_e4` (the generator's integer port `anchor_v2.interp_s_e4`; within 1 e4 unit only where `k_e4` is within float error of an integer), the anchor D\* (≤ 2·10⁻⁷), and the up refusal (away from its boundary: |v̂·s²·10⁴ − ⌊k_lo⌋| > 10⁻⁹ relative and k_lo ≥ 10⁻⁶ from an integer).
- **On `launch-v2` (27 bps, V2.19):** 110,000 points (100,000 random + 10,000 for S1), 110,000 checked, 0 skipped, 0 ambiguous, **0 mismatches**; 6,456 keys verified exactly; S1: the to-Monday entry considered 23,707 times (2,334 between 8 d and W'), chosen 13,285 times, 1,622 points refused only by the other entry's band; max |ΔD\*| 1.7·10⁻¹². **Before V2.19 (25 bps):** 100,000 points, 99,994 checked (6 within 10⁻⁶ of a bucket bound), 0 mismatches; max |ΔD\*| 1.7·10⁻¹², max |ΔD\*_anchor| 1.7·10⁻¹²; 34,530 to-Monday points, 15,691 Monday ends with a window over 8 d, 4,649 up refusals, 0 ambiguous refusals, 0 anchor smiles off by one. About 6 s.
- **In `scripts/qa.sh`** as `tables-diff`, after `pnpm-build` (it needs `clients/ts/dist`); since V2.19 also `xcheck` (`tests/xcheck`: the on-chain Rust `rung_class`, `table_keys`, `table_entry`, `premium_alt_class`/`premium_entries`/`premium_entry`, `anchor_smile` and the anchor D\* against the dist SDK and the Python model; 128,444 cases, 0 mismatches; QA run `scripts/.qa/20261207T003351Z`).

### V2.18 The first tables activation is immediate
- `update_tables` sets `activates_at = now` when `Config.active_tables_version == 0`. Nothing is live then (no `seed_rung`, no buy without active tables), so the timelock protects nobody. Every later version keeps the full `timelock_s`.
- **No queued bypass.** A second version staged while none is active also gets an immediate ETA. Once a version is active, `activate_tables` therefore checks `max(activates_at, staged_at + timelock_s)`, so that version still waits the timelock from its staging and cannot replace the live tables at once.
- **VM test** (`tables_v2.rs` `first_tables_activate_at_once`, the deploy build with its 72 h floor): v1 activates at its staging second; v2, staged before that activation, is refused until `staged_at + 72 h` and accepted then; v3, staged after it, has the ETA `staged_at + 72 h` and is refused before it. Unit test: `logic::tests::first_tables_activate_at_once_later_ones_wait`.
- **Bootstrap and docs:** `activate_tables` in the bootstrap run after `update_tables(1)` lands (`airbag mainnet bootstrap`'s re-run; `airbag mainnet rehearse` checks the first version active with `activates_at = staged_at`, and a second version refused before `staged_at + 72 h`). This takes 72 h off the mainnet critical path (docs/MAINNET.md "Timeline").
- **Superseded in part by V2.19 (S3, S4):** the first version now waits `min(timelock_s, 1 h)`, and "cannot replace the live tables at once" holds for a version staged before launch only through `tables_activation_eta`; its stored `activates_at` understates its ETA (V2.19 S4).

### V2.19 Phase-3b hardening (2026-12-06, in the hackathon window)
Two independent reviews of V2.12–V2.18 found the items below; each was verified against the code and decided. This section is normative and supersedes the sentences it names.

**S1. The class of a Monday-ending rung in its last 8 days (amends V2.3, V2.16).** `rung_class(end_ts, created_at)` is frozen: a rung ending Monday 00:00 that was created more than 8 d before its end is class OTHER for its whole life, although its last ≤ 8 d are a to-Monday window. Measured on the to-Monday reference rows priced with the OTHER entry: 43 points below a reliable touch rate, min 0.52 (BTC up k 1.75–2.0 at h0: m 2.01 to-Monday against 1.09 OTHER).
- **Rule.** Let `W' = CLASS_WINDOW_MAX_S + ⌈CLASS_WINDOW_MAX_S · bucket_margin_bps / 10⁴⌉` (the horizon axis's own margin around the 8 d boundary: 8.8 d at `launch-v2`'s 10 %). When `end_ts` is Monday 00:00 UTC, τ = `end_ts − now ≤ W'` and the frozen class is OTHER, the **premium** considers two entries: `table_entry` at the frozen class and at `CLASS_TO_MONDAY` (same τ, same k keys). `logic::premium_alt_class(class, end_ts, τ, bucket_margin_bps)` returns the second class or none.
  - **The premium entry** ~~is the dearer by floor loading: entry b replaces entry a iff `m_b · D*(s_b) > m_a · D*(s_a)`, compared exactly in integers (I80F48 bits × m_e4; a tie keeps the frozen class). The loading is then ≥ both classes' floors whatever p̄ is (π uses max(p̄, D*)·m).~~ **Superseded by V2.20 F1:** at a fill above both D\*s that choice could charge less than the frozen entry alone. The premium is now the dearer of the two entries' own premiums: M = the larger m, floor ⌈max m·D\* / M⌉.
  - **The up refusal** (V2.15) uses the larger s of the entries considered (it refuses if either entry would).
  - **The sales band** must hold for the D\* of every entry considered (the band is what keeps each class's m inside the region it was fitted on: with the band on the chosen D\* alone, 1 reference point priced at 0.61 of its reliable rate).
  - **The anchor keeps the frozen class** (`anchor_smile` at `rung_class`), so the pool anchor, `seed_rung`'s band and `reanchor` stay continuous across W'.
- **Deviation from the decision as written (documented):** the rule applies only when the frozen class is OTHER. Applied to every Monday-00:00 end, it would price the weekend and weekly cover (frozen to-Monday, already correctly classed) at the dearer of their own entry and a weekday-window entry: on the to-Monday reference rows median 1.22 → 1.41 of the touch rate (p90 1.80 → 2.16); on the launch validation weekend BTC 1.28 → 1.58, SOL 1.17 → 1.41, with one newly in-band point at 0.61 of its rate unless the band also covers both entries.
- **Effect (the to-Monday reference rows priced as an OTHER-frozen Monday rung; `launch-v2` at 27 bps, 25 bps in brackets):** OTHER only (before S1) median 1.31 (1.29), p90 2.07 (2.06), **37 (43) below a reliable rate**, min 0.52; S1 median 1.46 (1.41), p90 2.24 (2.16), **0** below reliable, 477 of 520 points still sellable (the band on both entries); the premium against the OTHER entry median ×1.00, p90 ×1.40, max ×2.10 (the to-Monday entry is dearer at 43 % of points). The launch validation's points are unchanged (no launch product is OTHER-frozen and Monday-ending).
- **Implemented** in `airbag_rungs::logic::premium_alt_class` / `premium_entries`, `airbag_guard::pricing::premium_entry`, `buy_claim`, `seed_rung`'s refusal (`oracle_anchor_z`), the WASM op `premium_entry`, the SDK `gateEntry` (`premiumCls`, `alt`, `dstarLo`/`dstarHi`, `entryInSalesBand`), the factory's `seedPlan`, the app quote, `c8.premium_entry` and `diff_v2.py`.

**S2. The buy print window is 11 s, not 10 (amends V2.13 and rule 10).** `publish_time ∈ [now − 8, now + 2]` is inclusive on integer seconds, so the eligible prints were published over 11 s (now − 8.0 to now + 2.999). Re-running V2.13's Monte Carlo (`hardening_v2.window_range_mc`, prints every 0.4 s, 200,000 paths) at W = 11 s, σ 1.5:

| δ (bps) | 25 | 26 | **27** | 28 | 30 |
|---|---|---|---|---|---|
| P(range > δ), W 10 s (V2.13) | 0.64 % | 0.43 % | 0.28 % | 0.18 % | 0.06 % |
| P(range > δ), **W 11 s** | 1.12 % | 0.77 % | **0.51 %** | 0.34 % | 0.15 % |

- **Decision:** the staleness stays 8 s. `MIN_K_MARGIN_LP_BPS` and `launch-v2`'s `k_margin_lp_bps` become **27** (0.51 % ≤ V2.13's 0.62 % target at σ 1.5; σ 3: 34 %). `tablespec.K_MARGIN_LP_BPS`/`MIN_K_MARGIN_LP_BPS` = 27; tables and golden vectors regenerated. Every "10 s window" statement means W = 11 s.

**S3. The first tables version gets a cancel window (amends V2.18).** With no version active, `tables_eta` returned `now` and `activate_tables` is permissionless, so a mistaken first `update_tables` could be activated by anyone in the same slot. Now `tables_eta(0, now, timelock_s) = now + min(timelock_s, FIRST_TABLES_DELAY_S)`, `FIRST_TABLES_DELAY_S = 3,600`: devnet (timelock 0) stays immediate; mainnet gets 1 h in which `cancel_tables` can withdraw it. The bootstraps and `airbag mainnet rehearse` wait (localnet, the rehearsal's warp) or stop and resume (mainnet bootstrap re-run). docs/MAINNET.md's timeline gains the hour.

**S4. The effective ETA (amends V2.18; no on-chain change).** A version staged while none is active stores an `activates_at` (now: staged_at + ≤ 1 h) below the ETA `activate_tables` checks once another version is active: `tables_activation_eta = max(activates_at, staged_at + timelock_s)`. The SDK (`tablesActivationEta`), the indexer (`/v1/tables`: `effectiveActivatesAt`) and the app compute and show that effective ETA. V2.18's "cannot replace the live tables at once" holds through it, not through the stored field.

**S5. The staleness cap at the gate.** `validate_config` caps `buy_max_staleness_s` at 8, but a config queued before an upgrade that lowers the cap would apply uncapped. `buy_claim` and `oracle_anchor_z` now use `min(buy_max_staleness_s, MAX_BUY_STALENESS_S)` (`logic::buy_max_staleness_s`).

**S6. `max_dstar_bps ≤ 5,000`.** V2.15's "down rungs are monotone in s" holds only below D\* 50 %; `validate_config` allowed 10,000. It now requires `max_dstar_bps ≤ MAX_DSTAR_BPS = 5,000` (default 3,500).

**S7. The clock-lag sentence of V2.13 (docs only).** "If the chain clock lags, buys pause" is wrong: with a lag L > 2 s, prints newer than now + 2 are refused but older ones stay eligible, so buys continue on prints at least L − 2 s stale (and stop once L − 2 > 8). The window's width, and so the k margin, is unchanged by a lag.

**Off-chain agreement (C-items).**
- **C2:** `ticketQuote`'s print carries `conf`; `printFresh` also requires `conf·10⁴ ≤ buy_max_conf_bps·price` (`ConfTooWide`), and the app's preflight refuses a stale or future print (`FuturePrint`) instead of sending it.
- **C6:** the factory's `seedPlan` and the app's sale state compare D\* with the band exactly as `check_sales_band` (unfloored: `dstar_bits·10⁴` against `bps·2⁴⁸`), not the floored bps.
- **C1:** the factory never shifts an end that falls on Monday 00:00 on `FixingFeedMismatch` (the shift would change its class); it defers the slot and raises an alarm. Any other shift re-plans the barrier and seed at the shifted end, and `adopt()` accepts the shifted end.
- **C3, C4, C5 (tests):** `golden_v2.py --check` re-derives D\*, σ_eff and the anchor z of every vector in high precision (mpmath) and asserts the documented LUT bound; `tests/xcheck` cross-checks the on-chain Rust lookups against the dist SDK and the Python model; `diff_v2.py` verifies near-bound points exactly instead of skipping them. All three run in `scripts/qa.sh`.

**Numbers** (`launch-v2` regenerated with S2, generator 2.2.0, Borsh sha256 `8495e231…`):
- **Validation (float model = WASM engine):** launch median **1.152**, p25 1.069, p75 1.339, **p90 1.588** (25 bps: 1.147 / 1.561); sweep median 1.162, p90 1.684 (1.159 / 1.653); 0 points below a reliable rate; worst after λ +30.3 %. Per product: weekend BTC 1.28, SOL 1.17 (unchanged: S1 does not apply to them); ladders 1.13–1.26; ladder endgame 1.08–1.16.
- **S1 on the 27 bps table** (to-Monday reference rows priced as an OTHER-frozen Monday rung): see the S1 bullet; the launch products are unaffected.
- **Golden vectors:** 17 (2 new for S1); `diff_v2.py` 110,000 points and `tests/xcheck` 128,444 cases, 0 mismatches.

**D1. The devnet sampler grid (devnet-feature build only).** The devnet deployment re-posts mainnet Pyth Pro push prints (keepers/archivist-prover `mirror.ts`), published every 5 s at times ≡ 4 (mod 5) with `prev_publish_time = publish_time − 1`, so no print crosses a 60 s grid point and `vol_sample` (P6/O1: the print whose `(prev, publish]` contains t_k) never starts. With the `devnet` feature only, a Full print with `t_k ≤ publish_time ≤ t_k + 10` (`DEVNET_VOL_GRID_TOLERANCE_S`, the checkpoint fixing's tolerance, and never beyond `checkpoint_max_lag_s` for a first sample or re-base) is that grid point's sample (`logic::vol_grid_hit`, `logic::vol_grid_crossing`). In-order sampling, the feed, conf and wide-conf (skip) rules are unchanged. Cost on devnet (**corrected in V2.20, F2**; it read "up to two prints qualify per grid point (t_k + 4, t_k + 9)"): every Full print of the feed published in [t_k, t_k + 10] qualifies, not only the mirror's two. Devnet verifies mainnet's signed prints, so anyone holding 1 s signed Hermes prints, or prints scraped from mainnet transactions, chooses among about 11 per grid point (the P6 cherry-pick, bounded to a 10 s window; the first crank wins). Simulated σ̂ bias of a greedy cranker (phase-3b review, 8 d of 1 s Brownian prices): about ×0.83 to ×1.22 with 1 s prints, ×0.91 to ×1.09 with the mirror's prints only. Devnet only; the deploy builds use the exact-crossing rule. The deploy build is byte-identical with and without D1 (checked: rungs `7cf52849…` both ways). Not covered: the vault's σ breaker (`trip_breaker` kind 1) still needs exact grid crossings, so it cannot be cranked from mirrored prints on devnet (the conf breaker and the admin pause can); the vault has no devnet feature.

### V2.20 Phase-3b review fixes (2026-12-07, in the hackathon window)
An independent review of V2.19 (S1–S7, C1–C7, D1) found the items below; each was reproduced and fixed. This section is normative and supersedes V2.19 S1's "premium entry" bullet.

**F1. The S1 premium is the dearer of the two entries' premiums (amends V2.19 S1).**
- **The flaw.** V2.19 picked one entry, the one with the larger floor loading m·D\*, and charged `2X·max(p̄, D*_c)·m_c·(1+λ) + …` for it. When the fill p̄ is above both D\*s, the entry with the larger floor can have the smaller m, and the charge fell below the pre-S1 (frozen-only) premium `max(p̄, D*_f)·m_f`. On the SBF build, in the reviewer's state (to-Monday m 1.0, s 1.1 against OTHER m 1.25, s 1.0; BTC down, τ 8.5 d; the buyer cites a print 0.09 z below the pool, inside `max_dz` 0.10): 23.92 USDC for 100 cover against 27.50 pre-S1 (−13.0 %); 60 cover −12.8 %. The floors held (the loading was ≥ both m·D\*), so V2.19's touch-rate numbers, measured at the floor, were not wrong.
- **Rule.** With the S1 alternative entry: `M = max(m_f, m_a)`, `F = max(D*_f·m_f, D*_a·m_a)`, and the premium is priced in the existing single (m, floor) shape with multiplier M and floor `D*_eff = ⌈F / M⌉` (at most 1). The loading is then `M·max(p̄, D*_eff) = max(p̄·M, F) = max_c max(p̄, D*_c)·m_c`: the dearer of the two entries' own premiums at every fill. When one entry has both the larger m and the larger floor, it is that entry, as in V2.19. Without the alternative nothing changes (the frozen entry only).
- **Fixed point.** F is exact: the D\* bits times the I80F48 bits of `m = m_e4/10⁴` as `premium_params` builds it (`⌊m_e4·2⁴⁸/10⁴⌋`, `pricing::path_mult_bits`), in 2⁻⁹⁶ units, and the division rounds up. Since the premium is monotone in `max(p̄, floor)·m` through every rounding step of `claim_premium_floored`, the charged premium is never below either entry's own premium, bit for bit, and at most one base unit above the dearer of them (the rounding up). Rounding on `m_e4` itself (the integers the review wrote) could leave `D*_eff·m` up to 2⁻⁴⁸·D\* short of F after `premium_params`' truncation, so the more expensive rounding was taken. `airbag_guard::pricing::dearer_entry`.
- **Invariants, property-tested** (`pricing::tests::dearer_entry_premium_is_never_cheaper`: 200,000 random D\*s in [0, 1], m in [1, 6.55], fills, covers up to $10M, λ, e and g; on `claim_premium_floored`'s charged total, not only in real arithmetic): (a) ≥ the pre-S1 premium; (b) ≥ the V2.19 S1 premium; (c) ≥ the to-Monday entry's premium, and the loading ≥ both floors m_c·D\*_c; and ≤ the dearer + 1 base unit. 49,423 of the cases are mixed (one entry has the larger m, the other the larger floor).
- **Unchanged:** the anchor and re-anchor on the frozen class; the up refusal at the larger s; the sales band on both D\*s (D\*_eff lies between them, so it is inside the band too); W' = 8.8 d.
- **Fields.** `PremiumEntry`: `path_mult_e4` = M, `dstar` = D\*_eff, `alt_m` / `alt_floor` (the to-Monday entry set M / F, replacing `alt_chosen`), `smile_e4` the smile of the entry with the larger floor (display). The claim records M (`path_mult_e4`) and D\*_eff (`dstar_bps`). WASM: `premium_entry` returns `alt_m, alt_floor` in place of `alt_chosen`, and `buy_quote` takes the premium's floor D\* in place of a smile. SDK `GateEntry`: `premiumMCls` / `premiumFloorCls` in place of `premiumCls`, and `frozen`; `ticketQuote` passes the gate's floor to the quote. Golden vectors: `premium_m_class` / `premium_floor_class` in place of `premium_class`, and 2 new mixed cases (19).
- **Implemented** in `airbag_guard::pricing` (`premium_entry`, `dearer_entry`, `path_mult_bits`), `buy_claim` (no logic change: it prices with the entry's m and D\*), the WASM ops `premium_entry` / `buy_quote` (rebuilt), the SDK (`gateEntry`, `ticketQuote`; the app quote, `airbag buy` and the factory's `seedPlan` / `placeSellable` price through them), `c8.premium_entry` / `c8.premium_floor_bits`, `golden_v2.py`, `diff_v2.py` (now also checks the floor bits exactly), `tests/xcheck` and the VM replica (`World::gate`, F3).

| the reviewer's repro on SBF (USDC) | pre-S1 | V2.19 S1 | **V2.20** |
|---|---|---|---|
| 100 cover, print at the pool's anchor (p̄ below the to-Monday floor) | 26.783 | 26.959 | **26.959** |
| 100 cover, print 0.09 z below the pool (p̄ above both D\*s) | 27.501 | 23.923 (−13.0 %) | **27.501** |
| 60 cover, 0.09 z | 16.892 | 14.734 (−12.8 %) | **16.892** |

**The S1 reference rows** (V2.19 S1's measure: the to-Monday reference rows priced as an OTHER-frozen Monday rung, `launch-v2` at 27 bps, float model; the 477 points with both entries in the band, 129 of them mixed):

| fill p̄ | V2.19 below pre-S1 | V2.20 below pre-S1 | V2.20 raises V2.19 | × touch rate, reliable refs: pre-S1 / V2.19 / V2.20 (median, p90, below 1) |
|---|---|---|---|---|
| at or below both D\* (the floor) | 0 | 0 | 0 points | 1.31, 2.08, 35 / 1.46, 2.24, 0 / **1.46, 2.24, 0** |
| the anchor D\* (pool at its anchor) | 4 (min ×0.97) | **0** | 102 (median ×1.12, max ×1.98) | 1.33, 2.15, 35 / 1.50, 2.38, 0 / **1.54, 2.57, 0** |
| 0.10 z above the anchor (the band's edge) | 19 (min ×0.84) | **0** | 122 (median ×1.11, max ×1.98) | 1.50, 2.53, 11 / 1.67, 2.73, 0 / **1.71, 2.99, 0** |

At the floor V2.20 equals V2.19 everywhere, so V2.19 S1's effect numbers stand. The launch validation is unchanged: no launch product is OTHER-frozen and Monday-ending.

**F3. The VM replica and an SBF test of the S1 path.** `tests/litesvm` `World::gate` priced the frozen entry only (so a buy on a Monday-ending OTHER rung inside W' would have failed its own claim == quote check), and no SBF test reached S1. `World::gate` now calls `premium_entries` + `premium_entry` as `buy_claim` does (the VM bridge's `world_quote` inherits it), and `tables_v2.rs::s1_premium_is_the_dearer_of_both_entries` buys a Monday-00:00 OTHER rung created 8.5 d before its end: claim == replica quote (premium, loading, D\*, m) at every buy, premium ≥ the pre-S1 and the V2.19 S1 premiums, and the numbers above. CU: `buy_claim`'s own CU on the S1 path is **202,232** against **179,828** on a control rung ending Monday 01:00 at the same τ (no S1): **+22.4K** (transactions 468,084 against 445,210; docs/CU_TABLE.md).

**F4. QA rebuilds the VM bridge.** `scripts/qa.sh` builds `clients/ts/vm-bridge` (`build-vm-bridge.mjs --offline`) before `pnpm -r test`, and sets `AIRBAG_REQUIRE_VM=1`, under which every VM suite (SDK, app, keepers, CLI) fails instead of skipping when the bridge is missing. A plain `pnpm test` still skips them.

**F5. The mirror relay client checks the feed id.** `RelayMirror.accept()` drops a print whose signed message's feed id is not `FEED_IDS[asset]` (as the direct mirror does when it reads a push account), so a buggy or compromised relay cannot book one asset's print as another's.

**F2. D1's cost (docs only).** See the corrected D1 paragraph in V2.19: any Full print in [t_k, t_k + 10] qualifies, about 11 per grid point for a cranker holding 1 s signed prints; σ̂ bias ×0.83–×1.22 (×0.91–×1.09 with the mirror's prints only). Devnet only; the deploy builds use the exact-crossing rule. The 10 s tolerance is kept.

**Builds** (docs/SBF_BUILD.md §3): claims and vault changed (the vault links the edited `airbag_guard::pricing`; no vault source changed); the deploy rungs and the devnet-feature rungs are byte-identical to V2.19's. The IDLs are unchanged.

### V2.12–V2.18: new and changed `validate_tables` rules

| # | Bound | Why |
|---|---|---|
| 3 | `k_bounds_e4`: 8 strictly increasing values, the first > 0, **the last = 65,535** | the sentinel (V2.16) |
| 10 | **27** ≤ `k_margin_lp_bps` ≤ 1,000 | covers the capped 11 s print window at σ 1.5 (V2.13, V2.19 S2) |
| 11 | every `anchor_smile_e4` ≥ 1, and rules 6–7 on the anchor grid | a positive, smooth anchor (V2.12) |
| 12 | `k_nodes_e4` strictly increasing, node j inside k bucket j (`k_bounds[j−1] < node_j ≤ k_bounds[j]`, `k_bounds[−1] = 0`) | nodes stay where the fit put them |
| 13 | `h_nodes_s` strictly increasing, node j inside horizon bucket j | the same, on the horizon |
| 16 | m steps along k ≤ 1.5× | V2.14 |

**Policy (`validate_config`):** `buy_max_staleness_s ≤ 8`, `max_dstar_bps ≤ 5,000` (V2.19 S6). Buys, seeds and re-anchors use a future skew of `min(max_future_skew_s, 2)` and a staleness of `min(buy_max_staleness_s, 8)` (V2.19 S5).

## Generator policy (summary)
`to_tables.py` (constants in `tablespec.py`, fitter in `c8.py`; research/calibration/FORMAT_STUDY.md has the measurements):
- **Statistics.** `onchain_fit.py` re-runs the calibration's estimators (σ̂ = EWMA of 5-minute returns at 168 h, hour-aligned windows in the families `to_monday`, `weekday`, `all`) at the chain's keys: per asset, family, direction, horizon bucket, τ group, k bin and s on a 49-point grid, the pairs the program would have sold. Byte-reproducible (`--check`).
- **Classes.** "other" prices from weekday windows at ≤ 60 h, weekday and all at 60 h–8 d, all beyond; "to-Monday" from to_monday windows at every horizon (`CLASS_FAMILIES`).
- **s** is the cell's point s (ΣD(σ̂·s) = closes: the pool anchor is unbiased). **m** covers every reliable sub-bin and k-bin point (the asset's own rate, else BTC+SOL+ETH pooled), with the thin-cell loading 1.40/1.30 and the GBM floor for up barriers; m ≥ 1.
- **Smoothness** (V2.6 rules 6–7) by construction: the smaller s of a too-steep pair is raised and that cell's m re-derived (one cell in `launch-v2`).
- **Empty cells:** the dearer neighbour, m × 1.25, its s (48, all to-Monday > 8 d). **Asset 3:** the element-wise maximum of assets 0–2.
- **λ** = 0.30, **half-life** 168 h, **horizon bounds** 24 h, 60 h, 8 d, 400 d, **k bounds** 0.5 … 2.0 and the sentinel.
- The generator refuses a table that fails `validate_tables` or prices any validation point below a reliable rate.

## Events
`tables/events.json` lists FOMC 2026-12-09 19:00 UTC and CPI 2026-12-10 13:30 UTC, all three assets. Both were checked against the official calendars on 2026-11-25 (sources in the file); both agencies call their schedules tentative, so re-check before staging a table that carries them. The add-on is e = (1 + λ) × max 2·m·[D(σ_ev) − D(σ)] with σ_ev² = σ²·(1 + (1.7² − 1)·2 h ÷ τ), over the launch claims whose window contains the print: 33 bps (FOMC) and 34 bps (CPI). Weekend windows never contain these weekday prints. The program also locks sales within `event_lock_s` (300 s) of each print.

## Roll-out
The program's table versions are append-only, and every version is format v2:
- **Stage.** `stage_write` × 6 (≤ 620 B each), then `update_tables(N, params_hash)` with N above the active version. It validates the table (V2.6, V2.12–V2.16) and sets an ETA = now + `timelock_s` (now + min(`timelock_s`, 1 h) for the first version, V2.18, V2.19 S3).
- **Activate.** `activate_tables` (anyone) after the ETA (once a version is active: after `staged_at + timelock_s` too).
- **Cancel.** `cancel_tables` (admin) withdraws a staged version before activation.

The keepers, the app and the indexer resolve `Config.active_tables_version` on every read. After an activation the rung factory extends each live rung's lookup table with the new `Tables` account (once per version), the app shows those rungs as "warming up" until the extension is final, and the indexer serves the new version on `/v1/tables` with the old one `superseded`.

**Devnet** (timelock 0, devnet-feature rungs build):
```bash
node cli/dist/main.js devnet bootstrap                       # Tables version 1 = tables/launch-v2.json (--tables suite|FILE)
node cli/dist/main.js devnet tables --dry-run --simulate     # plan a new version (active + 1)
node cli/dist/main.js devnet tables --tables FILE --activate # stage, update_tables, activate_tables
node cli/dist/main.js tables show --tables FILE              # the params hash to check against the account
```

**Mainnet** (72 h timelock; the admin is the Squads vault; the launch runbook is docs/MAINNET.md):
1. Run `airbag tables validate`, and check the `params_hash` in `tables/launch-v2.md` against `airbag tables show`.
2. Propose the 6 `stage_write` chunks (each fits a Squads `vault_transaction_create`, docs/CU_TABLE.md §4) and `update_tables(N, params_hash)` as vault transactions.
3. After execution, verify the `Tables` account at `["tables", N]` (3,292 B): `status` 0 (staged), `activates_at`, and the params bytes hashing to `params_hash`.
4. Call `activate_tables` (anyone; the keepers can crank it): 1 h after staging for the first version (`cancel_tables` can withdraw it in that hour, V2.19 S3), after 72 h for every later one.
5. Before the first sale, `init_vol` / the sampler must have warmed σ̂. A 168 h half-life needs about a week of samples, or an `init_vol` at the current realised σ̂. σ̂ now also sets the k bucket.

Tables are public for the whole timelock (the first version from its staging, before any sale). `cancel_tables` withdraws a mistake.

## Limits
- **Over-pricing that remains.** Median 1.15× the empirical touch rate before λ (p90 1.59) on the launch points; m ≥ 1, the thin-cell loading and (at short horizons) the 27 bps k margin carry most of it. Short rungs pay the margin most: the mainnet canary's 2 h rungs bracket k ± 0.37 (BTC) or ± 0.22 (SOL) at creation (docs/MAINNET.md "Canary").
- **The weekend creation bin (48–52 h, k 1.5–1.75) is thin**, even pooled: BTC's own rate is 4.9 %, the pooled 9.0 %, and the table follows the pooled rate.
- **Near-boundary combinations.** The dearer entry takes m and s from different cells (horizon and k neighbours). Near a boundary this can price above the touch probability; safe, but less sellable.
- **Binance is not Pyth; one two-year, down-drifting sample.** Refit each season (research/calibration/REPORT.md §4).
- **Events are a flat add-on per print**, not a σ multiplier. Correct for the launch grid; a short-dated product spanning a print would need its own e.
