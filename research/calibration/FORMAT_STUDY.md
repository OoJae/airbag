# TablesParams format study: how much does each candidate format over-price?

Status 2026-11-25, **[pre-launch]**. This is a measurement only. No program, SDK or `tables/launch-v1*` file changed. (Format v2 = C8 was adopted and implemented afterwards; the v1 files now live in `research/calibration/archive/launch-v1/`, see "Reproduce".)

> **Decision (2026-11-25).** C8 was adopted with five additions:
> - the class comes from the rung's `end_ts` (to-Monday iff `end_ts rem 604,800 == 345,600`; no stored field);
> - a neighbour-smoothness bound on s in `validate_tables` (k neighbours ≤ 1.25×, horizon neighbours ≤ 2×), which the generator enforces by construction;
> - λ stays 0.30 for launch;
> - m ≥ 1;
> - one 168 h half-life.
>
> The normative spec is docs/TABLES.md "Format v2". The table is `tables/launch-v2.json`, with golden vectors in `tables/launch-v2.golden.json`.
>
> The cell fitter and the validation harness now live in `research/calibration/c8.py`. Both this study and `to_tables.py` use them, and the refactor reproduces every result below exactly.
>
> `launch-v2` adds the smoothness constraint (one cell raised), keeps statistics for k bins 0–12 instead of 1–10, and rounds the statistics in `onchain_fit.json`. Its own figures are therefore slightly different: launch median 1.122 / p90 1.521, sweep 1.125 / 1.575, 0 below reliable (`tables/launch-v2.md`).

**Reproduce:** `python3 -I research/calibration/format_study.py`. It writes `out/format_study.json` (about 5 min; needs the Binance caches in `data/`). Format A needs the v1 tables. Phase 2 (2026-11-25) retired format v1 and removed `tables/launch-v1*`; those files had never been committed, so git history does not have them. They are kept byte-identical and gzipped in `research/calibration/archive/launch-v1/` (`launch-v1.json`, `launch-v1-universal.json`, `launch-v1.validation.json` and the two `.md` files; sha256 of the uncompressed `launch-v1.json` `f288bfca…0b0c`, `launch-v1-universal.json` `754d0a30…9145`, `launch-v1.validation.json` `15221cab…0529`), and `format_study.py` reads A from there. Nothing in the product reads them: there is no v1 decode path.

**Question.** `tables/launch-v1.json` prices most claims about 1.6× their empirical touch rate before λ, about 2× fair after λ. Hit Board buyers will compare that with Polymarket's hit markets. The programs are not deployed, so the `TablesParams` format can still change cheaply. Which format would cut the over-pricing, and by how much?

## 1. Method
- **Tables.** Each candidate's table is built by the generator's own policy (docs/TABLES.md §2.4), generalised to the format's keys:
  - m covers every reliable sub-bin (the asset's own rate, else BTC+SOL+ETH pooled) and every reliable k-bin point, at σ̄ and at σ̂ p10/p50/p90;
  - the thin-cell loading 1.40/1.30 and the GBM up-barrier floor;
  - m ≥ 1, except in E;
  - empty cells take the dearer neighbour × 1.25.
- **Choosing s.** For k- and D*-keyed cells, s is the calibration's **point s** (ΣD(σ̂·s) = closes: the pool anchor is unbiased), and m does the covering.
  - Inside a narrow k bucket, m and s are otherwise degenerate. Minimising the over-charge there produced (m 4.5, s 0.78) next to (m 1.0, s 1.4). The program's independent maximum of m and s at a boundary then multiplies the two: p90 reached 7× on a trial.
  - Format A keeps the s chosen for its distance cells.
- **Statistics.** The same sufficient statistics as `onchain_fit.py` (Binance 2024-11 → 2026-11, σ̂ EWMA 168 h unless stated), keyed additionally by D0 = D*(s = 1).
- **Points.** Exactly the validation's (cli/src/tables/validate.ts):
  - every Recoverable-first rung at creation (σ̂ p10/p50/p90, the rung factory's placement, judged at the bin's mean point);
  - over its sellable life, including the ladders' last 66 h;
  - a sweep of every k bin × τ group of every asset, direction and window family, each once.
- **Pricing.** The driftless-GBM D* and each format's lookup, with the dearer neighbour at every boundary.
- **Ratio** = model (2·D*·m, before λ) ÷ the bin's empirical touch rate.
  - Percentiles are over the sellable points with a **reliable** reference (≥ 30 independent windows, ≥ 10 effective touches and closes).
  - Points below a thin reference are counted separately, and again after λ.
- **The harness reproduces the WASM validation for format A:** all 486 sellable launch-life points match `launch-v1.validation.json` (now in `archive/launch-v1/`), max |Δratio| 0.0014.
- **Dearer entry on a k / D* axis.** The candidates take every bucket the key reaches when the print moves ±10 bps of log-price. That is twice a large 5-second move: σ 0.5/yr gives about 2 bps per 5 s. B8r keeps today's rule, 10 % of the boundary value, to show its cost.

## 2. Results

| Format | Launch rungs: median / p25 / p75 / p90 | Worst margin after λ | Below reliable / thin (after λ) | Sweep: median / p25 / p75 / p90 | Worst after λ | Below reliable / thin (after λ) |
|---|---|---|---|---|---|---|
| **A** launch-v1 (distance, 4 buckets) | 1.59 / 1.39 / 1.80 / 2.32 | +33 % | 0 / 23 (13) | 1.53 / 1.36 / 1.80 / 2.30 | +32 % | 0 / 63 (30) |
| B4 k-keyed, 4 | 1.29 / 1.13 / 1.62 / 2.11 | +30 % | 0 / 10 (0) | 1.31 / 1.14 / 1.64 / 2.14 | +30 % | 0 / 34 (6) |
| B6 k-keyed, 6 | 1.23 / 1.10 / 1.52 / 1.88 | +30 % | 0 / 12 (0) | 1.24 / 1.09 / 1.52 / 1.87 | +30 % | 0 / 41 (4) |
| B8 k-keyed, 8 | 1.17 / 1.08 / 1.39 / 1.72 | +30 % | 0 / 13 (0) | 1.18 / 1.08 / 1.41 / 1.75 | +30 % | 0 / 33 (2) |
| B8r = B8 with today's 10 % margin | 1.25 / 1.09 / 1.72 / 2.24 | +30 % | 0 / 12 (0) | 1.28 / 1.10 / 1.73 / 2.28 | +30 % | 0 / 24 (2) |
| C6 = B6 + class | 1.17 / 1.08 / 1.40 / 1.62 | +30 % | 0 / 12 (0) | 1.17 / 1.07 / 1.41 / 1.68 | +30 % | 0 / 41 (7) |
| **C8 = B8 + class** | **1.13 / 1.05 / 1.29 / 1.54** | +30 % | 0 / 13 (0) | **1.13 / 1.04 / 1.33 / 1.61** | +30 % | 0 / 33 (5) |
| D6 D*(s = 1)-keyed, 6 | 1.45 / 1.27 / 1.74 / 2.33 | +31 % | 0 / 6 (0) | 1.43 / 1.24 / 1.72 / 2.23 | +31 % | 0 / 24 (1) |
| D8 D*(s = 1)-keyed, 8 | 1.34 / 1.17 / 1.58 / 1.98 | +31 % | 0 / 6 (0) | 1.33 / 1.16 / 1.60 / 2.01 | +31 % | 0 / 25 (0) |
| E = C8, m ≥ 1/(1+λ) | 1.13 / 1.05 / 1.29 / 1.54 | +30 % | 0 / 13 (0) | 1.13 / 1.04 / 1.33 / 1.61 | +30 % | 0 / 33 (5) |
| F = C8, σ̂ half-life 24 / 48 / 1080 / 1080 h by horizon | 1.13 / 1.06 / 1.29 / 1.48 | +30 % | 0 / 18 (1) | 1.13 / 1.04 / 1.32 / 1.55 | +30 % | 0 / 39 (6) |

**k buckets** (upper bounds, in σ̂-sigmas):
- B4: 0.75, 1.25, 1.75, ∞;
- B6/C6: 0.5, 0.75, 1.0, 1.5, 2.0, ∞;
- B8/C8: 0.5, 0.75, 1.0, 1.25, 1.5, 1.75, 2.0, ∞.

**D0 buckets:**
- D6: 2, 5, 10, 20, 35, 100 %;
- D8: 2, 3, 5, 7.5, 10, 15, 25, 100 %.

**Class** (C): to-Monday (the rung expires Monday 00:00 UTC) vs other. Other is fitted on weekday windows below 60 h, all + weekday at 60 h–8 d, and all beyond 8 d. In every format the horizon axis is unchanged (24 h, 60 h, 8 d, 400 d; 10 % margin).

**After λ** (× 1.30), the launch medians are: A 2.07× fair, B8 1.52×, C8 **1.46×**.

**Per launch product** (median ratio over the sellable life, reliable references):

| Product | A | C8 |
|---|---|---|
| weekend BTC down | 1.69 | 1.21 |
| weekend SOL down | 1.65 | 1.10 |
| ladder BTC down / endgame | 1.46 / 1.57 | 1.16 / 1.06 |
| ladder BTC up / endgame | 1.60 / 1.52 | 1.32 / 1.08 |
| ladder SOL down / endgame | 1.47 / 1.66 | 1.15 / 1.07 |
| ladder SOL up / endgame | 1.55 / 1.66 | 1.18 / 1.07 |

**At creation** (σ̂ p50), C8 vs A:
- **Ladders:** 0.95–1.24× their (thin) bins, against 1.02–1.64× under A. SOL up k 0.9 sits at 0.95 on a thin bin, 1.24 after λ.
- **SOL weekend k 1.6:** 9.0 % vs empirical 8.4 % (1.08×).
- **BTC weekend k 1.6:** still 9.0 % vs 4.9 %, the same as A. BTC's own creation bin is thin, and both formats follow the pooled BTC+SOL+ETH k-space rate, which is higher.

## 3. Reading the results
- **Where A's over-price comes from.** The distance axis holds every σ̂ regime in one cell. With m ≥ 1 and one s per cell, the dearest k sub-bin sets the price for the rest. Keying by k removes most of that.
  - A is the only format that is fitted by minimising the over-charge rather than at the point s. Its own validation shows 0 reliable-reference shortfalls, so it is safe; it is just expensive.
- **The boundary rule matters.** The k axis must not reuse "10 % of the boundary value". At k = 2 that is ±0.2: far wider than any print choice needs, and it costs 0.08 of median and 0.5 of p90 (B8 vs B8r).
  - At τ = 1 h it is also **too narrow**. With BTC σ̂ 0.42, v̂ = σ̂√τ = 0.0045, so a 10 bps move of the print shifts k by 0.22, more than the 0.1 margin at k = 1.
  - A margin in log-price units (±10 bps) is cheaper at long horizons and safe at short ones.
- **The class axis (C vs B)** removes the to-Monday / weekday compromise in the short buckets: −0.04 median, −0.18 p90 at 8 buckets. It also removes the ladder-endgame table roll or pause (docs/TABLES.md §5): ladders are always "other", weekend cover always "to-Monday".
  - An **event class does not help** the launch grid. The only claims that span a print are 3–5-week ladders, where the ×1.7 σ over 2 h adds 33–34 bps of cover, already charged by the add-on.
- **D\*-keyed buckets are worse than k-keyed** (D8 1.34 vs B8 1.17). D* at s = 1 is Φ(−k ± v/2): the same ordering as k, but with a v-dependent shift. Within a bucket, pairs of different horizons and directions end up at different k, which brings the smile back.
- **E: m < 1 changes nothing that matters here.**
  - Only 8 of 384 C8 cells go below 1, all down barriers at long horizons or SOL to-Monday 60 h–8 d. Their lowest value is 0.908, and the medians are unchanged.
  - With point-s anchoring, the covering constraints bind above 1 almost everywhere.
- **Is m < 1 ever safe?**
  - **Economically:** the vault's expected result per claim is X·[2·max(p̄, D*)·m·(1+λ) − 2p̄] + 2X·P(close) − X·P(touch) (+ e, g).
    - With the pool at fair value (p̄ ≈ D* ≈ P(close)), that is ≥ 0 iff 2·D*·m·(1+λ) ≥ P(touch).
    - That is exactly the validation's after-λ test, so m < 1 is safe wherever the covering holds, and m ≥ 1 is not what makes a table safe.
    - For down barriers the GBM itself gives m < 1 (REVIEW P3: 0.958–0.994). For up barriers the GBM floor keeps m above 1, and the escrow shortfall at an up touch (2Φ(−v/2)·X < X) is a reserve-sizing matter, not an expected-value one.
  - **Mechanically:** `buy_cost` refuses π < amount_in. With p̄ ≥ D*, π − amount_in = X·2p̄·[m(1+λ) − 1] + eX + g. So m < 1/(1+λ) = 0.769 makes every buy revert (`PremiumTooLow`): that is the floor E uses.
  - **What it would cost:**
    - `airbag_math::premium` (`PremiumParams::validate` needs m ∈ [1, 1000]; `path_loading` is unsigned, so the breakdown must fold path loading and margin);
    - a cross-field check m·(1+λ) ≥ 1 in `validate_tables`;
    - the WASM / SDK premium mirrors.

    Given the measured gain (none), **keep m ≥ 1.**
- **F: per-horizon half-lives add little.**
  - The median is unchanged (1.13) and p90 drops 1.54 → 1.48. It adds 5 more thin misses, and one stays below after λ.
  - **On-chain it would need:**
    - `VolState` with one variance accumulator per half-life (+16 B each);
    - `vol_sample` updating all of them: in-order samples measure 66.8–67.8K CU, of which the EWMA update is about 51K. Sharing the log return, each extra accumulator costs about 20–30K CU (≈ 120–130K for three), and the keeper cranks every 60 s per asset;
    - a half-life per accumulator, and an accumulator per horizon bucket, in `TablesParams`;
    - the buy gate reading the bucket's σ̂, with the dearer neighbour at horizon boundaries now also taking the larger σ̂;
    - per-accumulator breakers and re-base rules.

    **Not worth it.**

## 4. The winner: C8 (k-keyed, 8 buckets, to-Monday / other class axis)

### Implementation surface
- **`programs/airbag_rungs/src/state.rs`:**
  - `TablesParams`: `distance_bounds_bps: [u64; ND]` becomes `k_bounds_e4: [u16; NK]` (k × 1e4, NK = 8).
  - `path_mult_e4` / `smile_e4` become `[asset 4][class 2][dir 2][horizon 4][k 8]`.
  - `bucket_margin_bps` stays for the horizon axis; a new `k_margin_lp_bps: u16` (10) covers the k axis.
  - New consts `NK`, `NCLASS`. Adjust:
    - `STAGE_CAPACITY` (now the tables, 2,254 B > ConfigParams 1,237 B) and `Stage::SPACE`;
    - the size asserts (`8 + Tables::INIT_SPACE < 800` must go; Tables stays `Box`ed on the heap);
    - `logic.rs::documented_account_sizes`.
- **`programs/airbag_rungs/src/logic.rs`:**
  - `validate_tables`: increasing `k_bounds_e4`, m ≥ 1e4, s > 0, margins bounded. Optionally a smoothness bound on s between neighbouring k buckets (see below).
  - `table_entry(t, asset, class, direction, tau_s, ln_abs, v_hat)`: the horizon range as now; the k range = the buckets of (ln_abs ∓ margin)/v_hat.
  - New `rung_class(end_ts)` = `end_ts % 604_800 == 345_600` (Monday 00:00 UTC; or the rung's `class` field, set by the factory).
  - `neutral_tables`, and the lookup tests.
  - `update_tables` / `activate_tables` / `stage_write` logic is unchanged (generic over `stage_len`).
- **`crates/airbag_math`:** split the LUT digitals into parts:
  - `log_ratio_and_v(spot, barrier, sigma, tau)`, then `digital_*_lut_from(ln_ratio, v)`. The maths is unchanged; the golden vectors must still pass bit for bit.
- **`crates/airbag_guard/src/pricing.rs`:**
  - new `k_parts(spot, barrier, var_bits, tau) → (ln_abs, v_hat)`;
  - `dstar_from_parts(direction, ln, v_hat · s)`;
  - `distance_bps` kept for events and display.
- **Callers:**
  - `airbag_claims::buy::gates`: k parts, class, `table_entry`, D*;
  - `airbag_vault::liquidity::oracle_anchor_z` (used by `seed_rung` and `reanchor`): the same;
  - `vol_sample` is untouched.
- **WASM** (`crates/airbag_wasm/src/ops.rs`): `gate_dstar` (class in, k out), a new `k_parts` op, `buy_quote` unchanged (it takes m and s).
- **SDK:**
  - Codama regeneration (the `TablesParams` types for rungs, vault and claims);
  - `gate.ts`: `tableEntry(t, asset, class, dir, tauS, lnAbs, vHat)`, `rungClass(endTs)`, `ticketQuote`, `spotForAnchorZ`;
  - `engine.ts` wrappers.
  - The app follows through the SDK. The indexer only decodes.
- **Keepers:** rung-factory `plan.ts` (`seedPlan`, `placeSellable`: placement by k becomes natural) and `factory.ts`.
- **CLI:** `cli/src/tables/` (`NK`/`NCLASS` shapes, `TABLES_PARAMS_LEN` 2,254, the `validate_tables` port, `validate.ts` pricing by k) and `localnet/params.ts::suiteTables`.
- **Generator:**
  - `tablespec.py` (k bounds, class families, the log-price margin);
  - `onchain_fit.py` (the stats are already keyed by k bin; add the class key);
  - `to_tables.py` (cells per asset × class × dir × horizon × k, point s): `format_study.Format` is its core already.
- **Tests:** airbag_rungs unit tests, the LiteSVM suite (`suite_tables`, the lookup and CU suites), the SDK gate tests and the VM bit-exact buy test, the rung-factory plan tests, the CLI and generator tests.

### Costs
- **Size:**
  - Borsh `TablesParams` 686 → **2,254 B**; the `Tables` account 714 → 2,282 B (rent ≈ 0.0168 SOL per version vs 0.0059).
  - Staging: 4 chunks of ≤ 620 B instead of 2, so 4 Squads vault transactions plus `update_tables`.
  - B8 without the class axis: 1,230 B.
- **CU:**
  - **k is effectively free** once the digital is split into parts. D* already computes ln(B/S) and σ√τ, so k = |ln|/(σ̂√τ) costs one fixed-point division (≈ 2.2K CU) and the s multiply one more (≈ 1.4K). Expect +3–5K on `buy_claim` (0.35–0.44M today), `seed_rung` and `reanchor`.
  - Without the refactor (k computed beside an unchanged `dstar`), the second ln and √ add ≈ 15–20K per call.
  - Two extra divisions per boundary check (or two multiplies against bound·v̂) for the log-price margin.
  - Deserialising a 2.3 KB `Tables` account instead of 0.7 KB: a few thousand CU (1,024 u16 instead of 256). A zero-copy account would remove it.
  - `create_rung` does not read the tables (0). `vol_sample` is unchanged.

### New invariants and attack surface
- **σ̂ now moves the bucket as well as D\*.** σ̂ is the in-order, print-bound EWMA (the crossing rule, REVIEW P6), so a cranker chooses neither the print nor the sample. One 60 s sample weighs α = 1 − 2^(−60/604,800) ≈ 6.9·10⁻⁵ at a 168 h half-life: a single 5σ minute raises the variance by about 0.17 %. Nobody can push a rung across a k bucket except the market itself, and then k and D* move consistently.
- **Bucket-edge gaming.** The buyer picks the second (τ) and the print (≤ 5 s old). Then Δk = Δln S/v̂ + k·Δτ/(2τ).
  - The log-price margin (±10 bps, 5× a 1σ 5-second move at σ 0.5) covers the print term at every horizon. The τ term over 5 s is 0.0007·k at τ = 1 h.
  - Today's relative rule would leave short-dated claims gameable (§3).
- **Anchor steps at k boundaries.** `reanchor` and `seed_rung` use the same lookup, so the pool's anchor D* jumps when a rung's k crosses a bucket (as it does today at distance boundaries).
  - With point-s tables the smile is near-monotone: adjacent s differ about 5 %, i.e. ≈ 1 point of D* at k ≈ 1. The 0.10-z pool band absorbs it.
  - A `validate_tables` bound on |Δs| between neighbouring buckets would make that an invariant.
- **Class** comes from `end_ts` (or the factory-set `Rung.class`), fixed at creation. Buyers cannot influence it.
- No change to proofs, settlement, the vault caps or the timelock.

### Recommendation
**Adopt C8 before deployment:**
- k-keyed distance axis, 8 buckets (0.5, 0.75, 1.0, 1.25, 1.5, 1.75, 2.0, ∞);
- a to-Monday / other class axis;
- a dearer-entry margin of ±10 bps of log-price on the k axis (keep 10 % on the horizon axis);
- point-s anchoring;
- m ≥ 1 and one 168 h σ̂ half-life.

**Expected effect:** the launch-rung median falls from 1.59× to 1.13× the empirical touch rate before λ (2.07× → 1.46× fair after λ), and p90 from 2.32× to 1.54×. There are 0 shortfalls against reliable references, and none of the thin ones stays short after λ. The ladder-endgame roll goes away.

**Then decide λ again.** On point k tables the calibration recommends λ 0.25 (REPORT §3.3), which would put the median at about 1.41× fair. The remaining gap to a Polymarket-style price is λ itself plus about 13 % of conservative covering: thin cells (+7.7 %) and the dearest τ group in each horizon bucket.

**Not recommended:** D*-keyed buckets (worse than k), m < 1 (no gain; it needs premium-math changes), and per-horizon half-lives (little gain; sampler cost and complexity).

## 5. Limits
- **Same data as the calibration.** One two-year, down-drifting Binance sample. BTC's weekend creation bin is thin, so both A and C8 price it from the pooled rate (about 1.8× BTC's own).
- **Not re-checked through the program yet.** Ratios are against in-sample bin rates; λ is what absorbs out-of-sample error (calibration REPORT §2.6). The candidate tables were priced with the float model (it reproduces the engine to 4·10⁻⁸ on D*, and A's 486 launch points to 0.0014 in ratio), not by a program build. A C8 implementation would need the WASM validation re-run.
- **Assumptions behind the CU and size estimates.** The CU deltas are from the airbag_math CU proxy (fixed-point multiply ≈ 1.4K, divide ≈ 2.2K) and the measured `buy_claim` / `vol_sample` figures (docs/CU_TABLE.md), not a build. The sizes are computed from the field layout.
- **A pooled-asset variant** (dropping the asset axis to quarter the size) was not measured. It would over-price BTC, whose tails are thinner.
