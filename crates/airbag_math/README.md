# airbag_math

Deterministic fixed-point math for Airbag: normal distribution functions, digital and touch (reflection) pricing, the claim premium, pool helpers, and a **bit-exact replica of the deployed PREDICT pm-AMM's math**.

- `#![no_std]`, `#![forbid(unsafe_code)]`, no floating point in the library. This is enforced three ways: `deny(clippy::float_arithmetic)`, a source scanner in `tests/no_float.rs`, and a build for `wasm32v1-none`, a target with no `std`.
- Every real number is an `I80F48` from `fixed` **=1.28.0**, the crate and version the deployed program uses (`anchor/Cargo.lock` at sparkfun-labs/pm-amm@d5b407b). Token amounts are `u64` base units (USDC and outcome tokens both use 6 decimals). Times are `i64` Unix seconds or durations in seconds.
- `cargo test` passes on the host: 76 tests (4 unit tests and 72 integration tests in 14 suites), also with `--features opcount`. It runs both standalone and as a member of the repository workspace (`cargo test -p airbag_math` from the root; the root `Cargo.lock` pins the same versions). `cargo clippy --all-targets` and `cargo doc` (with `-D warnings`) are clean in both feature modes.
- Two adversarial reviews are in [`REVIEW.md`](REVIEW.md): their fixes, the on-chain fixture at extreme states (`tests/extreme.rs`) and the regression suites (`tests/review.rs`, `tests/review2.rs`). Read the second pass before wiring the premium on-chain: price it with `claim_premium_floored` and the oracle anchor ([finding 11](#findings-for-the-plan)).

**Contents:** [Use](#use) · [API](#api) · [Matching the deployed program](#matching-the-deployed-pm-amm) · [Error bounds](#error-bounds) · [CU notes](#cu-notes) · [Findings for the plan](#findings-for-the-plan) · [Tests and reproduction](#tests-and-reproduction) · [Provenance and licences](#provenance-and-licences) · [Limitations](#limitations)

## Use

```toml
[dependencies]
airbag_math = { workspace = true }   # inside the repository workspace (root Cargo.toml)
# outside it: airbag_math = { path = "<relative path>/crates/airbag_math" }; no default features
```

```rust,ignore
use airbag_math::{pricing, premium, pm_amm::MarketState, I80F48};

// D* for the rung "S_T ≤ B": spot 152.37, barrier 140, σ_eff 62 %, 52 h to expiry
let dstar = pricing::digital_below(I80F48::from_num(152.37), I80F48::from_num(140), I80F48::from_num(0.62), 187_200)?;
let touch = pricing::touch_down(I80F48::from_num(152.37), I80F48::from_num(140), I80F48::from_num(0.62), 187_200)?;

// Price a $100 claim off the live Market account, exact to the base unit at `now`,
// with the loading floored at the oracle anchor D* (REVIEW.md F7)
let market = MarketState::decode(&account_data)?;
let params = premium::PremiumParams::new(m, lambda, event_addon, gas_base_units);
let q = premium::claim_quote_floored(&market, now, 100_000_000, &params, dstar, Some(&guards), user_balance)?;
// send swap(UsdcToYes, amount_in = q.amount_in, min_output = q.tokens); charge q.premium.total
```

## API

Units: prices are any consistent unit. σ is annualised with a 365-day year (`pricing::SECONDS_PER_YEAR = 31_536_000`). `v = σ·√(τ/year)` is the total volatility.

### `elem`, `normal`: elementary and normal functions (I80F48 in and out)

| function | method | domain / errors |
|---|---|---|
| `exp(x)` | `x = k·ln2 + r`, degree-15 Taylor polynomial in I32F96, round to nearest | `x > 54.75` → `Overflow`; returns exactly 0 below −34 |
| `ln(x)` | `m·2^e`, `m ∈ [√2/2, √2)`, atanh series to degree 25 in I32F96 | `x ≤ 0` → `Domain` |
| `sqrt(x)` | `fixed`'s digit-by-digit sqrt, exact and rounded down | `x < 0` → `Domain` |
| `norm_pdf(z)` | `exp(−z²/2)/√(2π)` with `z²` exact | 0 for \|z\| > 9 |
| `norm_cdf(z)` | Hart 1968 #5666 (West 2005) in I32F96 | whole line; exactly symmetric |
| `norm_inv_cdf(p)` | Wichura AS 241 (PPND16) in I32F96 | `0 < p < 1`, i.e. down to 2⁻⁴⁸ (\|z\| ≤ 7.77) |

### `pricing`: driftless-GBM digitals and touches (champion.md §4.2)

`d1 = (ln(S/K) + v²/2)/v`, `d2 = d1 − v`. `ln(S/K)` is taken once, from a ratio formed exactly in I32F96. Everything runs at 96 fractional bits and is rounded once at the end.

| function | value |
|---|---|
| `total_vol(σ, τ)` | `v = σ·√(τ/31,536,000)` |
| `d1_d2(S, K, v)` | `(d1, d2)`, saturated at \|d\| = 10⁶ |
| `digital_below(S, B, σ_eff, τ)` / `_v(S, B, v)` | **D\*** = `P(S_T ≤ B) = Φ(ln(B/S)/v + v/2)`; with `v = 0` it is `1{S ≤ B}` (equality counts as "≤ B") |
| `digital_above(S, H, σ, τ)` / `_v` | `P(S_T ≥ H) = Φ(d2)` (the mirror rung) |
| `touch_down(S, B, σ, τ)` / `_v` | `Φ(−d2) + (S/B)·Φ(−d1) = 2·D_B − Put(B)/B`; 1 if `S ≤ B` |
| `touch_up(S, H, σ, τ)` / `_v` | `Φ(d2) + (S/H)·Φ(d1) = 2·D_H + Call(H)/H`; 1 if `S ≥ H` |
| `put_over_strike_v`, `call_over_strike_v` | `Put(K)/K`, `Call(K)/K` (undiscounted, zero rates) |
| `digital_at_touch_v(v)` | `Φ(v/2) ≥ ½`: what the rung is worth at the moment of a touch |
| `digital_below_lut`, `digital_above_lut`, `touch_down_lut`, `touch_up_lut` | the same formulas with the pm-AMM's LUT Φ: about half the compute. Each Φ term is within 2·10⁻¹¹ for \|d\| < 6 and within Φ(−6) = 9.9·10⁻¹⁰ beyond, because the LUT clamps at ±6. A digital has one term; a touch has two, the second weighted by S/K, so its error is up to (1 + S/K) times that: measured ≤ 9.9·10⁻¹⁰ for D\* and ≤ 2.3·10⁻⁹ for touches ([error bounds](#against-f64-over-the-property-test-ranges)) |
| `market_touch_odds(p_pool, m)` | the ticket's "market odds", `min(1, 2·m·p_pool)` |

### `premium`: the claim premium (PLAN.md, "Airbag spec" → "Price")

`π = X·[2p̄·m·(1+λ) + 2p̄·f + e] + g`, where `X` is the cover in base units and the claim escrows `2X` YES.

- `PremiumParams { path_multiplier m ∈ [1, 1000], margin λ ∈ [0, 100], fee_rate f ∈ [0, 1), event_addon e ∈ [0, 1], gas g }`. `PremiumParams::new` sets the exact fee rate `f = 1/49 = 0.02/0.98` (`PremiumParams::fee_rate_on_net()`, rounded up); `PremiumParams::pm_amm_fee()` is the nominal 2 %, which under-collects (see [findings](#findings-for-the-plan)).
- `claim_premium(X, p̄, &params) -> PremiumBreakdown { pool_cost, path_loading, margin, fee, event, gas, total }`. The total is `ceil(...) + g`; the buyer pays the ceiling. The components are rounded to nearest and are for display.
- `claim_premium_floored(X, p̄, p_floor, &params)` and `claim_quote_floored(&market, now, X, &params, p_floor, guards, max_in)`: the same, with the loading (`m`, `λ`) priced on `max(p̄, p_floor)`. Pass the oracle anchor (the buy gate's D\*) as `p_floor`. `p̄` is the buyer's own fill, which a fee-free self-sandwich lowers inside the stale-pool z-band; the floor keeps the loading at or above `(m(1+λ) − 1)·2X·D*` whatever the pool does ([finding 11](#findings-for-the-plan)). With `p_floor ≤ p̄` both are bit-identical to the unfloored functions, and `reserve_contribution ≥ 0` still holds.
- `claim_quote(&market, now, X, &params, guards, max_in) -> ClaimQuote`. It replays the accrual to `now`, finds the **smallest `UsdcToYes` input yielding ≥ 2X YES** on the bit-exact replica, and computes `p̄ = ⌈swap_in / 2X⌉` (at 2⁻⁴⁸: the curve cost per escrowed YES, so the buyer pays for the whole swap including the dust above 2X they keep) and the premium. It returns `amount_in` (pass it with `min_output = 2X`), `fee_in`, `tokens_out`, the prices before and after, and `reserve_contribution = premium − amount_in`, which is **never negative** with `PremiumParams::new` (`X·2p̄ ≥ swap_in` and `swap_in/49 ≥ fee_in`; `tests/review.rs`, 2,373 quotes on deployed-program states). With `guards` (YES/NO supply and vault) it fails exactly where the program's solvency guard would. Claims of a few hundred base units or less can fail with `InvalidInput` (`p̄ > 1` on some pools, see [findings](#findings-for-the-plan)).

### `pool`: the pm-AMM curve with high-accuracy Φ, Φ⁻¹, φ

With `g(u) = u·Φ(u) + φ(u)`: `x = L(g(u) − u)`, `y = L·g(u)`, `P = Φ((y − x)/L)` and `V = L·φ(u)`.

| function | what |
|---|---|
| `l_eff(L0, τ)`, `reserves_from_price(P, L)`, `price_from_reserves(x, y, L)`, `pool_value(P, L)` | curve identities |
| `spot_price_from_state(&m)` / `spot_price_from_state_lut(&m)` | price from **stored** reserves using `L_eff` at `last_accrual_ts`. No accrual replay is needed. The LUT version is within 1 ulp of the program's own price on all 104 golden states and within 2 ulp on the 216 extreme states, at about 7K CU proxy |
| `rescale_linear(x, y, T, last, now)`, `rescale_market_linear(&m, now)` | `x·√((T−now)/(T−last))` (the PR #7 approach), ≤ 2.4·10⁻⁷ relative on 104 golden states, ≤ 2.1·10⁻⁶ on the 216 extreme states |
| `buy_yes_with_usdc(P, L, q) -> BuyCurve { cost, avg_price, price_after }` | USDC→YES on the continuous curve: `Δu = q/L` **exactly**, `cost = L·(g(u+Δu) − g(u))` |
| `marginal_impact_usdc_to_yes(P, L)` = `φ(u)/L`; `marginal_impact_no_to_yes(P, L)` = `φ(u)/(L(1−P))` | price impact per YES token |
| `manipulation_cost(P, P', L)` | exact `C = L·[g(u') − g(u) − P·(u' − u)] ≥ 0`, the mover's loss when marked back at `P` (fee-free path) |
| `manipulation_cost_quadratic(P, δ, L)` | `L·δ²/(2φ(u))` |
| `reanchor_plan(x, y, L, target) -> ReanchorPlan` | the YES↔NO trade that moves the pool to `target` on the continuous curve, and the edge it earns marked at the target |
| `anchor_price(S, barrier, σ_ewma, smile, τ, below)` | D\* with `σ_eff = σ̂·s` (the re-anchor target) |
| `band_check(pool, anchor, &Band { abs, rel })` | \|pool − anchor\| ≤ abs + rel·anchor; overflow counts as a breach |
| `z_band_check(pool, anchor, max_dz)` | \|Φ⁻¹(pool) − Φ⁻¹(anchor)\| ≤ max_dz. Breaching it costs about `V·Δz²/2` on any rung |
| `gross_for_net(net)` | smallest gross USDC with `A − floor(A·2 %) ≥ net` |

### `vol`: inputs for the anchor and the breakers

- `ewma_variance_update(var, S_prev, S_now, Δt, half_life)`: `var + (1 − 2^(−Δt/h))·(r²·year/Δt − var)` with `r = ln(S_now/S_prev)`. This is a proposed convention, not one PLAN.md fixes. For small `Δt/h` the update is `var + (ln2/h)·(r²·year − var·Δt)`, so over contiguous intervals it tracks realised quadratic variation, and choosing *when* to sample cannot bias it (Wald). Choosing *which past print* to post can: the sample times must be deterministic, e.g. the crossing rule at a fixed grid ([finding 12](#findings-for-the-plan)).
- `log_return_sigmas(S_prev, S_now, Δt, σ)`: `|r|/(σ√(Δt/year))`, for the "|5-min return| > 4σ" breaker.
- `sigma_eff(var, smile)`: `√var·s`.

### `pm_amm`: the bit-exact replica

| item | upstream |
|---|---|
| `MarketState`, `LpPosition` (`decode` checks length and discriminator; offsets in `market_offsets`, `lp_offsets`), `Direction` (Borsh tags 0–5) | `state.rs`, IDL |
| `exp_fixed`, `sqrt_fixed`, `ln_fixed`, `erf_fixed` (A&S 7.1.26), `phi_fixed`, `capital_phi_fixed`, `capital_phi_inv_fixed` (Acklam + 2 Newton steps), `phi_lut`, `cdf_lut`, `l_effective`, `reserves_from_price`, `price_from_reserves`, `pool_value`, `suggest_l_zero_for_max_reserve`, `compute_swap_output` | `pm_math.rs`, `lut.rs` |
| `accrue`, `deposit`, `swap` (fees, floors, the `InsufficientVault` solvency guard via `Guards`), `withdraw` (`shares_to_burn` as raw I80F48 bits), `claim_lp_residuals`, `resolve`, `claim_winnings_payout`, `fee_of`, `solvency` | the handlers in `instructions/*.rs` |
| `quote::fresh`, `quote_swap`, `spot_price_lut`, `quote_exact_out` (smallest exact-in amount for a target output), `reanchor_exact` (the largest YES↔NO trade that does not cross a target price) | built on the above |

Handlers are transactional: on error the state is unchanged, matching an on-chain revert. Errors are `PmAmmError` with the program's codes (`code()` gives 6000 + index).

### `sf64`, `opcount`

`sf64::Sf64` is IEEE-754 binary64 on `u64` bit patterns (`add`, `sub`, `mul`, comparisons, `clamp`, `max(·, 0)`, `as usize`, and `fixed`'s two f64 conversions). `opcount` holds operation counters and the CU proxy (feature `opcount`, host only).

## Matching the deployed pm-AMM

Target: program `GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y`, ELF sha256 `cd12a8a7ec8a5b4e4654a17464b730086a31c864d5901ae5be43d63bb0b3a457` (mainnet ProgramData, deploy slot 457,158,853). The source is sparkfun-labs/pm-amm@`d5b407b6dbb83272e7dcd5b767270d5fd64786f1`, whose `anchor/programs` is identical to the deployed commit `e15f0f3`. Provenance is in `spikes/pm-amm/INTERFACE.md` §1.

Re-checked on 2026-11-20 with `getAccountInfo` on ProgramData `4wBVEijk6s6F9NuYmTRxbMWPfAaFXRsNq54haAf88piF` (public mainnet RPC, context slot 471,644,101). It still reports deploy slot 457,158,853 and upgrade authority `2TBg1fasPKnBczbtJpvD6LmEUxNnCoigTDQHB3VnUpv7`, so the replica and both fixtures describe the live program. `tests/data/pm_amm_golden.json` is still byte-identical to `spikes/pm-amm/golden.json`.

How the replica is built:
1. **`pm_math.rs` and `accrual.rs` are vendored.** I diffed both against the upstream files at the commit above (`gh api …/contents/…?ref=d5b407b`); the differences are imports, headers and removed test modules. Here they are copied with scripted edits, listed in each file header: `use fixed::types::I80F48` becomes `use crate::fx::Fx as I80F48` (the same type unless `opcount` is on), anchor imports become a local error type, and `mul_q48` bumps a counter. The arithmetic and its order are untouched.
2. **The handlers (`ix.rs`)** follow `swap.rs`, `deposit_liquidity.rs`, `withdraw_liquidity.rs`, `claim_lp_residuals.rs` and the `state.rs` helpers line by line. I read them at the same commit, including the check order and the solvency guard.
3. **The LUT runs in `f64` upstream.** `pm_amm/lut.rs` performs the same binary64 operations in the same order with `sf64` (integer, round-to-nearest-even, subnormals handled). The tables are stored as bit patterns generated by `scripts/gen_lut_tables.py`. One subtlety: `LUT_INV_STEP` is `0x4065555555555557`, 2 ulps above 512/3, and the replica keeps it.

Evidence (all in `cargo test`):

| check | result |
|---|---|
| `tests/golden.rs`: 109 golden vectors recorded from the deployed bytecode in LiteSVM 0.16.0, covering init and first deposit, a follow-up deposit, all 6 swap directions, the authority swap, accrue, synthetic mint, redeem, partial and full withdraw, residual claims, resolve, claim_winnings, and 90 simulated quotes at 3 clocks including pending-accrual replays. Every Market and LP field and every token delta is compared | **109/109 bit-exact** |
| first-deposit gap experiment (20 markets × 3 probes × 3 swaps): ok or `InsufficientVault` observed on-chain, plus the guard margin | **180/180** outcomes and margins |
| depth-table buys simulated on-chain (7 seed prices × 4 sizes) | **28/28** outputs |
| stale-quote demo: exact fresh quote vs on-chain simulated receipt | **3/3** |
| the spike's seed-sizing table (USDC to buy 2X YES at T+60 s) reproduced by `quote_exact_out` | **90/90** amounts |
| `tests/lut.rs`: integer LUT vs the upstream f64 code (`tests/reference/upstream_lut.rs`): all 4,098 table entries, every grid node ±2 ulps, 3M random inputs | all bit-exact |
| `tests/sf64.rs`: soft-float vs host IEEE hardware on 4M operand pairs (random bits, cancellation, subnormal/overflow, exact ties) plus 20K proptest cases; conversions vs `fixed` itself on 2M values | all bit-exact; a mutation (ties away from zero) is caught by 3 tests |
| `tests/extreme.rs` (review fixture `pm_amm_extreme.json`, recorded on the deployed ELF in LiteSVM): seed prices 1 %–99 %, deposits from the 1,000-base-unit minimum to 10 M USDC, durations 330 s / 52 h / 365 d, clocks at the deposit second, +1 s (pending accrual) and 1 s before expiry, all 6 directions × 1 / 50 / 10⁶ / 10¹² base units | **5,184/5,184** (2,904 swaps, 2,167 program errors with the same code, 113 token-balance failures reached with the math passing) |

Since every operation is integer arithmetic, results do not depend on the platform. The deployed program's own `f64` LUT agrees with host IEEE on all of the above, so there is no residual to bound for swap quotes: they are exact to the base unit.

## Error bounds

One ulp is 2⁻⁴⁸ ≈ 3.55·10⁻¹⁵. Exact errors were measured against 80-digit `decimal` references at exact I80F48 inputs (`scripts/gen_reference.py` → `tests/data/hp_reference.json`, `tests/accuracy.rs`, 3,249 points). The fixture was cross-checked against scipy `ndtr`/`ndtri` and the platform `erfc` (agreement 1·10⁻¹⁴ relative in the far tail, 3.9·10⁻¹⁶ for Φ⁻¹).

| function | points | max error (ulp) | max abs error | asserted bound |
|---|---|---|---|---|
| `exp` (x ≤ 0) | 162 | 0.498 | 1.77e-15 | 0.5 ulp + 2⁻⁶²·eˣ |
| `exp` (x > 0) | 245 | — | rel 1.48e-15 | 0.5 ulp + 2⁻⁶²·eˣ |
| `ln` | 407 | 0.500 | 1.77e-15 | 0.5 ulp |
| `sqrt` | 407 | 1.000 (always rounded down) | 3.55e-15 | (−1, 0] ulp |
| `norm_pdf` | 456 | 0.499 | 1.77e-15 | 0.5 ulp |
| `norm_cdf` | 456 | 0.496 | 1.76e-15 | 0.6 ulp |
| `norm_inv_cdf` | 357 | 0.538 | 1.91e-15 | 1 ulp |
| `digital_below` (D\*) | 253 | 0.501 | 1.78e-15 | 1 ulp |
| `touch_down` | 253 | 0.510 | 1.81e-15 | 1.5 ulp |
| `touch_up` | 253 | 0.510 | 1.81e-15 | 1.5 ulp |

Every function except `sqrt` (exact, rounded down by design) is correctly rounded or within 0.04 ulp of it. Relative error near 0 is bounded by the fixed-point resolution: a result of size r carries up to 0.5 ulp/r relative error, so Φ(−8) = 6.2·10⁻¹⁶ correctly rounds to 0. For the products Airbag sells (1 % ≤ D\* ≤ 35 %) the relative error is below 2·10⁻¹³.

Property tests (`tests/props.rs`, `tests/vol.rs`, proptest, 4,000 cases each by default, also run at 100,000 with `AIRBAG_PROPTEST_CASES=100000`) cover these ranges against f64 references:
- exp on [−34, 54.75]; ln and sqrt over (0, 2⁷⁸); Φ and φ on [−40, 40]; Φ⁻¹ on [2⁻⁴⁸, 1 − 2⁻⁴⁸].
- D\* and touches for barriers 0.05–60 % away, σ 5–300 %, τ 60 s–1 y, spots 3.2–98,000.
- Exact symmetry Φ(−z) = 1 − Φ(z); monotonicity; the Φ⁻¹ round trip.
- The reflection identities in fixed point, within 4 ulps.
- Pool identities, `Δu = q/L`, manipulation cost = mover's loss on both the USDC and the NO→YES path, the z-band cost ≈ V·Δz²/2, and the re-anchor plan landing on target.
- The premium formula and the EWMA.
- **No panics:** every public function outside the replica returns `Ok` or `Err` on arbitrary I80F48 bit patterns, times and amounts. With debug overflow checks on, 200,000 cases were run (`no_panics_on_arbitrary_inputs`).

### Against f64 over the property-test ranges

`tests/f64_sweep.rs` measures every public real-valued function against its f64 reference over the same ranges as the property tests, on a fixed deterministic sample (xoshiro256\*\*). Each row asserts the bound in the last column. The figures below are from the long run (`AIRBAG_SWEEP_POINTS=400000`); the default run (10K–50K points per row) stays within the same bounds.

How to read it:
- **Absolute error** is taken where \|ref\| ≤ 8. There f64 resolves 2⁻⁵⁰ or finer, so the column measures this crate, not the reference.
- **Relative error** is taken where \|ref\| ≥ 10⁻², which covers the 1–35 % sales range and every large output. Below 10⁻², fixed point has absolute rather than relative resolution: the relative error is at most the absolute error divided by \|ref\|, e.g. ≤ 1.8·10⁻⁹ at 10⁻⁶.
- These figures bound \|ours − f64\|, which includes the reference's own error. That is why `d1_d2` (f64's `ln(S/B)` rounding amplified by 1/v at small v) and the touches read higher here than in the exact table above. The exact error is the 80-digit table.
- Pool rows are divided by L: reserves, value and costs are all proportional to it.
- Two bounds are analytic rather than observed. The LUT variants clamp Φ at \|d\| = 6, so their error is up to Φ(−6)·(1 + S/K). `rescale_linear` rounds its factor `k = √((T−now)/(T−last))` to 2⁻⁴⁸, so its absolute error is up to x·2⁻⁴⁹ + 1 ulp: under 0.002 base units at x = 10¹² base units.

| function | range | points | max abs error (\|ref\| ≤ 8) | in ulp (2⁻⁴⁸) | max rel error (\|ref\| ≥ 10⁻²) | asserted abs / rel |
|---|---|---|---|---|---|---|
| `exp` | x ∈ [−34, 54.75] | 400000 | 1.78e-15 | 0.50 | 1.74e-13 | 1 ulp / 4e-13 |
| `ln` | x ∈ (0, 2⁷⁸) | 400000 | 1.78e-15 | 0.50 | 1.54e-13 | 1 ulp / 4e-13 |
| `sqrt` | x ∈ [0, 2⁷⁸) | 400000 | 3.55e-15 | 1.00 | 3.48e-13 | 1.5 ulp / 8e-13 |
| `norm_pdf` | z ∈ [−40, 40] (half in [−9, 9]) | 400000 | 1.83e-15 | 0.52 | 1.77e-13 | 1 ulp / 4e-13 |
| `norm_cdf` | z ∈ [−40, 40] (half in [−9, 9]) | 400000 | 1.83e-15 | 0.52 | 1.78e-13 | 1 ulp / 4e-13 |
| `norm_inv_cdf` | p ∈ [2⁻⁴⁸, 1 − 2⁻⁴⁸], log-spread, both tails | 400000 | 3.55e-15 | 1.00 | 1.72e-13 | 1.5 ulp / 4e-13 |
| `total_vol` | barrier 0.05–60 % away, σ 5–300 %, τ 60 s–1 y | 400000 | 2.00e-15 | 0.56 | 1.70e-13 | 1 ulp / 4e-13 |
| `d1_d2 (d1)` | barrier 0.05–60 % away, σ 5–300 %, τ 60 s–1 y | 400000 | 1.60e-14 | 4.50 | 1.24e-13 | 8 ulp / 1e-12 |
| `d1_d2 (d2)` | barrier 0.05–60 % away, σ 5–300 %, τ 60 s–1 y | 400000 | 1.60e-14 | 4.50 | 2.98e-13 | 8 ulp / 1e-12 |
| `digital_below (D*)` | barrier 0.05–60 % away, σ 5–300 %, τ 60 s–1 y | 400000 | 4.11e-15 | 1.16 | 1.74e-13 | 2 ulp / 4e-13 |
| `digital_above` | barrier 0.05–60 % away, σ 5–300 %, τ 60 s–1 y | 400000 | 3.44e-15 | 0.97 | 1.78e-13 | 2 ulp / 4e-13 |
| `touch_down` | barrier 0.05–60 % away, σ 5–300 %, τ 60 s–1 y | 400000 | 7.99e-15 | 2.25 | 1.79e-13 | 4 ulp / 4e-13 |
| `touch_up` | barrier 0.05–60 % away, σ 5–300 %, τ 60 s–1 y | 400000 | 5.11e-15 | 1.44 | 1.79e-13 | 4 ulp / 4e-13 |
| `put_over_strike_v` | barrier 0.05–60 % away, σ 5–300 %, τ 60 s–1 y | 400000 | 2.00e-15 | 0.56 | 1.83e-13 | 1 ulp / 4e-13 |
| `call_over_strike_v` | barrier 0.05–60 % away, σ 5–300 %, τ 60 s–1 y | 400000 | 2.00e-15 | 0.56 | 1.76e-13 | 1 ulp / 4e-13 |
| `digital_below_lut` | barrier 0.05–60 % away, σ 5–300 %, τ 60 s–1 y | 400000 | 9.86e-10 | 277540.93 | 4.55e-11 | 1.05e-9 / 1e-10 |
| `touch_down_lut` | barrier 0.05–60 % away, σ 5–300 %, τ 60 s–1 y | 400000 | 2.24e-9 | 629519.43 | 1.11e-10 | 3.50e-9 / 3e-10 |
| `touch_up_lut` | barrier 0.05–60 % away, σ 5–300 %, τ 60 s–1 y | 400000 | 1.56e-9 | 438895.99 | 7.84e-11 | 2.10e-9 / 3e-10 |
| `reserves_from_price (x / L)` | P ∈ [2⁻²⁰, 1 − 2⁻²⁰], L = 1.37·10³…10¹¹ | 400000 | 2.66e-15 | 0.75 | 1.78e-13 | 1.5 ulp / 5e-13 |
| `reserves_from_price (y / L)` | P ∈ [2⁻²⁰, 1 − 2⁻²⁰], L = 1.37·10³…10¹¹ | 400000 | 2.66e-15 | 0.75 | 1.75e-13 | 1.5 ulp / 5e-13 |
| `price_from_reserves` | P ∈ [2⁻²⁰, 1 − 2⁻²⁰], L = 1.37·10³…10¹¹ | 400000 | 3.22e-15 | 0.91 | 1.53e-14 | 1.5 ulp / 1e-13 |
| `pool_value (V / L)` | P ∈ [2⁻²⁰, 1 − 2⁻²⁰], L = 1.37·10³…10¹¹ | 400000 | 1.89e-15 | 0.53 | 1.74e-13 | 1 ulp / 4e-13 |
| `buy_yes_with_usdc (cost / L)` | same, q/L ∈ [10⁻⁴, 0.5] | 400000 | 5.83e-15 | 1.64 | 4.39e-13 | 3 ulp / 1e-12 |
| `manipulation_cost (C / L)` | same, any P → P′ in range | 400000 | 3.11e-15 | 0.88 | 1.99e-13 | 2 ulp / 5e-13 |
| `l_eff` | L₀ ∈ [1, 10⁹], τ ∈ [1 s, 1 y] | 400000 | 0.00e0 | 0.00 | 2.44e-16 | 1 ulp / 1e-15 |
| `rescale_linear` | x ∈ [10³, 10¹²], T − last ∈ [400 s, 10⁷ s] | 800000 | 4.56e-12 | 1284.75 | 6.80e-13 | 5.00e-11 / 6e-12 |
| `ewma_variance_update` | var 0–4, S 1–2·10⁵, \|r\| ≤ 0.2, Δt ≤ 1 h, h 1 min–1 wk | 400000 | 5.33e-15 | 1.50 | 1.70e-13 | 3 ulp / 5e-13 |
| `log_return_sigmas` | S 1–2·10⁵, \|r\| ≤ 0.3, Δt ≤ 1 d, σ 5–300 % | 400000 | 3.55e-15 | 1.00 | 1.66e-13 | 2 ulp / 5e-13 |
| `sigma_eff` | var 0–9, s 0.5–3 | 400000 | 1.42e-14 | 4.00 | 4.93e-13 | 5 ulp / 1e-12 |

### Reflection prices against Monte Carlo

`tests/montecarlo.rs`: driftless GBM in log space with an exact Brownian-bridge crossing test between steps, so there is no discretisation bias; 320,000 paths per case. It covers the three values champion.md states (SOL σ 70 %: 24 h −8 % = 2.38 %, 7 d −15 % = 10.15 %, 1 h −0.6 % = 42.2 %), a 52 h weekend rung and two up barriers. For each it checks the touch, the digital, Put/B or Call/H, the identity `touch = 2D ∓ …` estimated path by path, and `D_B = Φ(v/2)` at the touch. All 27 checks fall within 4.5 standard errors; the largest |z| is 1.74.

## CU notes

`cargo build-sbf` was not available, so the CU figures below are a **proxy**, calibrated on real bytecode:

1. With `--features opcount`, every fixed-point mul, div and add, raw 128-bit mul, sqrt and soft-float op is counted by thread-local counters. The default build is unaffected.
2. `examples/opcount.rs calib` replays the 106 instructions in the golden file with counting on. `scripts/fit_cu.py` then fits `CU = intercept[instruction class] + Σ w·count` by non-negative least squares against the **CU the deployed program consumed** for each one. The fit has R² = 1.0000, a median residual of 0.15 % and a maximum of 2.72 %.
3. Fitted weights: **fixed-point multiply ≈ 1,387 CU, divide ≈ 2,172 CU, soft-float op ≈ 135 CU.** Adds and raw 128-bit multiplies came out at 0 in the fit: they are small next to multiplies and divides, and collinear with them in this data. `sqrt` (from `fixed`) and raw 128-bit division never occur in the pm-AMM, so they are **not calibrated** and count 0 in the proxy; the table lists them separately. The intercepts (Anchor, CPIs and logs, 0–25K per instruction class) are not part of the proxy.

Per function, from `cargo run --release --features opcount --example opcount`. Every public function outside the replica has a row; the replica rows cover the instructions Airbag calls:

| function | input | fx mul | fx div | sqrt | soft-f64 ops | total ops | CU proxy |
|---|---|---|---|---|---|---|---|
| `exp` | x = −2.5 | 17 | 0 | 0 | 0 | 33 | 23,579 |
| `ln` | x = 1.7 | 15 | 1 | 0 | 0 | 32 | 22,977 |
| `sqrt` | x = 2 | 0 | 0 | 1 | 0 | 1 | not calibrated (see above) |
| `norm_pdf` | z = −1.3 | 20 | 0 | 0 | 0 | 38 | 27,740 |
| `norm_cdf` | z = −1.3 | 33 | 1 | 0 | 0 | 65 | 47,943 |
| `norm_inv_cdf` | p = 0.3 / 0.01 | 16 | 1 | 0 | 0 | 34 | 24,364 |
| `total_vol` | | 1 | 1 | 1 | 0 | 3 | 3,559 |
| `d1_d2` | | 17 | 3 | 0 | 0 | 39 | 30,095 |
| `digital_below` (D\*) | S 152.37, B 140, σ 0.62, 52 h | 51 | 5 | 1 | 0 | 108 | 81,597 |
| `touch_down` / `touch_up` | same / H 165 | 85 | 6 | 1 | 0 | 176 / 174 | 130,927 |
| `digital_below_lut` | same | 18 | 4 | 1 | 27 | 70 | 37,299 |
| `touch_down_lut` | same | 19 | 4 | 1 | 54 | 100 | 42,331 |
| `touch_up_lut` | H 165 | 19 | 4 | 1 | 54 | 98 | 42,331 |
| `digital_above` / `digital_above_lut` | H 165 | 51 / 18 | 5 / 4 | 1 | 0 / 27 | 107 / 69 | 81,597 / 37,299 |
| `put_over_strike_v` / `call_over_strike_v` | v given | 84 | 5 | 0 | 0 | 173 / 171 | 127,368 |
| `digital_at_touch_v` | v given | 34 | 1 | 0 | 0 | 67 | 49,330 |
| `market_touch_odds` | p 0.06, m 1.25 | 2 | 0 | 0 | 0 | 2 | 2,774 |
| `claim_premium` | X = 100 USDC | 6 | 0 | 0 | 0 | 16 | 8,322 |
| `claim_premium_floored` | X = 100 USDC, floor binding | 8 | 0 | 0 | 0 | 18 | 11,096 |
| `pool::reserves_from_price` | | 72 | 2 | 0 | 0 | 142 | 104,208 |
| `pool::price_from_reserves` | | 33 | 2 | 0 | 0 | 67 | 50,115 |
| `pool::pool_value` | | 37 | 1 | 0 | 0 | 73 | 53,491 |
| `pool::buy_yes_with_usdc` | | 158 | 6 | 0 | 0 | 316 | 232,178 |
| `pool::l_eff` | τ 52 h | 1 | 0 | 1 | 0 | 2 | 1,387 |
| `pool::marginal_impact_usdc_to_yes` / `_no_to_yes` | P 0.1 | 36 / 37 | 2 | 0 | 0 | 73 / 75 | 54,276 / 55,663 |
| `pool::manipulation_cost_quadratic` | P 0.1, δ 0.02 | 39 | 2 | 0 | 0 | 76 | 58,437 |
| `pool::manipulation_cost` | | 142 | 4 | 0 | 0 | 283 | 205,642 |
| `pool::reanchor_plan` | | 215 | 6 | 0 | 0 | 426 | 311,237 |
| `pool::spot_price_from_state` | stored state | 34 | 2 | 1 | 0 | 69 | 51,502 |
| `pool::spot_price_from_state_lut` | stored state | 1 | 1 | 1 | 27 | 31 | **7,204** |
| `pool::rescale_market_linear` | | 2 | 1 | 1 | 0 | 4 | 4,946 |
| `pool::band_check` | | 1 | 0 | 0 | 0 | 3 | 1,387 |
| `pool::z_band_check` | | 32 | 2 | 0 | 0 | 69 | 48,728 |
| `pool::anchor_price` | D\* with smile 1.15 | 52 | 5 | 1 | 0 | 109 | 82,984 |
| `pool::gross_for_net` | net 100 USDC | 0 | 0 | 0 | 0 | 0 | integer only, a few u64 ops (not in the proxy) |
| `vol::ewma_variance_update` | | 51 | 4 | 0 | 0 | 108 | 79,425 |
| `vol::log_return_sigmas` | | 31 | 4 | 1 | 0 | 70 | 51,685 |
| `vol::sigma_eff` | var 0.49, s 1.15 | 1 | 0 | 1 | 0 | 2 | 1,387 |
| `pm_amm::cdf_lut` | | 0 | 0 | 0 | 27 | 27 | 3,645 |
| `pm_amm::capital_phi_inv_fixed` | | 46 | 13 | 0 | 0 | 111 | 92,038 |
| `pm_amm::accrue` | 30 s pending | 135 | 139 | 0 | 0 | 539 | 489,153 (the program measured 321–563K per accrual, INTERFACE.md §10) |
| `pm_amm::swap` UsdcToYes | accrual pending | 139 | 176 | 0 | 698 | 1,442 | 669,295; + 11.7K intercept = 681K vs 670,437 measured (+1.6 %) |
| `pm_amm::swap` UsdcToYes / NoToYes | fresh state | 4 | 37 | 0 | 698 | 903 | 180,142; + 11.7K intercept = 192K vs 188–192K measured |
| `pm_amm::swap` YesToUsdc | fresh state | 1 | 28 | 0 | 86 | 157 | 73,813 before the intercept (the program measured ≈ 98K for USDC-out swaps, INTERFACE.md §10) |
| `quote::spot_price_lut` | fresh state | 1 | 27 | 0 | 27 | 82 | 63,676 |
| `premium::claim_quote` (`quote_exact_out` + premium) | X = 100 USDC (200 YES) | 207 | 1,878 | 0 | 34,927 | 45,249 | ≈ 9.1M (off-chain only) |
| `premium::claim_quote_floored` | X = 100 USDC, floor 0.5 | 209 | 1,878 | 0 | 34,927 | 45,251 | ≈ 9.1M (off-chain only) |
| `quote::reanchor_exact` | | 193 | 1,803 | 0 | 33,531 | 43,378 | ≈ 8.7M (off-chain only) |
| `pm_amm::deposit` | first, 1,000 USDC at 10 % | 215 | 194 | 0 | 0 | 807 | 719,573; + 11.7K intercept = 731,227 vs 731,300 measured |

What this means for the programs:
- `fixed`'s 256-bit-intermediate multiply and divide dominate everything. A high-accuracy D\* is about 80K CU and a touch about 130K.
- For bands and breakers, `digital_below_lut` (about 37K) plus `spot_price_from_state_lut` (about 7K plus one `sqrt`) gives a band check near 45–50K CU. D\* is then within 2·10⁻¹¹ (9.9·10⁻¹⁰ once \|d\| ≥ 6, where the LUT clamps), and the pool price matches the program's own to 1 ulp.
- The exact quotes (`quote_exact_out`, `claim_quote`, `reanchor_exact`) replay the program's solver about 50 times and belong off-chain: in keepers, the app and the indexer.
- The soft-float weight is the pm-AMM's compiler-builtins soft-float. This crate's `sf64` has not been measured on SBF.

## Findings for the plan

Each finding gives its evidence in this crate.

1. **The manipulation-cost formula in PLAN.md/champion.md is wrong by a factor (1 − P).**
   - The exact cost of moving the pool from P to P' and being marked back at P is `C = L·[g(u') − g(u) − P·(u' − u)]`, which is about `L·δ²/(2φ(u))`. It is the same on the USDC path and on the fee-free NO→YES path (`props.rs`: `buy_curve_and_manipulation_cost`, `manipulation_cost_is_the_same_on_the_fee_free_no_to_yes_path`).
   - The spec's `L_eff(1−P)δ²/(2φ(u))` understates it by 5 % at P = 5 % and by 35 % at P = 35 %.
   - Useful corollary: `C ≈ V·Δz²/2` in Gaussian-score units, with V the pool value. A z-band of width Δz therefore costs the same fraction of pool value to breach on every rung (`z_band_cost_is_pool_value_times_dz_squared_over_two`). That fraction is small: Δz = 0.1 costs 0.5 % of V. Bands protect only together with the Pyth anchor.
2. **Price impact on buy_claim's path is `φ(z)/L_eff`, not `φ(u)/(L_eff(1−P))`.**
   - The program's USDC→YES output equals ⌊Δ(y − x)⌋ = ⌊L_eff·Δz⌋ exactly on all golden UsdcToYes swaps (`claims.rs`: `usdc_to_yes_output_is_the_change_in_y_minus_x`).
   - The spec's formula is the NO→YES path. It overstates buy impact by 1/(1−P), so the "pool value ≈ 10× largest cover" rule of thumb is slightly conservative.
3. **The premium's `2p̄·f` term under-collects the real pm-AMM fee.**
   - The program charges `floor(2 % × gross)`. On the curve amount `2X·p̄` that is up to `f/(1−f) = 1/49 ≈ 2.0408 %`.
   - With m = 1, λ = e = g = 0 and the nominal 2 %, the reserve contribution is negative on 1,263 of the ≥ 1-USDC quotes over the golden and extreme states (`review.rs`: `claim_quote_premium_always_covers_the_swap`).
   - Fixed in the crate: `PremiumParams::new` uses 1/49 rounded up. The spec should write `f = 1/49`, or replace `X·2p̄·f` with the quote's exact `fee_in`.
4. **p̄ and amount_in come from the exact replica at the execution clock.**
   - `claim_quote` returns the smallest input that buys ≥ 2X YES (minimality is tested on the golden state and on 2,934 extreme-state quotes; the spike's 90 seed-sizing amounts are reproduced).
   - The dust `tokens_out − 2X` stays with the buyer, so the buyer pays for it: `p̄ = ⌈swap_in / 2X⌉`, which makes `reserve_contribution ≥ 0` by construction. On-chain, `buy_claim` should take `swap_in` from balance deltas and charge `p̄ = swap_in / 2X` rounded up (not `swap_in / tokens_out`, which under-charges by the dust: −1 to −5 base units per claim before the fix).
   - A quote made at second t is stale at t + 1 (a new accrual), so slippage bands still apply.
5. **On-chain compute.**
   - Fixed-point mul and div cost about 1.4K and 2.2K CU on SBF (fitted on the deployed program).
   - Budget about 45–50K CU for a band check using the LUT variants and `spot_price_from_state_lut`, and about 80K for a high-accuracy D\*. Never replay the accrual on-chain (321–563K).
   - The program's own `sqrt_fixed` (a Newton loop with up to 20 divisions) makes even a "read the price" through its functions cost about 64K. `spot_price_from_state_lut` does the same in about 7K plus one exact `sqrt`.
6. **The cheap approximations are validated on real states.**
   - Over 104 golden states: the price from stored reserves with `L_eff(last_accrual_ts)` needs no rescale (≤ 1.5·10⁻¹² vs exact); the LUT version matches the program's price to 1 ulp; the linear reserve rescale (PR #7) is within 2.4·10⁻⁷ relative (`claims.rs`: `cheap_price_and_rescale_track_the_exact_replay`).
   - Over the 216 extreme states the bounds widen to 1.7·10⁻¹², 2 ulp and 2.0·10⁻⁶ (`review.rs`: `cheap_price_readers_hold_on_extreme_states`).
7. **Conventions to fix in the spec.**
   - The champion's checked touch values hold only with a 365-day year (31,536,000 s); pin it in the Tables account.
   - The EWMA sampler needs a declared formula and half-life (`vol::ewma_variance_update` is a proposal).
   - Band semantics need a choice: price-space `abs + rel·anchor`, or z-space (recommended, per finding 1).
8. **Architecture.**
   - PLAN puts "fixed-point Φ/Φ⁻¹ and pm-AMM quote rescaling" in `airbag_guard`. They now live here, and `airbag_guard` (and the keepers through the same crate, compiled for the host) can depend on `airbag_math`.
   - The replica is the off-chain quote engine the spike recommended. Same source, same results, no f64 anywhere.
9. **A pm-AMM behaviour that matters for deep pools** (REVIEW.md P1).
   - A pm-AMM behaviour that matters for deep pools has been reported privately to the pm-AMM maintainers. Details are withheld until they have responded. Airbag caps each rung's seed at $5K as a mitigation.
   - Use `pm_amm::quote` for amounts; the continuous-curve `pool::*` helpers are approximations.
10. **Up barriers do not mirror down barriers.** At an up touch the mirror rung "S_T ≥ H" is worth `Φ(−v/2) < ½`, so the 2X escrow is worth 0.92–0.99·X, not ≥ X. Under GBM the implied multiplier is `m_up = touch/(2·D_H)` = 1.007–1.052 (down: 0.958–0.994). `m` must be calibrated per direction, and up claims rely on the reserve rather than the escrow (`review.rs`: `up_barrier_rung_is_worth_less_than_half_at_the_touch`).
11. **The premium's loading can be shrunk with a fee-free self-sandwich; floor `p̄` at the anchor** (REVIEW.md F7; `review2.rs`: `self_sandwich_shrinks_the_loading_and_the_anchor_floor_removes_it`).
   - `p̄` is the buyer's own fill. In one transaction the buyer sends `YesToNo` (fee-free) to push the pool down inside the stale-pool z-band, then `buy_claim`, then `NoToYes` (fee-free) back to where an honest buy would have left the pool. The curve is path-independent, so the pool ends in the honest state (within 200 base units), and the buyer pays the missing curve cost in YES/NO pairs instead of USDC. Only the loading priced on `p̄` (`m`, `λ`) shrinks.
   - On the replica (X = 100 USDC, m = 1.25, λ = 10 %, $10K pool): a 0.1 z move (the default `max_dz`) cuts the reserve's take by 10–24 % at 1–35 % rungs. A 0.2 move (pool at the top of the band, buyer pushes to the bottom) cuts it by 20–42 %, which is most of the λ margin. The buyer keeps the cut. It needs a reusable YES/NO inventory, and the band is checked before the buy only.
   - Fix (in the crate): `claim_premium_floored` / `claim_quote_floored` price the loading on `max(p̄, p_floor)`. On-chain `buy_claim` should pass its gate's D\* as the floor. The loading is then never below `(m(1+λ) − 1)·2X·D*`, and the sandwich loses money at every tested rung. For honest buys at or above the anchor nothing changes.
12. **The EWMA vol crank can be biased by choosing which print to post** (REVIEW.md P6; `review2.rs`: `ewma_sampler_resists_stopping_times_but_not_hindsight`).
   - `vol_sample` accepts any fresh print (≤ 30 s old) at least 60 s after the last sample. A cranker who, at last + 90 s, posts the print of the last 30 s that lowers the variance most drives σ̂ to 0.72·σ on a simulated σ = 70 % path. The f64 mirror gives 0.72–0.76·σ whenever the honest keeper cranks every 120 s or less often, and no bias with a strict 60-s keeper that never misses a slot.
   - Choosing *when* to crank (a stopping time) cannot bias it: σ̂ stays at 1.006·σ. Only hindsight selection can.
   - At 0.72·σ the D\* anchor of a 52-h rung (σ = 70 %) falls from 2 % to 0.2 %, from 10 % to 3.6 % and from 30 % to 23 %. The sales band, re-anchoring and (with finding 11) the premium floor all follow it.
   - Fix (in the rungs program): make the sample deterministic. Use the checkpoint crossing rule `prev_publish_time < t_k ≤ publish_time` at a fixed grid `t_k = t_{k−1} + vol_min_interval_s`, so exactly one print qualifies for each sample.

## Tests and reproduction

```bash
cd crates/airbag_math
cargo test                                   # 76 tests, ~40–60 s in debug (most of it the 3M-input LUT check)
cargo test --features opcount                # same suite with the counting wrapper (results bit-identical)
AIRBAG_PROPTEST_CASES=100000 cargo test --release --test props --test vol
cargo test --test accuracy -- --nocapture    # prints the error-bound table
AIRBAG_SWEEP_POINTS=400000 cargo test --release --test f64_sweep -- --nocapture  # the f64 table
cargo test --test montecarlo -- --nocapture # prints model vs Monte Carlo
cargo run --release --features opcount --example opcount            # CU table
cargo run --release --features opcount --example opcount -- calib > /tmp/calib.jsonl
python3 scripts/fit_cu.py /tmp/calib.jsonl   # refit the CU weights (numpy + scipy)
python3 -I scripts/gen_reference.py > tests/data/hp_reference.json   # 80-digit references
python3 -I scripts/gen_lut_tables.py tests/reference/upstream_lut.rs > src/pm_amm/lut_tables.rs
cargo build --lib --release --target wasm32v1-none                    # no_std check
```

| file | role |
|---|---|
| `tests/golden.rs` | 109 vectors, gap experiment, depth table, stale demo |
| `tests/lut.rs`, `tests/sf64.rs` | LUT and soft-float bit-exactness |
| `tests/accuracy.rs` | exact error vs 80-digit references |
| `tests/props.rs`, `tests/vol.rs` | property tests |
| `tests/f64_sweep.rs` | measured max abs/rel error vs f64 for every public real-valued function, with asserted bounds |
| `tests/montecarlo.rs` | reflection prices vs Monte Carlo |
| `tests/claims.rs` | claim quotes, seed table, re-anchor, cheap-vs-exact |
| `tests/no_float.rs` | no float in `src/` |
| `tests/extreme.rs` | 5,184 extreme-state swaps on the deployed ELF |
| `tests/review2.rs` | second review: the fee-free self-sandwich on the premium and the anchor floor that removes it (R11, R12), EWMA sampling (stopping times vs hindsight, R13), split trades never beat one trade (R14), LUT Φ monotone at fine resolution (R15), guarded quotes never falsely unreachable (R16, withheld for now) |
| `tests/review.rs` | adversarial-review regressions: termination, −2³¹ and MIN inputs, edge-heavy no-panic fuzz, premium ≥ swap cost, claim splitting, dense monotonicity, Φ⁻¹ branch points and tails, cheap readers at extremes, `gross_for_net`, up-barrier replication |
| `src/tests_internal.rs` | constants vs integer series (ln 2, Machin π), kernels at powers of two, rounding helpers |

Data:
- `tests/data/pm_amm_golden.json` is `spikes/pm-amm/golden.json` (sha256 `66f025ab…0fcded`).
- `tests/data/spike_results_subset.json` holds keys from `spikes/pm-amm/harness_results.json`.
- `tests/reference/upstream_lut.rs` is the upstream `lut.rs` with a provenance header.
- `tests/data/pm_amm_extreme.json` was recorded for the review by `scripts/review_xgen/main.rs`: a scratch crate (manifest in `scripts/review_xgen/Cargo.toml.txt`) that uses `spikes/pm-amm/harness` as a library and runs the dumped mainnet ELF in LiteSVM 0.16.0, compacted by `scripts/review_xgen/compact.py`.

## Provenance and licences

- `src/pm_amm/math.rs` and `accrual.rs`, and the tables in `lut_tables.rs`: vendored from sparkfun-labs/pm-amm@d5b407b (MIT, © 2026 MattDgn). Attribution is in each file header.
- Hart #5666 coefficients: G. West, "Better approximations to cumulative normal functions", Wilmott Magazine (2005), cross-checked against vega/vega@`bd7261a` `packages/vega-statistics/src/normal.js`.
- AS 241: M. J. Wichura, Applied Statistics 37 (1988) 477–484, cross-checked against wch/r-source@`8119650` `src/nmath/qnorm.c`.
- Both coefficient sets were verified numerically against scipy (Hart: ≤ 2.2·10⁻¹⁶ absolute; AS 241: ≤ 9.7·10⁻¹⁶ relative).
- Mathematical constants (ln 2, 1/ln 2, √2, 1/√(2π)) come from 60-digit `decimal` evaluation, with π by Machin's formula.

## Limitations

- **No SBF build.** `cargo-build-sbf` is not installed, so this crate has not been compiled to SBF or measured there. The CU figures are a proxy fitted on the deployed program's measurements. The cost of `sqrt` and of this crate's own `sf64` on SBF is unmeasured.
- **Untested toolchain.** `fixed` 1.28 needs Rust ≥ 1.79. Whether the Solana platform-tools rustc version used for the programs builds it should be confirmed when the workspace and toolchain are set up; the pm-AMM itself builds `fixed` 1.28.0 for SBF.
- **Continuous-curve helpers.** `pool::*` uses the continuous curve with high-accuracy Φ. The program's own amounts come only from `pm_amm::*`. Pool results carry up to about L·2⁻⁴⁸ absolute error against that curve (10⁻⁵ base units at L = 10⁹). Against the deployed program they can be off by more than that ([finding 9](#findings-for-the-plan)), so `reanchor_plan` amounts for targets very close to the current price are not reliable.
- **Fee-free manipulation cost.** Manipulation-cost figures exclude fees, Solana fees and the arbitrage race.
- **Overflow behaviour.** `fixed`'s operators panic on overflow only with debug assertions and wrap in release. The public functions outside `pm_amm` use checked operations and are fuzzed for panics (`review.rs`: 50,000 edge-heavy cases per run, 200,000 in the review). The vendored pm-AMM code keeps upstream's unchecked operators. The program is built with `overflow-checks = true` (`anchor/Cargo.toml` at d5b407b), so on-chain a raw-integer overflow aborts while a `fixed` operator wraps. The replica matches that only in a release build with `overflow-checks = true`, which the repository root's `[profile.release]` sets. In debug builds both panic. Off-chain callers should pass real clocks: a `now` near `i64::MIN` overflows `now − last_accrual_ts` in the vendored accrual.
- **Far barriers.** `touch_down`, `put_over_strike_v` and `call_over_strike_v` return `Overflow` when `S/K ≥ 2³¹` (the touch value would be ≈ 0). Real ladders have `S/B ≤ 2.5`.
